//! chela `turn_error` message -> fixed `TurnFailureReason` (#184). chela 1.49.x puts no class on the
//! wire (session_mode.rs `finish_turn`), so this reads the message, structure first:
//! 0. a `policy_block` for the bash capability seen in the same turn (`classify_turn`, #190)
//! 1. the provider JSON body chela embeds after "returned <status>…: " -> `error.code`
//! 2. the HTTP status chela prints after " returned "
//! 3. a few fixed chela phrases (including a missing Claude Code #498, the bash-capability denial wording, #190, the
//!    connection failure #480 and a missing provider credential #482).
//! 4. the Claude Code (`agent_sdk:`) family: chela's own fixed phrases (init timeout, process exit, stream timeout,
//!    rejected turn) and Claude Code's API-error / limit wording, read only behind that anchor.
//!
//! [`detail_class`] adds a coarse fixed class of the same failure (for the log and the generic cards).
//! The message is never stored, logged or returned.
use crate::protocol::{FailureClass, TurnFailureReason};
use serde_json::Value;
use std::{
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
    time::Duration,
};
use tokio::{sync::Notify, time::Instant};

/// chela's `policy_id` for the run-wide `bash` denial (chela-policy `HeadlessPolicy`, chela#24).
pub const BASH_CAPABILITY_POLICY: &str = "headless.bash-capability";

/// Structured first: a `policy_block` for the bash capability seen in this turn decides (#190). Then a reason
/// the message names specifically. Only when the message is generic (`unknown`, `claude_code_failed`) does
/// chela's own structured `class.kind` (a fixed word: chela#1299) get a say: Claude Code's "exited before
/// initialize" carries no sign-in wording, but chela's stderr watch can still class it `provider_auth`.
pub fn classify_turn(
    blocked_policy: Option<&str>,
    class_kind: Option<&str>,
    message: &str,
) -> TurnFailureReason {
    use TurnFailureReason::*;
    if blocked_policy == Some(BASH_CAPABILITY_POLICY) {
        return CommandsBlocked;
    }
    let by_message = classify(message);
    if !matches!(by_message, Unknown | ClaudeCodeFailed) {
        return by_message;
    }
    match class_kind {
        Some("policy_capability_denied") => CommandsBlocked,
        Some("provider_auth") => SignInRequired,
        Some("model_unavailable") => ModelUnavailable,
        Some("context_exhausted") => ContextTooLong,
        _ => by_message,
    }
}

/// The fixed class of a failed turn, for the log and the generic cards' "Details" line. The message decides
/// first (the most specific chela phrase), then chela's own `class.kind`, then what chela's stderr hinted
/// ([`StderrHint`]); nothing matched is `unclassified`. Never the text itself.
pub fn detail_class(
    class_kind: Option<&str>,
    message: &str,
    stderr: Option<FailureClass>,
) -> FailureClass {
    use FailureClass::*;
    let lower = message.to_ascii_lowercase();
    let core = unwrapped(&lower);
    let by_message = if let Some(sdk) = core.strip_prefix("agent_sdk:") {
        if sdk.contains("timed out waiting for initialize response") {
            InitTimeout
        } else if sdk.contains("claude exited before initialize response")
            || sdk.contains("claude subprocess exited with")
            || sdk.contains("wait after eof")
        {
            ClaudeExit
        } else if sdk.contains("stream timeout") {
            StreamTimeout
        } else if sdk.trim_start().starts_with("spawn claude") {
            SpawnFailed
        } else if sdk.contains("interrupted by the user") {
            Interrupted
        } else if contains_refusal(sdk) {
            Refused
        } else if sdk.contains("api error") {
            ApiError
        } else if sdk.contains("mcp") || sdk.contains("tool_use") || sdk.contains("tool_result") {
            ToolError
        } else if sdk.contains("claude rejected the turn") {
            TurnRejected
        } else {
            // `claude initialize failed: …`, `error_during_execution`, `error_max_turns`, an error result, a write or read failure.
            ClaudeError
        }
    } else if status(message).is_some() {
        ApiError
    } else {
        Unclassified
    };
    if by_message != Unclassified {
        return by_message;
    }
    match class_kind {
        Some(
            "paid_budget_exhausted"
            | "task_budget_exhausted"
            | "paid_budget_unavailable"
            | "credits_exhausted"
            | "child_credit_status_unknown",
        ) => Budget,
        _ => stderr.unwrap_or(Unclassified),
    }
}

fn contains_refusal(lower: &str) -> bool {
    lower.contains("usage policy") || lower.contains("unable to respond to this request")
}

/// The one log line of a failed turn: fixed tokens only, never the message (rule #21).
pub fn log_failure(reason: TurnFailureReason, class: FailureClass) {
    tracing::info!(reason = ?reason, class = class.as_str(), "turn failed");
}

/// A fixed class that chela's stderr hinted since the turn started (rule #21: a rank, never a byte of text).
/// The stderr drain notes lines into it; the event reader takes it when a turn fails. Cheap to clone.
#[derive(Clone, Default)]
pub struct StderrHint(Arc<HintState>);

#[derive(Default)]
struct HintState {
    rank: AtomicU8,
    /// A line was noted: wakes a reader that is waiting for the drain to catch up.
    noted: Notify,
}

/// How long a failed turn's reader waits for chela's stderr line, which chela wrote first but the drain task
/// may not have read yet. Only when nothing was hinted so far; it ends the moment a hint arrives.
pub const HINT_GRACE: Duration = Duration::from_millis(150);

/// The longest part of one stderr line the drain looks at; the rest of a longer line is skipped unread.
pub const HINT_LINE_MAX: usize = 4096;

/// The classes a stderr line can hint, weakest first: an API error line explains a failure better than the
/// exit that followed it.
const HINT_ORDER: [FailureClass; 4] = [
    FailureClass::ClaudeExit,
    FailureClass::Refused,
    FailureClass::ToolError,
    FailureClass::ApiError,
];

impl StderrHint {
    /// Looks at one stderr line (lossy text, at most [`HINT_LINE_MAX`] bytes of it) and remembers the most
    /// specific class it shows, if any.
    pub fn note(&self, line: &str) {
        if let Some(class) = hint_for_line(&line.to_ascii_lowercase())
            && let Some(at) = HINT_ORDER.iter().position(|c| *c == class)
        {
            self.0.rank.fetch_max(1 + at as u8, Ordering::AcqRel);
            self.0.noted.notify_one();
        }
    }

    /// The class noted since the last take, and forget it.
    pub fn take(&self) -> Option<FailureClass> {
        let rank = self.0.rank.swap(0, Ordering::AcqRel);
        usize::from(rank)
            .checked_sub(1)
            .and_then(|i| HINT_ORDER.get(i).copied())
    }

    /// Like [`Self::take`], but when nothing was noted yet, waits up to `grace` for the drain to note a line.
    pub async fn take_within(&self, grace: Duration) -> Option<FailureClass> {
        let deadline = Instant::now() + grace;
        while self.0.rank.load(Ordering::Acquire) == 0 {
            // A stale permit from an earlier line only wakes this once; the loop waits again.
            if tokio::time::timeout_at(deadline, self.0.noted.notified())
                .await
                .is_err()
            {
                break;
            }
        }
        self.take()
    }

    /// A turn ended: its hints must not explain the next one.
    pub fn clear(&self) {
        self.0.rank.store(0, Ordering::Release);
    }
}

/// What a chela stderr line (chela echoes the `claude` process's stderr as `[claude] …`) shows, by fixed phrase.
fn hint_for_line(lower: &str) -> Option<FailureClass> {
    use FailureClass::*;
    if lower.contains("mcp")
        && (lower.contains("fail") || lower.contains("error") || lower.contains("timed out"))
    {
        Some(ToolError)
    } else if contains_refusal(lower) {
        Some(Refused)
    } else if lower.contains("api error") {
        Some(ApiError)
    } else if lower.contains("exited with") || lower.contains("process exited") {
        Some(ClaudeExit)
    } else {
        None
    }
}

pub fn classify(message: &str) -> TurnFailureReason {
    use TurnFailureReason::*;
    // A body code beats the status: a 400/404 carrying `model_not_found` must not fall through.
    match body_code(message).as_deref() {
        Some("model_not_found") => return ModelUnavailable,
        // Not captured live (Open decision 2, accepted): OpenAI-family codes.
        Some("insufficient_quota" | "usage_limit_reached" | "rate_limit_exceeded") => {
            return UsageLimit;
        }
        Some("invalid_api_key" | "token_expired" | "invalid_token") => return SignInRequired,
        _ => {}
    }
    match status(message) {
        Some(401 | 403) => return SignInRequired,
        Some(429) => return UsageLimit,
        _ => {}
    }
    let lower = message.to_ascii_lowercase();
    let core = unwrapped(&lower);
    // chela-policy's fixed DenyTerminal wording (fallback when no policy_block was seen).
    if lower.contains("the `bash` capability is denied") || lower.contains("headless denies `bash`")
    {
        CommandsBlocked
    } else if core.starts_with("auth error:")
        || lower.contains("chela login")
        || lower.contains("codex login")
        || core.starts_with("provider_auth: no credential available")
        || core.starts_with("no credential available")
    {
        SignInRequired
    } else if lower.contains("usage limit") {
        UsageLimit
    } else if core.starts_with("http error: error sending request") {
        // A transport/send failure only: a decode failure ("error decoding response body") is not a lost connection.
        Network
    } else if spawn_claude_missing(core) {
        // chela could not start `claude` (not installed, or not on its PATH, #498).
        ClaudeNotFound
    } else if let Some(sdk) = core.strip_prefix("agent_sdk:") {
        claude_code(sdk)
    } else {
        Unknown
    }
}

/// A failure of the Claude Code (`agent/…`) path: chela's own fixed `agent_sdk:` text plus whatever Claude
/// Code printed as its error (its API error line, its limit notice). `sdk` is lowercase, the text after the
/// prefix. Only this anchored family reads those phrases, so a provider body that merely quotes one cannot match.
/// Specific causes first; every other `agent_sdk:` failure is `ClaudeCodeFailed`.
fn claude_code(sdk: &str) -> TurnFailureReason {
    use TurnFailureReason::*;
    let api = api_status(sdk);
    if sdk.contains("interrupted by the user") {
        // The person's own stop, not a failure to explain.
        Unknown
    } else if sdk.contains("please run /login")
        || sdk.contains("not logged in")
        || sdk.contains("invalid api key")
        || sdk.contains("authentication_error")
        || sdk.contains("permission_error")
        || sdk.contains("oauth token has expired")
        || matches!(api, Some(401 | 403))
    {
        SignInRequired
    } else if sdk.contains("hit your limit")
        || sdk.contains("limit reached")
        || sdk.contains("usage limit")
        || sdk.contains("rate_limit_error")
        || api == Some(429)
    {
        UsageLimit
    } else if sdk.contains("prompt is too long")
        || sdk.contains("request_too_large")
        || sdk.contains("context_length_exceeded")
        || api == Some(413)
    {
        ContextTooLong
    } else if sdk.contains("issue with the selected model")
        || sdk.contains("not_found_error")
        || api == Some(404)
    {
        ModelUnavailable
    } else if sdk.contains("overloaded") || api.is_some_and(|s| (500..600).contains(&s)) {
        ServiceBusy
    } else {
        ClaudeCodeFailed
    }
}

/// The 3-digit status in Claude Code's `API Error: <status> …` line (lowercase input).
fn api_status(lower: &str) -> Option<u16> {
    const MARK: &str = "api error: ";
    let rest = &lower[lower.find(MARK)? + MARK.len()..];
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits != 3 {
        return None;
    }
    rest[..3].parse().ok()
}

/// `agent_sdk: spawn claude:` or `agent_sdk: spawn claude (bridge):`, then straight into the
/// missing-file error. `core` is lowercase and unwrapped.
fn spawn_claude_missing(core: &str) -> bool {
    let Some(rest) = core.strip_prefix("agent_sdk: spawn claude") else {
        return false;
    };
    let rest = rest.strip_prefix(" (bridge)").unwrap_or(rest);
    rest.strip_prefix(": ")
        .is_some_and(|r| r.starts_with("no such file or directory"))
}

/// The message with chela's own wrappers stripped from the start, repeatedly: the ONE place to extend when chela
/// wraps an error in a new anchored prefix. Recognized wrappers (chela-kernel `exhausted_retries`, chela-providers
/// `ApiError` display):
/// - `retries exhausted: `
/// - `<provider> failed after <N> attempts: `
///
/// Every anchored phrase check below (`starts_with`) runs on this core, so a phrase that only appears later in the
/// message (a provider's response body after ` returned NNN: `, say) never matches. Input is already lowercase.
fn unwrapped(lower: &str) -> &str {
    let mut rest = lower;
    loop {
        if let Some(inner) = rest.strip_prefix("retries exhausted: ") {
            rest = inner;
        } else if let Some(inner) = after_attempts(rest) {
            rest = inner;
        } else {
            return rest;
        }
    }
}

/// `<label> failed after <N> attempts: ` at the start (label: one word of provider-name characters, N: digits).
fn after_attempts(s: &str) -> Option<&str> {
    let (label, rest) = s.split_once(" failed after ")?;
    if label.is_empty()
        || !label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'/' | b'.'))
    {
        return None;
    }
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return None;
    }
    rest[digits..].strip_prefix(" attempts: ")
}

/// `error.code` of the JSON body chela embeds (string, or number like chela's `parse_error_code`).
fn body_code(message: &str) -> Option<String> {
    let (start, end) = (message.find('{')?, message.rfind('}')?);
    if start >= end {
        return None;
    }
    let body: Value = serde_json::from_str(&message[start..=end]).ok()?;
    let code = &body["error"]["code"];
    let code = match code {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    Some(code.to_ascii_lowercase())
}

/// The 3-digit status after the last " returned " (the last one, for "failed after N attempts: …").
fn status(message: &str) -> Option<u16> {
    const MARK: &str = " returned ";
    let rest = &message[message.rfind(MARK)? + MARK.len()..];
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits != 3 {
        return None;
    }
    rest[..3].parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::UiEvent;
    use TurnFailureReason::*;

    const REAL: &str = r#"codex returned 400 Bad Request: {"detail":"The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.","error":{"type":"invalid_request_error","code":"model_not_found","message":"The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.","subreason":"model_not_in_accessible_catalog"}}"#;

    const BASH_DENIED: &str = "credentials are present on disk (6 path(s) tracked) and chela's own filesystem confinement is not active; the `bash` capability is denied for the rest of this run (chela#24). Pass --policy allow-all to opt out explicitly.";
    const UNMEASURED: &str = "policy context was never measured for this run (has_credentials and confinement are unknown, not confirmed absent); headless denies `bash` rather than guess at an unmeasured fact. Pass --policy allow-all to run without this engine.";

    fn all(inputs: &[&str], expected: TurnFailureReason) {
        for input in inputs {
            assert_eq!(classify(input), expected, "{input}");
        }
    }

    #[test]
    fn classifies_model_not_found_from_real_capture() {
        assert_eq!(classify(REAL), ModelUnavailable);
    }

    #[test]
    fn classifies_model_not_found_with_retry_suffix() {
        let message =
            format!("{REAL} — your conversation is preserved; re-send your message to retry");
        assert_eq!(classify(&message), ModelUnavailable);
    }

    #[test]
    fn classifies_sign_in() {
        all(
            &[
                "codex returned 401 Unauthorized: {}",
                "anthropic returned 403 Forbidden (permission_error): x",
                "codex failed after 4 attempts: codex returned 401 Unauthorized: nope",
                "auth error: refresh failed",
                "no ChatGPT/Codex auth found — run `chela login codex` or `codex login` to authenticate",
                r#"codex returned 400 Bad Request: {"error":{"code":"invalid_api_key"}}"#,
                "provider_auth: no credential available",
                "retries exhausted: provider_auth: no credential available — set OPENCODE_API_KEY",
                "no credential available — set OPENCODE_API_KEY",
            ],
            SignInRequired,
        );
    }

    #[test]
    fn classifies_usage_limit() {
        all(
            &[
                "zai returned 429 Too Many Requests (1308): Usage limit reached for 5 hour",
                "anthropic returned 429 Too Many Requests (rate_limit_error): Rate limited",
                r#"codex returned 400 Bad Request: {"error":{"code":"insufficient_quota"}}"#,
            ],
            UsageLimit,
        );
    }

    #[test]
    fn classifies_network() {
        all(
            &[
                "http error: error sending request for url (https://example.invalid/v1)",
                "retries exhausted: http error: error sending request for url (https://example.invalid/v1)",
                "HTTP ERROR: ERROR SENDING REQUEST",
            ],
            Network,
        );
        // Not a lost connection: a decode failure, or a response body that only quotes the phrase.
        all(
            &[
                "retries exhausted: http error: error decoding response body",
                "http error: error decoding response body",
                "http error: connection closed before message completed",
                r#"zai returned 500 Internal Server Error: {"message":"http error: error sending request"}"#,
                "stream error: http error: error sending request",
            ],
            Unknown,
        );
        // A status still wins over the connection phrase.
        assert_eq!(
            classify("codex returned 401 Unauthorized: http error: error sending request"),
            SignInRequired
        );
    }

    #[test]
    fn classifies_claude_not_found() {
        let spawn = "agent_sdk: spawn claude (bridge): No such file or directory (os error 2)";
        all(
            &[
                spawn,
                "agent_sdk: spawn claude: no such file or directory (os error 2)",
                "retries exhausted: agent_sdk: spawn claude (bridge): No such file or directory (os error 2)",
                "claude failed after 2 attempts: retries exhausted: agent_sdk: spawn claude (bridge): No such file or directory",
            ],
            ClaudeNotFound,
        );
        // Not it: another spawn failure (still a Claude Code failure), another program, or the phrase only quoted later.
        all(
            &[
                "agent_sdk: spawn claude (bridge): Permission denied (os error 13)",
                "agent_sdk: spawn node (bridge): No such file or directory (os error 2)",
                "agent_sdk: spawn claude-helper (bridge): No such file or directory (os error 2)",
                "agent_sdk: spawn claude (bridge): Permission denied: No such file or directory",
                "agent_sdk: spawn claude (other): No such file or directory",
            ],
            ClaudeCodeFailed,
        );
        all(
            &["note: agent_sdk: spawn claude (bridge): No such file or directory"],
            Unknown,
        );
        let frame = serde_json::to_string(&UiEvent::TurnFailed {
            reason: classify(spawn),
            detail: None,
        })
        .unwrap();
        assert_eq!(
            frame,
            r#"{"type":"turn_failed","reason":"claude_not_found"}"#
        );
    }

    /// The single unwrap: both wrappers, alone and nested, in front of every anchored phrase.
    #[test]
    fn wrappers_are_stripped_once_for_every_anchored_phrase() {
        let send = "http error: error sending request for url (https://example.invalid/v1)";
        let decode = "http error: error decoding response body";
        let cred = "provider_auth: no credential available — set OPENCODE_API_KEY";
        for wrap in [
            "{}",
            "retries exhausted: {}",
            "codex failed after 4 attempts: {}",
            "zai failed after 12 attempts: retries exhausted: {}",
            "retries exhausted: opencode failed after 3 attempts: retries exhausted: {}",
        ] {
            let w = |m: &str| wrap.replace("{}", m);
            assert_eq!(classify(&w(send)), Network, "{}", w(send));
            assert_eq!(classify(&w(decode)), Unknown, "{}", w(decode));
            assert_eq!(classify(&w(cred)), SignInRequired, "{}", w(cred));
            assert_eq!(classify(&w("auth error: refresh failed")), SignInRequired);
        }
        // Not wrappers: another sentence, a missing count, text before the wrapper.
        all(
            &[
                "note: retries exhausted: http error: error sending request",
                "codex failed after many attempts: http error: error sending request",
                "two words failed after 3 attempts: http error: error sending request",
                " failed after 3 attempts: http error: error sending request",
                "codex failed after 3 attempts http error: error sending request",
            ],
            Unknown,
        );
    }

    #[test]
    fn a_body_that_quotes_the_credential_phrase_is_not_sign_in() {
        all(
            &[
                r#"zai returned 500 Internal Server Error: {"message":"provider_auth: no credential available"}"#,
                "stream error (overloaded_error): no credential available",
                "x said: provider_auth: no credential available",
            ],
            Unknown,
        );
    }

    #[test]
    fn classifies_unknown() {
        all(
            &[
                "",
                "http error: something else",
                r#"codex returned 400 Bad Request: {"error":{"code":"context_length_exceeded"}}"#,
                "stream error (overloaded_error): x",
                "paid call refused: budget",
            ],
            Unknown,
        );
    }

    #[test]
    fn classifies_commands_blocked_from_message() {
        // Steps 1-2 cannot pre-empt it: the policy text has no `{` and no ` returned `.
        assert!(!BASH_DENIED.contains('{') && !BASH_DENIED.contains(" returned "));
        all(&[BASH_DENIED, UNMEASURED], CommandsBlocked);
    }

    #[test]
    fn classify_turn_prefers_the_policy_block() {
        let auth = "codex returned 401 Unauthorized: x";
        assert_eq!(
            classify_turn(Some(BASH_CAPABILITY_POLICY), None, auth),
            CommandsBlocked
        );
        assert_eq!(
            classify_turn(Some(BASH_CAPABILITY_POLICY), None, ""),
            CommandsBlocked
        );
        assert_eq!(classify_turn(None, None, BASH_DENIED), CommandsBlocked);
        assert_eq!(
            classify_turn(Some("headless.credential-path"), None, auth),
            SignInRequired
        );
    }

    #[test]
    fn body_code_beats_status() {
        all(
            &[
                r#"codex returned 404 Not Found: {"error":{"code":"model_not_found"}}"#,
                r#"codex returned 401 Unauthorized: {"error":{"code":"model_not_found"}}"#,
            ],
            ModelUnavailable,
        );
    }

    #[test]
    fn adversarial_inputs_never_panic() {
        all(
            &["x returned 4011", "x returned 40", "x returned abc"],
            Unknown,
        );
        assert_eq!(classify("ก returned 401"), SignInRequired);
        let huge_braces = "{".repeat(100_000);
        let huge_x = "x".repeat(1024 * 1024);
        for input in [
            "returned ",
            " returned ",
            "{",
            "}{",
            r#"{"error":{"code":5}}"#,
            "ก{ returned ก}",
            "{ก}",
            huge_braces.as_str(),
            huge_x.as_str(),
        ] {
            classify(input);
        }
    }

    #[test]
    fn no_message_text_reaches_the_frame() {
        let markers = [
            "SYNTHETIC_TOKEN",
            "/Users/someone",
            "https://example.invalid",
        ];
        let leak = "SYNTHETIC_TOKEN /Users/someone https://example.invalid";
        for (message, snake) in [
            (
                format!(
                    r#"codex returned 400 Bad Request: {{"error":{{"code":"model_not_found","message":"{leak}"}}}}"#
                ),
                "model_unavailable",
            ),
            (
                format!("codex returned 401 Unauthorized: {leak}"),
                "sign_in_required",
            ),
            (
                format!("zai returned 429 Too Many Requests: {leak}"),
                "usage_limit",
            ),
            (format!("http error: {leak}"), "unknown"),
            (
                format!("retries exhausted: http error: error sending request {leak}"),
                "network",
            ),
            (
                format!("provider_auth: no credential available {leak}"),
                "sign_in_required",
            ),
            (format!("{BASH_DENIED} {leak}"), "commands_blocked"),
        ] {
            let frame = serde_json::to_string(&UiEvent::TurnFailed {
                reason: classify(&message),
                detail: None,
            })
            .unwrap();
            assert!(markers.iter().all(|m| !frame.contains(m)), "{frame}");
            assert!(
                !frame.contains("allow-all") && !frame.contains("chela#24"),
                "{frame}"
            );
            assert_eq!(
                frame,
                format!(r#"{{"type":"turn_failed","reason":"{snake}"}}"#)
            );
        }
    }

    // --- Claude Code (`agent_sdk:`) failures. Fixtures are chela's own strings (chela 1.62.0+4a65269,
    // crates/chela-providers/src/agent_sdk.rs) around Claude Code's own error lines. ---

    /// chela's fixed phrases (agent_sdk.rs: init loop 1408/1427, EOF 1528, stream 1507, rejected 2069).
    const INIT_TIMEOUT: &str = "agent_sdk: timed out waiting for initialize response";
    const EXIT_BEFORE_INIT: &str = "agent_sdk: claude exited before initialize response";
    const EXIT_BEFORE_RESULT: &str =
        "agent_sdk: claude subprocess exited with exit status: 1 before emitting result event";
    const EXIT_SIGNALED: &str =
        "agent_sdk: claude subprocess exited with signal: 9 (SIGKILL) before emitting result event";
    const STREAM_TIMEOUT: &str = "agent_sdk: stream timeout (300s)";
    const INIT_FAILED: &str = "agent_sdk: claude initialize failed: initialization failed";
    const REJECTED_OVERLOADED: &str = r#"agent_sdk: claude rejected the turn (API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}) and exited without a result event"#;
    const REJECTED_PLAIN: &str = "agent_sdk: claude rejected the turn (only <synthetic> frames) and exited without a result event";
    const LIMIT: &str = "agent_sdk: You've hit your limit \u{b7} resets 3pm (Asia/Bangkok)";
    const LIMIT_REJECTED: &str = "agent_sdk: claude rejected the turn (You've hit your limit \u{b7} resets 3pm) and exited without a result event";
    const FIVE_HOUR: &str = "agent_sdk: 5-hour limit reached \u{b7} resets 3pm";
    const API_429: &str = r#"agent_sdk: API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit."}}"#;
    const API_529: &str = r#"agent_sdk: API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#;
    const API_500: &str = r#"agent_sdk: API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}"#;
    const API_503: &str = "agent_sdk: API Error: 503 upstream connect error";
    const API_401: &str = r#"agent_sdk: Please run /login \u{b7} API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}"#;
    const NOT_LOGGED_IN: &str = "agent_sdk: Not logged in \u{b7} Please run /login";
    const INVALID_KEY: &str = "agent_sdk: Invalid API key \u{b7} Please run /login";
    const API_403: &str = r#"agent_sdk: API Error: 403 {"type":"error","error":{"type":"permission_error","message":"nope"}}"#;
    const TOO_LONG: &str = "agent_sdk: Prompt is too long";
    const TOO_LONG_API: &str = r#"agent_sdk: API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}"#;
    const TOO_LARGE: &str = r#"agent_sdk: API Error: 413 {"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}"#;
    const BAD_MODEL: &str = "agent_sdk: There's an issue with the selected model (claude-nope-9). It may not exist or you may not have access to it. Run /model to pick a different model.";
    const API_404: &str = r#"agent_sdk: API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-nope-9"}}"#;
    const API_400: &str = r#"agent_sdk: API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"}}"#;
    const REFUSAL: &str = "agent_sdk: API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup).";
    const MAX_TURNS: &str = "agent_sdk: error_max_turns";
    const DURING_EXECUTION: &str = "agent_sdk: error_during_execution";
    const MCP_FAILED: &str = "agent_sdk: MCP server chela failed to respond";
    const INTERRUPTED: &str = "agent_sdk: interrupted by the user";

    #[test]
    fn claude_code_stops_are_their_own_reason() {
        all(
            &[
                INIT_TIMEOUT,
                EXIT_BEFORE_INIT,
                EXIT_BEFORE_RESULT,
                EXIT_SIGNALED,
                STREAM_TIMEOUT,
                INIT_FAILED,
                REJECTED_PLAIN,
                API_400,
                REFUSAL,
                MAX_TURNS,
                DURING_EXECUTION,
                MCP_FAILED,
                // chela's wrappers around them.
                "retries exhausted: agent_sdk: claude exited before initialize response",
                "claude failed after 3 attempts: agent_sdk: stream timeout (300s)",
            ],
            ClaudeCodeFailed,
        );
    }

    #[test]
    fn claude_code_limit_wording_is_usage_limit() {
        all(
            &[
                LIMIT,
                LIMIT_REJECTED,
                FIVE_HOUR,
                API_429,
                "agent_sdk: Claude AI usage limit reached|1760000000",
                "agent_sdk: Weekly limit reached \u{b7} resets Mon 9am",
            ],
            UsageLimit,
        );
    }

    #[test]
    fn claude_code_overload_and_server_errors_are_service_busy() {
        all(
            &[API_529, API_500, API_503, REJECTED_OVERLOADED],
            ServiceBusy,
        );
    }

    #[test]
    fn claude_code_sign_in_wording_is_sign_in() {
        all(
            &[API_401, NOT_LOGGED_IN, INVALID_KEY, API_403],
            SignInRequired,
        );
    }

    #[test]
    fn claude_code_prompt_too_long_is_context_too_long() {
        all(&[TOO_LONG, TOO_LONG_API, TOO_LARGE], ContextTooLong);
    }

    #[test]
    fn claude_code_unknown_model_is_model_unavailable() {
        all(&[BAD_MODEL, API_404], ModelUnavailable);
    }

    /// The person's own stop is not explained as a failure; and the phrases are read only behind the anchor.
    #[test]
    fn claude_code_phrases_need_the_agent_sdk_anchor() {
        all(&[INTERRUPTED], Unknown);
        all(
            &[
                "You've hit your limit",
                "Prompt is too long",
                "API Error: 529 overloaded",
                "note: agent_sdk: Prompt is too long",
                r#"zai returned 500 Internal Server Error: {"message":"agent_sdk: Prompt is too long"}"#,
                "other: claude subprocess exited with exit status: 1",
            ],
            Unknown,
        );
    }

    #[test]
    fn chela_class_decides_only_a_generic_message() {
        // Exit before initialize with auth on stderr: no sign-in wording in the message, chela's class names it.
        assert_eq!(
            classify_turn(None, Some("provider_auth"), EXIT_BEFORE_INIT),
            SignInRequired
        );
        assert_eq!(
            classify_turn(None, Some("provider_auth"), "http error: something else"),
            SignInRequired
        );
        assert_eq!(
            classify_turn(None, Some("model_unavailable"), "x"),
            ModelUnavailable
        );
        assert_eq!(
            classify_turn(None, Some("context_exhausted"), "x"),
            ContextTooLong
        );
        assert_eq!(
            classify_turn(None, Some("policy_capability_denied"), "x"),
            CommandsBlocked
        );
        // A specific message beats the class; a class word chela may add later is ignored.
        assert_eq!(
            classify_turn(None, Some("provider_auth"), API_529),
            ServiceBusy
        );
        assert_eq!(classify_turn(None, Some("turn_failed"), "x"), Unknown);
        assert_eq!(
            classify_turn(None, Some("turn_failed"), EXIT_BEFORE_INIT),
            ClaudeCodeFailed
        );
        assert_eq!(classify_turn(None, Some("SYNTHETIC_TOKEN"), "x"), Unknown);
    }

    #[test]
    fn detail_class_names_the_family() {
        use FailureClass::*;
        let d = |m: &str| detail_class(None, m, None);
        assert_eq!(d(INIT_TIMEOUT), InitTimeout);
        assert_eq!(d(EXIT_BEFORE_INIT), ClaudeExit);
        assert_eq!(d(EXIT_BEFORE_RESULT), ClaudeExit);
        assert_eq!(d(STREAM_TIMEOUT), StreamTimeout);
        assert_eq!(d(REJECTED_PLAIN), TurnRejected);
        assert_eq!(d(REJECTED_OVERLOADED), ApiError);
        assert_eq!(d(API_400), ApiError);
        assert_eq!(d(REFUSAL), Refused);
        assert_eq!(d(MCP_FAILED), ToolError);
        assert_eq!(d(INIT_FAILED), ClaudeError);
        assert_eq!(d(MAX_TURNS), ClaudeError);
        assert_eq!(
            d("agent_sdk: spawn claude (bridge): Permission denied (os error 13)"),
            SpawnFailed
        );
        assert_eq!(d(INTERRUPTED), Interrupted);
        assert_eq!(
            d("retries exhausted: agent_sdk: stream timeout (300s)"),
            StreamTimeout
        );
        assert_eq!(
            d(r#"zai returned 400 Bad Request: {"error":{"code":"x"}}"#),
            ApiError
        );
        assert_eq!(d("http error: something else"), Unclassified);
        assert_eq!(d(""), Unclassified);
        // chela's class, then the stderr hint, only when the message says nothing.
        assert_eq!(detail_class(Some("credits_exhausted"), "x", None), Budget);
        assert_eq!(
            detail_class(Some("turn_failed"), "x", Some(ToolError)),
            ToolError
        );
        assert_eq!(detail_class(None, "x", Some(ClaudeExit)), ClaudeExit);
        assert_eq!(
            detail_class(None, INIT_TIMEOUT, Some(ToolError)),
            InitTimeout
        );
    }

    /// Every token is a fixed lowercase word, equal to its serde form, and parses back; nothing else parses.
    #[test]
    fn failure_class_tokens_are_closed() {
        for class in FailureClass::ALL {
            let token = class.as_str();
            assert!(
                token.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'),
                "{token}"
            );
            assert_eq!(
                serde_json::to_string(&class).unwrap(),
                format!("\"{token}\"")
            );
            assert_eq!(FailureClass::from_token(token), Some(class));
        }
        for bad in [
            "",
            "Claude_Exit",
            "claude_exit ",
            "SYNTHETIC_TOKEN",
            "/Users/someone",
        ] {
            assert_eq!(FailureClass::from_token(bad), None, "{bad}");
        }
    }

    #[test]
    fn stderr_hint_keeps_the_strongest_class_and_forgets_on_take() {
        use FailureClass::*;
        let hint = StderrHint::default();
        assert_eq!(hint.take(), None);
        hint.note("[claude] ordinary progress line");
        assert_eq!(hint.take(), None);
        hint.note("[claude] API Error: 500 SYNTHETIC_TOKEN");
        assert_eq!(hint.take(), Some(ApiError));
        hint.note("[claude] MCP server chela failed");
        hint.note("[claude] unable to respond ... Usage Policy");
        assert_eq!(hint.take(), Some(ToolError));
        assert_eq!(hint.take(), None);
        hint.note("[agent_sdk] claude exited with status 1");
        assert_eq!(hint.take(), Some(ClaudeExit));
        hint.note("[agent_sdk] claude exited with status 1");
        hint.note("[claude] API Error: 500");
        assert_eq!(hint.take(), Some(ApiError));
        hint.note("[claude] API Error: 500");
        hint.clear();
        assert_eq!(hint.take(), None);
    }

    /// Whatever the message holds, the frame and the log carry only fixed words.
    #[test]
    fn no_claude_message_text_reaches_the_frame() {
        let leak = "SYNTHETIC_TOKEN /Users/someone https://example.invalid";
        for message in [
            format!("agent_sdk: API Error: 400 {leak}"),
            format!(
                "agent_sdk: claude rejected the turn ({leak}) and exited without a result event"
            ),
            format!("agent_sdk: You've hit your limit {leak}"),
            format!("agent_sdk: {leak}"),
        ] {
            let reason = classify_turn(None, None, &message);
            let detail = detail_class(None, &message, None);
            let frame = serde_json::to_string(&UiEvent::TurnFailed {
                reason,
                detail: Some(detail),
            })
            .unwrap();
            assert!(
                !frame.contains("SYNTHETIC_TOKEN")
                    && !frame.contains("/Users")
                    && !frame.contains("example"),
                "{frame}"
            );
        }
    }
}
