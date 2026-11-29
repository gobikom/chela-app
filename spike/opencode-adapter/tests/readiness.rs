use opencode_adapter::wire;
use std::{os::unix::fs::PermissionsExt, path::Path};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

async fn run(output: &str) -> Result<wire::Wire> {
    let dir = tempfile::tempdir()?;
    let child = dir.path().join("fake-chela");
    std::fs::write(
        &child,
        format!(
            "#!/bin/sh\nread -r init\nread -r probe\ncase \"$probe\" in *'\"id\":\"probe-0\"'*) ;; *) exit 2 ;; esac\nprintf '%s\\n' '{output}'\nexec sleep 30\n"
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
    let _ = wire.events;
    wire.child.kill().await.unwrap();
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
    assert!(
        run(&format!("{START}\n{}", r#"{"type":"input_rejected"}"#))
            .await
            .err()
            .unwrap()
            .to_string()
            .contains("rejected")
    );
}

#[tokio::test]
async fn readiness_timeout_exits() {
    assert!(
        run(START)
            .await
            .err()
            .unwrap()
            .to_string()
            .contains("timed out")
    );
}
