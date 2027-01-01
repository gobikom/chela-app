use super::*;
use crate::folder::AskCommands;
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
        continue_failed: &[],
        tasks: &tasks,
        failed: Some(FailureIds::One(&failed)),
        recent_folders: &["~/a".into()],
        sandbox_choice: true,
        models: vec![ModelEntry {
            id: "glm-5.2",
            provider: Provider::Zai,
            pictures: None,
        }],
        default_model: Some("glm-5.2"),
        preferences: None,
        preferences_revision: None,
        bots: None,
        bots_revision: None,
        setup_check: None,
        allow_all_failed: &[],
        ask_available: None,
    })
    .unwrap();
    assert_eq!(
        event,
        json!({
            "type": "snapshot",
            "tasks": [{"task": "0000000000000002", "request": "0000000000000003",
                       "phase": "failed_unconfirmed"}],
            "failed": "0000000000000002",
            "recent_folders": ["~/a"],
            "sandbox_choice": true,
            "models": [{"id": "glm-5.2", "provider": "zai"}],
            "default_model": "glm-5.2"
        })
    );
}

#[test]
fn setup_check_absent_preserves_snapshot_bytes() {
    let snapshot = Event::Snapshot {
        continue_failed: &[],
        tasks: &[],
        failed: None,
        recent_folders: &[],
        sandbox_choice: false,
        models: vec![],
        default_model: None,
        preferences: None,
        preferences_revision: None,
        bots: None,
        bots_revision: None,
        setup_check: None,
        allow_all_failed: &[],
        ask_available: None,
    };
    assert_eq!(
        serde_json::to_string(&snapshot).unwrap(),
        r#"{"type":"snapshot","tasks":[],"recent_folders":[],"sandbox_choice":false,"models":[],"default_model":null}"#
    );
}

#[tokio::test(start_paused = true)]
async fn setup_check_snapshot_omits_unrepresentable_launch_versions() {
    use crate::setup_check::{ChelaCode, ChelaVersion, ConfigCode, FolderCode, SignInCode};
    for (launch_version, expected_version) in [
        (
            "1.9999.9999",
            Some(json!({"major": 1, "minor": 9999, "patch": 9999})),
        ),
        ("1.51.10000", None),
        ("1.10000.0", None),
    ] {
        assert!(crate::wire::supported_version(launch_version));
        let version = ChelaVersion::from_start(&json!({"version": launch_version}));
        assert_eq!(
            version.map(|v| serde_json::to_value(v).unwrap()),
            expected_version
        );
        let (owner, transport) = manager_owner::channel(Snapshot {
            setup_check: version.map(|version| SetupCheck {
                chela: ChelaCode::Works,
                version,
                config: ConfigCode::Complete,
                sign_in: SignInCode::NoProblemSeen,
                folder: FolderCode::Ok,
            }),
            ..Snapshot::default()
        });
        let mut client = Client::start(&transport, false);
        let mut expected = empty();
        if let Some(version) = expected_version {
            expected["setup_check"] = json!({
                "chela": {"state": "ok", "code": "works", "version": version},
                "config": {"state": "ok", "code": "complete"},
                "sign_in": {"state": "ok", "code": "no_problem_seen"},
                "folder": {"state": "ok", "code": "ok"}
            });
        }
        assert_eq!(client.next().await, expected);
        owner.close();
        client.closed().await;
    }
}

/// The snapshot frame of `Snapshot::default()`.
fn empty() -> Value {
    json!({"type":"snapshot","tasks":[],"recent_folders":[],"sandbox_choice":false,"models":[],"default_model":null})
}

type ReadHook = Box<dyn FnMut(&Message) + Send>;

struct Socket {
    input: mpsc::UnboundedReceiver<Message>,
    output: mpsc::UnboundedSender<Message>,
    stalled: bool,
    /// While set, every write stalls; the test flips it at a chosen moment.
    stall_writes: Option<Arc<AtomicBool>>,
    /// Receives the frame that stalls (and is not forwarded to `output`), so a test waits
    /// for the stall, not for time, and can assert which frame it was.
    stall_reached: Option<oneshot::Sender<Message>>,
    /// Frames written so far; `gate_at_frame` is matched against it.
    sent: usize,
    on_read: Option<ReadHook>,
    stall_on_ping: bool,
    block_pong_only: bool,
    pong_queued: bool,
    first_flush: Option<oneshot::Receiver<()>>,
    close_flush: Option<(oneshot::Receiver<()>, oneshot::Sender<()>)>,
    flush_started: Option<oneshot::Sender<()>>,
    exhaust_budget_after_gate: bool,
    /// Hold the flush of frame `.0` (0-based) until `.1` fires; the frame is already visible.
    /// `.2` fires once that flush is first polled, i.e. once the write is provably in flight.
    gate_at_frame: Option<(usize, oneshot::Receiver<()>, oneshot::Sender<()>)>,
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
    fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), ()>> {
        if self.stalled {
            Poll::Pending
        } else {
            Poll::Ready(Ok(()))
        }
    }
    fn start_send(mut self: Pin<&mut Self>, item: Message) -> Result<(), ()> {
        if !self.stalled
            && self
                .stall_writes
                .as_ref()
                .is_some_and(|stall| stall.load(Ordering::Relaxed))
        {
            // This frame is the one held at the write deadline: capture it, never forward.
            self.stalled = true;
            if let Some(reached) = self.stall_reached.take() {
                let _ = reached.send(item);
            }
            return Ok(());
        }
        // An application write also drives the automatically queued Pong.
        self.pong_queued = false;
        if self
            .gate_at_frame
            .as_ref()
            .is_some_and(|(frame, ..)| *frame == self.sent)
            && let Some((_, gate, started)) = self.gate_at_frame.take()
        {
            self.first_flush = Some(gate);
            self.flush_started = Some(started);
        }
        self.sent += 1;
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
        Self::start_checked(transport, Checks::HOST, configure)
    }

    fn start_checked(
        transport: &Transport,
        checks: Checks,
        configure: impl FnOnce(&mut Socket),
    ) -> Self {
        let (input, server_input) = mpsc::unbounded_channel();
        let (server_output, output) = mpsc::unbounded_channel();
        let mut socket = Socket {
            input: server_input,
            output: server_output,
            stalled: false,
            stall_writes: None,
            stall_reached: None,
            sent: 0,
            on_read: None,
            stall_on_ping: false,
            block_pong_only: false,
            pong_queued: false,
            first_flush: None,
            close_flush: None,
            flush_started: None,
            exhaust_budget_after_gate: false,
            gate_at_frame: None,
        };
        configure(&mut socket);
        let task = tokio::spawn(manage(socket, transport.connect().unwrap(), checks));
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
    assert_eq!(client.next().await, empty());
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
        ..Snapshot::default()
    }));
    assert_eq!(
        client.next().await,
        json!({
            "type": "snapshot",
            "tasks": [{"task": "000000000000000d", "request": ID, "phase": "starting"}],
            "failed": ["000000000000000c", "000000000000000b"],
            "recent_folders": [],
            "sandbox_choice": false,
            "models": [],
            "default_model": null
        })
    );
    owner.close();
    client.closed().await;
}

#[tokio::test(start_paused = true)]
async fn earned_result_precedes_close_and_no_late_snapshot_is_written() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start(&transport, false);
    assert_eq!(client.next().await, empty());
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
    assert_eq!(client.next().await, empty());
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
    let frame = time::timeout(Duration::from_secs(1), stall_reached)
        .await
        .expect("carrier must attempt the receipt write")
        .unwrap();
    let Message::Text(text) = frame else {
        panic!("the stalled frame must be a text frame")
    };
    assert_eq!(
        serde_json::from_str::<Value>(text.as_str()).unwrap(),
        json!({"type":"result","operation":"create","id":ID,"disposition":"accepted"}),
        "the frame held at the write deadline must be the receipt"
    );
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

/// Fixture token for the `/manage` guard test; no warning may ever carry it.
const TOKEN: &str = "fixture-token-103";
/// Real-time deadline for the loopback test's network awaits.
const WAIT: Duration = Duration::from_secs(5);

/// The positive control `during_all` emits through the production `warn_failure` callsite.
const CONTROL: &str = "management capture control: no receipt outstanding";

/// WARN-or-worse events the calling thread emits while `f` runs, each rendered with every
/// field (`message` first, then `name=value`), so a payload passed as a field is visible.
/// `lifecycle::warnings::during` records only the message text, which cannot show that.
///
/// Before `f`, one control warning goes through the same callsite the carrier uses. The
/// returned flag says whether it was captured; when it is not, the capture is blind and an
/// empty result proves nothing. The control is removed from the returned events.
fn during_all<T>(f: impl FnOnce() -> T) -> (T, Vec<String>, bool) {
    use std::sync::Mutex;
    use tracing::{
        Event, Level, Subscriber,
        field::{Field, Visit},
    };
    use tracing_subscriber::{
        layer::{Context, Layer, SubscriberExt},
        registry,
    };

    struct Fields(String);
    impl Visit for Fields {
        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            if !self.0.is_empty() {
                self.0.push(' ');
            }
            if field.name() == "message" {
                self.0.push_str(&format!("{value:?}"));
            } else {
                self.0.push_str(&format!("{}={value:?}", field.name()));
            }
        }
    }
    struct Seen(Arc<Mutex<Vec<String>>>);
    impl<S: Subscriber> Layer<S> for Seen {
        fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
            // `Level` orders by verbosity: ERROR < WARN < INFO.
            if *event.metadata().level() <= Level::WARN {
                let mut fields = Fields(String::new());
                event.record(&mut fields);
                self.0.lock().unwrap().push(fields.0);
            }
        }
    }

    let seen = Arc::new(Mutex::new(Vec::new()));
    let out = tracing::subscriber::with_default(registry().with(Seen(seen.clone())), || {
        // Re-evaluate every callsite against this subscriber: a callsite first reached by a
        // concurrent un-subscribed test would otherwise stay cached as disabled.
        tracing::callsite::rebuild_interest_cache();
        super::warn_failure("capture control", false);
        f()
    });
    let mut warned = seen.lock().unwrap().clone();
    let live = warned.first().is_some_and(|first| first == CONTROL);
    if live {
        warned.remove(0);
    }
    (out, warned, live)
}

/// Runs `make()` on a current-thread runtime and returns the diagnostics it emitted.
///
/// The scenario is self-contained. It is repeated only while the capture was blind (the
/// control warning from `during_all` was not seen: tracing's process-wide callsite cache can
/// still hide a capture under heavy parallel load). A live capture is never retried, so a
/// scenario that emits too few or too many warnings fails in the caller's exact assertion.
pub(crate) fn capture<F: Future>(paused: bool, make: impl Fn() -> F) -> (F::Output, Vec<String>) {
    let mut attempts = 0;
    loop {
        let mut builder = tokio::runtime::Builder::new_current_thread();
        builder.enable_all();
        if paused {
            builder.start_paused(true);
        }
        let rt = builder.build().unwrap();
        let (out, warned, live) = during_all(|| rt.block_on(make()));
        attempts += 1;
        if live {
            return (out, warned);
        }
        assert!(
            attempts < 20,
            "capture stayed blind for {attempts} attempts; control warning never seen"
        );
    }
}

/// The real carrier deadlines, visible to the mounted-route tests (the consts are private).
pub(crate) const RECEIPT_DEADLINE: Duration = RECEIPT_WAIT;
pub(crate) const WRITE_DEADLINE: Duration = WRITE_WAIT;
pub(crate) const OBSERVE_INTERVAL: Duration = OBSERVE_EVERY;

/// No intent id, token or URL may appear in a diagnostic, in the message or any field.
fn warned_clean(warned: &[String]) {
    for warning in warned {
        for secret in [ID, TOKEN, "ws://", "http://", "#t="] {
            assert!(
                !warning.contains(secret),
                "warning leaks {secret:?}: {warning}"
            );
        }
    }
}

#[test]
fn owner_loss_during_inflight_write_still_delivers_accepted() {
    let ((), warned) = capture(true, || async {
        let (owner, transport) = manager_owner::channel(Snapshot::default());
        let (release, gate) = oneshot::channel();
        let (started, flush_started) = oneshot::channel();
        // Frame 0 is the snapshot and frame 1 the busy rejection `submit` reads.
        let mut client = Client::start_with(&transport, |socket| {
            socket.gate_at_frame = Some((2, gate, started));
        });
        assert_eq!(client.next().await["type"], "snapshot");
        client.submit("create").await;
        let work = owner.try_dispatch().unwrap();
        assert!(owner.publish(Snapshot {
            failed: StartupFailures::One(7.into()),
            ..Snapshot::default()
        }));
        // The next observation writes the new snapshot; its flush is held open.
        time::advance(OBSERVE_EVERY).await;
        assert_eq!(client.next().await["type"], "snapshot");
        // Positive proof the write is in flight: the carrier polled the gated flush. If the
        // frame order ever shifts and the gate misses, `started` never fires and this
        // times out instead of degrading into the plain earned-before-close test.
        time::timeout(WAIT, flush_started)
            .await
            .expect("the gated snapshot flush was never polled")
            .expect("carrier dropped the gated socket");
        // The earned receipt and the owner loss both land while that write is in flight.
        assert!(work.complete(Disposition::Accepted));
        owner.close();
        // The flush is pending on the gate, so the receipt cannot be written before the
        // release. The yields only give a wrongly ungated carrier room to show itself.
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert!(
            matches!(
                client.output.try_recv(),
                Err(mpsc::error::TryRecvError::Empty)
            ),
            "result passed a held write"
        );
        release.send(()).unwrap();
        assert_eq!(
            client.next().await,
            json!({"type":"result","operation":"create","id":ID,"disposition":"accepted"})
        );
        client.closed().await;
        assert!(matches!(transport.connect(), Err(LeaseError::Closed)));
    });
    assert!(warned.is_empty(), "{warned:?}");
}

#[test]
fn owner_close_with_pending_intent_yields_unknown_once() {
    let ((), warned) = capture(true, || async {
        // Dispatched, never completed.
        let (owner, transport) = manager_owner::channel(Snapshot::default());
        let mut client = Client::start(&transport, false);
        assert_eq!(client.next().await["type"], "snapshot");
        client.submit("create").await;
        let work = owner.try_dispatch().unwrap();
        owner.close();
        assert_eq!(
            client.next().await,
            json!({"type":"result","operation":"create","id":ID,"disposition":"unknown"})
        );
        client.closed().await;
        assert!(!work.complete(Disposition::Accepted));

        // Queued, never dispatched.
        let (owner, transport) = manager_owner::channel(Snapshot::default());
        let mut client = Client::start(&transport, false);
        assert_eq!(client.next().await["type"], "snapshot");
        client.submit("create").await;
        owner.close();
        assert_eq!(client.next().await["disposition"], "unknown");
        client.closed().await;
        assert!(owner.try_dispatch().is_none());
    });
    // One `owner_closed` diagnostic per session, with no id.
    assert_eq!(warned.len(), 2, "{warned:?}");
    assert!(
        warned.iter().all(|w| w.contains(OWNER_CLOSED)),
        "{warned:?}"
    );
    warned_clean(&warned);
}

#[test]
fn expired_write_session_is_replaced_by_a_working_session() {
    let ((), warned) = capture(true, || async {
        let (owner, transport) = manager_owner::channel(Snapshot::default());
        let stalled = Client::start(&transport, true);
        tokio::task::yield_now().await;
        time::advance(WRITE_WAIT - Duration::from_millis(1)).await;
        assert!(matches!(transport.connect(), Err(LeaseError::Busy)));
        time::advance(Duration::from_millis(1)).await;
        stalled.closed().await;

        // The released permit yields a fully working session.
        let mut next = Client::start(&transport, false);
        assert_eq!(next.next().await, empty());
        next.submit("close").await;
        assert!(owner.try_dispatch().unwrap().complete(Disposition::Denied));
        assert_eq!(
            next.next().await,
            json!({"type":"result","operation":"close","id":ID,"disposition":"denied"})
        );
        assert_eq!(next.next().await, empty());
        owner.close();
        next.closed().await;
    });
    assert_eq!(warned.len(), 1, "{warned:?}");
    assert!(warned[0].contains("write deadline elapsed"), "{warned:?}");
    warned_clean(&warned);
}

#[test]
fn manage_upgrade_refuses_missing_or_wrong_token() {
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{Error, client::IntoClientRequest},
    };
    let ((), warned) = capture(false, || async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (app, owner) = router(
            Arc::new(Guard::new(TOKEN.into(), port)),
            Snapshot::default(),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let request = |protocol: Option<String>, origin: String| {
            let mut request = format!("ws://127.0.0.1:{port}/manage")
                .into_client_request()
                .unwrap();
            let headers = request.headers_mut();
            headers.insert("origin", origin.parse().unwrap());
            if let Some(protocol) = protocol {
                headers.insert("sec-websocket-protocol", protocol.parse().unwrap());
            }
            request
        };
        let local = format!("http://127.0.0.1:{port}");
        let refused = |label: &'static str, request, status| async move {
            match time::timeout(WAIT, connect_async(request))
                .await
                .unwrap_or_else(|_| panic!("{label}: no answer within the deadline"))
            {
                Err(Error::Http(response)) => assert_eq!(response.status(), status, "{label}"),
                other => panic!("{label}: upgrade not refused: {:?}", other.map(|_| ())),
            }
        };
        // Host is checked before Origin and token, so a bad Host wins over both.
        for (label, protocol) in [
            ("wrong host", Some(format!("chela.v1.{TOKEN}"))),
            (
                "wrong host, origin and token",
                Some("chela.v1.wrong".to_owned()),
            ),
        ] {
            let origin = if label == "wrong host" {
                local.clone()
            } else {
                "http://evil.invalid".to_owned()
            };
            let mut bad = request(protocol, origin);
            bad.headers_mut()
                .insert("host", "evil.invalid".parse().unwrap());
            refused(label, bad, 421).await;
        }
        for (label, protocol, origin, status) in [
            ("no protocol", None, local.clone(), 401),
            (
                "wrong token",
                Some("chela.v1.wrong".to_owned()),
                local.clone(),
                401,
            ),
            (
                "empty token",
                Some("chela.v1.".to_owned()),
                local.clone(),
                401,
            ),
            (
                "token prefix",
                Some(format!("chela.v1.{}", &TOKEN[..TOKEN.len() - 1])),
                local.clone(),
                401,
            ),
            (
                "wrong origin",
                Some(format!("chela.v1.{TOKEN}")),
                "http://evil.invalid".to_owned(),
                403,
            ),
            // Origin is checked before the token.
            (
                "wrong origin and token",
                Some("chela.v1.wrong".to_owned()),
                "http://evil.invalid".to_owned(),
                403,
            ),
        ] {
            refused(label, request(protocol, origin), status).await;
        }
        // The refusals never took the lease: the right credentials still connect.
        let (mut ws, _) = time::timeout(
            WAIT,
            connect_async(request(Some(format!("chela.v1.{TOKEN}")), local.clone())),
        )
        .await
        .expect("authorised upgrade deadline")
        .unwrap();
        let Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text)))) =
            time::timeout(WAIT, ws.next()).await
        else {
            panic!("expected the initial snapshot")
        };
        assert_eq!(
            serde_json::from_str::<Value>(text.as_str()).unwrap(),
            empty()
        );
        let good = || request(Some(format!("chela.v1.{TOKEN}")), local.clone());
        // The live session holds the lease: a second authorised upgrade is a conflict.
        refused("second session", good(), 409).await;
        // A closed owner is reported ahead of the held lease.
        owner.close();
        refused("owner closed", good(), 503).await;
        assert!(!server.is_finished(), "the server must still be serving");
        server.abort();
    });
    assert!(warned.is_empty(), "{warned:?}");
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
    assert_eq!(replacement.next().await["type"], "snapshot");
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
    // Every result frame is followed by a snapshot frame (#369).
    assert_eq!(client.next().await["type"], "snapshot");
    assert!(!work.complete(Disposition::Accepted));
    owner.close();
    client.closed().await;
}

#[test]
fn admission_expires_undispatched_work_at_its_first_deadline() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut lease = transport.connect().unwrap();
    let mut pending = None;
    // Admission uses std::time, not the paused Tokio clock. Bracket only the
    // synchronous call and sample the receipt at explicit instants below.
    let before = Instant::now();
    assert_eq!(
        admit(&mut lease, &mut pending, Command::Close { task: 7.into() }),
        None
    );
    let after = Instant::now();
    let first = pending.unwrap().deadline;
    let budget = Duration::from_secs(2);
    assert!((before + budget..=after + budget).contains(&first));

    let pending = Receipt::Pending { deadline: first };
    assert_eq!(lease.receipt_at(before), pending);
    assert_eq!(lease.receipt_at(first - Duration::from_nanos(1)), pending);
    assert_eq!(
        lease.receipt_at(first),
        Receipt::Ready(Disposition::Unknown)
    );
    assert!(owner.try_dispatch().is_none());
    assert_eq!(lease.take_result(), Some(Disposition::Unknown));
    assert_eq!(lease.take_result(), None);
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
    // paused clock: virtual time, deterministic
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

fn host(sandbox_choice: bool) -> Checks {
    Checks {
        sandbox_choice,
        ..Checks::HOST
    }
}

/// Sends one create and returns the carrier's next frame.
async fn create_reply(client: &mut Client, frame: &Value) -> Value {
    client.input.send(Message::text(frame.to_string())).unwrap();
    client.next().await
}

async fn dispatched_command(owner: &Owner) -> Command {
    let work = time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(work) = owner.try_dispatch() {
                return work;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .expect("the create reached the owner");
    let command = match work.command() {
        Command::Create { request, start } => Command::Create {
            request: request.clone(),
            start: start.clone(),
        },
        Command::Close { task } => Command::Close { task: task.clone() },
        Command::Preferences {
            request,
            base,
            language,
            sandbox,
            model,
            theme,
            text_size,
            notifications,
            sidebar_collapsed,
            ask_commands,
        } => Command::Preferences {
            request: request.clone(),
            base: *base,
            language: *language,
            sandbox: *sandbox,
            model: model.clone(),
            theme: *theme,
            text_size: *text_size,
            notifications: *notifications,
            sidebar_collapsed: *sidebar_collapsed,
            ask_commands: *ask_commands,
        },
        Command::Bots {
            request,
            base,
            bots,
        } => Command::Bots {
            request: request.clone(),
            base: *base,
            bots: bots.clone(),
        },
    };
    assert!(work.complete(Disposition::Accepted));
    command
}

#[tokio::test]
async fn minimal_create_means_launch_folder_and_default_preset() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, empty());
    client.submit("create").await;
    assert_eq!(
        dispatched_command(&owner).await,
        Command::Create {
            request: 7.into(),
            start: Box::default(),
        }
    );
    owner.close();
}

#[tokio::test]
async fn create_with_options_reaches_the_owner_validated_and_canonical() {
    let dir = tempfile::tempdir().unwrap();
    let canonical = std::fs::canonicalize(dir.path()).unwrap();
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, empty());
    let frame = json!({"type":"create","request":ID,"folder":format!("{}/.", dir.path().display()),
        "sandbox":"danger-full-access","confirm_full_access":true});
    client.input.send(Message::text(frame.to_string())).unwrap();
    let Command::Create { start, .. } = dispatched_command(&owner).await else {
        panic!("create expected")
    };
    assert_eq!(start.folder.as_ref().unwrap().path(), canonical);
    assert_eq!(start.sandbox, Some(SandboxPreset::DangerFullAccess));
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"create","id":ID,"disposition":"accepted"})
    );
    owner.close();
}

#[tokio::test]
async fn start_option_rules_reject_with_fixed_codes_before_any_submit() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("f");
    std::fs::write(&file, "x").unwrap();
    let missing = dir.path().join("gone");
    let cases = [
        (
            true,
            json!({"sandbox":"danger-full-access"}),
            "confirm_required",
        ),
        (
            true,
            json!({"sandbox":"danger-full-access","confirm_full_access":false}),
            "confirm_required",
        ),
        (
            true,
            json!({"sandbox":"workspace-write","confirm_full_access":true}),
            "invalid",
        ),
        (true, json!({"confirm_full_access":true}), "invalid"),
        (true, json!({"sandbox":"everything"}), "invalid"),
        (true, json!({"folder":3}), "invalid"),
        (true, json!({"cwd":"/tmp"}), "invalid"),
        (false, json!({"sandbox":"read-only"}), "sandbox_unavailable"),
        (
            false,
            json!({"sandbox":"danger-full-access","confirm_full_access":true}),
            "sandbox_unavailable",
        ),
        (
            true,
            json!({"folder": missing.to_str().unwrap()}),
            "folder_missing",
        ),
        (
            true,
            json!({"folder": file.to_str().unwrap()}),
            "folder_not_a_folder",
        ),
        (true, json!({"folder":"/"}), "folder_not_allowed"),
        (true, json!({"folder":"rel"}), "folder_not_allowed"),
        (true, json!({"folder":""}), "folder_not_allowed"),
        (
            true,
            json!({"folder":"/tmp/\u{202E}x"}),
            "folder_not_allowed",
        ),
    ];
    for (choice, fields, reason) in cases {
        let (owner, transport) = manager_owner::channel(Snapshot::default());
        let mut client = Client::start_checked(&transport, host(choice), |_| {});
        assert_eq!(client.next().await, empty());
        let mut frame = json!({"type":"create","request":ID});
        frame
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let reply = create_reply(&mut client, &frame).await;
        assert_eq!(
            reply,
            json!({"type":"rejected","reason":reason}),
            "{frame} choice={choice}"
        );
        assert!(owner.try_dispatch().is_none(), "{frame}");
        owner.close();
    }
}

/// `folder_from_chat` adds the ordinary-folder rule to the create's own folder check, in the same step: a folder that is
/// not ordinary is refused with `folder_not_ordinary` and nothing reaches the owner; without the flag (or with `false`)
/// the same folder goes through the normal check only.
#[tokio::test(start_paused = true)]
async fn a_create_from_a_chat_needs_an_ordinary_folder_and_one_without_the_flag_is_unchanged() {
    // A folder that does not exist: the normal check says `folder_missing`; the chat rule says `folder_not_ordinary`.
    let folder = "~/chela-test-no-such-folder-9f3a";
    let cases = [
        (json!({"folder_from_chat":true}), "folder_not_ordinary"),
        (json!({"folder_from_chat":false}), "folder_missing"),
        (json!({}), "folder_missing"),
    ];
    for (extra, reason) in cases {
        let (owner, transport) = manager_owner::channel(Snapshot::default());
        let mut client = Client::start_checked(&transport, host(true), |_| {});
        assert_eq!(client.next().await, empty());
        let mut frame = json!({"type":"create","request":ID,"folder":folder});
        frame
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let reply = create_reply(&mut client, &frame).await;
        assert_eq!(reply, json!({"type":"rejected","reason":reason}), "{frame}");
        assert!(owner.try_dispatch().is_none(), "no task for {frame}");
        owner.close();
    }
}

/// The flag is about the folder: without one, the create would start in the launch folder unchecked, so it is `invalid`.
#[tokio::test(start_paused = true)]
async fn folder_from_chat_without_a_folder_is_invalid_and_dispatches_nothing() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, empty());
    let frame = json!({"type":"create","request":ID,"folder_from_chat":true});
    let reply = create_reply(&mut client, &frame).await;
    assert_eq!(reply, json!({"type":"rejected","reason":"invalid"}));
    assert!(owner.try_dispatch().is_none());
    owner.close();
}

/// A folder check that outlives its timeout is `folder_unavailable`; meanwhile the carrier
/// keeps delivering snapshots and answers another command with `busy` (AC7).
#[tokio::test(start_paused = true)]
async fn a_slow_folder_check_times_out_while_the_carrier_keeps_serving() {
    // Dropping the test's release sender unblocks this worker even on panic.
    type Gate = (oneshot::Sender<()>, std::sync::mpsc::Receiver<()>);
    static GATE: std::sync::Mutex<Option<Gate>> = std::sync::Mutex::new(None);
    fn slow(_: &str) -> Result<WorkFolder, FolderError> {
        let (started, release) = GATE.lock().unwrap().take().unwrap();
        let _ = started.send(());
        let _ = release.recv();
        Err(FolderError::Missing)
    }
    let (started, checking) = oneshot::channel();
    let (_release, gate) = std::sync::mpsc::channel();
    *GATE.lock().unwrap() = Some((started, gate));
    let checks = Checks {
        resolve: slow,
        resolve_ordinary: slow,
        timeout: Duration::from_millis(300),
        sandbox_choice: true,
    };
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start_checked(&transport, checks, |_| {});
    // Tokio cannot auto-advance while the blocking folder worker is gated.
    // A cancellable wall-clock watchdog bounds the whole scenario independently.
    let (cancel, cancelled) = std::sync::mpsc::channel::<()>();
    let (expired, watchdog) = oneshot::channel();
    let watcher = std::thread::spawn(move || {
        if matches!(
            cancelled.recv_timeout(Duration::from_secs(10)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ) {
            let _ = expired.send(());
        }
    });
    let scenario = async {
        assert_eq!(client.next().await, empty());
        let frame = json!({"type":"create","request":ID,"folder":"/anywhere"});
        client.input.send(Message::text(frame.to_string())).unwrap();
        checking.await.expect("folder worker entered");
        // Keep virtual time fixed until both responses arrive with the worker held.
        client
            .input
            .send(Message::text(json!({"type":"close","task":ID}).to_string()))
            .unwrap();
        assert_eq!(
            client.next().await,
            json!({"type":"rejected","reason":"busy"})
        );
        assert!(owner.publish(Snapshot {
            recent_folders: vec!["~/a".into()],
            ..Snapshot::default()
        }));
        // Wake the carrier to observe the publication without advancing its clock.
        client
            .input
            .send(Message::Ping(Default::default()))
            .unwrap();
        let mut expected = empty();
        expected["recent_folders"] = json!(["~/a"]);
        assert!(
            client.next().await == expected,
            "expected the pending snapshot"
        );

        time::advance(checks.timeout + Duration::from_millis(1)).await;
        assert_eq!(
            client.next().await,
            json!({"type":"rejected","reason":"folder_unavailable"})
        );
        assert!(owner.try_dispatch().is_none());
    };
    tokio::select! {
        _ = scenario => {},
        _ = watchdog => panic!("folder-carrier scenario stalled"),
    }
    let _ = cancel.send(());
    watcher.join().expect("folder watchdog completed");
    owner.close();
}

#[tokio::test(start_paused = true)]
async fn the_frame_limit_is_max_message() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start(&transport, false);
    assert_eq!(client.next().await, empty());
    let base = json!({"type":"close","task":ID}).to_string();
    // Pad with insignificant JSON whitespace: 4096 bytes is parsed, 4097 is not.
    for (len, reply) in [(MAX_MESSAGE, "busy"), (MAX_MESSAGE + 1, "invalid")] {
        let padded = format!("{}{}", base, " ".repeat(len - base.len()));
        assert_eq!(padded.len(), len);
        client.input.send(Message::text(padded)).unwrap();
        if reply == "busy" {
            // The close was submitted: a second command proves it.
            client.input.send(Message::text(base.clone())).unwrap();
        }
        assert_eq!(
            client.next().await,
            json!({"type":"rejected","reason":reply})
        );
    }
    owner.close();
}

#[tokio::test(start_paused = true)]
async fn a_snapshot_over_the_recent_folder_budget_is_never_written() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let client = Client::start(&transport, false);
    assert!(owner.publish(Snapshot {
        recent_folders: vec!["~/a".into(); MAX_RECENT_FOLDERS + 1],
        ..Snapshot::default()
    }));
    client.closed().await;
}

#[tokio::test(start_paused = true)]
async fn a_snapshot_with_an_invalid_bots_list_is_never_written() {
    let good: crate::bots::Bot = serde_json::from_value(bot_json("ok")).unwrap();
    let mut bad = good.clone();
    bad.id = "Bad Id".into();
    let seven: Vec<_> = (0..=crate::bots::MAX_BOTS)
        .map(|i| crate::bots::Bot {
            id: format!("b{i}"),
            ..good.clone()
        })
        .collect();
    for bots in [
        vec![good.clone(), bad],
        vec![good.clone(), good.clone()],
        seven,
    ] {
        let (owner, transport) = manager_owner::channel(Snapshot::default());
        let client = Client::start(&transport, false);
        assert!(owner.publish(with_bots(bots)));
        client.closed().await;
    }
}

fn fixture(name: &str) -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../contract/fixtures")
        .join(name);
    std::fs::read_to_string(path).unwrap().trim_end().to_owned()
}

/// The golden `/manage` frames shared with the UI tests (plan PR7 D3).
#[test]
fn management_contract_fixtures_match_the_rust_types() {
    let request = WireId::from(0x0011_2233_aabb_ccdd);
    let decode = |name| serde_json::from_str::<WireCommand>(&fixture(name)).unwrap();
    assert_eq!(
        decode("management/create_minimal.json"),
        WireCommand::Create {
            attachment_draft: None,
            continue_chat: None,
            request: request.clone(),
            folder: None,
            sandbox: None,
            confirm_full_access: None,
            confirm_allow_all: None,
            bot: None,
            model: None,
            folder_from_chat: None,
            ask_commands: None,
        }
    );
    assert_eq!(
        decode("management/create_options.json"),
        WireCommand::Create {
            attachment_draft: None,
            continue_chat: None,
            request: request.clone(),
            folder: Some("~/Downloads".into()),
            sandbox: Some(SandboxPreset::WorkspaceWrite),
            confirm_full_access: None,
            confirm_allow_all: None,
            bot: None,
            model: None,
            folder_from_chat: None,
            ask_commands: None,
        }
    );
    assert_eq!(
        decode("management/create_from_chat.json"),
        WireCommand::Create {
            attachment_draft: None,
            continue_chat: None,
            request: WireId::from(0x0011_2233_aabb_ccdd),
            folder: Some("~/Work/shop".into()),
            sandbox: None,
            confirm_full_access: None,
            confirm_allow_all: None,
            bot: None,
            model: None,
            folder_from_chat: Some(true),
            ask_commands: None,
        }
    );
    let full = decode("management/create_full_access.json");
    assert_eq!(
        full,
        WireCommand::Create {
            attachment_draft: None,
            continue_chat: None,
            request,
            folder: Some("/Users/a/p".into()),
            sandbox: Some(SandboxPreset::DangerFullAccess),
            confirm_full_access: Some(true),
            confirm_allow_all: None,
            bot: None,
            model: None,
            folder_from_chat: None,
            ask_commands: None,
        }
    );
    assert!(matches!(
        check(full, true, &Snapshot::default()),
        Ok(Checked::Folder { .. })
    ));
    let catalog = sample_catalog();
    let with_model = decode("management/create_model.json");
    assert_eq!(
        with_model,
        WireCommand::Create {
            attachment_draft: None,
            continue_chat: None,
            request: WireId::from(0x0011_2233_aabb_ccdd),
            folder: Some("~/shop".into()),
            sandbox: Some(SandboxPreset::WorkspaceWrite),
            confirm_full_access: None,
            confirm_allow_all: None,
            bot: None,
            model: Some("chatgpt-codex/gpt-6.2".into()),
            folder_from_chat: None,
            ask_commands: None,
        }
    );
    let Ok(Checked::Folder { model, .. }) = check(with_model, true, &with_models()) else {
        panic!("folder check expected")
    };
    assert_eq!(
        model.as_ref().map(ModelId::as_str),
        Some("chatgpt-codex/gpt-6.2")
    );
    let entries: Vec<_> = catalog
        .entries()
        .map(|(id, provider)| ModelEntry {
            id: id.as_str(),
            provider,
            pictures: None,
        })
        .collect();
    let snapshot = Event::Snapshot {
        continue_failed: &[],
        tasks: &[],
        failed: None,
        recent_folders: &[],
        sandbox_choice: true,
        models: entries,
        default_model: catalog.default_model().map(ModelId::as_str),
        preferences: None,
        preferences_revision: None,
        bots: None,
        bots_revision: None,
        setup_check: None,
        allow_all_failed: &[],
        ask_available: None,
    };
    assert_eq!(
        serde_json::to_string(&snapshot).unwrap(),
        fixture("management/snapshot_models.json")
    );
    let tasks = [Task {
        task: 1.into(),
        request: None,
        phase: Phase::Ready,
    }];
    let snapshot = Event::Snapshot {
        continue_failed: &[],
        tasks: &tasks,
        failed: None,
        recent_folders: &["~/Downloads".into(), "~/Documents/shop".into()],
        sandbox_choice: true,
        models: Vec::new(),
        default_model: None,
        preferences: None,
        preferences_revision: None,
        bots: None,
        bots_revision: None,
        setup_check: None,
        allow_all_failed: &[],
        ask_available: None,
    };
    assert_eq!(
        serde_json::to_string(&snapshot).unwrap(),
        fixture("management/snapshot_options.json")
    );
    for (reason, name) in [
        (FolderError::Missing.as_code(), "rejected_folder"),
        ("confirm_required", "rejected_confirm_required"),
        ("sandbox_unavailable", "rejected_sandbox_unavailable"),
        (MODEL_NOT_OFFERED, "rejected_model"),
    ] {
        assert!(REJECTED_REASONS.contains(&reason));
        assert_eq!(
            serde_json::to_string(&Event::Rejected { reason }).unwrap(),
            fixture(&format!("management/{name}.json"))
        );
    }
    // The UI reads the same list (drift guard on both sides).
    assert_eq!(
        serde_json::to_string(&REJECTED_REASONS).unwrap(),
        fixture("management/rejected_reasons.json")
    );
    for error in FolderError::ALL {
        assert!(REJECTED_REASONS.contains(&error.as_code()), "{error:?}");
    }
    // Remembered choices (plan item 3, D3).
    let command = decode("management/preferences_command.json");
    assert_eq!(
        command,
        WireCommand::Preferences {
            request: WireId::from(0x0011_2233_aabb_ccdd),
            base: Revision::from(3),
            language: Some(Language::Th),
            sandbox: Some(SafetyPreference::ReadOnly),
            model: None,
            theme: Some(Theme::Light),
            text_size: Some(TextSize::L),
            notifications: Some(true),
            sidebar_collapsed: Some(true),
            ask_commands: None,
        }
    );
    let Ok(Checked::Ready(command)) = check(command, true, &with_preferences()) else {
        panic!("a ready preferences command expected")
    };
    let pending = Pending::new(&command, Instant::now());
    assert_eq!(
        serde_json::to_string(&pending.event(Disposition::Accepted)).unwrap(),
        fixture("management/result_preferences.json")
    );
    let preferences = Preferences {
        language: Some(Language::Th),
        sandbox: Some(SafetyPreference::ReadOnly),
        model: catalog.get("chatgpt-codex/gpt-6.2").cloned(),
        theme: Some(Theme::Light),
        text_size: Some(TextSize::L),
        notifications: Some(true),
        sidebar_collapsed: Some(true),
        model_reset: false,
        first_run: false,
        ask_commands: None,
    };
    let entries: Vec<_> = catalog
        .entries()
        .map(|(id, provider)| ModelEntry {
            id: id.as_str(),
            provider,
            pictures: None,
        })
        .collect();
    let snapshot = Event::Snapshot {
        continue_failed: &[],
        tasks: &[],
        failed: None,
        recent_folders: &["~/shop".into()],
        sandbox_choice: true,
        models: entries,
        default_model: catalog.default_model().map(ModelId::as_str),
        preferences: Some(PreferencesEntry::from(&preferences)),
        preferences_revision: Some(Revision::from(3)),
        bots: None,
        bots_revision: None,
        setup_check: None,
        allow_all_failed: &[],
        ask_available: None,
    };
    assert_eq!(
        serde_json::to_string(&snapshot).unwrap(),
        fixture("management/snapshot_preferences.json")
    );
    // The same frames with "Ask before running commands".
    let WireCommand::Preferences { ask_commands, .. } =
        decode("management/preferences_command_ask.json")
    else {
        panic!("a preferences command expected")
    };
    assert_eq!(ask_commands, Some(true));
    let asking = Preferences {
        ask_commands: Some(true),
        ..preferences.clone()
    };
    let Event::Snapshot {
        tasks,
        failed,
        recent_folders,
        sandbox_choice,
        models,
        default_model,
        preferences_revision,
        bots,
        bots_revision,
        setup_check,
        ..
    } = snapshot
    else {
        unreachable!("built above")
    };
    let snapshot = Event::Snapshot {
        continue_failed: &[],
        tasks,
        failed,
        recent_folders,
        sandbox_choice,
        models,
        default_model,
        preferences: Some(PreferencesEntry::from(&asking)),
        preferences_revision,
        bots,
        bots_revision,
        setup_check,
        allow_all_failed: &[],
        ask_available: Some(true),
    };
    assert_eq!(
        serde_json::to_string(&snapshot).unwrap(),
        fixture("management/snapshot_preferences_ask.json")
    );
}

/// Unless read-only, the home folder is refused on the create path too.
#[tokio::test]
async fn a_home_work_folder_needs_read_only() {
    if std::env::home_dir().is_none() {
        return;
    }
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, empty());
    for fields in [
        json!({"folder":"~"}),
        json!({"folder":"~","sandbox":"workspace-write"}),
        json!({"folder":"~","sandbox":"danger-full-access","confirm_full_access":true}),
        json!({"folder":"/usr","sandbox":"workspace-write"}),
    ] {
        let mut frame = json!({"type":"create","request":ID});
        frame
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        assert_eq!(
            create_reply(&mut client, &frame).await,
            json!({"type":"rejected","reason":"folder_not_allowed"}),
            "{frame}"
        );
    }
    let frame = json!({"type":"create","request":ID,"folder":"~","sandbox":"read-only"});
    client.input.send(Message::text(frame.to_string())).unwrap();
    let Command::Create { start, .. } = dispatched_command(&owner).await else {
        panic!("create expected")
    };
    assert_eq!(start.folder.unwrap().display(), "~");
    owner.close();
}

fn sample_catalog() -> Catalog {
    Catalog::new(
        "agent/claude-sonnet-5",
        &["chatgpt-codex/gpt-6.2".to_owned()],
    )
    .unwrap()
}

fn with_models() -> Snapshot {
    Snapshot {
        models: sample_catalog(),
        ..Snapshot::default()
    }
}

/// The snapshot frame of [`with_models`].
fn models_frame() -> Value {
    json!({"type":"snapshot","tasks":[],"recent_folders":[],"sandbox_choice":false,
        "models":[{"id":"agent/claude-sonnet-5","provider":"claude_code"},
                  {"id":"chatgpt-codex/gpt-6.2","provider":"chatgpt"}],
        "default_model":"agent/claude-sonnet-5"})
}

/// No `model` means the launch model; an offered one reaches the owner as a `ModelId` (AC2, AC3).
#[tokio::test]
async fn a_create_carries_only_an_offered_model() {
    let (owner, transport) = manager_owner::channel(with_models());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, models_frame());
    client
        .input
        .send(Message::text(
            json!({"type":"create","request":ID}).to_string(),
        ))
        .unwrap();
    let Command::Create { start, .. } = dispatched_command(&owner).await else {
        panic!("create expected")
    };
    assert_eq!(*start, TaskStart::default());
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"create","id":ID,"disposition":"accepted"})
    );
    assert_eq!(client.next().await, models_frame()); // the snapshot after the result
    for offered in ["chatgpt-codex/gpt-6.2", "agent/claude-sonnet-5"] {
        let frame = json!({"type":"create","request":ID,"model":offered});
        client.input.send(Message::text(frame.to_string())).unwrap();
        let Command::Create { start, .. } = dispatched_command(&owner).await else {
            panic!("create expected")
        };
        assert_eq!(start.model.as_ref().map(ModelId::as_str), Some(offered));
        assert_eq!(start.folder, None);
        client.next().await; // result
        client.next().await; // the snapshot after the result
    }
    owner.close();
}

#[tokio::test]
async fn a_model_outside_the_catalog_or_syntax_is_refused_before_any_submit() {
    let cases = [
        (with_models(), json!("glm-5.2"), "model_not_offered"),
        (with_models(), json!("chatgpt-codex/gpt-6.2 "), "invalid"),
        (
            with_models(),
            json!("CHATGPT-CODEX/gpt-6.2"),
            "model_not_offered",
        ),
        (with_models(), json!("--dangerously-skip"), "invalid"),
        (with_models(), json!("-m"), "invalid"),
        (with_models(), json!("/bin/sh"), "invalid"),
        (with_models(), json!("a/../b"), "invalid"),
        (with_models(), json!(""), "invalid"),
        (with_models(), json!("x".repeat(129)), "invalid"),
        (with_models(), json!(7), "invalid"),
        (with_models(), json!(null), "accepted"),
        // No catalog (CLI, legacy config): every model is refused, even the launch one.
        (
            Snapshot::default(),
            json!("agent/claude-sonnet-5"),
            "model_not_offered",
        ),
    ];
    for (snapshot, model, reason) in cases {
        let (owner, transport) = manager_owner::channel(snapshot);
        let mut client = Client::start_checked(&transport, host(true), |_| {});
        client.next().await; // snapshot
        let frame = json!({"type":"create","request":ID,"model":model});
        if reason == "accepted" {
            client.input.send(Message::text(frame.to_string())).unwrap();
            let Command::Create { start, .. } = dispatched_command(&owner).await else {
                panic!("create expected")
            };
            assert_eq!(start.model, None);
        } else {
            assert_eq!(
                create_reply(&mut client, &frame).await,
                json!({"type":"rejected","reason":reason}),
                "{frame}"
            );
            assert!(owner.try_dispatch().is_none(), "{frame}");
        }
        owner.close();
    }
}

/// The chosen model survives the asynchronous folder check (AC3).
#[tokio::test]
async fn a_model_survives_the_folder_check() {
    let dir = tempfile::tempdir().unwrap();
    let canonical = std::fs::canonicalize(dir.path()).unwrap();
    let (owner, transport) = manager_owner::channel(with_models());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, models_frame());
    let frame = json!({"type":"create","request":ID,"folder":dir.path().to_str().unwrap(),
        "sandbox":"read-only","model":"chatgpt-codex/gpt-6.2"});
    client.input.send(Message::text(frame.to_string())).unwrap();
    let Command::Create { start, .. } = dispatched_command(&owner).await else {
        panic!("create expected")
    };
    assert_eq!(start.folder.as_ref().unwrap().path(), canonical);
    assert_eq!(start.sandbox, Some(SandboxPreset::ReadOnly));
    assert_eq!(
        start.model.as_ref().map(ModelId::as_str),
        Some("chatgpt-codex/gpt-6.2")
    );
    // A refused model never starts a folder check: the folder error does not mask it.
    let frame =
        json!({"type":"create","request":ID,"folder":"/nonexistent-folder","model":"glm-5.2"});
    client.next().await; // result
    client.next().await; // the snapshot after the result
    assert_eq!(
        create_reply(&mut client, &frame).await,
        json!({"type":"rejected","reason":"model_not_offered"})
    );
    owner.close();
}

/// The revision token the `with_*` snapshots carry (opaque to the carrier).
const REV: &str = "0000000000000001";

/// A host that can save choices: the sample catalog and default preferences.
fn with_preferences() -> Snapshot {
    Snapshot {
        preferences: Some(Preferences::default()),
        preferences_revision: Some(Revision::from(1)),
        ..with_models()
    }
}

/// The snapshot frame of [`with_preferences`].
fn preferences_frame() -> Value {
    let mut frame = models_frame();
    frame["preferences"] = json!({"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"model_reset":false,"first_run":false});
    frame["preferences_revision"] = json!(REV);
    frame
}

async fn dispatched_preferences(
    owner: &Owner,
) -> (Option<Language>, Option<SafetyPreference>, Option<String>) {
    let Command::Preferences {
        request,
        language,
        sandbox,
        model,
        ..
    } = dispatched_command(owner).await
    else {
        panic!("preferences expected")
    };
    assert_eq!(request, WireId::from(7));
    (language, sandbox, model.map(|m| m.as_str().to_owned()))
}

/// A valid `preferences` command reaches the owner checked and typed, and its receipt comes back
/// as `operation:"preferences"` (AC2, AC3).
#[tokio::test]
async fn a_preferences_command_reaches_the_owner_and_gets_its_own_result() {
    let (owner, transport) = manager_owner::channel(with_preferences());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, preferences_frame());
    let cases = [
        (
            json!({"language":"th","sandbox":"read-only","model":"chatgpt-codex/gpt-6.2"}),
            (
                Some(Language::Th),
                Some(SafetyPreference::ReadOnly),
                Some("chatgpt-codex/gpt-6.2".to_owned()),
            ),
        ),
        (
            json!({"language":"en","sandbox":"workspace-write","model":"agent/claude-sonnet-5"}),
            (
                Some(Language::En),
                Some(SafetyPreference::WorkspaceWrite),
                Some("agent/claude-sonnet-5".to_owned()),
            ),
        ),
        (
            json!({"language":"ja","sandbox":null,"model":null}),
            (Some(Language::Ja), None, None),
        ),
        (
            json!({"language":"zh-Hans","sandbox":null,"model":null}),
            (Some(Language::ZhHans), None, None),
        ),
        (
            json!({"language":null,"sandbox":null,"model":null}),
            (None, None, None),
        ),
    ];
    for (fields, expected) in cases {
        let mut frame = json!({"type":"preferences","request":ID,"base":REV,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null});
        frame
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        client.input.send(Message::text(frame.to_string())).unwrap();
        assert_eq!(dispatched_preferences(&owner).await, expected, "{frame}");
        assert_eq!(
            client.next().await,
            json!({"type":"result","operation":"preferences","id":ID,"disposition":"accepted"})
        );
        assert_eq!(client.next().await, preferences_frame());
    }
    owner.close();
}

/// Closed sets, required keys, the host's Safety gate, the catalog and the host's support are all
/// checked before any submit, with fixed codes only (AC2).
#[tokio::test]
async fn preferences_rules_reject_with_fixed_codes_before_any_submit() {
    let ok = json!({"language":"th","sandbox":"read-only","model":null});
    let with = |patch: Value| {
        let mut fields = ok.clone();
        fields
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        fields
    };
    let without = |key: &str| {
        let mut fields = ok.clone();
        fields.as_object_mut().unwrap().remove(key);
        fields
    };
    let cases = [
        // Full access can never be remembered: there is no such variant.
        (
            true,
            with(json!({"sandbox":"danger-full-access"})),
            "invalid",
        ),
        (
            false,
            with(json!({"sandbox":"danger-full-access"})),
            "invalid",
        ),
        (true, with(json!({"sandbox":"full"})), "invalid"),
        (true, with(json!({"sandbox":"read_only"})), "invalid"),
        (true, with(json!({"language":"fr"})), "invalid"),
        (true, with(json!({"language":"TH"})), "invalid"),
        (true, with(json!({"language":"zh_hans"})), "invalid"),
        (true, with(json!({"language":7})), "invalid"),
        (true, with(json!({"model_reset":true})), "invalid"),
        // `first_run` is the host's flag, shown in the snapshot only; a command never carries it.
        (true, with(json!({"first_run":true})), "invalid"),
        (true, with(json!({"first_run":false})), "invalid"),
        (true, with(json!({"recent_folders":["~/a"]})), "invalid"),
        (true, with(json!({"confirm_full_access":true})), "invalid"),
        (true, with(json!({"folder":"~/a"})), "invalid"),
        (true, without("language"), "invalid"),
        (true, without("sandbox"), "invalid"),
        (true, without("model"), "invalid"),
        (true, with(json!({"request":null})), "invalid"),
        (true, with(json!({"request":"XYZ"})), "invalid"),
        (false, ok.clone(), "sandbox_unavailable"),
        (
            false,
            with(json!({"sandbox":"workspace-write"})),
            "sandbox_unavailable",
        ),
        (true, with(json!({"model":"glm-5.2"})), "model_not_offered"),
        (true, with(json!({"model":"--model"})), "invalid"),
        (true, with(json!({"model":"a/../b"})), "invalid"),
        (true, with(json!({"model":""})), "invalid"),
        (true, with(json!({"model":7})), "invalid"),
    ];
    for (choice, fields, reason) in cases {
        let (owner, transport) = manager_owner::channel(with_preferences());
        let mut client = Client::start_checked(&transport, host(choice), |_| {});
        assert_eq!(client.next().await, preferences_frame());
        let mut frame = json!({"type":"preferences","request":ID,"base":REV,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null});
        frame
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        assert_eq!(
            create_reply(&mut client, &frame).await,
            json!({"type":"rejected","reason":reason}),
            "{frame} choice={choice}"
        );
        assert!(owner.try_dispatch().is_none(), "{frame}");
        owner.close();
    }
}

/// Without Safety choice a host can still remember the language and model (D5).
#[tokio::test]
async fn preferences_without_safety_choice_still_save_language_and_model() {
    let (owner, transport) = manager_owner::channel(with_preferences());
    let mut client = Client::start_checked(&transport, host(false), |_| {});
    assert_eq!(client.next().await, preferences_frame());
    let frame = json!({"type":"preferences","request":ID,"base":REV,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"language":"th","sandbox":null,
        "model":"chatgpt-codex/gpt-6.2"});
    client.input.send(Message::text(frame.to_string())).unwrap();
    assert_eq!(
        dispatched_preferences(&owner).await,
        (
            Some(Language::Th),
            None,
            Some("chatgpt-codex/gpt-6.2".to_owned())
        )
    );
    owner.close();
}

/// A host that shows no preferences (the CLI, or today's desktop app) refuses the command, even a
/// well-formed one, and its snapshot frame has no `preferences` key (AC2, AC4).
#[tokio::test]
async fn a_host_without_preferences_refuses_the_command_and_omits_the_key() {
    for snapshot in [Snapshot::default(), with_models()] {
        let (owner, transport) = manager_owner::channel(snapshot);
        let mut client = Client::start_checked(&transport, host(true), |_| {});
        let first = client.next().await;
        assert!(first.get("preferences").is_none(), "{first}");
        for fields in [
            json!({"language":"th","sandbox":"read-only","model":null}),
            json!({"language":null,"sandbox":null,"model":null}),
        ] {
            let mut frame = json!({"type":"preferences","request":ID,"base":REV,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null});
            frame
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            assert_eq!(
                create_reply(&mut client, &frame).await,
                json!({"type":"rejected","reason":"invalid"}),
                "{frame}"
            );
        }
        assert!(owner.try_dispatch().is_none());
        owner.close();
    }
}

/// One command at a time: a save while a create is pending is `busy`, and so is a create while a
/// save is pending; the save then gets its own receipt (AC2, AC3).
#[tokio::test]
async fn preferences_share_the_single_receipt_with_create_and_close() {
    let (owner, transport) = manager_owner::channel(with_preferences());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, preferences_frame());
    let save = json!({"type":"preferences","request":ID,"base":REV,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"language":"th","sandbox":null,"model":null});
    client.submit("create").await; // pending, not dispatched
    assert_eq!(
        create_reply(&mut client, &save).await,
        json!({"type":"rejected","reason":"busy"})
    );
    let work = owner.try_dispatch().unwrap();
    assert!(matches!(work.command(), Command::Create { .. }));
    assert!(work.complete(Disposition::Accepted));
    drop(work);
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"create","id":ID,"disposition":"accepted"})
    );
    assert_eq!(client.next().await, preferences_frame());
    client.input.send(Message::text(save.to_string())).unwrap();
    for other in [
        json!({"type":"create","request":ID}),
        json!({"type":"close","task":ID}),
        save.clone(),
    ] {
        assert_eq!(
            create_reply(&mut client, &other).await,
            json!({"type":"rejected","reason":"busy"}),
            "{other}"
        );
    }
    let work = owner.try_dispatch().unwrap();
    assert!(matches!(work.command(), Command::Preferences { .. }));
    assert!(work.complete(Disposition::Denied));
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"preferences","id":ID,"disposition":"denied"})
    );
    assert_eq!(client.next().await, preferences_frame());
    owner.close();
}

/// A save the owner never completes reports `unknown` once, like a create (AC3).
#[tokio::test]
async fn an_unanswered_save_yields_unknown_once() {
    let (owner, transport) = manager_owner::channel(with_preferences());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, preferences_frame());
    let save = json!({"type":"preferences","request":ID,"base":REV,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"language":null,"sandbox":null,"model":null});
    client.input.send(Message::text(save.to_string())).unwrap();
    // The following busy reply proves the save was admitted (no sleep as a barrier).
    assert_eq!(
        create_reply(&mut client, &save).await,
        json!({"type":"rejected","reason":"busy"})
    );
    let work = owner.try_dispatch().unwrap();
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"preferences","id":ID,"disposition":"unknown"})
    );
    assert_eq!(client.next().await, preferences_frame());
    assert!(!work.complete(Disposition::Accepted));
    owner.close();
    client.closed().await;
}

/// The snapshot shows the host's preferences; a model outside the catalog is never written:
/// the frame shows the default with `model_reset` instead, and the socket stays open (AC4, D4).
#[tokio::test(start_paused = true)]
async fn the_snapshot_shows_preferences_and_resets_an_unoffered_model() {
    let (owner, transport) = manager_owner::channel(Snapshot::default());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, empty());
    let catalog = sample_catalog();
    let saved = Preferences {
        language: Some(Language::En),
        sandbox: Some(SafetyPreference::WorkspaceWrite),
        model: catalog.get("chatgpt-codex/gpt-6.2").cloned(),
        theme: None,
        text_size: None,
        notifications: None,
        sidebar_collapsed: None,
        model_reset: false,
        first_run: false,
        ask_commands: None,
    };
    assert!(owner.publish(Snapshot {
        preferences: Some(saved.clone()),
        preferences_revision: Some(Revision::from(1)),
        sandbox_choice: true,
        ..with_models()
    }));
    let mut expected = models_frame();
    expected["sandbox_choice"] = json!(true);
    expected["preferences"] = json!({"language":"en","sandbox":"workspace-write",
        "model":"chatgpt-codex/gpt-6.2","theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"model_reset":false,"first_run":false});
    expected["preferences_revision"] = json!(REV);
    assert_eq!(client.next().await, expected);
    // The same model id from a catalog this snapshot does not carry.
    let other = Catalog::new("glm-5.2", &[]).unwrap();
    assert!(owner.publish(Snapshot {
        preferences: Some(Preferences {
            model: other.get("glm-5.2").cloned(),
            ..saved.clone()
        }),
        preferences_revision: Some(Revision::from(1)),
        sandbox_choice: true,
        ..with_models()
    }));
    expected["preferences"] = json!({"language":"en","sandbox":"workspace-write",
        "model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"model_reset":true,"first_run":false});
    expected["preferences_revision"] = json!(REV);
    assert_eq!(client.next().await, expected);
    // A host that offers no Safety choice never shows a saved one.
    assert!(owner.publish(Snapshot {
        preferences: Some(saved.clone()),
        preferences_revision: Some(Revision::from(1)),
        ..with_models()
    }));
    let mut expected = models_frame();
    expected["preferences"] = json!({"language":"en","sandbox":null,
        "model":"chatgpt-codex/gpt-6.2","theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"model_reset":false,"first_run":false});
    expected["preferences_revision"] = json!(REV);
    assert_eq!(client.next().await, expected);
    // The host's first-run flag is carried as is (item 7, AC3/AC4).
    assert!(owner.publish(Snapshot {
        preferences: Some(Preferences {
            first_run: true,
            ..Preferences::default()
        }),
        preferences_revision: Some(Revision::from(1)),
        ..with_models()
    }));
    let mut expected = models_frame();
    expected["preferences"] = json!({"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"model_reset":false,"first_run":true});
    expected["preferences_revision"] = json!(REV);
    assert_eq!(client.next().await, expected);
    owner.close();
    client.closed().await;
}

/// A carrier whose gate refuses a Safety choice shows none, even if the snapshot offers one.
#[tokio::test(start_paused = true)]
async fn the_snapshot_hides_a_saved_sandbox_the_carrier_would_refuse() {
    let (owner, transport) = manager_owner::channel(Snapshot {
        preferences: Some(Preferences {
            sandbox: Some(SafetyPreference::ReadOnly),
            ..Preferences::default()
        }),
        preferences_revision: Some(Revision::from(1)),
        sandbox_choice: true,
        ..with_models()
    });
    let mut client = Client::start_checked(&transport, host(false), |_| {});
    let mut expected = preferences_frame();
    expected["sandbox_choice"] = json!(true);
    expected["preferences_revision"] = json!(REV);
    assert_eq!(client.next().await, expected);
    owner.close();
    client.closed().await;
}

fn bot_json(id: &str) -> Value {
    json!({"id":id,"name":"Accounting bot","emoji":"🧾","folder":"~/Accounts","model":null})
}

fn with_bots(bots: Vec<crate::bots::Bot>) -> Snapshot {
    Snapshot {
        bots: Some(bots),
        bots_revision: Some(Revision::from(1)),
        ..Snapshot::default()
    }
}

/// B3: a valid list reaches the owner as a typed command with its own result, and a snapshot
/// carrying bots echoes them (frame key `bots`).
#[tokio::test]
async fn a_bots_command_reaches_the_owner_and_gets_its_own_result() {
    let stored: crate::bots::Bot = serde_json::from_value(bot_json("old")).unwrap();
    let (owner, transport) = manager_owner::channel(with_bots(vec![stored]));
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    let mut frame = empty();
    frame["bots"] = json!([bot_json("old")]);
    frame["bots_revision"] = json!(REV);
    assert_eq!(client.next().await, frame);
    let command =
        json!({"type":"bots","request":ID,"base":REV,"bots":[bot_json("one"),bot_json("two")]});
    client
        .input
        .send(Message::text(command.to_string()))
        .unwrap();
    let Command::Bots { request, bots, .. } = dispatched_command(&owner).await else {
        panic!("bots expected")
    };
    assert_eq!(request, WireId::from(7));
    assert_eq!(bots.len(), 2);
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"bots","id":ID,"disposition":"accepted"})
    );
    assert_eq!(client.next().await, frame);
    owner.close();
}

/// B1 + B2: one bad entry refuses the whole command; no store (`bots: None`) refuses every
/// command; neither reaches the owner and the reason is the fixed `invalid`.
#[tokio::test]
async fn a_bots_command_with_a_bad_entry_or_no_store_is_refused_whole() {
    let mut bad_emoji = bot_json("bad");
    bad_emoji["emoji"] = json!("😀");
    let mut spoof = bot_json("spoof");
    spoof["name"] = json!("a\u{202e}b");
    let mut extra = bot_json("extra");
    extra["role"] = json!("x");
    let mut no_model = bot_json("nomodel");
    no_model.as_object_mut().unwrap().remove("model");
    let seven: Vec<Value> = (0..7).map(|i| bot_json(&format!("b{i}"))).collect();
    let cases = [
        (true, vec![bot_json("ok"), bad_emoji]),
        (true, vec![bot_json("ok"), spoof]),
        (true, vec![bot_json("ok"), extra]),
        (true, vec![bot_json("ok"), no_model]),
        (true, vec![bot_json("dup"), bot_json("dup")]),
        (true, seven),
        (false, vec![bot_json("ok")]),
        (false, vec![]),
    ];
    for (store, bots) in cases {
        let snapshot = if store {
            with_bots(vec![])
        } else {
            Snapshot::default()
        };
        let (owner, transport) = manager_owner::channel(snapshot);
        let mut client = Client::start_checked(&transport, host(true), |_| {});
        client.next().await;
        let frame = json!({"type":"bots","request":ID,"base":REV,"bots":bots});
        assert_eq!(
            create_reply(&mut client, &frame).await,
            json!({"type":"rejected","reason":"invalid"}),
            "store={store}"
        );
        assert!(owner.try_dispatch().is_none());
        owner.close();
    }
}

/// A host without a bot store keeps its frame unchanged: the `bots` key is left out.
#[test]
fn bots_snapshot_key_is_absent_without_a_store() {
    let snapshot = Event::Snapshot {
        continue_failed: &[],
        tasks: &[],
        failed: None,
        recent_folders: &[],
        sandbox_choice: false,
        models: vec![],
        default_model: None,
        preferences: None,
        preferences_revision: None,
        bots: None,
        bots_revision: None,
        setup_check: None,
        allow_all_failed: &[],
        ask_available: None,
    };
    assert!(!serde_json::to_string(&snapshot).unwrap().contains("bots"));
}

/// The worst `bots` command (six bots with a maximal, fully escaped folder, widest name and model)
/// fits `MAX_MESSAGE`, and passes the carrier's own check.
#[test]
fn the_worst_bots_command_fits_the_message_limit() {
    let bots: Vec<Value> = (0..crate::bots::MAX_BOTS)
        .map(|i| {
            json!({
                "id": format!("{i}{}", "a".repeat(crate::bots::MAX_BOT_ID_BYTES - 1)),
                "name": "𝒜".repeat(crate::bots::MAX_BOT_NAME_CHARS),
                "emoji": "🗂️",
                "folder": "\\\"".repeat(512),
                "model": "m".repeat(crate::models::MAX_MODEL_BYTES),
            })
        })
        .collect();
    let text = json!({"type":"bots","request":ID,"base":REV,"bots":bots}).to_string();
    assert!(text.len() <= MAX_MESSAGE, "{}", text.len());
    let wire: WireCommand = serde_json::from_str(&text).unwrap();
    assert!(matches!(
        check(wire, true, &with_bots(vec![])),
        Ok(Checked::Ready(Command::Bots { .. }))
    ));
}

/// T-B1 (A8): a `result` frame is always followed by a `snapshot` frame observed after it, equal
/// to the one the UI already holds, so the UI builds its next write from the post-write state.
#[tokio::test(start_paused = true)]
async fn a_snapshot_frame_follows_every_result_frame() {
    let (owner, transport) = manager_owner::channel(with_preferences());
    let mut client = Client::start_checked(&transport, host(true), |_| {});
    assert_eq!(client.next().await, preferences_frame());
    let save = json!({"type":"preferences","request":ID,"base":REV,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"language":"th","sandbox":null,"model":null});
    // FIFO input plus the busy reply proves the save was admitted: no polling for it.
    client.input.send(Message::text(save.to_string())).unwrap();
    client.input.send(Message::text(save.to_string())).unwrap();
    assert_eq!(
        client.next().await,
        json!({"type":"rejected","reason":"busy"})
    );
    assert!(
        owner
            .try_dispatch()
            .unwrap()
            .complete(Disposition::Accepted)
    );
    assert_eq!(client.next().await["type"], "result");
    assert_eq!(client.next().await, preferences_frame());
    // The same holds for a refusal of the owner (`stale`).
    client.input.send(Message::text(save.to_string())).unwrap();
    client.input.send(Message::text(save.to_string())).unwrap();
    assert_eq!(
        client.next().await,
        json!({"type":"rejected","reason":"busy"})
    );
    assert!(owner.try_dispatch().unwrap().complete(Disposition::Stale));
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"preferences","id":ID,"disposition":"stale"})
    );
    assert_eq!(client.next().await, preferences_frame());
    owner.close();
}

/// #369: the snapshot for result N is written before command N+1 is read. A command already
/// waiting on the socket when the result is written is answered only after that snapshot, so its
/// own result can never reach the UI first.
#[tokio::test(start_paused = true)]
async fn a_result_snapshot_is_written_before_the_next_command_is_read() {
    let (owner, transport) = manager_owner::channel(with_preferences());
    let (release, gate) = oneshot::channel();
    let (started, flush_started) = oneshot::channel();
    // Frame 0 is the snapshot, frame 1 the busy reply the barrier reads, frame 2 the held snapshot.
    let mut client = Client::start_checked(&transport, host(true), |socket| {
        socket.gate_at_frame = Some((2, gate, started));
    });
    assert_eq!(client.next().await, preferences_frame());
    let save = json!({"type":"preferences","request":ID,"base":REV,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"language":"th","sandbox":null,"model":null});
    client.input.send(Message::text(save.to_string())).unwrap();
    client.input.send(Message::text(save.to_string())).unwrap();
    assert_eq!(
        client.next().await,
        json!({"type":"rejected","reason":"busy"})
    );
    let work = owner.try_dispatch().unwrap();
    // A new snapshot is written next, and its flush is held open.
    assert!(owner.publish(Snapshot {
        preferences_revision: Some(Revision::from(2)),
        ..with_preferences()
    }));
    time::advance(OBSERVE_EVERY).await;
    assert_eq!(client.next().await["type"], "snapshot");
    time::timeout(WAIT, flush_started)
        .await
        .expect("the gated snapshot flush was never polled")
        .expect("carrier dropped the gated socket");
    // While that write is in flight the result is earned and a second command is waiting.
    assert!(work.complete(Disposition::Accepted));
    client.input.send(Message::text("not json")).unwrap();
    release.send(()).unwrap();
    assert_eq!(
        client.next().await,
        json!({"type":"result","operation":"preferences","id":ID,"disposition":"accepted"})
    );
    assert_eq!(client.next().await["type"], "snapshot");
    assert_eq!(
        client.next().await,
        json!({"type":"rejected","reason":"invalid"})
    );
    owner.close();
}

/// T-B2: the revision token is 16 lowercase hex digits and nothing else; `base` is required; a
/// snapshot without values has no revision key; a host showing values without a revision cannot
/// be written to.
#[test]
fn revisions_are_paired_with_their_values_and_closed() {
    let command = |base: &str| {
        format!(
            r#"{{"type":"preferences","request":"0000000000000007",{base}"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null}}"#
        )
    };
    assert!(serde_json::from_str::<WireCommand>(&command(r#""base":"00000000000000ab","#)).is_ok());
    for bad in [
        r#""base":"0000000000000ab","#,   // 15
        r#""base":"000000000000000ab","#, // 17
        r#""base":"00000000000000AB","#,  // uppercase
        r#""base":"000000000000000g","#,  // not hex
        r#""base":3,"#,                   // a number
        r#""base":null,"#,
        "", // missing
    ] {
        assert!(
            serde_json::from_str::<WireCommand>(&command(bad)).is_err(),
            "{bad}"
        );
    }
    let bots =
        |base: &str| format!(r#"{{"type":"bots","request":"0000000000000007",{base}"bots":[]}}"#);
    assert!(serde_json::from_str::<WireCommand>(&bots(r#""base":"0000000000000001","#)).is_ok());
    assert!(serde_json::from_str::<WireCommand>(&bots("")).is_err());
    assert_eq!(
        serde_json::to_string(&Revision::from(0xab)).unwrap(),
        r#""00000000000000ab""#
    );
    // Values without a revision: the carrier refuses the write (the host is the authority).
    let wire: WireCommand =
        serde_json::from_str(&command(r#""base":"0000000000000001","#)).unwrap();
    let no_revision = Snapshot {
        preferences_revision: None,
        ..with_preferences()
    };
    assert_eq!(check(wire, true, &no_revision).err(), Some("invalid"));
    let wire: WireCommand = serde_json::from_str(&bots(r#""base":"0000000000000001","#)).unwrap();
    let no_revision = Snapshot {
        bots_revision: None,
        ..with_bots(vec![])
    };
    assert_eq!(check(wire, true, &no_revision).err(), Some("invalid"));
}

/// A snapshot whose values and revision are not paired is a carrier fault: nothing is sent.
#[tokio::test]
async fn a_snapshot_with_values_but_no_revision_is_not_sent() {
    let (owner, transport) = manager_owner::channel(Snapshot {
        preferences_revision: None,
        ..with_preferences()
    });
    let client = Client::start_checked(&transport, host(true), |_| {});
    client.closed().await;
    owner.close();
}

/// T-B3: `stale` is a result word for the two full writes (golden shared with the UI).
#[test]
fn stale_is_a_result_word() {
    let command = Command::Preferences {
        request: 0x0011_2233_aabb_ccdd.into(),
        base: Revision::from(3),
        language: None,
        sandbox: None,
        model: None,
        theme: None,
        text_size: None,
        notifications: None,
        sidebar_collapsed: None,
        ask_commands: None,
    };
    let pending = Pending::new(&command, Instant::now());
    assert_eq!(
        serde_json::to_string(&pending.event(Disposition::Stale)).unwrap(),
        fixture("management/result_stale.json")
    );
}

/// The `bots` command and the snapshot carrying bots match their goldens.
#[test]
fn bots_frames_match_their_contract_fixtures() {
    let wire: WireCommand = serde_json::from_str(&fixture("management/bots_command.json")).unwrap();
    assert_eq!(
        wire,
        WireCommand::Bots {
            request: WireId::from(0x0011_2233_aabb_ccde),
            base: Revision::from(2),
            bots: vec![],
        }
    );
    let snapshot = Event::Snapshot {
        continue_failed: &[],
        tasks: &[],
        failed: None,
        recent_folders: &[],
        sandbox_choice: false,
        models: vec![],
        default_model: None,
        preferences: None,
        preferences_revision: None,
        bots: Some(&[]),
        bots_revision: Some(Revision::from(2)),
        setup_check: None,
        allow_all_failed: &[],
        ask_available: None,
    };
    assert_eq!(
        serde_json::to_string(&snapshot).unwrap(),
        fixture("management/snapshot_bots.json")
    );
}

/// What a create carries for "Ask before running commands": the command's own value, else the
/// saved one. An omitted field never turns a saved "on" off, and only `true` turns it on.
#[tokio::test]
async fn a_create_asks_as_the_command_or_the_saved_choice_says() {
    for (saved, sent, want) in [
        (None, None, AskCommands::Off),
        (Some(false), None, AskCommands::Off),
        (Some(true), None, AskCommands::On),
        (Some(true), Some(false), AskCommands::Off),
        (None, Some(true), AskCommands::On),
        (Some(false), Some(true), AskCommands::On),
    ] {
        let mut snapshot = with_preferences();
        snapshot.preferences.as_mut().unwrap().ask_commands = saved;
        let dir = tempfile::tempdir().unwrap();
        // Both paths through the carrier: no folder, and a folder checked off its task.
        for folder in [None, Some(dir.path().display().to_string())] {
            let (owner, transport) = manager_owner::channel(snapshot.clone());
            let mut client = Client::start_checked(&transport, host(true), |_| {});
            client.next().await;
            let mut frame = json!({"type":"create","request":ID});
            if let Some(folder) = folder {
                frame["folder"] = json!(folder);
            }
            if let Some(sent) = sent {
                frame["ask_commands"] = json!(sent);
            }
            client.input.send(Message::text(frame.to_string())).unwrap();
            let Command::Create { start, .. } = dispatched_command(&owner).await else {
                panic!("create expected")
            };
            assert_eq!(start.ask, want, "saved {saved:?} sent {sent:?}");
            owner.close();
        }
    }
}

/// The switch round-trips: the command reaches the owner, the snapshot shows the saved value and
/// whether the switch can be offered at all. Neither key exists on a host that never set it.
#[tokio::test]
async fn the_ask_switch_is_saved_and_its_availability_shown() {
    for available in [true, false] {
        let mut snapshot = with_preferences();
        snapshot.ask_available = Some(available);
        snapshot.preferences.as_mut().unwrap().ask_commands = Some(true);
        let (owner, transport) = manager_owner::channel(snapshot);
        let mut client = Client::start_checked(&transport, host(true), |_| {});
        let mut want = preferences_frame();
        want["ask_available"] = json!(available);
        want["preferences"]["ask_commands"] = json!(true);
        assert_eq!(client.next().await, want);
        let frame = json!({"type":"preferences","request":ID,"base":REV,"language":null,"sandbox":null,"model":null,
            "theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"ask_commands":false});
        client.input.send(Message::text(frame.to_string())).unwrap();
        let Command::Preferences { ask_commands, .. } = dispatched_command(&owner).await else {
            panic!("preferences expected")
        };
        assert_eq!(ask_commands, Some(false));
        owner.close();
    }
}

/// `check` of one create frame, on a host that offers the Safety choice.
fn check_json(body: &str, sandbox_choice: bool) -> Result<Checked, &'static str> {
    let command = serde_json::from_str::<WireCommand>(&format!(
        r#"{{"type":"create","request":"0000000000000001"{body}}}"#
    ))
    .unwrap();
    check(command, sandbox_choice, &Snapshot::default())
}

#[test]
fn allow_all_needs_its_own_confirmation_and_is_never_a_bots() {
    let refused = |body: &str, choice| check_json(body, choice).err();
    let level = r#","sandbox":"allow-all""#;
    assert_eq!(refused(level, true), Some("confirm_required"));
    assert_eq!(
        refused(&format!(r#"{level},"confirm_allow_all":false"#), true),
        Some("confirm_required")
    );
    // Neither level accepts the other's confirmation.
    assert_eq!(
        refused(&format!(r#"{level},"confirm_full_access":true"#), true),
        Some("invalid")
    );
    for other in [
        "",
        r#","sandbox":"read-only""#,
        r#","sandbox":"workspace-write""#,
        r#","sandbox":"danger-full-access","confirm_full_access":true"#,
    ] {
        for value in ["true", "false"] {
            assert_eq!(
                refused(&format!(r#"{other},"confirm_allow_all":{value}"#), true),
                Some("invalid"),
                "{other} {value}"
            );
        }
    }
    let confirmed = format!(r#"{level},"confirm_allow_all":true"#);
    assert_eq!(
        refused(&format!(r#"{confirmed},"bot":true"#), true),
        Some("invalid")
    );
    assert_eq!(refused(&confirmed, false), Some("sandbox_unavailable"));
    // Confirmed, not a bot: it starts, and it never asks even when the create says to.
    for body in [
        confirmed.clone(),
        format!(r#"{confirmed},"bot":false,"ask_commands":true"#),
    ] {
        let Ok(Checked::Ready(Command::Create { start, .. })) = check_json(&body, true) else {
            panic!("a create expected: {body}")
        };
        assert_eq!(start.sandbox, Some(SandboxPreset::AllowAll));
        assert_eq!(start.ask, AskCommands::Off);
    }
    // A bot task at its own level is unchanged.
    assert!(check_json(r#","sandbox":"workspace-write","bot":true"#, true).is_ok());
}

/// The confirmed create the page's tests send too.
#[test]
fn the_allow_all_create_fixture_is_accepted() {
    let command =
        serde_json::from_str::<WireCommand>(&fixture("management/create_allow_all.json")).unwrap();
    let Ok(Checked::Folder { sandbox, ask, .. }) = check(command, true, &Snapshot::default())
    else {
        panic!("folder check expected")
    };
    assert_eq!(sandbox, Some(SandboxPreset::AllowAll));
    assert_eq!(ask, AskCommands::Off);
}

/// Preferences have no value for Allow all, so a page cannot make it the saved level.
#[test]
fn allow_all_cannot_be_sent_as_a_preference() {
    let frame = r#"{"type":"preferences","request":"0000000000000001","base":"0000000000000001","language":null,"sandbox":"allow-all","model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"ask_commands":null}"#;
    assert!(serde_json::from_str::<WireCommand>(frame).is_err());
    let saved = frame.replace("allow-all", "workspace-write");
    assert!(serde_json::from_str::<WireCommand>(&saved).is_ok());
    assert!(
        serde_json::from_str::<crate::preferences::SafetyPreference>(r#""allow-all""#).is_err()
    );
}

/// Only the bridge's own fixed texts give a reason, and the page gets the code, never the text.
#[test]
fn a_failed_allow_all_start_is_reported_as_a_fixed_code() {
    use crate::wire::{ALLOW_ALL_NOT_APPLIED, ALLOW_ALL_REFUSED, ALLOW_ALL_UNCONFIRMED};
    for (error, reason) in [
        (ALLOW_ALL_REFUSED, Some(AllowAllFailure::TooOld)),
        (ALLOW_ALL_UNCONFIRMED, Some(AllowAllFailure::TooOld)),
        (ALLOW_ALL_NOT_APPLIED, Some(AllowAllFailure::Limited)),
        ("chela readiness timed out: no cause reported", None),
    ] {
        assert_eq!(AllowAllFailure::of(error), reason, "{error}");
        let noted = format!("{error}; chela may still be running");
        assert_eq!(AllowAllFailure::of(&noted), reason, "{noted}");
    }
    let failed = [
        AllowAllFailed {
            task: 9.into(),
            reason: AllowAllFailure::TooOld,
        },
        AllowAllFailed {
            task: 7.into(),
            reason: AllowAllFailure::Limited,
        },
    ];
    let id = WireId::from(9);
    let snapshot = Event::Snapshot {
        continue_failed: &[],
        tasks: &[],
        failed: Some(FailureIds::One(&id)),
        allow_all_failed: &failed,
        recent_folders: &[],
        sandbox_choice: true,
        models: Vec::new(),
        default_model: None,
        preferences: None,
        preferences_revision: None,
        bots: None,
        bots_revision: None,
        setup_check: None,
        ask_available: None,
    };
    assert_eq!(
        serde_json::to_string(&snapshot).unwrap(),
        fixture("management/snapshot_allow_all_failed.json")
    );
}

mod continuing {
    use super::*;
    use crate::journal::{Continuation, Continued, Sink, TEST_SINK, Task};
    use crate::manager_owner::{ContinueFailed, ContinueFailure};
    use std::sync::Arc;

    const CHAT: &str = "0123456789abcdef0123456789abcdef";

    struct Held;
    impl Continued for Held {
        fn open(&self, _folder: &str) -> Option<(String, Box<dyn Task>)> {
            None
        }
    }

    /// A host that can continue [`CHAT`] in `folder`, once.
    struct Host(std::path::PathBuf, Arc<std::sync::atomic::AtomicUsize>);
    impl Sink for Host {
        fn open(&self, _folder: &str) -> Option<(String, Box<dyn Task>)> {
            None
        }
        fn continuation(&self, chat: &str) -> Option<Continuation> {
            (chat == CHAT).then(|| {
                self.1.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Continuation::new("sess-1", self.0.clone(), Arc::new(Held))
            })
        }
    }

    fn with_host(folder: &std::path::Path) -> Arc<std::sync::atomic::AtomicUsize> {
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        TEST_SINK.set(Some(Arc::new(Host(folder.to_owned(), asked.clone()))));
        asked
    }

    #[test]
    fn a_continuing_create_takes_chelas_folder_and_id_from_the_host_alone() {
        let asked = with_host(std::path::Path::new("/work/proj"));
        let body = format!(r#","continue_chat":"{CHAT}""#);
        let Ok(Checked::Folder {
            raw,
            from_chat,
            bot,
            continuing,
            ..
        }) = check_json(&body, true)
        else {
            panic!("not a folder check");
        };
        assert_eq!((raw.as_str(), from_chat, bot), ("/work/proj", false, false));
        assert!(continuing.is_some());
        assert_eq!(asked.load(std::sync::atomic::Ordering::Relaxed), 1);

        // The page names no folder of its own, and no bot's task carries a chat on; the host is not even asked.
        for extra in [r#","folder":"/elsewhere""#, r#","bot":true"#] {
            let refused = check_json(&format!("{body}{extra}"), true).err();
            assert_eq!(refused, Some("invalid"), "{extra}");
        }
        assert_eq!(asked.load(std::sync::atomic::Ordering::Relaxed), 1);
        // A chat the host cannot continue.
        let other = r#","continue_chat":"ffffffffffffffffffffffffffffffff""#;
        assert_eq!(check_json(other, true).err(), Some("invalid"));
        TEST_SINK.set(None);
    }

    #[tokio::test]
    async fn a_folder_that_now_resolves_elsewhere_refuses_the_continuing_start() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (kept, other) = (root.join("kept"), root.join("other"));
        std::fs::create_dir(&kept).unwrap();
        std::fs::create_dir(&other).unwrap();
        let continuation = Continuation::new("sess-1", kept.clone(), Arc::new(Held));
        for (resolved, ok) in [(&kept, true), (&other, false)] {
            let folder = crate::folder::resolve(resolved.to_str().unwrap()).unwrap();
            let mut slot = Some(Checking {
                request: WireId::from(1),
                sandbox: None,
                model: None,
                ask: AskCommands::Off,
                bot: false,
                attachment_draft: None,
                continuing: Some(continuation.clone()),
                check: Box::pin(std::future::ready(Ok(folder))),
            });
            let (_, start, result) = folder_check(&mut slot).await;
            assert_eq!(result.is_ok(), ok);
            assert_eq!(start.folder.is_some(), ok);
        }
    }

    #[test]
    fn a_refused_continue_is_reported_as_a_fixed_code() {
        use crate::wire::{CONTINUE_IN_USE, CONTINUE_UNKNOWN};
        for (error, reason) in [
            (CONTINUE_UNKNOWN, Some(ContinueFailure::Unknown)),
            (CONTINUE_IN_USE, Some(ContinueFailure::InUse)),
            ("chela readiness timed out: no cause reported", None),
        ] {
            assert_eq!(ContinueFailure::of(error), reason, "{error}");
            let noted = format!("{error}; chela may still be running");
            assert_eq!(ContinueFailure::of(&noted), reason, "{noted}");
        }
        let failed = [
            ContinueFailed {
                task: 9.into(),
                reason: ContinueFailure::Unknown,
            },
            ContinueFailed {
                task: 7.into(),
                reason: ContinueFailure::InUse,
            },
        ];
        let id = WireId::from(9);
        let snapshot = Event::Snapshot {
            continue_failed: &failed,
            tasks: &[],
            failed: Some(FailureIds::One(&id)),
            allow_all_failed: &[],
            recent_folders: &[],
            sandbox_choice: true,
            models: Vec::new(),
            default_model: None,
            preferences: None,
            preferences_revision: None,
            bots: None,
            bots_revision: None,
            setup_check: None,
            ask_available: None,
        };
        assert_eq!(
            serde_json::to_string(&snapshot).unwrap(),
            fixture("management/snapshot_continue_failed.json")
        );
        let command: WireCommand =
            serde_json::from_str(&fixture("management/create_continue.json")).unwrap();
        assert!(matches!(
            command,
            WireCommand::Create { continue_chat: Some(chat), folder: None, .. } if chat == CHAT
        ));
    }
}
