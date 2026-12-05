//! Fixture children are fixed, benign `sleep`/`exit` programs only. A PID check below is
//! Linux `/proc` evidence that the direct child was reaped; it says nothing about Windows
//! or about process trees.
use super::*;
use std::{
    io::{Read, Write},
    os::unix::process::ExitStatusExt,
    process::Stdio,
    sync::atomic::AtomicU32,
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
        Some(Terminal::Exited { status, stop }) => (status, stop),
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
fn dropped_startup_receiver_leaves_cleanup_with_the_supervisor() {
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
    drop(handoff);
    go_tx.send(()).unwrap();
    killed(
        owner.observer().wait_blocking(LONG),
        StopCause::HandoffDropped,
    );
    assert_reaped(pid.load(Ordering::SeqCst));
}

#[test]
fn dropped_observation_future_does_not_affect_the_owner() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let (owner, h) = running(Fixture::Sleep);
    let observer = owner.observer();
    rt.block_on(async {
        let wait = observer.terminal();
        assert!(
            tokio::time::timeout(Duration::from_millis(30), wait)
                .await
                .is_err()
        );
    });
    assert_eq!(observer.state(), State::Running { stop: None });
    let t = owner.stop_and_wait(LONG);
    assert_eq!(rt.block_on(observer.terminal()), t.unwrap());
    assert_reaped(h.pid);
}

#[test]
fn stop_and_reap_complete_while_the_only_runtime_worker_is_blocked() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let (observed, pid) = rt.block_on(async {
        let (owner, h) = running(Fixture::Sleep);
        // A blocking wait on the only worker: no runtime progress until the owner thread
        // has killed and reaped the child.
        (owner.stop_and_wait(LONG), h.pid)
    });
    killed(observed, StopCause::Requested);
    assert_reaped(pid);
}

#[test]
fn owner_created_on_a_dropped_runtime_still_stops_and_reports() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .build()
        .unwrap();
    let (owner, h) = rt
        .block_on(async { tokio::spawn(async { running(Fixture::Sleep) }).await })
        .unwrap();
    drop(rt);
    let t = owner.stop_and_wait(LONG);
    killed(t, StopCause::Requested);
    assert_reaped(h.pid);
    let fresh = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    assert_eq!(fresh.block_on(owner.observer().terminal()), t.unwrap());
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
    panic_once: bool,
    kills: Arc<AtomicU32>,
}

impl Owned for Scripted {
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        if std::mem::take(&mut self.panic_once) {
            panic!("scripted supervisor panic");
        }
        if self.waits.is_empty() {
            Ok(None)
        } else {
            self.waits.remove(0)
        }
    }
    fn kill(&mut self) -> io::Result<()> {
        self.kills.fetch_add(1, Ordering::SeqCst);
        self.kill.map_or(Ok(()), |k| Err(k.into()))
    }
}

/// Returns the owner and the number of `kill` calls made so far.
fn scripted(child: Scripted) -> (Owner, Arc<AtomicU32>) {
    let kills = child.kills.clone();
    let handoff = Handoff {
        pid: 0,
        stdin: None,
        stdout: None,
        stderr: None,
    };
    let pending = start_with(quick(), move || Ok((child, handoff))).unwrap();
    pending.handoff.recv_timeout(LONG).unwrap().ok().unwrap();
    (pending.owner, kills)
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
        let (owner, kills) = scripted(Scripted {
            kill,
            ..Default::default()
        });
        let stop = Some(StopCause::Requested);
        let t = owner.stop_and_wait(LONG);
        assert_eq!(t, Some(Terminal::Unconfirmed { stop, last }));
        assert_eq!(kills.load(Ordering::SeqCst), quick().kill_attempts);
    }
}

#[test]
fn wait_failures_escalate_to_a_recorded_kill_then_an_actual_status_is_required() {
    // Without escalation the third try_wait would report this status with `stop: None`.
    let status = ExitStatus::from_raw(9);
    let (owner, kills) = scripted(Scripted {
        waits: vec![interrupted(), interrupted(), Ok(Some(status))],
        ..Default::default()
    });
    let t = owner.observer().wait_blocking(LONG);
    let stop = Some(StopCause::ObservationFailed(io::ErrorKind::Interrupted));
    assert_eq!(t, Some(Terminal::Exited { status, stop }));
    assert_eq!(kills.load(Ordering::SeqCst), 1);
}

#[test]
fn transient_wait_errors_do_not_kill_a_healthy_child() {
    let status = ExitStatus::from_raw(0);
    let mut waits = Vec::new();
    for _ in 0..3 {
        waits.extend([interrupted(), Ok(None)]);
    }
    waits.push(Ok(Some(status)));
    let (owner, kills) = scripted(Scripted {
        waits,
        ..Default::default()
    });
    let t = owner.observer().wait_blocking(LONG);
    assert_eq!(t, Some(Terminal::Exited { status, stop: None }));
    assert_eq!(kills.load(Ordering::SeqCst), 0);
}

#[test]
fn exhausted_cleanup_reports_a_kill_failure_before_wait_failures() {
    let denied = io::ErrorKind::PermissionDenied;
    let kind = io::ErrorKind::Interrupted;
    for (kill, last) in [
        (Some(denied), Failure::Kill(denied)),
        (None, Failure::Wait(kind)),
    ] {
        let (owner, kills) = scripted(Scripted {
            kill,
            waits: (0..500).map(|_| interrupted()).collect(),
            ..Default::default()
        });
        let t = owner.observer().wait_blocking(LONG);
        let stop = Some(StopCause::ObservationFailed(kind));
        assert_eq!(t, Some(Terminal::Unconfirmed { stop, last }));
        assert_eq!(kills.load(Ordering::SeqCst), quick().kill_attempts);
    }
}

#[test]
fn supervisor_panic_still_kills_and_is_never_an_exit() {
    let (owner, kills) = scripted(Scripted {
        panic_once: true,
        waits: vec![Ok(Some(ExitStatus::from_raw(9)))],
        ..Default::default()
    });
    let t = owner.observer().wait_blocking(LONG);
    let last = Failure::SupervisorPanicked;
    assert_eq!(t, Some(Terminal::Unconfirmed { stop: None, last }));
    assert_eq!(kills.load(Ordering::SeqCst), 1);
    // A panic before any child exists: no handoff message, and the guard records it.
    let pending = start_with::<Scripted, _>(quick(), || panic!("scripted spawn panic")).unwrap();
    let recv = pending.handoff.recv_timeout(LONG);
    assert_eq!(recv.err(), Some(RecvTimeoutError::Disconnected));
    let t = pending.owner.observer().wait_blocking(LONG);
    assert_eq!(t, Some(Terminal::Unconfirmed { stop: None, last }));
}
