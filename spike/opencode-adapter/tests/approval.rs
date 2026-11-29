use opencode_adapter::map::Map;
use serde_json::{Value, json};
use tokio::sync::broadcast;

fn setup() -> (Map, broadcast::Sender<Value>, broadcast::Receiver<Value>) {
    let (tx, mut rx) = broadcast::channel(32);
    let mut map = Map::default();
    map.on_event(&json!({"type":"approval_request","id":"p","action_hash":"exact","tool":"bash","action":"masked"}), &tx);
    assert_eq!(map.pending()[0]["id"], "p");
    assert_eq!(rx.try_recv().unwrap()["type"], "permission.asked");
    assert_eq!(map.model_ref()["providerID"], "chela");
    assert!(map.messages().is_empty());
    (map, tx, rx)
}
fn decision(input: &str, expected: &str, valid: bool) {
    let (mut map, _, _) = setup();
    let (body, ok, _) = map.reply("p", input).unwrap();
    assert_eq!(
        body,
        json!({"request_id":"p","action_hash":"exact","decision":expected})
    );
    assert_eq!(ok, valid);
}
#[test]
fn once() {
    decision("once", "allow", true);
}
#[test]
fn always() {
    decision("always", "allow_session", true);
}
#[test]
fn reject() {
    decision("reject", "deny", true);
}
#[test]
fn unknown_decision() {
    decision("yes", "deny", false);
}
#[test]
fn unknown_id() {
    assert!(setup().0.reply("absent", "once").is_none());
}
#[test]
fn double_reply() {
    let mut map = setup().0;
    assert!(map.reply("p", "once").is_some());
    assert!(map.reply("p", "once").is_none());
}
fn ack(reason: &str) -> (Value, Option<Value>) {
    let (mut map, tx, mut rx) = setup();
    map.reply("p", "once").unwrap();
    map.correlate("f".into(), "p".into(), "once");
    map.on_event(
        &json!({"type":"input_ack","input_id":"f","status":"rejected","reason":reason}),
        &tx,
    );
    (rx.try_recv().unwrap(), rx.try_recv().ok())
}
#[test]
fn stale_ack() {
    let (event, extra) = ack("unknown_request");
    assert_eq!(event["data"]["decision"], "reject");
    assert_eq!(event["data"]["error"], "unknown_request");
    assert!(extra.is_none());
}
#[test]
fn rejected_ack() {
    assert_eq!(
        ack("no_human_channel").1.unwrap()["type"],
        "session.execution.failed"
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
