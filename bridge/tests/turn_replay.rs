//! #467: a socket that attaches mid-turn is replayed the turn and its steps, and one that attaches after
//! the turn ended is not (it would be stuck busy). Read until the attach's last frame (`changed_files`),
//! never by time.
#![cfg(unix)]
mod support;
use serde_json::Value;
use support::{Ws, attach_when_free, next_any, rig, send};

const PROMPT: &str = r#"{"type":"prompt","text":"go"}"#;

fn lines(extra: &[&str]) -> String {
    let mut all = vec![
        r#"{"type":"turn_start"}"#,
        r#"{"type":"tool_call","id":"a","name":"read_file","input":"{\"path\":\"/x/notes.md\"}"}"#,
        r#"{"type":"tool_result","id":"a","output":"SECRET-BODY","is_error":false}"#,
        r#"{"type":"tool_call","id":"b","name":"bash","input":"{\"command\":\"APP_CONTEXT=prefix/opaque-value ls\"}"}"#,
    ];
    all.extend_from_slice(extra);
    let quoted: Vec<String> = all.iter().map(|l| format!("'{l}'")).collect();
    format!(
        "read -r go; printf '%s\\n' {}; cat >> \"$REC\"",
        quoted.join(" ")
    )
}

async fn until(ws: &mut Ws, kind: &str) -> Vec<Value> {
    let mut seen = Vec::new();
    loop {
        let frame = next_any(ws).await;
        let done = frame["type"] == kind;
        seen.push(frame);
        if done {
            return seen;
        }
    }
}

#[tokio::test]
async fn a_socket_attaching_mid_turn_is_replayed_the_turn_and_its_steps() {
    let rig = rig(&lines(&[])).await;
    let mut first = rig.connect().await;
    send(&mut first, PROMPT).await;
    // The second tool call has crossed: the session holds both steps.
    let live = until(&mut first, "tool_started").await;
    assert!(live.iter().any(|f| f["type"] == "turn_started"));
    let mut seen = live;
    while seen.iter().filter(|f| f["type"] == "tool_started").count() < 2 {
        seen.extend(until(&mut first, "tool_started").await);
    }
    drop(first);
    let mut second = attach_when_free(&rig).await;
    let attach = until(&mut second, "changed_files").await;
    let types: Vec<&str> = attach.iter().filter_map(|f| f["type"].as_str()).collect();
    let at = |t: &str| {
        types
            .iter()
            .position(|x| *x == t)
            .unwrap_or_else(|| panic!("{t} missing: {types:?}"))
    };
    assert!(at("task_info") < at("turn_started"), "{types:?}");
    assert!(at("turn_started") < at("tool_started"), "{types:?}");
    assert_eq!(
        attach
            .iter()
            .filter(|f| f["type"] == "tool_started")
            .count(),
        2,
        "{types:?}"
    );
    assert_eq!(
        attach
            .iter()
            .filter(|f| f["type"] == "tool_finished")
            .count(),
        1,
        "{types:?}"
    );
    // #476: the command text crosses in `command` of `tool_started` (replayed too) and nowhere else.
    let mut shown = attach.clone();
    let mut with_command = 0;
    for frame in &mut shown {
        if let Some(map) = frame.as_object_mut()
            && map.remove("command").is_some()
        {
            assert_eq!(map["type"], "tool_started");
            with_command += 1;
        }
    }
    assert_eq!(with_command, 1, "{types:?}");
    let text = serde_json::to_string(&shown).unwrap();
    for secret in ["SECRET-BODY", "opaque-value", "APP_CONTEXT"] {
        assert!(!text.contains(secret), "{secret}");
    }
    assert!(text.contains(r#""subject":"notes.md""#));
}

#[tokio::test]
async fn a_socket_attaching_after_the_turn_ended_is_not_replayed_a_running_turn() {
    let rig = rig(&lines(&[r#"{"type":"turn_end","stop_reason":"done"}"#])).await;
    let mut first = rig.connect().await;
    send(&mut first, PROMPT).await;
    // Once the ending has been broadcast the new state was already published.
    until(&mut first, "turn_ended").await;
    drop(first);
    let mut second = attach_when_free(&rig).await;
    let attach = until(&mut second, "changed_files").await;
    let types: Vec<&str> = attach.iter().filter_map(|f| f["type"].as_str()).collect();
    assert!(!types.contains(&"turn_started"), "{types:?}");
    assert!(!types.contains(&"tool_started"), "{types:?}");
}

const PHASE: [&str; 2] = [
    r#"{"type":"tool_call","id":"p","name":"report_phase","input":"{\"phase\":\"planning\"}"}"#,
    r#"{"type":"phase_change","to":"planning","step":1,"total":2,"label":"SYNTHETIC_TOKEN"}"#,
];

/// #484: a page that reconnects while chela is planning is told the phase, after the steps, as a closed value.
#[tokio::test]
async fn a_socket_attaching_while_chela_plans_is_told_the_phase_after_the_steps() {
    let rig = rig(&lines(&PHASE)).await;
    let mut first = rig.connect().await;
    send(&mut first, PROMPT).await;
    until(&mut first, "turn_phase").await;
    drop(first);
    let mut second = attach_when_free(&rig).await;
    let attach = until(&mut second, "changed_files").await;
    let types: Vec<&str> = attach.iter().filter_map(|f| f["type"].as_str()).collect();
    let phases: Vec<&Value> = attach
        .iter()
        .filter(|f| f["type"] == "turn_phase")
        .collect();
    assert_eq!(phases.len(), 1, "{types:?}");
    assert_eq!(phases[0]["phase"], "plan");
    let last_step = types.iter().rposition(|t| *t == "tool_started").unwrap();
    let phase = types.iter().position(|t| *t == "turn_phase").unwrap();
    assert!(last_step < phase, "{types:?}");
    assert!(
        !serde_json::to_string(&attach)
            .unwrap()
            .contains("SYNTHETIC_TOKEN")
    );
}

/// #484: the phase ends where the page ends it: the reply text, and the next tool step.
#[tokio::test]
async fn a_socket_attaching_after_the_phase_ended_is_not_told_it() {
    for (after, wait_for) in [
        (r#"{"type":"message","text":"done"}"#, "text"),
        (
            r#"{"type":"tool_call","id":"c","name":"read_file","input":"{}"}"#,
            "tool_started",
        ),
    ] {
        let mut extra = PHASE.to_vec();
        extra.push(after);
        let rig = rig(&lines(&extra)).await;
        let mut first = rig.connect().await;
        send(&mut first, PROMPT).await;
        until(&mut first, "turn_phase").await;
        // The frame that ends the phase has crossed, so the session already holds the new state.
        until(&mut first, wait_for).await;
        drop(first);
        let mut second = attach_when_free(&rig).await;
        let attach = until(&mut second, "changed_files").await;
        assert!(
            !attach.iter().any(|f| f["type"] == "turn_phase"),
            "{wait_for}: {attach:?}"
        );
    }
}
