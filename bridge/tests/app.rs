//! `app::start`: the library entry the desktop embeds. Plan chela-app-p3-tauri-shell,
//! invariant (i)(ii)(vi), BC2, BC4, BC9, BC11.
#![cfg(unix)]
mod support;
use chela_bridge::app::{self, Config, Running, Teardown};
use std::{path::Path, time::Duration};
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

/// `ETXTBSY` guard: parallel exec of freshly written scripts.
static SPAWN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn start_with(dir: &Path, body: &str) -> Running {
    let _guard = SPAWN.lock().await;
    let chela = support::fake_chela(dir, &dir.join("rec"), body);
    app::start(Config {
        chela,
        cwd: dir.to_owned(),
        model: "m1".into(),
        port: 0,
        ui_dir: None,
    })
    .await
    .unwrap()
}

fn token_of(running: &Running) -> String {
    running.url().split_once("#t=").unwrap().1.to_owned()
}

async fn upgrade(port: u16, token: Option<&str>) -> Result<(), u16> {
    let mut request = format!("ws://127.0.0.1:{port}/ws")
        .into_client_request()
        .unwrap();
    let headers = request.headers_mut();
    headers.insert(
        "origin",
        format!("http://127.0.0.1:{port}").parse().unwrap(),
    );
    if let Some(token) = token {
        headers.insert(
            "sec-websocket-protocol",
            format!("chela.v1.{token}").parse().unwrap(),
        );
    }
    match connect_async(request).await {
        Ok(_) => Ok(()),
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => Err(r.status().as_u16()),
        Err(other) => panic!("{other}"),
    }
}

#[tokio::test]
async fn start_binds_loopback_and_guards() {
    let dir = tempfile::tempdir().unwrap();
    let running = start_with(dir.path(), "cat > /dev/null").await;
    let (port, token) = (running.port(), token_of(&running));
    assert_eq!(
        running.url(),
        format!("http://127.0.0.1:{port}/#t={token}"),
        "the URL names 127.0.0.1 only"
    );
    assert_eq!(
        support::get(port, "/healthz", &format!("127.0.0.1:{port}")).await,
        (200, "ok".into())
    );
    assert_eq!(upgrade(port, Some(&token)).await, Ok(()));
    running.shutdown().await;
}

#[tokio::test]
async fn no_token_is_401() {
    let dir = tempfile::tempdir().unwrap();
    let running = start_with(dir.path(), "cat > /dev/null").await;
    let port = running.port();
    assert_eq!(upgrade(port, None).await, Err(401));
    assert_eq!(upgrade(port, Some("wrong")).await, Err(401));
    assert_eq!(
        support::get(port, "/healthz", &format!("evil.test:{port}"))
            .await
            .0,
        421
    );
    running.shutdown().await;
}

#[tokio::test]
async fn two_starts_distinct_port_and_token() {
    let (a_dir, b_dir) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let a = start_with(a_dir.path(), "cat > /dev/null").await;
    let b = start_with(b_dir.path(), "cat > /dev/null").await;
    assert_ne!(a.port(), b.port());
    assert_ne!(token_of(&a), token_of(&b));
    // BC11: neither token opens the other instance.
    assert_eq!(upgrade(a.port(), Some(&token_of(&b))).await, Err(401));
    assert_eq!(upgrade(b.port(), Some(&token_of(&a))).await, Err(401));
    a.shutdown().await;
    b.shutdown().await;
}

/// Body for a fake chela that records its pid atomically (tmp + mv), so a poller never
/// reads a half-written file, then idles on stdin.
fn pid_body(dir: &std::path::Path) -> (String, std::path::PathBuf) {
    let (tmp, pidfile) = (dir.join("pid.tmp"), dir.join("pid"));
    let body = format!(
        "echo $$ > '{}' && mv '{}' '{}'\ncat > /dev/null",
        tmp.display(),
        tmp.display(),
        pidfile.display()
    );
    (body, pidfile)
}

/// Polls up to 5 s for a non-empty pid file: the fake chela writes it after the handshake.
async fn read_pid(pidfile: &std::path::Path) -> String {
    for _ in 0..100 {
        if let Ok(pid) = std::fs::read_to_string(pidfile)
            && !pid.trim().is_empty()
        {
            return pid.trim().to_owned();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no pid file at {} after 5 s", pidfile.display());
}

async fn assert_dies(pid: &str, what: &str) {
    for _ in 0..100 {
        if !alive(pid) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("chela pid {pid} still alive 5 s after {what}");
}

#[tokio::test]
async fn shutdown_kills_child() {
    let dir = tempfile::tempdir().unwrap();
    let (body, pidfile) = pid_body(dir.path());
    let running = start_with(dir.path(), &body).await;
    let pid = read_pid(&pidfile).await;
    assert!(alive(&pid), "the child runs before shutdown");
    running.shutdown().await;
    assert_dies(&pid, "shutdown").await;
}

/// R1 Medium: a `Running` dropped without `shutdown` must not leak chela or the server.
#[tokio::test]
async fn drop_kills_child() {
    let dir = tempfile::tempdir().unwrap();
    let (body, pidfile) = pid_body(dir.path());
    let running = start_with(dir.path(), &body).await;
    let (pid, port) = (read_pid(&pidfile).await, running.port());
    assert!(alive(&pid), "the child runs before the drop");
    drop(running);
    assert_dies(&pid, "drop").await;
    assert_refuses(port).await;
}

#[tokio::test]
async fn port_refuses_after_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let running = start_with(dir.path(), "cat > /dev/null").await;
    let port = running.port();
    assert!(
        tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
    );
    running.shutdown().await;
    assert_refuses(port).await;
}

/// The listener is dropped when the aborted serve task is, which can lag the abort a tick.
async fn assert_refuses(port: u16) {
    for _ in 0..100 {
        if tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_err()
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("port {port} still accepts connections 5 s after the bridge stopped");
}

/// True while `pid` exists and is not a zombie (a zombie has already been killed).
/// `ps` is on both linux and macOS, unlike /proc.
fn alive(pid: &str) -> bool {
    let out = std::process::Command::new("ps")
        .args(["-o", "stat=", "-p", pid])
        .output()
        .unwrap();
    let stat = String::from_utf8_lossy(&out.stdout);
    !stat.trim().is_empty() && !stat.trim().starts_with('Z')
}

#[tokio::test]
async fn missing_chela_is_err_with_path() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("no-such-chela");
    let err = app::start(Config {
        chela: missing.clone(),
        cwd: dir.path().to_owned(),
        model: "m1".into(),
        port: 0,
        ui_dir: None,
    })
    .await
    .unwrap_err()
    .to_string();
    assert!(err.contains(&missing.display().to_string()), "{err}");
}

#[tokio::test]
async fn running_debug_redacts_url() {
    let dir = tempfile::tempdir().unwrap();
    let running = start_with(dir.path(), "cat > /dev/null").await;
    let token = token_of(&running);
    let shown = format!("{running:?}");
    assert!(!shown.contains(&token) && !shown.contains("#t="), "{shown}");
    running.shutdown().await;
}

fn config(chela: std::path::PathBuf, dir: &Path) -> Config {
    Config {
        chela,
        cwd: dir.to_owned(),
        model: "m1".into(),
        port: 0,
        ui_dir: None,
    }
}

/// A fake chela that records its pid, then runs `then` without ever finishing startup.
fn stalled_chela(dir: &Path, then: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let (record, pidfile) = pid_body(dir);
    let record = record.lines().next().unwrap().to_owned();
    let script = dir.join("stalled-chela");
    std::fs::write(&script, format!("#!/bin/sh\n{record}\n{then}\n")).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    (script, pidfile)
}

/// True once `pid` no longer exists at all, not even as a zombie: its owner reaped it.
/// `/proc` is checked without forking, so a reap still pending is not missed.
fn reaped(pid: &str) -> bool {
    if Path::new("/proc/self").exists() {
        return !Path::new(&format!("/proc/{pid}")).exists();
    }
    let ps = std::process::Command::new("ps")
        .args(["-o", "pid=", "-p", pid])
        .output();
    String::from_utf8_lossy(&ps.unwrap().stdout)
        .trim()
        .is_empty()
}

/// `stop` returns only after the OS owner reaped chela: no polling is needed afterwards.
/// The fake ignores stdin EOF, so only the owner's kill can end it.
#[tokio::test]
async fn stop_reports_the_observed_exit() {
    let dir = tempfile::tempdir().unwrap();
    let (body, pidfile) = pid_body(dir.path());
    let body = body.replace("cat > /dev/null", "exec sleep 30");
    let running = start_with(dir.path(), &body).await;
    let pid = read_pid(&pidfile).await;
    assert!(alive(&pid));
    let teardown = running.stop().await;
    assert!(matches!(teardown, Teardown::Exited(_)), "{teardown:?}");
    assert!(
        reaped(&pid),
        "Exited is reported only after chela is reaped"
    );
}

/// A failed handshake returns only after chela is gone, with the handshake error intact.
#[tokio::test]
async fn startup_failure_returns_after_chela_exited() {
    let dir = tempfile::tempdir().unwrap();
    let bad = r#"read -r init; read -r probe; echo '{"type":"nope"}'; exec sleep 30"#;
    let (chela, pidfile) = {
        let _guard = SPAWN.lock().await;
        stalled_chela(dir.path(), bad)
    };
    let err = app::start(config(chela, dir.path())).await.unwrap_err();
    assert!(err.to_string().contains("expected process_start"), "{err}");
    let pid = read_pid(&pidfile).await;
    assert!(
        reaped(&pid),
        "chela was not reaped before the failed startup returned"
    );
}

/// Cancelling a pending start drops its `Owner`, and the owner thread kills chela.
#[tokio::test]
async fn cancelled_startup_stops_chela() {
    let dir = tempfile::tempdir().unwrap();
    let (chela, pidfile) = {
        let _guard = SPAWN.lock().await;
        stalled_chela(dir.path(), "exec sleep 30")
    };
    let start = tokio::spawn(app::start(config(chela, dir.path())));
    let pid = read_pid(&pidfile).await;
    assert!(alive(&pid), "chela runs while startup is pending");
    start.abort();
    assert!(start.await.unwrap_err().is_cancelled());
    assert_dies(&pid, "cancelled startup").await;
}

/// A controller holding its accepted socket does not keep the bridge alive: `stop`
/// closes it, chela's exit is observed, and the port can be bound again.
#[tokio::test]
async fn stop_closes_a_held_controller_socket_and_frees_the_port() {
    use futures_util::StreamExt;
    let dir = tempfile::tempdir().unwrap();
    let running = start_with(dir.path(), "cat > /dev/null").await;
    let (port, token) = (running.port(), token_of(&running));
    let mut request = format!("ws://127.0.0.1:{port}/ws")
        .into_client_request()
        .unwrap();
    let headers = request.headers_mut();
    let origin = format!("http://127.0.0.1:{port}");
    headers.insert("origin", origin.parse().unwrap());
    let protocol = format!("chela.v1.{token}");
    headers.insert("sec-websocket-protocol", protocol.parse().unwrap());
    let (mut ws, _) = connect_async(request).await.unwrap();
    let teardown = running.stop().await;
    assert!(matches!(teardown, Teardown::Exited(_)), "{teardown:?}");
    let closed = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(frame)) = ws.next().await {
            if frame.is_close() {
                break;
            }
        }
    });
    assert!(
        closed.await.is_ok(),
        "the held socket stayed open after stop"
    );
    assert_refuses(port).await;
    std::net::TcpListener::bind(("127.0.0.1", port)).expect("port rebinds after stop");
}
