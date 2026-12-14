//! #3/#13: the passive approval status. Chela alone decides and expires approvals; the bridge
//! only mirrors what it observed (`approval_status`, a boolean with no ids or content), and
//! never answers on its own.
#![cfg(unix)]
mod support;
use chela_bridge::session::{ReplyError, Session};
use futures_util::Stream;
use serde_json::{Value, json};
use std::time::Duration;
use support::{Ws, attach_when_free, next, next_any, next_any_until, rig, send};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::{self, Message};

const REQUEST: &str =
    r#"{"type":"approval_request","id":"p","action_hash":"h1","tool":"bash","action":"ls"}"#;
const PROMPT: &str = r#"{"type":"prompt","text":"go"}"#;

fn ask(s: &mut Session, id: &str) {
    s.on_event(
        &json!({"type":"approval_request","id":id,"action_hash":"h","tool":"bash","action":"ls"}),
    );
}

/// Reply with the nonce of the card pending for `id` (empty if none), as the UI would (#251).
fn answer(s: &mut Session, id: &str, decision: &str) -> Result<Value, ReplyError> {
    let nonce = s.nonce_of(id).unwrap_or_default().to_owned();
    s.reply(id, &nonce, decision)
}

/// Read until the bridge has both reported a waiting approval and sent its `approval_asked`
/// (state and events are separate channels, so in either order); returns the card nonce.
async fn asked_nonce(ws: &mut Ws) -> String {
    let (mut nonce, mut waiting) = (None, false);
    loop {
        let frame = next_any(ws).await;
        if frame["type"] == "approval_asked" {
            nonce = frame["nonce"].as_str().map(str::to_owned);
        }
        waiting |= frame["type"] == "approval_status" && frame["waiting"] == true;
        if waiting && let Some(nonce) = nonce.take() {
            return nonce;
        }
    }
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
    let body = answer(&mut s, "a", "once").unwrap();
    s.correlate("bridge-answer-1", "a", "once");
    assert!(
        s.waiting(),
        "b is pending and a's answer is in flight; {body}"
    );
    ack(&mut s, "bridge-answer-1", "accepted", "");
    assert!(s.waiting(), "b is still pending");
    answer(&mut s, "b", "reject").unwrap();
    s.correlate("bridge-answer-2", "b", "reject");
    assert!(s.waiting(), "an answer in flight is not yet resolved");
    ack(&mut s, "bridge-answer-2", "accepted", "");
    assert!(!s.waiting());
}

#[test]
fn a_stale_rejection_resolves_without_making_the_request_answerable_again() {
    let mut s = Session::default();
    ask(&mut s, "a");
    answer(&mut s, "a", "once").unwrap();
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
        answer(&mut s, "a", "once").is_err(),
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
    s.stop(chela_bridge::protocol::StopReason::WriteFailed);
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
        answer(&mut s, "a", "once").unwrap();
        s.correlate("bridge-answer-1", "a", "once");
        assert!(s.waiting(), "in flight until ack or boundary");
        s.on_event(&terminal);
        assert!(!s.waiting(), "{terminal}");
    }
    // A late accepted ack still resolves the answer after the boundary, and stays not waiting.
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "a");
    answer(&mut s, "a", "once").unwrap();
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
    answer(&mut s, "a", "once").unwrap();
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
    answer(&mut s, "a", "once").unwrap();
    s.correlate("bridge-answer-1", "a", "once");
    s.on_event(&json!({"type":"turn_end","stop_reason":"end"}));
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "b");
    answer(&mut s, "b", "once").unwrap();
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
                "only a type and a boolean"
            );
            return frame["waiting"].as_bool().unwrap();
        }
    }
}

async fn assert_only_marker_recorded(rig: &support::Rig, ws: &mut Ws) {
    send(ws, r#"{"type":"prompt","text":"marker"}"#).await;
    let rec = rig.recorded_count(1).await;
    assert!(
        matches!(rec.as_slice(), [frame]
        if frame["type"] == "prompt" && frame["text"] == "marker"),
        "only the marker prompt should reach chela (recorded {} frames)",
        rec.len()
    );
}

fn after_prompt(frames: &str) -> String {
    format!(
        "read -r go; printf '%s\\n' '{REQUEST}'; {frames}while IFS= read -r line; do printf '%s\\n' \"$line\"; done >> \"$REC\""
    )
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
    // The fake consumed the first prompt itself; the marker fences the ordered stdin queue.
    assert_only_marker_recorded(&rig, &mut late).await;
}

/// The two observations a correlated stale rejection must produce, in either order: the card
/// for request `p` resolved with `unknown_request`, and the status cleared to `waiting:false`.
#[derive(Default, Debug)]
struct Seen {
    resolved: bool,
    cleared: bool,
}

impl Seen {
    fn note(&mut self, frame: &Value) {
        if frame["type"] == "approval_resolved" {
            assert_eq!(
                frame["id"], "p",
                "correlated to the request that was answered"
            );
            assert_eq!(frame["error"], "unknown_request");
            self.resolved = true;
        }
        if frame["type"] == "approval_status" && frame["waiting"] == false {
            self.cleared = true;
        }
    }

    fn done(&self) -> bool {
        self.resolved && self.cleared
    }
}

#[test]
fn the_stale_ack_collector_needs_both_observations_in_either_order() {
    let resolved =
        json!({"type":"approval_resolved","id":"p","decision":"reject","error":"unknown_request"});
    let cleared = json!({"type":"approval_status","waiting":false});
    let still = json!({"type":"approval_status","waiting":true});
    for order in [[&resolved, &cleared], [&cleared, &resolved]] {
        let mut seen = Seen::default();
        seen.note(order[0]);
        assert!(!seen.done(), "one observation alone is not enough");
        seen.note(order[1]);
        assert!(seen.done());
    }
    let mut seen = Seen::default();
    seen.note(&resolved);
    seen.note(&still);
    assert!(
        !seen.done(),
        "a waiting:true status never counts as cleared"
    );
    let mut seen = Seen::default();
    seen.note(&cleared);
    assert!(!seen.done(), "a clear without the resolution is incomplete");
}

#[tokio::test]
async fn a_correlated_stale_rejection_clears_the_status_once_and_sends_no_second_answer() {
    let ack = r#"{"type":"input_ack","input_id":"bridge-answer-2","status":"rejected","reason":"unknown_request"}"#;
    let marker = r#"{"type":"thinking","text":"post-ack-marker"}"#;
    let body = format!(
        "read -r go; printf '%s\\n' '{REQUEST}'; read -r answer; printf '%s\\n' \"$answer\" >> \"$REC\"; printf '%s\\n' '{ack}'; read -r barrier; printf '%s\\n' \"$barrier\" >> \"$REC\"; printf '%s\\n' '{marker}'; exec cat >> \"$REC\""
    );
    let rig = rig(&body).await;
    let mut ws = rig.connect().await;
    assert!(!status_of(&mut ws).await, "nothing waiting before prompt");
    send(&mut ws, PROMPT).await;
    let nonce = asked_nonce(&mut ws).await;
    let reply = json!({"type":"approval_reply","id":"p","nonce":nonce,"decision":"once"});
    send(&mut ws, &reply.to_string()).await;
    // Both observations required, in either order. Reject stale waiting:true in the window.
    let mut seen = Seen::default();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !seen.done() {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .unwrap_or_else(|| panic!("missing observation: {seen:?}"));
        assert!(
            !(frame["type"] == "approval_status" && frame["waiting"] == true),
            "stale waiting:true during resolution window"
        );
        seen.note(&frame);
    }
    tokio::time::timeout_at(deadline, send(&mut ws, PROMPT))
        .await
        .expect("could not request the post-ack marker");
    // Continue until the child's post-ack marker, still rejecting stale waiting:true.
    loop {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("the child never emitted the post-ack marker");
        assert!(
            !(frame["type"] == "approval_status" && frame["waiting"] == true),
            "stale waiting:true after resolution"
        );
        if frame == json!({"type":"thinking","text":"post-ack-marker"}) {
            break;
        }
    }
    drop(ws);
    let mut again = attach_when_free(&rig).await;
    assert!(
        !status_of(&mut again).await,
        "an expired request is not resurrected"
    );
    let sent: Vec<Value> = rig
        .recorded_count(2)
        .await
        .iter()
        .map(|f| f["type"].clone())
        .collect();
    assert_eq!(
        sent,
        [json!("approval_answer"), json!("prompt")],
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

async fn wait_for_fatal_clear(
    ws: &mut (impl Stream<Item = Result<Message, tungstenite::Error>> + Unpin),
) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let frame = next_any_until(ws, deadline)
            .await
            .expect("the fatal error never cleared the wait");
        assert_ne!(frame["type"], "approval_resolved", "ack before release");
        if frame["type"] == "approval_status" && frame["waiting"] == false {
            return;
        }
    }
}

#[tokio::test(start_paused = true)]
async fn the_fatal_clear_wait_allows_a_six_second_gap() {
    let (emit, receive) = tokio::sync::oneshot::channel();
    let stream = futures_util::stream::once(async {
        receive.await.expect("the fixture frame was not sent");
        Ok(Message::text(
            r#"{"type":"approval_status","waiting":false}"#,
        ))
    });
    let mut stream = std::pin::pin!(stream);
    let mut wait = std::pin::pin!(wait_for_fatal_clear(&mut stream));
    assert!(futures_util::poll!(&mut wait).is_pending());
    tokio::time::advance(Duration::from_secs(6)).await;
    // Poll before sending so a ready frame cannot mask an expired inner timer.
    assert!(futures_util::poll!(&mut wait).is_pending());
    emit.send(()).expect("the fixture reader dropped");
    wait.await;
}

#[tokio::test]
async fn a_fatal_error_with_no_turn_clears_an_in_flight_wait_and_a_late_ack_cannot_restore_it() {
    // Real driver, no turn_start: the request is answered, the answer is in flight, then chela
    // reports a fatal error, and only afterwards acks the answer.
    let fatal = r#"{"type":"error","code":"boom","fatal":true}"#;
    let ack =
        r#"{"type":"input_ack","input_id":"bridge-answer-2","status":"accepted","reason":""}"#;
    let marker = r#"{"type":"thinking","text":"post-ack-marker"}"#;
    let body = format!(
        "read -r go; printf '%s\\n' '{REQUEST}'; read -r answer; printf '%s\\n' \"$answer\" >> \"$REC\"; printf '%s\\n' '{fatal}'; read -r release; printf '%s\\n' '{ack}'; read -r barrier; printf '%s\\n' \"$barrier\" >> \"$REC\"; printf '%s\\n' '{marker}'; exec cat >> \"$REC\""
    );
    let rig = rig(&body).await;
    let mut ws = rig.connect().await;
    assert!(!status_of(&mut ws).await, "nothing waiting before prompt");
    send(&mut ws, PROMPT).await;
    let nonce = asked_nonce(&mut ws).await;
    let reply = json!({"type":"approval_reply","id":"p","nonce":nonce,"decision":"once"});
    send(&mut ws, &reply.to_string()).await;
    // The child cannot emit the ack until the controller has observed the fatal clear.
    wait_for_fatal_clear(&mut ws).await;
    send(&mut ws, PROMPT).await; // The synthetic child consumes this only as the release signal.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    // The late ack then resolves the card for `p` and never makes the status true again.
    let mut resolved = false;
    while !resolved {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("the late ack never resolved the card");
        assert!(
            !(frame["type"] == "approval_status" && frame["waiting"] == true),
            "stale waiting:true after fatal clear"
        );
        if frame["type"] == "approval_resolved" {
            assert_eq!(frame["id"], "p");
            resolved = true;
        }
    }
    tokio::time::timeout_at(deadline, send(&mut ws, PROMPT))
        .await
        .expect("could not request the post-ack marker");
    // Continue until the child's post-ack marker, rejecting any stale waiting:true.
    loop {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("the child never emitted the post-ack marker");
        assert!(
            !(frame["type"] == "approval_status" && frame["waiting"] == true),
            "stale waiting:true after late resolution"
        );
        if frame == json!({"type":"thinking","text":"post-ack-marker"}) {
            break;
        }
    }
    drop(ws);
    let mut again = attach_when_free(&rig).await;
    assert!(
        !status_of(&mut again).await,
        "still not waiting after a re-attach"
    );
    let sent: Vec<Value> = rig
        .recorded_count(2)
        .await
        .iter()
        .map(|f| f["type"].clone())
        .collect();
    assert_eq!(
        sent,
        [json!("approval_answer"), json!("prompt")],
        "no second answer was sent"
    );
}

/// Deterministic lag: the tests run on a current-thread runtime, so the controller task cannot
/// run between the flood and the silent status change below (there is no `await` between them).
/// `waiting` is the value the resync must carry: true leaves the unresolved wait untouched,
/// false clears it silently, so only the lag snapshot (never a watch notification) can say so.
async fn lagged_controller_resync(waiting: bool) {
    let rig = rig(&after_prompt(
        r#"read -r barrier; printf '%s\n' "$barrier" >> "$REC"; printf '%s\n' '{"type":"thinking","text":"lag-barrier-ack"}'; "#,
    ))
    .await;
    let mut ws = rig.connect().await;
    assert!(!status_of(&mut ws).await);
    send(&mut ws, PROMPT).await;
    assert!(
        status_of(&mut ws).await,
        "the real controller reads waiting:true"
    );
    assert!(*rig.approval().borrow(), "the driver mirrors the wait");
    let mut probe = rig.events().subscribe();
    let watcher = rig.approval().subscribe();
    const FLOOD: usize = 300;
    // No await from here until the flood and the silent update are both done.
    for _ in 0..FLOOD {
        let _ = rig
            .events()
            .send(chela_bridge::protocol::UiEvent::Thinking { text: "x".into() });
    }
    if !waiting {
        let notified = rig.approval().send_if_modified(|w| {
            *w = false;
            false
        });
        assert!(!notified, "the update must not notify watchers");
    }
    assert!(
        !watcher.has_changed().unwrap(),
        "an ordinary watch notification cannot satisfy this test"
    );
    assert_eq!(
        *watcher.borrow(),
        waiting,
        "the latest value is the one the resync must carry"
    );
    // The channel really is over capacity: the probe is behind by the overflow.
    let lagged = match probe.try_recv() {
        Err(tokio::sync::broadcast::error::TryRecvError::Lagged(n)) => n as usize,
        other => panic!("the flood did not exceed the actual capacity: {other:?}"),
    };
    assert!(
        lagged >= 1 && FLOOD - lagged >= 1,
        "capacity was {}",
        FLOOD - lagged
    );
    // This fixture never stops the child, so there is no optional stop frame in this batch.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("the controller never reported events_lost");
        assert_ne!(frame["type"], "approval_status", "status before loss");
        if frame["code"] == "events_lost" {
            break;
        }
    }
    let snapshot = next_any_until(&mut ws, deadline)
        .await
        .expect("missing immediate lag snapshot");
    assert_eq!(
        snapshot,
        json!({"type":"approval_status","waiting":waiting}),
        "events_lost must be immediately followed by the fresh snapshot"
    );
    // The changed-files snapshot is resent with it (item 5): this fixture changes no files.
    let files = next_any_until(&mut ws, deadline)
        .await
        .expect("missing changed-files lag snapshot");
    assert!(
        files
            == json!({"type":"changed_files","files":[],"more":0,"outside":0,"unshown":0,"unlisted":false}),
        "expected an empty changed-files snapshot after event loss"
    );

    // Drain a retained event before letting the child publish the barrier, so the
    // barrier itself cannot overflow the full ring and trigger a second resync.
    let retained = next_any_until(&mut ws, deadline)
        .await
        .expect("missing retained event after the lag snapshot");
    assert_eq!(retained, json!({"type":"thinking","text":"x"}));

    // Restore the synthetic override before asking the real driver to process the barrier.
    // Restoring silently must not publish a stale waiting:true to the socket.
    if !waiting {
        rig.approval().send_if_modified(|w| {
            *w = true;
            false
        });
    }
    send(&mut ws, r#"{"type":"prompt","text":"lag-barrier"}"#).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("the synthetic child did not reach the input barrier");
        assert!(frame["type"] != "approval_status", "unexpected status");
        // task_info is an attach-only frame: a lag never repeats it (AC8).
        assert!(frame["type"] != "task_info", "repeated task_info");
        if frame == json!({"type":"thinking","text":"lag-barrier-ack"}) {
            break;
        }
    }
    let recorded = rig.recorded();
    assert!(
        matches!(recorded.as_slice(), [frame] if frame["type"] == "prompt" && frame["text"] == "lag-barrier"),
        "only the input barrier should reach chela"
    );
}

/// The wait is still unresolved when the controller lags: the resync must say so.
#[tokio::test]
async fn a_lagged_controller_is_resent_the_still_unresolved_wait() {
    lagged_controller_resync(true).await;
}

/// The wait cleared silently while the controller lagged: only the snapshot can say so.
#[tokio::test]
async fn a_lagged_controller_reads_the_silent_cleared_snapshot_not_a_watch_notification() {
    lagged_controller_resync(false).await;
}

/// chela#1192 through the real driver: chela withdraws the open request. The card is resolved
/// with the fixed code (never chela's reason), the wait clears, a late reply with the card's own
/// nonce is refused and never reaches chela, and a controller attaching afterwards sees no wait.
#[tokio::test]
async fn a_cancelled_request_clears_the_wait_refuses_a_late_reply_and_a_reattach_sees_no_wait() {
    let cancel = r#"{"type":"approval_cancelled","id":"p","reason":"ac21_marker_reason"}"#;
    let marker = r#"{"type":"thinking","text":"post-cancel-marker"}"#;
    let rig = rig(&after_prompt(&format!(
        "printf '%s\\n' '{cancel}'; printf '%s\\n' '{marker}'; "
    )))
    .await;
    let mut ws = rig.connect().await;
    assert!(!status_of(&mut ws).await, "nothing waiting before prompt");
    send(&mut ws, PROMPT).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let (mut nonce, mut resolved, mut marked) = (None, false, false);
    while !(resolved && marked) {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("missing the cancel or the marker");
        assert!(
            !frame.to_string().contains("ac21_marker"),
            "chela's reason never reaches the UI"
        );
        if frame["type"] == "approval_asked" {
            nonce = frame["nonce"].as_str().map(str::to_owned);
        }
        if frame["type"] == "approval_resolved" {
            assert_eq!(
                frame,
                json!({"type":"approval_resolved","id":"p","decision":"reject","error":"approval_cancelled"})
            );
            resolved = true;
        }
        marked |= frame == json!({"type":"thinking","text":"post-cancel-marker"});
    }
    let nonce = nonce.expect("the card was shown first");
    let late = json!({"type":"approval_reply","id":"p","nonce":nonce,"decision":"once"});
    send(&mut ws, &late.to_string()).await;
    loop {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("the late reply was never refused");
        if frame["type"] == "error" {
            assert_eq!(frame["code"], "unknown_approval");
            break;
        }
    }
    drop(ws);
    let mut again = attach_when_free(&rig).await;
    assert!(
        !status_of(&mut again).await,
        "a withdrawn request is not waiting after a reattach"
    );
    assert_only_marker_recorded(&rig, &mut again).await;
}
