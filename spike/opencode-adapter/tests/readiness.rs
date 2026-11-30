use opencode_adapter::wire;
use std::{os::unix::fs::PermissionsExt, path::Path};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

async fn run(output: &str) -> Result<wire::Wire> {
    static SPAWN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = SPAWN.lock().await;
    let dir = tempfile::tempdir()?;
    let child = dir.path().join("fake-chela");
    std::fs::write(
        &child,
        format!(
            "#!/bin/sh\nread -r init\nread -r probe\ncase \"$probe\" in *'\"id\":\"probe-0\"'*) ;; *) exit 2 ;; esac\nprintf '%s\\n' '{output}'\nread -r answer\nprintf '%s\\n' \"$answer\"\n"
        ),
    )?;
    std::fs::set_permissions(&child, std::fs::Permissions::from_mode(0o700))?;
    wire::start(&child, Path::new("/tmp")).await
}

const START: &str = r#"{"type":"process_start","seq":0}"#;

#[tokio::test]
async fn readiness_probe_ack_ready() {
    let mut wire = run(&format!("{START}\n{}",r#"{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}"#)).await.unwrap();
    assert_eq!(wire.start["seq"], 0);
    wire.input
        .send("interrupt", None, serde_json::json!({}))
        .await
        .unwrap();
    assert_eq!(wire.events.next_event().await.unwrap()["type"], "interrupt");
}

#[tokio::test]
async fn readiness_rejected_other_reason_fails() {
    for reason in [
        None,
        Some("bad_mac"),
        Some("replay"),
        Some("stale_attach"),
        Some("malformed"),
    ] {
        let ack = serde_json::json!({"type":"input_ack","input_id":"probe-0","status":"rejected","reason":reason});
        let err = run(&format!("{START}\n{ack}"))
            .await
            .err()
            .unwrap()
            .to_string();
        assert!(err.ends_with(reason.unwrap_or("missing reason")));
    }
}

#[tokio::test]
async fn relay_outcomes() {
    use opencode_adapter::map::{Frame, Map};
    use serde_json::json;
    let ready = r#"{"type":"input_ack","input_id":"probe-0","status":"accepted"}"#;
    for (status, reason, expected) in [
        ("accepted", "", None),
        ("rejected", "queue_full", Some("rejected")),
        ("rejected", "unknown_request", Some("unknown_request")),
        ("", "", Some("child_exit")),
        ("", "", Some("write_error")),
    ] {
        let mut wire = run(&format!("{START}\n{ready}")).await.unwrap();
        let (tx, mut rx) = tokio::sync::broadcast::channel(8);
        let mut map = Map::default();
        map.on_event(&json!({"type":"turn_start"}), &tx);
        while rx.try_recv().is_ok() {}
        if expected == Some("write_error") {
            wire.child.kill().await.unwrap();
        }
        let frame = Frame::Prompt {
            inbox: "inbox-1".into(),
        };
        let write = map
            .send(frame, json!({"text":"test"}), &tx, &mut wire.input)
            .await;
        let id = if write.is_ok() {
            assert!(rx.try_recv().is_err(), "write is not an outcome");
            wire.events.next_event().await.unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned()
        } else {
            assert_eq!(expected, Some("write_error"));
            "relay-3".into()
        };
        let ack = json!({"type":"input_ack","input_id":id,"status":status,"reason":reason});
        let end = json!({"type":"process_end"});
        if !status.is_empty() {
            map.on_event(&ack, &tx);
            assert!(map.active && !map.gone);
        } else if write.is_ok() {
            map.on_event(&end, &tx);
        }
        map.on_event(&ack, &tx);
        map.on_event(&end, &tx);
        let mut events =
            std::iter::from_fn(|| rx.try_recv().ok()).filter(|v| v["data"]["inputID"] == id);
        let outcome = events.next().unwrap();
        assert_eq!(outcome["data"]["error"], json!(expected));
        if expected.is_some() {
            assert_eq!(outcome["type"], "session.inbox.cancelled");
            assert_eq!(outcome["data"]["inboxID"], "inbox-1");
        }
        assert!(events.next().is_none());
    }
}

#[tokio::test]
async fn readiness_startup_failed_exits() {
    let response = format!(
        "{START}\n{}\n{}",
        r#"{"type":"error","code":"provider_auth"}"#,
        r#"{"type":"process_end","reason":"startup_failed"}"#
    );
    let err = run(&response).await.err().unwrap().to_string();
    assert!(err.contains("startup_failed") && err.contains("provider_auth"));
}

#[tokio::test]
async fn readiness_input_rejected_exits() {
    let output = format!("{START}\n{}", r#"{"type":"input_rejected"}"#);
    let err = run(&output).await.err().unwrap().to_string();
    assert!(err.contains("rejected"));
}

#[tokio::test]
async fn readiness_timeout_exits() {
    let err = run(START).await.err().unwrap().to_string();
    assert!(err.contains("timed out"));
}
