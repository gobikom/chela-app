//! `app::start`: the library entry the desktop embeds. Plan chela-app-p3-tauri-shell,
//! invariant (i)(ii)(vi), BC2, BC4, BC9, BC11.
#![cfg(unix)]
mod support;
use chela_bridge::app::{self, Config, Running};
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
    running.shutdown().await.unwrap();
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
    running.shutdown().await.unwrap();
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
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

/// Body for a fake chela that records its pid atomically (tmp + mv), so a poller never
/// reads a half-written file, then idles even if its stdin is closed.
fn pid_body(dir: &std::path::Path) -> (String, std::path::PathBuf) {
    let (tmp, pidfile) = (dir.join("pid.tmp"), dir.join("pid"));
    let body = format!(
        "echo $$ > '{}' && mv '{}' '{}'\nread -r unused || :\nexec sleep 60",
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
    running.shutdown().await.expect("OS child exit confirmed");
    assert!(
        process_state(&pid).is_empty(),
        "child already reaped when shutdown reports success"
    );
}

#[tokio::test]
async fn shutdown_reaps_with_command_senders_open() {
    let _spawn = SPAWN.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let (body, pidfile) = pid_body(dir.path());
    let executable = support::fake_chela(dir.path(), &dir.path().join("rec"), &body);
    let wire = chela_bridge::wire::start(&executable, dir.path(), "m1")
        .await
        .unwrap();
    let handle = chela_bridge::lifecycle::spawn(wire);
    let commands = handle.commands.clone();
    let mut events = handle.events.subscribe();
    let pid = read_pid(&pidfile).await;
    assert!(alive(&pid));
    handle.shutdown().await.expect("OS child exit confirmed");
    assert!(process_state(&pid).is_empty());
    assert!(
        matches!(
            tokio::time::timeout(Duration::from_secs(1), events.recv()).await,
            Ok(Err(tokio::sync::broadcast::error::RecvError::Closed))
        ),
        "intentional shutdown must not emit a driver failure"
    );
    drop(commands);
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
async fn port_released_at_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let running = start_with(dir.path(), "cat > /dev/null").await;
    let port = running.port();
    running.shutdown().await.unwrap();
    assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_ok());
}

/// Best-effort drop aborts the server without awaiting listener release.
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
fn alive(pid: &str) -> bool {
    let stat = process_state(pid);
    !stat.is_empty() && !stat.starts_with('Z')
}

/// Read-only inspection of the synthetic fixture PID; includes zombie entries.
fn process_state(pid: &str) -> String {
    let out = std::process::Command::new("ps")
        .args(["-o", "stat=", "-p", pid])
        .output()
        .unwrap();
    assert!(out.stderr.is_empty(), "fixture process inspection failed");
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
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
    running.shutdown().await.unwrap();
}
