//! Item 5 (T5): the `changed_files` snapshot over a real controller socket. Like
//! `approval_status`, it is state, not an event: sent on attach, on every change, after a lag,
//! and to a later socket on the same task.
#![cfg(unix)]
mod support;
use serde_json::{Value, json};
use std::time::Duration;
use support::{Ws, next_any, rig, send};

const PROMPT: &str = r#"{"type":"prompt","text":"go"}"#;

fn empty() -> Value {
    json!({"type":"changed_files","files":[],"more":0,"outside":0,"unshown":0,"unlisted":false})
}

/// The bash run leaves `unlisted` set; where commands are confined to the folder, the folder
/// comparison after the turn finds nothing else changed and clears it (#215).
fn unlisted() -> bool {
    !chela_bridge::wire::folder_confined()
}

fn done() -> Value {
    json!({"type":"changed_files","files":["b.txt","notes/a.md"],"more":0,"outside":1,"unshown":0,"unlisted":unlisted()})
}

/// One turn: two in-folder writes (relative to the rig's folder), one outside, a read, a bash run. The list
/// is most recent first.
fn turn() -> String {
    let lines = [
        r#"{"type":"turn_start"}"#,
        r#"{"type":"tool_call","id":"w1","name":"write_file","input":"{\"path\":\"notes/a.md\",\"content\":\"x\"}"}"#,
        r#"{"type":"tool_result","id":"w1","output":"ok","is_error":false}"#,
        r#"{"type":"tool_call","id":"r1","name":"read_file","input":"{\"path\":\"secret.txt\"}"}"#,
        r#"{"type":"tool_result","id":"r1","output":"ok","is_error":false}"#,
        r#"{"type":"tool_call","id":"w2","name":"edit_file","input":"{\"path\":\"b.txt\",\"old_string\":\"a\",\"new_string\":\"b\"}"}"#,
        r#"{"type":"tool_result","id":"w2","output":"ok","is_error":false}"#,
        r#"{"type":"tool_call","id":"w3","name":"write_file","input":"{\"path\":\"/etc/elsewhere\",\"content\":\"x\"}"}"#,
        r#"{"type":"tool_result","id":"w3","output":"ok","is_error":false}"#,
        r#"{"type":"tool_call","id":"b1","name":"bash","input":"{\"command\":\"true\"}"}"#,
        r#"{"type":"tool_result","id":"b1","output":"","is_error":false}"#,
        r#"{"type":"turn_end","stop_reason":"end_turn"}"#,
    ];
    let quoted: Vec<String> = lines.iter().map(|l| format!("'{l}'")).collect();
    format!(
        "read -r go; printf '%s\\n' {}; cat >> \"$REC\"",
        quoted.join(" ")
    )
}

/// Frames until the first `changed_files`.
async fn snapshot_of(ws: &mut Ws) -> Value {
    loop {
        let frame = next_any(ws).await;
        if frame["type"] == "changed_files" {
            return frame;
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

#[tokio::test]
async fn attach_live_updates_and_a_later_socket_share_one_list() {
    let rig = rig(&turn()).await;
    let mut first = rig.connect().await;
    assert_eq!(snapshot_of(&mut first).await, empty(), "attach snapshot");
    send(&mut first, PROMPT).await;
    // Read until both the turn's end and the final list arrived (they race: event vs state).
    let (mut ended, mut seen) = (false, vec![empty()]);
    while !(ended && seen.last() == Some(&done())) {
        let frame = tokio::time::timeout(Duration::from_secs(5), next_any(&mut first))
            .await
            .expect("the turn never finished");
        ended |= frame["type"] == "turn_ended";
        if frame["type"] == "changed_files" {
            assert_ne!(
                seen.last(),
                Some(&frame),
                "a snapshot is sent only on a change"
            );
            assert_eq!(frame.as_object().unwrap().len(), 6, "fixed shape: {frame}");
            seen.push(frame);
        }
    }
    // The read and the turn's other events changed nothing: at most the 4 real changes, then
    // the folder comparison's one.
    assert!(seen.len() <= 6, "{seen:?}");
    drop(first);
    let mut late = attach_when_free(&rig).await;
    assert_eq!(
        snapshot_of(&mut late).await,
        done(),
        "a later socket gets the same list"
    );
}

/// The list survives a lag: `events_lost` is followed by the approval and changed-files snapshots.
#[tokio::test]
async fn a_lagged_controller_is_resent_the_list() {
    let rig = rig(&turn()).await;
    let mut ws = rig.connect().await;
    assert_eq!(snapshot_of(&mut ws).await, empty());
    send(&mut ws, PROMPT).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    // The turn's end and the final list race (the folder comparison lands after the turn);
    // wait for both so nothing else is in flight, then flood past capacity.
    let (mut ended, mut filled) = (false, false);
    while !(ended && filled) {
        let frame = tokio::time::timeout_at(deadline, next_any(&mut ws))
            .await
            .expect("the turn never finished");
        ended |= frame["type"] == "turn_ended";
        filled |= frame == done();
    }
    for _ in 0..300 {
        let _ = rig
            .events()
            .send(chela_bridge::protocol::UiEvent::Thinking { text: "x".into() });
    }
    loop {
        let frame = tokio::time::timeout_at(deadline, next_any(&mut ws))
            .await
            .expect("the controller never reported events_lost");
        if frame["code"] == "events_lost" {
            break;
        }
    }
    assert_eq!(next_any(&mut ws).await["type"], "approval_status");
    assert_eq!(
        next_any(&mut ws).await,
        done(),
        "the lag batch resends the list"
    );
    let want = chela_bridge::changes::ChangedFiles {
        files: vec!["b.txt".into(), "notes/a.md".into()],
        more: 0,
        outside: 1,
        unshown: 0,
        unlisted: unlisted(),
    };
    assert_eq!(
        *rig.changes().borrow(),
        want,
        "the driver's watch holds the same list"
    );
}
