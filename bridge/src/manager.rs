//! Desktop management carrier: the authenticated `/manage` WebSocket route. `app::TaskServer::bind`
//! mounts it on the shared listener. It never feeds child controller input.

#[cfg(test)]
pub(crate) mod tests;
pub use crate::manager_owner::{Command, Disposition, Owner, Phase, Snapshot, Task, WireId};
use crate::{
    admission::StartupFailures,
    auth::Guard,
    manager_owner::{self, Lease, LeaseError, Receipt, SubmitError, Transport},
};
use axum::{
    Router,
    extract::{
        State,
        ws::{Message, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{FutureExt, Sink, SinkExt, Stream, StreamExt};
use serde::Serialize;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::time::{self, MissedTickBehavior};

const MAX_MESSAGE: usize = 256;
const MAX_WRITE_BUFFER: usize = 4096;
// Each task has two fixed-width IDs and a fixed phase. The native admission
// limit is smaller; this is the carrier's independent encoding budget.
const MAX_SNAPSHOT_TASKS: usize = 32;
const RECEIPT_WAIT: Duration = Duration::from_secs(2);
const WRITE_WAIT: Duration = Duration::from_secs(2);
const OBSERVE_EVERY: Duration = Duration::from_millis(20);
const OWNER_CLOSED: &str = "owner_closed";

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Create,
    Close,
}

struct Pending {
    operation: Operation,
    id: WireId,
    deadline: Instant,
}

impl Pending {
    fn new(command: &Command, deadline: Instant) -> Self {
        let (operation, id) = match command {
            Command::Create { request } => (Operation::Create, request),
            Command::Close { task } => (Operation::Close, task),
        };
        Self {
            operation,
            id: id.clone(),
            deadline,
        }
    }

    fn event(&self, disposition: Disposition) -> Event<'_> {
        Event::Result {
            operation: self.operation,
            id: &self.id,
            disposition: match disposition {
                Disposition::Accepted => "accepted",
                Disposition::Duplicate => "duplicate",
                Disposition::Denied => "denied",
                Disposition::Unknown => "unknown",
            },
        }
    }
}

#[derive(Serialize)]
#[serde(untagged)]
enum FailureIds<'a> {
    One(&'a WireId),
    Two(&'a [WireId; 2]),
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Event<'a> {
    Snapshot {
        tasks: &'a [Task],
        #[serde(skip_serializing_if = "Option::is_none")]
        failed: Option<FailureIds<'a>>,
    },
    Rejected {
        reason: &'static str,
    },
    Result {
        operation: Operation,
        id: &'a WireId,
        disposition: &'static str,
    },
}

struct Manager {
    guard: Arc<Guard>,
    transport: Transport,
}

/// Builds the authenticated `/manage` router. Mounting is the caller's choice; `app::TaskServer::bind`
/// merges it into the shared listener.
pub fn router(guard: Arc<Guard>, initial: Snapshot) -> (Router, Owner) {
    let (owner, transport) = manager_owner::channel(initial);
    let route = Router::new()
        .route("/manage", get(upgrade))
        .with_state(Arc::new(Manager { guard, transport }));
    (route, owner)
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
    // The mailbox lease is also the upgrade permit. There is no separate slot.
    let lease = match manager.transport.connect() {
        Ok(lease) => lease,
        Err(LeaseError::Busy) => return StatusCode::CONFLICT.into_response(),
        Err(LeaseError::Closed) => {
            tracing::debug!(reason = OWNER_CLOSED, "management upgrade unavailable");
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
    };
    upgrade
        .protocols([protocol])
        .max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_WRITE_BUFFER)
        .on_upgrade(move |socket| manage(socket, lease))
}

async fn write_before_deadline<E>(
    write: impl Future<Output = Result<(), E>>,
    receipt: bool,
) -> bool {
    let failure = match time::timeout(WRITE_WAIT, write).await {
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

async fn send_frame<S: Sink<Message> + Unpin>(
    socket: &mut S,
    event: Event<'_>,
    receipt: bool,
) -> bool {
    let Ok(event) = serde_json::to_string(&event) else {
        warn_failure("event encoding failed", receipt);
        return false;
    };
    write_before_deadline(socket.send(Message::text(event)), receipt).await
}

async fn wait_deadline(pending: Option<Instant>) {
    match pending {
        Some(deadline) => time::sleep_until(time::Instant::from_std(deadline)).await,
        None => std::future::pending().await,
    }
}

async fn manage<S, E>(mut socket: S, mut lease: Lease)
where
    S: Stream<Item = Result<Message, E>> + Sink<Message> + Unpin,
{
    let mut tick = time::interval_at(time::Instant::now() + OBSERVE_EVERY, OBSERVE_EVERY);
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut seen: Option<Arc<Snapshot>> = None;
    let mut pending: Option<Pending> = None;
    let mut rejection = None;
    let mut pong_queued = false;
    let mut peer_turn = false;
    loop {
        // The coherent observation commits the next application frame. A
        // receipt earned after this point waits for the bounded in-flight write.
        let (view, receipt) = lease.observe();
        if let Receipt::Ready(result) = receipt {
            // Only this lease can consume or cancel its terminal result.
            let Some(done) = pending.take() else {
                warn_failure("unexpected terminal receipt", false);
                return;
            };
            if lease.take_result() != Some(result) {
                warn_failure("terminal receipt changed", true);
                return;
            }
            let sent = send_frame(&mut socket, done.event(result), true).await;
            if view.closed && (!sent || result == Disposition::Unknown) {
                warn_failure(OWNER_CLOSED, true);
            }
            if !sent || view.closed {
                return;
            }
            // The application's send includes the transport flush, which also
            // drives any automatic Pong already queued by the read.
            pong_queued = false;
            // Refresh after an await before considering the snapshot.
            continue;
        }
        if view.closed {
            return;
        }
        if std::mem::take(&mut pong_queued) {
            if !write_before_deadline(socket.flush(), pending.is_some()).await {
                return;
            }
            continue;
        }
        if let Some(reason) = rejection.take() {
            if !send_frame(&mut socket, Event::Rejected { reason }, pending.is_some()).await {
                return;
            }
            continue;
        }
        // After yielding from a snapshot write, give the peer one cooperative
        // read ahead of another snapshot. Refreshing above also services any
        // receipt earned while the write or the yield was pending.
        let ready_input = if std::mem::take(&mut peer_turn) {
            socket.next().now_or_never()
        } else {
            None
        };
        if ready_input.is_none()
            && seen
                .as_ref()
                .is_none_or(|old| !Arc::ptr_eq(old, &view.snapshot))
        {
            if view.snapshot.tasks.len() > MAX_SNAPSHOT_TASKS {
                warn_failure("snapshot exceeds the encoding budget", pending.is_some());
                return;
            }
            let event = Event::Snapshot {
                tasks: &view.snapshot.tasks,
                failed: match &view.snapshot.failed {
                    StartupFailures::None => None,
                    StartupFailures::One(id) => Some(FailureIds::One(id)),
                    StartupFailures::Two(ids) => Some(FailureIds::Two(ids)),
                },
            };
            if !send_frame(&mut socket, event, pending.is_some()).await {
                return;
            }
            seen = Some(view.snapshot);
            peer_turn = true;
            // Let Tokio replenish the budget before giving the socket its
            // read turn. Keep the transport's cooperative work limit enabled.
            tokio::task::yield_now().await;
            continue;
        }
        let deadline = pending.as_ref().map(|p| p.deadline);
        let message = match ready_input {
            Some(message) => message,
            None => tokio::select! {
                biased;
                _ = wait_deadline(deadline) => continue,
                _ = tick.tick() => continue,
                message = socket.next() => message,
            },
        };
        let reason = match message {
            Some(Ok(Message::Text(text))) if text.len() <= MAX_MESSAGE => {
                match serde_json::from_str::<Command>(text.as_str()) {
                    Ok(_) if pending.is_some() => "busy",
                    Ok(command) => {
                        let admitted = Pending::new(&command, Instant::now() + RECEIPT_WAIT);
                        match lease.submit(command, admitted.deadline) {
                            Ok(()) => {
                                pending = Some(admitted);
                                continue;
                            }
                            Err(SubmitError::Closed) => continue,
                            Err(
                                SubmitError::Busy | SubmitError::Expired | SubmitError::Exhausted,
                            ) => "busy",
                        }
                    }
                    Err(_) => "invalid",
                }
            }
            Some(Ok(Message::Ping(_))) => {
                // Re-observe before choosing a standalone flush for the Pong
                // Tungstenite queued while reading Ping.
                pong_queued = true;
                continue;
            }
            Some(Ok(Message::Pong(_))) => continue,
            Some(Ok(Message::Binary(_) | Message::Text(_))) => "invalid",
            Some(Ok(Message::Close(_))) => {
                // Cancel queued work at disconnect, but hold the lease through the
                // bounded close handshake so a second session cannot overlap it.
                lease.cancel();
                write_before_deadline(socket.flush(), false).await;
                return;
            }
            Some(Err(_)) => {
                warn_failure("socket receive failed", pending.is_some());
                return;
            }
            None => return,
        };
        rejection = Some(reason);
    }
}
