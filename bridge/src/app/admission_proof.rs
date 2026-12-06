//! Local proof using the merged B1 prepare path and real private fixture children.
use super::*;
#[path = "../../../desktop/src-tauri/src/admission.rs"]
mod admission;
use admission::Admission;
use std::{
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::Instant,
};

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
        if let Some(pid) = std::fs::read_to_string(dir.join("pid"))
            .ok()
            .and_then(|text| text.trim().parse().ok())
        {
            return pid;
        }
        assert!(Instant::now() < deadline, "fixture did not publish its PID");
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn quit_before_admission_never_calls_the_real_prepare_seam() {
    let gate = Gate::default();
    let dir = tempfile::tempdir().unwrap();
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
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let denied = tempfile::tempdir().unwrap();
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
    let dir = tempfile::tempdir().unwrap();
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
