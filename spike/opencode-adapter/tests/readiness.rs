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
            "#!/bin/sh\nread -r init\nread -r probe\ncase \"$probe\" in *'\"id\":\"probe-0\"'*) ;; *) exit 2 ;; esac\nprintf '%b\\n' '{output}'\nread -r answer\nprintf '%s\\n' \"$answer\"\n"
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
async fn auto_denial_ack_correlated() {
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
    let ack = serde_json::json!({"type":"input_ack","input_id":answer["id"],"status":"accepted"});
    map.apply(&ack, &tx, &mut wire.input).await.unwrap();
    let confirmed = rx.try_recv().unwrap();
    assert_eq!(confirmed["data"]["requestID"], "exact-id");
    assert_eq!(confirmed["data"]["status"], "confirmed");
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
async fn expiry_emits_replied() {
    use opencode_adapter::map::{Map, ReplyError};
    use serde_json::json;
    let ack = r#"{"type":"input_ack","input_id":"probe-0","status":"accepted"}"#;
    let mut wire = run(&format!("{START}\n{ack}")).await.unwrap();
    tokio::time::pause();
    let mut map = Map::default();
    let (tx, mut rx) = tokio::sync::broadcast::channel(4);
    map.on_event(&json!({"type":"approval_request","id":"expire-me","action_hash":"bound","action":"visible"}), &tx);
    assert_eq!(rx.try_recv().unwrap()["type"], "permission.asked");
    tokio::time::advance(std::time::Duration::from_secs(600)).await;
    assert_eq!(
        map.reply("expire-me", "once").unwrap_err(),
        ReplyError::Expired
    );
    map.expire(&tx, &mut wire.input).await.unwrap();
    let event = rx.try_recv().unwrap();
    assert_eq!(event["type"], "permission.replied");
    assert_eq!(event["data"]["requestID"], "expire-me");
    assert_eq!(event["data"]["status"], "expired_denied");
    tokio::time::advance(std::time::Duration::from_secs(600)).await;
    map.expire(&tx, &mut wire.input).await.unwrap();
    assert_eq!(rx.try_recv().unwrap()["data"]["status"], "unconfirmed");
    let answer = wire.events.next_event().await.unwrap();
    assert_eq!(answer["type"], "approval_answer");
    assert_eq!(answer["request_id"], "expire-me");
    assert_eq!(answer["action_hash"], "bound");
    assert_eq!(answer["decision"], "deny");
    assert!(answer["mac"].is_string());
}

#[tokio::test]
async fn invalid_json_keeps_raw() {
    let mut wire = run(&format!(
        "{START}\n{}\nnot-json",
        r#"{"type":"input_ack","input_id":"probe-0","status":"accepted"}"#
    ))
    .await
    .unwrap();
    let event = wire.events.next_event().await.unwrap();
    assert_eq!(event["raw"], "not-json");
    assert_eq!(event["type"], "invalid_json");
    assert!(event["error"].is_string());
}

#[tokio::test]
async fn read_error_surfaces() {
    let mut wire = run(&format!(
        "{START}\n{}\n\\377",
        r#"{"type":"input_ack","input_id":"probe-0","status":"accepted"}"#
    ))
    .await
    .unwrap();
    let event = wire.events.next_event().await.unwrap();
    assert_eq!(event["type"], "process_end");
    assert!(
        event["reason"]
            .as_str()
            .unwrap()
            .starts_with("chela stdout read error:"),
        "{event}"
    );
}

#[tokio::test]
async fn readiness_timeout_exits() {
    let err = run(START).await.err().unwrap().to_string();
    assert!(err.contains("timed out"));
}
