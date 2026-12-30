//! Fixture children are fixed, benign `sleep`/`exit` programs only. A PID check below is
//! Linux `/proc` evidence that the direct child was reaped; it says nothing about Windows
//! or about process trees.
use super::*;
use crate::child_owner::StopRequest;
use std::{
    io::{Read, Write},
    os::unix::process::ExitStatusExt,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::Duration,
};

const LONG: Duration = Duration::from_secs(10);

enum Fixture {
    Exit(u8),
    ExitOnInput(u8),
    Sleep,
}

fn fixture(kind: Fixture) -> Command {
    let mut cmd = match kind {
        Fixture::Exit(code) => sh(&format!("exit {code}")),
        Fixture::ExitOnInput(code) => sh(&format!("read line; exit {code}")),
        Fixture::Sleep => {
            let mut cmd = Command::new("sleep");
            cmd.arg("30");
            cmd
        }
    };
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    cmd
}

fn sh(script: &str) -> Command {
    let mut cmd = Command::new("sh");
    cmd.args(["-c", script]);
    cmd
}

fn quick() -> Policy {
    Policy {
        poll: Duration::from_millis(5),
        kill_attempts: 2,
        observe_after_kill: Duration::from_millis(200),
        wait_error_budget: 2,
    }
}

fn running(kind: Fixture) -> (Owner, Handoff) {
    let pending = start(fixture(kind), Policy::default()).unwrap();
    let handoff = pending.handoff.recv_timeout(LONG).unwrap().unwrap();
    (pending.owner, handoff)
}

fn exited(t: Option<Terminal>) -> (ExitStatus, Option<StopCause>) {
    match t {
        Some(Terminal::Exited {
            status,
            stop,
            recovered: false,
        }) => (status, stop),
        other => panic!("expected an observed exit, got {other:?}"),
    }
}

/// An observed SIGKILL exit, recorded with the owner's stop cause.
fn killed(t: Option<Terminal>, cause: StopCause) {
    let (status, stop) = exited(t);
    assert_eq!((status.signal(), stop), (Some(9), Some(cause)));
}

/// Linux-only: the reaped direct child no longer has a /proc entry (barring PID reuse).
fn assert_reaped(pid: u32) {
    if cfg!(target_os = "linux") {
        assert!(
            !std::path::Path::new(&format!("/proc/{pid}")).exists(),
            "pid {pid} left"
        );
    }
}

#[test]
fn natural_exit_status_is_observed_without_stop() {
    let (owner, h) = running(Fixture::Exit(7));
    let (status, stop) = exited(owner.observer().wait_blocking(LONG));
    assert_eq!((status.code(), stop), (Some(7), None));
    assert_reaped(h.pid);
}

#[test]
fn stop_kills_and_observes_the_owned_child_and_pipes_reach_eof() {
    let (owner, mut h) = running(Fixture::Sleep);
    assert_eq!(owner.observer().state(), State::Running { stop: None });
    let first = owner.stop_and_wait(LONG);
    killed(first, StopCause::Requested);
    // Repeated stop is idempotent and returns the same cached record.
    assert_eq!(owner.stop_and_wait(LONG), first);
    let mut buf = Vec::new();
    h.stdout.take().unwrap().read_to_end(&mut buf).unwrap();
    assert!(buf.is_empty());
    let write = h.stdin.take().unwrap().write_all(b"x");
    assert_eq!(write.unwrap_err().kind(), io::ErrorKind::BrokenPipe);
    assert!(h.stderr.is_none(), "fixture sets stderr to null");
    assert_reaped(h.pid);
}

#[test]
fn caller_timeout_is_not_an_exit_and_the_later_exit_is_still_observed() {
    // The child exits only after the test writes a line, so no wall-clock race.
    let (owner, mut h) = running(Fixture::ExitOnInput(4));
    let observer = owner.observer();
    assert_eq!(observer.wait_blocking(Duration::from_millis(20)), None);
    assert_eq!(observer.state(), State::Running { stop: None });
    h.stdin.take().unwrap().write_all(b"go\n").unwrap();
    let (status, stop) = exited(observer.wait_blocking(LONG));
    assert_eq!((status.code(), stop), (Some(4), None));
    assert_reaped(h.pid);
}

#[test]
fn stop_after_the_natural_exit_does_not_rewrite_the_record() {
    let (owner, _h) = running(Fixture::Exit(3));
    let natural = owner.observer().wait_blocking(LONG);
    assert_eq!(exited(natural).1, None);
    assert_eq!(owner.stop_and_wait(LONG), natural);
}

#[test]
fn a_queued_stop_is_recorded_before_the_owner_drop() {
    let (owner, h) = running(Fixture::Sleep);
    let observer = owner.observer();
    owner.stop();
    drop(owner);
    let (_, stop) = exited(observer.wait_blocking(LONG));
    assert_eq!(stop, Some(StopCause::Requested));
    assert_reaped(h.pid);
}

#[test]
fn dropping_the_owner_stops_once_but_cloned_observers_never_do() {
    let (owner, h) = running(Fixture::Sleep);
    let observer = owner.observer();
    drop(observer.clone());
    assert_eq!(observer.wait_blocking(Duration::from_millis(50)), None);
    drop(owner);
    killed(observer.wait_blocking(LONG), StopCause::OwnerDropped);
    assert_reaped(h.pid);
}

#[test]
fn os_supervisor_reaps_after_a_publication_with_no_wake() {
    let (owner, h) = running(Fixture::Sleep);
    owner.stop_with_cause(StopRequest::EventStreamEnded);
    owner.stop();
    killed(
        owner.observer().wait_blocking(LONG),
        StopCause::EventStreamEnded,
    );
    assert_reaped(h.pid);
}

#[test]
fn dropped_startup_receiver_leaves_cleanup_with_the_supervisor() {
    failed_handoff(None, StopCause::HandoffDropped);
}

#[test]
fn a_requested_stop_wins_when_the_startup_handoff_is_lost() {
    failed_handoff(Some(StopRequest::Requested), StopCause::Requested);
}

fn failed_handoff(request: Option<StopRequest>, expected: StopCause) {
    // The spawn waits until the receiver is gone, so the handoff send must fail.
    let (go_tx, go_rx) = mpsc::channel::<()>();
    let pid = Arc::new(AtomicU32::new(0));
    let seen = pid.clone();
    let pending = start_with(Policy::default(), move || {
        go_rx.recv().unwrap();
        let spawned = spawn_child(&mut fixture(Fixture::Sleep))?;
        seen.store(spawned.1.pid, Ordering::SeqCst);
        Ok(spawned)
    })
    .unwrap();
    let Pending { owner, handoff } = pending;
    if let Some(cause) = request {
        owner.stop_with_cause(cause);
    }
    drop(handoff);
    go_tx.send(()).unwrap();
    killed(owner.observer().wait_blocking(LONG), expected);
    assert_reaped(pid.load(Ordering::SeqCst));
}

#[test]
fn outside_runtime_stop_and_os_wait_complete_while_the_only_worker_is_blocked() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let (observed, pid) = rt.block_on(async {
        let (owner, h) = running(Fixture::Sleep);
        let observer = owner.observer();
        // The stop comes from a plain OS thread while the only worker blocks below, so no
        // runtime progress can be what kills and reaps the child.
        let stopper = thread::spawn(move || owner.stop_and_wait(LONG));
        let observed = observer.wait_blocking(LONG);
        assert_eq!(stopper.join().unwrap(), observed);
        (observed, h.pid)
    });
    killed(observed, StopCause::Requested);
    assert_reaped(pid);
}

#[test]
fn spawn_failure_is_classified_and_hands_off_the_error() {
    let mut cmd = Command::new("/nonexistent/child-owner-fixture");
    cmd.stdin(Stdio::null());
    let pending = start(cmd, Policy::default()).unwrap();
    let kind = io::ErrorKind::NotFound;
    assert_eq!(
        pending.handoff.recv_timeout(LONG).unwrap().err(),
        Some(kind)
    );
    let t = pending.owner.observer().wait_blocking(LONG);
    assert_eq!(t, Some(Terminal::SpawnFailed(kind)));
}

/// Synthetic child: scripted `kill`/`try_wait` results, no process involved.
#[derive(Default)]
struct Scripted {
    kill: Option<io::ErrorKind>,
    waits: Vec<io::Result<Option<ExitStatus>>>,
    /// Until `after_kills` kills happened, `try_wait` returns `Ok(None)`; then it panics
    /// `panics` times before consuming `waits`.
    panics: u32,
    after_kills: u32,
    counts: Arc<Counts>,
}

/// `kill` invocations and returned exit statuses, counted separately.
#[derive(Default)]
struct Counts {
    kills: AtomicU32,
    statuses: AtomicU32,
}

impl Counts {
    fn get(&self) -> (u32, u32) {
        let kills = self.kills.load(Ordering::SeqCst);
        (kills, self.statuses.load(Ordering::SeqCst))
    }
}

impl Owned for Scripted {
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        if self.counts.kills.load(Ordering::SeqCst) < self.after_kills {
            return Ok(None);
        }
        if self.panics > 0 {
            self.panics -= 1;
            panic!("scripted panic");
        }
        let next = if self.waits.is_empty() {
            Ok(None)
        } else {
            self.waits.remove(0)
        };
        if matches!(next, Ok(Some(_))) {
            self.counts.statuses.fetch_add(1, Ordering::SeqCst);
        }
        next
    }
    fn kill(&mut self) -> io::Result<()> {
        self.counts.kills.fetch_add(1, Ordering::SeqCst);
        self.kill.map_or(Ok(()), |k| Err(k.into()))
    }
}

fn no_handles() -> Handoff {
    Handoff {
        pid: 0,
        stdin: None,
        stdout: None,
        stderr: None,
    }
}

fn scripted(child: Scripted) -> (Owner, Arc<Counts>) {
    let counts = child.counts.clone();
    let pending = start_with(quick(), move || Ok((child, no_handles()))).unwrap();
    pending.handoff.recv_timeout(LONG).unwrap().ok().unwrap();
    (pending.owner, counts)
}

fn unconfirmed(stop: Option<StopCause>, last: Failure, recovered: bool) -> Option<Terminal> {
    Some(Terminal::Unconfirmed {
        stop,
        last,
        recovered,
    })
}

fn exit(status: ExitStatus, stop: Option<StopCause>, recovered: bool) -> Terminal {
    Terminal::Exited {
        status,
        stop,
        recovered,
    }
}

fn interrupted() -> io::Result<Option<ExitStatus>> {
    Err(io::ErrorKind::Interrupted.into())
}

#[test]
fn stop_without_an_observed_exit_is_unconfirmed_not_exited() {
    let denied = io::ErrorKind::PermissionDenied;
    for (kill, last) in [
        (Some(denied), Failure::Kill(denied)),
        (None, Failure::NoExitAfterKill),
    ] {
        let (owner, counts) = scripted(Scripted {
            kill,
            ..Default::default()
        });
        let stop = Some(StopCause::Requested);
        let t = owner.stop_and_wait(LONG);
        assert_eq!(t, unconfirmed(stop, last, false));
        assert_eq!(counts.get(), (quick().kill_attempts, 0));
    }
}

#[test]
fn failed_kill_is_observed_briefly_before_retrying() {
    let status = ExitStatus::from_raw(9);
    let mut child = RetryChild::new(
        &[Some(io::ErrorKind::Interrupted), None, None],
        Some((2, 11, status)),
    );
    assert_eq!(reap_with_counted_polls(&mut child), Ok(status));
    assert_eq!(child.polls, [6, 11]);
}

#[test]
fn exit_during_brief_observation_needs_no_retry() {
    let status = ExitStatus::from_raw(0);
    let mut child = RetryChild::new(
        &[Some(io::ErrorKind::Interrupted), None],
        Some((1, 2, status)),
    );
    assert_eq!(reap_with_counted_polls(&mut child), Ok(status));
    assert_eq!(child.polls, [2]);
}

#[test]
fn successful_kill_gets_the_full_observation_window() {
    let status = ExitStatus::from_raw(9);
    let mut child = RetryChild::new(&[None, None], Some((1, 11, status)));
    assert_eq!(reap_with_counted_polls(&mut child), Ok(status));
    assert_eq!(child.polls, [11]);
}

#[test]
fn final_failed_kill_gets_the_full_window_and_keeps_its_failure() {
    use io::ErrorKind::{Interrupted, PermissionDenied};
    let mut child = RetryChild::new(
        &[Some(Interrupted), Some(Interrupted), Some(PermissionDenied)],
        None,
    );
    assert_eq!(
        reap_with_counted_polls(&mut child),
        Err(Failure::Kill(PermissionDenied))
    );
    assert_eq!(child.polls, [6, 6, 11]);
}

#[test]
fn failed_kill_retries_at_100_ms_even_with_a_long_poll_interval() {
    use std::cell::Cell;

    struct TimedKills<'a> {
        child: RetryChild<'a>,
        elapsed: &'a Cell<Duration>,
        kills: Vec<Duration>,
    }
    impl Owned for TimedKills<'_> {
        fn kill(&mut self) -> io::Result<()> {
            self.kills.push(self.elapsed.get());
            self.child.kill()
        }
        fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            self.child.try_wait()
        }
    }

    let status = ExitStatus::from_raw(9);
    let elapsed = Cell::new(Duration::ZERO);
    let mut child = TimedKills {
        child: RetryChild::new(
            &[Some(io::ErrorKind::Interrupted), None],
            Some((2, 1, status)),
        ),
        elapsed: &elapsed,
        kills: Vec::new(),
    };
    let policy = Policy {
        poll: Duration::from_millis(150),
        kill_attempts: 2,
        observe_after_kill: Duration::from_millis(200),
        ..Policy::default()
    };
    let start = Instant::now();
    assert_eq!(
        reap_with(
            &mut child,
            &policy,
            false,
            || start + elapsed.get(),
            |delay| elapsed.set(elapsed.get() + delay),
        ),
        Ok(status)
    );
    assert_eq!(child.kills, [Duration::ZERO, Duration::from_millis(100)]);
    assert_eq!(child.child.polls, [2, 1]);
}

#[test]
fn zero_observation_window_checks_once_per_attempt_without_sleeping() {
    use io::ErrorKind::{Interrupted, PermissionDenied};

    let mut child = RetryChild::new(&[Some(Interrupted), None, Some(PermissionDenied)], None);
    let policy = Policy {
        kill_attempts: 3,
        observe_after_kill: Duration::ZERO,
        ..Policy::default()
    };
    let now = Instant::now();
    assert_eq!(
        reap_with(
            &mut child,
            &policy,
            false,
            || now,
            |delay| panic!("unexpected sleep: {delay:?}"),
        ),
        Err(Failure::Kill(PermissionDenied))
    );
    assert_eq!(child.polls, [1, 1, 1]);
}

struct RetryChild<'a> {
    kill_errors: &'a [Option<io::ErrorKind>],
    // (kill attempt, poll on that attempt, status), both counts one-based.
    exit_at: Option<(usize, usize, ExitStatus)>,
    polls: Vec<usize>,
}

impl<'a> RetryChild<'a> {
    fn new(
        kill_errors: &'a [Option<io::ErrorKind>],
        exit_at: Option<(usize, usize, ExitStatus)>,
    ) -> Self {
        Self {
            kill_errors,
            exit_at,
            polls: Vec::new(),
        }
    }
}

impl Owned for RetryChild<'_> {
    fn kill(&mut self) -> io::Result<()> {
        let error = self.kill_errors[self.polls.len()];
        self.polls.push(0);
        error.map_or(Ok(()), |kind| Err(kind.into()))
    }

    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let attempt = self.polls.len();
        let polls = self.polls.last_mut().unwrap();
        *polls += 1;
        Ok(self
            .exit_at
            .filter(|&(a, p, _)| (a, p) == (attempt, *polls))
            .map(|(_, _, status)| status))
    }
}

fn reap_with_counted_polls(child: &mut RetryChild<'_>) -> Result<ExitStatus, Failure> {
    use std::cell::Cell;

    // Only sleeps advance time: 20 ms between polls, with a poll at both ends of each window.
    let now = Cell::new(Instant::now());
    let policy = Policy {
        poll: Duration::from_millis(20),
        kill_attempts: child.kill_errors.len().try_into().unwrap(),
        observe_after_kill: Duration::from_millis(200),
        ..Policy::default()
    };
    reap_with(
        child,
        &policy,
        false,
        || now.get(),
        |delay| now.set(now.get() + delay),
    )
}

#[test]
fn wait_failures_escalate_to_a_recorded_kill_then_an_actual_status_is_required() {
    // Without escalation the third try_wait would report this status with `stop: None`.
    let status = ExitStatus::from_raw(9);
    let (owner, counts) = scripted(Scripted {
        waits: vec![interrupted(), interrupted(), Ok(Some(status))],
        ..Default::default()
    });
    let t = owner.observer().wait_blocking(LONG);
    let stop = Some(StopCause::ObservationFailed(io::ErrorKind::Interrupted));
    assert_eq!(t, Some(exit(status, stop, false)));
    assert_eq!(counts.get(), (1, 1));
}

#[test]
fn transient_wait_errors_do_not_kill_a_healthy_child() {
    let status = ExitStatus::from_raw(0);
    let mut waits = Vec::new();
    for _ in 0..3 {
        waits.extend([interrupted(), Ok(None)]);
    }
    waits.push(Ok(Some(status)));
    let (owner, counts) = scripted(Scripted {
        waits,
        ..Default::default()
    });
    let t = owner.observer().wait_blocking(LONG);
    let recovered = false;
    assert_eq!(t, Some(exit(status, None, recovered)));
    assert_eq!(counts.get(), (0, 1));
}

#[test]
fn exhausted_cleanup_reports_a_kill_failure_before_wait_failures() {
    let denied = io::ErrorKind::PermissionDenied;
    let kind = io::ErrorKind::Interrupted;
    for (kill, last) in [
        (Some(denied), Failure::Kill(denied)),
        (None, Failure::Wait(kind)),
    ] {
        let (owner, counts) = scripted(Scripted {
            kill,
            waits: (0..500).map(|_| interrupted()).collect(),
            ..Default::default()
        });
        let t = owner.observer().wait_blocking(LONG);
        let stop = Some(StopCause::ObservationFailed(kind));
        assert_eq!(t, unconfirmed(stop, last, false));
        assert_eq!(counts.get(), (quick().kill_attempts, 0));
    }
}

#[test]
fn panic_recovery_kills_with_a_typed_cause_and_never_reports_an_exit() {
    // (kill error, panics, expected last failure, expected kill calls)
    let denied = io::ErrorKind::PermissionDenied;
    for (kill, panics, last, kills) in [
        (None, 1, Failure::NoExitAfterKill, quick().kill_attempts),
        (
            Some(denied),
            1,
            Failure::Kill(denied),
            quick().kill_attempts,
        ),
        // The second panic interrupts recovery's own observation after its first kill.
        (None, 2, Failure::Panicked, 1),
    ] {
        let (owner, counts) = scripted(Scripted {
            kill,
            panics,
            ..Default::default()
        });
        let t = owner.observer().wait_blocking(LONG);
        let stop = Some(StopCause::SupervisorFailed);
        let recovered = true;
        assert_eq!(t, unconfirmed(stop, last, recovered));
        assert_eq!(counts.get(), (kills, 0), "{last:?}");
    }
}

#[test]
fn panic_after_an_explicit_stop_keeps_that_cause_and_records_the_recovered_exit() {
    let status = ExitStatus::from_raw(9);
    let (owner, counts) = scripted(Scripted {
        panics: 1,
        after_kills: 1,
        waits: vec![Ok(Some(status))],
        ..Default::default()
    });
    let t = owner.stop_and_wait(LONG);
    let stop = Some(StopCause::Requested);
    assert_eq!(t, Some(exit(status, stop, true)));
    // One kill before the panic, one by recovery; one observed status.
    assert_eq!(counts.get(), (2, 1));
}

#[test]
fn a_panic_before_any_child_exists_is_recorded_without_a_kill() {
    let pending = start_with::<Scripted, _>(quick(), || panic!("scripted spawn panic")).unwrap();
    let recv = pending.handoff.recv_timeout(LONG);
    assert_eq!(recv.err(), Some(mpsc::RecvTimeoutError::Disconnected));
    let t = pending.owner.observer().wait_blocking(LONG);
    let (stop, last, recovered) = (None, Failure::Panicked, false);
    assert_eq!(t, unconfirmed(stop, last, recovered));
}

#[test]
fn out_of_bounds_budgets_are_rejected_before_any_child_is_spawned() {
    let max = Policy {
        observe_after_kill: Duration::MAX,
        ..quick()
    };
    for policy in [
        max,
        Policy {
            poll: Duration::ZERO,
            ..quick()
        },
    ] {
        let spawned = Arc::new(AtomicBool::new(false));
        let seen = spawned.clone();
        let result = start_with(policy, move || {
            seen.store(true, Ordering::SeqCst);
            Ok((Scripted::default(), no_handles()))
        });
        let kind = result.err().map(|e| e.kind());
        assert_eq!(kind, Some(io::ErrorKind::InvalidInput), "{policy:?}");
        assert!(!spawned.load(Ordering::SeqCst));
    }
}

#[test]
fn a_stop_queued_before_a_supervisor_panic_is_the_recovery_cause() {
    // The stop is queued before supervision starts, so the panicking first `try_wait`
    // leaves it unread: recovery must drain it rather than claim `SupervisorFailed`.
    let (go_tx, go_rx) = mpsc::channel::<()>();
    let child = Scripted {
        panics: 1,
        ..Default::default()
    };
    let counts = child.counts.clone();
    let pending = start_with(quick(), move || {
        go_rx.recv().unwrap();
        Ok((child, no_handles()))
    })
    .unwrap();
    pending.owner.stop();
    go_tx.send(()).unwrap();
    let (stop, last) = (Some(StopCause::Requested), Failure::NoExitAfterKill);
    let t = pending.owner.observer().wait_blocking(LONG);
    let recovered = true;
    assert_eq!(t, unconfirmed(stop, last, recovered));
    assert_eq!(counts.get(), (quick().kill_attempts, 0));
}

#[test]
fn a_rejected_terminal_is_published_as_a_failed_observation_not_lost() {
    // Synthetic state, no child: a terminal that would erase the recorded cause is
    // rejected, and ending supervision leaves the visible backstop instead.
    let (owner, sup) = pair(quick()).unwrap();
    assert!(checked(
        &sup,
        State::Running {
            stop: Some(StopCause::Requested)
        }
    ));
    let erased = exit(ExitStatus::from_raw(0), None, false);
    finish(sup, erased);
    let t = owner.observer().wait_blocking(LONG);
    let (stop, last) = (Some(StopCause::Requested), Failure::SupervisorEnded);
    let recovered = false;
    assert_eq!(t, unconfirmed(stop, last, recovered));
}

#[test]
fn cleanup_keeps_a_cause_that_is_already_recorded() {
    let (owner, sup) = pair(quick()).unwrap();
    assert!(checked(
        &sup,
        State::Running {
            stop: Some(StopCause::Requested)
        }
    ));
    let status = ExitStatus::from_raw(9);
    let mut child = Scripted {
        waits: vec![Ok(Some(status))],
        ..Default::default()
    };
    let t = cleanup(&mut child, &sup, StopCause::SupervisorFailed, true);
    let stop = Some(StopCause::Requested);
    assert_eq!(t, exit(status, stop, true));
    finish(sup, t);
    assert_eq!(owner.observer().wait_blocking(LONG), Some(t));
}
