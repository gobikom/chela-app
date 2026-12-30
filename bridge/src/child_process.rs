//! Private owned child process (chela-app #19/#31 prerequisite, part B). NOT WIRED: no
//! runtime caller; desktop and `run` wiring follow only after promotion.
//!
//! Invariant: one dedicated OS thread creates and owns exactly one `std::process::Child`
//! (created inside that thread, so a failed thread spawn means no child). Every state
//! change goes through part A's validated `Supervisor`, so its forward-only, cause-keeping
//! publication rule applies. A terminal `Exited` record exists only after `try_wait`
//! returned an actual status. Every owner kill, including one made while recovering from
//! a supervisor panic, goes through `cleanup`, which records the stop cause before the
//! first kill and keeps a cause that is already recorded. A rejected publication is logged
//! and never silent: a rejected terminal leaves the supervisor's drop backstop to publish
//! `Unconfirmed`. A caller timeout returns `None` and never touches state. No Tokio worker
//! owns the child, so a stalled or dropped runtime cannot relinquish its cleanup.
//! Out-of-bounds `Policy` budgets are rejected before the owner thread or child exists.
//! Scope: the direct child only; no process-tree, arbitrary-PID or GUI termination.
use crate::child_owner::{Failure, Owner, Policy, State, StopCause, Supervisor, Terminal, pair};
use std::{
    io,
    panic::{self, AssertUnwindSafe},
    process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

// Two brief retries at the default three attempts use at most 200 ms of the
// lifecycle's 1 s kill margin, excluding scheduling and syscall overhead.
const KILL_ERROR_OBSERVATION: Duration = Duration::from_millis(100);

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
    /// one means the owner thread panicked before supervising (see the owner's state).
    /// Dropping this receiver before the send makes the owner kill the child
    /// (`HandoffDropped`); dropping it after the send is not detected, and the child runs
    /// until the `Owner` stops or is dropped.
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

/// `Err` if `policy` is out of bounds or the OS thread could not be created; then no
/// child was ever spawned.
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
    let (owner, sup) = pair(policy)?;
    let (hand_tx, hand_rx) = mpsc::sync_channel(1);
    // Any other panic on this thread drops `sup` while unwinding; its backstop publishes
    // `Unconfirmed { last: SupervisorEnded }`, so no waiter hangs.
    thread::Builder::new()
        .name("child-owner".into())
        .spawn(move || match panic::catch_unwind(AssertUnwindSafe(spawn)) {
            Ok(Ok((mut child, handoff))) => {
                checked(&sup, State::Running { stop: None });
                let delivered = hand_tx.send(Ok(handoff)).is_ok();
                let initial = (!delivered).then_some(StopCause::HandoffDropped);
                let end =
                    panic::catch_unwind(AssertUnwindSafe(|| supervise(&mut child, &sup, initial)))
                        .unwrap_or_else(|_| recover(&mut child, &sup));
                finish(sup, end);
            }
            Ok(Err(e)) => {
                tracing::warn!(error = %e, "child owner: spawn failed");
                finish(sup, Terminal::SpawnFailed(e.kind()));
                // A dropped receiver is fine: the state above already records it.
                let _ = hand_tx.send(Err(e.kind()));
            }
            // No child exists, so nothing to kill; `hand_tx` drops, disconnecting the handoff.
            Err(_) => {
                tracing::error!("child owner: spawn panicked before a child existed");
                let last = Failure::Panicked;
                let stop = None;
                finish(
                    sup,
                    Terminal::Unconfirmed {
                        stop,
                        last,
                        recovered: false,
                    },
                );
            }
        })?;
    Ok(Pending {
        owner,
        handoff: hand_rx,
    })
}

/// Publishes `next`; a rejection is a bug in this module and is logged, never dropped.
fn checked(sup: &Supervisor, next: State) -> bool {
    let accepted = sup.publish(next);
    if !accepted {
        let recorded = sup.requested_stop();
        tracing::error!(?next, ?recorded, "child owner: publication rejected");
    }
    accepted
}

/// Publishes the terminal and ends supervision. If it is rejected, dropping `sup` here
/// publishes the backstop `Unconfirmed` with the recorded cause: a visible failed
/// observation instead of a silently lost one.
fn finish(sup: Supervisor, end: Terminal) {
    checked(&sup, State::Terminal(end));
}

/// `supervise` panicked while the child is still owned here. Keep a cause that was already
/// recorded or selected, else `SupervisorFailed`, then run the same cleanup. A second panic
/// inside that cleanup is caught so the record still says it was interrupted.
fn recover<C: Owned>(child: &mut C, sup: &Supervisor) -> Terminal {
    let candidate = sup
        .requested_stop()
        .or_else(|| sup.selected_stop())
        .unwrap_or(StopCause::SupervisorFailed);
    let cause = sup.select_stop(candidate);
    tracing::error!(
        ?cause,
        "child owner: supervisor panicked; killing the owned child"
    );
    panic::catch_unwind(AssertUnwindSafe(|| cleanup(child, sup, cause, true))).unwrap_or_else(
        |_| {
            tracing::error!(?cause, "child owner: recovery cleanup panicked");
            Terminal::Unconfirmed {
                stop: sup.requested_stop().or(Some(cause)),
                last: Failure::Panicked,
                recovered: true,
            }
        },
    )
}

fn supervise<C: Owned>(child: &mut C, sup: &Supervisor, initial: Option<StopCause>) -> Terminal {
    let cause = match initial {
        Some(cause) => cause,
        None => match observe(child, sup) {
            Ok(status) => {
                let recovered = false;
                return Terminal::Exited {
                    status,
                    // Asked to end: not an exit of its own.
                    stop: sup.closing().then_some(StopCause::Requested),
                    recovered,
                };
            }
            Err(cause) => cause,
        },
    };
    cleanup(child, sup, cause, false)
}

/// Observe until the child exits on its own (`Ok`) or the owner must kill it (`Err`).
fn observe<C: Owned>(child: &mut C, sup: &Supervisor) -> Result<ExitStatus, StopCause> {
    let policy = sup.policy();
    let mut wait_errors = 0;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => wait_errors = 0,
            Err(e) => {
                wait_errors += 1;
                tracing::warn!(error = %e, wait_errors, "child owner: try_wait failed");
                if wait_errors >= policy.wait_error_budget {
                    return Err(StopCause::ObservationFailed(e.kind()));
                }
            }
        }
        if let Some(cause) = sup.selected_stop() {
            return Err(cause);
        }
        if sup.close_overdue() {
            return Err(StopCause::Requested);
        }
        thread::sleep(policy.poll);
    }
}

/// The one cleanup transition: record the cause (a cause already recorded wins), then
/// kill and observe. `Exited` only with an actual status, else `Unconfirmed`.
fn cleanup<C: Owned>(
    child: &mut C,
    sup: &Supervisor,
    cause: StopCause,
    recovered: bool,
) -> Terminal {
    let cause = sup.select_stop(cause);
    let cause = match checked(sup, State::Running { stop: Some(cause) }) {
        true => cause,
        false => sup.requested_stop().unwrap_or(cause),
    };
    let stop = Some(cause);
    match reap(child, &sup.policy()) {
        Ok(status) => Terminal::Exited {
            status,
            stop,
            recovered,
        },
        Err(last) => {
            tracing::error!(
                ?stop,
                ?last,
                "child owner: no exit observed; child may still be alive"
            );
            Terminal::Unconfirmed {
                stop,
                last,
                recovered,
            }
        }
    }
}

/// Kill the owned handle and observe an actual status, within `policy`'s bounds. Deadlines
/// use the monotonic clock relative to each kill, never a wall-clock epoch.
fn reap<C: Owned>(child: &mut C, policy: &Policy) -> Result<ExitStatus, Failure> {
    let inject_kill_error = cfg!(all(target_os = "linux", debug_assertions))
        && std::env::var_os("CHELA_APP_SMOKE_KILL_ERROR").is_some();
    reap_with(
        child,
        policy,
        inject_kill_error,
        Instant::now,
        thread::sleep,
    )
}

fn reap_with<C: Owned>(
    child: &mut C,
    policy: &Policy,
    inject_kill_error: bool,
    now: impl Fn() -> Instant,
    sleep: impl Fn(Duration),
) -> Result<ExitStatus, Failure> {
    let mut last = Failure::NoExitAfterKill;
    for attempt in 1..=policy.kill_attempts {
        let killed = if inject_kill_error && attempt == 1 {
            // Exercise the real diagnostic and retry; the next attempt still kills the real child.
            Err(io::Error::from(io::ErrorKind::Interrupted))
        } else {
            child.kill()
        };
        let retry_after_error = killed.is_err() && attempt < policy.kill_attempts;
        if let Err(e) = killed {
            tracing::warn!(error = %e, attempt, "child owner: kill failed");
            last = Failure::Kill(e.kind());
        }
        let window = if retry_after_error {
            policy.observe_after_kill.min(KILL_ERROR_OBSERVATION)
        } else {
            policy.observe_after_kill
        };
        let started = now();
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return Ok(status),
                Ok(None) => {}
                Err(e) => {
                    tracing::warn!(error = %e, attempt, "child owner: try_wait after kill failed");
                    if !matches!(last, Failure::Kill(_)) {
                        last = Failure::Wait(e.kind());
                    }
                }
            }
            let elapsed = now().duration_since(started);
            if elapsed >= window {
                break;
            }
            // Even a policy with a long poll interval must retry within the brief window.
            sleep(if retry_after_error {
                policy.poll.min(window - elapsed)
            } else {
                policy.poll
            });
        }
    }
    Err(last)
}

#[cfg(all(test, unix))]
#[path = "child_process_tests.rs"]
mod tests;
