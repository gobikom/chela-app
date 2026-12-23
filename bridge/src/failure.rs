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
        atomic::{AtomicBool, AtomicU8, Ordering},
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

/// The fixed class of a failed turn, for the log and the generic cards' "Details" line. Order: the most
/// specific evidence first (chela's own anchored phrase, the structured SDK header, a status chela printed,
/// chela's own `kind`), then what chela's stderr hinted ([`StderrHint`]), and only then the generic
/// `claude_error` / `unclassified`. Never the text itself.
pub fn detail_class(
    class_kind: Option<&str>,
    message: &str,
    stderr: Option<FailureClass>,
) -> FailureClass {
    if let Some(class) = specific_class(class_kind, message) {
        return class;
    }
    if let Some(class) = stderr {
        return class;
    }
    let lower = message.to_ascii_lowercase();
    if unwrapped(&lower).starts_with("agent_sdk:") {
        FailureClass::ClaudeError
    } else {
        FailureClass::Unclassified
    }
}

/// Whether a stderr hint could still change [`detail_class`]: nothing more specific is known.
pub fn hint_could_matter(class_kind: Option<&str>, message: &str) -> bool {
    specific_class(class_kind, message).is_none()
}

fn is_budget_kind(kind: Option<&str>) -> bool {
    matches!(
        kind,
        Some(
            "paid_budget_exhausted"
                | "task_budget_exhausted"
                | "paid_budget_unavailable"
                | "credits_exhausted"
                | "child_credit_status_unknown"
        )
    )
}

/// The class the message or chela's `kind` names outright; `None` when it is generic.
fn specific_class(class_kind: Option<&str>, message: &str) -> Option<FailureClass> {
    use FailureClass::*;
    let lower = message.to_ascii_lowercase();
    let core = unwrapped(&lower);
    let by_message = if let Some(sdk) = core.strip_prefix("agent_sdk:") {
        let sdk = sdk.trim_start();
        // chela's own fixed phrases are read at the start only; so is everything below.
        if sdk.starts_with("timed out waiting for initialize response") {
            Some(InitTimeout)
        } else if sdk.starts_with("claude exited before initialize response")
            || sdk.starts_with("claude subprocess exited with")
            || sdk.starts_with("wait after eof")
        {
            Some(ClaudeExit)
        } else if sdk.starts_with("stream timeout") {
            Some(StreamTimeout)
        } else if sdk.starts_with("spawn claude") {
            Some(SpawnFailed)
        } else if sdk.starts_with("interrupted by the user") {
            Some(Interrupted)
        } else {
            let inner = sdk_inner(sdk);
            if let Some(header) = api_header(inner) {
                Some(if header.refusal { Refused } else { ApiError })
            } else if inner.starts_with("mcp server") {
                Some(ToolError)
            } else if phrase_reason(inner).is_some() {
                Some(ApiError)
            } else if sdk.starts_with("claude rejected the turn") {
                Some(TurnRejected)
            } else {
                None
            }
        }
    } else if status(message).is_some() {
        Some(ApiError)
    } else {
        None
    };
    by_message.or_else(|| is_budget_kind(class_kind).then_some(Budget))
}

/// The one log line of a failed turn: fixed tokens only, never the message (rule #21).
pub fn log_failure(reason: TurnFailureReason, class: FailureClass) {
    tracing::info!(reason = ?reason, class = class.as_str(), "turn failed");
}

/// A fixed class that chela's stderr hinted during the running turn (rule #21: a rank, never a byte of text).
/// The stderr drain notes lines into it; the event reader takes it when a turn fails. Cheap to clone.
///
/// Turn correlation: a line counts only while the reader has a turn open (between chela's `turn_start` and
/// `turn_end`). A line noted outside a turn (late, from the turn that just ended) is dropped, never blamed on
/// the next one. A line the drain reads after the reader saw the next `turn_start` cannot be told apart from
/// that turn's own; the window is the one stdout event it takes the drain to catch up.
#[derive(Clone, Default)]
pub struct StderrHint(Arc<HintState>);

#[derive(Default)]
struct HintState {
    rank: AtomicU8,
    /// A turn is running (as the event reader saw it): only then is a line kept.
    open: AtomicBool,
    /// A line was noted: wakes a reader that is waiting for the drain to catch up.
    noted: Notify,
}

/// How long a failed turn's reader waits for chela's stderr line, which chela wrote first but the drain task
/// may not have read yet. Only when a hint could change the class; it ends the moment a hint arrives.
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
    /// A turn starts: earlier hints are forgotten and lines count again.
    pub fn open(&self) {
        self.0.rank.store(0, Ordering::Release);
        self.0.open.store(true, Ordering::Release);
    }

    /// The turn ended: its hints are forgotten and later lines are dropped until the next turn starts.
    pub fn close(&self) {
        self.0.open.store(false, Ordering::Release);
        self.0.rank.store(0, Ordering::Release);
    }

    /// Looks at one stderr line (lossy text, at most [`HINT_LINE_MAX`] bytes of it) and, inside a turn,
    /// remembers the most specific class it shows, if any.
    pub fn note(&self, line: &str) {
        if !self.0.open.load(Ordering::Acquire) {
            return;
        }
        if let Some(class) = hint_for_line(&line.to_ascii_lowercase())
            && let Some(at) = HINT_ORDER.iter().position(|c| *c == class)
        {
            self.0.rank.fetch_max(1 + at as u8, Ordering::AcqRel);
            self.0.noted.notify_one();
        }
    }

    /// The class noted since the turn started, and forget it.
    pub fn take(&self) -> Option<FailureClass> {
        let rank = self.0.rank.swap(0, Ordering::AcqRel);
        usize::from(rank)
            .checked_sub(1)
            .and_then(|i| HINT_ORDER.get(i).copied())
    }

    /// Like [`Self::take`], but when nothing was noted yet, waits up to `grace` for the drain to note a line.
    /// Outside a turn there is nothing to wait for.
    pub async fn take_within(&self, grace: Duration) -> Option<FailureClass> {
        let deadline = Instant::now() + grace;
        while self.0.open.load(Ordering::Acquire) && self.0.rank.load(Ordering::Acquire) == 0 {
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
}

/// What a chela stderr line shows. chela echoes the `claude` process's stderr as `[claude] …` and prints its
/// own `[agent_sdk] …`; only those two tags count, and only at the start of the text after the tag (the same
/// anchoring as the message: a quoted phrase later in a line never matches). Input is lowercase.
fn hint_for_line(lower: &str) -> Option<FailureClass> {
    use FailureClass::*;
    let text = lower
        .strip_prefix("[claude] ")
        .or_else(|| lower.strip_prefix("[agent_sdk] "))?
        .trim_start();
    if let Some(header) = api_header(text) {
        Some(if header.refusal { Refused } else { ApiError })
    } else if text.starts_with("mcp server")
        && (text.contains("fail") || text.contains("error") || text.contains("timed out"))
    {
        Some(ToolError)
    } else if text.starts_with("claude exited") || text.starts_with("claude subprocess exited") {
        Some(ClaudeExit)
    } else {
        None
    }
}

/// The text of an `agent_sdk:` failure without chela's `claude rejected the turn (…) and exited without a
/// result event` wrapper: what Claude Code itself said. `sdk` is lowercase and trimmed.
fn sdk_inner(sdk: &str) -> &str {
    match sdk.strip_prefix("claude rejected the turn (") {
        Some(rest) => rest
            .strip_suffix(") and exited without a result event")
            .unwrap_or(rest)
            .trim(),
        None => sdk,
    }
}

/// Claude Code's `API Error: <status> <json body>` line, read structurally: the status, the exact
/// `error.type` field and (for one case) the start of `error.message`. Nothing inside a message is searched.
struct ApiHeader {
    status: Option<u16>,
    kind: Option<String>,
    /// `error.message` starts with `prompt is too long`.
    too_long: bool,
    /// `API Error: Claude Code is unable to respond to this request …` (a refusal has no status).
    refusal: bool,
}

/// The header at the very start of `text` (after an optional `Please run /login ·` lead-in), or `None`.
fn api_header(text: &str) -> Option<ApiHeader> {
    let mut text = text.trim_start();
    if let Some(rest) = text.strip_prefix("please run /login") {
        text = rest.trim_start_matches([' ', '\u{b7}', '\u{2219}']);
    }
    let rest = text.strip_prefix("api error: ")?;
    if rest.starts_with("claude code is unable to respond") {
        return Some(ApiHeader {
            status: None,
            kind: None,
            too_long: false,
            refusal: true,
        });
    }
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    let status = (digits == 3).then(|| rest[..3].parse().ok()).flatten();
    let body = rest[digits..].trim_start();
    let parsed = serde_json::Deserializer::from_str(body)
        .into_iter::<Value>()
        .next()
        .and_then(Result::ok);
    let error = parsed.as_ref().map(|v| &v["error"]);
    let kind = error.and_then(|e| e["type"].as_str()).map(str::to_owned);
    let too_long = error
        .and_then(|e| e["message"].as_str())
        .is_some_and(|m| m.trim_start().starts_with("prompt is too long"));
    Some(ApiHeader {
        status,
        kind,
        too_long,
        refusal: false,
    })
}

/// A reason from a parsed header: the exact error type decides; only a header without a known type falls back
/// to its status.
fn header_reason(h: &ApiHeader) -> TurnFailureReason {
    use TurnFailureReason::*;
    match h.kind.as_deref() {
        Some("overloaded_error" | "api_error") => ServiceBusy,
        Some("rate_limit_error") => UsageLimit,
        Some("authentication_error" | "permission_error") => SignInRequired,
        Some("not_found_error") => ModelUnavailable,
        Some("request_too_large") => ContextTooLong,
        Some("invalid_request_error") if h.too_long => ContextTooLong,
        Some("invalid_request_error") => ClaudeCodeFailed,
        _ => match h.status {
            Some(401 | 403) => SignInRequired,
            Some(404) => ModelUnavailable,
            Some(413) => ContextTooLong,
            Some(429) => UsageLimit,
            Some(s) if (500..600).contains(&s) => ServiceBusy,
            _ => ClaudeCodeFailed,
        },
    }
}

/// Claude Code's own plain-text notices (no `API Error:` header), each read only at the start of the text.
fn phrase_reason(inner: &str) -> Option<TurnFailureReason> {
    use TurnFailureReason::*;
    let head = inner
        .split(['\u{b7}', '\u{2219}', '|'])
        .next()
        .unwrap_or(inner)
        .trim();
    if inner.starts_with("not logged in")
        || inner.starts_with("invalid api key")
        || inner.starts_with("please run /login")
        || inner.starts_with("oauth token has expired")
    {
        Some(SignInRequired)
    } else if inner.starts_with("you've hit your limit")
        || inner.starts_with("you\u{2019}ve hit your limit")
        || head.ends_with("limit reached")
    {
        Some(UsageLimit)
    } else if inner.starts_with("prompt is too long") {
        Some(ContextTooLong)
    } else if inner.starts_with("there's an issue with the selected model")
        || inner.starts_with("there\u{2019}s an issue with the selected model")
    {
        Some(ModelUnavailable)
    } else {
        None
    }
}

pub fn classify(message: &str) -> TurnFailureReason {
    use TurnFailureReason::*;
    // The Claude Code family is read on its own and first: what Claude Code printed may quote any phrase the
    // generic checks below look for (a status, a body code, "usage limit"), and none of it may decide.
    let lower_all = message.to_ascii_lowercase();
    let core_all = unwrapped(&lower_all);
    if let Some(sdk) = core_all.strip_prefix("agent_sdk:") {
        return if spawn_claude_missing(core_all) {
            ClaudeNotFound
        } else {
            claude_code(sdk)
        };
    }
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
    } else {
        Unknown
    }
}

/// A failure of the Claude Code (`agent/…`) path, from the text after `agent_sdk:` (lowercase). Read
/// structurally, most specific first: chela's own fixed phrase, then Claude Code's `API Error: <status> <json>`
/// header (status, exact `error.type`), then its plain-text notices, each only at the start. Nothing inside a
/// body or message is searched, so a quoted phrase cannot override the real failure. Every other `agent_sdk:`
/// failure is `ClaudeCodeFailed`.
fn claude_code(sdk: &str) -> TurnFailureReason {
    let sdk = sdk.trim_start();
    if sdk.starts_with("interrupted by the user") {
        // The person's own stop, not a failure to explain.
        return TurnFailureReason::Unknown;
    }
    let inner = sdk_inner(sdk);
    if let Some(header) = api_header(inner) {
        return if header.refusal {
            TurnFailureReason::ClaudeCodeFailed
        } else {
            header_reason(&header)
        };
    }
    phrase_reason(inner).unwrap_or(TurnFailureReason::ClaudeCodeFailed)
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
        hint.open();
        assert_eq!(hint.take(), None);
        hint.note("[claude] ordinary progress line");
        assert_eq!(hint.take(), None);
        hint.note("[claude] API Error: 500 SYNTHETIC_TOKEN");
        assert_eq!(hint.take(), Some(ApiError));
        hint.note("[claude] MCP server chela failed");
        hint.note("[claude] API Error: Claude Code is unable to respond to this request");
        assert_eq!(hint.take(), Some(ToolError));
        assert_eq!(hint.take(), None);
        hint.note("[agent_sdk] claude subprocess exited with exit status: 1");
        assert_eq!(hint.take(), Some(ClaudeExit));
        hint.note("[agent_sdk] claude exited before initialize response");
        hint.note("[claude] API Error: 500");
        assert_eq!(hint.take(), Some(ApiError));
        hint.note("[claude] API Error: 500");
        hint.close();
        assert_eq!(hint.take(), None);
    }

    /// Only the two tags chela puts on its stderr count, and only a phrase at the start of the text after
    /// the tag: a quoted phrase later in a line, or an untagged line, never hints.
    #[test]
    fn stderr_hint_ignores_quoted_and_untagged_text() {
        let hint = StderrHint::default();
        hint.open();
        for line in [
            "API Error: 500",
            "[claude] note: API Error: 500",
            "[claude] the user wrote API Error: 500",
            "[claude] hello MCP server chela failed",
            "[other] API Error: 500",
            "[claude]API Error: 500",
            "[agent_sdk] warning: claude exited before initialize response",
        ] {
            hint.note(line);
            assert_eq!(hint.take(), None, "{line}");
        }
    }

    /// Turn correlation, by explicit events: a late line after `turn_end` is dropped, so it can never be
    /// blamed on the next turn; the next turn's own line still counts.
    #[test]
    fn a_late_stderr_line_is_not_blamed_on_the_next_turn() {
        let hint = StderrHint::default();
        hint.open(); // turn 1
        hint.note("[claude] API Error: 500");
        hint.close(); // turn 1 ended; the hint went with it
        hint.note("[claude] MCP server chela failed"); // a line of turn 1, read late
        hint.open(); // turn 2
        assert_eq!(hint.take(), None);
        hint.note("[claude] API Error: 529");
        assert_eq!(hint.take(), Some(FailureClass::ApiError));
        // A line before any turn is dropped too.
        let fresh = StderrHint::default();
        fresh.note("[claude] API Error: 500");
        fresh.open();
        assert_eq!(fresh.take(), None);
    }

    /// The grace ends the moment a line arrives, and otherwise at its deadline: both on Tokio's paused clock,
    /// so nothing here waits in real time.
    #[tokio::test(start_paused = true)]
    async fn the_hint_wait_ends_on_a_line_or_at_the_deadline() {
        let hint = StderrHint::default();
        hint.open();
        // Nothing arrives: the wait ends at the grace (virtual time), with no hint.
        let started = Instant::now();
        assert_eq!(hint.take_within(HINT_GRACE).await, None);
        assert!(started.elapsed() >= HINT_GRACE);
        // A line arrives mid-wait: the wait returns it before the deadline.
        let writer = hint.clone();
        let late = tokio::spawn(async move {
            tokio::time::sleep(HINT_GRACE / 3).await;
            writer.note("[claude] MCP server chela failed");
        });
        let started = Instant::now();
        assert_eq!(
            hint.take_within(HINT_GRACE).await,
            Some(FailureClass::ToolError)
        );
        assert!(started.elapsed() < HINT_GRACE);
        late.await.unwrap();
        // Outside a turn there is nothing to wait for: it returns at once.
        hint.close();
        let started = Instant::now();
        assert_eq!(hint.take_within(HINT_GRACE).await, None);
        assert_eq!(started.elapsed(), Duration::ZERO);
    }

    #[test]
    fn only_a_generic_failure_can_use_a_hint() {
        assert!(hint_could_matter(None, "http error: something else"));
        assert!(hint_could_matter(
            None,
            "agent_sdk: claude initialize failed: x"
        ));
        assert!(!hint_could_matter(None, INIT_TIMEOUT));
        assert!(!hint_could_matter(None, API_529));
        assert!(!hint_could_matter(Some("credits_exhausted"), "x"));
        assert!(!hint_could_matter(
            None,
            r#"zai returned 400 Bad Request: {}"#
        ));
    }

    /// Quoted text inside an anchored SDK failure never overrides its real header: the status, then the exact
    /// error type; fallback phrases are read only at the start of the text.
    #[test]
    fn quoted_text_does_not_override_the_real_failure() {
        // The header says overloaded; the quoted words say other things.
        all(
            &[
                r#"agent_sdk: API Error: 529 {"message":"usage limit"}"#,
                r#"agent_sdk: API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"You've hit your limit"}}"#,
                r#"agent_sdk: API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"API Error: 401 Prompt is too long"}}"#,
                r#"agent_sdk: API Error: 500 {"type":"error","error":{"type":"api_error","message":"API Error: 401 authentication_error"}}"#,
                r#"agent_sdk: claude rejected the turn (API Error: 529 {"error":{"type":"overloaded_error","message":"usage limit"}}) and exited without a result event"#,
                r#"agent_sdk: API Error: 529 {"error":{"code":"model_not_found"}}"#,
                r#"agent_sdk: API Error: 529 body says zai returned 401 Unauthorized"#,
            ],
            ServiceBusy,
        );
        // The exact type wins over the status.
        all(
            &[
                r#"agent_sdk: API Error: 500 {"type":"error","error":{"type":"rate_limit_error","message":"x"}}"#,
                r#"agent_sdk: API Error: 529 {"type":"error","error":{"type":"rate_limit_error","message":"overloaded"}}"#,
            ],
            UsageLimit,
        );
        all(
            &[
                r#"agent_sdk: API Error: 500 {"type":"error","error":{"type":"authentication_error","message":"x"}}"#,
            ],
            SignInRequired,
        );
        // A bad request is generic unless its message STARTS with the prompt-too-long notice.
        all(
            &[
                r#"agent_sdk: API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"bad field: prompt is too long inside"}}"#,
                r#"agent_sdk: API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"You've hit your limit"}}"#,
            ],
            ClaudeCodeFailed,
        );
        // A phrase later in plain text is not a notice.
        all(
            &[
                "agent_sdk: the model said you've hit your limit",
                "agent_sdk: note: prompt is too long",
                "agent_sdk: see API Error: 429 above",
                "agent_sdk: claude initialize failed: Not logged in",
                "agent_sdk: API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy; usage limit",
            ],
            ClaudeCodeFailed,
        );
        // The same quoted text does not move the detail class or the hint either.
        assert_eq!(
            detail_class(
                None,
                r#"agent_sdk: API Error: 529 {"message":"MCP server failed"}"#,
                None
            ),
            FailureClass::ApiError
        );
        assert_eq!(
            detail_class(
                None,
                "agent_sdk: the log says stream timeout and spawn claude",
                None
            ),
            FailureClass::ClaudeError
        );
    }

    /// The generic Claude failure class comes last: structured evidence and stderr both beat it.
    #[test]
    fn generic_claude_error_is_assigned_after_stderr() {
        let generic = "agent_sdk: claude initialize failed: initialization failed";
        assert_eq!(detail_class(None, generic, None), FailureClass::ClaudeError);
        assert_eq!(
            detail_class(None, generic, Some(FailureClass::ToolError)),
            FailureClass::ToolError
        );
        assert_eq!(
            detail_class(
                Some("credits_exhausted"),
                generic,
                Some(FailureClass::ToolError)
            ),
            FailureClass::Budget
        );
        // A specific chela phrase still beats the hint.
        assert_eq!(
            detail_class(None, INIT_TIMEOUT, Some(FailureClass::ToolError)),
            FailureClass::InitTimeout
        );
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
