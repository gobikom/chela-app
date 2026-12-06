//! The production driver and serving owners, with two routers nested only in this fixture.
use super::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{io, os::unix::fs::PermissionsExt, path::Path};
use tokio::time::timeout;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error, Message, client::IntoClientRequest},
};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
const LIMIT: Duration = Duration::from_secs(10);

async fn child(dir: &Path, label: &str, guard: auth::Guard) -> (Driver, axum::Router, u32) {
    // Write then rename: the executable never has a writable handle when made visible.
    let source = dir.join("fixture.tmp");
    let executable = dir.join("fixture");
    // The launch cwd is sent in the protocol, not set on the process. Use the
    // fixture executable's own directory for its private files.
    std::fs::write(&source, format!(r#"#!/bin/sh
cd "${{0%/*}}" || exit 1
read -r init
read -r probe
printf '%s\n' "$$" > pid
printf '%s\n' '{{"type":"process_start","seq":0,"version":"1.49.1"}}'
printf '%s\n' '{{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}}'
while IFS= read -r command; do
    printf '%s\n' "$command" >> received
    printf '%s\n' '{{"type":"turn_start"}}' '{{"type":"message","text":"reply-{label}"}}' '{{"type":"turn_end","stop_reason":"done"}}'
done
"#)).unwrap();
    std::fs::set_permissions(&source, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::rename(&source, &executable).unwrap();
    let config = Config {
        chela: executable,
        cwd: dir.to_owned(),
        model: "fixture".into(),
        port: 0,
        ui_dir: None,
    };
    let (startup, pending) = prepare_driver(&config).unwrap();
    let ready = pending.ready().await.unwrap();
    startup.check_ready(&ready).unwrap();
    let handle = startup.into_handle(ready);
    let router = server::router(&handle, guard, None);
    let driver = Driver(Some(handle));
    let pid = std::fs::read_to_string(dir.join("pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    (driver, router, pid)
}

async fn connect(port: u16, token: &str, task: &str) -> Result<Socket> {
    let mut request = format!("ws://127.0.0.1:{port}/{task}/ws").into_client_request()?;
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

async fn exercise_shared_listener(lose_listener_on_a_stop: bool) -> Result<()> {
    let (a_dir, b_dir) = (tempfile::tempdir()?, tempfile::tempdir()?);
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
