//! Desktop-only task management transport. It queues typed lifecycle intents
//! for the app owner and never feeds the child controller input.
pub use crate::manager_receipt::{Disposition, ReceiptSender};
use crate::{
    auth::Guard,
    manager_receipt::{self, ReceiptReceiver},
};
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
    sync::{Semaphore, mpsc, watch},
    time::Instant,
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

pub struct Intent {
    pub command: Command,
    pub reply: ReceiptSender,
}

struct Pending {
    operation: Operation,
    id: WireId,
    reply: ReceiptReceiver,
}

fn wire_disposition(disposition: &Disposition) -> &'static str {
    match disposition {
        Disposition::Accepted => "accepted",
        Disposition::Duplicate => "duplicate",
        Disposition::Denied => "denied",
        Disposition::Unknown => "unknown",
    }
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
        disposition: &'static str,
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
    receipt: bool,
) -> Result<bool, &'static str> {
    let event = {
        let tasks = tasks.borrow_and_update();
        serde_json::to_string(&Event::Snapshot {
            tasks: &tasks.tasks,
            failed: tasks.failed.as_ref(),
        })
    };
    manager.owner_exit()?;
    Ok(send_frame(socket, event, receipt).await)
}

enum Admission {
    Busy,
    OwnerGone(&'static str),
}

fn submit(manager: &Manager, command: Command) -> Result<Pending, Admission> {
    let (operation, id) = command.identity();
    let (reply, receipt) = manager_receipt::channel(Instant::now() + RECEIPT_WAIT);
    manager.owner_exit().map_err(Admission::OwnerGone)?;
    manager
        .commands
        .try_send(Intent { command, reply })
        .map_err(|error| match error {
            mpsc::error::TrySendError::Full(_) => Admission::Busy,
            mpsc::error::TrySendError::Closed(_) => Admission::OwnerGone("command_receiver_closed"),
        })?;
    Ok(Pending {
        operation,
        id,
        reply: receipt,
    })
}

async fn receive_result(pending: &mut Option<Pending>) -> Disposition {
    match pending {
        Some(pending) => pending.reply.receive().await,
        None => std::future::pending().await,
    }
}

async fn write_before_deadline<E>(
    write: impl std::future::Future<Output = Result<(), E>>,
    limit: Duration,
    receipt: bool,
) -> bool {
    let failure = match tokio::time::timeout(limit, write).await {
        Ok(Ok(())) => return true,
        Ok(Err(_)) => "socket write failed",
        Err(_) => "socket write deadline elapsed",
    };
    warn_failure(failure, receipt);
    false
}

fn warn_failure(failure: &'static str, receipt: bool) {
    let context = if receipt {
        "receipt outstanding"
    } else {
        "no receipt outstanding"
    };
    tracing::warn!("management {failure}: {context}");
}

async fn send_frame(
    socket: &mut WebSocket,
    event: Result<String, serde_json::Error>,
    receipt: bool,
) -> bool {
    let Ok(event) = event else {
        warn_failure("event encoding failed", receipt);
        return false;
    };
    write_before_deadline(socket.send(Message::text(event)), WRITE_WAIT, receipt).await
}

async fn send_result(socket: &mut WebSocket, pending: Pending, disposition: Disposition) -> bool {
    drop(pending.reply);
    let event = Event::Result {
        operation: pending.operation,
        id: pending.id,
        disposition: wire_disposition(&disposition),
    };
    send_frame(socket, serde_json::to_string(&event), true).await
}

async fn report_owner_exit(socket: &mut WebSocket, pending: Option<Pending>, reason: &'static str) {
    if let Some(mut pending) = pending {
        let disposition = pending.reply.close_and_drain();
        if !send_result(socket, pending, disposition).await
            || matches!(disposition, Disposition::Unknown)
        {
            warn_failure(reason, true);
        }
    }
}

async fn manage(mut socket: WebSocket, manager: Arc<Manager>) {
    let mut tasks = manager.tasks.clone();
    let mut pending = None;
    loop {
        match send_snapshot(&mut socket, &manager, &mut tasks, pending.is_some()).await {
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
                    let owner_exit = manager.owner_exit().err();
                    let sent = send_result(&mut socket, finished, disposition).await;
                    if let Some(reason) = owner_exit {
                        if !sent || matches!(disposition, Disposition::Unknown) {
                            warn_failure(reason, true);
                        }
                        return;
                    }
                    if !sent {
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
                                    Err(Admission::Busy) => "busy",
                                    Err(Admission::OwnerGone(reason)) => {
                                        return report_owner_exit(&mut socket, pending, reason).await;
                                    }
                                },
                                Err(_) => "invalid",
                            }
                        }
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                        Some(Ok(Message::Binary(_) | Message::Text(_))) => "invalid",
                        Some(Err(_)) => {
                            warn_failure("socket receive failed", pending.is_some());
                            return;
                        }
                        Some(Ok(Message::Close(_))) | None => return,
                    };
                    let event = serde_json::to_string(&Event::Rejected { reason });
                    if !send_frame(&mut socket, event, pending.is_some()).await {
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
    async fn enqueue_requires_live_snapshot_publisher() {
        let (commands, mut owner) = mpsc::channel(1);
        let (publish, tasks) = watch::channel(Snapshot::default());
        let manager = Manager {
            guard: Arc::new(Guard::new("fixture".into(), 1)),
            slot: Arc::new(Semaphore::new(1)),
            commands,
            tasks,
        };
        drop(publish);
        let rejected = submit(&manager, Command::Create { request: 1.into() }).is_err();
        assert!(
            matches!(owner.try_recv(), Err(mpsc::error::TryRecvError::Empty)),
            "intent queued after publisher closed"
        );
        assert!(rejected);
    }

    #[derive(Clone, Default)]
    struct Messages(Arc<std::sync::Mutex<Vec<String>>>);

    impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Messages {
        fn on_event(
            &self,
            event: &tracing::Event<'_>,
            _: tracing_subscriber::layer::Context<'_, S>,
        ) {
            struct Message(String);
            impl tracing::field::Visit for Message {
                fn record_debug(
                    &mut self,
                    field: &tracing::field::Field,
                    value: &dyn std::fmt::Debug,
                ) {
                    if field.name() == "message" {
                        self.0 = format!("{value:?}");
                    }
                }
            }
            let mut message = Message(String::new());
            event.record(&mut message);
            self.0.lock().unwrap().push(message.0);
        }
    }

    #[tokio::test]
    async fn terminal_write_diagnostics_are_retained_at_warn() {
        use tracing_subscriber::{filter::LevelFilter, prelude::*};
        let messages = Messages::default();
        let subscriber = tracing_subscriber::registry()
            .with(LevelFilter::WARN)
            .with(messages.clone());
        let _guard = tracing::subscriber::set_default(subscriber);
        assert!(
            !write_before_deadline(
                std::future::ready(Err("private fixture error")),
                LIMIT,
                true
            )
            .await
        );
        assert!(
            !write_before_deadline(
                std::future::pending::<Result<(), ()>>(),
                Duration::ZERO,
                false
            )
            .await
        );
        assert!(write_before_deadline(std::future::ready(Ok::<(), ()>(())), LIMIT, false).await);
        warn_failure("event encoding failed", true);
        warn_failure("socket receive failed", false);
        warn_failure("snapshot_publisher_closed", true);
        warn_failure("command_receiver_closed", true);
        assert_eq!(
            *messages.0.lock().unwrap(),
            [
                "management socket write failed: receipt outstanding",
                "management socket write deadline elapsed: no receipt outstanding",
                "management event encoding failed: receipt outstanding",
                "management socket receive failed: no receipt outstanding",
                "management snapshot_publisher_closed: receipt outstanding",
                "management command_receiver_closed: receipt outstanding",
            ]
        );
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
