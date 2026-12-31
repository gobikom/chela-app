//! Page socket to signed child stdin and back for manual compaction.
#![cfg(unix)]
mod support;

use chela_bridge::protocol::{UiCommand, UiEvent};
use serde_json::{Value, json};
use std::time::Duration;
use support::{
    RECORD, Rig, Ws, ask, attach_when_free, frame_until, next, rig, rig_with_start, send,
};
use tokio::time::Instant;

const START: &str = r#"{"type":"process_start","seq":0,"version":"1.65.0","commands":["compact"]}"#;

// Gates are released by the test, not by stdin. In particular, neither a successful
// compact reply nor the start of an ordinary turn should depend on an interrupt.
// Fakes end in a plain `cat`, never `exec cat`: the redirect would close the fake's stdout,
// which the bridge rightly reads as chela having stopped.
async fn capable(body: &str) -> Rig {
    let helpers = r#"
        gate() {
            while [ ! -f "$REC.$1" ]; do sleep 0.02; done
        }
        record() {
            IFS= read -r line || exit 0
            printf '%s\n' "$line" >> "$REC"
            id=$(printf '%s' "$line" | sed 's/.*"id":"\([^"]*\)".*/\1/')
        }
        accept_compact() {
            record
            printf '{"type":"input_ack","input_id":"%s","status":"accepted"}\n' "$id"
        }
    "#;
    rig_with_start(&format!("{helpers}\n{body}"), START).await
}

async fn info(socket: &mut Ws) -> Value {
    frame_until(socket, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "task_info"
    })
    .await
    .expect("task_info was not sent")
}

fn result(request: &str, code: &str) -> Value {
    json!({"type":"compact_result","request":request,"code":code})
}

async fn busy(ws: &mut Ws, request: &str) {
    let cmd = json!({"type":"compact","request":request}).to_string();
    assert_eq!(ask(ws, &cmd).await, result(request, "busy"));
}

#[tokio::test]
async fn unsupported_child_is_not_sent_a_command() {
    let rig = rig(RECORD).await;
    let mut ws = rig.connect().await;
    assert!(info(&mut ws).await.get("can_compact").is_none());
    assert_eq!(
        ask(&mut ws, r#"{"type":"compact","request":"r"}"#).await,
        result("r", "unavailable")
    );
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    assert_eq!(rig.recorded_count(1).await[0]["type"], "prompt");
}

#[tokio::test]
async fn a_compact_request_after_child_retirement_is_refused_with_its_id() {
    let rig = capable(
        r#"
        gate retire
        printf '%s\n' '{"type":"process_end"}'
        exit 0
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    assert_eq!(info(&mut ws).await["can_compact"], true);
    rig.release("retire");
    assert_eq!(next(&mut ws).await["type"], "agent_stopped");
    assert_eq!(
        ask(&mut ws, r#"{"type":"compact","request":"retired"}"#).await,
        result("retired", "unavailable")
    );
}

#[tokio::test]
async fn manual_compaction_is_signed_reconnectable_and_does_not_start_a_turn() {
    let rig = capable(
        r#"
        accept_compact
        gate finish
        printf '%s\n' \
          '{"type":"compact","before_tokens":87,"after_tokens":15,"summary":"PRIVATE"}' \
          '{"type":"command_reply","command":"compact","code":"ok","lines":["PRIVATE"]}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    let first = info(&mut ws).await;
    assert_eq!(first["can_compact"], true);
    assert!(first.get("compact_request").is_none());
    assert!(first.get("compact_result").is_none());
    send(&mut ws, r#"{"type":"compact","request":"page-r"}"#).await;
    assert_eq!(info(&mut ws).await["compact_request"], "page-r");
    busy(&mut ws, "second").await;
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
    let pending = info(&mut ws).await;
    assert_eq!(pending["compact_request"], "page-r");
    assert_eq!(
        pending["compact_result"],
        json!({"request":"second","code":"busy"})
    );
    send(&mut ws, r#"{"type":"prompt","text":"after"}"#).await;
    busy(&mut ws, "prompt-barrier").await;
    rig.release("finish");
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"compact_result","request":"page-r","code":"done","before":87,"after":15})
    );
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["type"], "prompt");
    assert_eq!(recorded[1]["text"], "after");
}

#[tokio::test]
async fn compact_reply_settles_before_a_late_ack_and_releases_the_next_prompt() {
    let rig = capable(
        r#"
        record
        gate finish
        printf '%s\n' '{"type":"command_reply","command":"compact","code":"ok"}'
        gate ack
        printf '{"type":"input_ack","input_id":"%s","status":"accepted"}\n' "$id"
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    send(&mut ws, r#"{"type":"compact","request":"late-ack"}"#).await;
    assert_eq!(rig.recorded_count(1).await[0]["name"], "compact");
    send(&mut ws, r#"{"type":"prompt","text":"after"}"#).await;
    busy(&mut ws, "prompt-barrier").await;
    rig.release("finish");
    // Keep the ack gated until the result arrives; it must not be needed for settlement.
    assert_eq!(next(&mut ws).await, result("late-ack", "done"));
    rig.release("ack");
    assert_eq!(rig.recorded_count(2).await[1]["text"], "after");
}

#[tokio::test]
async fn completion_while_detached_is_in_the_reconnect_snapshot() {
    let rig = capable(
        r#"
        accept_compact
        gate finish
        printf '%s\n' \
          '{"type":"compact","before_tokens":87,"after_tokens":15}' \
          '{"type":"command_reply","command":"compact","code":"ok","lines":["PRIVATE"]}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    send(&mut ws, r#"{"type":"compact","request":"detached"}"#).await;
    assert_eq!(info(&mut ws).await["compact_request"], "detached");
    drop(ws);

    // Observe completion at the driver, without an attached page consuming the result.
    let mut events = rig.events().subscribe();
    rig.release("finish");
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if matches!(
                events.recv().await.unwrap(),
                UiEvent::CompactResult { request, .. } if request == "detached"
            ) {
                break;
            }
        }
    })
    .await
    .expect("fake completion never reached the driver");
    let mut ws = attach_when_free(&rig).await;
    let snapshot = info(&mut ws).await;
    assert!(snapshot.get("compact_request").is_none());
    assert_eq!(
        snapshot["compact_result"],
        json!({"request":"detached","code":"done","before":87,"after":15})
    );
    // The result belongs to the snapshot, not to a second standalone event on attach.
    assert_eq!(
        ask(&mut ws, r#"{"type":"nope"}"#).await,
        support::err("bad_command")
    );
}

#[tokio::test]
async fn pending_and_completed_requests_are_not_reissued() {
    let rig = capable(
        r#"
        accept_compact
        gate finish
        printf '%s\n' '{"type":"command_reply","command":"compact","code":"ok"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    let cmd = r#"{"type":"compact","request":"original"}"#;
    send(&mut ws, cmd).await;
    assert_eq!(info(&mut ws).await["compact_request"], "original");
    send(&mut ws, cmd).await; // pending duplicate
    busy(&mut ws, "pending-barrier").await;
    rig.release("finish");
    assert_eq!(next(&mut ws).await, result("original", "done"));

    // Send the completed duplicate while a new request would be legal.
    send(&mut ws, cmd).await;
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["type"], "prompt");
    assert_eq!(recorded[1]["text"], "control");
    busy(&mut ws, "owed-barrier").await;
}

#[tokio::test]
async fn a_late_summary_stop_cannot_interrupt_a_mail_turn() {
    let rig = capable(
        r#"
        accept_compact
        gate finish
        printf '%s\n' \
          '{"type":"command_reply","command":"compact","code":"ok"}' \
          '{"type":"turn_start"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    send(&mut ws, r#"{"type":"compact","request":"original"}"#).await;
    assert_eq!(info(&mut ws).await["compact_request"], "original");
    let mut events = rig.events().subscribe();
    rig.release("finish");
    // Wait until the driver knows about the mail turn, without reading the result
    // at the page: it can still be acting on the old running notice.
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(events.recv().await.unwrap(), UiEvent::TurnStarted) {}
    })
    .await
    .expect("the mail turn never reached the driver");
    send(&mut ws, r#"{"type":"stop_compact","request":"original"}"#).await;
    assert_eq!(next(&mut ws).await, result("original", "done"));
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    send(&mut ws, r#"{"type":"prompt","text":"during-mail"}"#).await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["type"], "prompt");
    assert_eq!(recorded[1]["text"], "during-mail");
    busy(&mut ws, "mail-barrier").await;
}

#[tokio::test]
async fn a_mismatched_stop_does_not_write_an_interrupt() {
    let rig = capable(
        r#"
        accept_compact
        gate finish
        printf '%s\n' '{"type":"command_reply","command":"compact","code":"ok"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    send(&mut ws, r#"{"type":"compact","request":"current"}"#).await;
    assert_eq!(info(&mut ws).await["compact_request"], "current");
    send(&mut ws, r#"{"type":"stop_compact","request":"different"}"#).await;
    busy(&mut ws, "mismatch-barrier").await;
    rig.release("finish");
    assert_eq!(next(&mut ws).await, result("current", "done"));
    send(&mut ws, r#"{"type":"prompt","text":"after-mismatch"}"#).await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["type"], "prompt");
    assert_eq!(recorded[1]["text"], "after-mismatch");
}

#[tokio::test]
async fn a_matching_stop_interrupts_a_running_compact_once() {
    let rig = capable(
        r#"
        accept_compact
        record
        case "$line" in
          *'"type":"interrupt"'*) ;;
          *) exit 1 ;;
        esac
        gate stopped
        printf '%s\n' '{"type":"command_reply","command":"compact","code":"interrupted","lines":["PRIVATE"]}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    send(&mut ws, r#"{"type":"compact","request":"current"}"#).await;
    assert_eq!(info(&mut ws).await["compact_request"], "current");
    let stop = r#"{"type":"stop_compact","request":"current"}"#;
    send(&mut ws, stop).await;
    send(&mut ws, stop).await;
    busy(&mut ws, "stop-barrier").await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["type"], "interrupt");
    rig.release("stopped");
    assert_eq!(next(&mut ws).await, result("current", "interrupted"));

    // A FIFO control write also detects extra interrupts even if the recorder had
    // not yet consumed them when we saw the matching interrupt.
    send(&mut ws, r#"{"type":"prompt","text":"after-stop"}"#).await;
    let recorded = rig.recorded_count(3).await;
    assert_eq!(recorded[2]["type"], "prompt");
    assert_eq!(recorded[2]["text"], "after-stop");
}

#[tokio::test]
async fn an_owed_prompt_and_an_open_turn_each_refuse_compact() {
    let rig = capable(
        r#"
        record
        gate turn
        printf '%s\n' '{"type":"turn_start"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    busy(&mut ws, "owed").await;
    rig.release("turn");
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    busy(&mut ws, "open").await;
    send(&mut ws, r#"{"type":"prompt","text":"barrier"}"#).await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[0]["text"], "control");
    assert_eq!(recorded[1]["text"], "barrier");
}

#[tokio::test]
async fn an_unanswered_model_switch_refuses_compact() {
    let rig = capable(
        r#"
        record
        gate model
        printf '{"type":"model_switch_result","id":"%s","code":"switched"}\n' "$id"
        accept_compact
        printf '%s\n' '{"type":"command_reply","command":"compact","code":"nothing_to_compact"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.driver_command(UiCommand::SetModel {
        model: "m2".into(),
        request: "switch".into(),
    })
    .await;
    assert_eq!(rig.recorded_count(1).await[0]["type"], "set_model");
    busy(&mut ws, "switch-pending").await;
    rig.release("model");
    let switched = next(&mut ws).await;
    assert_eq!(switched["type"], "model_switch_result");
    assert_eq!(switched["request"], "switch");
    assert_eq!(
        ask(&mut ws, r#"{"type":"compact","request":"after-switch"}"#).await,
        result("after-switch", "nothing")
    );
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["name"], "compact");
}

/// Both copies can be queued before the driver reads either.
#[tokio::test]
async fn a_request_queued_twice_is_written_and_answered_once() {
    let rig = capable(
        r#"
        accept_compact
        gate finish
        printf '%s\n' '{"type":"command_reply","command":"compact","code":"ok"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    let twin = || UiCommand::Compact {
        request: "twin".into(),
        generation: 0,
    };
    rig.driver_command(twin()).await;
    rig.driver_command(twin()).await;
    assert_eq!(info(&mut ws).await["compact_request"], "twin");
    busy(&mut ws, "pending-barrier").await;
    rig.release("finish");
    assert_eq!(next(&mut ws).await, result("twin", "done"));

    rig.driver_command(twin()).await;
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["type"], "prompt");
    busy(&mut ws, "owed-barrier").await;
}

#[tokio::test]
async fn a_summary_stop_does_not_interrupt_a_turn_that_began_before_its_answer() {
    let rig = capable(
        r#"
        accept_compact
        gate turn
        printf '%s\n' '{"type":"turn_start"}'
        gate finish
        printf '%s\n' '{"type":"command_reply","command":"compact","code":"ok"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    send(&mut ws, r#"{"type":"compact","request":"current"}"#).await;
    assert_eq!(info(&mut ws).await["compact_request"], "current");
    rig.release("turn");
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    send(&mut ws, r#"{"type":"stop_compact","request":"current"}"#).await;
    // Answered in order, so the stop has been dealt with by now.
    busy(&mut ws, "stop-barrier").await;
    rig.release("finish");
    assert_eq!(next(&mut ws).await, result("current", "done"));
    send(&mut ws, r#"{"type":"prompt","text":"during-turn"}"#).await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["type"], "prompt");
    assert_eq!(recorded[1]["text"], "during-turn");
}
