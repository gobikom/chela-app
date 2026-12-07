use super::*;
use futures_util::task::noop_waker_ref;
use serde_json::{Value, json};
use std::{
    pin::{Pin, pin},
    task::{Context, Poll},
};
use tokio::{sync::mpsc, task::JoinHandle};

type ReadHook = Box<dyn FnMut(&Message) + Send>;

struct Socket {
    input: mpsc::UnboundedReceiver<Message>,
    output: mpsc::UnboundedSender<Message>,
    stalled: bool,
    on_read: Option<ReadHook>,
    on_send: Option<Box<dyn FnOnce() + Send>>,
    stall_on_ping: bool,
}

impl Stream for Socket {
    type Item = Result<Message, ()>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let message = std::task::ready!(self.input.poll_recv(cx));
        if let Some(message) = &message {
            if self.stall_on_ping && matches!(message, Message::Ping(_)) {
                self.stalled = true;
            }
            if let Some(on_read) = &mut self.on_read {
                on_read(message);
            }
        }
        Poll::Ready(message.map(Ok))
    }
}

impl Sink<Message> for Socket {
    type Error = ();
    fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), ()>> {
        if self.stalled {
            Poll::Pending
        } else {
            Poll::Ready(Ok(()))
        }
    }
    fn start_send(mut self: Pin<&mut Self>, item: Message) -> Result<(), ()> {
        if let Some(on_send) = self.on_send.take() {
            on_send();
        }
        self.output.send(item).map_err(|_| ())
    }
    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), ()>> {
        if self.stalled {
            Poll::Pending
        } else {
            Poll::Ready(Ok(()))
        }
    }
    fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), ()>> {
        self.poll_flush(cx)
    }
}

struct Client {
    input: mpsc::UnboundedSender<Message>,
    output: mpsc::UnboundedReceiver<Message>,
    task: JoinHandle<()>,
}

impl Client {
    fn start(transport: &Transport, stalled: bool) -> Self {
        Self::start_with(transport, |socket| socket.stalled = stalled)
    }

    fn start_with(transport: &Transport, configure: impl FnOnce(&mut Socket)) -> Self {
        let (input, server_input) = mpsc::unbounded_channel();
        let (server_output, output) = mpsc::unbounded_channel();
        let mut socket = Socket {
            input: server_input,
            output: server_output,
            stalled: false,
            on_read: None,
            on_send: None,
            stall_on_ping: false,
        };
        configure(&mut socket);
        let task = tokio::spawn(manage(socket, transport.connect().unwrap()));
        Self {
            input,
            output,
            task,
        }
    }

    async fn next(&mut self) -> Value {
        let msg = time::timeout(Duration::from_secs(3), self.output.recv())
            .await
            .expect("next carrier frame deadline")
            .expect("carrier still connected");
        let Message::Text(text) = msg else {
            panic!("expected text frame")
        };
        serde_json::from_str(text.as_str()).unwrap()
    }

    async fn submit(&mut self, operation: &str) {
        let field = if operation == "create" {
            "request"
        } else {
            "task"
        };
        let msg = json!({"type": operation, (field): ID});
        self.input.send(Message::text(msg.to_string())).unwrap();
        // FIFO input plus the following busy response proves the prior submit
        // ran. Do not use sleeps as dispatch/admission barriers.
        self.input.send(Message::text(msg.to_string())).unwrap();
        assert_eq!(
            self.next().await,
            json!({"type":"rejected","reason":"busy"})
        );
    }

    async fn closed(mut self) {
        assert!(
            time::timeout(Duration::from_secs(3), self.output.recv())
                .await
                .unwrap()
                .is_none()
        );
        self.task.await.unwrap();
    }
}

const ID: &str = "0000000000000007";

#[tokio::test(start_paused = true)]
async fn earned_result_precedes_close_and_no_late_snapshot_is_written() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start(&transport, false);
    assert_eq!(client.next().await, json!({"type":"snapshot","tasks":[]}));
    client.submit("create").await;
    let work = owner.try_dispatch().unwrap();
    assert!(work.complete(Disposition::Accepted));
    assert!(owner.publish(Snapshot {
        failed: Some(7.into()),
        ..Snapshot::default()
    }));
    owner.close();
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"create","id":ID,"disposition":"accepted"})
    );
    client.closed().await;
    assert!(matches!(transport.connect(), Err(LeaseError::Closed)));
}

#[tokio::test(start_paused = true)]
async fn close_before_first_observation_suppresses_initial_snapshot() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let client = Client::start(&transport, false);
    owner.close();
    client.closed().await;
}

#[tokio::test(start_paused = true)]
async fn peer_close_is_read_before_a_second_snapshot() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let owner = Arc::new(owner);
    let mut client = Client::start_with(&transport, |socket| {
        socket.on_send = Some(Box::new({
            let owner = owner.clone();
            move || {
                assert!(owner.publish(Snapshot {
                    failed: Some(7.into()),
                    ..Snapshot::default()
                }));
            }
        }));
    });
    client.input.send(Message::Close(None)).unwrap();
    assert_eq!(client.next().await, json!({"type":"snapshot","tasks":[]}));
    client.closed().await;
    assert!(transport.connect().is_ok());
}

#[tokio::test(start_paused = true)]
async fn receipt_earned_during_input_read_is_sent_before_rejection() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start_with(&transport, |socket| {
        socket.on_read = Some(Box::new(move |message| {
            if matches!(message, Message::Binary(_)) {
                assert!(
                    owner
                        .try_dispatch()
                        .unwrap()
                        .complete(Disposition::Accepted)
                );
            }
        }));
    });
    assert_eq!(client.next().await["type"], "snapshot");
    client.submit("create").await;
    client
        .input
        .send(Message::Binary(Default::default()))
        .unwrap();
    assert_eq!(client.next().await["disposition"], "accepted");
    assert_eq!(
        client.next().await,
        json!({"type":"rejected","reason":"invalid"})
    );
}

#[tokio::test(start_paused = true)]
async fn blocked_ping_flush_releases_the_lease_at_the_write_deadline() {
    let (_owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start_with(&transport, |socket| socket.stall_on_ping = true);
    assert_eq!(client.next().await["type"], "snapshot");
    client
        .input
        .send(Message::Ping(Default::default()))
        .unwrap();
    tokio::task::yield_now().await;
    time::advance(WRITE_WAIT - Duration::from_millis(1)).await;
    assert!(matches!(transport.connect(), Err(LeaseError::Busy)));
    time::advance(Duration::from_millis(1)).await;
    client.closed().await;
    assert!(transport.connect().is_ok());
}

#[tokio::test(start_paused = true)]
async fn disconnect_cancels_old_receipt_and_same_id_different_operation_is_not_replayed() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut old = Client::start(&transport, false);
    assert_eq!(old.next().await["type"], "snapshot");
    old.submit("create").await;
    let work = owner.try_dispatch().unwrap();
    old.input.send(Message::Close(None)).unwrap();
    old.closed().await;
    let mut replacement = Client::start(&transport, false);
    assert_eq!(replacement.next().await["type"], "snapshot");
    replacement.submit("close").await;
    assert!(!work.complete(Disposition::Accepted));
    assert!(owner.try_dispatch().is_none());
    drop(work);
    let next = owner.try_dispatch().unwrap();
    assert_eq!(next.command(), &Command::Close { task: 7.into() });
    assert!(next.complete(Disposition::Denied));
    assert_eq!(
        replacement.next().await,
        json!({"type":"result","operation":"close","id":ID,"disposition":"denied"})
    );
    replacement.input.send(Message::Close(None)).unwrap();
    replacement.closed().await;
    let mut fresh = Client::start(&transport, false);
    assert_eq!(fresh.next().await["type"], "snapshot");
    assert!(owner.try_dispatch().is_none());
    owner.close();
    fresh.closed().await;
}

#[tokio::test]
async fn elapsed_receipt_yields_unknown_and_cannot_be_sent_again() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start(&transport, false);
    assert_eq!(client.next().await["type"], "snapshot");
    client.submit("create").await;
    let work = owner.try_dispatch().unwrap();
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"create","id":ID,"disposition":"unknown"})
    );
    assert!(!work.complete(Disposition::Accepted));
    owner.close();
    client.closed().await;
}

#[tokio::test(start_paused = true)]
async fn deadline_branch_is_independent_of_observation_tick() {
    let now = time::Instant::now();
    let until = now + Duration::from_millis(7);
    let mut timer = pin!(wait_deadline(Some(until.into_std())));
    let mut cx = Context::from_waker(noop_waker_ref());
    assert!(timer.as_mut().poll(&mut cx).is_pending());
    time::advance(Duration::from_millis(6)).await;
    assert!(timer.as_mut().poll(&mut cx).is_pending());
    time::advance(Duration::from_millis(1)).await;
    assert!(timer.as_mut().poll(&mut cx).is_ready());
    assert!(time::Instant::now() < now + OBSERVE_EVERY);
}

#[tokio::test(start_paused = true)]
async fn abort_releases_interval_and_lease_and_blocked_write_is_bounded() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start(&transport, false);
    assert_eq!(client.next().await["type"], "snapshot");
    client.submit("create").await;
    client.task.abort();
    assert!(client.task.await.unwrap_err().is_cancelled());
    assert!(owner.try_dispatch().is_none());
    assert!(owner.publish(Snapshot::default()));
    time::advance(OBSERVE_EVERY * 4).await;
    assert!(client.output.recv().await.is_none());

    let stalled = Client::start(&transport, true);
    assert!(matches!(transport.connect(), Err(LeaseError::Busy)));
    tokio::task::yield_now().await;
    time::advance(WRITE_WAIT - Duration::from_millis(1)).await;
    assert!(!stalled.task.is_finished());
    time::advance(Duration::from_millis(1)).await;
    stalled.closed().await;
    assert!(transport.connect().is_ok());
}
