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

fn base(chela: &Path) -> Command {
    let mut cmd = Command::new(BIN);
    cmd.args(["--model", "m1", "--cwd", "/tmp", "--chela"])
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
    let mut child = base(&chela)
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
    let out = base(Path::new("/nonexistent")).output().unwrap();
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
        let out = base(&chela).arg("--url-file").arg(path).output().unwrap();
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
    let out = base(&chela)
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
        let mut child = base(&chela)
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
    let mut child = base(&chela)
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
    let bridge = base(&chela)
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

/// Waits up to 5 s for the wrapper to record chela's numeric pid.
#[cfg(target_os = "linux")]
async fn chela_pid_of(pidfile: &Path) -> String {
    for _ in 0..100 {
        if let Ok(text) = std::fs::read_to_string(pidfile) {
            let pid = text.trim();
            if !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()) {
                return pid.to_owned();
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("chela recorded no pid within 5 s");
}

/// Polls up to 5 s until `pid` has no `/proc` entry at all (reaped; a zombie still has one).
/// Linux only: any `/proc` error other than "absent" fails the test.
#[cfg(target_os = "linux")]
async fn disappears(pid: &str) -> bool {
    for _ in 0..100 {
        match std::fs::metadata(format!("/proc/{pid}")) {
            Ok(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return true,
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
    let chela_pid = chela_pid_of(&pidfile).await;
    // Positive observations before the signal: chela runs, and a controller is attached.
    assert!(alive(&chela_pid), "chela {chela_pid} was not running");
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

/// A test that fails before it ever parses the launch URL still cleans up what it spawned:
/// the guard is armed at spawn, so unwinding stops the bridge and its chela child.
#[cfg(target_os = "linux")]
#[test]
fn an_early_failure_still_stops_the_bridge_and_its_chela() {
    let dir = tempfile::tempdir().unwrap();
    let (seen_tx, seen_rx) = std::sync::mpsc::channel();
    let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let (spawned, _url_file, pidfile) = spawn_bridge(dir.path());
        let _ = seen_tx.send(spawned.bridge.id());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let chela = rt.block_on(chela_pid_of(&pidfile));
        let _ = seen_tx.send(chela.parse().unwrap());
        panic!("deliberate early failure before the launch url is read");
    }));
    assert!(failed.is_err(), "the deliberate failure did not happen");
    let (bridge, chela): (u32, u32) = (seen_rx.recv().unwrap(), seen_rx.recv().unwrap());
    for pid in [bridge, chela] {
        let mut gone = false;
        for _ in 0..100 {
            if !alive(&pid.to_string()) {
                gone = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(gone, "pid {pid} survived the early failure");
    }
}
