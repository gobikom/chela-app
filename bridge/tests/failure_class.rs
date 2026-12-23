//! A failed turn that no card names carries only a fixed class word: chela's `turn_error` message and its
//! stderr never reach the frame or any log line (rule #21). The class is read from chela's own phrases and
//! from what its stderr hinted. Read until the frame arrives, never by time.
#![cfg(unix)]
mod support;
use serde_json::Value;
use std::sync::{Mutex, OnceLock};
use support::{next_any, rig, send};
use tracing::{
    Event, Subscriber,
    field::{Field, Visit},
};
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};

const PROMPT: &str = r#"{"type":"prompt","text":"go"}"#;
const MARKER: &str = "SYNTHETIC_TOKEN_5c1e";

static LOGGED: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

struct Fields(String);
impl Visit for Fields {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        self.0 += &format!("{}={value:?};", field.name());
    }
}
struct All;
impl<S: Subscriber> Layer<S> for All {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        let mut fields = Fields(String::new());
        event.record(&mut fields);
        LOGGED.get().unwrap().lock().unwrap().push(fields.0);
    }
}

/// One subscriber for this whole test binary, set once, seeing every thread (the bridge runs on its own).
fn capture() {
    static ONCE: OnceLock<()> = OnceLock::new();
    ONCE.get_or_init(|| {
        LOGGED.set(Mutex::default()).unwrap();
        tracing::subscriber::set_global_default(tracing_subscriber::registry().with(All)).unwrap();
    });
}

fn logged() -> Vec<String> {
    LOGGED.get().unwrap().lock().unwrap().clone()
}

async fn failed_frame(ws: &mut support::Ws) -> Value {
    loop {
        let frame = next_any(ws).await;
        if frame["type"] == "turn_failed" {
            return frame;
        }
    }
}

fn body(stderr: &str, message: &str) -> String {
    body_with(stderr, message, serde_json::json!({}))
}

/// `extra` is merged into the error event (chela puts its failure `kind` and `retryable` at the top level).
fn body_with(stderr: &str, message: &str, extra: Value) -> String {
    let mut error =
        serde_json::json!({"type":"error","code":"turn_error","fatal":false,"message":message});
    error
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    let error = error.to_string().replace('\'', "");
    let stderr = if stderr.is_empty() {
        String::new()
    } else {
        format!("printf '%s\\n' '{stderr}' >&2; ")
    };
    format!(
        "read -r go; printf '%s\\n' '{{\"type\":\"turn_start\"}}'; {stderr}printf '%s\\n' '{error}' '{{\"type\":\"turn_end\",\"stop_reason\":\"error\"}}'; cat >> \"$REC\""
    )
}

#[tokio::test]
async fn a_stderr_hint_names_an_unknown_failure_without_any_text() {
    capture();
    let rig = rig(&body(
        &format!("[claude] MCP server chela failed {MARKER} /Users/someone"),
        &format!("http error: {MARKER} https://example.invalid"),
    ))
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    let frame = failed_frame(&mut ws).await;
    assert_eq!(
        frame,
        serde_json::json!({"type":"turn_failed","reason":"unknown","detail":"tool_error"})
    );
    let lines = logged();
    // Positive control: the failure was logged, with its two fixed words.
    assert!(
        lines.iter().any(|l| l.contains("turn failed")
            && l.contains("reason=Unknown")
            && l.contains("class=\"tool_error\"")),
        "{lines:?}"
    );
    assert!(
        lines.iter().all(|l| !l.contains(MARKER)
            && !l.contains("/Users/someone")
            && !l.contains("example.invalid")),
        "{lines:?}"
    );
}

#[tokio::test]
async fn an_unhinted_unknown_failure_is_unclassified() {
    capture();
    let rig = rig(&body("", &format!("http error: {MARKER}"))).await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    let frame = failed_frame(&mut ws).await;
    assert_eq!(
        frame,
        serde_json::json!({"type":"turn_failed","reason":"unknown","detail":"unclassified"})
    );
    assert!(logged().iter().all(|l| !l.contains(MARKER)));
}

#[tokio::test]
async fn a_claude_code_stop_carries_its_class_and_a_named_reason_none() {
    capture();
    let rig = rig(&body(
        "",
        "agent_sdk: claude exited before initialize response",
    ))
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    let frame = failed_frame(&mut ws).await;
    assert_eq!(
        frame,
        serde_json::json!({"type":"turn_failed","reason":"claude_code_failed","detail":"claude_exit"})
    );
}

#[tokio::test]
async fn a_named_reason_sends_no_detail() {
    capture();
    let rig = rig(&body(
        "",
        r#"agent_sdk: API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}"#,
    ))
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    let frame = failed_frame(&mut ws).await;
    assert_eq!(
        frame,
        serde_json::json!({"type":"turn_failed","reason":"service_busy"})
    );
    assert!(logged().iter().any(|l| l.contains("turn failed")
        && l.contains("reason=ServiceBusy")
        && l.contains("class=\"api_error\"")));
}

/// chela 1.62.0 writes the failure class inline: `"kind":"provider_auth","retryable":false` next to `message`.
#[tokio::test]
async fn chelas_top_level_kind_names_a_generic_claude_stop() {
    capture();
    let rig = rig(&body_with(
        "",
        "agent_sdk: claude exited before initialize response",
        serde_json::json!({"kind":"provider_auth","retryable":false}),
    ))
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    let frame = failed_frame(&mut ws).await;
    assert_eq!(
        frame,
        serde_json::json!({"type":"turn_failed","reason":"sign_in_required"})
    );
    assert!(
        logged()
            .iter()
            .any(|l| l.contains("reason=SignInRequired") && l.contains("class=\"claude_exit\""))
    );
}

/// A `class` object (not chela's wire shape) is not read.
#[tokio::test]
async fn a_nested_class_object_is_not_chelas_kind() {
    capture();
    let rig = rig(&body_with(
        "",
        "agent_sdk: claude exited before initialize response",
        serde_json::json!({"class":{"kind":"provider_auth","retryable":false}}),
    ))
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    let frame = failed_frame(&mut ws).await;
    assert_eq!(frame["reason"], "claude_code_failed");
}

/// stderr evidence explains a generic Claude failure, and the generic class does not pre-empt it.
#[tokio::test]
async fn stderr_explains_a_generic_claude_failure() {
    capture();
    let rig = rig(&body(
        "[claude] MCP server chela failed",
        "agent_sdk: claude initialize failed: initialization failed",
    ))
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    let frame = failed_frame(&mut ws).await;
    assert_eq!(
        frame,
        serde_json::json!({"type":"turn_failed","reason":"claude_code_failed","detail":"tool_error"})
    );
}
