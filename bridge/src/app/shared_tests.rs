//! The production driver and serving owners, with two routers nested only in this fixture.
//! The `mounted_*` tests at the end use the real `TaskServer::bind` and its merged `/manage`.
use super::*;
use crate::manager::tests::{OBSERVE_INTERVAL, RECEIPT_DEADLINE, WRITE_DEADLINE};
use crate::manager_owner::Dispatch;
use crate::manager_owner::Snapshot;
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
        launch_env: None,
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
    let (startup, pending) = prepare_driver(&config, &TaskStart::default(), None).unwrap();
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

fn received_frames(dir: &Path) -> Vec<Value> {
    std::fs::read_to_string(dir.join("received"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        // What a close writes.
        .filter(|frame| frame["type"] != "end" && frame["type"] != "interrupt")
        .map(|frame| {
            assert_eq!(frame["type"], "prompt");
            frame
        })
        .collect()
}

fn received(dir: &Path) -> Vec<String> {
    received_frames(dir)
        .iter()
        .map(|frame| frame["text"].as_str().unwrap().to_owned())
        .collect()
}

/// A prompt that names a skill (chela#65): `text` is its arguments and may be empty.
async fn skill_prompt(ws: &mut Socket, text: &str, skill: &str, reply: &str) {
    timeout(
        LIMIT,
        ws.send(Message::text(
            json!({"type":"prompt", "text":text, "skill":skill}).to_string(),
        )),
    )
    .await
    .unwrap()
    .unwrap();
    receive(ws, json!({"type":"text", "text":reply})).await;
    receive(ws, json!({"type":"turn_ended", "stop_reason":"done"})).await;
}

/// Delegates to the real listener. Its token lets a test see that the serve task dropped
/// this listener (#313): a check on the object, not on a port number another socket can hold.
struct Tracked {
    inner: tokio::net::TcpListener,
    _alive: std::sync::Arc<()>,
}

impl axum::serve::Listener for Tracked {
    type Io = tokio::net::TcpStream;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        axum::serve::Listener::accept(&mut self.inner).await
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.inner.local_addr()
    }
}

fn tracked(inner: tokio::net::TcpListener) -> (Tracked, std::sync::Weak<()>) {
    let alive = std::sync::Arc::new(());
    let weak = std::sync::Arc::downgrade(&alive);
    (
        Tracked {
            inner,
            _alive: alive,
        },
        weak,
    )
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
    let (startup, pending) = server
        .prepare(&fixture_config(dir.path(), "exit"), TaskStart::default())
        .unwrap();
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
    // The tail ends at `agent_stopped`: the socket is not closed after it (a preview may follow).
    let mut events = Vec::new();
    timeout(LIMIT, async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => {
                    let event = serde_json::from_str::<Value>(&text).unwrap();
                    let last = event["type"] == "agent_stopped";
                    events.push(event);
                    if last {
                        break;
                    }
                }
                other => panic!("expected a tail event, got {other:?}"),
            }
        }
        // The terminal frame was flushed: the observer resolves while the socket stays open.
        timeout(LIMIT, finished).await.unwrap();
        // Resolved by the flush signal, not by the fallback deadline: the attached socket never
        // ended, so only the flush could have lowered the flag (no clock involved).
        assert!(
            output.0.managed_tail_flushed(),
            "the observer resolved without the tail flush"
        );
    })
    .await
    .expect("the tail ends at agent_stopped and the observer resolves while the socket stays open");
    // A preview is still answered on the same socket (this folder lists no file: `not_listed`).
    socket
        .send(Message::text(
            r#"{"type":"preview","id":"p1","path":"a.txt"}"#,
        ))
        .await
        .unwrap();
    let reply = timeout(LIMIT, async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => {
                    let event = serde_json::from_str::<Value>(&text).unwrap();
                    if event["id"] == "p1" {
                        return event;
                    }
                }
                other => panic!("expected the preview reply, got {other:?}"),
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(reply["type"], "preview", "{reply}");
    assert_eq!(reply["refused"], "not_listed", "{reply}");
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
    // Closing the task closes the socket (4001).
    let (teardown, ()) = tokio::join!(driver.stop(), closed(&mut socket));
    assert_reaped(fixture_pid(dir.path()), teardown);

    let peer_dir = tempfile::tempdir_in(dir.path()).unwrap();
    let (startup, pending) = server
        .prepare(&fixture_config(peer_dir.path(), "B"), TaskStart::default())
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
    let (listener, alive) = tracked(tokio::net::TcpListener::from_std(listener)?);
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
    // The fixture is chela 1.50.0, which ignores a prompt's `skill` (it came in 1.62.0): a skill prompt is written as the
    // text the message box held, `/name args`, with no `skill` member. (The newer side is `prompt_body` in lifecycle.rs.)
    skill_prompt(&mut ws_a, "the args", "deploy", "reply-A").await;
    skill_prompt(&mut ws_a, "", "review:quick", "reply-A").await;
    let frames = received_frames(a_dir.path());
    assert_eq!(frames.len(), 3);
    assert!(frames[0].get("skill").is_none());
    assert_eq!(
        (frames[1]["text"].as_str(), frames[1].get("skill")),
        (Some("/deploy the args"), None)
    );
    assert_eq!(
        (frames[2]["text"].as_str(), frames[2].get("skill")),
        (Some("/review:quick"), None)
    );
    // A skill name that fails the check, or a blank prompt without a skill, never reaches chela.
    for bad in [
        r#"{"type":"prompt","text":"x","skill":"Bad Name"}"#,
        r#"{"type":"prompt","text":" ","skill":null}"#,
        r#"{"type":"prompt","text":"","skill":""}"#,
    ] {
        ws_a.send(Message::text(bad)).await?;
        receive(&mut ws_a, json!({"type":"error","code":"bad_command"})).await;
    }
    assert_eq!(received_frames(a_dir.path()).len(), 3);

    a.request_stop();
    if lose_listener_on_a_stop {
        // Test-only mutation: couple the shared listener to A's stop. An already-upgraded
        // socket can outlive the listener, so that socket alone cannot detect this bug.
        serving.stop().await;
    }
    assert_reaped(a_pid, a.stop().await);
    closed(&mut ws_a).await;
    // While this listener lives, no other socket can listen on its port, so the probe below
    // can only reach it (#313). The mutation drops it here.
    if alive.upgrade().is_none() {
        return Err("the shared listener did not survive A's stop".into());
    }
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
    assert_eq!(
        received(a_dir.path()),
        ["only-a", "/deploy the args", "/review:quick"]
    );
    assert_eq!(received(b_dir.path()), ["first-b", "after-a-stopped"]);

    assert_reaped(b_pid, b.stop().await);
    closed(&mut ws_b).await;
    serving.stop().await;
    assert!(
        alive.upgrade().is_none(),
        "stopping the shared serve task kept its listener"
    );
    Ok(())
}

/// A chela that reports version 1.62.0 gets the prompt's `skill` as its own member and `task_info` says so (the other
/// fixtures, 1.50.0, get `/name args` as text and no flag: see `exercise_shared_listener`).
#[tokio::test]
async fn a_chela_that_takes_skill_prompts_gets_the_member_and_task_info_says_so() {
    let mut private = tempfile::Builder::new();
    private.permissions(Permissions::from_mode(0o700));
    let dir = private.tempdir().unwrap();
    let listener = server::bind("127.0.0.1", 0).unwrap();
    let port = listener.local_addr().unwrap().port();
    let (listener, _alive) = tracked(tokio::net::TcpListener::from_std(listener).unwrap());
    let token = auth::new_token().unwrap();
    let (driver, router, pid) = child(dir.path(), "N", auth::Guard::new(token.clone(), port)).await;
    let router = axum::Router::new().nest("/n", router);
    let mut serving = Serving::new(tokio::spawn(
        async move { axum::serve(listener, router).await },
    ));
    let mut ws = connect(port, &token, "n").await.unwrap();
    assert_eq!(next_frame(&mut ws).await["type"], "approval_status");
    let info = next_frame(&mut ws).await;
    assert_eq!(info["type"], "task_info");
    assert_eq!(info["skill_prompts"], json!(true));
    // 1.62.0 takes a prompt's skill but not on a Claude Code model (that is 1.64.0): no flag.
    assert!(info.get("skills_on_claude_code").is_none());
    skill_prompt(&mut ws, "the args", "deploy", "reply-N").await;
    skill_prompt(&mut ws, "", "review:quick", "reply-N").await;
    prompt(&mut ws, "plain", "reply-N").await;
    let frames = received_frames(dir.path());
    assert_eq!(frames.len(), 3);
    assert_eq!(
        (frames[0]["text"].as_str(), frames[0]["skill"].as_str()),
        (Some("the args"), Some("deploy"))
    );
    assert_eq!(
        (frames[1]["text"].as_str(), frames[1]["skill"].as_str()),
        (Some(""), Some("review:quick"))
    );
    assert_eq!(frames[2]["text"], "plain");
    assert!(frames[2].get("skill").is_none());
    assert_reaped(pid, driver.stop().await);
    closed(&mut ws).await;
    serving.stop().await;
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
        err.to_string(),
        "the shared listener did not survive A's stop"
    );
}

#[tokio::test]
async fn desktop_task_listener_uses_one_guard_for_management_and_two_real_drivers() {
    let a_dir = tempfile::tempdir().unwrap();
    let b_dir = tempfile::tempdir().unwrap();
    let ui = tempfile::tempdir().unwrap();
    let alive_token = std::sync::Arc::new(());
    let alive = std::sync::Arc::downgrade(&alive_token);
    let (listener, management) =
        TaskServer::bind_with(ui.path().to_owned(), move |inner| Tracked {
            inner,
            _alive: alive_token,
        })
        .unwrap();
    let port = listener.port();
    let token = listener.url().split_once("#t=").unwrap().1.to_owned();
    let (startup, pending) = listener
        .prepare(&fixture_config(a_dir.path(), "A"), TaskStart::default())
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
    receive(&mut manager, empty_snapshot()).await;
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
    let TaskCommand::Create { request, start } = intent.command() else {
        panic!("create intent expected")
    };
    assert_eq!(request.value(), 0x987);
    assert_eq!(start.as_ref(), &TaskStart::default());
    let (startup, pending) = listener
        .prepare(&fixture_config(b_dir.path(), "B"), start.as_ref().clone())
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
        continue_failed: Vec::new(),
        tasks: vec![TaskStatus {
            task: 2.into(),
            request: Some(request),
            phase: TaskPhase::Closing,
        }],
        failed: crate::admission::StartupFailures::One(1.into()),
        recent_folders: vec!["~/b".into()],
        sandbox_choice: true,
        models: crate::models::Catalog::new("glm-5.2", &[]).unwrap(),
        preferences: None,
        preferences_revision: None,
        bots: None,
        bots_revision: None,
        setup_check: None,
        allow_all_failed: Vec::new(),
        ask_available: None,
    }));
    receive(&mut manager, json!({"type":"snapshot","tasks":[{"task":"0000000000000002","request":"0000000000000987","phase":"closing"}],"failed":"0000000000000001","recent_folders":["~/b"],"sandbox_choice":true,"models":[{"id":"glm-5.2","provider":"zai"}],"default_model":"glm-5.2"})).await;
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
    assert!(
        alive.upgrade().is_none(),
        "TaskServer::shutdown kept its listener"
    );
}

// Mounted `/manage` route (#171 S1). Real loopback through `TaskServer::bind`, real time.
// Timer-exact proofs (paused time, held flushes) stay at the carrier level in `manager::tests`;
// here only ordering and observable end-state are asserted.
const MOUNT_ID: &str = "0000000000000987";

/// The first snapshot of a freshly bound `TaskServer`.
fn empty_snapshot() -> Value {
    json!({"type":"snapshot","tasks":[],"recent_folders":[],"sandbox_choice":wire::SANDBOX_CHOICE,"models":[],"default_model":null})
}

/// The next text frame, parsed.
async fn next_frame(ws: &mut Socket) -> Value {
    timeout(LIMIT, async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(text))) => return serde_json::from_str(&text).unwrap(),
                Some(Ok(_)) => {}
                other => panic!("socket ended before a frame: {other:?}"),
            }
        }
    })
    .await
    .expect("a frame within the deadline")
}

async fn connect_manage(port: u16, token: &str) -> Result<Socket> {
    connect_path(port, token, "/manage").await
}

/// Every text frame until the peer closes, parsed. Ends only the ways `closed()` accepts
/// (a Close frame, end of stream, or the close-handshake errors); any other socket error panics.
async fn drain_frames(ws: &mut Socket) -> Vec<Value> {
    let mut frames = Vec::new();
    timeout(RECEIPT_DEADLINE * 3, async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(text))) => frames.push(
                    serde_json::from_str(&text)
                        .unwrap_or_else(|err| panic!("bad frame {text:?}: {err}")),
                ),
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(Error::ConnectionClosed | Error::AlreadyClosed)) => break,
                Some(Err(Error::Protocol(
                    tokio_tungstenite::tungstenite::error::ProtocolError::ResetWithoutClosingHandshake,
                ))) => break,
                Some(Ok(_)) => {}
                Some(Err(err)) => panic!("unexpected socket error: {err}"),
            }
        }
    })
    .await
    .expect("mounted route closed before deadline");
    frames
}

/// The HTTP status a refused upgrade came back with. A timeout, a bad handshake or a refused
/// connection is not a refusal and panics, so it can never pass for one.
fn refusal(result: Result<Socket>) -> u16 {
    match result {
        Ok(_) => panic!("upgrade unexpectedly succeeded"),
        Err(err) => match err.downcast_ref::<Error>() {
            Some(Error::Http(response)) => response.status().as_u16(),
            _ => panic!("not an HTTP refusal: {err}"),
        },
    }
}

fn results(frames: &[Value]) -> Vec<&Value> {
    frames.iter().filter(|f| f["type"] == "result").collect()
}

/// No diagnostic may carry the id, the token or a URL.
fn mounted_warned_clean(warned: &[String], token: &str) {
    for warning in warned {
        for secret in [MOUNT_ID, token, "ws://", "http://", "#t="] {
            assert!(
                !warning.contains(secret),
                "warning leaks {secret:?}: {warning}"
            );
        }
    }
}

async fn mounted_create(ui: &Path) -> (TaskServer, Management, String, Socket) {
    let (listener, management) = TaskServer::bind(ui.to_owned()).unwrap();
    let token = listener.url().split_once("#t=").unwrap().1.to_owned();
    let mut ws = connect_manage(listener.port(), &token).await.unwrap();
    receive(&mut ws, empty_snapshot()).await;
    ws.send(Message::text(
        json!({"type":"create","request":MOUNT_ID}).to_string(),
    ))
    .await
    .unwrap();
    (listener, management, token, ws)
}

async fn dispatched(management: &Management) -> Dispatch {
    timeout(LIMIT, async {
        loop {
            if let Some(intent) = management.try_dispatch() {
                return intent;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("intent reached the native owner")
}

fn real_time<F: std::future::Future>(make: impl Fn() -> F) -> (F::Output, Vec<String>) {
    crate::manager::tests::capture(false, make)
}

#[test]
fn mounted_owner_close_delivers_earned_accepted_once() {
    let (token, warned) = real_time(|| async {
        let ui = tempfile::tempdir().unwrap();
        let (listener, management, token, mut ws) = mounted_create(ui.path()).await;
        let intent = dispatched(&management).await;
        // Complete and close back to back on this current-thread runtime: the carrier cannot
        // observe the earned receipt before the owner has also closed.
        assert!(intent.complete(Disposition::Accepted));
        management.close();
        let frames = drain_frames(&mut ws).await;
        let got = results(&frames);
        assert_eq!(got.len(), 1, "{frames:?}");
        assert_eq!(
            *got[0],
            json!({"type":"result","operation":"create","id":MOUNT_ID,"disposition":"accepted"})
        );
        listener.shutdown().await;
        token
    });
    // An earned receipt that was delivered warns about nothing.
    assert!(warned.is_empty(), "{warned:?}");
    mounted_warned_clean(&warned, &token);
}

#[test]
fn mounted_owner_close_pending_yields_unknown() {
    let (token, warned) = real_time(|| async {
        let ui = tempfile::tempdir().unwrap();
        let (listener, management, token, mut ws) = mounted_create(ui.path()).await;
        let _intent = dispatched(&management).await; // dispatched, never completed
        management.close();
        let frames = drain_frames(&mut ws).await;
        let got = results(&frames);
        assert_eq!(got.len(), 1, "{frames:?}");
        assert_eq!(got[0]["disposition"], "unknown");
        listener.shutdown().await;
        token
    });
    // Exactly one `owner_closed` diagnostic (an empty list fails), with no id.
    assert_eq!(warned.len(), 1, "{warned:?}");
    assert!(warned[0].contains("owner_closed"), "{warned:?}");
    mounted_warned_clean(&warned, &token);
}

#[test]
fn mounted_undispatched_intent_yields_unknown_at_receipt_wait() {
    let (token, warned) = real_time(|| async {
        let ui = tempfile::tempdir().unwrap();
        // Never dispatched: nothing but the receipt wait can answer. Whether the deadline wake
        // or the 20 ms observation tick delivers it is a carrier-level proof (`manager::tests`).
        let (listener, management, token, mut ws) = mounted_create(ui.path()).await;
        let start = tokio::time::Instant::now();
        let result = timeout((RECEIPT_DEADLINE * 3).max(LIMIT), async {
            loop {
                match ws.next().await {
                    Some(Ok(Message::Text(t))) => {
                        let v: Value = serde_json::from_str(&t)
                            .unwrap_or_else(|err| panic!("bad frame {t:?}: {err}"));
                        if v["type"] == "result" {
                            return v;
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    other => panic!("socket ended before the result: {other:?}"),
                }
            }
        })
        .await
        .expect("unknown arrives");
        let waited = start.elapsed();
        assert_eq!(
            result,
            json!({"type":"result","operation":"create","id":MOUNT_ID,"disposition":"unknown"})
        );
        // Not early: it was not answered before the receipt wait (small scheduling slack).
        assert!(
            waited + Duration::from_millis(250) >= RECEIPT_DEADLINE,
            "early: {waited:?}"
        );
        // An answered-unknown intent was never started.
        assert!(management.try_dispatch().is_none());
        listener.shutdown().await;
        token
    });
    mounted_warned_clean(&warned, &token);
}

#[test]
fn mounted_peer_close_releases_permit() {
    let (token, warned) = real_time(|| async {
        let ui = tempfile::tempdir().unwrap();
        let (listener, management) = TaskServer::bind(ui.path().to_owned()).unwrap();
        let token = listener.url().split_once("#t=").unwrap().1.to_owned();
        let port = listener.port();
        let mut first = connect_manage(port, &token).await.unwrap();
        receive(&mut first, empty_snapshot()).await;
        // The lease is the permit: a second upgrade is refused (409 Conflict) while the first
        // is live. Any other failure (timeout, bad handshake, refused connect) panics here.
        assert_eq!(refusal(connect_manage(port, &token).await), 409);
        first.send(Message::Close(None)).await.unwrap();
        closed(&mut first).await;
        // This proves only the end state: the permit is free again after the peer Close,
        // within the real write deadline plus scheduling slack. A held kernel flush cannot be
        // staged here; that proof stays at the carrier level in `manager::tests` (#170).
        let mut last_refusal = None;
        let released = timeout(WRITE_DEADLINE + Duration::from_millis(500), async {
            loop {
                match connect_manage(port, &token).await {
                    Ok(ws) => return ws,
                    // Only the permit refusal may keep us waiting; anything else panics.
                    Err(err) => last_refusal = Some(refusal(Err(err))),
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        let second = released.unwrap_or_else(|_| {
            panic!("permit not released after the peer Close; last refusal {last_refusal:?}")
        });
        drop(second);
        management.close();
        listener.shutdown().await;
        token
    });
    mounted_warned_clean(&warned, &token);
}

// Stalled vs idle reader on the mounted route (#171 S2, C6/C7). The seam is `TaskServer::bind_with`:
// the real listener and router stay, only the accepted stream is wrapped so a test can make
// writes to one peer pend deterministically (no kernel buffer sizing).
use std::{
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::{Context, Poll, Waker},
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

/// Per-connection write gate: while stalled, `poll_write` returns `Pending`.
#[derive(Default)]
struct Gate {
    stalled: AtomicBool,
    stalled_polls: AtomicUsize,
    writes: AtomicUsize,
    waker: Mutex<Option<Waker>>,
}

impl Gate {
    fn stall(&self) {
        self.stalled.store(true, Ordering::SeqCst);
    }
    fn open(&self) {
        self.stalled.store(false, Ordering::SeqCst);
        if let Some(waker) = self.waker.lock().unwrap().take() {
            waker.wake();
        }
    }
}

struct GatedIo {
    inner: tokio::net::TcpStream,
    gate: Arc<Gate>,
}

impl AsyncRead for GatedIo {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for GatedIo {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.gate.stalled.load(Ordering::SeqCst) {
            self.gate.stalled_polls.fetch_add(1, Ordering::SeqCst);
            *self.gate.waker.lock().unwrap() = Some(cx.waker().clone());
            return Poll::Pending;
        }
        if !buf.is_empty() {
            self.gate.writes.fetch_add(1, Ordering::SeqCst);
        }
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Wraps each accepted connection; `gates[n]` belongs to the n-th accepted connection.
struct GatedListener {
    inner: tokio::net::TcpListener,
    gates: Gates,
}

impl axum::serve::Listener for GatedListener {
    type Io = GatedIo;
    type Addr = std::net::SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let (inner, addr) = axum::serve::Listener::accept(&mut self.inner).await;
        let gate = Arc::new(Gate::default());
        self.gates.lock().unwrap().push(gate.clone());
        (GatedIo { inner, gate }, addr)
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.inner.local_addr()
    }
}

type Gates = Arc<Mutex<Vec<Arc<Gate>>>>;

fn gated(ui: &Path) -> (TaskServer, Management, String, Gates) {
    let gates = Arc::new(Mutex::new(Vec::new()));
    let seen = gates.clone();
    let (server, management) =
        TaskServer::bind_with(ui.to_owned(), |inner| GatedListener { inner, gates: seen }).unwrap();
    let token = server.url().split_once("#t=").unwrap().1.to_owned();
    (server, management, token, gates)
}

/// A Ping the peer answers only while it is connected and reading.
async fn ping_pong(ws: &mut Socket) -> Vec<u8> {
    ws.send(Message::Ping(vec![7].into())).await.unwrap();
    timeout(LIMIT, async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Pong(body))) => return body.to_vec(),
                Some(Ok(Message::Text(t))) => panic!("unexpected frame {t:?}"),
                Some(Ok(_)) => {}
                other => panic!("disconnected before the pong: {other:?}"),
            }
        }
    })
    .await
    .expect("pong")
}

fn gate(gates: &Mutex<Vec<Arc<Gate>>>, n: usize) -> Arc<Gate> {
    gates.lock().unwrap()[n].clone()
}

#[test]
fn mounted_nonreading_peer_released_by_write_deadline() {
    let (token, warned) = real_time(|| async {
        let ui = tempfile::tempdir().unwrap();
        let (listener, management, token, gates) = gated(ui.path());
        let port = listener.port();
        let mut first = connect_manage(port, &token).await.unwrap();
        receive(&mut first, empty_snapshot()).await;
        // The peer stops reading: every further server write to it pends.
        let stalled = gate(&gates, 0);
        stalled.stall();
        assert!(management.publish(Snapshot {
            sandbox_choice: wire::SANDBOX_CHOICE,
            ..Snapshot::default()
        }));
        let start = tokio::time::Instant::now();
        // The stalled session holds the permit: refused with 409, not by timeout or handshake.
        assert_eq!(refusal(connect_manage(port, &token).await), 409);
        let mut last_refusal = None;
        let released = timeout(WRITE_DEADLINE + LIMIT, async {
            loop {
                match connect_manage(port, &token).await {
                    Ok(ws) => return ws,
                    Err(err) => {
                        let status = refusal(Err(err));
                        assert_eq!(
                            status, 409,
                            "refused for a reason other than the held permit"
                        );
                        last_refusal = Some(status);
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        let second = released.unwrap_or_else(|_| {
            panic!(
                "stalled reader not released by the write deadline; last refusal {last_refusal:?}"
            )
        });
        let waited = start.elapsed();
        // Released by the deadline itself, not early and not before the write was attempted.
        assert!(
            waited + Duration::from_millis(250) >= WRITE_DEADLINE,
            "released early: {waited:?}"
        );
        assert!(
            stalled.stalled_polls.load(Ordering::SeqCst) > 0,
            "the stalled write was never attempted"
        );
        let mut second = second;
        receive(&mut second, empty_snapshot()).await;
        drop(second);
        stalled.open();
        drop(first);
        management.close();
        listener.shutdown().await;
        token
    });
    assert_eq!(
        warned
            .iter()
            .filter(|w| w.contains("socket write deadline elapsed"))
            .count(),
        1,
        "{warned:?}"
    );
    assert_eq!(warned.len(), 1, "unexpected extra warnings: {warned:?}");
    mounted_warned_clean(&warned, &token);
}

#[test]
fn mounted_idle_reading_peer_stays_connected() {
    let (token, warned) = real_time(|| async {
        let ui = tempfile::tempdir().unwrap();
        let (listener, management, token, gates) = gated(ui.path());
        let port = listener.port();
        let mut ws = connect_manage(port, &token).await.unwrap();
        receive(&mut ws, empty_snapshot()).await;
        assert_eq!(ping_pong(&mut ws).await, [7]);
        let writes = gate(&gates, 0).writes.load(Ordering::SeqCst);
        // No state change for longer than either session deadline, while this peer keeps reading.
        let idle = WRITE_DEADLINE.max(RECEIPT_DEADLINE) + OBSERVE_INTERVAL * 5;
        let quiet = timeout(idle, async {
            match ws.next().await {
                None => panic!("disconnected while idle"),
                Some(frame) => panic!("unexpected traffic while idle: {frame:?}"),
            }
        })
        .await;
        assert!(quiet.is_err(), "idle window must end by timeout");
        assert_eq!(
            gate(&gates, 0).writes.load(Ordering::SeqCst),
            writes,
            "a write was attempted with nothing to send"
        );
        // Still connected and still holding the permit.
        assert_eq!(ping_pong(&mut ws).await, [7]);
        assert_eq!(refusal(connect_manage(port, &token).await), 409);
        drop(ws);
        management.close();
        listener.shutdown().await;
        token
    });
    assert!(warned.is_empty(), "{warned:?}");
    let _ = token;
}

/// A launch folder another account could change (open to group/world writes) fails the start
/// with its own fixed message before anything is spawned (#196), and a launch folder that
/// cannot be resolved is not handed to chela either.
#[test]
fn a_shared_or_missing_launch_folder_fails_the_start_with_a_fixed_message() {
    let dir = tempfile::tempdir().unwrap();
    let shared = dir.path().join("shared");
    std::fs::create_dir(&shared).unwrap();
    std::fs::set_permissions(&shared, Permissions::from_mode(0o777)).unwrap();
    let config = fixture_config(&shared, "A");
    let error = prepare_driver(&config, &TaskStart::default(), None)
        .err()
        .expect("refused");
    assert_eq!(error.to_string(), crate::folder::LAUNCH_FOLDER_SHARED);
    let error = super::prepare(config).err().expect("refused");
    assert_eq!(error.to_string(), crate::folder::LAUNCH_FOLDER_SHARED);
    assert!(!shared.join("pid").exists(), "nothing was spawned");
    let config = fixture_config(&dir.path().join("gone"), "A");
    let error = prepare_driver(&config, &TaskStart::default(), None)
        .err()
        .expect("refused");
    assert_eq!(error.to_string(), crate::folder::LAUNCH_FOLDER_UNAVAILABLE);
}

/// A chosen folder swapped for a symlink (to another directory, such as the home folder)
/// after it was validated is refused right before the spawn; nothing runs in either place.
#[test]
fn a_chosen_folder_swapped_after_validation_is_refused_before_the_spawn() {
    let dir = tempfile::tempdir().unwrap();
    let launch = tempfile::tempdir().unwrap();
    let victim = tempfile::tempdir().unwrap();
    let project = dir.path().join("p");
    std::fs::create_dir(&project).unwrap();
    let folder = crate::folder::resolve(project.to_str().unwrap()).unwrap();
    crate::folder::permit(folder.path(), wire::DEFAULT_SANDBOX).unwrap();
    std::fs::rename(&project, dir.path().join("moved")).unwrap();
    std::os::unix::fs::symlink(victim.path(), &project).unwrap();
    let start = TaskStart {
        folder: Some(folder),
        ..TaskStart::default()
    };
    let error = prepare_driver(&fixture_config(launch.path(), "A"), &start, None)
        .err()
        .expect("refused");
    assert_eq!(error.to_string(), crate::folder::FOLDER_CHANGED);
    assert!(!victim.path().join("pid").exists());
    assert!(!launch.path().join("pid").exists());
    assert!(!dir.path().join("moved/pid").exists());
}

/// A create naming a folder through a symlink reaches the native owner as the canonical
/// target; chela is spawned there (`--cwd` last) and the task socket's `task_info` shows the
/// target, never the link (AC5, AC6, AC8).
#[test]
fn mounted_create_with_a_folder_spawns_in_the_canonical_target() {
    let (token, warned) = real_time(|| async {
        let ui = tempfile::tempdir().unwrap();
        let launch = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let links = tempfile::tempdir().unwrap();
        let link = links.path().join("proj");
        std::os::unix::fs::symlink(target.path(), &link).unwrap();
        let canonical = std::fs::canonicalize(target.path()).unwrap();
        let (listener, management) = TaskServer::bind(ui.path().to_owned()).unwrap();
        let token = listener.url().split_once("#t=").unwrap().1.to_owned();
        let port = listener.port();
        let mut ws = connect_manage(port, &token).await.unwrap();
        receive(&mut ws, empty_snapshot()).await;
        // The launch model is `A`; the create chooses the offered `B` (plan item 2, AC4).
        assert!(management.publish(TaskSnapshot {
            sandbox_choice: wire::SANDBOX_CHOICE,
            models: crate::models::Catalog::new("A", &["B".to_owned()]).unwrap(),
            ..TaskSnapshot::default()
        }));
        assert_eq!(next_frame(&mut ws).await["default_model"], "A");
        let mut create = json!({"type":"create","request":MOUNT_ID,
            "folder":link.to_str().unwrap(),"model":"B"});
        if wire::SANDBOX_CHOICE {
            create["sandbox"] = json!("read-only");
        }
        ws.send(Message::text(create.to_string())).await.unwrap();
        let intent = dispatched(&management).await;
        let TaskCommand::Create { request, start } = intent.command() else {
            panic!("create intent expected")
        };
        assert_eq!(request.value(), 0x987);
        let folder = start.folder.as_ref().expect("a validated folder");
        assert_eq!(folder.path(), canonical);
        let preset = wire::SANDBOX_CHOICE.then_some(SandboxPreset::ReadOnly);
        assert_eq!(start.sandbox, preset);
        assert_eq!(start.model.as_ref().map(|m| m.as_str()), Some("B"));
        let (startup, pending) = listener
            .prepare(&fixture_config(launch.path(), "A"), start.as_ref().clone())
            .unwrap();
        assert!(intent.complete(Disposition::Accepted));
        receive(
            &mut ws,
            json!({"type":"result","operation":"create","id":MOUNT_ID,"disposition":"accepted"}),
        )
        .await;
        let ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
        let driver = listener.attach(2, false, startup, ready).unwrap();
        // The fixture writes its pid into its cwd: the target, not the launch folder.
        assert!(target.path().join("pid").exists());
        assert!(!launch.path().join("pid").exists());
        let mut task = connect(port, &token, "task/0000000000000002")
            .await
            .unwrap();
        assert_eq!(next_frame(&mut task).await["type"], "approval_status");
        let display = crate::folder::display_for(&canonical);
        assert_eq!(display, canonical.to_str().unwrap()); // tempdirs sit outside home
        assert_eq!(
            next_frame(&mut task).await,
            json!({"type":"task_info","folder":display,"sandbox":preset.map(|p| p.as_arg()),"confined":crate::wire::confines(preset),
                "model":"B","provider":"anthropic","skills":null,"connectors":null,"skill_details":true,"switch_unmet":true})
        );
        // The fixture answers with its argv `$7`: chela runs the chosen model, not the launch one.
        prompt(&mut task, "which", "reply-B").await;
        assert_reaped(fixture_pid(target.path()), driver.stop().await);
        drop(ws);
        management.close();
        listener.shutdown().await;
        token
    });
    mounted_warned_clean(&warned, &token);
}

/// A rejected folder never reaches the native owner, and the socket keeps serving (AC4).
#[test]
fn mounted_bad_folders_and_unconfirmed_full_access_are_refused_with_fixed_codes() {
    let (token, warned) = real_time(|| async {
        let ui = tempfile::tempdir().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("f.txt");
        std::fs::write(&file, "x").unwrap();
        let (listener, management) = TaskServer::bind(ui.path().to_owned()).unwrap();
        let token = listener.url().split_once("#t=").unwrap().1.to_owned();
        let mut ws = connect_manage(listener.port(), &token).await.unwrap();
        receive(&mut ws, empty_snapshot()).await;
        let missing = dir.path().join("nope");
        let mut cases = vec![
            (
                json!({"folder": missing.to_str().unwrap()}),
                "folder_missing",
            ),
            (
                json!({"folder": file.to_str().unwrap()}),
                "folder_not_a_folder",
            ),
            (json!({"folder": "/"}), "folder_not_allowed"),
            (json!({"folder": "relative"}), "folder_not_allowed"),
            (
                json!({"sandbox": "workspace-write", "confirm_full_access": true}),
                "invalid",
            ),
            (json!({"sandbox": "nope"}), "invalid"),
        ];
        if wire::SANDBOX_CHOICE {
            cases.push((json!({"sandbox": "danger-full-access"}), "confirm_required"));
            cases.push((
                json!({"sandbox": "danger-full-access", "confirm_full_access": false}),
                "confirm_required",
            ));
        } else {
            cases.push((json!({"sandbox": "read-only"}), "sandbox_unavailable"));
        }
        for (fields, reason) in cases {
            let mut create = json!({"type":"create","request":MOUNT_ID});
            create
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            ws.send(Message::text(create.to_string())).await.unwrap();
            assert_eq!(
                next_frame(&mut ws).await,
                json!({"type":"rejected","reason":reason}),
                "{create}"
            );
            assert!(management.try_dispatch().is_none(), "{create}");
        }
        drop(ws);
        management.close();
        listener.shutdown().await;
        token
    });
    assert!(warned.is_empty(), "{warned:?}");
    mounted_warned_clean(&warned, &token);
}

/// The worst-case snapshot (two tasks, five 1024-byte folders made of characters JSON must
/// escape) is written through the real socket, and a near-limit command is read while one
/// over `MAX_MESSAGE` is refused (AC9, AC10).
#[test]
fn mounted_limits_fit_the_worst_case_snapshot_and_bound_commands() {
    let ((), warned) = real_time(|| async {
        let ui = tempfile::tempdir().unwrap();
        let (listener, management) = TaskServer::bind(ui.path().to_owned()).unwrap();
        let token = listener.url().split_once("#t=").unwrap().1.to_owned();
        let mut ws = connect_manage(listener.port(), &token).await.unwrap();
        receive(&mut ws, empty_snapshot()).await;
        let worst: Vec<String> = (0..crate::manager::MAX_RECENT_FOLDERS)
            .map(|i| {
                format!("/{i}{}", "\\\"".repeat(511))
                    .chars()
                    .take(1024)
                    .collect()
            })
            .collect();
        assert!(worst.iter().all(|f| f.len() == 1024));
        // The carrier's own task budget (32), above the native admission limit.
        let tasks: Vec<TaskStatus> = (0..32u64)
            .map(|n| TaskStatus {
                task: u64::MAX.into(),
                request: Some((u64::MAX - n).into()),
                phase: TaskPhase::FailedUnconfirmed,
            })
            .collect();
        // `MAX_MODELS` ids of `MAX_MODEL_BYTES`, each with the longest provider tag.
        let model = |i: usize| {
            let id = format!("agent/{i}{}", "x".repeat(crate::models::MAX_MODEL_BYTES));
            id[..crate::models::MAX_MODEL_BYTES].to_owned()
        };
        let extras: Vec<String> = (1..crate::models::MAX_MODELS).map(model).collect();
        let models = crate::models::Catalog::new(&model(0), &extras).unwrap();
        assert_eq!(models.len(), crate::models::MAX_MODELS);
        // The longest preferences object: a remembered model of `MAX_MODEL_BYTES` and every key set.
        let preferences = Preferences {
            language: Some(Language::Th),
            sandbox: Some(SafetyPreference::WorkspaceWrite),
            model: models.get(&model(7)).cloned(),
            theme: Some(crate::preferences::Theme::System),
            text_size: Some(crate::preferences::TextSize::L),
            notifications: Some(false),
            sidebar_collapsed: Some(false),
            model_reset: true,
            // `false` is the longer encoding.
            first_run: false,
            ask_commands: None,
        };
        // `MAX_BOTS` bots: the longest id, a 40-character name of 4-byte characters, the widest
        // emoji, a folder of JSON-escaped characters and a model of `MAX_MODEL_BYTES`.
        let bots: Vec<crate::bots::Bot> = (0..crate::bots::MAX_BOTS)
            .map(|i| crate::bots::Bot {
                id: format!("{i}{}", "a".repeat(crate::bots::MAX_BOT_ID_BYTES - 1)),
                name: "𝒜".repeat(crate::bots::MAX_BOT_NAME_CHARS),
                emoji: "🗂️".into(),
                folder: worst[0].clone(),
                model: Some(model(7)),
            })
            .collect();
        assert!(crate::bots::list_ok(&bots));
        let snapshot = TaskSnapshot {
            continue_failed: Vec::new(),
            tasks,
            failed: crate::admission::StartupFailures::Two([u64::MAX.into(), 3.into()]),
            recent_folders: worst.clone(),
            sandbox_choice: true,
            models,
            preferences: Some(preferences),
            preferences_revision: Some(u64::MAX.into()),
            bots: Some(bots.clone()),
            bots_revision: Some(u64::MAX.into()),
            // Longest wire values: maximal-width version parts and longest state/code pairs.
            setup_check: Some(SetupCheck {
                chela: ChelaCode::NoGrokLogin,
                version: ChelaVersion {
                    major: 9999,
                    minor: 9999,
                    patch: 9999,
                },
                config: ConfigCode::Changed,
                sign_in: SignInCode::NoProblemSeen,
                folder: FolderCode::NotWritable,
            }),
            allow_all_failed: Vec::new(),
            ask_available: None,
        };
        assert!(management.publish(snapshot));
        let frame = next_frame(&mut ws).await;
        assert_eq!(frame["recent_folders"], json!(worst));
        assert_eq!(frame["tasks"].as_array().unwrap().len(), 32);
        assert_eq!(frame["models"].as_array().unwrap().len(), 8);
        assert_eq!(frame["bots"].as_array().unwrap().len(), 6);
        assert_eq!(frame["bots"][5]["folder"], json!(worst[0]));
        assert_eq!(frame["models"][7]["provider"], "claude_code");
        assert_eq!(frame["default_model"], json!(model(0)));
        // The carrier shows a saved Safety choice only where this host offers one (macOS today).
        let sandbox = if crate::wire::SANDBOX_CHOICE {
            json!("workspace-write")
        } else {
            json!(null)
        };
        assert_eq!(
            frame["preferences"],
            json!({"language":"th","sandbox":sandbox,"model":model(7),"theme":"system","text_size":"l","notifications":false,"sidebar_collapsed":false,"model_reset":true,"first_run":false})
        );
        assert_eq!(
            frame["setup_check"],
            json!({
                "chela": {"state": "warn", "code": "no_grok_login", "version": {"major": 9999, "minor": 9999, "patch": 9999}},
                "config": {"state": "warn", "code": "changed"},
                "sign_in": {"state": "ok", "code": "no_problem_seen"},
                "folder": {"state": "fail", "code": "not_writable"}
            })
        );
        // The frame as sent (`frame` re-encodes the parsed JSON, which keeps its escaping).
        let size = frame.to_string().len();
        assert!(size > 25_000, "the frame really is large: {size}");
        assert!(size <= 32_768, "the frame fits MAX_WRITE_BUFFER: {size}");
        // 20000 bytes: read and answered (the folder text is over its own limit).
        let pad = 20_000
            - json!({"type":"create","request":MOUNT_ID,"folder":""})
                .to_string()
                .len();
        let near = json!({"type":"create","request":MOUNT_ID,"folder":"a".repeat(pad)}).to_string();
        assert_eq!(near.len(), 20_000);
        ws.send(Message::text(near)).await.unwrap();
        assert_eq!(
            next_frame(&mut ws).await,
            json!({"type":"rejected","reason":"folder_not_allowed"})
        );
        // 20481 bytes: the transport refuses the frame and the session ends.
        let over =
            json!({"type":"create","request":MOUNT_ID,"folder":"a".repeat(pad + 481)}).to_string();
        assert_eq!(over.len(), 20_481);
        let _ = ws.send(Message::text(over)).await;
        let frames = drain_frames(&mut ws).await;
        assert!(frames.iter().all(|f| f["type"] != "rejected"), "{frames:?}");
        assert!(management.try_dispatch().is_none());
        management.close();
        listener.shutdown().await;
    });
    // Only the oversize read is reported, as a fixed line.
    assert_eq!(
        warned,
        ["management socket receive failed: no receipt outstanding"]
    );
}

/// A launch folder the policy refuses (the home folder, an ancestor such as `/`) fails the start
/// with the fixed message before anything is spawned.
/// #469 B3: the host's launch env is read at every task start, so a key saved after launch
/// applies to the next task (a running chela keeps the env it started with).
#[cfg(unix)]
#[tokio::test]
async fn launch_env_is_read_at_every_prepare() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let reads = Arc::new(AtomicUsize::new(0));
    let counter = reads.clone();
    let dir = tempfile::tempdir().unwrap();
    let cwd = std::fs::canonicalize(dir.path()).unwrap();
    let config = Config {
        launch_env: Some(Arc::new(move |model: &str| {
            assert_eq!(model, "A", "the task's model is passed to the host");
            counter.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        })),
        ..fixture_config(&cwd, "A")
    };
    for expected in 1..=2 {
        let (startup, _pending) = prepare_driver(&config, &TaskStart::default(), None).unwrap();
        assert_eq!(reads.load(Ordering::SeqCst), expected);
        startup.owner.stop();
    }
}

#[test]
fn a_refused_launch_folder_fails_the_start_with_a_fixed_message() {
    let mut cwds = vec![std::path::PathBuf::from("/")];
    cwds.extend(std::env::home_dir());
    for cwd in cwds {
        let config = Config {
            cwd: cwd.clone(),
            ..fixture_config(Path::new("/unused"), "A")
        };
        let error = prepare_driver(&config, &TaskStart::default(), None)
            .err()
            .expect("refused");
        assert_eq!(
            error.to_string(),
            crate::folder::LAUNCH_FOLDER_REFUSED,
            "{cwd:?}"
        );
        // The CLI path refuses the same way.
        let error = super::prepare(config).err().expect("refused");
        assert_eq!(error.to_string(), crate::folder::LAUNCH_FOLDER_REFUSED);
    }
}

/// The whole promise of "ask before running commands", from the task's choice to what chela is
/// started with and what the window is told. The fake chela records its arguments.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_task_asks_only_through_the_flags_and_says_what_it_got() {
    const NOTICE: &str = "approval_channel_unavailable";
    for (ask, flags, asks, unmet) in [
        (
            AskCommands::On,
            "--approval-channel --approval-commands ask",
            true,
            false,
        ),
        (AskCommands::Unmet, "", false, true),
        (AskCommands::Off, "", false, false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let chela = dir.path().join("fake-chela");
        let argv = dir.path().join("argv");
        crate::test_script::write_script(
            &chela,
            &format!(
                "#!/bin/sh
if [ \"$1\" = doctor ]; then
  printf '%s\\n' '{{\"approval_channel\":{{\"available\":true,\"reason\":null}}}}'
  exit 1
fi
printf '%s' \"$*\" > '{argv}'
read -r auth
read -r probe
printf '%s\\n' '{{\"type\":\"process_start\",\"seq\":0,\"version\":\"1.50.0\"}}'
printf '%s\\n' '{{\"type\":\"input_ack\",\"input_id\":\"probe-0\",\"status\":\"rejected\",\"reason\":\"no_turn_running\"}}'
exec cat > /dev/null
",
                argv = argv.display(),
            ),
        );
        let config = Config {
            chela,
            ..fixture_config(dir.path(), "m")
        };
        let start = TaskStart {
            ask,
            ..TaskStart::default()
        };
        let (startup, pending) = prepare_driver(&config, &start, None).unwrap();
        let ready = pending.ready().await.unwrap();
        startup.check_ready(&ready).unwrap();
        let handle = startup.into_handle(ready);
        let token = auth::new_token().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = server::router(&handle, auth::Guard::new(token.clone(), port), None);
        let server = tokio::spawn(async move { axum::serve(listener, router).await });
        let driver = Driver(Some(handle));

        let args = std::fs::read_to_string(&argv).unwrap();
        assert_eq!(args.contains("--approval"), !flags.is_empty(), "{ask:?}");
        assert!(args.contains(flags), "{ask:?}: {args}");

        let mut ws = connect_path(port, &token, "/ws").await.unwrap();
        // A command the bridge refuses is answered after everything it sends on attach, so
        // the reply marks the end of those frames.
        ws.send(Message::text("not a command")).await.unwrap();
        let frames = timeout(LIMIT, async {
            let mut frames = Vec::new();
            while let Some(frame) = ws.next().await {
                let frame = frame.expect("fixture socket stayed connected");
                if !frame.is_text() {
                    continue;
                }
                let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if value["type"] == "error" {
                    return frames;
                }
                frames.push(value);
            }
            panic!("socket closed before the reply");
        })
        .await
        .expect("attach frames within deadline");
        let info = frames
            .iter()
            .find(|frame| frame["type"] == "task_info")
            .expect("task_info on attach");
        assert_eq!(info["ask_commands"] == json!(true), asks, "{ask:?}: {info}");
        assert_eq!(info["ask_unmet"] == json!(true), unmet, "{ask:?}: {info}");
        let told = frames.iter().any(|frame| frame["category"] == NOTICE);
        assert_eq!(told, !asks, "{ask:?}: {frames:?}");

        drop(ws);
        driver.stop().await;
        server.abort();
    }
}

/// A fake chela for an Allow all start: records its arguments (and every run of it), answers
/// with `first` and, when `first` is a `process_start`, then accepts the probe and sends `after`.
#[cfg(unix)]
fn allow_all_chela(dir: &Path, first: &str, after: &str) -> Config {
    let chela = dir.join("fake-chela");
    crate::test_script::write_script(
        &chela,
        &format!(
            "#!/bin/sh
[ \"$1\" = doctor ] && exit 2
printf '%s\\n' \"$*\" >> '{argv}'
read -r auth
read -r probe
printf '%s\\n' '{first}'
printf '%s\\n' '{{\"type\":\"input_ack\",\"input_id\":\"probe-0\",\"status\":\"rejected\",\"reason\":\"no_turn_running\"}}'
{after}
exec cat > /dev/null
",
            argv = dir.join("argv").display(),
        ),
    );
    Config {
        chela,
        ..fixture_config(dir, "m")
    }
}

#[cfg(unix)]
fn allow_all_start(ask: AskCommands) -> TaskStart {
    TaskStart {
        sandbox: Some(SandboxPreset::AllowAll),
        ask,
        ..TaskStart::default()
    }
}

/// Allow all from the start options to what chela is run with and what the window is told:
/// `--policy allow-all` with no sandbox and no approval flag even when asking was wished for,
/// no "cannot ask for approval" notice, and no warning about the rules it waives.
#[cfg(unix)]
#[tokio::test]
async fn an_allow_all_task_runs_with_the_policy_flag_and_says_so() {
    for ask in [AskCommands::Off, AskCommands::On, AskCommands::Unmet] {
        let dir = tempfile::tempdir().unwrap();
        let config = allow_all_chela(
            dir.path(),
            r#"{"type":"process_start","seq":0,"version":"1.64.0","policy":"allow-all","confinement_active":false}"#,
            // Sent once the test says a socket is attached: notes are not replayed to one.
            &format!(
                r#"read -r go < '{fifo}'
printf '%s\n' '{{"type":"error","fatal":false,"code":"policy_waived","message":"x"}}'
printf '%s\n' '{{"type":"error","fatal":false,"code":"something_else","message":"x"}}'"#,
                fifo = dir.path().join("go").display()
            ),
        );
        let fifo = dir.path().join("go");
        let made = std::process::Command::new("mkfifo").arg(&fifo).status();
        assert!(made.unwrap().success());
        let (startup, pending) = prepare_driver(&config, &allow_all_start(ask), None).unwrap();
        let ready = pending.ready().await.unwrap();
        startup.check_ready(&ready).unwrap();
        let handle = startup.into_handle(ready);
        let token = auth::new_token().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = server::router(&handle, auth::Guard::new(token.clone(), port), None);
        let server = tokio::spawn(async move { axum::serve(listener, router).await });
        let mut ws = connect_path(port, &token, "/ws").await.unwrap();
        // The two notes chela sends reach the socket as one warning (the unknown one).
        let mut go = Some(fifo);
        let frames = timeout(LIMIT, async {
            let mut frames = Vec::new();
            while let Some(frame) = ws.next().await {
                let frame = frame.expect("fixture socket stayed connected");
                if !frame.is_text() {
                    continue;
                }
                let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if value["type"] == "task_info"
                    && let Some(fifo) = go.take()
                {
                    // Opens once the script reads it, so off the runtime.
                    tokio::task::spawn_blocking(move || std::fs::write(fifo, "go\n"));
                }
                let last = value["category"] == "upstream_warning";
                frames.push(value);
                if last {
                    return frames;
                }
            }
            panic!("socket closed before the warning");
        })
        .await;
        let driver = Driver(Some(handle));

        let argv = std::fs::read_to_string(dir.path().join("argv")).unwrap();
        // One task run (`doctor` is not recorded by this chela).
        assert_eq!(argv.lines().count(), 1, "{argv}");
        assert!(argv.contains("--policy allow-all --cwd "), "{argv}");
        assert!(!argv.contains("--sandbox"), "{argv}");
        assert!(!argv.contains("--approval"), "{argv}");
        if let Ok(frames) = frames {
            let info = frames
                .iter()
                .find(|frame| frame["type"] == "task_info")
                .expect("task_info on attach");
            assert_eq!(info["sandbox"], "allow-all", "{info}");
            assert_eq!(info["confined"], false, "{info}");
            assert_ne!(info["ask_commands"], true, "{info}");
            assert_ne!(info["ask_unmet"], true, "{info}");
            let categories: Vec<_> = frames
                .iter()
                .filter_map(|f| f["category"].as_str())
                .collect();
            assert_eq!(categories, ["upstream_warning"], "{ask:?}");
        } else {
            panic!("no warning within the deadline: {ask:?}");
        }
        drop(ws);
        driver.stop().await;
        server.abort();
    }
}

/// An Allow all task never runs at another level: a chela without the flag, or one whose own
/// settings still confine it, is a failed start with a fixed message and a single run.
#[cfg(unix)]
#[tokio::test]
async fn an_allow_all_start_that_would_be_untrue_fails_with_a_fixed_message() {
    for (first, expected) in [
        (
            r#"{"type":"error","fatal":true,"code":"usage","message":"unrecognised argument: --policy"}"#,
            wire::ALLOW_ALL_REFUSED,
        ),
        (
            r#"{"type":"process_start","seq":0,"version":"1.50.0","policy":"allow-all","sandbox":"workspace-write"}"#,
            wire::ALLOW_ALL_NOT_APPLIED,
        ),
        (
            r#"{"type":"process_start","seq":0,"version":"1.50.0","policy":"headless"}"#,
            wire::ALLOW_ALL_NOT_APPLIED,
        ),
        (
            r#"{"type":"process_start","seq":0,"version":"1.63.0","policy":"allow-all","confinement_active":true}"#,
            wire::ALLOW_ALL_NOT_APPLIED,
        ),
        (
            r#"{"type":"process_start","seq":0,"version":"1.63.0"}"#,
            wire::ALLOW_ALL_UNCONFIRMED,
        ),
        (
            r#"{"type":"process_start","seq":0,"version":"1.64.0","policy":"allow-all","confinement_active":false}
{"type":"error","seq":1,"code":"sandbox_confinement_downgraded","fatal":false,"message":"x"}"#,
            wire::ALLOW_ALL_NOT_APPLIED,
        ),
        (
            r#"{"type":"process_start","seq":0,"version":"1.64.0","policy":"allow-all","confinement_active":false}
{"type":"error","seq":1,"code":"sandbox_unavailable","fatal":false,"message":"x"}"#,
            wire::ALLOW_ALL_NOT_APPLIED,
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let config = allow_all_chela(dir.path(), first, "");
        let (startup, pending) =
            prepare_driver(&config, &allow_all_start(AskCommands::Off), None).unwrap();
        let error = timeout(LIMIT, pending.ready())
            .await
            .unwrap()
            .err()
            .expect("refused");
        assert_eq!(error.to_string(), expected);
        startup.stop().await;
        let argv = std::fs::read_to_string(dir.path().join("argv")).unwrap();
        assert_eq!(argv.lines().count(), 1, "{argv}");
    }
}
