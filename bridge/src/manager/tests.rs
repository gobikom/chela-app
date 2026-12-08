use super::*;
use futures_util::task::noop_waker_ref;
use serde_json::{Value, json};
use std::{
    pin::{Pin, pin},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll},
};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
};

#[test]
fn snapshot_preserves_failed_start_and_unconfirmed_exit_together() {
    let failed = WireId::from(2);
    let tasks = [Task {
        task: failed.clone(),
        request: Some(3.into()),
        phase: Phase::FailedUnconfirmed,
    }];
    let event = serde_json::to_value(Event::Snapshot {
        tasks: &tasks,
        failed: Some(FailureIds::One(&failed)),
    })
    .unwrap();
    assert_eq!(
        event,
        json!({
            "type": "snapshot",
            "tasks": [{"task": "0000000000000002", "request": "0000000000000003",
                       "phase": "failed_unconfirmed"}],
            "failed": "0000000000000002"
        })
    );
}

type ReadHook = Box<dyn FnMut(&Message) + Send>;

struct Socket {
    input: mpsc::UnboundedReceiver<Message>,
    output: mpsc::UnboundedSender<Message>,
    stalled: bool,
    /// While set, every write stalls; the test flips it at a chosen moment.
    stall_writes: Option<Arc<AtomicBool>>,
    /// Fired the first time a write stalls, so a test waits for the stall, not for time.
    stall_reached: Option<oneshot::Sender<()>>,
    on_read: Option<ReadHook>,
    stall_on_ping: bool,
    block_pong_only: bool,
    pong_queued: bool,
    first_flush: Option<oneshot::Receiver<()>>,
    close_flush: Option<(oneshot::Receiver<()>, oneshot::Sender<()>)>,
    flush_started: Option<oneshot::Sender<()>>,
    exhaust_budget_after_gate: bool,
}

impl Stream for Socket {
    type Item = Result<Message, ()>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let message = std::task::ready!(self.input.poll_recv(cx));
        if let Some(message) = &message {
            if matches!(message, Message::Ping(_)) {
                self.stalled |= self.stall_on_ping;
                self.pong_queued = true;
            }
            if matches!(message, Message::Close(_))
                && let Some((release, started)) = self.close_flush.take()
            {
                self.first_flush = Some(release);
                self.flush_started = Some(started);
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
    fn poll_ready(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), ()>> {
        if self
            .stall_writes
            .as_ref()
            .is_some_and(|stall| stall.load(Ordering::Relaxed))
        {
            self.stalled = true;
        }
        if self.stalled {
            if let Some(reached) = self.stall_reached.take() {
                let _ = reached.send(());
            }
            Poll::Pending
        } else {
            Poll::Ready(Ok(()))
        }
    }
    fn start_send(mut self: Pin<&mut Self>, item: Message) -> Result<(), ()> {
        // An application write also drives the automatically queued Pong.
        self.pong_queued = false;
        self.output.send(item).map_err(|_| ())
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), ()>> {
        if let Some(started) = self.flush_started.take() {
            let _ = started.send(());
        }
        if let Some(gate) = &mut self.first_flush {
            std::task::ready!(Pin::new(gate).poll(cx)).map_err(|_| ())?;
            self.first_flush = None;
            if self.exhaust_budget_after_gate {
                while let Poll::Ready(permit) = tokio::task::coop::poll_proceed(cx) {
                    permit.made_progress();
                }
            }
        }
        if self.stalled || (self.block_pong_only && self.pong_queued) {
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
            stall_writes: None,
            stall_reached: None,
            on_read: None,
            stall_on_ping: false,
            block_pong_only: false,
            pong_queued: false,
            first_flush: None,
            close_flush: None,
            flush_started: None,
            exhaust_budget_after_gate: false,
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
async fn coalesced_publication_delivers_both_failed_generations() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start(&transport, false);
    assert_eq!(client.next().await, json!({"type":"snapshot","tasks":[]}));
    assert!(owner.publish(Snapshot {
        failed: StartupFailures::One(12.into()),
        ..Snapshot::default()
    }));
    // No yield between publications. The reader can observe only the newest snapshot.
    assert!(owner.publish(Snapshot {
        tasks: vec![Task {
            task: 13.into(),
            request: Some(7.into()),
            phase: Phase::Starting,
        }],
        failed: StartupFailures::Two([12.into(), 11.into()]),
    }));
    assert_eq!(
        client.next().await,
        json!({
            "type": "snapshot",
            "tasks": [{"task": "000000000000000d", "request": ID, "phase": "starting"}],
            "failed": ["000000000000000c", "000000000000000b"]
        })
    );
    owner.close();
    client.closed().await;
}

#[tokio::test(start_paused = true)]
async fn earned_result_precedes_close_and_no_late_snapshot_is_written() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start(&transport, false);
    assert_eq!(client.next().await, json!({"type":"snapshot","tasks":[]}));
    client.submit("create").await;
    let work = owner.try_dispatch().unwrap();
    assert!(work.complete(Disposition::Accepted));
    assert!(owner.publish(Snapshot {
        failed: StartupFailures::One(7.into()),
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
    let (release, first_flush) = oneshot::channel();
    let mut client = Client::start_with(&transport, |socket| {
        socket.first_flush = Some(first_flush);
        socket.exhaust_budget_after_gate = true;
    });
    assert_eq!(client.next().await, json!({"type":"snapshot","tasks":[]}));
    // The first write started but cannot flush. Make both the next observation
    // tick and peer Close eligible before the carrier can select another frame.
    time::advance(OBSERVE_EVERY * 2).await;
    assert!(owner.publish(Snapshot {
        failed: StartupFailures::One(7.into()),
        ..Snapshot::default()
    }));
    client.input.send(Message::Close(None)).unwrap();
    release.send(()).unwrap();
    client.closed().await;
    assert!(transport.connect().is_ok());
}

#[tokio::test(start_paused = true)]
async fn peer_close_fences_dispatch_while_acknowledgement_flush_holds_lease() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let (release, flush_gate) = oneshot::channel();
    let (started, flush_started) = oneshot::channel();
    let mut client = Client::start_with(&transport, move |socket| {
        socket.close_flush = Some((flush_gate, started));
    });
    assert_eq!(client.next().await["type"], "snapshot");
    client.submit("create").await;
    let dispatch = owner.try_dispatch().unwrap();

    client.input.send(Message::Close(None)).unwrap();
    time::timeout(Duration::from_secs(1), flush_started)
        .await
        .expect("carrier must try flushing peer Close")
        .expect("carrier dropped the close flush without polling");
    assert!(!dispatch.complete(Disposition::Accepted));
    assert!(matches!(transport.connect(), Err(LeaseError::Busy)));

    release.send(()).unwrap();
    client.closed().await;
    assert!(transport.connect().is_ok());
}

#[tokio::test(start_paused = true)]
async fn earned_receipt_gets_the_write_attempt_before_a_standalone_pong_flush() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start_with(&transport, |socket| {
        socket.block_pong_only = true;
        socket.on_read = Some(Box::new(move |message| {
            if matches!(message, Message::Ping(_)) {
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
        .send(Message::Ping(Default::default()))
        .unwrap();
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"create","id":ID,"disposition":"accepted"})
    );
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
async fn stalled_receipt_write_releases_the_lease_at_the_write_deadline() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let stall = Arc::new(AtomicBool::new(false));
    let (reached, stall_reached) = oneshot::channel();
    let mut client = Client::start_with(&transport, |socket| {
        socket.stall_writes = Some(stall.clone());
        socket.stall_reached = Some(reached);
    });
    assert_eq!(client.next().await["type"], "snapshot");
    // `submit` reads the busy rejection; only the receipt write stalls.
    client.submit("create").await;
    stall.store(true, Ordering::Relaxed);
    assert!(
        owner
            .try_dispatch()
            .unwrap()
            .complete(Disposition::Accepted)
    );
    // Nothing wakes the manage loop on `complete`; it re-observes on its tick, so the write
    // deadline runs from the first tick, not from `complete`. The paused clock advances
    // while this waits, up to the tick.
    time::timeout(Duration::from_secs(1), stall_reached)
        .await
        .expect("carrier must attempt the receipt write")
        .unwrap();
    assert!(
        client.output.try_recv().is_err(),
        "the receipt write must be stalled"
    );
    time::advance(WRITE_WAIT - Duration::from_millis(1)).await;
    assert!(matches!(transport.connect(), Err(LeaseError::Busy)));
    time::advance(Duration::from_millis(1)).await;
    tokio::task::yield_now().await;
    assert!(
        client.task.is_finished(),
        "the session ends at the write deadline"
    );
    client.closed().await;
    assert!(transport.connect().is_ok());
}

#[tokio::test(start_paused = true)]
async fn held_close_flush_releases_the_lease_at_the_write_deadline() {
    let (_owner, transport) = manager_owner::channel(Snapshot::default());
    // The release sender stays alive and unused, so the flush gate never opens.
    let (_release, flush_gate) = oneshot::channel();
    let (started, flush_started) = oneshot::channel();
    let mut client = Client::start_with(&transport, move |socket| {
        socket.close_flush = Some((flush_gate, started));
    });
    assert_eq!(client.next().await["type"], "snapshot");
    client.input.send(Message::Close(None)).unwrap();
    flush_started
        .await
        .expect("carrier must try flushing peer Close");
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
