//! B5, B6, B8, the approval path, I-L, and #11: what reaches chela's stdin.
#![cfg(unix)]
mod support;
use serde_json::json;
use support::{ask, err, next, rig, rig_with, send};

const AUTH: &str = "read -r go; printf '%s\\n' '{\"type\":\"approval_request\",\"id\":\"p\",\"action_hash\":\"h1\",\"tool\":\"bash\",\"action\":\"ls\"}'; cat >> \"$REC\"";

#[test]
fn parse_rejects_what_the_schema_does_not_name() {
    use chela_bridge::protocol::{MAX_TEXT, parse_command};
    let big = json!({"type":"prompt","text":"a".repeat(MAX_TEXT + 1)}).to_string();
    let edge = json!({"type":"prompt","text":"a".repeat(MAX_TEXT)}).to_string();
    for bad in [
        "",
        "not json",
        r#"{"type":"nope"}"#,
        r#"{"type":"prompt"}"#,
        r#"{"type":"prompt","text":"x","extra":1}"#,
        r#"{"type":"prompt","text":""}"#,
        r#"{"type":"prompt","text":" \n\t"}"#,
        r#"{"type":"interrupt","extra":1}"#,
        r#"{"type":"approval_reply","id":"","decision":"once"}"#,
        r#"{"type":"frame","raw":"x"}"#,
        big.as_str(),
    ] {
        assert_eq!(parse_command(bad), Err("bad_command"), "{bad}");
    }
    assert!(parse_command(&edge).is_ok());
    assert!(parse_command(r#"{"type":"interrupt"}"#).is_ok());
}

const ONCE: &str = r#"{"type":"approval_reply","id":"p","decision":"once"}"#;

#[tokio::test]
async fn approval_replies_are_checked_against_the_recorded_approval() {
    let rig = rig(AUTH).await;
    let mut ws = rig.connect().await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"interrupt"}"#).await["type"],
        "approval_asked"
    );
    let unknown = r#"{"type":"approval_reply","id":"nope","decision":"once"}"#;
    assert_eq!(ask(&mut ws, unknown).await, err("unknown_approval"));
    let bad = r#"{"type":"approval_reply","id":"p","decision":"yes"}"#;
    assert_eq!(ask(&mut ws, bad).await, err("bad_decision"));
    send(&mut ws, ONCE).await;
    let frames = rig.recorded_count(1).await;
    let f = &frames[0];
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(
        (
            &f["type"],
            &f["request_id"],
            &f["action_hash"],
            &f["decision"]
        ),
        (
            &json!("approval_answer"),
            &json!("p"),
            &json!("h1"),
            &json!("allow")
        )
    );
    assert_eq!(ask(&mut ws, ONCE).await, err("unknown_approval"));
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    // Frame 2 must be the control prompt: had the duplicate reply written, it would
    // be frame 2 and the control frame would not be there yet.
    let frames = rig.recorded_count(2).await;
    assert_eq!(frames.len(), 2, "{frames:?}");
    assert_eq!(frames[0]["type"], "approval_answer");
    assert_eq!(
        (&frames[1]["type"], &frames[1]["text"]),
        (&json!("prompt"), &json!("control"))
    );
}

/// The fake closes its stdin before it asks, so every write to it fails (EPIPE).
const DEAF: &str = "read -r go; exec 0<&-; printf '%s\\n' '{\"type\":\"approval_request\",\"id\":\"p\",\"action_hash\":\"h1\",\"tool\":\"bash\",\"action\":\"ls\"}'; sleep 30";

#[tokio::test]
async fn a_failed_write_is_terminal() {
    let rig = rig(DEAF).await;
    let mut ws = rig.connect().await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"interrupt"}"#).await["type"],
        "approval_asked"
    );
    // The write fails (EPIPE): the UI is told once, then the agent is stopped for good.
    assert_eq!(ask(&mut ws, ONCE).await, err("write_failed"));
    // B1: the pending approval is resolved before the stop, so no card stays answerable.
    let resolved = next(&mut ws).await;
    assert_eq!(resolved["type"], "approval_resolved");
    assert_eq!(resolved["id"], "p");
    let stopped = next(&mut ws).await;
    assert_eq!(stopped["type"], "agent_stopped");
    // Later commands are refused as stopped, not retried into a poisoned stream.
    assert_eq!(ask(&mut ws, ONCE).await, err("agent_stopped"));
    // A late controller learns the stop from state.
    drop(ws); // the single controller slot (B4) frees once the socket is gone
    let mut late = loop {
        match rig.connect_with("/ws", &[]).await {
            Ok(ws) => break ws,
            Err(_) => tokio::time::sleep(std::time::Duration::from_millis(50)).await,
        }
    };
    assert_eq!(next(&mut late).await, stopped);
}

/// The fake stops reading stdin but keeps it open, so writes block once the pipe is full.
const STALLED: &str = "read -r go; sleep 30";

#[tokio::test]
async fn a_write_that_times_out_is_terminal_and_never_poisons_later_frames() {
    let rig = rig_with(STALLED, std::time::Duration::from_millis(300)).await;
    let mut ws = rig.connect().await;
    // Each prompt is ~64 KiB; a Linux pipe holds 64 KiB, so the third write must block.
    let big =
        json!({"type":"prompt","text":"a".repeat(chela_bridge::protocol::MAX_TEXT)}).to_string();
    for _ in 0..4 {
        send(&mut ws, &big).await;
    }
    let mut seen = Vec::new();
    loop {
        let event = next(&mut ws).await;
        let kind = event["type"].as_str().unwrap_or_default().to_owned();
        seen.push(kind.clone());
        if kind == "agent_stopped" {
            break;
        }
    }
    assert_eq!(seen, ["error", "agent_stopped"], "{seen:?}");
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"after"}"#).await,
        err("agent_stopped")
    );
}

#[tokio::test]
async fn a_controller_that_joins_after_the_stop_is_told() {
    // The fake exits right after the handshake: the stop may fire before anyone connects.
    let rig = rig("exit 0").await;
    let mut ws = rig.connect().await;
    assert_eq!(next(&mut ws).await["type"], "agent_stopped");
}

#[tokio::test]
async fn a_prompt_full_of_escapes_is_not_cut_off_by_the_frame_cap() {
    use chela_bridge::protocol::MAX_TEXT;
    let rig = rig(support::RECORD).await;
    let mut ws = rig.connect().await;
    // MAX_TEXT quotes escape to twice the bytes on the wire: valid, and must arrive.
    let text = "\"".repeat(MAX_TEXT);
    send(&mut ws, &json!({"type":"prompt","text":text}).to_string()).await;
    let frames = rig.recorded_count(1).await;
    assert_eq!(frames[0]["text"].as_str().map(str::len), Some(MAX_TEXT));
    // One byte over the limit gets `bad_command` over the wire, not a closed socket.
    let over = json!({"type":"prompt","text":"\"".repeat(MAX_TEXT + 1)}).to_string();
    assert_eq!(ask(&mut ws, &over).await, err("bad_command"));
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    let frames = rig.recorded_count(2).await;
    assert_eq!(
        frames.len(),
        2,
        "{:?}",
        frames.iter().map(|f| &f["type"]).collect::<Vec<_>>()
    );
    assert_eq!(frames[1]["text"], "control");
}

const DENY: &str = "read -r go; printf '%s\\n' '{\"type\":\"approval_request\",\"id\":\"a\",\"action_hash\":\"ha\",\"action\":\" \"}' '{\"type\":\"approval_request\",\"id\":\"b\",\"action_hash\":\" \",\"action\":\"ls\"}'; cat >> \"$REC\"";

#[tokio::test]
async fn auto_denials_are_sent_with_stable_codes() {
    let rig = rig(DENY).await;
    let mut ws = rig.connect().await;
    let first = ask(&mut ws, r#"{"type":"interrupt"}"#).await;
    assert_eq!(
        first,
        json!({"type":"approval_auto_denied","id":"a","code":"no_readable_action"})
    );
    let second = next(&mut ws).await;
    assert_eq!(
        second,
        json!({"type":"approval_auto_denied","id":"b","code":"malformed_approval"})
    );
    let frames = rig.recorded_count(2).await;
    let got: Vec<_> = frames
        .iter()
        .map(|f| (&f["type"], &f["request_id"], &f["decision"]))
        .collect();
    let (answer, deny) = (json!("approval_answer"), json!("deny"));
    assert_eq!(
        got,
        [(&answer, &json!("a"), &deny), (&answer, &json!("b"), &deny)]
    );
    assert_eq!(frames[0]["action_hash"], "ha");
}

#[tokio::test]
async fn i_l_after_the_child_exits_commands_get_agent_stopped_and_nothing_is_written() {
    // The fake announces the end but stays alive and keeps recording stdin, so a frame
    // the bridge wrongly wrote after the stop would land in the record (the recorder is
    // the same `cat >> $REC` the other tests prove live).
    let rig = rig(
        "read -r go; printf '%s\\n' '{\"type\":\"process_end\",\"reason\":\"x\"}'; cat >> \"$REC\"",
    )
    .await;
    let mut ws = rig.connect().await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"interrupt"}"#).await["type"],
        "agent_stopped"
    );
    let late = ask(&mut ws, r#"{"type":"prompt","text":"late"}"#).await;
    assert_eq!(late, err("agent_stopped"));
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(rig.recorded().is_empty(), "{:?}", rig.recorded());
}

#[tokio::test]
async fn stop_reason_carries_the_exit_status() {
    let rig = rig("read -r go; exit 3").await;
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    let stopped = loop {
        let event = next(&mut ws).await;
        if event["type"] == "agent_stopped" {
            break event;
        }
    };
    let reason = stopped["reason"].as_str().unwrap();
    assert!(reason.contains("exit status: 3"), "{reason}");
}

/// The fake ends at once and then idles: a command that arrives after the stop is refused.
#[tokio::test]
async fn a_command_after_the_stop_is_refused() {
    let rig =
        rig("printf '%s\\n' '{\"type\":\"process_end\",\"reason\":\"x\"}'; cat >> \"$REC\"").await;
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let mut ws = rig.connect().await;
    assert_eq!(next(&mut ws).await["type"], "agent_stopped");
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"late"}"#).await,
        err("agent_stopped")
    );
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(rig.recorded().is_empty(), "{:?}", rig.recorded());
}
