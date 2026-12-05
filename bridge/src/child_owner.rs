//! Private child-owner state contract (chela-app #19/#31 prerequisite, part A). NOT WIRED:
//! no runtime caller, and nothing here creates, kills or waits on an OS process; the owner
//! thread and its cleanup arrive in part B.
//!
//! Invariant: `pair` validates the `Policy` budget before any owner state exists, so an
//! out-of-bounds budget (including `Duration::MAX`) never reaches a supervisor. A
//! published `Terminal` is never replaced. A caller timeout returns `None` and never
//! touches state; every waiter that sees a terminal sees the same one. The `Owner` sends
//! at most one stop signal, and dropping it disconnects the channel, which is the only
//! other signal. An `Observer` can never stop anything.
use std::{
    io,
    process::ExitStatus,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};
use tokio::sync::Notify;

/// Why the owner killed the child. Never conflated with how it exited.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopCause {
    /// `Owner::stop` was called.
    Requested,
    /// The `Owner` was dropped.
    OwnerDropped,
    /// The startup handoff could not be sent (receiver already gone). Send-time only.
    HandoffDropped,
    /// `try_wait` failed `wait_error_budget` times in a row, so observation was abandoned.
    ObservationFailed(io::ErrorKind),
    /// The supervisor panicked before any other cause existed; recovery killed the child.
    SupervisorFailed,
}

/// The fixed failure classes that keep a record from being an observed exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Failure {
    /// A `kill` call failed (takes precedence over later wait errors).
    Kill(io::ErrorKind),
    /// `try_wait` failed after the kill.
    Wait(io::ErrorKind),
    /// Every kill succeeded but no exit was observed within the bounds.
    NoExitAfterKill,
    /// A panic left no cleanup outcome: in spawn (no child), or inside recovery's own
    /// cleanup after at least the first kill call.
    Panicked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Terminal {
    /// `try_wait` returned this status; the child is reaped. `stop: None` means the owner
    /// never killed it. `recovered` means the supervisor panicked and recovery observed it.
    Exited {
        status: ExitStatus,
        stop: Option<StopCause>,
        recovered: bool,
    },
    /// `Command::spawn` failed on the owner thread; no child exists.
    SpawnFailed(io::ErrorKind),
    /// No exit was observed (cleanup bounds exhausted or interrupted): the child may still
    /// be alive and is never reported as gone. `recovered` as for `Exited`.
    Unconfirmed {
        stop: Option<StopCause>,
        last: Failure,
        recovered: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum State {
    Starting,
    Running { stop: Option<StopCause> },
    Terminal(Terminal),
}

/// Explicit bounds for observation and cleanup retries, validated by `pair`.
/// Worst-case cleanup time is about `kill_attempts * (observe_after_kill + poll)`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Policy {
    /// 1 ms to 1 s.
    pub poll: Duration,
    /// 1 to 10.
    pub kill_attempts: u32,
    /// At most 60 s, measured as elapsed time (no `Instant` arithmetic).
    pub observe_after_kill: Duration,
    /// 1 to 100 consecutive `try_wait` errors (reset by any `Ok`) before the owner kills.
    pub wait_error_budget: u32,
}

impl Policy {
    fn validated(self) -> io::Result<Self> {
        let ok = (Duration::from_millis(1)..=Duration::from_secs(1)).contains(&self.poll)
            && (1..=10).contains(&self.kill_attempts)
            && self.observe_after_kill <= Duration::from_secs(60)
            && (1..=100).contains(&self.wait_error_budget);
        if ok {
            Ok(self)
        } else {
            let msg = "child owner: policy out of bounds";
            Err(io::Error::new(io::ErrorKind::InvalidInput, msg))
        }
    }
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            poll: Duration::from_millis(20),
            kill_attempts: 3,
            observe_after_kill: Duration::from_secs(2),
            wait_error_budget: 3,
        }
    }
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    notify: Notify,
}

impl Shared {
    fn get(&self) -> State {
        *self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn requested_stop(&self) -> Option<StopCause> {
        match self.get() {
            State::Running { stop } => stop,
            _ => None,
        }
    }

    /// Terminal state is never replaced.
    fn publish(&self, next: State) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*state, State::Terminal(_)) {
            return;
        }
        *state = next;
        drop(state);
        self.changed.notify_all();
        self.notify.notify_waiters();
    }
}

/// Read-only view: cloning or dropping it never stops the child.
#[derive(Clone)]
pub(crate) struct Observer(Arc<Shared>);

impl Observer {
    pub fn state(&self) -> State {
        self.0.get()
    }

    /// Blocks the calling OS thread; `None` means the caller timed out, not that it exited.
    pub fn wait_blocking(&self, timeout: Duration) -> Option<Terminal> {
        let state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        let (state, _) = self
            .0
            .changed
            .wait_timeout_while(state, timeout, |s| !matches!(s, State::Terminal(_)))
            .unwrap_or_else(|e| e.into_inner());
        match *state {
            State::Terminal(t) => Some(t),
            _ => None,
        }
    }

    /// Cancel-safe: dropping this future affects nothing but this caller.
    pub async fn terminal(&self) -> Terminal {
        loop {
            let notified = self.0.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let State::Terminal(t) = self.0.get() {
                return t;
            }
            notified.await;
        }
    }
}

/// The single stop-capable handle. Not `Clone`; dropping it requests stop once.
pub(crate) struct Owner {
    stop: Option<mpsc::Sender<()>>,
    requested: AtomicBool,
    observer: Observer,
}

impl Owner {
    pub fn observer(&self) -> Observer {
        self.observer.clone()
    }

    /// Idempotent and non-blocking.
    pub fn stop(&self) {
        if !self.requested.swap(true, Ordering::SeqCst)
            && let Some(tx) = &self.stop
        {
            // An error means the supervisor already ended; its terminal record stands.
            let _ = tx.send(());
        }
    }

    /// Requests stop, then blocks up to `timeout`; `None` is a caller timeout, not an exit.
    pub fn stop_and_wait(&self, timeout: Duration) -> Option<Terminal> {
        self.stop();
        self.observer.wait_blocking(timeout)
    }
}

impl Drop for Owner {
    /// Non-blocking: disconnecting the channel is the supervisor's `OwnerDropped` signal.
    fn drop(&mut self) {
        self.stop.take();
    }
}

/// The supervisor's side of one `Owner`: the stop channel and the state it publishes.
pub(crate) struct Supervisor {
    /// One `()` per `Owner::stop` (at most one); `Disconnected` once the `Owner` is dropped.
    pub stop_rx: mpsc::Receiver<()>,
    /// The validated budget for this owner.
    pub policy: Policy,
    shared: Arc<Shared>,
}

impl Supervisor {
    /// Terminal state is never replaced.
    pub fn publish(&self, next: State) {
        self.shared.publish(next);
    }

    /// The cause recorded in `Running`, if any.
    pub fn requested_stop(&self) -> Option<StopCause> {
        self.shared.requested_stop()
    }
}

/// Validates `policy`, then creates a connected owner and supervisor in `Starting`.
pub(crate) fn pair(policy: Policy) -> io::Result<(Owner, Supervisor)> {
    let policy = policy.validated()?;
    let shared = Arc::new(Shared {
        state: Mutex::new(State::Starting),
        changed: Condvar::new(),
        notify: Notify::new(),
    });
    let (stop_tx, stop_rx) = mpsc::channel();
    let owner = Owner {
        stop: Some(stop_tx),
        requested: AtomicBool::new(false),
        observer: Observer(shared.clone()),
    };
    Ok((
        owner,
        Supervisor {
            stop_rx,
            policy,
            shared,
        },
    ))
}

#[cfg(all(test, unix))]
#[path = "child_owner_tests.rs"]
mod tests;
