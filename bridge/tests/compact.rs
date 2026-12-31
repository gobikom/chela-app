//! Page socket to signed child stdin and back for manual compaction.
#![cfg(unix)]
mod support;

use serde_json::{Value, json};
use support::{RECORD, Ws, ask, attach_when_free, next, next_any, rig, rig_with_start, send};

const START: &str = r#"{"type":"process_start","seq":0,"version":"1.50.0","commands":["compact"]}"#;

async fn info(socket: &mut Ws) -> Value {
    loop {
        let frame = next_any(socket).await;
        if frame["type"] == "task_info" {
            return frame;
        }
    }
}

#[tokio::test]
async fn unsupported_child_is_not_sent_a_command() {
    let rig = rig(RECORD).await;
    let mut ws = rig.connect().await;
    assert!(info(&mut ws).await.get("can_compact").is_none());
    assert_eq!(
        ask(&mut ws, r#"{"type":"compact","request":"r"}"#).await,
        json!({"type":"compact_result","request":"r","code":"unavailable"})
    );
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    assert_eq!(rig.recorded_count(1).await[0]["type"], "prompt");
}

#[tokio::test]
async fn manual_compaction_is_signed_reconnectable_and_does_not_start_a_turn() {
    let rig = rig_with_start(
        r#"
        read -r compact
        printf '%s\n' "$compact" >> "$REC"
        id=$(printf '%s' "$compact" | sed 's/.*"id":"\([^"]*\)".*/\1/')
        printf '{"type":"input_ack","input_id":"%s","status":"accepted"}\n' "$id"
        read -r interrupt
        printf '%s\n' "$interrupt" >> "$REC"
        printf '%s\n' \
          '{"type":"compact","before_tokens":87,"after_tokens":15,"summary":"PRIVATE"}' \
          '{"type":"command_reply","command":"compact","code":"ok","lines":["PRIVATE"]}'
        cat >> "$REC"
    "#,
        START,
    )
    .await;
    let mut ws = rig.connect().await;
    let first = info(&mut ws).await;
    assert_eq!(first["can_compact"], true);
    assert!(first.get("compact_request").is_none());
    send(&mut ws, r#"{"type":"compact","request":"page-r"}"#).await;
    assert_eq!(info(&mut ws).await["compact_request"], "page-r");
    send(&mut ws, r#"{"type":"compact","request":"page-r"}"#).await; // duplicate of the pending operation
    assert_eq!(
        ask(&mut ws, r#"{"type":"compact","request":"second"}"#).await,
        json!({"type":"compact_result","request":"second","code":"busy"})
    );
    let recorded = rig.recorded_count(1).await;
    let mut signed = recorded[0].clone();
    let map = signed.as_object_mut().unwrap();
    assert_eq!(map.remove("epoch"), Some(json!(0)));
    assert_eq!(map.remove("n"), Some(json!(2))); // after the readiness probe
    assert!(
        map.remove("mac")
            .unwrap()
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(
        map.remove("id")
            .unwrap()
            .as_str()
            .unwrap()
            .starts_with("bridge-compact-")
    );
    assert_eq!(signed, json!({"type":"command","name":"compact","args":""}));

    drop(ws);
    let mut ws = attach_when_free(&rig).await;
    assert_eq!(info(&mut ws).await["compact_request"], "page-r");
    send(&mut ws, r#"{"type":"prompt","text":"after"}"#).await;
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"compact_result","request":"page-r","code":"done","before":87,"after":15})
    );
    let recorded = rig.recorded_count(3).await;
    assert_eq!(recorded[1]["type"], "interrupt");
    assert_eq!(recorded[2]["text"], "after");
    drop(ws);
    assert!(
        info(&mut attach_when_free(&rig).await)
            .await
            .get("compact_request")
            .is_none()
    );
}

#[tokio::test]
async fn an_owed_prompt_and_an_open_turn_each_refuse_compact() {
    let rig = rig_with_start(
        r#"
        read -r prompt
        printf '%s\n' "$prompt" >> "$REC"
        read -r interrupt
        printf '%s\n' "$interrupt" >> "$REC"
        printf '%s\n' '{"type":"turn_start"}'
        cat >> "$REC"
    "#,
        START,
    )
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"compact","request":"owed"}"#).await,
        json!({"type":"compact_result","request":"owed","code":"busy"})
    );
    assert_eq!(
        ask(&mut ws, r#"{"type":"interrupt"}"#).await,
        json!({"type":"turn_started"})
    );
    assert_eq!(
        ask(&mut ws, r#"{"type":"compact","request":"open"}"#).await,
        json!({"type":"compact_result","request":"open","code":"busy"})
    );
    send(&mut ws, r#"{"type":"prompt","text":"barrier"}"#).await;
    let recorded = rig.recorded_count(3).await;
    assert_eq!(recorded[0]["text"], "control");
    assert_eq!(recorded[1]["type"], "interrupt");
    assert_eq!(recorded[2]["text"], "barrier");
}
