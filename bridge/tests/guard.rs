//! B1-B4, B18: every rejected upgrade leaves chela's stdin untouched.
#![cfg(unix)]
mod support;
use support::{RECORD, ask, err, get, next, rig, rig_full, send, status};

#[tokio::test]
async fn b1_b2_b3_rejected_upgrades_write_nothing() {
    let rig = rig(RECORD).await;
    let (p, t) = (rig.port, rig.token.clone());
    let wrong_host = format!("evil.test:{p}");
    let query = format!("/ws?token={t}&t={t}");
    type Case<'a> = (&'a str, &'a [(&'a str, &'a str)], u16);
    let cases: [Case; 11] = [
        ("/ws", &[("sec-websocket-protocol", "")], 401), // B1 no token
        ("/ws", &[("sec-websocket-protocol", "chela.v1.wrong")], 401),
        ("/ws", &[("sec-websocket-protocol", "other.v1.x")], 401),
        (&query, &[("sec-websocket-protocol", "")], 401), // token only in the query
        ("/ws", &[("host", &wrong_host)], 421),           // B2 DNS rebinding
        ("/ws", &[("host", "127.0.0.1")], 421),           // no port
        ("/ws", &[("host", "localhost.evil.test:1")], 421),
        ("/ws", &[("origin", "")], 403), // B3 absent Origin
        ("/ws", &[("origin", "null")], 403),
        ("/ws", &[("origin", "http://evil.test")], 403),
        ("/ws", &[("origin", "https://127.0.0.1:1")], 403), // wrong scheme and port
    ];
    for (path, over, want) in cases {
        assert_eq!(
            status(rig.connect_with(path, over).await),
            want,
            "{path} {over:?}"
        );
    }
    let (host, origin) = (format!("localhost:{p}"), format!("http://localhost:{p}"));
    // Keep the accepted localhost session for the positive control. The server
    // releases a dropped connection's controller slot asynchronously (B4).
    let mut ws = rig
        .connect_with("/ws", &[("host", &host), ("origin", &origin)])
        .await
        .expect("the bridge's own localhost origin must pass");
    // Positive control: a valid session writes exactly one frame, so the rejects wrote none.
    for bad in [r#"{"type":"nope"}"#, r#"{"type":"prompt","text":"  "}"#] {
        assert_eq!(ask(&mut ws, bad).await, err("bad_command")); // B5, B6 over the wire
    }
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    let frames = rig.recorded_count(1).await;
    // The one frame must be the control prompt itself: a rejected upgrade that wrote
    // something would otherwise satisfy the count and pass.
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(
        (&frames[0]["type"], &frames[0]["text"]),
        (&"prompt".into(), &"control".into())
    );
}

#[tokio::test]
async fn b4_a_second_controller_is_409_until_the_first_leaves() {
    let rig = rig(RECORD).await;
    let first = rig.connect().await;
    assert_eq!(status(rig.connect_with("/ws", &[]).await), 409);
    drop(first);
    let mut again = None;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        if let Ok(ws) = rig.connect_with("/ws", &[]).await {
            again = Some(ws);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(again.is_some(), "slot was never released within 10 s");
}

#[test]
fn b18_only_loopback_may_be_bound() {
    use chela_bridge::server::bind;
    // `::1` and `127.0.0.2` are loopback but the Host/Origin guard names 127.0.0.1 only.
    for addr in ["0.0.0.0", "::", "::1", "127.0.0.2", "not-an-ip"] {
        assert!(bind(addr, 0).is_err(), "{addr}");
    }
    assert!(bind("127.0.0.1", 0).is_ok());
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_chela-bridge"))
        .args([
            "--bind",
            "0.0.0.0",
            "--model",
            "m1",
            "--chela",
            "/nonexistent",
            // stdout is piped here, so the launch-URL check would fire first; the
            // bind refusal comes before the file is ever created.
            "--url-file",
            "/nonexistent-dir/launch.url",
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("non-loopback"));
}

/// B6 and B7: the Host rule covers every route, not just `/ws`.
#[tokio::test]
async fn healthz_and_static_files_need_the_loopback_host() {
    let ui = tempfile::tempdir().unwrap();
    std::fs::write(ui.path().join("index.html"), "<h1>ui</h1>").unwrap();
    let rig = rig_full(
        RECORD,
        chela_bridge::wire::WRITE_TIMEOUT,
        Some(ui.path().into()),
    )
    .await;
    let p = rig.port;
    for path in ["/healthz", "/index.html"] {
        for bad in [
            format!("evil.test:{p}"),
            "127.0.0.1".to_owned(),
            String::new(),
        ] {
            assert_eq!(get(p, path, &bad).await.0, 421, "{path} host={bad:?}");
        }
        for good in [format!("127.0.0.1:{p}"), format!("localhost:{p}")] {
            assert_eq!(get(p, path, &good).await.0, 200, "{path} host={good}");
        }
    }
    let host = format!("127.0.0.1:{p}");
    assert_eq!(get(p, "/healthz", &host).await, (200, "ok".to_owned()));
    assert_eq!(get(p, "/index.html", &host).await.1, "<h1>ui</h1>");
}

/// B8: a stopped agent is not healthy.
#[tokio::test]
async fn healthz_is_503_after_agent_stopped() {
    let rig =
        rig("read -r go; printf '%s\\n' '{\"type\":\"process_end\",\"reason\":\"x\"}'; sleep 30")
            .await;
    let host = format!("127.0.0.1:{}", rig.port);
    assert_eq!(
        get(rig.port, "/healthz", &host).await,
        (200, "ok".to_owned())
    );
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    loop {
        if next(&mut ws).await["type"] == "agent_stopped" {
            break;
        }
    }
    assert_eq!(
        get(rig.port, "/healthz", &host).await,
        (503, "stopped".to_owned())
    );
}
