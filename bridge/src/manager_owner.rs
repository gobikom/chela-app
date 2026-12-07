//! Typed management state and the single owner's channel lifetime.
pub use crate::manager_receipt::{Disposition, ReceiptSender};
use serde::{Deserialize, Deserializer, Serialize, de};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, watch};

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

/// The non-cloneable app side of management. No channel or permit escapes.
pub struct Owner {
    commands: mpsc::Receiver<Intent>,
    tasks: watch::Sender<Snapshot>,
    admission: Arc<Mutex<()>>,
}

impl Owner {
    pub async fn recv(&mut self) -> Option<Intent> {
        self.commands.recv().await
    }

    pub fn publish(&self, snapshot: Snapshot) {
        self.tasks.send_replace(snapshot);
    }

    #[cfg(test)]
    pub fn try_recv(&mut self) -> Result<Intent, mpsc::error::TryRecvError> {
        self.commands.try_recv()
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        // Serialize even the internal reservation in try_send with close.
        let _fence = self.admission.lock().unwrap();
        self.commands.close();
        while self.commands.try_recv().is_ok() {}
    }
}

/// The route side of the owner boundary. Does not expose a queue permit or publisher.
pub struct Transport {
    commands: mpsc::Sender<Intent>,
    tasks: watch::Receiver<Snapshot>,
    admission: Arc<Mutex<()>>,
}

pub fn channel(initial: Snapshot) -> (Owner, Transport) {
    let (send, commands) = mpsc::channel(1);
    let (tasks, watch) = watch::channel(initial);
    let admission = Arc::new(Mutex::new(()));
    (
        Owner {
            commands,
            tasks,
            admission: admission.clone(),
        },
        Transport {
            commands: send,
            tasks: watch,
            admission,
        },
    )
}

impl Transport {
    pub fn is_closed(&self) -> bool {
        self.commands.is_closed()
    }

    pub async fn closed(&self) {
        self.commands.closed().await;
    }

    pub fn snapshots(&self) -> watch::Receiver<Snapshot> {
        self.tasks.clone()
    }

    pub fn try_send(&self, intent: Intent) -> Result<(), mpsc::error::TrySendError<Intent>> {
        let _fence = self.admission.lock().unwrap();
        self.commands.try_send(intent)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manager_receipt;
    use tokio::time::Instant;

    #[tokio::test]
    async fn dropping_owner_discards_queued_intent_before_publication_ends() {
        let (owner, transport) = channel(Snapshot::default());
        let mut snapshots = transport.snapshots();
        owner.publish(Snapshot {
            failed: Some(1.into()),
            ..Snapshot::default()
        });
        assert_eq!(snapshots.borrow_and_update().failed, Some(1.into()));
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
        drop(owner);
        assert!(transport.is_closed());
        assert!(snapshots.has_changed().is_err());
        // Check without closing the receiver ourselves: the queued sender was dropped.
        assert_eq!(
            futures_util::FutureExt::now_or_never(receipt.receive()),
            Some(Disposition::Unknown)
        );
    }
}
