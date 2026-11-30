use opencode_adapter::map::Map;
use serde_json::{Value, json};
use tokio::sync::broadcast;

fn setup() -> (Map, broadcast::Sender<Value>, broadcast::Receiver<Value>) {
    let (tx, mut rx) = broadcast::channel(32);
    let mut map = Map::default();
    map.on_event(&json!({"type":"approval_request","id":"p","action_hash":"exact","tool":"bash","action_display":"masked","reason_display":"allowed display","hidden_parts":2,"action":"RAW_ACTION_SECRET","reason":"RAW_REASON_SECRET","edited_command":"EDIT_SECRET"}), &tx);
    let event = rx.try_recv().unwrap();
    assert_eq!(event["type"], "permission.asked");
    assert_eq!(event["data"]["resources"][0], "masked");
    assert_eq!(event["data"]["metadata"]["hidden_parts"], 2);
    assert!(!event.to_string().contains("SECRET"));
    assert!(!json!(map.pending()).to_string().contains("SECRET"));
    (map, tx, rx)
}
#[test]
fn approval_decisions() {
    for input in ["once", "always", "reject", "yes"] {
        let (body, ok, _) = setup().0.reply("p", input).unwrap();
        let expected = match input {
            "once" => "allow",
            "always" => "allow_session",
            _ => "deny",
        };
        assert_eq!(
            body,
            json!({"request_id":"p","action_hash":"exact","decision":expected})
        );
        assert_eq!(ok, input != "yes");
    }
}
#[test]
fn approval_redaction_stderr() {
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "approval_decisions", "--nocapture"])
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(!String::from_utf8_lossy(&output.stderr).contains("SECRET"));
}
#[test]
fn unknown_or_duplicate_reply() {
    let mut map = setup().0;
    assert!(map.reply("absent", "once").is_none());
    assert!(map.reply("p", "once").is_some());
    assert!(map.reply("p", "once").is_none());
}
#[test]
fn unknown_event_observable() {
    let (mut map, tx, mut rx) = setup();
    map.on_event(&json!({"type":"future_event"}), &tx);
    assert!(
        rx.try_recv().unwrap()["data"]["message"]
            .to_string()
            .contains("future_event")
    );
}
#[test]
fn child_exit_clears_pending() {
    let (mut map, tx, mut rx) = setup();
    map.active = true;
    map.on_event(&json!({"type":"process_end"}), &tx);
    assert_eq!(rx.try_recv().unwrap()["type"], "session.execution.failed");
    assert!(map.pending().is_empty() && map.reply("p", "once").is_none());
}
