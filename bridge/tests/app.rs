//! `app::start`: the library entry the desktop embeds. Plan chela-app-p3-tauri-shell,
//! invariant (i)(ii)(vi), BC2, BC4, BC9, BC11.
#![cfg(unix)]
mod support;
use chela_bridge::app::{self, Config, Running, Teardown};
use std::{path::Path, time::Duration};
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

async fn start_with(dir: &Path, body: &str) -> Running {
    let chela = support::fake_chela(dir, &dir.join("rec"), body);
    app::start(Config {
        chela,
        cwd: dir.to_owned(),
        model: "m1".into(),
        port: 0,
        ui_dir: None,
        launch_env: None,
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

/// Polls up to 10 s for a non-empty pid file: the fake chela writes it after the handshake.
async fn read_pid(pidfile: &std::path::Path) -> String {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(pid) = std::fs::read_to_string(pidfile)
            && !pid.trim().is_empty()
        {
            return pid.trim().to_owned();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no pid file after 10 s"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn assert_dies(pid: &str, what: &str) {
    support::wait_until(
        &format!("chela pid {pid} still alive 10 s after {what}"),
        || !alive(pid),
    )
    .await;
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
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        if tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_err()
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("port {port} still accepts connections 10 s after the bridge stopped");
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
        launch_env: None,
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
        launch_env: None,
    }
}

/// A fake chela that records its pid, then runs `then` without ever finishing startup.
fn stalled_chela(dir: &Path, then: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let (record, pidfile) = pid_body(dir);
    let record = record.lines().next().unwrap().to_owned();
    let script = dir.join("stalled-chela");
    support::write_script(
        &script,
        &format!("#!/bin/sh\n[ \"$1\" = doctor ] && exit 2\n{record}\n{then}\n"),
    );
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
    let (chela, pidfile) = stalled_chela(dir.path(), bad);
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
    let (chela, pidfile) = stalled_chela(dir.path(), "exec sleep 30");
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

/// The `task_info` a controller gets on attach through `app::start` (the staged start the CLI
/// and the desktop both take), for a fake chela whose `process_start` is `start`.
async fn task_info_for(start: &str) -> serde_json::Value {
    let dir = tempfile::tempdir().unwrap();
    let rec = dir.path().join("rec");
    let chela = support::fake_chela_with_start(dir.path(), &rec, start, "cat > /dev/null");
    let running = app::start(config(chela, dir.path())).await.unwrap();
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
    assert_eq!(support::next_any(&mut ws).await["type"], "approval_status");
    let info = support::next_any(&mut ws).await;
    assert_eq!(info["type"], "task_info");
    running.shutdown().await;
    info
}

/// Item 7 T3 (AC1): the counts come from chela's own `process_start`, integers only and
/// clamped; no other `process_start` field crosses.
#[tokio::test]
async fn task_info_carries_chela_s_skill_and_connector_counts() {
    use serde_json::json;
    let counted = task_info_for(concat!(
        r#"{"type":"process_start","seq":0,"version":"1.50.0","skill_count":3,"#,
        r#""mcp_server_count":70000,"cwd":"/private-cwd","model":"x/leak"}"#
    ))
    .await;
    assert_eq!(
        (&counted["skills"], &counted["connectors"]),
        (&json!(3), &json!(9999))
    );
    let keys: Vec<&str> = counted
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys.len(),
        10,
        "type, folder, sandbox, confined, model, provider, skills, connectors, skill_details, \
         switch_unmet (this chela has no `doctor`): {counted}"
    );
    let text = counted.to_string();
    assert!(
        !text.contains("private-cwd") && !text.contains("x/leak"),
        "{text}"
    );
    let bad = task_info_for(concat!(
        r#"{"type":"process_start","seq":0,"version":"1.50.0","skill_count":"3","#,
        r#""mcp_server_count":-1}"#
    ))
    .await;
    assert_eq!(
        (&bad["skills"], &bad["connectors"]),
        (&json!(null), &json!(null))
    );
    let missing = task_info_for(support::PROCESS_START).await;
    assert_eq!(
        (&missing["skills"], &missing["connectors"]),
        (&json!(null), &json!(null))
    );
}

/// #222/#224: chela's skill names and instruction layers cross as checked, closed data only; an older
/// chela's `process_start` (no such fields) adds no key to `task_info`.
#[tokio::test]
async fn task_info_carries_checked_skill_names_and_instruction_layers() {
    use serde_json::json;
    let listed = task_info_for(concat!(
        r#"{"type":"process_start","seq":0,"version":"1.56.0","skill_count":3,"mcp_server_count":0,"#,
        r#""skills":[{"name":"review:quick","source":"project_commands","path":"/private-skill"},"#,
        r#"{"name":"Bad Name","source":"project_skills"}],"#,
        r#""instructions":[{"kind":"folder","loaded":true,"file_count":2,"path":"/private-instr"}]}"#
    ))
    .await;
    assert_eq!(
        listed["skill_list"],
        json!({"items":[{"name":"review:quick","source":"project_commands"}],"hidden":1})
    );
    assert_eq!(
        listed["instructions"],
        json!([{"kind":"folder","loaded":true,"file_count":2}])
    );
    let text = listed.to_string();
    assert!(
        !text.contains("private-") && !text.contains("Bad Name"),
        "{text}"
    );
    let older = task_info_for(support::PROCESS_START).await;
    assert!(older.get("skill_list").is_none() && older.get("instructions").is_none());
    assert!(older.get("agent_list").is_none());
}

/// chela's agent list crosses as checked data: a bad name or source is only counted, the definition's
/// path never rides along, and a chela that sends none adds no key.
#[tokio::test]
async fn task_info_carries_checked_agents() {
    use serde_json::json;
    let listed = task_info_for(concat!(
        r#"{"type":"process_start","seq":0,"version":"1.56.0","skill_count":0,"mcp_server_count":0,"#,
        r#""agents":[{"name":"code-reviewer","source":"project","description":"Reads only.","path":"/private-agent"},"#,
        r#"{"name":"Bad Name","source":"user"},{"name":"x","source":"elsewhere"},"#,
        r#"{"name":"general","source":"built-in"}]}"#
    ))
    .await;
    assert_eq!(
        listed["agent_list"],
        json!({"items":[
            {"name":"code-reviewer","source":"project","description":"Reads only."},
            {"name":"general","source":"built_in"}
        ],"hidden":2})
    );
    let text = listed.to_string();
    assert!(
        !text.contains("private-") && !text.contains("Bad Name"),
        "{text}"
    );
}

// ---- Staged start (C2a): `prepare` -> `Pending::ready` -> `Startup::activate`. ----

/// A bind failure returns before anything is spawned.
#[tokio::test]
async fn bind_failure_spawns_no_child() {
    let dir = tempfile::tempdir().unwrap();
    let (chela, pidfile) = stalled_chela(dir.path(), "exec sleep 30");
    let taken = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut config = config(chela, dir.path());
    config.port = taken.local_addr().unwrap().port();
    assert!(app::prepare(config).is_err());
    // NEG grace: cannot false-fail; detects a regression that spawns after the bind fails.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!pidfile.exists(), "a child ran although the bind failed");
}

/// With the runtime's only worker pinned, the `Startup` still stops chela and observes
/// its reaped exit from a plain OS thread; nothing here needs the runtime to progress.
#[test]
fn stop_blocking_reaps_while_the_only_worker_is_pinned() {
    let dir = tempfile::tempdir().unwrap();
    let (chela, pidfile) = stalled_chela(dir.path(), "exec sleep 30");
    let (startup, pending) = app::prepare(config(chela, dir.path())).unwrap();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (pinned_tx, pinned_rx) = std::sync::mpsc::channel();
    let (unpin_tx, unpin_rx) = std::sync::mpsc::channel::<()>();
    let pin = rt.spawn(async move {
        pinned_tx.send(()).unwrap();
        let _ = unpin_rx.recv(); // blocks the only worker
    });
    pinned_rx.recv().unwrap();
    let work = rt.spawn(pending.ready());
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let pid = loop {
        if let Ok(pid) = std::fs::read_to_string(&pidfile)
            && !pid.trim().is_empty()
        {
            break pid.trim().to_owned();
        }
        assert!(
            std::time::Instant::now() < deadline,
            "chela did not write its pid within 10 s"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    let teardown = startup.stop_blocking(Duration::from_secs(5));
    assert!(matches!(teardown, Teardown::Exited(_)), "{teardown:?}");
    assert!(
        reaped(&pid),
        "Exited is reported only after chela is reaped"
    );
    assert!(!pin.is_finished(), "the worker stayed pinned throughout");
    unpin_tx.send(()).unwrap();
    let ready = rt.block_on(work).unwrap();
    assert!(ready.is_err(), "a stopped startup never becomes ready");
}

/// A failed handshake leaves the stop with the `Startup` holder, error intact.
#[tokio::test]
async fn failed_readiness_keeps_its_error_and_the_holder_reaps() {
    let dir = tempfile::tempdir().unwrap();
    let bad = r#"read -r init; read -r probe; echo '{"type":"nope"}'; exec sleep 30"#;
    let (startup, pending, pidfile) = prepare_stalled(dir.path(), bad).await;
    let err = pending.ready().await.unwrap_err();
    assert!(err.to_string().contains("expected process_start"), "{err}");
    let pid = read_pid(&pidfile).await;
    let teardown = startup.stop().await;
    assert!(matches!(teardown, Teardown::Exited(_)), "{teardown:?}");
    assert!(reaped(&pid));
}

/// Cancelled readiness never serves: the listener goes with the work, chela with the stop.
#[tokio::test]
async fn cancelled_readiness_never_serves() {
    let dir = tempfile::tempdir().unwrap();
    let (startup, pending, pidfile) = prepare_stalled(dir.path(), "exec sleep 30").await;
    let port = pending.port();
    let work = tokio::spawn(pending.ready());
    let pid = read_pid(&pidfile).await;
    work.abort();
    assert!(work.await.unwrap_err().is_cancelled());
    assert_refuses(port).await;
    let teardown = startup.stop().await;
    assert!(matches!(teardown, Teardown::Exited(_)), "{teardown:?}");
    assert!(reaped(&pid));
}

/// `stalled_chela` plus `prepare`.
async fn prepare_stalled(
    dir: &Path,
    then: &str,
) -> (app::Startup, app::Pending, std::path::PathBuf) {
    let (chela, pidfile) = stalled_chela(dir, then);
    let (startup, pending) = app::prepare(config(chela, dir)).unwrap();
    (startup, pending, pidfile)
}

async fn prepared(dir: &Path) -> (app::Startup, app::Pending) {
    let chela = support::fake_chela(dir, &dir.join("rec"), "cat > /dev/null");
    app::prepare(config(chela, dir)).unwrap()
}

/// Readiness from another `prepare` is refused before serving; both stops still work.
#[tokio::test]
async fn activation_refuses_another_startups_readiness() {
    let (a_dir, b_dir) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (a, _a_pending) = prepared(a_dir.path()).await;
    let (b, b_pending) = prepared(b_dir.path()).await;
    let b_port = b_pending.port();
    let b_ready = b_pending.ready().await.unwrap();
    let refused = a.activate(b_ready).unwrap_err();
    assert!(
        refused.error.to_string().contains("another startup"),
        "{refused:?}"
    );
    assert_refuses(b_port).await;
    let teardown = refused.startup.stop().await;
    assert!(matches!(teardown, Teardown::Exited(_)), "{teardown:?}");
    assert!(matches!(b.stop().await, Teardown::Exited(_)));
}

/// A stop requested before activation wins: no serving, and the holder observes the exit.
#[tokio::test]
async fn a_requested_stop_refuses_activation() {
    let dir = tempfile::tempdir().unwrap();
    let (startup, pending) = prepared(dir.path()).await;
    let port = pending.port();
    let ready = pending.ready().await.unwrap();
    startup.request_stop();
    let refused = startup.activate(ready).unwrap_err();
    assert!(
        refused.error.to_string().contains("stop was requested"),
        "{refused:?}"
    );
    assert_refuses(port).await;
    let teardown = refused.startup.stop().await;
    assert!(matches!(teardown, Teardown::Exited(_)), "{teardown:?}");
}

/// The matching pair serves exactly like `app::start`.
#[tokio::test]
async fn matching_activation_serves() {
    let dir = tempfile::tempdir().unwrap();
    let (startup, pending) = prepared(dir.path()).await;
    let running = startup.activate(pending.ready().await.unwrap()).unwrap();
    let port = running.port();
    assert_eq!(upgrade(port, Some(&token_of(&running))).await, Ok(()));
    let teardown = running.stop().await;
    assert!(matches!(teardown, Teardown::Exited(_)), "{teardown:?}");
    assert_refuses(port).await;
}

// ---- Running stop outside Tokio (C2b). ----

/// After a normal staged start, a plain OS thread stops the `Running` while the runtime's
/// only worker is pinned: the stop is requested at once and chela's reaped exit is observed
/// with no runtime progress. The listener is checked only after the worker is released.
#[test]
fn running_stop_blocking_reaps_while_the_only_worker_is_pinned() {
    let dir = tempfile::tempdir().unwrap();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (body, pidfile) = pid_body(dir.path());
    let body = body.replace("cat > /dev/null", "exec sleep 30");
    assert!(
        body.contains("exec sleep 30"),
        "the fake must ignore stdin EOF"
    );
    let running = rt.block_on(async {
        let chela = support::fake_chela(dir.path(), &dir.path().join("rec"), &body);
        let (startup, pending) = app::prepare(config(chela, dir.path())).unwrap();
        startup.activate(pending.ready().await.unwrap()).unwrap()
    });
    let port = running.port();
    let pid = rt.block_on(read_pid(&pidfile));
    assert!(alive(&pid), "chela runs once the bridge is serving");
    let (pinned_tx, pinned_rx) = std::sync::mpsc::channel();
    let (unpin_tx, unpin_rx) = std::sync::mpsc::channel::<()>();
    let pin = rt.spawn(async move {
        pinned_tx.send(()).unwrap();
        let _ = unpin_rx.recv(); // blocks the only worker
    });
    pinned_rx.recv().unwrap();
    let stopper = std::thread::spawn(move || running.stop_blocking(Duration::from_secs(5)));
    let teardown = stopper.join().unwrap();
    assert!(matches!(teardown, Teardown::Exited(_)), "{teardown:?}");
    assert!(
        reaped(&pid),
        "Exited is reported only after chela is reaped"
    );
    assert!(!pin.is_finished(), "the worker stayed pinned throughout");
    unpin_tx.send(()).unwrap();
    rt.block_on(pin).unwrap();
    rt.block_on(assert_refuses(port));
    std::net::TcpListener::bind(("127.0.0.1", port)).expect("port rebinds after stop");
}
