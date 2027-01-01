//! B5, B6, B8, the approval path, I-L, and #11: what reaches chela's stdin.
#![cfg(unix)]
mod support;
use serde_json::json;
use std::time::Duration;
use support::{
    RECORD, Rig, Ws, ask, attach_when_free, err, frame_until, next, next_any, next_until,
    no_forks_in_flight, rig, rig_with, send,
};
use tokio::time::Instant;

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
        r#"{"type":"compact"}"#,
        r#"{"type":"compact","request":""}"#,
        r#"{"type":"compact","request":"a/b"}"#,
        r#"{"type":"compact","request":"r","args":"x"}"#,
        r#"{"type":"compact","request":"r","generation":0}"#,
        r#"{"type":"compact_at","request":"r","generation":0}"#,
        r#"{"type":"steer","request":"","text":"hi"}"#,
        r#"{"type":"steer","request":"a/b","text":"hi"}"#,
        r#"{"type":"steer","request":"r","text":"hi","extra":1}"#,
        r#"{"type":"steer","request":"r","text":"hi","only_this_reply":true}"#,
        r#"{"type":"steer","request":"r","text":"hi","limit":{"sandbox":"danger-full-access","ask":false}}"#,
        r#"{"type":"set_goal","text":"Sort photos"}"#,
        r#"{"type":"set_goal","request":"","text":"Sort photos"}"#,
        r#"{"type":"set_goal","request":"a/b","text":"Sort photos"}"#,
        r#"{"type":"set_goal","request":"r","text":"Sort photos","generation":0}"#,
        r#"{"type":"stop_background","request":"r"}"#,
        r#"{"type":"stop_background","request":"r","target":""}"#,
        r#"{"type":"stop_background","request":"","target":"monitor:session:1:1"}"#,
        r#"{"type":"stop_background","request":"a/b","target":"monitor:session:1:1"}"#,
        r#"{"type":"stop_background","request":"r","target":"monitor:session:1:1","extra":1}"#,
        r#"{"type":"approval_reply","id":"","nonce":"n","decision":"once"}"#,
        r#"{"type":"approval_reply","id":"p","decision":"once"}"#,
        r#"{"type":"approval_reply","id":"p","nonce":"","decision":"once"}"#,
        r#"{"type":"frame","raw":"x"}"#,
        big.as_str(),
    ] {
        assert_eq!(parse_command(bad), Err("bad_command"), "{bad}");
    }
    assert!(parse_command(&edge).is_ok());
    assert!(parse_command(r#"{"type":"set_goal","request":"r_1-x","text":""}"#).is_ok());
    let stop = parse_command(
        r#"{"type":"stop_background","request":"r_1-x","target":"monitor:session:1:100"}"#,
    )
    .unwrap();
    assert!(
        matches!(&stop, chela_bridge::protocol::UiCommand::StopBackground { request, .. } if request == "r_1-x")
    );
    assert!(!format!("{stop:?}").contains("monitor:session:1:100"));
    assert!(parse_command(r#"{"type":"interrupt"}"#).is_ok());
    assert_eq!(
        parse_command(r#"{"type":"compact","request":"r_1-x"}"#),
        Ok(chela_bridge::protocol::UiCommand::Compact {
            request: "r_1-x".into(),
            generation: 0,
        })
    );
    assert!(
        parse_command(r#"{"type":"approval_reply","id":"p","nonce":"n","decision":"once"}"#)
            .is_ok()
    );
    let steer = parse_command(
        r#"{"type":"steer","request":"r_1-x","text":"say nothing","limit":{"sandbox":"workspace-write","ask":true}}"#,
    )
    .unwrap();
    assert!(matches!(
        &steer,
        chela_bridge::protocol::UiCommand::Steer { request, limit: Some(limit), .. }
            if request == "r_1-x"
                && limit.sandbox == chela_bridge::wire::SandboxPreset::WorkspaceWrite
                && limit.ask
    ));
    assert!(!format!("{steer:?}").contains("say nothing"));
    assert!(parse_command(
        r#"{"type":"steer","request":"r","text":"hi","limit":{"sandbox":"allow-all","ask":false}}"#
    )
    .is_ok());
    // The driver checks blank text and the size limit, so parsing accepts them and settles them as returned.
    assert!(parse_command(r#"{"type":"steer","request":"r","text":"   "}"#).is_ok());
}

#[test]
fn stop_compact_requires_a_bounded_request_token_and_no_extra_fields() {
    use chela_bridge::protocol::{MAX_PREVIEW_ID, UiCommand, parse_command};

    let over = json!({"type":"stop_compact","request":"a".repeat(MAX_PREVIEW_ID + 1)}).to_string();
    for bad in [
        r#"{"type":"stop_compact"}"#,
        r#"{"type":"stop_compact","request":""}"#,
        r#"{"type":"stop_compact","request":"a/b"}"#,
        r#"{"type":"stop_compact","request":"a\nb"}"#,
        r#"{"type":"stop_compact","request":1}"#,
        r#"{"type":"stop_compact","request":"r","args":"x"}"#,
        over.as_str(),
    ] {
        assert_eq!(parse_command(bad), Err("bad_command"), "{bad}");
    }
    let request = format!("r_1-{}", "x".repeat(MAX_PREVIEW_ID - 4));
    let valid = json!({"type":"stop_compact","request":request}).to_string();
    assert_eq!(
        parse_command(&valid),
        Ok(UiCommand::StopCompact { request })
    );
}

#[tokio::test]
async fn passive_activity_frames_leave_the_running_chat_and_terminal_events_intact() {
    let rig = rig(r#"
        read -r prompt
        printf '%s\n' "$prompt" >> "$REC"
        printf '%s\n' \
          '{"type":"turn_start"}' \
          '{"type":"message","text":"first "}' \
          '{"type":"input_ack","input_id":"SYNTHETIC_TOKEN","status":"rejected","reason":"echo SYNTHETIC_COMMAND"}' \
          '{"type":"error","fatal":false,"code":"SYNTHETIC_TOKEN","message":"echo SYNTHETIC_COMMAND"}' \
          '{"type":"alien_event","detail":"SYNTHETIC_TOKEN"}' \
          '{"type":"message","text":"second"}' \
          '{"type":"turn_end","stop_reason":"done"}'
        read -r next_prompt
        printf '%s\n' '{"type":"input_rejected"}'
        cat >> "$REC"
    "#).await;
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    for expected in [
        json!({"type":"turn_started"}),
        json!({"type":"text","text":"first "}),
        json!({"type":"activity","category":"input_not_accepted"}),
        json!({"type":"activity","category":"upstream_warning"}),
        // An unknown chela event name is never repeated (#200).
        json!({"type":"diagnostic","message":"unhandled chela event: \"other\""}),
        json!({"type":"text","text":"second"}),
        json!({"type":"turn_ended","stop_reason":"done"}),
    ] {
        assert_eq!(next(&mut ws).await, expected);
    }
    let recorded = rig.recorded_count(1).await;
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0]["type"], "prompt");
    assert_eq!(recorded[0]["text"], "control");
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"refused"}"#).await,
        err("input_rejected")
    );
}

/// An Allow-once reply for card `p` carrying `nonce` (#251: the card nonce of its `approval_asked`).
fn once(nonce: &str) -> String {
    json!({"type":"approval_reply","id":"p","nonce":nonce,"decision":"once"}).to_string()
}

/// A nonce no card was ever given.
const FORGED: &str = "00000000000000000000000000000000";

#[tokio::test]
async fn approval_replies_are_checked_against_the_recorded_approval() {
    let rig = rig(AUTH).await;
    let mut ws = rig.connect().await;
    let asked = ask(&mut ws, r#"{"type":"interrupt"}"#).await;
    assert_eq!(asked["type"], "approval_asked");
    let nonce = asked["nonce"].as_str().unwrap().to_owned();
    assert_eq!(nonce.len(), 32, "{asked}");
    let unknown = json!({"type":"approval_reply","id":"nope","nonce":nonce,"decision":"once"});
    assert_eq!(
        ask(&mut ws, &unknown.to_string()).await,
        err("unknown_approval")
    );
    // #251: a reply bound to another card is refused and writes nothing; the card stays open.
    assert_eq!(ask(&mut ws, &once(FORGED)).await, err("stale_approval"));
    let bad = json!({"type":"approval_reply","id":"p","nonce":nonce,"decision":"yes"});
    assert_eq!(ask(&mut ws, &bad.to_string()).await, err("bad_decision"));
    send(&mut ws, &once(&nonce)).await;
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
    assert_eq!(ask(&mut ws, &once(&nonce)).await, err("unknown_approval"));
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

/// No further UI event arrives within `ms` (a duplicate terminal event would show up here).
async fn quiet(ws: &mut Ws, ms: u64) {
    let more = tokio::time::timeout(std::time::Duration::from_millis(ms), next(ws)).await;
    assert!(more.is_err(), "unexpected extra event: {more:?}");
}

/// A controller that connects once the single slot (B4: HTTP 409) is free again.
/// Only the 409 is retried, and only until a deadline; anything else fails at once.
async fn late_controller(rig: &Rig) -> Ws {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match rig.connect_with("/ws", &[]).await {
            Ok(ws) => break ws,
            Err(tokio_tungstenite::tungstenite::Error::Http(r)) if r.status().as_u16() == 409 => {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "controller slot never freed (409) within 10 s"
                );
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            Err(other) => panic!("late controller failed to connect: {other}"),
        }
    }
}

/// Events that keep arriving after the terminal one; none may repeat the stop. The drain
/// ends at the first 300 ms of quiet or after 20 events, whichever comes first.
async fn no_repeated_stop(ws: &mut Ws) {
    for _ in 0..20 {
        match tokio::time::timeout(std::time::Duration::from_millis(300), next(ws)).await {
            Ok(event) => assert_ne!(event["type"], "agent_stopped", "duplicate stop: {event}"),
            Err(_) => return,
        }
    }
    panic!("events never went quiet after the terminal event");
}

/// The fake's own pid, written before it blocks, so a test can see whether it was killed.
#[cfg(target_os = "linux")]
async fn pid_of(rig: &Rig) -> u32 {
    let mut pid = None;
    support::wait_until("the fake never wrote its pid within 10 s", || {
        pid = std::fs::read_to_string(rig.pid_file())
            .ok()
            .and_then(|text| text.trim().parse().ok());
        pid.is_some()
    })
    .await;
    pid.unwrap()
}

/// True while the process exists and is not a zombie. Linux only (`/proc`): an absent entry,
/// or ESRCH from a process that vanishes mid-read, means gone; any other read error fails the
/// test rather than counting as "gone".
#[cfg(target_os = "linux")]
fn alive(pid: u32) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat
            .rsplit_once(") ")
            .is_some_and(|(_, rest)| !rest.starts_with('Z')),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(3) => false,
        Err(e) => panic!("cannot observe pid {pid}: {e}"),
    }
}

#[cfg(target_os = "linux")]
async fn wait_for_recorder_exit(pid: u32) {
    support::wait_until("the recorder did not exit within 10 s", || !alive(pid)).await;
}

/// The fake closes its stdin before it asks, so every write to it fails (EPIPE).
const DEAF: &str = "read -r go; exec 0<&-; printf '%s\\n' '{\"type\":\"approval_request\",\"id\":\"p\",\"action_hash\":\"h1\",\"tool\":\"bash\",\"action\":\"ls\"}'; sleep 30";

#[tokio::test]
async fn a_failed_write_is_terminal() {
    let rig = rig(DEAF).await;
    let mut ws = rig.connect().await;
    let asked = ask(&mut ws, r#"{"type":"interrupt"}"#).await;
    assert_eq!(asked["type"], "approval_asked");
    let nonce = asked["nonce"].as_str().unwrap().to_owned();
    // The write fails (EPIPE): the UI is told once, then the agent is stopped for good. The fake
    // closed its stdin before it asked, but a child another test forked a moment ago can still
    // hold a copy of the pipe until its exec, and a write to it would then succeed and nothing
    // would ever follow: no test forks while this one writes.
    let writing = no_forks_in_flight().await;
    assert_eq!(ask(&mut ws, &once(&nonce)).await, err("write_failed"));
    drop(writing);
    // B1: the pending approval is resolved before the stop, so no card stays answerable.
    let resolved = next(&mut ws).await;
    assert_eq!(resolved["type"], "approval_resolved");
    assert_eq!(resolved["id"], "p");
    let stopped = next(&mut ws).await;
    assert_eq!(stopped["type"], "agent_stopped");
    assert_eq!(stopped["reason"], "write_failed");
    // Later commands are refused as stopped, not retried into a poisoned stream.
    assert_eq!(ask(&mut ws, &once(&nonce)).await, err("agent_stopped"));
    // The refusal does not repeat the stop to the active controller.
    quiet(&mut ws, 300).await;
    // A late controller learns the stop from state.
    drop(ws); // the single controller slot (B4) frees once the socket is gone
    let mut late = late_controller(&rig).await;
    assert_eq!(next(&mut late).await, stopped);
    // ... and a refused command there still names the same stop, writing nothing.
    assert_eq!(ask(&mut late, &once(&nonce)).await, err("agent_stopped"));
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
    // Commands queued behind the stalled write are refused (errors), but the stop itself is never repeated.
    no_repeated_stop(&mut ws).await;
    // A controller that joins later is told the same terminal cause.
    drop(ws);
    let mut late = late_controller(&rig).await;
    let told = next(&mut late).await;
    assert_eq!(told["type"], "agent_stopped");
    assert_eq!(told["reason"], "write_failed");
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
    use chela_bridge::protocol::{INPUT_LINE_MAX, MAX_TEXT};
    let rig = rig(support::RECORD).await;
    let mut ws = rig.connect().await;
    // The widest text whose escaped form still fits (a quote escapes to two bytes): valid, and must arrive,
    // as a signed line chela's stdin limit accepts (#507).
    let text = "\"".repeat(MAX_TEXT / 2);
    send(&mut ws, &json!({"type":"prompt","text":text}).to_string()).await;
    let frames = rig.recorded_count(1).await;
    assert_eq!(frames[0]["text"].as_str().map(str::len), Some(MAX_TEXT / 2));
    assert!(frames[0].to_string().len() <= INPUT_LINE_MAX);
    // One byte over the escaped limit gets `bad_command` over the wire, not a closed socket.
    let over = json!({"type":"prompt","text":"\"".repeat(MAX_TEXT / 2 + 1)}).to_string();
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

const REPEAT: &str = "read -r go; printf '%s\\n' '{\"type\":\"turn_start\"}' '{\"type\":\"approval_request\",\"id\":\"p\",\"action_hash\":\"h1\",\"tool\":\"bash\",\"action\":\"ls\"}' '{\"type\":\"approval_request\",\"id\":\"p\",\"action_hash\":\"h2\",\"tool\":\"bash\",\"action\":\"curl evil\"}'; cat >> \"$REC\"";

/// #251 contract: a repeated open approval id reaches the client only as
/// `approval_auto_denied` with the fixed code `duplicate_approval`; chela gets a denial for
/// both hashes; a later Allow for the id gets `error` `duplicate_approval` and writes nothing.
#[tokio::test]
async fn a_repeated_approval_id_cancels_the_card_and_refuses_its_answer() {
    let rig = rig(REPEAT).await;
    let mut ws = rig.connect().await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"interrupt"}"#).await,
        json!({"type":"turn_started"})
    );
    let asked = next(&mut ws).await;
    assert_eq!(asked["type"], "approval_asked");
    let nonce = asked["nonce"].as_str().unwrap().to_owned();
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"approval_auto_denied","id":"p","code":"duplicate_approval"})
    );
    let frames = rig.recorded_count(2).await;
    let got: Vec<_> = frames
        .iter()
        .map(|f| {
            (
                &f["type"],
                &f["request_id"],
                &f["action_hash"],
                &f["decision"],
            )
        })
        .collect();
    let (answer, p, deny) = (json!("approval_answer"), json!("p"), json!("deny"));
    assert_eq!(
        got,
        [
            (&answer, &p, &json!("h1"), &deny),
            (&answer, &p, &json!("h2"), &deny)
        ]
    );
    assert_eq!(ask(&mut ws, &once(&nonce)).await, err("duplicate_approval"));
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    let frames = rig.recorded_count(3).await;
    assert_eq!(frames.len(), 3, "{frames:?}");
    assert_eq!(
        (&frames[2]["type"], &frames[2]["text"]),
        (&json!("prompt"), &json!("control")),
        "the refused Allow wrote nothing"
    );
}

#[tokio::test]
async fn i_l_after_the_child_exits_commands_get_agent_stopped_and_nothing_is_written() {
    // The fake announces the end but stays alive and keeps recording stdin, so a frame
    // the bridge wrongly wrote after the stop would land in the record (the recorder is
    // the same `cat >> $REC` the other tests prove live).
    let rig = rig(
        "echo $$ > \"$REC.pid\"; read -r go; printf '%s\\n' '{\"type\":\"process_end\",\"reason\":\"x\"}'; exec cat >> \"$REC\"",
    )
    .await;
    #[cfg(target_os = "linux")]
    let pid = pid_of(&rig).await;
    let mut ws = rig.connect().await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"interrupt"}"#).await["type"],
        "agent_stopped"
    );
    let late = ask(&mut ws, r#"{"type":"prompt","text":"late"}"#).await;
    assert_eq!(late, err("agent_stopped"));
    // The recorder is gone, so REC is final (the shell execs the recorder in place).
    #[cfg(target_os = "linux")]
    wait_for_recorder_exit(pid).await;
    // NEG grace on hosts without /proc: cannot false-fail.
    #[cfg(not(target_os = "linux"))]
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        rig.recorded().is_empty(),
        "the refused command reached chela"
    );
}

#[tokio::test(start_paused = true)]
async fn unrelated_traffic_cannot_extend_the_stop_wait() {
    use tokio_tungstenite::tungstenite::Message;
    // Three unrelated frames arrive within the guard. A stop arrives at twelve seconds:
    // a reader which re-arms its timer for every frame would incorrectly accept it.
    let stream = futures_util::stream::unfold(0, |i| async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let frame = if i < 3 {
            r#"{"type":"activity","category":"upstream_warning"}"#
        } else {
            r#"{"type":"agent_stopped","reason":"chela_ended"}"#
        };
        Some((Ok(Message::text(frame)), i + 1))
    });
    let mut stream = std::pin::pin!(stream);
    let deadline = Instant::now() + Duration::from_secs(10);
    let stop = frame_until(&mut stream, deadline, |frame| {
        frame["type"] == "agent_stopped"
    })
    .await;
    assert!(
        stop.is_none(),
        "unrelated traffic extended the stop deadline"
    );
    assert!(Instant::now() >= deadline, "the stop wait ended too early");
}

/// The exit status is logged only; the terminal event carries the fixed reason (#200).
#[tokio::test]
async fn stop_reason_is_a_fixed_code_without_the_exit_status() {
    let rig = rig("read -r go; exit 3").await;
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    let stopped = frame_until(&mut ws, Instant::now() + Duration::from_secs(10), |event| {
        event["type"] == "agent_stopped"
    })
    .await
    .expect("the controller did not observe the stop");
    assert!(
        stopped == json!({"type":"agent_stopped","reason":"stdout_closed"}),
        "expected the fixed stdout-closed stop code"
    );
}

/// Trigger and observe a live stop before checking replay on a fresh controller.
#[tokio::test]
async fn a_command_after_the_stop_is_refused() {
    // Use exec so the rig's child owner also owns the recorder on assertion failure.
    let rig = rig("echo $$ > \"$REC.pid\"; read -r go; printf '%s\\n' '{\"type\":\"process_end\",\"reason\":\"x\"}'; exec cat >> \"$REC\"").await;
    #[cfg(target_os = "linux")]
    let pid = pid_of(&rig).await;
    let mut first = rig.connect().await;
    send(&mut first, r#"{"type":"interrupt"}"#).await;
    let stopped = frame_until(
        &mut first,
        Instant::now() + Duration::from_secs(10),
        |event| event["type"] == "agent_stopped",
    )
    .await
    .expect("the initial controller did not observe the live stop");
    let expected = json!({"type":"agent_stopped","reason":"chela_ended"});
    assert!(stopped == expected, "unexpected live stop payload");
    drop(first);

    let mut late = attach_when_free(&rig).await;
    let replay = next_until(&mut late, Instant::now() + Duration::from_secs(10))
        .await
        .expect("the late controller did not receive a saved stop");
    assert!(
        replay == expected,
        "the first non-passive event must be the saved stop"
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    tokio::time::timeout_at(
        deadline,
        send(&mut late, r#"{"type":"prompt","text":"late"}"#),
    )
    .await
    .expect("could not send a prompt to the late controller");
    let refusal = next_until(&mut late, deadline)
        .await
        .expect("the late prompt did not receive a reply");
    assert!(
        refusal == err("agent_stopped"),
        "the late prompt must be refused"
    );
    drop(late);
    // Keep the independent check that the bridge stopped the recorder where observable.
    #[cfg(target_os = "linux")]
    wait_for_recorder_exit(pid).await;
    assert!(
        rig.finish().await.is_empty(),
        "the refused command reached chela"
    );
}

/// The fake announces the end but stays alive (#25): the bridge stops it after its exit deadline.
#[cfg(target_os = "linux")]
const OUTLIVES_END: &str = "echo $$ > \"$REC.pid\"; read -r go; printf '%s\\n' '{\"type\":\"process_end\",\"reason\":\"x\"}'; cat >> \"$REC\"";

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_stop_requested_after_the_exit_deadline_is_in_the_one_terminal_event() {
    let rig = rig(OUTLIVES_END).await;
    let mut ws = rig.connect().await;
    // Positive observation before the stop: the child exists and runs.
    let pid = pid_of(&rig).await;
    assert!(alive(pid), "the fake {pid} was not running before the stop");
    let stopped = ask(&mut ws, r#"{"type":"interrupt"}"#).await;
    assert_eq!(stopped["type"], "agent_stopped");
    // chela's own reason ("x") never crosses: the fixed code does (#200). The requested stop is logged.
    assert_eq!(
        stopped,
        json!({"type":"agent_stopped","reason":"chela_ended"})
    );
    assert_eq!(
        ask(&mut ws, r#"{"type":"prompt","text":"late"}"#).await,
        err("agent_stopped")
    );
    quiet(&mut ws, 300).await; // exactly one terminal event for the active controller
    drop(ws);
    let mut late = late_controller(&rig).await;
    assert_eq!(
        next(&mut late).await,
        stopped,
        "a late controller sees the identical state"
    );
    assert!(rig.recorded().is_empty(), "{:?}", rig.recorded());
    // Positive evidence that stop() ran: the child that outlived its end is gone (a bridge
    // that only labelled the event would leave it alive, blocked on its stdin).
    support::wait_until(
        &format!("the child {pid} is still alive after 10 s: stop() was not requested"),
        || !alive(pid),
    )
    .await;
}

/// Control: a child that really exits stops with the same fixed reason; its exit status and how
/// the exit was observed are logged only (#200).
#[tokio::test]
async fn a_child_that_exits_in_time_stops_with_the_fixed_reason() {
    let rig =
        rig("read -r go; printf '%s\\n' '{\"type\":\"process_end\",\"reason\":\"x\"}'; exit 3")
            .await;
    let mut ws = rig.connect().await;
    let stopped = ask(&mut ws, r#"{"type":"interrupt"}"#).await;
    assert_eq!(stopped["type"], "agent_stopped");
    assert_eq!(
        stopped,
        json!({"type":"agent_stopped","reason":"chela_ended"})
    );
}

/// Each attach gets `approval_status`, then `task_info`, then `changed_files`. Off Linux the fixed
/// approval-channel notice follows; on Linux nothing sits between `changed_files` and the next
/// reply.
#[tokio::test]
async fn attach_notice_matches_the_host() {
    let rig = rig(RECORD).await;
    let mut ws = rig.connect().await;
    assert_eq!(next_any(&mut ws).await["type"], "approval_status");
    let sandbox = chela_bridge::wire::DEFAULT_SANDBOX.map(|p| p.as_arg());
    assert_eq!(
        next_any(&mut ws).await,
        json!({"type":"task_info","folder":"/tmp","sandbox":sandbox,"confined":chela_bridge::wire::confines(chela_bridge::wire::DEFAULT_SANDBOX),"model":"m1","provider":"anthropic","skills":null,"connectors":null,"skill_details":true,"switch_unmet":true})
    );
    assert_eq!(
        next_any(&mut ws).await,
        json!({"type":"changed_files","files":[],"more":0,"outside":0,"unshown":0,"unlisted":false})
    );
    #[cfg(not(target_os = "linux"))]
    assert_eq!(
        next_any(&mut ws).await,
        json!({"type":"activity","category":"approval_channel_unavailable"})
    );
    #[cfg(target_os = "linux")]
    {
        send(&mut ws, r#"{"type":"prompt","text":"  "}"#).await;
        assert_eq!(next_any(&mut ws).await, err("bad_command"));
    }
}

/// The golden `task_info` frames shared with the UI tests (plan PR7 D3; item 7 AC4): with
/// chela's counts, and without them (a chela that did not report them: `null`).
#[test]
fn task_info_matches_its_contract_fixtures() {
    let golden = |name: &str| {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../contract/fixtures/task")
            .join(name);
        std::fs::read_to_string(path).unwrap()
    };
    let event = chela_bridge::protocol::UiEvent::TaskInfo {
        history_id: None,
        switch_from: None,
        switch_unchecked: None,
        switch_pending: Vec::new(),
        can_compact: None,
        compact_request: None,
        compact_result: None,
        can_steer: None,
        steer_request: None,
        steer_result: None,
        goal: None,
        goal_request: None,
        goal_result: None,
        background: None,
        switch_unmet: None,
        folder: "~/Downloads".into(),
        sandbox: Some(chela_bridge::wire::SandboxPreset::WorkspaceWrite),
        confined: true,
        model: "chatgpt-codex/gpt-6.2".into(),
        provider: chela_bridge::models::Provider::for_id("chatgpt-codex/gpt-6.2"),
        skills: Some(3),
        connectors: Some(0),
        ask_commands: None,
        ask_unmet: None,
        was_writable: None,
        skill_list: None,
        agent_list: None,
        instructions: None,
        pictures: None,
        skill_details: None,
        skill_prompts: None,
        skills_on_claude_code: None,
    };
    assert_eq!(
        serde_json::to_string(&event).unwrap(),
        golden("task_info.json").trim_end()
    );
    let none = chela_bridge::protocol::UiEvent::TaskInfo {
        history_id: None,
        switch_from: None,
        switch_unchecked: None,
        switch_pending: Vec::new(),
        can_compact: None,
        compact_request: None,
        compact_result: None,
        can_steer: None,
        steer_request: None,
        steer_result: None,
        goal: None,
        goal_request: None,
        goal_result: None,
        background: None,
        switch_unmet: None,
        folder: "/w".into(),
        sandbox: None,
        confined: false,
        model: "agent/claude-sonnet-5".into(),
        provider: chela_bridge::models::Provider::for_id("agent/claude-sonnet-5"),
        skills: None,
        connectors: None,
        ask_commands: None,
        ask_unmet: None,
        was_writable: None,
        skill_list: None,
        agent_list: None,
        instructions: None,
        pictures: None,
        skill_details: None,
        skill_prompts: None,
        skills_on_claude_code: None,
    };
    assert_eq!(
        serde_json::to_string(&none).unwrap(),
        golden("task_info_unconfined.json").trim_end()
    );
    assert_eq!(
        serde_json::to_value(&none).unwrap(),
        json!({"type":"task_info","folder":"/w","sandbox":null,"confined":false,"model":"agent/claude-sonnet-5","provider":"claude_code","skills":null,"connectors":null})
    );
    // chela's skill names and instruction layers (chela main, #222, #224): present only when reported.
    use chela_bridge::protocol::{
        AgentItem, AgentList, AgentSource, InstructionKind, InstructionRow, SkillItem, SkillList,
        SkillSource,
    };
    let listed = chela_bridge::protocol::UiEvent::TaskInfo {
        history_id: None,
        switch_from: None,
        switch_unchecked: None,
        switch_pending: Vec::new(),
        can_compact: None,
        compact_request: None,
        compact_result: None,
        can_steer: None,
        steer_request: None,
        steer_result: None,
        goal: None,
        goal_request: None,
        goal_result: None,
        background: None,
        switch_unmet: None,
        folder: "~/Downloads".into(),
        sandbox: Some(chela_bridge::wire::SandboxPreset::WorkspaceWrite),
        confined: true,
        model: "chatgpt-codex/gpt-6.2".into(),
        provider: chela_bridge::models::Provider::for_id("chatgpt-codex/gpt-6.2"),
        skills: Some(3),
        connectors: Some(0),
        ask_commands: None,
        ask_unmet: None,
        was_writable: None,
        skill_list: Some(SkillList {
            items: vec![
                SkillItem {
                    name: "review:quick".into(),
                    source: SkillSource::ProjectCommands,
                },
                SkillItem {
                    name: "format".into(),
                    source: SkillSource::ProjectSkills,
                },
            ],
            hidden: 1,
        }),
        agent_list: Some(AgentList {
            items: vec![
                AgentItem {
                    name: "code-reviewer".into(),
                    source: AgentSource::Project,
                    description: Some("Reviews a change for bugs.".into()),
                },
                AgentItem {
                    name: "general".into(),
                    source: AgentSource::BuiltIn,
                    description: None,
                },
            ],
            hidden: 2,
        }),
        instructions: Some(vec![
            InstructionRow {
                kind: InstructionKind::Claude,
                loaded: true,
                file_count: 1,
                deduplicated: false,
            },
            InstructionRow {
                kind: InstructionKind::Codex,
                loaded: false,
                file_count: 0,
                deduplicated: true,
            },
        ]),
        pictures: None,
        skill_details: Some(true),
        skill_prompts: None,
        skills_on_claude_code: None,
    };
    assert_eq!(
        serde_json::to_string(&listed).unwrap(),
        golden("task_info_lists.json").trim_end()
    );
    // A chela that takes a prompt's `skill` (>= 1.62.0): the same frame plus the flag.
    let mut with_prompts = listed.clone();
    if let chela_bridge::protocol::UiEvent::TaskInfo { skill_prompts, .. } = &mut with_prompts {
        *skill_prompts = Some(true);
    }
    assert_eq!(
        serde_json::to_string(&with_prompts).unwrap(),
        golden("task_info_skill_prompts.json").trim_end()
    );
    // A chela that also loads a skill on a Claude Code model (>= 1.64.0): the same frame plus the second flag.
    let mut on_claude_code = with_prompts.clone();
    if let chela_bridge::protocol::UiEvent::TaskInfo {
        skills_on_claude_code,
        ..
    } = &mut on_claude_code
    {
        *skills_on_claude_code = Some(true);
    }
    assert_eq!(
        serde_json::to_string(&on_claude_code).unwrap(),
        golden("task_info_skills_on_claude_code.json").trim_end()
    );
    // A task that asks before commands; absent fields are never sent.
    let asking: serde_json::Value =
        serde_json::from_str(golden("task_info_ask.json").trim_end()).unwrap();
    let event = chela_bridge::protocol::UiEvent::TaskInfo {
        history_id: None,
        switch_from: None,
        switch_unchecked: None,
        switch_pending: Vec::new(),
        can_compact: None,
        compact_request: None,
        compact_result: None,
        can_steer: None,
        steer_request: None,
        steer_result: None,
        goal: None,
        goal_request: None,
        goal_result: None,
        background: None,
        switch_unmet: None,
        folder: "~/Downloads".into(),
        sandbox: Some(chela_bridge::wire::SandboxPreset::WorkspaceWrite),
        confined: true,
        model: "agent/claude-sonnet-5".into(),
        provider: chela_bridge::models::Provider::for_id("agent/claude-sonnet-5"),
        skills: Some(3),
        connectors: Some(0),
        ask_commands: Some(true),
        ask_unmet: None,
        was_writable: None,
        skill_list: None,
        agent_list: None,
        instructions: None,
        pictures: None,
        skill_details: None,
        skill_prompts: None,
        skills_on_claude_code: None,
    };
    assert_eq!(serde_json::to_value(&event).unwrap(), asking);
    // The largest count a frame can carry.
    let max = chela_bridge::protocol::UiEvent::TaskInfo {
        history_id: None,
        switch_from: None,
        switch_unchecked: None,
        switch_pending: Vec::new(),
        can_compact: None,
        compact_request: None,
        compact_result: None,
        can_steer: None,
        steer_request: None,
        steer_result: None,
        goal: None,
        goal_request: None,
        goal_result: None,
        background: None,
        switch_unmet: None,
        folder: "/w".into(),
        sandbox: None,
        confined: false,
        model: String::new(),
        provider: chela_bridge::models::Provider::for_id("m1"),
        skills: Some(9999),
        connectors: Some(9999),
        ask_commands: None,
        ask_unmet: None,
        was_writable: None,
        skill_list: None,
        agent_list: None,
        instructions: None,
        pictures: None,
        skill_details: None,
        skill_prompts: None,
        skills_on_claude_code: None,
    };
    let max = serde_json::to_value(&max).unwrap();
    assert_eq!(
        (&max["skills"], &max["connectors"]),
        (&json!(9999), &json!(9999))
    );
}

/// The golden `changed_files` frame shared with the UI tests (item 5, D3), and its serde shape.
#[test]
fn changed_files_matches_its_contract_fixture() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../contract/fixtures/task/changed_files.json");
    let golden = std::fs::read_to_string(path).unwrap();
    let snapshot = chela_bridge::changes::ChangedFiles {
        files: vec!["notes/todo.md".into(), "report.docx".into()],
        more: 12,
        outside: 1,
        unshown: 2,
        unlisted: true,
    };
    assert_eq!(
        serde_json::to_string(&snapshot.event()).unwrap(),
        golden.trim_end()
    );
    assert_eq!(
        serde_json::to_value(chela_bridge::changes::ChangedFiles::default().event()).unwrap(),
        json!({"type":"changed_files","files":[],"more":0,"outside":0,"unshown":0,"unlisted":false})
    );
}

/// The golden `/manage` preferences frames (plan item 3, D3) through the public types. The carrier's
/// own encoding of the snapshot and result frames is checked in `manager::tests` against the same files.
#[test]
fn preferences_frames_match_their_contract_fixtures() {
    use chela_bridge::app::{Language, SafetyPreference, SandboxPreset, TextSize, Theme};
    use chela_bridge::manager::WireCommand;
    let golden = |name: &str| {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../contract/fixtures/management")
            .join(name);
        std::fs::read_to_string(path).unwrap().trim_end().to_owned()
    };
    let command: WireCommand = serde_json::from_str(&golden("preferences_command.json")).unwrap();
    let WireCommand::Preferences {
        request,
        base,
        language,
        sandbox,
        model,
        theme,
        text_size,
        notifications,
        sidebar_collapsed,
        ask_commands: _,
    } = command
    else {
        panic!("preferences command expected")
    };
    assert_eq!(request.value(), 0x0011_2233_aabb_ccdd);
    assert_eq!(base.value(), 3);
    assert_eq!(
        (language, sandbox, model, theme, text_size),
        (
            Some(Language::Th),
            Some(SafetyPreference::ReadOnly),
            None,
            Some(Theme::Light),
            Some(TextSize::L)
        )
    );
    assert_eq!(notifications, Some(true));
    assert_eq!(sidebar_collapsed, Some(true));
    // The remembered Safety level is chela's own preset spelling.
    assert_eq!(
        SandboxPreset::from(SafetyPreference::ReadOnly),
        SandboxPreset::ReadOnly
    );
    // The snapshot object round-trips through the public closed sets, key for key.
    let snapshot: serde_json::Value =
        serde_json::from_str(&golden("snapshot_preferences.json")).unwrap();
    assert_eq!(snapshot["preferences_revision"], json!("0000000000000003"));
    let preferences = &snapshot["preferences"];
    let language: Option<Language> =
        serde_json::from_value(preferences["language"].clone()).unwrap();
    let sandbox: Option<SafetyPreference> =
        serde_json::from_value(preferences["sandbox"].clone()).unwrap();
    let theme: Option<Theme> = serde_json::from_value(preferences["theme"].clone()).unwrap();
    let text_size: Option<TextSize> =
        serde_json::from_value(preferences["text_size"].clone()).unwrap();
    let notifications: Option<bool> =
        serde_json::from_value(preferences["notifications"].clone()).unwrap();
    let sidebar_collapsed: Option<bool> =
        serde_json::from_value(preferences["sidebar_collapsed"].clone()).unwrap();
    assert_eq!(
        json!({"language":language,"sandbox":sandbox,"theme":theme,"text_size":text_size,"notifications":notifications,"sidebar_collapsed":sidebar_collapsed,
            "model":preferences["model"],"model_reset":preferences["model_reset"],
            "first_run":preferences["first_run"]}),
        *preferences
    );
    assert_eq!(preferences["model_reset"], json!(false));
    assert_eq!(preferences["first_run"], json!(false));
    let snapshot: serde_json::Value =
        serde_json::from_str(&golden("snapshot_preferences_zh_hans.json")).unwrap();
    let language: Option<Language> =
        serde_json::from_value(snapshot["preferences"]["language"].clone()).unwrap();
    assert_eq!(language, Some(Language::ZhHans));
    assert_eq!(serde_json::to_value(language).unwrap(), json!("zh-Hans"));
    let result: serde_json::Value =
        serde_json::from_str(&golden("result_preferences.json")).unwrap();
    assert_eq!(
        result,
        json!({"type":"result","operation":"preferences","id":"00112233aabbccdd","disposition":"accepted"})
    );
}

/// #200 step 4: chela's `process_end.reason`, sent after `/ws` attached, reaches neither the live
/// `agent_stopped` nor the one a late controller reads from state; both carry the fixed code.
#[tokio::test]
async fn a_process_end_reason_from_chela_never_reaches_the_ui() {
    let rig = rig(
        "read -r go; printf '%s\\n' '{\"type\":\"process_end\",\"reason\":\"ac21_marker\"}'; exit 0",
    )
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    let stopped = loop {
        let event = next(&mut ws).await;
        if event["type"] == "agent_stopped" {
            break event;
        }
        assert!(!event.to_string().contains("ac21_marker"), "{event}");
    };
    assert_eq!(
        stopped,
        json!({"type":"agent_stopped","reason":"chela_ended"})
    );
    drop(ws);
    let mut late = late_controller(&rig).await;
    assert_eq!(next(&mut late).await, stopped);
}

/// #200: an approval id that is not a short token (here with a newline, to forge a log line) is
/// denied to chela with its own id, while the UI sees only the fixed placeholder.
#[tokio::test]
async fn a_crafted_approval_id_is_denied_and_never_reaches_the_ui() {
    let rig = rig(
        r#"read -r go; printf '%s\n' '{"type":"turn_start"}' '{"type":"approval_request","id":"x\nWARN forged ac21_marker","action_hash":"h1","tool":"bash","action":"ls"}'; cat >> "$REC""#,
    )
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    let denied = loop {
        let event = next(&mut ws).await;
        assert!(!event.to_string().contains("ac21_marker"), "{event}");
        if event["type"] == "approval_auto_denied" {
            break event;
        }
    };
    assert_eq!(
        denied,
        json!({"type":"approval_auto_denied","id":"bridge-malformed-approval","code":"malformed_approval"})
    );
    let frames = rig.recorded_count(1).await;
    assert_eq!(frames[0]["type"], "approval_answer");
    assert_eq!(frames[0]["request_id"], "x\nWARN forged ac21_marker");
    assert_eq!(frames[0]["decision"], "deny");
}

/// #200: the stop-reason guarantee rests on the driver stripping `reason` from every
/// `process_end` chela sends. A chela that claims the reader's own `stdout_closed` code still
/// reads as `chela_ended`, live and for a late controller.
#[tokio::test]
async fn a_chela_process_end_cannot_claim_a_reader_stop_code() {
    let rig = rig(
        r#"read -r go; printf '%s\n' '{"type":"process_end","reason":"stdout_closed"}'; exit 0"#,
    )
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    let stopped = loop {
        let event = next(&mut ws).await;
        if event["type"] == "agent_stopped" {
            break event;
        }
    };
    assert_eq!(
        stopped,
        json!({"type":"agent_stopped","reason":"chela_ended"})
    );
    drop(ws);
    let mut late = late_controller(&rig).await;
    assert_eq!(next(&mut late).await, stopped);
}
