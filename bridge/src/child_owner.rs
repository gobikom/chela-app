//! Private child owner (chela-app #19/#31 prerequisite). NOT WIRED: no runtime caller yet;
//! `wire`/`lifecycle` integration is the next slice, so this does not satisfy #19 AC2.
//!
//! Invariant: one dedicated OS thread creates and owns exactly one `std::process::Child`
//! (created inside that thread, so a failed thread spawn means no child). A terminal
//! `Exited` record exists only after `try_wait` returned an actual status. Every owner
//! kill carries a `StopCause`; a caller timeout returns `None` and never touches state. No Tokio worker
//! owns the child, so a stalled or dropped runtime cannot relinquish its cleanup.
//! Scope: the direct child only; no process-tree, arbitrary-PID or GUI termination.
use std::{
    io,
    panic::{self, AssertUnwindSafe},
    process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
    },
    thread,
    time::{Duration, Instant},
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
    /// The supervisor panicked; cleanup was attempted and logged, but not trusted.
    SupervisorPanicked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Terminal {
    /// `try_wait` returned this status; the child is reaped. `stop: None` means the owner
    /// never killed it.
    Exited {
        status: ExitStatus,
        stop: Option<StopCause>,
    },
    /// `Command::spawn` failed on the owner thread; no child exists.
    SpawnFailed(io::ErrorKind),
    /// No trusted exit was observed (cleanup bounds exhausted, or the supervisor
    /// panicked): the child may still be alive and is never reported as gone.
    Unconfirmed {
        stop: Option<StopCause>,
        last: Failure,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum State {
    Starting,
    Running { stop: Option<StopCause> },
    Terminal(Terminal),
}

/// Explicit bounds for observation and cleanup retries. Worst-case stop time is about
/// `kill_attempts * observe_after_kill`. Zero counts are clamped to 1.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Policy {
    pub poll: Duration,
    pub kill_attempts: u32,
    pub observe_after_kill: Duration,
    /// Consecutive `try_wait` errors (reset by any `Ok`) before the owner kills.
    pub wait_error_budget: u32,
}

impl Policy {
    fn clamped(self) -> Self {
        Self {
            poll: self.poll.max(Duration::from_millis(1)),
            kill_attempts: self.kill_attempts.max(1),
            wait_error_budget: self.wait_error_budget.max(1),
            ..self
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

/// Piped handles taken from the child, delivered once.
pub(crate) struct Handoff {
    /// Informational only: never signal it; every termination goes through `Owner`.
    pub pid: u32,
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
}

pub(crate) struct Pending {
    pub owner: Owner,
    /// At most one message: the handles, or the spawn error kind. `Disconnected` without
    /// one means the owner thread panicked (see `state()`). Dropping this receiver before
    /// the send makes the owner kill the child (`HandoffDropped`); dropping it after the
    /// send is not detected, and the child runs until the `Owner` stops or is dropped.
    pub handoff: mpsc::Receiver<Result<Handoff, io::ErrorKind>>,
}

/// What the supervisor needs from a child; a seam so kill/wait failures are testable.
pub(crate) trait Owned {
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>>;
    fn kill(&mut self) -> io::Result<()>;
}

impl Owned for Child {
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        Child::try_wait(self)
    }
    fn kill(&mut self) -> io::Result<()> {
        Child::kill(self)
    }
}

/// `Err` only if the OS thread could not be created; then no child was ever spawned.
pub(crate) fn start(mut cmd: Command, policy: Policy) -> io::Result<Pending> {
    start_with(policy, move || spawn_child(&mut cmd))
}

/// Runs on the owner thread: the `Child` never exists anywhere else.
fn spawn_child(cmd: &mut Command) -> io::Result<(Child, Handoff)> {
    let mut child = cmd.spawn()?;
    let handoff = Handoff {
        pid: child.id(),
        stdin: child.stdin.take(),
        stdout: child.stdout.take(),
        stderr: child.stderr.take(),
    };
    Ok((child, handoff))
}

pub(crate) fn start_with<C, F>(policy: Policy, spawn: F) -> io::Result<Pending>
where
    C: Owned,
    F: FnOnce() -> io::Result<(C, Handoff)> + Send + 'static,
{
    let policy = policy.clamped();
    let shared = Arc::new(Shared {
        state: Mutex::new(State::Starting),
        changed: Condvar::new(),
        notify: Notify::new(),
    });
    let (stop_tx, stop_rx) = mpsc::channel();
    let (hand_tx, hand_rx) = mpsc::sync_channel(1);
    let thread_shared = shared.clone();
    thread::Builder::new()
        .name("child-owner".into())
        .spawn(move || {
            let guard = PanicGuard(&thread_shared);
            match spawn() {
                Ok((mut child, handoff)) => {
                    thread_shared.publish(State::Running { stop: None });
                    let delivered = hand_tx.send(Ok(handoff)).is_ok();
                    let initial = (!delivered).then_some(StopCause::HandoffDropped);
                    let end = panic::catch_unwind(AssertUnwindSafe(|| {
                        supervise(&mut child, &stop_rx, &policy, initial, &thread_shared)
                    }))
                    .unwrap_or_else(|_| recover(&mut child, &policy, &thread_shared));
                    thread_shared.publish(State::Terminal(end));
                }
                Err(e) => {
                    tracing::warn!(error = %e, "child owner: spawn failed");
                    thread_shared.publish(State::Terminal(Terminal::SpawnFailed(e.kind())));
                    // A dropped receiver is fine: the state above already records it.
                    let _ = hand_tx.send(Err(e.kind()));
                }
            }
            // Normal completion: disarm the guard so it does not publish `SupervisorPanicked`.
            std::mem::forget(guard);
        })?;
    Ok(Pending {
        owner: Owner {
            stop: Some(stop_tx),
            requested: AtomicBool::new(false),
            observer: Observer(shared),
        },
        handoff: hand_rx,
    })
}

/// Last resort if the owner thread unwinds outside `supervise` (or inside `recover`).
struct PanicGuard<'a>(&'a Shared);

impl Drop for PanicGuard<'_> {
    fn drop(&mut self) {
        tracing::error!("child owner thread panicked");
        let stop = self.0.requested_stop();
        self.0.publish(State::Terminal(Terminal::Unconfirmed {
            stop,
            last: Failure::SupervisorPanicked,
        }));
    }
}

/// `supervise` panicked while the child is still owned here: kill it anyway. The record
/// stays `Unconfirmed` because the supervision contract was broken.
fn recover<C: Owned>(child: &mut C, policy: &Policy, shared: &Shared) -> Terminal {
    let stop = shared.requested_stop();
    tracing::error!(
        ?stop,
        "child owner: supervisor panicked; killing the owned child"
    );
    let cleanup = reap(child, policy, stop);
    tracing::warn!(?cleanup, "child owner: cleanup after supervisor panic");
    Terminal::Unconfirmed {
        stop,
        last: Failure::SupervisorPanicked,
    }
}

fn supervise<C: Owned>(
    child: &mut C,
    stop_rx: &mpsc::Receiver<()>,
    policy: &Policy,
    mut stop: Option<StopCause>,
    shared: &Shared,
) -> Terminal {
    let mut wait_errors = 0;
    // Phase 1: observe until it exits on its own or the owner must kill it.
    while stop.is_none() {
        match child.try_wait() {
            Ok(Some(status)) => return Terminal::Exited { status, stop: None },
            Ok(None) => wait_errors = 0,
            Err(e) => {
                wait_errors += 1;
                tracing::warn!(error = %e, wait_errors, "child owner: try_wait failed");
                if wait_errors >= policy.wait_error_budget {
                    stop = Some(StopCause::ObservationFailed(e.kind()));
                    break;
                }
            }
        }
        match stop_rx.recv_timeout(policy.poll) {
            Ok(()) => stop = Some(StopCause::Requested),
            Err(RecvTimeoutError::Disconnected) => stop = Some(StopCause::OwnerDropped),
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
    shared.publish(State::Running { stop });
    reap(child, policy, stop)
}

/// Kill the owned handle and observe an actual status, within `policy`'s bounds.
fn reap<C: Owned>(child: &mut C, policy: &Policy, stop: Option<StopCause>) -> Terminal {
    let mut last = Failure::NoExitAfterKill;
    for attempt in 1..=policy.kill_attempts {
        if let Err(e) = child.kill() {
            tracing::warn!(error = %e, attempt, "child owner: kill failed");
            last = Failure::Kill(e.kind());
        }
        let deadline = Instant::now() + policy.observe_after_kill;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return Terminal::Exited { status, stop },
                Ok(None) => {}
                Err(e) => {
                    tracing::warn!(error = %e, attempt, "child owner: try_wait after kill failed");
                    if !matches!(last, Failure::Kill(_)) {
                        last = Failure::Wait(e.kind());
                    }
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(policy.poll);
        }
    }
    tracing::error!(
        ?stop,
        ?last,
        "child owner: no exit observed; child may still be alive"
    );
    Terminal::Unconfirmed { stop, last }
}

#[cfg(all(test, unix))]
#[path = "child_owner_tests.rs"]
mod tests;
