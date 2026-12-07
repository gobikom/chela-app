//! Typed management state and the single owner's channel lifetime.
pub use crate::manager_receipt::{Disposition, ReceiptSender};
use serde::{Deserialize, Deserializer, Serialize, de};
use std::sync::{Arc, Mutex};
use tokio::sync::{Notify, watch};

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

pub struct Intent {
    pub command: Command,
    pub reply: ReceiptSender,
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

#[derive(Default)]
struct Slot {
    closed: bool,
    queued: Option<Intent>,
}

#[derive(Default)]
struct Inbox {
    slot: Mutex<Slot>,
    available: Notify,
    closed: Notify,
}

pub enum TrySendError {
    Full(Intent),
    Closed(Intent),
}

/// The non-cloneable app side of management. No channel or permit escapes.
pub struct Owner {
    inbox: Arc<Inbox>,
    tasks: watch::Sender<Arc<Snapshot>>,
}

impl Owner {
    pub async fn recv(&mut self) -> Option<Intent> {
        loop {
            {
                let mut slot = self.inbox.slot.lock().unwrap();
                if let Some(intent) = slot.queued.take() {
                    return Some(intent);
                }
                if slot.closed {
                    return None;
                }
            }
            // A single receiver exists, and notify_one stores a permit even
            // when the send occurs before this future starts waiting.
            self.inbox.available.notified().await;
        }
    }

    pub fn publish(&self, snapshot: Snapshot) {
        self.tasks.send_replace(Arc::new(snapshot));
    }

    #[cfg(test)]
    pub fn try_recv(&mut self) -> Option<Intent> {
        self.inbox.slot.lock().unwrap().queued.take()
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        let detached = {
            let mut slot = self.inbox.slot.lock().unwrap();
            slot.closed = true;
            slot.queued.take()
        };
        // Detaching is atomic with close; notifications and receipt teardown
        // can reenter the transport, and neither runs under the inbox lock.
        // Publish closure before a receipt wake can unwind out of this drop.
        self.inbox.closed.notify_waiters();
        drop(detached);
        // The only snapshot publisher stays alive through the receipt wake.
    }
}

/// The route side of the owner boundary. Does not expose a queue permit or publisher.
pub struct Transport {
    inbox: Arc<Inbox>,
    tasks: watch::Receiver<Arc<Snapshot>>,
}

/// A subscription yields owned immutable state, never a watch read guard.
pub struct Snapshots(watch::Receiver<Arc<Snapshot>>);

impl Snapshots {
    pub fn read_and_update(&mut self) -> Arc<Snapshot> {
        self.0.borrow_and_update().clone()
    }

    pub fn has_changed(&self) -> Result<bool, watch::error::RecvError> {
        self.0.has_changed()
    }

    pub async fn changed(&mut self) -> Result<(), watch::error::RecvError> {
        self.0.changed().await
    }
}

pub fn channel(initial: Snapshot) -> (Owner, Transport) {
    let (tasks, watch) = watch::channel(Arc::new(initial));
    let inbox = Arc::new(Inbox::default());
    (
        Owner {
            inbox: inbox.clone(),
            tasks,
        },
        Transport {
            inbox,
            tasks: watch,
        },
    )
}

impl Transport {
    pub fn is_closed(&self) -> bool {
        self.inbox.slot.lock().unwrap().closed
    }

    pub async fn closed(&self) {
        self.closed_at_boundary(|| {}).await;
    }

    async fn closed_at_boundary(&self, after_check: impl FnOnce()) {
        // Notified observes notify_waiters from creation, even before its
        // first poll registers a waker. Create it before checking the flag.
        let closed = self.inbox.closed.notified();
        if !self.is_closed() {
            after_check();
            closed.await;
        }
    }

    pub fn snapshots(&self) -> Snapshots {
        Snapshots(self.tasks.clone())
    }

    pub fn try_send(&self, intent: Intent) -> Result<(), TrySendError> {
        {
            let mut slot = self.inbox.slot.lock().unwrap();
            if slot.closed {
                return Err(TrySendError::Closed(intent));
            }
            if slot.queued.is_some() {
                return Err(TrySendError::Full(intent));
            }
            slot.queued = Some(intent);
        }
        self.inbox.available.notify_one();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manager_receipt;
    use std::{
        future::Future,
        pin::pin,
        sync::atomic::{AtomicBool, Ordering},
        task::{Context, Wake, Waker},
    };
    use tokio::time::Instant;

    struct ReceiptWake {
        transport: Arc<Transport>,
        publisher_open_and_admission_closed: AtomicBool,
    }

    impl Wake for ReceiptWake {
        fn wake(self: Arc<Self>) {
            // Fail rather than hanging if the old implementation invokes us under the lock.
            assert!(
                self.transport.inbox.slot.try_lock().is_ok(),
                "receipt woke under inbox lock"
            );
            let publisher_open = self.transport.snapshots().has_changed().is_ok();
            let (reply, _receipt) = manager_receipt::channel(Instant::now());
            let closed = matches!(
                self.transport.try_send(Intent {
                    command: Command::Create { request: 2.into() },
                    reply,
                }),
                Err(TrySendError::Closed(_))
            );
            self.publisher_open_and_admission_closed
                .store(publisher_open && closed, Ordering::SeqCst);
        }
    }

    fn intent(id: u64) -> Intent {
        let (reply, _) = manager_receipt::channel(Instant::now());
        Intent {
            command: Command::Create { request: id.into() },
            reply,
        }
    }

    #[derive(Default)]
    struct Wakes(std::sync::atomic::AtomicUsize);

    impl Wake for Wakes {
        fn wake(self: Arc<Self>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn pending_close_waiter_is_woken_even_if_receipt_wake_unwinds() {
        struct ReceiptWakePanics;
        impl Wake for ReceiptWakePanics {
            fn wake(self: Arc<Self>) {
                panic!("fixture receipt wake");
            }
        }

        let (owner, transport) = channel(Snapshot::default());
        let wakes = Arc::new(Wakes::default());
        let waker = Waker::from(wakes.clone());
        let mut close_cx = Context::from_waker(&waker);
        let mut waiting = pin!(transport.closed());
        assert!(waiting.as_mut().poll(&mut close_cx).is_pending());

        let (reply, mut receipt) =
            manager_receipt::channel(Instant::now() + std::time::Duration::from_secs(1));
        assert!(
            transport
                .try_send(Intent {
                    command: Command::Create { request: 1.into() },
                    reply,
                })
                .is_ok()
        );
        let receipt_waker = Waker::from(Arc::new(ReceiptWakePanics));
        let mut receipt_cx = Context::from_waker(&receipt_waker);
        let mut receive = pin!(receipt.receive());
        assert!(receive.as_mut().poll(&mut receipt_cx).is_pending());
        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| drop(owner)));
        assert_eq!(
            panic.unwrap_err().downcast_ref::<&str>(),
            Some(&"fixture receipt wake")
        );
        assert_eq!(wakes.0.load(Ordering::SeqCst), 1);
        assert!(waiting.as_mut().poll(&mut close_cx).is_ready());
    }

    #[test]
    fn closure_wakes_all_waiters_even_between_check_and_registration() {
        let (owner, transport) = channel(Snapshot::default());
        let wakes = Arc::new(Wakes::default());
        let waker = Waker::from(wakes.clone());
        let mut cx = Context::from_waker(&waker);
        let mut a = pin!(transport.closed());
        let mut b = pin!(transport.closed());
        let mut late = pin!(transport.closed());
        assert!(a.as_mut().poll(&mut cx).is_pending());
        assert!(b.as_mut().poll(&mut cx).is_pending());
        {
            let mut abandoned = pin!(transport.closed());
            assert!(abandoned.as_mut().poll(&mut cx).is_pending());
        }
        let mut racing = pin!(transport.closed_at_boundary(|| drop(owner)));
        assert!(racing.as_mut().poll(&mut cx).is_ready());
        assert_eq!(wakes.0.load(Ordering::SeqCst), 2);
        assert!(a.as_mut().poll(&mut cx).is_ready());
        assert!(b.as_mut().poll(&mut cx).is_ready());
        assert!(late.as_mut().poll(&mut cx).is_ready());
        assert!(matches!(
            transport.try_send(intent(1)),
            Err(TrySendError::Closed(_))
        ));
    }

    struct ReceiveWake(Arc<Transport>, AtomicBool);

    impl Wake for ReceiveWake {
        fn wake(self: Arc<Self>) {
            assert!(
                self.0.inbox.slot.try_lock().is_ok(),
                "receiver woke under inbox lock"
            );
            assert!(matches!(
                self.0.try_send(intent(2)),
                Err(TrySendError::Full(_))
            ));
            self.1.store(true, Ordering::SeqCst);
        }
    }

    #[test]
    fn pending_receive_wakes_outside_lock_and_cancellation_keeps_the_slot() {
        let (mut owner, transport) = channel(Snapshot::default());
        let probe = Arc::new(ReceiveWake(Arc::new(transport), AtomicBool::new(false)));
        let waker = Waker::from(probe.clone());
        let mut cx = Context::from_waker(&waker);
        {
            let mut pending = pin!(owner.recv());
            assert!(pending.as_mut().poll(&mut cx).is_pending());
            assert!(probe.0.try_send(intent(1)).is_ok());
            assert!(probe.1.load(Ordering::SeqCst));
            // Cancel after wake but before polling the ready receive.
        }
        for id in [1, 3] {
            let mut next = pin!(owner.recv());
            let std::task::Poll::Ready(Some(got)) = next.as_mut().poll(&mut cx) else {
                panic!("queued intent was lost");
            };
            assert_eq!(got.command, Command::Create { request: id.into() });
            if id == 1 {
                assert!(probe.0.try_send(intent(3)).is_ok());
            }
        }
        assert!(owner.try_recv().is_none());
    }

    #[tokio::test]
    async fn held_snapshot_does_not_retain_the_watch_read_lock() {
        let (owner, transport) = channel(Snapshot::default());
        let mut snapshots = transport.snapshots();
        let held: Arc<Snapshot> = snapshots.read_and_update();
        owner.publish(Snapshot {
            failed: Some(4.into()),
            ..Snapshot::default()
        });
        assert!(snapshots.has_changed().unwrap());
        snapshots.changed().await.unwrap();
        assert_eq!(snapshots.read_and_update().failed, Some(4.into()));
        assert_eq!(held.failed, None);
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_owner_discards_queued_intent_before_publication_ends() {
        let (owner, transport) = channel(Snapshot::default());
        let mut snapshots = transport.snapshots();
        owner.publish(Snapshot {
            failed: Some(1.into()),
            ..Snapshot::default()
        });
        assert_eq!(snapshots.read_and_update().failed, Some(1.into()));
        let (reply, mut receipt) =
            manager_receipt::channel(Instant::now() + std::time::Duration::from_secs(1));
        assert!(
            transport
                .try_send(Intent {
                    command: Command::Create { request: 1.into() },
                    reply
                })
                .is_ok()
        );
        let probe = Arc::new(ReceiptWake {
            transport: Arc::new(transport),
            publisher_open_and_admission_closed: AtomicBool::new(false),
        });
        let waker = Waker::from(probe.clone());
        let mut cx = Context::from_waker(&waker);
        let mut receive = pin!(receipt.receive());
        assert!(receive.as_mut().poll(&mut cx).is_pending());
        drop(owner);
        assert!(
            probe
                .publisher_open_and_admission_closed
                .load(Ordering::SeqCst)
        );
        assert!(probe.transport.is_closed());
        assert!(snapshots.has_changed().is_err());
        assert_eq!(
            receive.as_mut().poll(&mut cx),
            std::task::Poll::Ready(Disposition::Unknown)
        );
    }
}
