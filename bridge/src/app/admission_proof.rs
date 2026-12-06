//! Local proof using the merged B1 prepare path and real private fixture children.
use super::*;
use crate::{admission::Admission, child_process};
use std::{
    io,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Instant,
};

const FIXTURE_LIMIT: Duration = Duration::from_secs(4);

fn private_dir() -> tempfile::TempDir {
    let dir = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    assert_eq!(
        dir.path().metadata().unwrap().permissions().mode() & 0o777,
        0o700,
        "fixture directory must be owner-only at creation"
    );
    dir
}

#[test]
fn fixture_directory_is_private_under_umask_zero() {
    const CHILD: &str = "CHELA_ADMISSION_PRIVATE_DIR_CHILD";
    if std::env::var_os(CHILD).is_some() {
        let status = std::fs::read_to_string("/proc/self/status").unwrap();
        assert_eq!(
            status
                .lines()
                .find_map(|line| line.strip_prefix("Umask:"))
                .map(str::trim),
            Some("0000"),
        );
        let _dir = private_dir();
        return;
    }
    // Change only the test subprocess's umask, never the parallel harness's.
    let output = Command::new("/bin/sh")
        .args(["-c", "umask 000; exec \"$@\"", "fixture-umask"])
        .arg(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "app::admission_proof::fixture_directory_is_private_under_umask_zero",
        ])
        .env(CHILD, "1")
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(
        String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "{output:?}"
    );
}

#[derive(Default)]
struct Gate(Mutex<Admission<Startup, ChildObservation>>);

impl Gate {
    fn prepare(
        &self,
        start: impl FnOnce() -> Result<(Startup, PendingDriver)>,
    ) -> Result<PendingDriver> {
        self.0
            .lock()
            .unwrap()
            .admit(ChildObservation::confirmed_gone, || -> Result<_> {
                let (startup, pending) = start()?;
                let observation = startup.child_observation();
                Ok((startup, observation, pending))
            })?
            .map(|(_, pending)| pending)
            .ok_or_else(|| crate::error("admission denied").into())
    }

    fn quit(&self) -> Vec<Startup> {
        self.0.lock().unwrap().quit()
    }
}

fn fake(dir: &Path) -> Config {
    script(
        dir,
        b"#!/bin/sh\ncd \"${0%/*}\" || exit 1\nprintf '%s\\n' \"$$\" > pid\nwhile IFS= read -r line; do :; done\n",
    )
}

fn script(dir: &Path, body: &[u8]) -> Config {
    let source = dir.join("fixture.tmp");
    let executable = dir.join("fixture");
    std::fs::write(&source, body).unwrap();
    std::fs::set_permissions(&source, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::rename(source, &executable).unwrap();
    Config {
        chela: executable,
        cwd: dir.to_owned(),
        model: "fixture".into(),
        port: 0,
        ui_dir: None,
    }
}

fn wait_for_pid(dir: &Path, deadline: Instant) -> u32 {
    loop {
        match std::fs::read_to_string(dir.join("pid")) {
            Ok(text) if text.ends_with('\n') => {
                return text
                    .trim()
                    .parse()
                    .expect("fixture published an invalid PID");
            }
            Ok(_) => {} // The writer can be between creating the file and writing the line.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => panic!("fixture PID read failed: {error}"),
        }
        assert!(Instant::now() < deadline, "fixture did not publish its PID");
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn quit_before_admission_never_calls_the_real_prepare_seam() {
    let gate = Gate::default();
    let dir = private_dir();
    let config = fake(dir.path());
    let calls = AtomicUsize::new(0);
    assert!(gate.quit().is_empty());
    assert!(
        gate.prepare(|| {
            calls.fetch_add(1, Ordering::Relaxed);
            prepare_driver(&config)
        })
        .is_err()
    );
    assert_eq!(calls.load(Ordering::Relaxed), 0);
    assert!(!dir.path().join("pid").exists());
}

#[test]
fn quit_requests_both_real_children_before_readiness_and_reaps_them_once() {
    let gate = Gate::default();
    let a = private_dir();
    let b = private_dir();
    let denied = private_dir();
    let pending_a = gate.prepare(|| prepare_driver(&fake(a.path()))).unwrap();
    let pending_b = gate.prepare(|| prepare_driver(&fake(b.path()))).unwrap();
    let denied_calls = AtomicUsize::new(0);
    assert!(
        gate.prepare(|| {
            denied_calls.fetch_add(1, Ordering::Relaxed);
            prepare_driver(&fake(denied.path()))
        })
        .is_err()
    );
    assert_eq!(denied_calls.load(Ordering::Relaxed), 0);
    let start_deadline = Instant::now() + Duration::from_secs(4);
    let pids = [
        wait_for_pid(a.path(), start_deadline),
        wait_for_pid(b.path(), start_deadline),
    ];
    assert_ne!(pids[0], pids[1]);
    let starts = gate.quit();
    assert_eq!(starts.len(), 2);
    assert!(gate.quit().is_empty());
    let observations: Vec<_> = starts.iter().map(Startup::child_observation).collect();
    assert!(observations.iter().all(|child| !child.confirmed_gone()));
    for startup in &starts {
        startup.request_stop();
    }
    assert!(
        starts.iter().all(|startup| startup.owner.stop_requested()),
        "every admitted child must receive stop before the first wait"
    );
    let quit_deadline = Instant::now() + Duration::from_secs(4);
    for startup in starts {
        assert!(matches!(
            startup.stop_blocking(quit_deadline.saturating_duration_since(Instant::now())),
            Teardown::Exited(_)
        ));
    }
    for pid in pids {
        assert!(
            !Path::new("/proc").join(pid.to_string()).exists(),
            "fixture child not reaped"
        );
    }
    assert!(observations.iter().all(ChildObservation::confirmed_gone));
    // Neither readiness future was polled, and a repeat Quit took no second owner.
    drop((pending_a, pending_b));
}

#[derive(Debug, PartialEq, Eq)]
enum GateRelease {
    Explicit,
    TimedOut,
    Disconnected,
}

struct KillGate {
    entered: mpsc::Sender<()>,
    wait: mpsc::Receiver<()>,
    reported: mpsc::Sender<GateRelease>,
    limit: Duration,
}

struct GatedChild {
    child: Child,
    gate: Option<KillGate>,
}

impl child_process::Owned for GatedChild {
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    fn kill(&mut self) -> io::Result<()> {
        if let Some(gate) = self.gate.take()
            && gate.entered.send(()).is_ok()
        {
            let outcome = match gate.wait.recv_timeout(gate.limit) {
                Ok(()) => GateRelease::Explicit,
                Err(mpsc::RecvTimeoutError::Timeout) => GateRelease::TimedOut,
                Err(mpsc::RecvTimeoutError::Disconnected) => GateRelease::Disconnected,
            };
            let _ = gate.reported.send(outcome);
        }
        self.child.kill()
    }
}

impl Drop for GatedChild {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        // Backstop on the owner thread only. Never signal the informational PID.
        let kill = self.child.kill();
        let deadline = Instant::now() + FIXTURE_LIMIT;
        loop {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "fixture cleanup failed: {kill:?}"
            );
            thread::sleep(Duration::from_millis(5));
        }
    }
}

type HandoffReceiver = mpsc::Receiver<std::result::Result<child_process::Handoff, io::ErrorKind>>;

fn start_gated(gate: KillGate) -> io::Result<(Startup, HandoffReceiver)> {
    let pending = child_process::start_with(crate::child_owner::Policy::default(), move || {
        // A private direct child blocked on a pipe. No external commands.
        let mut child = Command::new("/bin/sh")
            .args(["-c", "IFS= read -r line"])
            .stdin(Stdio::piped())
            .spawn()?;
        let handoff = child_process::Handoff {
            pid: child.id(),
            stdin: child.stdin.take(),
            stdout: None,
            stderr: None,
        };
        Ok((
            GatedChild {
                child,
                gate: Some(gate),
            },
            handoff,
        ))
    })?;
    Ok((
        Startup {
            owner: pending.owner,
            attempt: Arc::new(()),
        },
        pending.handoff,
    ))
}

fn tracked(startup: Startup) -> (Startup, ChildObservation) {
    let observation = startup.child_observation();
    (startup, observation)
}

#[test]
fn kill_gate_distinguishes_timeout_and_disconnection() {
    for (disconnect, expected) in [
        (false, GateRelease::TimedOut),
        (true, GateRelease::Disconnected),
    ] {
        let (entered, entered_rx) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let (reported, report) = mpsc::channel();
        let (startup, handoff) = start_gated(KillGate {
            entered,
            wait,
            reported,
            limit: Duration::ZERO,
        })
        .unwrap();
        let handoff = handoff.recv_timeout(FIXTURE_LIMIT).unwrap().unwrap();
        let release = (!disconnect).then_some(release);
        startup.request_stop();
        entered_rx.recv_timeout(FIXTURE_LIMIT).unwrap();
        assert_eq!(report.recv_timeout(FIXTURE_LIMIT).unwrap(), expected);
        assert!(matches!(
            startup.stop_blocking(FIXTURE_LIMIT),
            Teardown::Exited(_)
        ));
        assert!(!Path::new("/proc").join(handoff.pid.to_string()).exists());
        drop(release);
    }
}

#[test]
fn timed_out_owner_holds_slot_until_real_reap_then_admits_one_replacement() {
    let dirs = [private_dir(), private_dir()];
    let mut tasks = Admission::default();
    let (entered, entered_rx) = mpsc::channel();
    let (release, release_rx) = mpsc::channel();
    let (reported, report) = mpsc::channel();
    let (old, handoff) = tasks
        .admit(ChildObservation::confirmed_gone, || -> io::Result<_> {
            let (startup, handoff) = start_gated(KillGate {
                entered,
                wait: release_rx,
                reported,
                limit: FIXTURE_LIMIT,
            })?;
            let (startup, observation) = tracked(startup);
            Ok((startup, observation, handoff))
        })
        .unwrap()
        .unwrap();
    let handoff = handoff.recv_timeout(FIXTURE_LIMIT).unwrap().unwrap();
    assert!(handoff.stdin.is_some());
    let pid_path = Path::new("/proc").join(handoff.pid.to_string());

    let admit_real = |tasks: &mut Admission<_, _>, dir: &Path| {
        tasks.admit(ChildObservation::confirmed_gone, || -> Result<_> {
            let (startup, pending) = prepare_driver(&fake(dir))?;
            let (startup, observation) = tracked(startup);
            Ok((startup, observation, pending))
        })
    };
    let (other, other_pending) = admit_real(&mut tasks, dirs[0].path()).unwrap().unwrap();
    let other_pid = wait_for_pid(dirs[0].path(), Instant::now() + FIXTURE_LIMIT);
    let startup = tasks.close(old).unwrap();
    let observation = startup.child_observation();
    startup.request_stop();
    entered_rx.recv_timeout(FIXTURE_LIMIT).unwrap();
    let outcome = startup.stop_blocking(Duration::from_millis(20));
    let was_live = pid_path.exists();
    let was_unconfirmed = !observation.confirmed_gone();

    let denied = |tasks: &mut Admission<Startup, ChildObservation>| {
        tasks
            .admit(
                ChildObservation::confirmed_gone,
                || -> Result<(_, _, ())> {
                    panic!("prepare must not run with both slots occupied")
                },
            )
            .unwrap()
            .is_none()
    };
    let mut prepare_called = false;
    let retained = tasks.admit(
        ChildObservation::confirmed_gone,
        || -> Result<(_, _, ())> {
            prepare_called = true;
            Err(crate::error("unexpected prepare before reap").into())
        },
    );
    // Check the gate report before interpreting an early exit as a product failure.
    let sent = release.send(());
    assert_eq!(
        report.recv_timeout(FIXTURE_LIMIT).unwrap(),
        GateRelease::Explicit
    );
    sent.unwrap();
    assert!(matches!(outcome, Teardown::TimedOut));
    assert!(was_live);
    assert!(was_unconfirmed);
    assert!(!prepare_called, "prepare ran before confirmed reap");
    assert!(matches!(retained, Ok(None)));
    assert!(matches!(
        lifecycle::observe_blocking(&observation.0, FIXTURE_LIMIT),
        Teardown::Exited(_)
    ));
    assert!(observation.confirmed_gone());
    assert!(!pid_path.exists());

    let (replacement, replacement_pending) =
        admit_real(&mut tasks, dirs[1].path()).unwrap().unwrap();
    let replacement_pid = wait_for_pid(dirs[1].path(), Instant::now() + FIXTURE_LIMIT);
    assert_ne!(old, replacement);
    assert!(tasks.close(old).is_none());
    assert!(tasks.phase_mut(old).is_none());
    assert!(tasks.phase_mut(other).is_some());
    assert!(tasks.phase_mut(replacement).is_some());
    assert!(denied(&mut tasks));

    let owners = tasks.quit();
    assert_eq!(owners.len(), 2);
    for owner in &owners {
        owner.request_stop();
    }
    for owner in owners {
        assert!(matches!(
            owner.stop_blocking(FIXTURE_LIMIT),
            Teardown::Exited(_)
        ));
    }
    for pid in [other_pid, replacement_pid] {
        assert!(!Path::new("/proc").join(pid.to_string()).exists());
    }
    drop((handoff, other_pending, replacement_pending));
}

#[test]
fn observation_does_not_retire_unconfirmed_owner() {
    use crate::child_owner::{Failure, Policy, StopCause, Terminal, pair};

    let (owner, supervisor) = pair(Policy::default()).unwrap();
    let observation = ChildObservation(owner.observer());
    drop(observation.clone());
    assert!(!owner.stop_requested());
    assert!(!observation.confirmed_gone());
    assert!(supervisor.publish(State::Terminal(Terminal::Unconfirmed {
        stop: Some(StopCause::Requested),
        last: Failure::NoExitAfterKill,
        recovered: false,
    })));
    assert!(!observation.confirmed_gone());
}

#[test]
fn observation_retires_confirmed_spawn_failure() {
    use crate::child_owner::{Policy, Terminal, pair};

    let (owner, supervisor) = pair(Policy::default()).unwrap();
    let observation = ChildObservation(owner.observer());
    assert!(supervisor.publish(State::Terminal(Terminal::SpawnFailed(
        std::io::ErrorKind::NotFound,
    ))));
    assert!(observation.confirmed_gone());
}

#[tokio::test]
async fn running_stop_request_does_not_take_listener_and_keeps_startup_observation() {
    let dir = private_dir();
    let config = script(dir.path(), br#"#!/bin/sh
cd "${0%/*}" || exit 1
read -r init
read -r probe
printf '%s\n' "$$" > pid
printf '%s\n' '{"type":"process_start","seq":0,"version":"1.49.1"}'
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
while IFS= read -r line; do :; done
"#);
    let (startup, pending) = prepare(config).unwrap();
    let observation = startup.child_observation();
    let ready = tokio::time::timeout(Duration::from_secs(4), pending.ready())
        .await
        .expect("fixture published readiness")
        .unwrap();
    let running = startup.activate(ready).unwrap();
    let pid = wait_for_pid(dir.path(), Instant::now() + Duration::from_secs(4));
    let port = running.port();
    assert!(!observation.confirmed_gone());
    running.request_stop();
    assert!(matches!(
        lifecycle::observe(&observation.0, Duration::from_secs(4)).await,
        Teardown::Exited(_)
    ));
    assert!(observation.confirmed_gone());
    assert!(!Path::new("/proc").join(pid.to_string()).exists());
    assert!(
        server::bind("127.0.0.1", port).is_err(),
        "listener must remain owned"
    );
    assert!(matches!(running.stop().await, Teardown::Exited(_)));
    drop(server::bind("127.0.0.1", port).unwrap());
}
