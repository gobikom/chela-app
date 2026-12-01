//! B5, B6, B8, the approval path, I-L, and #11: what reaches chela's stdin.
mod support;
use serde_json::json;
use support::{ask, err, next, rig, send};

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
    assert_eq!(
        rig.recorded_count(2).await.len(),
        2,
        "the duplicate reply wrote nothing"
    );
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
    let rig = rig("read -r go; exit 0").await;
    let mut ws = rig.connect().await;
    assert_eq!(
        ask(&mut ws, r#"{"type":"interrupt"}"#).await["type"],
        "agent_stopped"
    );
    let late = ask(&mut ws, r#"{"type":"prompt","text":"late"}"#).await;
    assert_eq!(late, err("agent_stopped"));
    assert!(rig.recorded().is_empty());
}
