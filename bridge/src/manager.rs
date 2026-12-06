//! Desktop-only task management transport. It queues typed lifecycle intents
//! for the app owner and never feeds the child controller input.
use crate::auth::Guard;
use axum::{
    Router,
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::{Deserialize, Deserializer, Serialize, de};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{Semaphore, mpsc, oneshot, watch},
    time::{Instant, timeout_at},
};

const MAX_MESSAGE: usize = 256;
const RECEIPT_WAIT: Duration = Duration::from_secs(2);
const WRITE_WAIT: Duration = Duration::from_secs(2);

// The ID is a wire selector. The app registry, not the client, determines
// whether it names an admitted task.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct WireId(String);

impl From<u64> for WireId {
    fn from(value: u64) -> Self {
        Self(format!("{value:016x}"))
    }
}

impl WireId {
    pub fn value(&self) -> u64 {
        // Deserialization and From admit exactly the same fixed hex representation.
        u64::from_str_radix(&self.0, 16).expect("validated wire id")
    }
}

impl<'de> Deserialize<'de> for WireId {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        let text = String::deserialize(input)?;
        if text.len() == 16
            && text
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        {
            return Ok(Self(text));
        }
        Err(de::Error::custom("invalid task selector"))
    }
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    Create { request: WireId },
    Close { task: WireId },
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Create,
    Close,
}

impl Command {
    fn identity(&self) -> (Operation, WireId) {
        match self {
            Self::Create { request } => (Operation::Create, request.clone()),
            Self::Close { task } => (Operation::Close, task.clone()),
        }
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Disposition {
    Accepted,
    Duplicate,
    Denied,
    Unknown,
}

pub struct Intent {
    pub command: Command,
    pub reply: ReceiptSender,
}

/// The owner can observe a deadline before reporting, even if the socket is busy writing.
pub struct ReceiptSender {
    send: oneshot::Sender<Disposition>,
    expires: Instant,
}

impl ReceiptSender {
    /// Skip queued work after the client leaves or its receipt deadline elapses.
    /// An operation already underway can still finish after the client sees unknown.
    pub fn is_closed(&self) -> bool {
        self.send.is_closed() || Instant::now() >= self.expires
    }

    pub fn send(self, disposition: Disposition) -> Result<(), Disposition> {
        self.send_at(disposition, Instant::now())
    }

    fn send_at(self, disposition: Disposition, reported: Instant) -> Result<(), Disposition> {
        if reported >= self.expires {
            return Err(disposition);
        }
        self.send.send(disposition)
    }
}

struct Pending {
    operation: Operation,
    id: WireId,
    reply: oneshot::Receiver<Disposition>,
    expires: Instant,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Starting,
    Ready,
    Closing,
    Unconfirmed,
    Failed,
}

#[derive(Clone, Debug, Serialize)]
pub struct Task {
    pub task: WireId,
    pub request: Option<WireId>,
    pub phase: Phase,
}

#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub tasks: Vec<Task>,
    pub failed: Option<WireId>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Event<'a> {
    Snapshot {
        tasks: &'a [Task],
        #[serde(skip_serializing_if = "Option::is_none")]
        failed: Option<&'a WireId>,
    },
    Rejected {
        reason: &'static str,
    },
    Result {
        operation: Operation,
        id: WireId,
        disposition: Disposition,
    },
}

struct Manager {
    guard: Arc<Guard>,
    slot: Arc<Semaphore>,
    commands: mpsc::Sender<Intent>,
    tasks: watch::Receiver<Snapshot>,
}

/// Builds the authenticated `/manage` route for an application that owns task
/// admission. The command receiver and snapshot sender stay with that owner.
pub fn router(
    guard: Arc<Guard>,
    commands: mpsc::Sender<Intent>,
    tasks: watch::Receiver<Snapshot>,
) -> Router {
    Router::new()
        .route("/manage", get(upgrade))
        .with_state(Arc::new(Manager {
            guard,
            slot: Arc::new(Semaphore::new(1)),
            commands,
            tasks,
        }))
}

async fn upgrade(
    State(manager): State<Arc<Manager>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let protocol = match manager.guard.check(&headers) {
        Ok(protocol) => protocol,
        Err(status) => return status.into_response(),
    };
    let Ok(permit) = manager.slot.clone().try_acquire_owned() else {
        return StatusCode::CONFLICT.into_response();
    };
    upgrade
        .protocols([protocol])
        .max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            manage(socket, manager).await;
        })
}

async fn send_snapshot(socket: &mut WebSocket, tasks: &mut watch::Receiver<Snapshot>) -> bool {
    let event = {
        let tasks = tasks.borrow_and_update();
        serde_json::to_string(&Event::Snapshot {
            tasks: &tasks.tasks,
            failed: tasks.failed.as_ref(),
        })
    };
    send_frame(socket, event).await
}

fn submit(manager: &Manager, command: Command) -> Result<Pending, &'static str> {
    let (operation, id) = command.identity();
    let expires = Instant::now() + RECEIPT_WAIT;
    let (send, receipt) = oneshot::channel();
    let reply = ReceiptSender { send, expires };
    // A closed owner drops the reply sender, so this command resolves to correlated
    // unknown like any other command that lost its owner before reporting a result.
    if let Err(mpsc::error::TrySendError::Full(_)) =
        manager.commands.try_send(Intent { command, reply })
    {
        return Err("busy");
    }
    Ok(Pending {
        operation,
        id,
        reply: receipt,
        expires,
    })
}

async fn receive_result(pending: &mut Option<Pending>) -> Disposition {
    let Some(pending) = pending else {
        return std::future::pending().await;
    };
    match pending.reply.try_recv() {
        Ok(receipt) => return receipt,
        Err(oneshot::error::TryRecvError::Closed) => return Disposition::Unknown,
        Err(oneshot::error::TryRecvError::Empty) => {}
    }
    match timeout_at(pending.expires, &mut pending.reply).await {
        Ok(result) => result.unwrap_or(Disposition::Unknown),
        Err(_) => {
            pending.reply.close();
            pending.reply.try_recv().unwrap_or(Disposition::Unknown)
        }
    }
}

async fn send_event(socket: &mut WebSocket, event: Event<'_>) -> bool {
    send_frame(socket, serde_json::to_string(&event)).await
}

async fn write_before_deadline<E>(
    write: impl std::future::Future<Output = Result<(), E>>,
    limit: Duration,
) -> bool {
    match tokio::time::timeout(limit, write).await {
        Ok(Ok(())) => true,
        Ok(Err(_)) => {
            tracing::debug!("management socket write failed");
            false
        }
        Err(_) => {
            tracing::debug!("management socket write deadline elapsed");
            false
        }
    }
}

async fn send_frame(socket: &mut WebSocket, event: Result<String, serde_json::Error>) -> bool {
    let Ok(event) = event else {
        tracing::debug!("management event encoding failed");
        return false;
    };
    write_before_deadline(socket.send(Message::text(event)), WRITE_WAIT).await
}

async fn send_result(socket: &mut WebSocket, pending: Pending, disposition: Disposition) -> bool {
    drop(pending.reply);
    send_event(
        socket,
        Event::Result {
            operation: pending.operation,
            id: pending.id,
            disposition,
        },
    )
    .await
}

async fn report_owner_exit(socket: &mut WebSocket, pending: Option<Pending>) {
    if let Some(mut pending) = pending {
        let disposition = pending.reply.try_recv().unwrap_or(Disposition::Unknown);
        send_result(socket, pending, disposition).await;
    }
    tracing::debug!("management task owner disconnected");
}

async fn manage(mut socket: WebSocket, manager: Arc<Manager>) {
    let mut tasks = manager.tasks.clone();
    if !send_snapshot(&mut socket, &mut tasks).await {
        return;
    }
    let mut pending = None;
    loop {
        tokio::select! {
            _ = manager.commands.closed() => {
                report_owner_exit(&mut socket, pending.take()).await;
                return;
            }
            disposition = receive_result(&mut pending) => {
                let Some(finished) = pending.take() else { return };
                if !send_result(&mut socket, finished, disposition).await {
                    return;
                }
            }
            changed = tasks.changed() => {
                if changed.is_err() {
                    report_owner_exit(&mut socket, pending.take()).await;
                    return;
                }
                if !send_snapshot(&mut socket, &mut tasks).await {
                    return;
                }
            }
            message = socket.recv() => {
                let reason = match message {
                    Some(Ok(Message::Text(text))) if text.len() <= MAX_MESSAGE => {
                        match serde_json::from_str::<Command>(text.as_str()) {
                            Ok(_) if pending.is_some() => "busy",
                            Ok(command) => match submit(&manager, command) {
                                Ok(scheduled) => { pending = Some(scheduled); continue; }
                                Err(reason) => reason,
                            },
                            Err(_) => "invalid",
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    Some(Ok(Message::Binary(_) | Message::Text(_))) => "invalid",
                    Some(Err(_)) => {
                        tracing::debug!("management socket receive failed");
                        return;
                    }
                    Some(Ok(Message::Close(_))) | None => return,
                };
                if !send_event(&mut socket, Event::Rejected { reason }).await {
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{Value, json};
    use std::time::Duration;
    use tokio::{net::TcpListener, time::timeout};
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async,
        tungstenite::{Error, Message as ClientMessage, client::IntoClientRequest},
    };

    type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
    const LIMIT: Duration = Duration::from_secs(5);
    const REQUEST: &str = "001122aabbccddee";

    async fn connect(port: u16, origin: &str, protocol: Option<&str>) -> Result<Client, Error> {
        let mut request = format!("ws://127.0.0.1:{port}/manage").into_client_request()?;
        request
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
        if let Some(protocol) = protocol {
            request
                .headers_mut()
                .insert("sec-websocket-protocol", protocol.parse().unwrap());
        }
        timeout(LIMIT, connect_async(request))
            .await
            .expect("bounded upgrade")
            .map(|(socket, _)| socket)
    }

    async fn event(socket: &mut Client) -> Value {
        let message = timeout(LIMIT, socket.next())
            .await
            .expect("expected manager event")
            .unwrap()
            .unwrap();
        serde_json::from_str(message.to_text().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn guarded_socket_serializes_admission_intents_and_publishes_current_state() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let origin = format!("http://127.0.0.1:{port}");
        // Fixture-only token. The management messages themselves contain no token.
        let token = "synthetic-test-token";
        let protocol = format!("{}{}", crate::auth::PROTOCOL_PREFIX, token);
        let (commands, mut received) = mpsc::channel(1);
        let (publish, tasks) = watch::channel(Snapshot::default());
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                router(Arc::new(Guard::new(token.into(), port)), commands, tasks),
            )
            .await
            .unwrap();
        });

        for (claimed_origin, offered, status) in [
            ("http://example.invalid", Some(protocol.as_str()), 403),
            (origin.as_str(), None, 401),
        ] {
            assert!(matches!(
                connect(port, claimed_origin, offered).await,
                Err(Error::Http(response)) if response.status().as_u16() == status
            ));
            assert!(received.try_recv().is_err());
        }
        let mut socket = connect(port, &origin, Some(&protocol)).await.unwrap();
        assert_eq!(
            event(&mut socket).await,
            json!({"type":"snapshot","tasks":[]})
        );
        assert!(matches!(
            connect(port, &origin, Some(&protocol)).await,
            Err(Error::Http(response)) if response.status().as_u16() == 409
        ));
        for command in [
            json!({"type":"prompt","text":"fixture input"}),
            json!({"type":"close","task":"../not-a-selector"}),
            json!({"type":"create","request":REQUEST,"model":"unexpected"}),
        ] {
            socket
                .send(ClientMessage::text(command.to_string()))
                .await
                .unwrap();
            assert_eq!(
                event(&mut socket).await,
                json!({"type":"rejected","reason":"invalid"})
            );
            assert!(received.try_recv().is_err());
        }
        let create = json!({"type":"create","request":REQUEST}).to_string();
        socket
            .send(ClientMessage::text(create.clone()))
            .await
            .unwrap();
        socket
            .send(ClientMessage::text(create.clone()))
            .await
            .unwrap();
        assert_eq!(
            event(&mut socket).await,
            json!({"type":"rejected","reason":"busy"})
        );
        let intent = received.try_recv().unwrap();
        assert_eq!(
            intent.command,
            Command::Create {
                request: WireId(REQUEST.into())
            }
        );
        assert!(received.try_recv().is_err());
        intent.reply.send(Disposition::Accepted).ok().unwrap();
        assert_eq!(
            event(&mut socket).await,
            json!({"type":"result","operation":"create","id":REQUEST,"disposition":"accepted"})
        );
        socket.send(ClientMessage::text(create)).await.unwrap();
        let repeat = timeout(LIMIT, received.recv()).await.unwrap().unwrap();
        repeat.reply.send(Disposition::Duplicate).ok().unwrap();
        assert_eq!(
            event(&mut socket).await,
            json!({"type":"result","operation":"create","id":REQUEST,"disposition":"duplicate"})
        );

        let task = "ffffffffffffffff";
        publish.send_replace(Snapshot {
            tasks: vec![Task {
                task: WireId(task.into()),
                request: Some(WireId(REQUEST.into())),
                phase: Phase::Ready,
            }],
            failed: None,
        });
        assert_eq!(
            event(&mut socket).await,
            json!({"type":"snapshot","tasks":[{"task":task,"request":REQUEST,"phase":"ready"}]})
        );
        socket
            .send(ClientMessage::text(
                json!({"type":"close","task":task}).to_string(),
            ))
            .await
            .unwrap();
        let closing = timeout(LIMIT, received.recv()).await.unwrap().unwrap();
        assert_eq!(
            closing.command,
            Command::Close {
                task: WireId(task.into())
            }
        );
        closing.reply.send(Disposition::Denied).ok().unwrap();
        assert_eq!(
            event(&mut socket).await,
            json!({"type":"result","operation":"close","id":task,"disposition":"denied"})
        );
        socket
            .send(ClientMessage::text(
                json!({"type":"close","task":task}).to_string(),
            ))
            .await
            .unwrap();
        let unanswered = timeout(LIMIT, received.recv()).await.unwrap().unwrap();
        assert_eq!(
            event(&mut socket).await,
            json!({"type":"result","operation":"close","id":task,"disposition":"unknown"})
        );
        assert!(unanswered.reply.send(Disposition::Accepted).is_err());
        socket.close(None).await.unwrap();
        let mut reconnected = timeout(LIMIT, async {
            loop {
                match connect(port, &origin, Some(&protocol)).await {
                    Ok(socket) => break socket,
                    Err(Error::Http(response)) if response.status().as_u16() == 409 => {
                        tokio::task::yield_now().await;
                    }
                    Err(error) => panic!("{error}"),
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(event(&mut reconnected).await["tasks"][0]["task"], task);
        assert!(received.try_recv().is_err());

        reconnected
            .send(ClientMessage::text(
                json!({"type":"close","task":task}).to_string(),
            ))
            .await
            .unwrap();
        let abandoned = timeout(LIMIT, received.recv()).await.unwrap().unwrap();
        assert!(!abandoned.reply.is_closed());
        drop(received);
        assert_eq!(
            event(&mut reconnected).await,
            json!({"type":"result","operation":"close","id":task,"disposition":"unknown"})
        );
        assert!(abandoned.reply.is_closed());
        assert!(abandoned.reply.send(Disposition::Accepted).is_err());
        let _ = timeout(LIMIT, reconnected.next()).await.unwrap();
        let mut after_owner_exit = connect(port, &origin, Some(&protocol)).await.unwrap();
        assert_eq!(event(&mut after_owner_exit).await["tasks"][0]["task"], task);
        server.abort();
    }

    #[tokio::test]
    async fn a_stalled_write_expires_without_rounding_up_to_success() {
        assert!(
            !write_before_deadline(std::future::pending::<Result<(), ()>>(), Duration::ZERO).await
        );
        assert!(!write_before_deadline(std::future::ready(Err(())), LIMIT).await);
        assert!(write_before_deadline(std::future::ready(Ok::<(), ()>(())), LIMIT).await);
    }

    #[tokio::test]
    async fn receipts_are_classified_at_submission_not_when_the_session_polls() {
        let expires = Instant::now() - Duration::from_secs(1);
        for (reported, accepted) in [
            (expires - Duration::from_millis(1), true),
            (expires, false),
            (expires + Duration::from_millis(1), false),
        ] {
            let (send, reply) = oneshot::channel();
            let receipt = ReceiptSender { send, expires };
            assert_eq!(
                receipt.send_at(Disposition::Accepted, reported).is_ok(),
                accepted
            );
            let mut pending = Some(Pending {
                operation: Operation::Create,
                id: WireId(REQUEST.into()),
                reply,
                expires,
            });
            let outcome = receive_result(&mut pending).await;
            assert!(matches!(
                (outcome, accepted),
                (Disposition::Accepted, true) | (Disposition::Unknown, false)
            ));
        }
    }

    #[tokio::test]
    async fn confirmed_receipt_survives_expiry_with_an_exhausted_poll_budget() {
        tokio::spawn(async {
            let expires = Instant::now();
            let (send, reply) = oneshot::channel();
            let sender = ReceiptSender { send, expires };
            sender
                .send_at(Disposition::Accepted, expires - Duration::from_millis(1))
                .ok()
                .unwrap();
            let mut pending = Some(Pending {
                operation: Operation::Create,
                id: WireId(REQUEST.into()),
                reply,
                expires,
            });
            while tokio::task::coop::has_budget_remaining() {
                tokio::task::coop::consume_budget().await;
            }
            let mut result = std::pin::pin!(receive_result(&mut pending));
            let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(matches!(
                result.as_mut().poll(&mut cx),
                std::task::Poll::Ready(Disposition::Accepted)
            ));
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn owner_exit_preserves_an_available_receipt_only_if_it_was_timely() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let origin = format!("http://127.0.0.1:{port}");
        let first = Arc::new(AtomicBool::new(true));
        let route = Router::new().route(
            "/manage",
            get(move |upgrade: WebSocketUpgrade| {
                let timely = first.swap(false, Ordering::Relaxed);
                async move {
                    upgrade.on_upgrade(move |mut socket| async move {
                        let expires = Instant::now() - Duration::from_secs(1);
                        let (send, reply) = oneshot::channel();
                        let report = ReceiptSender { send, expires };
                        assert!(report.is_closed());
                        let reported = if timely {
                            expires - Duration::from_millis(1)
                        } else {
                            expires
                        };
                        assert_eq!(
                            report.send_at(Disposition::Accepted, reported).is_ok(),
                            timely
                        );
                        report_owner_exit(
                            &mut socket,
                            Some(Pending {
                                operation: Operation::Create,
                                id: WireId(REQUEST.into()),
                                reply,
                                expires,
                            }),
                        )
                        .await;
                    })
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, route).await.unwrap() });
        for disposition in ["accepted", "unknown"] {
            let mut socket = connect(port, &origin, None).await.unwrap();
            assert_eq!(
                event(&mut socket).await,
                json!({"type":"result","operation":"create","id":REQUEST,"disposition":disposition})
            );
        }
        server.abort();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_nonreading_peer_releases_its_management_slot_after_the_write_deadline() {
        use tokio::net::TcpSocket;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let port = address.port();
        let origin = format!("http://127.0.0.1:{port}");
        let token = "synthetic-test-token";
        let protocol = format!("{}{}", crate::auth::PROTOCOL_PREFIX, token);
        let (commands, _owner) = mpsc::channel(1);
        let (publish, tasks) = watch::channel(Snapshot::default());
        let server = tokio::spawn(async move {
            let route = router(Arc::new(Guard::new(token.into(), port)), commands, tasks);
            axum::serve(listener, route).await.unwrap();
        });

        let socket = TcpSocket::new_v4().unwrap();
        socket.set_recv_buffer_size(1024).unwrap();
        let stream = socket.connect(address).await.unwrap();
        let mut request = format!("ws://127.0.0.1:{port}/manage")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
        request
            .headers_mut()
            .insert("sec-websocket-protocol", protocol.parse().unwrap());
        let (mut stalled, _) = timeout(LIMIT, tokio_tungstenite::client_async(request, stream))
            .await
            .unwrap()
            .unwrap();
        let initial = timeout(LIMIT, stalled.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            initial.to_text().unwrap(),
            r#"{"type":"snapshot","tasks":[]}"#
        );
        assert!(matches!(
            connect(port, &origin, Some(&protocol)).await,
            Err(Error::Http(response)) if response.status().as_u16() == 409
        ));
        // Only this private fixture can supply more than the application's two tasks.
        publish.send_replace(Snapshot {
            tasks: vec![
                Task {
                    task: 1.into(),
                    request: None,
                    phase: Phase::Ready,
                };
                200_000
            ],
            failed: None,
        });
        let mut byte = [0];
        assert_eq!(
            timeout(LIMIT, stalled.get_ref().peek(&mut byte))
                .await
                .unwrap()
                .unwrap(),
            1
        );
        publish.send_replace(Snapshot::default());
        let mut next = timeout(LIMIT, async {
            loop {
                match connect(port, &origin, Some(&protocol)).await {
                    Ok(socket) => break socket,
                    Err(Error::Http(response)) if response.status().as_u16() == 409 => {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                    Err(error) => panic!("{error}"),
                }
            }
        })
        .await
        .expect("slot released while first peer is still open");
        assert_eq!(
            event(&mut next).await,
            json!({"type":"snapshot","tasks":[]})
        );
        drop(stalled);
        server.abort();
    }

    #[test]
    fn manager_state_uses_a_fixed_wire_vocabulary() {
        for (phase, expected) in [
            (Phase::Starting, "starting"),
            (Phase::Ready, "ready"),
            (Phase::Closing, "closing"),
            (Phase::Unconfirmed, "unconfirmed"),
            (Phase::Failed, "failed"),
        ] {
            assert_eq!(serde_json::to_value(phase).unwrap(), expected);
        }
    }
}
