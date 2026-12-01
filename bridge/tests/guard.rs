//! B1-B4, B18: every rejected upgrade leaves chela's stdin untouched.
mod support;
use support::{RECORD, ask, err, rig, send, status};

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
    let local = rig
        .connect_with("/ws", &[("host", &host), ("origin", &origin)])
        .await;
    assert!(local.is_ok(), "the bridge's own localhost origin must pass");
    drop(local);
    // Positive control: a valid session writes exactly one frame, so the rejects wrote none.
    let mut ws = rig.connect().await;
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
    for _ in 0..50 {
        if let Ok(ws) = rig.connect_with("/ws", &[]).await {
            again = Some(ws);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(again.is_some(), "slot was never released");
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
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("non-loopback"));
}
