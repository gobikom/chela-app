//! #3/#13: the passive approval status. Chela alone decides and expires approvals; the bridge
//! only mirrors what it observed (`approval_status`, a boolean with no ids or content), and
//! never answers on its own.
#![cfg(unix)]
mod support;
use chela_bridge::session::Session;
use serde_json::{Value, json};
use std::time::Duration;
use support::{Ws, next, next_any, rig, send};

const REQUEST: &str =
    r#"{"type":"approval_request","id":"p","action_hash":"h1","tool":"bash","action":"ls"}"#;
const PROMPT: &str = r#"{"type":"prompt","text":"go"}"#;

fn ask(s: &mut Session, id: &str) {
    s.on_event(
        &json!({"type":"approval_request","id":id,"action_hash":"h","tool":"bash","action":"ls"}),
    );
}

fn ack(
    s: &mut Session,
    frame: &str,
    status: &str,
    reason: &str,
) -> Vec<chela_bridge::protocol::UiEvent> {
    s.on_event(&json!({"type":"input_ack","input_id":frame,"status":status,"reason":reason}))
}

#[test]
fn two_requests_stay_waiting_until_the_last_one_is_resolved() {
    let mut s = Session::default();
    assert!(!s.waiting());
    ask(&mut s, "a");
    ask(&mut s, "b");
    assert!(s.waiting());
    let body = s.reply("a", "once").unwrap();
    s.correlate("bridge-answer-1", "a", "once");
    assert!(
        s.waiting(),
        "b is pending and a's answer is in flight; {body}"
    );
    ack(&mut s, "bridge-answer-1", "accepted", "");
    assert!(s.waiting(), "b is still pending");
    s.reply("b", "reject").unwrap();
    s.correlate("bridge-answer-2", "b", "reject");
    assert!(s.waiting(), "an answer in flight is not yet resolved");
    ack(&mut s, "bridge-answer-2", "accepted", "");
    assert!(!s.waiting());
}

#[test]
fn a_stale_rejection_resolves_without_making_the_request_answerable_again() {
    let mut s = Session::default();
    ask(&mut s, "a");
    s.reply("a", "once").unwrap();
    s.correlate("bridge-answer-1", "a", "once");
    let events = ack(&mut s, "bridge-answer-1", "rejected", "unknown_request");
    assert!(
        matches!(&events[0], chela_bridge::protocol::UiEvent::ApprovalResolved { decision, error, .. }
            if decision == "reject" && error.as_deref() == Some("unknown_request"))
    );
    assert!(!s.waiting());
    assert!(
        s.pending_ids().is_empty(),
        "never restored from a rejection"
    );
    assert!(
        s.reply("a", "once").is_err(),
        "one-shot: it cannot be answered twice"
    );
}

#[test]
fn auto_denials_of_unshown_requests_are_not_a_waiting_approval() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"approval_request","id":"x","action_hash":"h","action":" "}));
    let body = s.take_auto_denials().remove(0);
    s.correlate(
        "bridge-deny-1",
        body["request_id"].as_str().unwrap(),
        "reject",
    );
    assert!(!s.waiting());
}

#[test]
fn every_terminal_boundary_clears_the_status() {
    for terminal in [
        json!({"type":"turn_end","stop_reason":"interrupted"}),
        json!({"type":"process_end","reason":"x"}),
    ] {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        ask(&mut s, "a");
        assert!(s.waiting());
        s.on_event(&terminal);
        assert!(!s.waiting(), "{terminal}");
    }
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "a");
    s.on_event(&json!({"type":"error","code":"boom","fatal":true}));
    assert!(!s.waiting());
    let mut s = Session::default();
    ask(&mut s, "a");
    s.stop("could not write to chela");
    assert!(!s.waiting());
}

/// An answer still awaiting its ack stops counting once the turn ends (the ack may never come
/// for an expired request), yet a late ack still resolves the card.
#[test]
fn an_answered_request_does_not_stay_waiting_past_the_turn() {
    for terminal in [
        json!({"type":"turn_end","stop_reason":"interrupted"}),
        json!({"type":"error","code":"boom","fatal":true}),
        json!({"type":"process_end","reason":"x"}),
    ] {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        ask(&mut s, "a");
        s.reply("a", "once").unwrap();
        s.correlate("bridge-answer-1", "a", "once");
        assert!(s.waiting(), "in flight until ack or boundary");
        s.on_event(&terminal);
        assert!(!s.waiting(), "{terminal}");
    }
    // A late accepted ack still resolves the answer after the boundary, and stays not waiting.
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "a");
    s.reply("a", "once").unwrap();
    s.correlate("bridge-answer-1", "a", "once");
    s.on_event(&json!({"type":"turn_end","stop_reason":"end"}));
    let out = ack(&mut s, "bridge-answer-1", "accepted", "");
    assert!(
        out.iter().any(|e| matches!(
            e,
            chela_bridge::protocol::UiEvent::ApprovalResolved { id, .. } if id == "a"
        )),
        "late ack must still resolve the card"
    );
    assert!(!s.waiting());
    // A request seen with no live turn does not survive a fatal error.
    let mut s = Session::default();
    ask(&mut s, "a");
    assert!(s.waiting());
    s.on_event(&json!({"type":"error","code":"boom","fatal":true}));
    assert!(!s.waiting());
    // An answer in flight with no live turn also stops counting at a fatal error, yet a late
    // ack still resolves it and cannot make it wait again.
    let mut s = Session::default();
    ask(&mut s, "a");
    s.reply("a", "once").unwrap();
    s.correlate("bridge-answer-1", "a", "once");
    assert!(s.waiting(), "in flight until ack or boundary");
    s.on_event(&json!({"type":"error","code":"boom","fatal":true}));
    assert!(
        !s.waiting(),
        "a fatal error with no turn start ends the wait"
    );
    let out = ack(&mut s, "bridge-answer-1", "accepted", "");
    assert!(
        out.iter().any(|e| matches!(
            e,
            chela_bridge::protocol::UiEvent::ApprovalResolved { id, .. } if id == "a"
        )),
        "late ack must still resolve the card"
    );
    assert!(!s.waiting(), "a late ack never resurrects the wait");
    // A new turn's answer counts again.
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "a");
    s.reply("a", "once").unwrap();
    s.correlate("bridge-answer-1", "a", "once");
    s.on_event(&json!({"type":"turn_end","stop_reason":"end"}));
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "b");
    s.reply("b", "once").unwrap();
    s.correlate("bridge-answer-2", "b", "once");
    assert!(s.waiting());
}

/// Frames up to and including the first `approval_status` (every socket starts with one).
async fn status_of(ws: &mut Ws) -> bool {
    loop {
        let frame = next_any(ws).await;
        if frame["type"] == "approval_status" {
            assert_eq!(
                frame.as_object().unwrap().len(),
                2,
                "only a type and a boolean: {frame}"
            );
            return frame["waiting"].as_bool().unwrap();
        }
    }
}

async fn attach_when_free(rig: &support::Rig) -> Ws {
    for _ in 0..100 {
        match rig.connect_with("/ws", &[]).await {
            Ok(ws) => return ws,
            Err(tokio_tungstenite::tungstenite::Error::Http(r)) if r.status() == 409 => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(e) => panic!("cannot attach: {e}"),
        }
    }
    panic!("the controller slot was never released");
}

fn after_prompt(frames: &str) -> String {
    format!("read -r go; printf '%s\\n' '{REQUEST}'; {frames}cat >> \"$REC\"")
}

#[tokio::test]
async fn a_late_attach_sees_the_waiting_status_and_nothing_is_answered() {
    let rig = rig(&after_prompt("")).await;
    let mut first = rig.connect().await;
    assert!(!status_of(&mut first).await, "nothing is waiting at attach");
    send(&mut first, PROMPT).await;
    assert!(status_of(&mut first).await, "the request is observed");
    drop(first);
    let mut late = attach_when_free(&rig).await;
    assert!(
        status_of(&mut late).await,
        "a late controller learns the last observed wait"
    );
    // The fake consumed the prompt itself; nothing after it, so no approval answer was sent.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        rig.recorded().is_empty(),
        "attach and detach sent nothing to chela"
    );
}

#[tokio::test]
async fn a_correlated_stale_rejection_clears_the_status_once_and_sends_no_second_answer() {
    let ack = r#"{"type":"input_ack","input_id":"bridge-answer-2","status":"rejected","reason":"unknown_request"}"#;
    let body = format!(
        "read -r go; printf '%s\\n' '{REQUEST}'; read -r answer; printf '%s\\n' \"$answer\" >> \"$REC\"; printf '%s\\n' '{ack}'; cat >> \"$REC\""
    );
    let rig = rig(&body).await;
    let mut ws = rig.connect().await;
    status_of(&mut ws).await;
    send(&mut ws, PROMPT).await;
    assert!(status_of(&mut ws).await);
    send(
        &mut ws,
        r#"{"type":"approval_reply","id":"p","decision":"once"}"#,
    )
    .await;
    // Both observations are required, in either order, inside one deadline.
    let (mut resolved, mut cleared) = (false, false);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !(resolved && cleared) {
        let frame = tokio::time::timeout_at(deadline, next_any(&mut ws))
            .await
            .unwrap_or_else(|_| {
                panic!("missing observation: resolved={resolved} cleared={cleared}")
            });
        if frame["type"] == "approval_resolved" {
            assert_eq!(frame["error"], "unknown_request");
            resolved = true;
        }
        if frame["type"] == "approval_status" && frame["waiting"] == false {
            cleared = true;
        }
    }
    drop(ws);
    let mut again = attach_when_free(&rig).await;
    assert!(
        !status_of(&mut again).await,
        "an expired request is not resurrected"
    );
    let sent: Vec<Value> = rig
        .recorded_count(1)
        .await
        .iter()
        .map(|f| f["type"].clone())
        .collect();
    assert_eq!(
        sent,
        [json!("approval_answer")],
        "exactly the one answer the user sent"
    );
}

#[tokio::test]
async fn a_controller_attaching_after_a_stop_sees_the_stop_and_no_wait() {
    let rig = rig(&after_prompt(
        r#"printf '%s\n' '{"type":"process_end","reason":"gone"}'; "#,
    ))
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    loop {
        if next(&mut ws).await["type"] == "agent_stopped" {
            break;
        }
    }
    drop(ws);
    let mut late = attach_when_free(&rig).await;
    assert_eq!(next_any(&mut late).await["type"], "agent_stopped");
    assert!(!status_of(&mut late).await);
}

#[tokio::test]
async fn a_lagged_controller_is_resent_the_latest_status() {
    let flood = r#"BIG=$(head -c 16000 /dev/zero | tr '\0' x); i=0; while [ $i -lt 700 ]; do printf '{"type":"thinking","text":"%s"}\n' "$BIG"; i=$((i+1)); done; "#;
    let rig = rig(&after_prompt(flood)).await;
    let mut ws = rig.connect().await;
    status_of(&mut ws).await;
    send(&mut ws, PROMPT).await;
    tokio::time::sleep(Duration::from_secs(2)).await; // do not read: let the socket back up and the channel lag
    let mut lost = false;
    let mut resynced = None;
    for _ in 0..800 {
        let frame = tokio::time::timeout(Duration::from_secs(2), next_any(&mut ws)).await;
        let Ok(frame) = frame else { break };
        if frame["code"] == "events_lost" {
            lost = true;
        } else if lost && frame["type"] == "approval_status" {
            resynced = frame["waiting"].as_bool();
        }
    }
    assert!(lost, "the controller must have lagged");
    assert_eq!(
        resynced,
        Some(true),
        "the resync after the loss carries the still-unresolved wait"
    );
}

#[tokio::test]
async fn a_controller_lagged_while_the_wait_clears_is_resynced_to_not_waiting() {
    // The request is observed, a flood the stalled controller cannot have read follows, and
    // only then does the turn's fatal error clear the wait: the resync must not report it.
    let flood = r#"BIG=$(head -c 16000 /dev/zero | tr '\0' x); i=0; while [ $i -lt 700 ]; do printf '{"type":"thinking","text":"%s"}\n' "$BIG"; i=$((i+1)); done; printf '%s\n' '{"type":"error","code":"boom","fatal":true}'; "#;
    let rig = rig(&after_prompt(flood)).await;
    let mut ws = rig.connect().await;
    status_of(&mut ws).await;
    send(&mut ws, PROMPT).await;
    tokio::time::sleep(Duration::from_secs(2)).await; // do not read: the socket backs up and the channel lags
    let mut lost = false;
    let mut after_loss = Vec::new();
    for _ in 0..800 {
        let frame = tokio::time::timeout(Duration::from_secs(2), next_any(&mut ws)).await;
        let Ok(frame) = frame else { break };
        if frame["code"] == "events_lost" {
            lost = true;
        } else if lost && frame["type"] == "approval_status" {
            after_loss.push(frame["waiting"].as_bool());
        }
    }
    assert!(lost, "the controller must have lagged");
    assert_eq!(
        after_loss.last(),
        Some(&Some(false)),
        "the resync carries the cleared wait: {after_loss:?}"
    );
    // A buffered pre-clear `true` may still be delivered first; once `false` arrives, the wait
    // is never reported again.
    let first_false = after_loss.iter().position(|w| *w == Some(false)).unwrap();
    assert!(
        after_loss[first_false..].iter().all(|w| *w == Some(false)),
        "the cleared wait is never re-reported: {after_loss:?}"
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        rig.recorded().is_empty(),
        "the resync sent no command to chela"
    );
}
