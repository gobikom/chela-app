//! Fixture children are fixed, benign `sleep`/`exit` programs only. A PID check below is
//! Linux `/proc` evidence that the direct child was reaped; it says nothing about Windows
//! or about process trees.
use super::*;
use std::{
    io::{Read, Write},
    os::unix::process::ExitStatusExt,
    process::Stdio,
};

const LONG: Duration = Duration::from_secs(10);

enum Fixture {
    Exit(u8),
    SleepThenExit(&'static str, u8),
    Sleep,
}

fn fixture(kind: Fixture) -> Command {
    let mut cmd = match kind {
        Fixture::Exit(code) => sh(&format!("exit {code}")),
        Fixture::SleepThenExit(secs, code) => sh(&format!("sleep {secs}; exit {code}")),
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
    let (status, stop) = exited(first);
    assert_eq!(
        (status.signal(), stop),
        (Some(9), Some(StopCause::Requested))
    );
    // Repeated stop is idempotent and returns the same cached record.
    assert_eq!(owner.stop_and_wait(LONG), first);
    let mut buf = Vec::new();
    h.stdout.take().unwrap().read_to_end(&mut buf).unwrap();
    assert!(buf.is_empty());
    let write = h.stdin.take().unwrap().write_all(b"x");
    assert_eq!(write.unwrap_err().kind(), io::ErrorKind::BrokenPipe);
    assert!(h.stderr.is_none());
    assert_reaped(h.pid);
}

#[test]
fn caller_timeout_is_not_an_exit_and_the_later_exit_is_still_observed() {
    let (owner, _h) = running(Fixture::SleepThenExit("0.3", 4));
    let observer = owner.observer();
    assert_eq!(observer.wait_blocking(Duration::from_millis(20)), None);
    assert_eq!(observer.state(), State::Running { stop: None });
    let (status, stop) = exited(observer.wait_blocking(LONG));
    assert_eq!((status.code(), stop), (Some(4), None));
}

#[test]
fn dropping_the_owner_stops_once_but_cloned_observers_never_do() {
    let (owner, h) = running(Fixture::Sleep);
    let observer = owner.observer();
    drop(observer.clone());
    assert_eq!(observer.wait_blocking(Duration::from_millis(50)), None);
    drop(owner);
    let (status, stop) = exited(observer.wait_blocking(LONG));
    assert_eq!(
        (status.signal(), stop),
        (Some(9), Some(StopCause::OwnerDropped))
    );
    assert_reaped(h.pid);
}

#[test]
fn dropped_startup_receiver_leaves_cleanup_with_the_supervisor() {
    // The spawn waits until the receiver is gone, so the handoff send must fail.
    let (go_tx, go_rx) = mpsc::channel::<()>();
    let pending = start_with(Policy::default(), move || {
        go_rx.recv().unwrap();
        spawn_child(&mut fixture(Fixture::Sleep))
    })
    .unwrap();
    let Pending { owner, handoff } = pending;
    drop(handoff);
    go_tx.send(()).unwrap();
    let (status, stop) = exited(owner.observer().wait_blocking(LONG));
    assert_eq!(
        (status.signal(), stop),
        (Some(9), Some(StopCause::HandoffDropped))
    );
}

#[test]
fn dropped_observation_future_does_not_affect_the_owner() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let (owner, _h) = running(Fixture::Sleep);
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
}

#[test]
fn stalled_runtime_worker_does_not_stall_observing_the_exit() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let observed = rt.block_on(async {
        let (owner, _h) = running(Fixture::SleepThenExit("0.2", 5));
        let observer = owner.observer();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || tx.send(observer.wait_blocking(LONG)).unwrap());
        // Blocks the only runtime worker until the owner thread has observed the exit.
        let observed = rx.recv_timeout(LONG).unwrap();
        drop(owner);
        observed
    });
    let (status, stop) = exited(observed);
    assert_eq!((status.code(), stop), (Some(5), None));
}

#[test]
fn dropped_runtime_cannot_relinquish_the_owned_cleanup() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .build()
        .unwrap();
    let (owner, h) = rt
        .block_on(async { tokio::spawn(async { running(Fixture::Sleep) }).await })
        .unwrap();
    drop(rt);
    let (status, stop) = exited(owner.stop_and_wait(LONG));
    assert_eq!(
        (status.signal(), stop),
        (Some(9), Some(StopCause::Requested))
    );
    assert_reaped(h.pid);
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
struct Scripted {
    kill: Option<io::ErrorKind>,
    waits: Vec<io::Result<Option<ExitStatus>>>,
}

impl Owned for Scripted {
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        if self.waits.is_empty() {
            Ok(None)
        } else {
            self.waits.remove(0)
        }
    }
    fn kill(&mut self) -> io::Result<()> {
        self.kill.map_or(Ok(()), |k| Err(k.into()))
    }
}

fn scripted(child: Scripted) -> Owner {
    let handoff = Handoff {
        pid: 0,
        stdin: None,
        stdout: None,
        stderr: None,
    };
    let pending = start_with(quick(), move || Ok((child, handoff))).unwrap();
    pending.handoff.recv_timeout(LONG).unwrap().ok().unwrap();
    pending.owner
}

#[test]
fn kill_failure_without_observed_exit_is_unconfirmed_not_exited() {
    let denied = io::ErrorKind::PermissionDenied;
    let owner = scripted(Scripted {
        kill: Some(denied),
        waits: vec![],
    });
    assert_eq!(
        owner.stop_and_wait(LONG),
        Some(Terminal::Unconfirmed {
            stop: Some(StopCause::Requested),
            last: Failure::Kill(denied)
        })
    );
}

#[test]
fn kill_without_any_exit_is_unconfirmed() {
    let owner = scripted(Scripted {
        kill: None,
        waits: vec![],
    });
    let t = owner.stop_and_wait(LONG);
    let last = Failure::NoExitAfterKill;
    assert_eq!(
        t,
        Some(Terminal::Unconfirmed {
            stop: Some(StopCause::Requested),
            last
        })
    );
}

#[test]
fn wait_failures_escalate_to_kill_then_an_actual_status_is_required() {
    let err = || Err(io::Error::from(io::ErrorKind::Interrupted));
    let status = ExitStatus::from_raw(9);
    let owner = scripted(Scripted {
        kill: None,
        waits: vec![err(), err(), Ok(Some(status))],
    });
    let t = owner.observer().wait_blocking(LONG);
    assert_eq!(t, Some(Terminal::Exited { status, stop: None }));
}
