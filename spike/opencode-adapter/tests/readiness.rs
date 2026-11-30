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
async fn blind_approval_auto_denied() {
    let blind = r#"{"type":"approval_request","id":"exact-id","action_hash":"exact-hash","action_display":" "}"#;
    let ack = r#"{"type":"input_ack","input_id":"probe-0","status":"accepted"}"#;
    let mut wire = run(&format!("{START}\n{blind}\n{ack}")).await.unwrap();
    let event = wire.events.next_event().await.unwrap();
    let (tx, mut rx) = tokio::sync::broadcast::channel(2);
    let mut map = opencode_adapter::map::Map::default();
    map.apply(&event, &tx, &mut wire.input).await.unwrap();
    assert_eq!(rx.try_recv().unwrap()["type"], "session.execution.failed");
    assert!(map.pending().is_empty());
    let answer = wire.events.next_event().await.unwrap();
    assert_eq!(answer["type"], "approval_answer");
    assert_eq!(answer["request_id"], "exact-id");
    assert_eq!(answer["action_hash"], "exact-hash");
    assert_eq!(answer["decision"], "deny");
    assert!(answer["mac"].is_string());
    let closed = wire.events.next_event().await.unwrap();
    assert_eq!(closed["type"], "process_end");
    assert!(wire.events.next_event().await.is_none());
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
