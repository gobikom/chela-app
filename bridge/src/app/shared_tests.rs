//! The production driver and serving owners, with two routers nested only in this fixture.
use super::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{fs::Permissions, io, os::unix::fs::PermissionsExt, path::Path};
use tokio::time::timeout;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error, Message, client::IntoClientRequest},
};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
const LIMIT: Duration = Duration::from_secs(10);

fn fixture_config(dir: &Path, label: &str) -> Config {
    // Parallel spawns can inherit a writable descriptor for a generated inode.
    let executable =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src/app/shared-listener-fixture.sh");
    Config {
        chela: executable,
        cwd: dir.to_owned(),
        model: label.into(),
        port: 0,
        ui_dir: None,
    }
}

fn fixture_pid(dir: &Path) -> u32 {
    std::fs::read_to_string(dir.join("pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

async fn child(dir: &Path, label: &str, guard: auth::Guard) -> (Driver, axum::Router, u32) {
    let config = fixture_config(dir, label);
    let (startup, pending) = prepare_driver(&config).unwrap();
    let ready = pending.ready().await.unwrap();
    startup.check_ready(&ready).unwrap();
    let handle = startup.into_handle(ready);
    let router = server::router(&handle, guard, None);
    let driver = Driver(Some(handle));
    (driver, router, fixture_pid(dir))
}

async fn connect(port: u16, token: &str, task: &str) -> Result<Socket> {
    connect_path(port, token, &format!("/{task}/ws")).await
}

async fn connect_path(port: u16, token: &str, path: &str) -> Result<Socket> {
    let mut request = format!("ws://127.0.0.1:{port}{path}").into_client_request()?;
    request
        .headers_mut()
        .insert("origin", format!("http://127.0.0.1:{port}").parse()?);
    request.headers_mut().insert(
        "sec-websocket-protocol",
        format!("chela.v1.{token}").parse()?,
    );
    let (socket, _) = timeout(LIMIT, connect_async(request)).await??;
    Ok(socket)
}

async fn receive(ws: &mut Socket, expected: Value) {
    timeout(LIMIT, async {
        while let Some(frame) = ws.next().await {
            let frame = frame.expect("fixture socket stayed connected");
            if frame.is_text()
                && serde_json::from_str::<Value>(frame.to_text().unwrap()).unwrap() == expected
            {
                return;
            }
        }
        panic!("socket closed before expected event: {expected}");
    })
    .await
    .expect("expected fixture event within deadline");
}

async fn prompt(ws: &mut Socket, text: &str, reply: &str) {
    timeout(
        LIMIT,
        ws.send(Message::text(
            json!({"type":"prompt", "text":text}).to_string(),
        )),
    )
    .await
    .unwrap()
    .unwrap();
    receive(ws, json!({"type":"text", "text":reply})).await;
    receive(ws, json!({"type":"turn_ended", "stop_reason":"done"})).await;
}

async fn health_status(port: u16) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    timeout(LIMIT, async {
        let mut http = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
        let request =
            format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        http.write_all(request.as_bytes()).await?;
        let mut response = String::new();
        http.read_to_string(&mut response).await?;
        Ok::<_, io::Error>(response.lines().next().unwrap().to_owned())
    })
    .await
    .expect("health response before deadline")
    .expect("health response received")
}

async fn closed(ws: &mut Socket) {
    timeout(LIMIT, async {
        loop {
            match ws.next().await {
                None | Some(Err(Error::ConnectionClosed | Error::AlreadyClosed)) => break,
                Some(Err(Error::Protocol(tokio_tungstenite::tungstenite::error::ProtocolError::ResetWithoutClosingHandshake))) => break,
                Some(Ok(Message::Close(_))) => break,
                Some(Ok(_)) => continue,
                Some(Err(err)) => panic!("unexpected socket error: {err}"),
            }
        }
    }).await.expect("stopped controller disconnects within deadline");
}

fn received(dir: &Path) -> Vec<String> {
    std::fs::read_to_string(dir.join("received"))
        .unwrap()
        .lines()
        .map(|line| {
            let frame: Value = serde_json::from_str(line).unwrap();
            assert_eq!(frame["type"], "prompt");
            frame["text"].as_str().unwrap().to_owned()
        })
        .collect()
}

fn assert_reaped(pid: u32, outcome: Teardown) {
    assert!(matches!(outcome, Teardown::Exited(_)), "{outcome:?}");
    // Linux provides an independent witness: the actual child PID is gone, not a zombie.
    #[cfg(target_os = "linux")]
    assert!(
        !Path::new("/proc").join(pid.to_string()).exists(),
        "fixture PID {pid} was not reaped"
    );
    #[cfg(not(target_os = "linux"))]
    let _ = pid;
}

#[tokio::test]
async fn managed_natural_exit_delivers_the_ordered_tail_after_os_reap() {
    let dir = tempfile::Builder::new()
        .permissions(Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let ui = dir.path().join("ui");
    std::fs::create_dir(&ui).unwrap();
    let (server, _management) = TaskServer::bind(ui).unwrap();
    let token = server.url().rsplit_once("#t=").unwrap().1;
    let (startup, pending) = server.prepare(&fixture_config(dir.path(), "exit")).unwrap();
    let child = startup.child_observation();
    let ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
    let driver = server.attach(1, false, startup, ready).unwrap();
    let denied = connect_path(server.port(), token, "/ws")
        .await
        .expect_err("managed task unexpectedly exposed a legacy alias");
    assert!(
        matches!(denied.downcast_ref::<Error>(), Some(Error::Http(response)) if response.status().as_u16() == 404)
    );
    let output = driver.managed_output();
    let mut socket = connect(server.port(), token, "task/0000000000000001")
        .await
        .unwrap();
    receive(
        &mut socket,
        json!({"type":"approval_status","waiting":false}),
    )
    .await;
    socket
        .send(Message::text(r#"{"type":"prompt","text":"finish"}"#))
        .await
        .unwrap();
    // On this current-thread runtime neither the pipe reader nor the attached
    // controller can move between releasing the child's tail and the OS reap.
    timeout(LIMIT, async {
        while !dir.path().join("received").exists() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    std::fs::write(dir.path().join("release-tail"), []).unwrap();
    assert_reaped(
        fixture_pid(dir.path()),
        child.observe_until(Instant::now() + LIMIT),
    );
    assert!(child.exit().unwrap().stop.is_none());
    // Let the old polling close fence become eligible before polling Tokio again.
    std::thread::sleep(Duration::from_millis(25));
    let early = tokio::time::Instant::from_std(child.0.natural_exit_at().unwrap())
        + Duration::from_millis(400);
    let mut finished = std::pin::pin!(output.wait_after_natural_exit());
    // The real controller is still attached and cannot run on this thread.
    assert!(
        futures_util::poll!(&mut finished).is_pending(),
        "observer returned while the socket was held"
    );

    socket
        .send(Message::text(r#"{"type":"prompt","text":"late"}"#))
        .await
        .unwrap();
    let denied = connect(server.port(), token, "task/0000000000000001")
        .await
        .expect_err("reaped generation admitted a new upgrade");
    assert!(
        matches!(denied.downcast_ref::<Error>(), Some(Error::Http(response)) if response.status().as_u16() == 404)
    );
    let mut events = Vec::new();
    tokio::time::timeout_at(early, async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => {
                    events.push(serde_json::from_str::<Value>(&text).unwrap())
                }
                Some(Ok(Message::Close(_))) => {
                    assert!(
                        futures_util::poll!(&mut finished).is_pending(),
                        "observer returned before the peer completed the close handshake"
                    );
                    socket.flush().await.unwrap();
                    break;
                }
                other => panic!("expected a tail event or Close, got {other:?}"),
            }
        }
        timeout(Duration::from_millis(50), finished).await.unwrap();
    })
    .await
    .expect("tail, Close and observer completion before the fallback deadline");
    assert!(
        !events.iter().any(|event| event["type"] == "error"),
        "{events:?}"
    );
    assert_eq!(
        events
            .iter()
            .filter_map(|event| match event["type"].as_str()? {
                "turn_started" | "text" | "turn_ended" | "agent_stopped" => event["type"].as_str(),
                _ => None,
            })
            .collect::<Vec<_>>(),
        ["turn_started", "text", "turn_ended", "agent_stopped"],
        "{events:?}"
    );
    assert!(events.contains(&json!({"type":"text","text":"reply-exit"})));
    assert_eq!(received(dir.path()), ["finish"]);
    assert_reaped(fixture_pid(dir.path()), driver.stop().await);

    let peer_dir = tempfile::tempdir_in(dir.path()).unwrap();
    let (startup, pending) = server
        .prepare(&fixture_config(peer_dir.path(), "B"))
        .unwrap();
    let ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
    let peer = server.attach(2, false, startup, ready).unwrap();
    let mut peer_socket = connect(server.port(), token, "task/0000000000000002")
        .await
        .unwrap();
    prompt(&mut peer_socket, "before-listener-stop", "reply-B").await;
    timeout(LIMIT, server.shutdown()).await.unwrap();
    timeout(Duration::from_millis(400), closed(&mut peer_socket))
        .await
        .expect("listener shutdown must fence a live upgraded socket");
    assert_reaped(fixture_pid(peer_dir.path()), peer.stop().await);
}

async fn exercise_shared_listener(lose_listener_on_a_stop: bool) -> Result<()> {
    let mut private = tempfile::Builder::new();
    private.permissions(Permissions::from_mode(0o700));
    let (a_dir, b_dir) = (private.tempdir()?, private.tempdir()?);
    let listener = server::bind("127.0.0.1", 0)?;
    let port = listener.local_addr()?.port();
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let token = auth::new_token()?;
    let (a, a_router, a_pid) =
        child(a_dir.path(), "A", auth::Guard::new(token.clone(), port)).await;
    let (b, b_router, b_pid) =
        child(b_dir.path(), "B", auth::Guard::new(token.clone(), port)).await;
    assert_ne!(a_pid, b_pid);
    let router = axum::Router::new()
        .nest("/a", a_router)
        .nest("/b", b_router);
    let mut serving = Serving::new(tokio::spawn(
        async move { axum::serve(listener, router).await },
    ));
    let (mut ws_a, mut ws_b) = (
        connect(port, &token, "a").await?,
        connect(port, &token, "b").await?,
    );
    prompt(&mut ws_a, "only-a", "reply-A").await;
    prompt(&mut ws_b, "first-b", "reply-B").await;

    a.request_stop();
    if lose_listener_on_a_stop {
        // Test-only mutation: couple the shared listener to A's stop. An already-upgraded
        // socket can outlive the listener, so that socket alone cannot detect this bug.
        serving.stop().await;
    }
    assert_reaped(a_pid, a.stop().await);
    closed(&mut ws_a).await;
    let mut probe = timeout(LIMIT, tokio::net::TcpStream::connect(("127.0.0.1", port))).await??;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    timeout(
        LIMIT,
        probe.write_all(
            format!(
                "GET /b/healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        ),
    )
    .await??;
    let mut response = String::new();
    timeout(LIMIT, probe.read_to_string(&mut response)).await??;
    assert!(
        response.starts_with("HTTP/1.1 200 "),
        "B's health route did not survive A"
    );
    prompt(&mut ws_b, "after-a-stopped", "reply-B").await;
    assert_eq!(received(a_dir.path()), ["only-a"]);
    assert_eq!(received(b_dir.path()), ["first-b", "after-a-stopped"]);

    assert_reaped(b_pid, b.stop().await);
    closed(&mut ws_b).await;
    serving.stop().await;
    drop(server::bind("127.0.0.1", port)?);
    Ok(())
}

#[tokio::test]
async fn stopping_a_driver_preserves_listener_and_other_driver() {
    exercise_shared_listener(false).await.unwrap();
}

#[tokio::test]
async fn losing_listener_during_driver_stop_fails_the_shared_fixture() {
    let err = exercise_shared_listener(true)
        .await
        .expect_err("the listener-loss mutation must fail");
    assert_eq!(
        err.downcast_ref::<io::Error>().map(io::Error::kind),
        Some(io::ErrorKind::ConnectionRefused),
        "{err}"
    );
}

#[tokio::test]
async fn desktop_task_listener_uses_one_guard_for_management_and_two_real_drivers() {
    let a_dir = tempfile::tempdir().unwrap();
    let b_dir = tempfile::tempdir().unwrap();
    let ui = tempfile::tempdir().unwrap();
    let (listener, management) = TaskServer::bind(ui.path().to_owned()).unwrap();
    let port = listener.port();
    let token = listener.url().split_once("#t=").unwrap().1.to_owned();
    let (startup, pending) = listener
        .prepare(&fixture_config(a_dir.path(), "A"))
        .unwrap();
    let ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
    let a = listener.attach(7, true, startup, ready).unwrap();
    assert_eq!(health_status(port).await, "HTTP/1.1 200 OK");
    let mut ws_a = connect(port, &token, "task/0000000000000007")
        .await
        .unwrap();

    let mut request = format!("ws://127.0.0.1:{port}/manage")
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
    let (mut manager, _) = timeout(LIMIT, connect_async(request))
        .await
        .unwrap()
        .unwrap();
    receive(&mut manager, json!({"type":"snapshot","tasks":[]})).await;
    manager
        .send(Message::text(
            r#"{"type":"create","request":"0000000000000987"}"#,
        ))
        .await
        .unwrap();
    let intent = timeout(LIMIT, async {
        loop {
            if let Some(intent) = management.try_dispatch() {
                return intent;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let TaskCommand::Create { request } = intent.command() else {
        panic!("create intent expected")
    };
    assert_eq!(request.value(), 0x987);
    let (startup, pending) = listener
        .prepare(&fixture_config(b_dir.path(), "B"))
        .unwrap();
    let request = request.clone();
    assert!(intent.complete(Disposition::Accepted));
    drop(intent);
    receive(&mut manager, json!({"type":"result","operation":"create","id":"0000000000000987","disposition":"accepted"})).await;
    let ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
    let b = listener.attach(2, false, startup, ready).unwrap();
    let mut ws_b = connect(port, &token, "task/0000000000000002")
        .await
        .unwrap();
    assert_ne!(fixture_pid(a_dir.path()), fixture_pid(b_dir.path()));
    prompt(&mut ws_a, "only-a", "reply-A").await;
    prompt(&mut ws_b, "first-b", "reply-B").await;

    assert_reaped(fixture_pid(a_dir.path()), a.stop().await);
    closed(&mut ws_a).await;
    assert_eq!(
        health_status(port).await,
        "HTTP/1.1 200 OK",
        "task B is still active"
    );
    assert!(
        connect(port, &token, "task/0000000000000007")
            .await
            .is_err()
    );
    prompt(&mut ws_b, "after-a", "reply-B").await;
    assert_eq!(received(a_dir.path()), ["only-a"]);
    assert_eq!(received(b_dir.path()), ["first-b", "after-a"]);
    assert!(management.publish(TaskSnapshot {
        tasks: vec![TaskStatus {
            task: 2.into(),
            request: Some(request),
            phase: TaskPhase::Closing,
        }],
        failed: crate::admission::StartupFailures::One(1.into()),
    }));
    receive(&mut manager, json!({"type":"snapshot","tasks":[{"task":"0000000000000002","request":"0000000000000987","phase":"closing"}],"failed":"0000000000000001"})).await;
    timeout(
        LIMIT,
        manager.send(Message::text(
            r#"{"type":"close","task":"0000000000000002"}"#,
        )),
    )
    .await
    .unwrap()
    .unwrap();
    let stop = timeout(LIMIT, async {
        loop {
            if let Some(stop) = management.try_dispatch() {
                return stop;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(stop.command(), &TaskCommand::Close { task: 2.into() });
    assert_reaped(fixture_pid(b_dir.path()), b.stop().await);
    assert_eq!(
        health_status(port).await,
        "HTTP/1.1 503 Service Unavailable"
    );
    // Complete and close synchronously on this current-thread runtime. The
    // carrier cannot see the earned receipt until the owner also closed.
    assert!(stop.complete(Disposition::Accepted));
    management.close();
    receive(&mut manager, json!({"type":"result","operation":"close","id":"0000000000000002","disposition":"accepted"})).await;
    closed(&mut manager).await;
    closed(&mut ws_b).await;
    listener.shutdown().await;
    drop(server::bind("127.0.0.1", port).unwrap());
}
