//! B2-B4: the launch token never reaches a non-terminal stdout. Runs the real binary
//! with stdout piped (so not a TTY) against a fake chela.
#![cfg(unix)]
mod support;
use std::{
    io::{self, Read},
    os::unix::{
        fs::{FileExt, PermissionsExt, symlink},
        process::CommandExt,
    },
    path::Path,
    process::{Child, Command, ExitStatus, Output, Stdio},
    time::Duration,
};

const BIN: &str = env!("CARGO_BIN_EXE_chela-bridge");
const LIMIT: Duration = Duration::from_secs(10);
const READY_TIMEOUT: &str = "the launch URL was not announced before the deadline";

fn wait_until(cond: impl FnMut() -> bool) -> bool {
    wait_for(LIMIT, cond)
}

fn wait_for(limit: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + limit;
    loop {
        if cond() {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn base(chela: &Path, cwd: &Path) -> Command {
    let mut cmd = Command::new(BIN);
    cmd.args(["--model", "m1", "--cwd"])
        .arg(cwd)
        .arg("--chela")
        .arg(chela)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}

/// The bridge leads a private process group inherited by its fake chela (and any shell
/// helpers). Signal the group before reaping the leader, so its ID cannot have been reused,
/// even if the bridge exited before its fake or before the fake could record a PID.
struct Spawned(Option<Child>);

impl Spawned {
    fn spawn(cmd: &mut Command) -> Self {
        Self(Some(
            cmd.process_group(0)
                .spawn()
                .expect("could not spawn the bridge"),
        ))
    }

    fn pid(&self) -> libc::pid_t {
        self.0.as_ref().unwrap().id() as libc::pid_t
    }

    fn terminate(&self) {
        // SAFETY: The unreaped child still owns this PID. SIGTERM goes only to the bridge
        // so tests of graceful shutdown still exercise the bridge's own child cleanup.
        assert_eq!(
            unsafe { libc::kill(self.pid(), libc::SIGTERM) },
            0,
            "could not signal the bridge"
        );
    }

    fn wait_for_exit(&self) {
        assert!(
            wait_until(|| {
                exited_without_reaping(self.pid()).expect("could not observe bridge exit")
            }),
            "the bridge did not exit within 10 s"
        );
    }

    fn reap(mut self) -> ExitStatus {
        self.wait_for_exit();
        let child = self.0.as_mut().unwrap();
        Self::kill_group(child);
        let status = child.wait().expect("could not reap the bridge");
        self.0 = None;
        status
    }

    fn kill_group(child: &Child) {
        // SAFETY: This is the negative ID of the process group we created at spawn.
        // Callers must not reap the bridge until after this signal.
        unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
    }
}

impl Drop for Spawned {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            Self::kill_group(&child);
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn exited_without_reaping(pid: libc::pid_t) -> io::Result<bool> {
    loop {
        // SAFETY: waitid writes to valid storage, and a zeroed pid remains zero if
        // WNOHANG finds no exit. WNOWAIT preserves ownership of the process group ID.
        let mut status: libc::siginfo_t = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::waitid(
                libc::P_PID,
                pid as _,
                &mut status,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        } == 0
        {
            return Ok(unsafe { status.si_pid() } != 0);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

fn capture(mut file: std::fs::File) -> Vec<u8> {
    use std::io::Seek;
    file.rewind().expect("could not rewind captured output");
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .expect("could not read captured output");
    bytes
}

fn run(cmd: &mut Command) -> Output {
    // Regular files avoid a full pipe blocking the bridge or an inherited writer
    // blocking the test. The guard stays armed during the bounded exit wait.
    let stdout = tempfile::tempfile().expect("could not open stdout capture");
    let stderr = tempfile::tempfile().expect("could not open stderr capture");
    cmd.stdout(stdout.try_clone().unwrap())
        .stderr(stderr.try_clone().unwrap());
    let status = Spawned::spawn(cmd).reap();
    Output {
        status,
        stdout: capture(stdout),
        stderr: capture(stderr),
    }
}

fn launch_url(path: &Path, limit: Duration) -> String {
    let mut content = String::new();
    assert!(
        wait_for(limit, || {
            content = std::fs::read_to_string(path).unwrap_or_default();
            content.ends_with('\n')
        }),
        "{READY_TIMEOUT}"
    );
    assert!(is_launch_url(&content), "malformed launch URL");
    content
}

fn working_chela(dir: &Path) -> std::path::PathBuf {
    support::fake_chela(dir, &dir.join("rec"), "cat > /dev/null")
}

fn is_launch_url(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    let Some((port, tail)) = rest.split_once("/#t=") else {
        return false;
    };
    let Some(token) = tail.strip_suffix('\n') else {
        return false;
    };
    !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
        && token.len() == 43
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn stdout_text(out: &Output) -> String {
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn stdout_has_complete_line(file: &std::fs::File) -> bool {
    // A positional read leaves the child's shared write offset untouched.
    let len = file
        .metadata()
        .expect("could not inspect captured stdout")
        .len();
    let mut offset = 0;
    let mut buf = [0; 1024];
    while offset < len {
        match file.read_at(&mut buf, offset) {
            Ok(0) => return false,
            Ok(n) if buf[..n].contains(&b'\n') => return true,
            Ok(n) => offset += n as u64,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => panic!("could not read captured stdout"),
        }
    }
    false
}

#[test]
fn stdout_readiness_requires_a_complete_first_line() {
    use std::io::Write;
    let mut stdout = tempfile::tempfile().unwrap();
    stdout.write_all(b"launch URL").unwrap();
    assert!(
        !stdout_has_complete_line(&stdout),
        "accepted a partial line"
    );
    stdout.write_all(b" written\npartial second line").unwrap();
    assert!(
        stdout_has_complete_line(&stdout),
        "missed the first newline"
    );
}

#[test]
fn url_file_gets_the_url_with_mode_0600_and_stdout_has_no_token() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let url_file = dir.path().join("launch.url");
    let stdout = tempfile::tempfile().unwrap();
    let child = Spawned::spawn(
        base(&chela, dir.path())
            .arg("--url-file")
            .arg(&url_file)
            .stdout(stdout.try_clone().unwrap()),
    );
    let content = launch_url(&url_file, LIMIT);
    assert!(
        wait_until(|| stdout_has_complete_line(&stdout)),
        "missing stdout announcement"
    );
    let mode = std::fs::metadata(&url_file).unwrap().permissions().mode() & 0o777;
    drop(child);
    let bytes = capture(stdout);
    let line = String::from_utf8_lossy(&bytes);
    assert_eq!(mode, 0o600);
    let token = content.split("#t=").nth(1).unwrap().trim_end();
    assert!(
        !line.contains(token) && !line.contains("#t="),
        "stdout exposed a launch token"
    );
    assert!(
        line == format!("launch URL written to {}\n", url_file.display()),
        "unexpected stdout announcement"
    );
}

#[test]
fn non_tty_without_url_file_refuses_before_spawning_chela() {
    // `--chela /nonexistent` would fail to spawn: the url-file error must come first.
    let dir = tempfile::tempdir().unwrap();
    let out = run(&mut base(Path::new("/nonexistent"), dir.path()));
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("pass --url-file"),
        "missing URL-file diagnostic"
    );
    assert!(
        !stderr.contains("cannot start chela"),
        "unexpected spawn diagnostic"
    );
    assert!(stdout_text(&out).is_empty());
}

#[test]
fn existing_url_file_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let existing = dir.path().join("exists.url");
    std::fs::write(&existing, "orig").unwrap();
    let target = dir.path().join("target.txt");
    std::fs::write(&target, "orig").unwrap();
    let link = dir.path().join("link.url");
    symlink(&target, &link).unwrap();
    for path in [&existing, &link] {
        let out = run(base(&chela, dir.path()).arg("--url-file").arg(path));
        assert_eq!(out.status.code(), Some(1));
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains(&path.display().to_string()),
            "missing refused path in diagnostic"
        );
        assert!(stderr.contains("another bridge may be serving it"));
        assert!(stderr.contains("remove it only if no bridge uses it"));
        assert!(!stdout_text(&out).contains("#t="));
        assert!(!stderr.contains("#t="));
    }
    assert!(
        std::fs::read_to_string(&existing).unwrap() == "orig",
        "the existing URL file changed"
    );
    assert!(
        std::fs::read_to_string(&target).unwrap() == "orig",
        "the symlink target changed"
    );
}

/// A wrapper that records chela's pid before the handshake, then execs the fake.
fn pid_recording_chela(dir: &Path, fake: &Path, pidfile: &Path) -> std::path::PathBuf {
    let wrapper = dir.join("wrapper");
    let script = format!(
        "#!/bin/sh\n[ \"$1\" = doctor ] && exit 2\necho $$ > '{}'\nexec '{}' 2>/dev/null\n",
        pidfile.display(),
        fake.display()
    );
    support::write_script(&wrapper, &script);
    wrapper
}

#[test]
fn a_refused_url_file_does_not_leave_chela_running() {
    let dir = tempfile::tempdir().unwrap();
    // Closing stdin cannot hide a leaked fake that ignores it.
    let fake = support::fake_chela(dir.path(), &dir.path().join("rec"), "exec sleep 30");
    let pidfile = dir.path().join("chela.pid");
    let chela = pid_recording_chela(dir.path(), &fake, &pidfile);
    let existing = dir.path().join("exists.url");
    std::fs::write(&existing, "orig").unwrap();
    let child = Spawned::spawn(base(&chela, dir.path()).arg("--url-file").arg(&existing));
    child.wait_for_exit();
    let pid = chela_pid_of(&pidfile)
        .and_then(|pid| pid.parse().ok())
        .filter(|&pid| pid > 0)
        .expect("chela did not record its pid");
    assert!(
        wait_until(|| !fake_running(pid)),
        "chela survived a refused URL file"
    );
    assert_eq!(child.reap().code(), Some(1));
}

#[test]
fn url_file_is_removed_on_exit_so_a_restart_works() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let url_file = dir.path().join("launch.url");
    for run in 1..=2 {
        let child = Spawned::spawn(base(&chela, dir.path()).arg("--url-file").arg(&url_file));
        launch_url(&url_file, LIMIT);
        child.terminate();
        let status = child.reap();
        assert!(status.success(), "run {run}: {status}");
        assert!(
            !url_file.exists(),
            "run {run}: the url file was left behind"
        );
    }
}

/// B9: a file put at the path after the bridge created it is not the bridge's to remove.
#[test]
fn a_replaced_url_file_is_not_removed_on_exit() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let url_file = dir.path().join("launch.url");
    let child = Spawned::spawn(base(&chela, dir.path()).arg("--url-file").arg(&url_file));
    launch_url(&url_file, LIMIT);
    std::fs::remove_file(&url_file).unwrap();
    std::fs::write(&url_file, "foreign\n").unwrap();
    child.terminate();
    let status = child.reap();
    assert!(status.success(), "{status}");
    assert!(
        std::fs::read_to_string(&url_file).unwrap() == "foreign\n",
        "the replacement URL file changed"
    );
}

/// Exit removes by lstat identity: a symlink planted at the path, even one resolving to the
/// original inode, is not the bridge's file, and neither is its target.
#[test]
fn a_symlink_to_the_url_file_inode_is_not_removed_on_exit() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let url_file = dir.path().join("launch.url");
    let child = Spawned::spawn(base(&chela, dir.path()).arg("--url-file").arg(&url_file));
    let content = launch_url(&url_file, LIMIT);
    let moved = dir.path().join("moved.url");
    std::fs::rename(&url_file, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &url_file).unwrap();
    child.terminate();
    let status = child.reap();
    assert!(status.success(), "{status}");
    assert!(
        std::fs::symlink_metadata(&url_file)
            .unwrap()
            .file_type()
            .is_symlink(),
        "the symlink was removed"
    );
    assert!(
        std::fs::read_to_string(&moved).unwrap() == content,
        "the moved URL changed"
    );
}

/// Starts the real bridge against a fake that ignores stdin.
#[cfg(target_os = "linux")]
fn spawn_bridge(dir: &Path) -> (Spawned, std::path::PathBuf, std::path::PathBuf) {
    let fake = support::fake_chela(dir, &dir.join("rec"), "exec sleep 30");
    let pidfile = dir.join("chela.pid");
    let chela = pid_recording_chela(dir, &fake, &pidfile);
    let url_file = dir.join("launch.url");
    let spawned = Spawned::spawn(base(&chela, dir).arg("--url-file").arg(&url_file));
    (spawned, url_file, pidfile)
}

/// On Linux an orphan can remain a zombie under the runner's PID 1; it is no longer running.
#[cfg(target_os = "linux")]
fn fake_running(pid: libc::pid_t) -> bool {
    running(&pid.to_string())
}

#[cfg(not(target_os = "linux"))]
fn fake_running(pid: libc::pid_t) -> bool {
    // SAFETY: Signal zero only checks existence; the PID was parsed as positive.
    unsafe { libc::kill(pid, 0) == 0 }
}

#[test]
fn a_launch_readiness_timeout_stops_the_bridge_and_fake() {
    let dir = tempfile::tempdir().unwrap();
    // Never answer the startup handshake. The PID record is our readiness event,
    // and the fake ignores stdin so closing the bridge's pipe cannot stop it.
    let fake = dir.path().join("stall");
    support::write_script(&fake, "#!/bin/sh\nexec sleep 30\n");
    let pidfile = dir.path().join("chela.pid");
    let chela = pid_recording_chela(dir.path(), &fake, &pidfile);
    let url_file = dir.path().join("launch.url");
    let child = Spawned::spawn(base(&chela, dir.path()).arg("--url-file").arg(&url_file));
    let bridge_pid = child.pid();
    let fake_pid = chela_pid_of(&pidfile)
        .and_then(|pid| pid.parse().ok())
        .filter(|&pid| pid > 0)
        .expect("the fake did not announce its pid");
    assert!(fake_running(fake_pid), "the fake was not running");
    assert_eq!(exited_without_reaping(bridge_pid).ok(), Some(false));

    // Once both processes are observed, expire the real readiness check without a sleep.
    let result = std::panic::catch_unwind(move || {
        let _child = child;
        launch_url(&url_file, Duration::ZERO);
    });
    let failure = result.expect_err("the readiness check did not fail");
    let message = failure
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| failure.downcast_ref::<String>().map(String::as_str));
    assert!(
        message == Some(READY_TIMEOUT),
        "unexpected readiness failure"
    );
    assert_eq!(
        exited_without_reaping(bridge_pid)
            .err()
            .and_then(|e| e.raw_os_error()),
        Some(libc::ECHILD),
        "the bridge was not reaped on unwind"
    );
    assert!(
        wait_until(|| !fake_running(fake_pid)),
        "the fake survived readiness failure"
    );
}

/// Waits up to 10 s for the wrapper to record chela's numeric pid; `None` if it never does.
fn chela_pid_of(pidfile: &Path) -> Option<String> {
    let mut found = None;
    wait_until(|| {
        found = std::fs::read_to_string(pidfile).ok().and_then(|text| {
            let pid = text.trim();
            (!pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit())).then(|| pid.to_owned())
        });
        found.is_some()
    });
    found
}

/// True while `/proc/<pid>` shows a live, non-zombie process. An absent entry, or ESRCH from a
/// process that vanishes mid-read, is "gone"; any other error is an observation failure and
/// panics rather than passing as "gone".
#[cfg(target_os = "linux")]
fn running(pid: &str) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat
            .rsplit_once(") ")
            .is_some_and(|(_, rest)| !rest.starts_with('Z')),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(3) => false,
        Err(e) => panic!("cannot observe pid {pid}: {e}"),
    }
}

/// Polls up to 10 s until `pid` has no `/proc` entry at all (a zombie still has one). Absence
/// and ESRCH mean gone; any other `/proc` error panics.
#[cfg(target_os = "linux")]
async fn disappears(pid: &str) -> bool {
    let deadline = tokio::time::Instant::now() + LIMIT;
    loop {
        match std::fs::metadata(format!("/proc/{pid}")) {
            Ok(_) if tokio::time::Instant::now() >= deadline => return false,
            Ok(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(3) => {
                return true;
            }
            Err(e) => panic!("cannot observe pid {pid}: {e}"),
        }
    }
}

/// #25/#28: observed at the CLI after SIGTERM with a controller attached: the bridge exits
/// successfully, the controller's socket is closed, the port can be bound again, no chela
/// process (not even a zombie) survives, and the launch file is gone. These are post-exit
/// facts of the whole process; they do not say which code released which. The stop handler
/// itself is proved against a live process by `stop_closes_a_held_controller_socket_and_frees_the_port`
/// in `tests/app.rs`. The fake ignores stdin, so only a kill of chela can end it.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn sigterm_with_a_held_controller_leaves_no_chela_socket_port_or_url_file() {
    use futures_util::StreamExt;
    use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};
    let dir = tempfile::tempdir().unwrap();
    let (spawned, url_file, pidfile) = spawn_bridge(dir.path());
    let mut content = String::new();
    support::wait_until("the launch URL was not announced within 10 s", || {
        content = std::fs::read_to_string(&url_file).unwrap_or_default();
        content.ends_with('\n')
    })
    .await;
    assert!(is_launch_url(&content), "no launch url was written");
    let (port, token) = {
        let rest = content.strip_prefix("http://127.0.0.1:").unwrap();
        let (port, tail) = rest.split_once("/#t=").unwrap();
        (port.parse::<u16>().unwrap(), tail.trim_end().to_owned())
    };
    let chela_pid = chela_pid_of(&pidfile).expect("chela recorded no pid within 5 s");
    // Positive observations before the signal: chela runs, and a controller is attached.
    assert!(running(&chela_pid), "chela {chela_pid} was not running");
    let mut request = format!("ws://127.0.0.1:{port}/ws")
        .into_client_request()
        .unwrap();
    let headers = request.headers_mut();
    headers.insert(
        "origin",
        format!("http://127.0.0.1:{port}").parse().unwrap(),
    );
    headers.insert(
        "sec-websocket-protocol",
        format!("chela.v1.{token}").parse().unwrap(),
    );
    let (mut ws, _) = tokio::time::timeout(Duration::from_secs(5), connect_async(request))
        .await
        .expect("the controller handshake did not finish within 5 s")
        .expect("the controller could not attach");
    spawned.terminate();
    // Observe the bridge's own cleanup before the guard's fallback can mask a leak.
    let deadline = tokio::time::Instant::now() + LIMIT;
    loop {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the bridge did not exit after SIGTERM"
        );
        if exited_without_reaping(spawned.pid()).expect("could not observe bridge exit") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // Closed: a close frame, a reset or end of stream ends the loop; an open socket does not.
    let closed = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(frame)) = ws.next().await {
            if frame.is_close() {
                break;
            }
        }
    });
    assert!(closed.await.is_ok(), "the controller socket stayed open");
    std::net::TcpListener::bind(("127.0.0.1", port)).expect("the port is bound again");
    assert!(
        disappears(&chela_pid).await,
        "chela {chela_pid} survived, or stayed a zombie, 5 s after the bridge exited"
    );
    assert!(!url_file.exists(), "the url file was left behind");
    assert!(
        spawned.reap().success(),
        "the bridge did not exit successfully"
    );
}

/// Where the deliberate failure fires in `early_failure_run`.
#[cfg(target_os = "linux")]
#[derive(Clone, Copy)]
enum Stage {
    /// Before anything is spawned: no pid exists to observe.
    BeforeSpawn,
    /// After the bridge is spawned and observed, before chela's pid is recorded.
    AfterBridge,
    /// After both pids are observed, still before the launch url is read.
    AfterChela,
}

#[cfg(target_os = "linux")]
const DELIBERATE: &str = "deliberate early failure before the launch url is read";

/// What an early-failure run observed. The closure borrows these as plain optional state, so
/// nothing can block waiting for a value a panic prevented it from producing.
#[cfg(target_os = "linux")]
struct Observed {
    bridge: Option<u32>,
    chela: Option<u32>,
}

/// Runs a fixture that panics at `stage` and returns what it saw, after the guard has unwound.
/// Only the `DELIBERATE` marker counts as the intended failure: any other panic (a setup bug)
/// is re-raised with its own message. The closure runs on this thread, so everything it set
/// is visible here as soon as `catch_unwind` returns; nothing waits for more.
#[cfg(target_os = "linux")]
fn early_failure_run(stage: Stage) -> Observed {
    let dir = tempfile::tempdir().unwrap();
    let mut seen = Observed {
        bridge: None,
        chela: None,
    };
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if matches!(stage, Stage::BeforeSpawn) {
            panic!("{DELIBERATE}");
        }
        let (spawned, _url_file, pidfile) = spawn_bridge(dir.path());
        seen.bridge = Some(spawned.pid() as u32);
        // Waiting for the pid file keeps the later kill deterministic; AfterBridge does not publish it.
        let chela = chela_pid_of(&pidfile);
        if matches!(stage, Stage::AfterChela) {
            seen.chela = chela.and_then(|pid| pid.parse().ok());
        }
        panic!("{DELIBERATE}");
    }));
    match outcome {
        Ok(()) => unreachable!("the closure always panics"),
        Err(payload) => {
            let text = payload
                .downcast_ref::<&str>()
                .map(|s| (*s).to_owned())
                .or_else(|| payload.downcast_ref::<String>().cloned());
            if text.as_deref() != Some(DELIBERATE) {
                std::panic::resume_unwind(payload); // an unexpected setup panic keeps its own message
            }
        }
    }
    seen
}

/// Fails unless both pids were observed and neither process survived the unwind.
#[cfg(target_os = "linux")]
fn assert_cleaned_up(seen: &Observed) {
    let bridge = seen.bridge.expect("no bridge pid was observed");
    let chela = seen.chela.expect("no chela pid was observed");
    for pid in [bridge, chela] {
        assert!(
            wait_until(|| !running(&pid.to_string())),
            "pid {pid} survived the early failure for 10 s"
        );
    }
}

/// A test that fails before it ever parses the launch URL still cleans up what it spawned:
/// the guard is armed at spawn, so unwinding stops the bridge and its chela child.
#[cfg(target_os = "linux")]
#[test]
fn an_early_failure_still_stops_the_bridge_and_its_chela() {
    assert_cleaned_up(&early_failure_run(Stage::AfterChela));
}

/// Missing-pid controls: the check fails promptly, naming the missing pid, instead of waiting
/// for one. With only the bridge observed, the guard still stops it and chela (via the pid file).
#[cfg(target_os = "linux")]
#[test]
#[should_panic(expected = "no bridge pid was observed")]
fn the_cleanup_check_fails_when_no_pid_was_observed() {
    assert_cleaned_up(&early_failure_run(Stage::BeforeSpawn));
}

#[cfg(target_os = "linux")]
#[test]
#[should_panic(expected = "no chela pid was observed")]
fn the_cleanup_check_fails_when_only_the_bridge_pid_was_observed() {
    assert_cleaned_up(&early_failure_run(Stage::AfterBridge));
}

/// A fake chela that writes the #200 marker to its stderr before and after the handshake.
fn marker_chela(dir: &Path, start: &str, body: &str) -> std::path::PathBuf {
    let chela = dir.join("marker-chela");
    let script = format!(
        "#!/bin/sh\nprintf '%s\\n' 'ac21_marker before the handshake' >&2\nread -r init\nread -r probe\nprintf '%s\\n' '{start}' '{}'\nprintf '%s\\n' 'ac21_marker after the handshake' >&2\n{body}\n",
        r#"{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}"#,
    );
    support::write_script(&chela, &script);
    chela
}

/// #200 steps 1 and 4 against the real binary: chela's stderr is not inherited, and its
/// `process_end.reason` is not logged; the bridge still logs the stop, with the fixed code.
#[test]
fn chela_stderr_and_its_end_reason_never_reach_the_bridge_stderr() {
    let dir = tempfile::tempdir().unwrap();
    let url_file = dir.path().join("launch.url");
    // It ends only once the bridge is serving. A chela that ends before that refuses the launch,
    // which is another path: no stop is logged there.
    let chela = marker_chela(
        dir.path(),
        support::PROCESS_START,
        &format!(
            r#"while [ ! -s '{url}' ] && [ -d '{dir}' ]; do sleep 0.05; done
printf '%s\n' '{{"type":"process_end","reason":"ac21_marker"}}'; exit 0"#,
            url = url_file.display(),
            dir = dir.path().display(),
        ),
    );
    let stderr_file = dir.path().join("stderr.log");
    let stdout = tempfile::tempfile().unwrap();
    let child = Spawned::spawn(
        base(&chela, dir.path())
            .arg("--url-file")
            .arg(&url_file)
            .stdout(stdout.try_clone().unwrap())
            .stderr(std::fs::File::create(&stderr_file).unwrap()),
    );
    let stop_logged = |stderr: &str| {
        stderr
            .lines()
            .any(|line| line.contains("chela stopped") && line.contains("chela_ended"))
    };
    let observed = wait_until(|| {
        std::fs::read_to_string(&stderr_file).is_ok_and(|stderr| stop_logged(&stderr))
            && std::fs::read_to_string(&url_file).is_ok_and(|c| c.ends_with('\n'))
    });
    let announced = std::fs::read_to_string(url_file).is_ok_and(|c| c.ends_with('\n'));
    child.terminate();
    child.reap();
    let stderr = std::fs::read_to_string(stderr_file).unwrap();
    assert!(observed, "the stop was not logged before SIGTERM");
    assert!(announced, "the launch URL was not announced before SIGTERM");
    assert!(stop_logged(&stderr), "expected the fixed stop code");
    assert!(
        !stderr.contains("ac21_marker"),
        "chela's text reached stderr"
    );
    assert!(!String::from_utf8_lossy(&capture(stdout)).contains("ac21_marker"));
}

/// #200 step 2 against the real binary: the startup error printed on exit never repeats chela's
/// version text, and chela's stderr from the failed start is not inherited either.
#[test]
fn a_startup_error_never_repeats_chela_text_on_the_bridge_stderr() {
    let dir = tempfile::tempdir().unwrap();
    let chela = marker_chela(
        dir.path(),
        r#"{"type":"process_start","seq":0,"version":"ac21_marker"}"#,
        "exec sleep 30",
    );
    let out = run(base(&chela, dir.path())
        .arg("--url-file")
        .arg(dir.path().join("launch.url")));
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("chela-bridge: unsupported chela version (found unreadable; need "),
        "missing fixed startup diagnostic"
    );
    assert!(
        !stderr.contains("ac21_marker"),
        "chela's text reached stderr"
    );
}
