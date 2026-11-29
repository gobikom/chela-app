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
fn unknown_or_duplicate_reply() {
    let mut map = setup().0;
    assert!(map.reply("absent", "once").is_err());
    assert!(map.reply("p", "once").is_ok());
    assert!(map.reply("p", "once").is_err());
}
fn ack(reason: &str) -> (Value, Option<Value>) {
    let (mut map, tx, mut rx) = setup();
    map.reply("p", "once").unwrap();
    map.correlate(&tx, "f".into(), "p".into(), "once");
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
    assert_eq!(event["data"]["status"], "no_longer_pending");
}
#[test]
fn rejected_ack() {
    let (event, failure) = ack("no_human_channel");
    assert_eq!(event["data"]["status"], "unconfirmed");
    assert_eq!(failure.unwrap()["type"], "session.execution.failed");
}
#[test]
fn error_preserves_partial_assistant_message() {
    let (mut map, tx, mut rx) = setup();
    map.on_event(&json!({"type":"turn_start"}), &tx);
    map.on_event(&json!({"type":"message","text":"partial"}), &tx);
    while rx.try_recv().is_ok() {}
    map.on_event(&json!({"type":"error"}), &tx);
    assert_eq!(rx.try_recv().unwrap()["type"], "session.execution.failed");
    assert_eq!(rx.try_recv().unwrap()["type"], "session.step.ended");
    assert_eq!(map.history[0]["content"][0]["text"], "partial");
    assert!(!map.active);
}
#[test]
fn input_rejected_is_visible() {
    let (mut map, tx, mut rx) = setup();
    map.on_event(&json!({"type":"input_rejected"}), &tx);
    assert_eq!(rx.try_recv().unwrap()["type"], "session.execution.failed");
}
#[test]
fn malformed_approval_visible() {
    let (mut map, tx, mut rx) = setup();
    for event in [
        json!({"type":"approval_request","id":"bad","action":"masked"}),
        json!({"type":"approval_request","action_hash":"exact","action":"masked"}),
    ] {
        map.on_event(&event, &tx);
        assert_eq!(rx.try_recv().unwrap()["type"], "session.execution.failed");
    }
    assert_eq!(map.pending().len(), 1);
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
fn broadcast_no_receiver_logged() {
    use std::io::{Result, Write};
    use std::sync::{Arc, Mutex};
    #[derive(Clone, Default)]
    struct Capture(Arc<Mutex<Vec<u8>>>);
    impl Write for Capture {
        fn write(&mut self, bytes: &[u8]) -> Result<usize> {
            self.0.lock().unwrap().write(bytes)
        }
        fn flush(&mut self) -> Result<()> {
            Ok(())
        }
    }
    let capture = Capture::default();
    let writer = capture.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new("info"))
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    tracing::subscriber::with_default(subscriber, || {
        let (tx, _) = broadcast::channel(2);
        Map::default().on_event(&json!({"type":"input_rejected"}), &tx);
    });
    assert!(String::from_utf8_lossy(&capture.0.lock().unwrap()).contains("no SSE receiver"));
}
#[test]
fn child_exit_clears_pending() {
    let (mut map, tx, mut rx) = setup();
    map.active = true;
    map.on_event(&json!({"type":"process_end"}), &tx);
    assert_eq!(rx.try_recv().unwrap()["type"], "session.execution.failed");
    assert!(map.pending().is_empty() && map.reply("p", "once").is_err());
}
