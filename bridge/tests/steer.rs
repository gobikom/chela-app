//! Page socket to signed child stdin and back for reply-only steering.
#![cfg(unix)]
mod support;

use serde_json::{Value, json};
use std::time::Duration;
use support::{
    PROCESS_START, Rig, Ws, ask, attach_when_free, frame_until, next, rig_with_start, send,
};
#[cfg(target_os = "macos")]
use support::{next_any, rig_with_safety_start};
use tokio::time::Instant;

const START: &str =
    r#"{"type":"process_start","seq":0,"version":"1.65.0","steer":true,"steer_outcomes":true}"#;
#[cfg(target_os = "macos")]
const SAFETY_START: &str = r#"{"type":"process_start","seq":0,"version":"1.65.0","steer":true,"steer_outcomes":true,"sandbox":"workspace-write","policy":"headless","confinement_active":true}"#;

const HELPERS: &str = r#"
    gate() {
        while [ ! -f "$REC.$1" ]; do sleep 0.02; done
    }
    record() {
        IFS= read -r line || exit 0
        printf '%s\n' "$line" >> "$REC"
        id=$(printf '%s' "$line" | sed 's/.*"id":"\([^"]*\)".*/\1/')
    }
"#;

async fn capable(body: &str) -> Rig {
    rig_with_start(&format!("{HELPERS}\n{body}"), START).await
}

async fn info(socket: &mut Ws) -> Value {
    frame_until(socket, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "task_info"
    })
    .await
    .expect("task_info was not sent")
}

fn result(request: &str, code: &str) -> Value {
    json!({"type":"steer_result","request":request,"code":code})
}

fn steer(request: &str, text: &str) -> String {
    json!({"type":"steer","request":request,"text":text}).to_string()
}

#[tokio::test]
async fn a_child_without_both_steer_facts_is_never_sent_a_steer() {
    for start in [
        PROCESS_START,
        r#"{"type":"process_start","seq":0,"version":"1.65.0","steer":true}"#,
        r#"{"type":"process_start","seq":0,"version":"1.65.0","steer_outcomes":true}"#,
    ] {
        let rig = rig_with_start(
            r#"
            read -r prompt
            printf '%s\n' "$prompt" >> "$REC"
            cat >> "$REC"
            "#,
            start,
        )
        .await;
        let mut ws = rig.connect().await;
        assert!(info(&mut ws).await.get("can_steer").is_none(), "{start}");
        assert_eq!(
            ask(&mut ws, &steer("r1", "only now")).await,
            result("r1", "returned")
        );
        send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
        let recorded = rig.recorded_count(1).await;
        assert_eq!(recorded.len(), 1, "{recorded:?}");
        assert_eq!(recorded[0]["type"], "prompt");
        assert_eq!(recorded[0]["text"], "control");
    }
}

#[tokio::test]
async fn a_steer_is_signed_only_while_a_reply_runs_and_settles_once_on_applied() {
    let rig = capable(
        r#"
        record
        printf '%s\n' '{"type":"turn_start"}'
        record
        printf '{"type":"input_ack","input_id":"%s","status":"accepted"}\n' "$id"
        gate applied
        printf '{"type":"steer_applied","input_ids":["%s"]}\n' "$id"
        printf '{"type":"input_ack","input_id":"%s","status":"rejected","reason":"not_delivered"}\n' "$id"
        gate end
        printf '%s\n' '{"type":"turn_end","stop_reason":"done"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    let first = info(&mut ws).await;
    assert_eq!(first["can_steer"], true);
    assert!(first.get("steer_request").is_none());
    assert!(first.get("steer_result").is_none());

    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"start"}"#).await["type"],
        "turn_started"
    );
    send(&mut ws, &steer("r1", "only now")).await;
    let pending = info(&mut ws).await;
    assert_eq!(pending["steer_request"], "r1");
    assert!(pending.get("steer_result").is_none());

    let recorded = rig.recorded_count(2).await;
    let mut signed = recorded[1].clone();
    let map = signed.as_object_mut().unwrap();
    assert_eq!(map.remove("epoch"), Some(json!(0)));
    assert_eq!(map.remove("n"), Some(json!(3))); // after the readiness probe and the prompt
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
            .starts_with("bridge-steer-")
    );
    assert_eq!(
        signed,
        json!({"type":"steer","text":"only now","only_this_reply":true})
    );

    // A second steer while one is outstanding is returned without a write.
    assert_eq!(
        ask(&mut ws, &steer("r2", "second")).await,
        result("r2", "returned")
    );
    assert_eq!(rig.recorded().len(), 2);

    rig.release("applied");
    assert_eq!(next(&mut ws).await, result("r1", "applied"));
    rig.release("end");
    // The late rejection after the applied receipt is not a second result.
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"done"})
    );

    drop(ws);
    let mut ws = attach_when_free(&rig).await;
    let snapshot = info(&mut ws).await;
    assert!(snapshot.get("steer_request").is_none());
    assert_eq!(
        snapshot["steer_result"],
        json!({"request":"r1","code":"applied"})
    );
}

#[tokio::test]
async fn a_rejected_ack_returns_an_outstanding_steer_once() {
    let rig = capable(
        r#"
        record
        printf '%s\n' '{"type":"turn_start"}'
        record
        printf '{"type":"input_ack","input_id":"%s","status":"accepted"}\n' "$id"
        gate reject
        printf '{"type":"input_ack","input_id":"%s","status":"rejected","reason":"not_delivered"}\n' "$id"
        gate end
        printf '%s\n' '{"type":"turn_end","stop_reason":"done"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"start"}"#).await["type"],
        "turn_started"
    );
    send(&mut ws, &steer("r1", "only now")).await;
    assert_eq!(info(&mut ws).await["steer_request"], "r1");
    rig.release("reject");
    assert_eq!(next(&mut ws).await, result("r1", "returned"));
    rig.release("end");
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"done"})
    );
}

#[tokio::test]
async fn a_turn_ending_with_an_open_steer_returns_it_without_blocking_the_queue() {
    let rig = capable(
        r#"
        record
        printf '%s\n' '{"type":"turn_start"}'
        record
        printf '{"type":"input_ack","input_id":"%s","status":"accepted"}\n' "$id"
        gate end
        printf '%s\n' '{"type":"turn_end","stop_reason":"done"}'
        record
        printf '%s\n' '{"type":"turn_start"}' '{"type":"turn_end","stop_reason":"done"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"start"}"#).await["type"],
        "turn_started"
    );
    send(&mut ws, &steer("r1", "only now")).await;
    assert_eq!(info(&mut ws).await["steer_request"], "r1");
    rig.release("end");
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"done"})
    );
    assert_eq!(next(&mut ws).await, result("r1", "returned"));
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"done"})
    );
    let recorded = rig.recorded_count(3).await;
    assert_eq!(recorded.len(), 3);
    assert_eq!(recorded[2]["type"], "prompt");
    assert_eq!(recorded[2]["text"], "control");
}

#[tokio::test]
async fn a_stop_for_the_reply_refuses_a_steer_without_a_write() {
    let rig = capable(
        r#"
        record
        printf '%s\n' '{"type":"turn_start"}'
        record
        gate end
        printf '%s\n' '{"type":"turn_end","stop_reason":"interrupted"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"start"}"#).await["type"],
        "turn_started"
    );
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["type"], "interrupt");
    assert_eq!(
        ask(&mut ws, &steer("r1", "only now")).await,
        result("r1", "returned")
    );
    assert_eq!(rig.recorded().len(), 2);
    rig.release("end");
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"interrupted"})
    );
}

#[tokio::test]
async fn blank_text_and_an_uncheckable_limit_are_returned_without_a_write() {
    let rig = capable(
        r#"
        record
        printf '%s\n' '{"type":"turn_start"}'
        gate end
        printf '%s\n' '{"type":"turn_end","stop_reason":"done"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"start"}"#).await["type"],
        "turn_started"
    );
    assert_eq!(
        ask(&mut ws, &steer("blank", "   ")).await,
        result("blank", "returned")
    );
    let limited = json!({
        "type":"steer",
        "request":"limited",
        "text":"only now",
        "limit":{"sandbox":"workspace-write","ask":false}
    });
    assert_eq!(
        ask(&mut ws, &limited.to_string()).await,
        result("limited", "returned")
    );
    assert_eq!(rig.recorded_count(1).await.len(), 1);
    rig.release("end");
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"done"})
    );
}

#[tokio::test]
async fn a_process_end_settles_an_outstanding_steer_as_returned_before_stopping() {
    let rig = capable(
        r#"
        record
        printf '%s\n' '{"type":"turn_start"}'
        record
        printf '{"type":"input_ack","input_id":"%s","status":"accepted"}\n' "$id"
        gate exit
        printf '%s\n' '{"type":"process_end"}'
        exit 0
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"start"}"#).await["type"],
        "turn_started"
    );
    send(&mut ws, &steer("r1", "only now")).await;
    assert_eq!(info(&mut ws).await["steer_request"], "r1");
    rig.release("exit");
    assert_eq!(next(&mut ws).await, result("r1", "returned"));
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"agent_stopped","reason":"chela_ended"})
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_limit_stricter_than_the_running_safety_level_is_returned_and_an_equal_limit_is_written()
{
    let rig = rig_with_safety_start(
        &format!(
            "{HELPERS}\n{}",
            r#"
        record
        printf '%s\n' '{"type":"turn_start"}'
        record
        printf '{"type":"input_ack","input_id":"%s","status":"accepted"}\n' "$id"
        gate end
        printf '%s\n' '{"type":"turn_end","stop_reason":"done"}'
        cat >> "$REC"
        "#
        ),
        SAFETY_START,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    let safety = next_any(&mut ws).await;
    assert_eq!(safety["type"], "safety");
    assert_eq!(safety["changeable"], true);
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"start"}"#).await["type"],
        "turn_started"
    );
    let stricter = json!({
        "type": "steer",
        "request": "stricter",
        "text": "only now",
        "limit": {"sandbox": "read-only", "ask": false}
    });
    assert_eq!(
        ask(&mut ws, &stricter.to_string()).await,
        result("stricter", "returned")
    );
    let equal = json!({
        "type": "steer",
        "request": "equal",
        "text": "equal now",
        "limit": {"sandbox": "workspace-write", "ask": false}
    });
    send(&mut ws, &equal.to_string()).await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded.len(), 2, "{recorded:?}");
    assert_eq!(recorded[0]["type"], "prompt");
    assert_eq!(recorded[1]["type"], "steer");
    assert_eq!(recorded[1]["text"], "equal now");
    assert_eq!(recorded[1]["only_this_reply"], true);
    rig.release("end");
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"done"})
    );
    assert_eq!(next(&mut ws).await, result("equal", "returned"));
}
