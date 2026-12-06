//! Deadline-bound, single-delivery receipts for management intents.
use tokio::{
    sync::oneshot,
    time::{Instant, timeout_at},
};

/// The owner's disposition, or `Unknown` when no timely receipt is available.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Disposition {
    Accepted,
    Duplicate,
    Denied,
    Unknown,
}

pub struct ReceiptSender {
    send: oneshot::Sender<Disposition>,
    expires: Instant,
}

pub struct ReceiptReceiver {
    reply: oneshot::Receiver<Disposition>,
    expires: Instant,
}

/// Creates a receipt with the same deadline on both sides.
pub fn channel(expires: Instant) -> (ReceiptSender, ReceiptReceiver) {
    let (send, reply) = oneshot::channel();
    (
        ReceiptSender { send, expires },
        ReceiptReceiver { reply, expires },
    )
}

impl ReceiptSender {
    /// Skip queued work after the client leaves or the deadline elapses.
    /// Work already underway can still finish after the client sees unknown.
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

impl ReceiptReceiver {
    /// Wait for a receipt without consuming a result when this wait is cancelled.
    pub async fn receive(&mut self) -> Disposition {
        // A queued, already deadline-checked receipt wins even when Tokio's poll budget is spent.
        match self.reply.try_recv() {
            Ok(result) => return result,
            Err(oneshot::error::TryRecvError::Closed) => return Disposition::Unknown,
            Err(oneshot::error::TryRecvError::Empty) => {}
        }
        match timeout_at(self.expires, &mut self.reply).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Disposition::Unknown,
            Err(_) => self.close_and_drain(),
        }
    }

    /// Close admission before draining an already queued receipt.
    pub fn close_and_drain(&mut self) -> Disposition {
        self.reply.close();
        self.reply.try_recv().unwrap_or(Disposition::Unknown)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn receipts_are_classified_at_submission_not_when_polled() {
        let expires = Instant::now() - Duration::from_secs(1);
        for (reported, accepted) in [
            (expires - Duration::from_millis(1), true),
            (expires, false),
            (expires + Duration::from_millis(1), false),
        ] {
            let (sender, mut receiver) = channel(expires);
            assert!(sender.is_closed(), "elapsed owner deadline");
            assert_eq!(
                sender.send_at(Disposition::Accepted, reported).is_ok(),
                accepted
            );
            let expected = if accepted {
                Disposition::Accepted
            } else {
                Disposition::Unknown
            };
            assert_eq!(receiver.receive().await, expected);
        }
    }

    #[tokio::test]
    async fn confirmed_receipt_survives_expiry_with_an_exhausted_poll_budget() {
        tokio::spawn(async {
            let expires = Instant::now();
            let (sender, mut receiver) = channel(expires);
            assert!(
                sender
                    .send_at(Disposition::Accepted, expires - Duration::from_millis(1))
                    .is_ok()
            );
            while tokio::task::coop::has_budget_remaining() {
                tokio::task::coop::consume_budget().await;
            }
            let mut result = std::pin::pin!(receiver.receive());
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
            let (sender, mut receiver) = channel(Instant::now() + Duration::from_secs(5));
            if queued {
                assert!(sender.send(Disposition::Accepted).is_ok());
                assert_eq!(receiver.close_and_drain(), Disposition::Accepted);
            } else {
                assert_eq!(receiver.close_and_drain(), Disposition::Unknown);
                assert!(sender.send.is_closed());
                assert!(sender.send(Disposition::Accepted).is_err());
            }
            assert_eq!(receiver.close_and_drain(), Disposition::Unknown);
        }
    }

    #[tokio::test]
    async fn timer_fences_a_still_open_empty_channel() {
        let (sender, mut receiver) = channel(Instant::now());
        assert_eq!(receiver.receive().await, Disposition::Unknown);
        assert!(sender.send.is_closed());
    }
}
