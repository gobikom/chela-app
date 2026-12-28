//! Private Linux controls for owned child observation and stop.
use super::*;
use std::{
    io::{self, Read, Seek},
    os::{
        fd::AsRawFd,
        unix::{fs::PermissionsExt, process::ExitStatusExt},
    },
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::Instant,
};

pub(super) const FIXTURE_LIMIT: Duration = Duration::from_secs(4);

#[derive(Default)]
pub(super) struct Reaps(Vec<ChildObservation>);

impl Reaps {
    pub(super) fn track(&mut self, startup: &Startup) -> ChildObservation {
        let observation = startup.child_observation();
        self.0.push(observation.clone());
        observation
    }

    fn verify(&mut self, deadline: Instant) -> bool {
        let mut confirmed = true;
        for (index, child) in self.0.drain(..).enumerate() {
            let terminal = loop {
                let terminal = child.0.try_terminal();
                if terminal.is_some() || Instant::now() >= deadline {
                    break terminal;
                }
                thread::sleep(Duration::from_millis(5));
            };
            if !matches!(
                terminal,
                Some(Terminal::Exited { .. } | Terminal::SpawnFailed(_))
            ) {
                eprintln!("fixture owner {index} cleanup not confirmed: {terminal:?}");
                confirmed = false;
            }
        }
        confirmed
    }
}

impl Drop for Reaps {
    fn drop(&mut self) {
        // Declared before every owner token: unwind drops those tokens first.
        let confirmed = self.verify(Instant::now() + FIXTURE_LIMIT);
        if !thread::panicking() {
            assert!(confirmed, "fixture cleanup not confirmed");
        }
    }
}

pub(super) fn private_dir() -> tempfile::TempDir {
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
    let stdout = tempfile::tempfile().unwrap();
    let mut child = Command::new("/bin/sh")
        .args(["-c", "umask 000; exec \"$@\"", "fixture-umask"])
        .arg(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "app::owner_proof::fixture_directory_is_private_under_umask_zero",
        ])
        .env(CHILD, "1")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(stdout.try_clone().unwrap())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + FIXTURE_LIMIT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
            other => panic!(
                "umask subprocess did not finish: {other:?}; cleanup={:?}",
                finish_fixture(&mut child)
            ),
        }
    };
    assert!(status.success(), "umask subprocess returned {status}");
    let mut stdout = stdout;
    stdout.rewind().unwrap();
    let mut output = Vec::new();
    stdout.take(4096).read_to_end(&mut output).unwrap();
    assert!(output.windows(8).any(|line| line == b"1 passed"));
}

pub(super) fn fixture(dir: &Path, model: &str) -> Config {
    Config {
        // The harness never opens this checked-in executable for writing.
        chela: Path::new(env!("CARGO_MANIFEST_DIR")).join("src/app/admission-fixture.sh"),
        cwd: dir.to_owned(),
        model: model.into(),
        port: 0,
        ui_dir: None,
        launch_env: None,
    }
}

pub(super) fn wait_for_pid(dir: &Path, deadline: Instant) -> u32 {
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

pub(super) type Cleanup = std::result::Result<(), (&'static str, Option<io::ErrorKind>)>;

pub(super) fn finish_fixture(child: &mut Child) -> Cleanup {
    let mut last = ("reap", None);
    match child.try_wait() {
        Ok(Some(_)) => return Ok(()),
        Ok(None) => {}
        Err(error) => last = ("wait", Some(error.kind())),
    }
    if let Err(error) = child.kill() {
        last = ("kill", Some(error.kind()));
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return Ok(()),
            Ok(None) => {}
            Err(error) => last = ("wait", Some(error.kind())),
        }
        if Instant::now() >= deadline {
            return Err(last);
        }
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn observation_does_not_retire_unconfirmed_owner() {
    use crate::child_owner::{Failure, Policy, StopCause, Terminal, pair};

    let (owner, supervisor) = pair(Policy::default()).unwrap();
    let observation = ChildObservation(Watched::of(owner.observer()));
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
    let observation = ChildObservation(Watched::of(owner.observer()));
    assert!(supervisor.publish(State::Terminal(Terminal::SpawnFailed(
        std::io::ErrorKind::NotFound,
    ))));
    assert!(observation.confirmed_gone());
}

#[tokio::test]
async fn running_stop_request_does_not_take_listener_and_keeps_startup_observation() {
    let dir = private_dir();
    let config = fixture(dir.path(), "fixture-ready");
    let mut cleanup = Reaps::default();
    let (startup, pending) = prepare(config).unwrap();
    let observation = cleanup.track(&startup);
    let ready = tokio::time::timeout(Duration::from_secs(4), pending.ready())
        .await
        .expect("fixture published readiness")
        .unwrap();
    let fd_dir = Path::new("/proc/self/fd");
    let listener = std::fs::read_link(fd_dir.join(ready.listener.as_raw_fd().to_string())).unwrap();
    let owns_listener = || {
        std::fs::read_dir(fd_dir)
            .unwrap()
            .any(|fd| match std::fs::read_link(fd.unwrap().path()) {
                Ok(target) => target == listener,
                Err(err) if err.kind() == io::ErrorKind::NotFound => false,
                Err(err) => panic!("cannot inspect fixture socket ownership: {err}"),
            })
    };
    let running = startup.activate(ready).unwrap();
    let pid = wait_for_pid(dir.path(), Instant::now() + Duration::from_secs(4));
    let port = running.port();
    use futures_util::StreamExt;
    use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};
    let token = running.url().split_once("#t=").unwrap().1;
    let mut request = format!("ws://127.0.0.1:{port}/ws")
        .into_client_request()
        .unwrap();
    request.headers_mut().insert(
        "origin",
        format!("http://127.0.0.1:{port}").parse().unwrap(),
    );
    request.headers_mut().insert(
        "sec-websocket-protocol",
        format!("chela.v1.{token}").parse().unwrap(),
    );
    let (mut controller, _) = tokio::time::timeout(FIXTURE_LIMIT, connect_async(request.clone()))
        .await
        .unwrap()
        .unwrap();
    let initial = tokio::time::timeout(FIXTURE_LIMIT, controller.next())
        .await
        .unwrap();
    assert!(initial.unwrap().unwrap().is_text());
    assert!(!observation.confirmed_gone());
    running.request_stop();
    running.request_stop();
    tokio::time::timeout(FIXTURE_LIMIT, async {
        while let Some(Ok(frame)) = controller.next().await {
            if frame.is_close() {
                break;
            }
        }
    })
    .await
    .expect("controller closes even with an in-flight stop frame");
    let retry = tokio::time::timeout(FIXTURE_LIMIT, connect_async(request))
        .await
        .unwrap();
    assert!(
        matches!(retry, Err(tokio_tungstenite::tungstenite::Error::Http(response)) if response.status() == 503)
    );
    assert!(matches!(
        lifecycle::observe(&observation.0.current(), Duration::from_secs(4)).await,
        Teardown::Exited(_)
    ));
    let exited = observation.exit().expect("requested stop must be reaped");
    assert_eq!(exited.stop, Some(ChildStopCause::Requested), "{exited:?}");
    assert_eq!(exited.status.signal(), Some(9), "{exited:?}");
    assert!(observation.confirmed_gone());
    assert!(
        !Path::new("/proc")
            .join(pid.to_string())
            .try_exists()
            .unwrap()
    );
    assert!(owns_listener());
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let response =
        tokio::time::timeout(FIXTURE_LIMIT, async {
            let mut probe = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
            probe.write_all(format!(
            "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        ).as_bytes()).await?;
            let mut response = String::new();
            probe.read_to_string(&mut response).await?;
            Ok::<_, io::Error>(response)
        })
        .await
        .expect("listener response was bounded")
        .expect("listener must serve");
    assert!(response.starts_with("HTTP/1.1 503 "), "{response:?}");
    let error = server::bind("127.0.0.1", port).unwrap_err();
    assert_eq!(
        error.downcast_ref::<io::Error>().map(io::Error::kind),
        Some(io::ErrorKind::AddrInUse)
    );
    assert!(matches!(
        tokio::time::timeout(FIXTURE_LIMIT, running.stop())
            .await
            .unwrap(),
        Teardown::Exited(_)
    ));
    assert!(!owns_listener(), "full stop retained this listener");
}

#[tokio::test]
async fn driver_cleanup_after_stream_end_is_distinct_from_requested_stop() {
    driver_cleanup(
        "fixture-eof",
        ChildStopCause::EventStreamEnded,
        crate::protocol::StopReason::StdoutClosed,
    )
    .await;
}

#[tokio::test]
async fn driver_cleanup_after_announced_end_is_distinct_from_stream_loss() {
    driver_cleanup(
        "fixture-announce",
        ChildStopCause::ProcessEndDeadline,
        // The fixture's own reason text never crosses (#200).
        crate::protocol::StopReason::ChelaEnded,
    )
    .await;
}

async fn driver_cleanup(mode: &str, expected: ChildStopCause, reason: crate::protocol::StopReason) {
    let dir = private_dir();
    let mut cleanup = Reaps::default();
    let (startup, pending) = prepare(fixture(dir.path(), mode)).unwrap();
    let observation = cleanup.track(&startup);
    let ready = tokio::time::timeout(FIXTURE_LIMIT, pending.ready())
        .await
        .unwrap()
        .unwrap();
    let running = startup.activate(ready).unwrap();
    let mut stopped = running.driver.0.as_ref().unwrap().stopped.subscribe();
    let reported = *tokio::time::timeout(FIXTURE_LIMIT, stopped.wait_for(Option::is_some))
        .await
        .expect("driver publishes a stopped reason")
        .unwrap();
    // The requested stop after the exit deadline is logged; the state holds the fixed reason.
    assert_eq!(reported, Some(reason));
    assert!(matches!(
        lifecycle::observe(&observation.0.current(), FIXTURE_LIMIT).await,
        Teardown::Exited(_)
    ));
    let exited = observation
        .exit()
        .expect("event-stream cleanup must be reaped");
    assert_eq!(exited.stop, Some(expected), "{exited:?}");
    assert_eq!(exited.status.signal(), Some(9), "{exited:?}");
    assert!(matches!(
        tokio::time::timeout(FIXTURE_LIMIT, running.stop())
            .await
            .unwrap(),
        Teardown::Exited(_)
    ));
}
