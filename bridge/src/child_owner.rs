//! Private child owner (chela-app #19/#31 prerequisite). NOT WIRED: no runtime caller yet;
//! `wire`/`lifecycle` integration is the next slice, so this does not satisfy #19 AC2.
//!
//! Invariant: one dedicated OS thread creates and owns exactly one `std::process::Child`
//! (created inside that thread, so a failed thread spawn means no child). A terminal
//! `Exited` record exists only after `try_wait` returned an actual status. A stop request
//! and a caller timeout are recorded separately from the observed exit. No Tokio worker
//! owns the child, so a stalled or dropped runtime cannot relinquish its cleanup.
//! Scope: the direct child only; no process-tree, arbitrary-PID or GUI termination.
use std::{
    io,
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

/// Why the owner was asked to stop the child. Never conflated with how it exited.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopCause {
    Requested,
    OwnerDropped,
    HandoffDropped,
}

/// The fixed failure classes that keep a record from being an observed exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Failure {
    Kill(io::ErrorKind),
    Wait(io::ErrorKind),
    NoExitAfterKill,
    SupervisorPanicked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Terminal {
    /// `try_wait` returned this status; the child is reaped.
    Exited {
        status: ExitStatus,
        stop: Option<StopCause>,
    },
    SpawnFailed(io::ErrorKind),
    /// The retry budget ran out without an observed exit: the child may still be alive
    /// and is never reported as gone.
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

/// Explicit bounds for observation and cleanup retries.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Policy {
    pub poll: Duration,
    pub kill_attempts: u32,
    pub observe_after_kill: Duration,
    pub wait_error_budget: u32,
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
            let _ = tx.send(());
        }
    }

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
    pub pid: u32,
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
}

pub(crate) struct Pending {
    pub owner: Owner,
    /// Exactly one message: the handles, or the spawn error kind.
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
            let child = match spawn() {
                Ok((child, handoff)) => {
                    thread_shared.publish(State::Running { stop: None });
                    let delivered = hand_tx.send(Ok(handoff)).is_ok();
                    Some((child, delivered))
                }
                Err(e) => {
                    let _ = hand_tx.send(Err(e.kind()));
                    thread_shared.publish(State::Terminal(Terminal::SpawnFailed(e.kind())));
                    None
                }
            };
            if let Some((child, delivered)) = child {
                let initial = (!delivered).then_some(StopCause::HandoffDropped);
                let end = supervise(child, &stop_rx, &policy, initial, &thread_shared);
                thread_shared.publish(State::Terminal(end));
            }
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

/// Publishes an `Unconfirmed` record if the supervisor thread unwinds.
struct PanicGuard<'a>(&'a Shared);

impl Drop for PanicGuard<'_> {
    fn drop(&mut self) {
        self.0.publish(State::Terminal(Terminal::Unconfirmed {
            stop: None,
            last: Failure::SupervisorPanicked,
        }));
    }
}

fn supervise<C: Owned>(
    mut child: C,
    stop_rx: &mpsc::Receiver<()>,
    policy: &Policy,
    mut stop: Option<StopCause>,
    shared: &Shared,
) -> Terminal {
    let mut wait_errors = 0;
    // Phase 1: observe until it exits on its own or a stop is requested.
    while stop.is_none() {
        match child.try_wait() {
            Ok(Some(status)) => return Terminal::Exited { status, stop: None },
            Ok(None) => {}
            Err(e) => {
                wait_errors += 1;
                if wait_errors >= policy.wait_error_budget {
                    // Observation is broken: escalate to the owned kill + observe path.
                    return reap(child, policy, None, Failure::Wait(e.kind()));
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
    reap(child, policy, stop, Failure::NoExitAfterKill)
}

/// Kill the owned handle and observe an actual status, within `policy`'s bounds.
fn reap<C: Owned>(
    mut child: C,
    policy: &Policy,
    stop: Option<StopCause>,
    mut last: Failure,
) -> Terminal {
    for _ in 0..policy.kill_attempts {
        last = Failure::NoExitAfterKill;
        if let Err(e) = child.kill() {
            last = Failure::Kill(e.kind());
        }
        let deadline = Instant::now() + policy.observe_after_kill;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return Terminal::Exited { status, stop },
                Ok(None) => {}
                Err(e) => last = Failure::Wait(e.kind()),
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(policy.poll);
        }
    }
    Terminal::Unconfirmed { stop, last }
}

#[cfg(all(test, unix))]
#[path = "child_owner_tests.rs"]
mod tests;
