//! B2-B4: the launch token never reaches a non-terminal stdout. Runs the real binary
//! with stdout piped (so not a TTY) against a fake chela.
#![cfg(unix)]
mod support;
use std::{
    io::{BufRead, BufReader},
    os::unix::fs::{PermissionsExt, symlink},
    path::Path,
    process::{Command, Output, Stdio},
    time::Duration,
};

const BIN: &str = env!("CARGO_BIN_EXE_chela-bridge");

fn base(chela: &Path, cwd: &Path) -> Command {
    let mut cmd = Command::new(BIN);
    cmd.args(["--model", "m1", "--cwd"])
        .arg(cwd)
        .arg("--chela")
        .arg(chela)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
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

#[test]
fn url_file_gets_the_url_with_mode_0600_and_stdout_has_no_token() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let url_file = dir.path().join("launch.url");
    let mut child = base(&chela, dir.path())
        .arg("--url-file")
        .arg(&url_file)
        .spawn()
        .unwrap();
    let mut content = String::new();
    for _ in 0..100 {
        content = std::fs::read_to_string(&url_file).unwrap_or_default();
        if content.ends_with('\n') {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let mode = std::fs::metadata(&url_file).unwrap().permissions().mode() & 0o777;
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(is_launch_url(&content), "{content:?}");
    assert_eq!(mode, 0o600);
    let token = content.split("#t=").nth(1).unwrap().trim_end();
    assert!(!line.contains(token) && !line.contains("#t="), "{line:?}");
    assert_eq!(
        line,
        format!("launch URL written to {}\n", url_file.display())
    );
}

#[test]
fn non_tty_without_url_file_refuses_before_spawning_chela() {
    // `--chela /nonexistent` would fail to spawn: the url-file error must come first.
    let dir = tempfile::tempdir().unwrap();
    let out = base(Path::new("/nonexistent"), dir.path())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("pass --url-file"), "{stderr}");
    assert!(!stderr.contains("cannot start chela"), "{stderr}");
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
        let out = base(&chela, dir.path())
            .arg("--url-file")
            .arg(path)
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(1), "{}", path.display());
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(stderr.contains(&path.display().to_string()), "{stderr}");
        assert!(
            stderr.contains("another bridge may be serving it"),
            "{stderr}"
        );
        assert!(
            stderr.contains("remove it only if no bridge uses it"),
            "{stderr}"
        );
        assert!(!stdout_text(&out).contains("#t="));
        assert!(!stderr.contains("#t="), "{stderr}");
    }
    assert_eq!(std::fs::read_to_string(&existing).unwrap(), "orig");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "orig");
}

/// True while `pid` exists and is not a zombie (a zombie has already been killed).
fn alive(pid: &str) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
        stat.rsplit_once(") ")
            .is_some_and(|(_, rest)| !rest.starts_with('Z'))
    })
}

/// A wrapper that records chela's pid before the handshake, then execs the fake. Its stderr
/// is dropped so an orphan cannot hold the bridge's stderr pipe open and stall `output()`.
fn pid_recording_chela(dir: &Path, fake: &Path, pidfile: &Path) -> std::path::PathBuf {
    let wrapper = dir.join("wrapper");
    let script = format!(
        "#!/bin/sh\necho $$ > '{}'\nexec '{}' 2>/dev/null\n",
        pidfile.display(),
        fake.display()
    );
    std::fs::write(&wrapper, script).unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    wrapper
}

#[test]
fn a_refused_url_file_does_not_leave_chela_running() {
    let dir = tempfile::tempdir().unwrap();
    // `exec sleep` ignores stdin: only an explicit kill ends it, so a closed pipe cannot hide an orphan.
    let fake = support::fake_chela(dir.path(), &dir.path().join("rec"), "exec sleep 30");
    let pidfile = dir.path().join("chela.pid");
    let chela = pid_recording_chela(dir.path(), &fake, &pidfile);
    let existing = dir.path().join("exists.url");
    std::fs::write(&existing, "orig").unwrap();
    let out = base(&chela, dir.path())
        .arg("--url-file")
        .arg(&existing)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    let pid = std::fs::read_to_string(&pidfile).unwrap().trim().to_owned();
    let mut gone = false;
    for _ in 0..100 {
        if !alive(&pid) {
            gone = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    if !gone {
        let _ = Command::new("kill").args(["-KILL", &pid]).status(); // do not leak it from a failing test
    }
    assert!(gone, "chela {pid} survived a refused --url-file");
}

#[test]
fn url_file_is_removed_on_exit_so_a_restart_works() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let url_file = dir.path().join("launch.url");
    for run in 1..=2 {
        let mut child = base(&chela, dir.path())
            .arg("--url-file")
            .arg(&url_file)
            .spawn()
            .unwrap();
        let mut content = String::new();
        for _ in 0..100 {
            content = std::fs::read_to_string(&url_file).unwrap_or_default();
            if content.ends_with('\n') {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(is_launch_url(&content), "run {run}: {content:?}");
        let pid = child.id().to_string();
        assert!(
            Command::new("kill")
                .args(["-TERM", &pid])
                .status()
                .unwrap()
                .success()
        );
        let mut status = None;
        for _ in 0..100 {
            status = child.try_wait().unwrap();
            if status.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let Some(status) = status else {
            child.kill().unwrap();
            child.wait().unwrap();
            panic!("run {run}: the bridge ignored SIGTERM");
        };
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
    let mut child = base(&chela, dir.path())
        .arg("--url-file")
        .arg(&url_file)
        .spawn()
        .unwrap();
    let mut content = String::new();
    for _ in 0..100 {
        content = std::fs::read_to_string(&url_file).unwrap_or_default();
        if content.ends_with('\n') {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(is_launch_url(&content), "{content:?}");
    std::fs::remove_file(&url_file).unwrap();
    std::fs::write(&url_file, "foreign\n").unwrap();
    let pid = child.id().to_string();
    assert!(
        Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .unwrap()
            .success()
    );
    let mut status = None;
    for _ in 0..100 {
        status = child.try_wait().unwrap();
        if status.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let Some(status) = status else {
        child.kill().unwrap();
        child.wait().unwrap();
        panic!("the bridge ignored SIGTERM");
    };
    assert!(status.success(), "{status}");
    assert_eq!(std::fs::read_to_string(&url_file).unwrap(), "foreign\n");
}

/// Exit removes by lstat identity: a symlink planted at the path, even one resolving to the
/// original inode, is not the bridge's file, and neither is its target.
#[test]
fn a_symlink_to_the_url_file_inode_is_not_removed_on_exit() {
    let dir = tempfile::tempdir().unwrap();
    let chela = working_chela(dir.path());
    let url_file = dir.path().join("launch.url");
    let mut child = base(&chela, dir.path())
        .arg("--url-file")
        .arg(&url_file)
        .spawn()
        .unwrap();
    let mut content = String::new();
    for _ in 0..100 {
        content = std::fs::read_to_string(&url_file).unwrap_or_default();
        if content.ends_with('\n') {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(is_launch_url(&content), "{content:?}");
    let moved = dir.path().join("moved.url");
    std::fs::rename(&url_file, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &url_file).unwrap();
    let pid = child.id().to_string();
    assert!(
        Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .unwrap()
            .success()
    );
    let mut status = None;
    for _ in 0..100 {
        status = child.try_wait().unwrap();
        if status.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let Some(status) = status else {
        child.kill().unwrap();
        child.wait().unwrap();
        panic!("the bridge ignored SIGTERM");
    };
    assert!(status.success(), "{status}");
    assert!(
        std::fs::symlink_metadata(&url_file)
            .unwrap()
            .file_type()
            .is_symlink(),
        "the symlink was removed"
    );
    assert_eq!(std::fs::read_to_string(&moved).unwrap(), content);
}

/// Owns the bridge a test spawned and, through the pid file of its own wrapper, the chela that
/// bridge started. Cleanup is best effort and never panics. It signals chela only while the
/// bridge is still our unreaped child and chela's parent is that very bridge, so a pid the
/// kernel reused for some other process is never signalled.
#[cfg(target_os = "linux")]
struct Spawned {
    bridge: std::process::Child,
    pidfile: std::path::PathBuf,
}

/// The parent pid of `pid`, from `/proc`; `None` when it cannot be observed.
#[cfg(target_os = "linux")]
fn parent_of(pid: &str) -> Option<u32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (_, rest) = stat.rsplit_once(") ")?;
    rest.split_whitespace().nth(1)?.parse().ok()
}

#[cfg(target_os = "linux")]
impl Drop for Spawned {
    fn drop(&mut self) {
        // Only while the bridge is unreaped is its pid ours and chela's parent link meaningful.
        if matches!(self.bridge.try_wait(), Ok(None))
            && let Ok(text) = std::fs::read_to_string(&self.pidfile)
        {
            let pid = text.trim();
            if pid.bytes().all(|b| b.is_ascii_digit())
                && !pid.is_empty()
                && parent_of(pid) == Some(self.bridge.id())
            {
                let _ = Command::new("kill").args(["-KILL", pid]).status();
            }
        }
        let _ = self.bridge.kill();
        let _ = self.bridge.wait();
    }
}

/// Starts the real bridge against a chela that ignores stdin (`exec sleep 30`), so only the
/// bridge's own kill can end it. Returns the guard, the launch file and the chela pid file.
#[cfg(target_os = "linux")]
fn spawn_bridge(dir: &Path) -> (Spawned, std::path::PathBuf, std::path::PathBuf) {
    let fake = support::fake_chela(dir, &dir.join("rec"), "exec sleep 30");
    let pidfile = dir.join("chela.pid");
    let chela = pid_recording_chela(dir, &fake, &pidfile);
    let url_file = dir.join("launch.url");
    let bridge = base(&chela, dir)
        .arg("--url-file")
        .arg(&url_file)
        .spawn()
        .unwrap();
    let spawned = Spawned {
        bridge,
        pidfile: pidfile.clone(),
    };
    (spawned, url_file, pidfile)
}

/// Waits up to 5 s for the wrapper to record chela's numeric pid; `None` if it never does.
#[cfg(target_os = "linux")]
fn chela_pid_of(pidfile: &Path) -> Option<String> {
    for _ in 0..100 {
        if let Ok(text) = std::fs::read_to_string(pidfile) {
            let pid = text.trim();
            if !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()) {
                return Some(pid.to_owned());
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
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

/// Polls up to 5 s until `pid` has no `/proc` entry at all (a zombie still has one). Absence
/// and ESRCH mean gone; any other `/proc` error panics.
#[cfg(target_os = "linux")]
async fn disappears(pid: &str) -> bool {
    for _ in 0..100 {
        match std::fs::metadata(format!("/proc/{pid}")) {
            Ok(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(3) => {
                return true;
            }
            Err(e) => panic!("cannot observe pid {pid}: {e}"),
        }
    }
    false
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
    let (mut spawned, url_file, pidfile) = spawn_bridge(dir.path());
    let bridge_pid = spawned.bridge.id().to_string();
    let mut content = String::new();
    for _ in 0..100 {
        content = std::fs::read_to_string(&url_file).unwrap_or_default();
        if content.ends_with('\n') {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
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
    assert!(
        Command::new("kill")
            .args(["-TERM", &bridge_pid])
            .status()
            .unwrap()
            .success()
    );
    let mut status = None;
    for _ in 0..200 {
        status = spawned.bridge.try_wait().unwrap();
        if status.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let status = status.expect("the bridge did not exit within 10 s of SIGTERM");
    assert!(status.success(), "{status}");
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
        seen.bridge = Some(spawned.bridge.id());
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
        let mut gone = false;
        for _ in 0..100 {
            if !running(&pid.to_string()) {
                gone = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(gone, "pid {pid} survived the early failure");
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
    std::fs::write(&chela, script).unwrap();
    std::fs::set_permissions(&chela, std::fs::Permissions::from_mode(0o700)).unwrap();
    chela
}

/// #200 steps 1 and 4 against the real binary: chela's stderr is not inherited, and its
/// `process_end.reason` is not logged; the bridge still logs the stop, with the fixed code.
#[test]
fn chela_stderr_and_its_end_reason_never_reach_the_bridge_stderr() {
    let dir = tempfile::tempdir().unwrap();
    let chela = marker_chela(
        dir.path(),
        support::PROCESS_START,
        r#"printf '%s\n' '{"type":"process_end","reason":"ac21_marker"}'; exit 0"#,
    );
    let url_file = dir.path().join("launch.url");
    let stderr_file = dir.path().join("stderr.log");
    let child = base(&chela, dir.path())
        .arg("--url-file")
        .arg(&url_file)
        .stderr(std::fs::File::create(&stderr_file).unwrap())
        .spawn()
        .unwrap();
    let pid = child.id().to_string();
    let stop_logged = |stderr: &str| {
        stderr
            .lines()
            .any(|line| line.contains("chela stopped") && line.contains("chela_ended"))
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let observed = loop {
        if std::fs::read_to_string(&stderr_file).is_ok_and(|stderr| stop_logged(&stderr))
            && std::fs::read_to_string(&url_file).is_ok_and(|c| c.ends_with('\n'))
        {
            break true;
        }
        if std::time::Instant::now() >= deadline {
            break false;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let announced = std::fs::read_to_string(url_file).is_ok_and(|c| c.ends_with('\n'));
    let _ = Command::new("kill").args(["-TERM", &pid]).status();
    let out = child.wait_with_output().unwrap(); // reap the child and collect piped stdout
    let stderr = std::fs::read_to_string(stderr_file).unwrap();
    assert!(observed, "the stop was not logged before SIGTERM");
    assert!(announced, "the launch URL was not announced before SIGTERM");
    assert!(stop_logged(&stderr), "expected the fixed stop code");
    assert!(
        !stderr.contains("ac21_marker"),
        "chela's text reached stderr"
    );
    assert!(!stdout_text(&out).contains("ac21_marker"));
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
    let out = base(&chela, dir.path())
        .arg("--url-file")
        .arg(dir.path().join("launch.url"))
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("chela-bridge: unsupported chela version (found unreadable; need "),
        "{stderr}"
    );
    assert!(!stderr.contains("ac21_marker"), "{stderr}");
}
