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

impl Manager {
    fn owner_exit(&self) -> Result<(), &'static str> {
        match (self.commands.is_closed(), self.tasks.is_closed()) {
            (true, _) => Err("command_receiver_closed"),
            (_, true) => Err("snapshot_publisher_closed"),
            _ => Ok(()),
        }
    }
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
    if let Err(reason) = manager.owner_exit() {
        tracing::debug!(reason, "management upgrade unavailable");
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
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

async fn send_snapshot(
    socket: &mut WebSocket,
    manager: &Manager,
    tasks: &mut watch::Receiver<Snapshot>,
) -> Result<bool, &'static str> {
    let event = {
        let tasks = tasks.borrow_and_update();
        serde_json::to_string(&Event::Snapshot {
            tasks: &tasks.tasks,
            failed: tasks.failed.as_ref(),
        })
    };
    manager.owner_exit()?;
    Ok(send_frame(socket, event).await)
}

fn submit(manager: &Manager, command: Command) -> Result<Pending, &'static str> {
    let (operation, id) = command.identity();
    let expires = Instant::now() + RECEIPT_WAIT;
    let (send, receipt) = oneshot::channel();
    let reply = ReceiptSender { send, expires };
    if let Err(error) = manager.commands.try_send(Intent { command, reply }) {
        if matches!(error, mpsc::error::TrySendError::Full(_)) {
            return Err("busy");
        }
        tracing::debug!("management command receiver closed before enqueue");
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
        Err(oneshot::error::TryRecvError::Closed) => return receipt_closed(),
        Err(oneshot::error::TryRecvError::Empty) => {}
    }
    match timeout_at(pending.expires, &mut pending.reply).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => receipt_closed(),
        Err(_) => {
            tracing::debug!("management receipt deadline elapsed");
            close_and_drain(&mut pending.reply)
        }
    }
}

fn receipt_closed() -> Disposition {
    tracing::debug!("management receipt sender closed");
    Disposition::Unknown
}

fn close_and_drain(reply: &mut oneshot::Receiver<Disposition>) -> Disposition {
    reply.close();
    reply.try_recv().unwrap_or(Disposition::Unknown)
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

async fn report_owner_exit(socket: &mut WebSocket, pending: Option<Pending>, reason: &'static str) {
    tracing::debug!(reason, "management task owner disconnected");
    if let Some(mut pending) = pending {
        let disposition = close_and_drain(&mut pending.reply);
        send_result(socket, pending, disposition).await;
    }
}

async fn manage(mut socket: WebSocket, manager: Arc<Manager>) {
    let mut tasks = manager.tasks.clone();
    let mut pending = None;
    loop {
        match send_snapshot(&mut socket, &manager, &mut tasks).await {
            Ok(true) => {}
            Ok(false) => return,
            Err(reason) => return report_owner_exit(&mut socket, pending, reason).await,
        }
        loop {
            tokio::select! {
                _ = manager.commands.closed() => {
                    return report_owner_exit(&mut socket, pending, "command_receiver_closed").await;
                }
                disposition = receive_result(&mut pending) => {
                    let Some(finished) = pending.take() else { return };
                    if !send_result(&mut socket, finished, disposition).await {
                        return;
                    }
                }
                changed = tasks.changed() => {
                    if changed.is_err() {
                        return report_owner_exit(&mut socket, pending, "snapshot_publisher_closed").await;
                    }
                    break;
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

    fn request(
        port: u16,
        origin: &str,
        protocol: Option<&str>,
    ) -> tokio_tungstenite::tungstenite::http::Request<()> {
        let mut request = format!("ws://127.0.0.1:{port}/manage")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
        if let Some(protocol) = protocol {
            request
                .headers_mut()
                .insert("sec-websocket-protocol", protocol.parse().unwrap());
        }
        request
    }

    async fn connect(port: u16, origin: &str, protocol: Option<&str>) -> Result<Client, Error> {
        timeout(LIMIT, connect_async(request(port, origin, protocol)))
            .await
            .expect("bounded upgrade")
            .map(|(socket, _)| socket)
    }

    fn status(result: Result<Client, Error>, expected: u16) {
        assert!(
            matches!(result, Err(Error::Http(response)) if response.status().as_u16() == expected)
        );
    }

    async fn event(
        socket: &mut (impl futures_util::Stream<Item = Result<ClientMessage, Error>> + Unpin),
    ) -> Value {
        let message = timeout(LIMIT, socket.next())
            .await
            .expect("expected manager event");
        serde_json::from_str(message.unwrap().unwrap().to_text().unwrap()).unwrap()
    }

    async fn send(socket: &mut Client, value: Value) {
        socket
            .send(ClientMessage::text(value.to_string()))
            .await
            .unwrap();
    }

    async fn receipt(socket: &mut Client, operation: &str, id: &str, disposition: &str) {
        assert_eq!(
            event(socket).await,
            json!({"type":"result","operation":operation,"id":id,"disposition":disposition})
        );
    }

    async fn reconnect(port: u16, origin: &str, protocol: &str) -> Client {
        timeout(LIMIT, async {
            loop {
                match connect(port, origin, Some(protocol)).await {
                    Ok(socket) => break socket,
                    Err(Error::Http(response)) if response.status() == StatusCode::CONFLICT => {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                    Err(error) => panic!("{error}"),
                }
            }
        })
        .await
        .expect("management slot released")
    }

    fn ready_snapshot() -> Snapshot {
        Snapshot {
            tasks: vec![Task {
                task: u64::MAX.into(),
                request: Some(WireId(REQUEST.into())),
                phase: Phase::Ready,
            }],
            failed: None,
        }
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
        let route = router(Arc::new(Guard::new(token.into(), port)), commands, tasks);
        let server = tokio::spawn(async move { axum::serve(listener, route).await.unwrap() });

        for (claimed_origin, offered, expected) in [
            ("http://example.invalid", Some(protocol.as_str()), 403),
            (origin.as_str(), None, 401),
        ] {
            status(connect(port, claimed_origin, offered).await, expected);
            assert!(received.try_recv().is_err());
        }
        let mut socket = connect(port, &origin, Some(&protocol)).await.unwrap();
        assert_eq!(
            event(&mut socket).await,
            json!({"type":"snapshot","tasks":[]})
        );
        status(connect(port, &origin, Some(&protocol)).await, 409);
        for command in [
            json!({"type":"prompt","text":"fixture input"}),
            json!({"type":"close","task":"../not-a-selector"}),
            json!({"type":"create","request":REQUEST,"model":"unexpected"}),
        ] {
            send(&mut socket, command).await;
            assert_eq!(
                event(&mut socket).await,
                json!({"type":"rejected","reason":"invalid"})
            );
            assert!(received.try_recv().is_err());
        }
        let create = json!({"type":"create","request":REQUEST});
        send(&mut socket, create.clone()).await;
        send(&mut socket, create.clone()).await;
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
        receipt(&mut socket, "create", REQUEST, "accepted").await;
        send(&mut socket, create).await;
        let repeat = timeout(LIMIT, received.recv()).await.unwrap().unwrap();
        repeat.reply.send(Disposition::Duplicate).ok().unwrap();
        receipt(&mut socket, "create", REQUEST, "duplicate").await;

        let task = "ffffffffffffffff";
        publish.send_replace(ready_snapshot());
        assert_eq!(
            event(&mut socket).await,
            json!({"type":"snapshot","tasks":[{"task":task,"request":REQUEST,"phase":"ready"}]})
        );
        let close = json!({"type":"close","task":task});
        send(&mut socket, close.clone()).await;
        let closing = timeout(LIMIT, received.recv()).await.unwrap().unwrap();
        assert_eq!(
            closing.command,
            Command::Close {
                task: u64::MAX.into()
            }
        );
        assert!(closing.reply.send(Disposition::Denied).is_ok());
        receipt(&mut socket, "close", task, "denied").await;
        send(&mut socket, close.clone()).await;
        let unanswered = timeout(LIMIT, received.recv()).await.unwrap().unwrap();
        receipt(&mut socket, "close", task, "unknown").await;
        assert!(unanswered.reply.send(Disposition::Accepted).is_err());
        socket.close(None).await.unwrap();
        let mut reconnected = reconnect(port, &origin, &protocol).await;
        assert_eq!(event(&mut reconnected).await["tasks"][0]["task"], task);
        assert!(received.try_recv().is_err());

        send(&mut reconnected, close).await;
        let abandoned = timeout(LIMIT, received.recv()).await.unwrap().unwrap();
        assert!(!abandoned.reply.is_closed());
        drop(received);
        receipt(&mut reconnected, "close", task, "unknown").await;
        assert!(abandoned.reply.is_closed());
        assert!(abandoned.reply.send(Disposition::Accepted).is_err());
        let _ = timeout(LIMIT, reconnected.next()).await.unwrap();
        status(connect(port, &origin, Some(&protocol)).await, 503);
        server.abort();
    }

    #[tokio::test]
    async fn owner_loss_prevents_initial_and_updated_snapshots() {
        for initial in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let origin = format!("http://127.0.0.1:{port}");
            let (commands, owner) = mpsc::channel(1);
            let (publish, tasks) = watch::channel(if initial {
                ready_snapshot()
            } else {
                Snapshot::default()
            });
            let resume = Arc::new(tokio::sync::Notify::new());
            let gate = resume.clone();
            let manager = Arc::new(Manager {
                guard: Arc::new(Guard::new("fixture".into(), port)),
                slot: Arc::new(Semaphore::new(1)),
                commands,
                tasks,
            });
            let route = Router::new().route(
                "/manage",
                get(move |upgrade: WebSocketUpgrade| async move {
                    upgrade.on_upgrade(move |socket| async move {
                        if initial {
                            gate.notified().await;
                        }
                        manage(socket, manager).await;
                    })
                }),
            );
            let server = tokio::spawn(async move { axum::serve(listener, route).await.unwrap() });
            let mut socket = connect(port, &origin, None).await.unwrap();
            if !initial {
                assert_eq!(event(&mut socket).await["tasks"], json!([]));
                publish.send_replace(ready_snapshot());
            }
            // Current-thread runtime: no yield between update and publisher drop.
            drop(publish);
            resume.notify_one();
            let next = timeout(LIMIT, socket.next()).await.unwrap();
            let ended = matches!(
                next,
                None | Some(Err(_)) | Some(Ok(ClientMessage::Close(_)))
            );
            assert!(ended, "stale snapshot: {next:?}");
            drop(owner);
            server.abort();
        }
    }

    #[tokio::test]
    async fn a_stalled_write_expires_without_rounding_up_to_success() {
        assert!(
            !write_before_deadline(std::future::pending::<Result<(), ()>>(), Duration::ZERO).await
        );
        assert!(!write_before_deadline(std::future::ready(Err(())), LIMIT).await);
        assert!(write_before_deadline(std::future::ready(Ok::<(), ()>(())), LIMIT).await);
    }

    fn receipt_pair(expires: Instant) -> (ReceiptSender, Option<Pending>) {
        let (send, reply) = oneshot::channel();
        (
            ReceiptSender { send, expires },
            Some(Pending {
                operation: Operation::Create,
                id: 1.into(),
                reply,
                expires,
            }),
        )
    }

    #[tokio::test]
    async fn receipts_are_classified_at_submission_not_when_the_session_polls() {
        let expires = Instant::now() - Duration::from_secs(1);
        for (reported, accepted) in [
            (expires - Duration::from_millis(1), true),
            (expires, false),
            (expires + Duration::from_millis(1), false),
        ] {
            let (receipt, mut pending) = receipt_pair(expires);
            assert_eq!(
                receipt.send_at(Disposition::Accepted, reported).is_ok(),
                accepted
            );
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
            let (sender, mut pending) = receipt_pair(expires);
            assert!(
                sender
                    .send_at(Disposition::Accepted, expires - Duration::from_millis(1))
                    .is_ok()
            );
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
    async fn owner_exit_fences_late_sends_and_drains_timely_receipts() {
        for queued in [false, true] {
            let (send, mut reply) = oneshot::channel();
            let sender = ReceiptSender {
                send,
                expires: Instant::now() + LIMIT,
            };
            if queued {
                assert!(sender.send(Disposition::Accepted).is_ok());
                assert!(matches!(close_and_drain(&mut reply), Disposition::Accepted));
            } else {
                assert!(matches!(close_and_drain(&mut reply), Disposition::Unknown));
                assert!(sender.send(Disposition::Accepted).is_err());
            }
        }
    }

    #[tokio::test]
    async fn timer_fences_a_still_open_empty_channel() {
        let (sender, mut pending) = receipt_pair(Instant::now());
        assert!(matches!(
            (receive_result(&mut pending).await, sender.send.is_closed()),
            (Disposition::Unknown, true)
        ));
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
        let route = router(Arc::new(Guard::new(token.into(), port)), commands, tasks);
        let server = tokio::spawn(async move { axum::serve(listener, route).await.unwrap() });

        let socket = TcpSocket::new_v4().unwrap();
        socket.set_recv_buffer_size(1024).unwrap();
        let stream = socket.connect(address).await.unwrap();
        let (mut stalled, _) = timeout(
            LIMIT,
            tokio_tungstenite::client_async(request(port, &origin, Some(&protocol)), stream),
        )
        .await
        .unwrap()
        .unwrap();
        let expected = json!({"type":"snapshot","tasks":[]});
        assert_eq!(event(&mut stalled).await, expected);
        status(connect(port, &origin, Some(&protocol)).await, 409);
        // Only this private fixture can supply more than the application's two tasks.
        let mut snapshot = ready_snapshot();
        snapshot.tasks = vec![snapshot.tasks.pop().unwrap(); 200_000];
        publish.send_replace(snapshot);
        let mut byte = [0];
        let buffered = timeout(LIMIT, stalled.get_ref().peek(&mut byte))
            .await
            .unwrap();
        assert_eq!(buffered.unwrap(), 1);
        publish.send_replace(Snapshot::default());
        let mut next = reconnect(port, &origin, &protocol).await;
        assert_eq!(event(&mut next).await, expected);
        drop(stalled);
        publish.send_replace(ready_snapshot());
        drop(publish);
        status(connect(port, &origin, Some(&protocol)).await, 503);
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
