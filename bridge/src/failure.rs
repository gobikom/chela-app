//! chela `turn_error` message (and its top-level `kind`) -> fixed `TurnFailureReason` (#184). The only input is
//! the stdout `error` event of the failed turn; chela's stderr is never read for classification. Structure first:
//! 0. a `policy_block` for the bash capability seen in the same turn (`classify_turn`, #190)
//! 1. the Claude Code (`agent_sdk:`) family, on its own: chela's fixed phrases, the `API Error: <status> <json>`
//!    header (status, exact `error.type` parsed with serde) and a short allowlist of Claude Code's own notices,
//!    each only at the start of the text
//! 2. the provider JSON body chela embeds after "returned <status>…: " -> `error.code`
//! 3. the HTTP status chela prints after " returned "
//! 4. a few fixed chela phrases (a missing Claude Code #498, the bash-capability denial wording #190, the
//!    connection failure #480 and a missing provider credential #482)
//! 5. only when none of the above was definitive: chela's own top-level `kind` (chela#1299).
//!
//! [`detail_class`] adds a coarse fixed class of the same failure (for the log and the generic cards).
//! The message is never stored, logged or returned.
use crate::protocol::{FailureClass, TurnFailureReason};
use serde_json::Value;

/// chela's `policy_id` for the run-wide `bash` denial (chela-policy `HeadlessPolicy`, chela#24).
pub const BASH_CAPABILITY_POLICY: &str = "headless.bash-capability";

/// Structured first: a `policy_block` for the bash capability seen in this turn decides (#190). Then what the
/// message names definitively (a recognised SDK header or notice, a provider body code or status, a fixed
/// phrase). Only when the message gave no definitive evidence does chela's own top-level `kind` (a fixed word:
/// chela#1299) get a say; an unlisted `kind` is ignored. So a recognised header always beats `kind`.
pub fn classify_turn(
    blocked_policy: Option<&str>,
    class_kind: Option<&str>,
    message: &str,
) -> TurnFailureReason {
    use TurnFailureReason::*;
    if blocked_policy == Some(BASH_CAPABILITY_POLICY) {
        return CommandsBlocked;
    }
    let (by_message, definitive) = classify_message(message);
    if definitive {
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

/// The fixed class of a failed turn, for the log and the generic cards' "Details" line: the most specific
/// evidence in the message (or chela's budget `kind`), else `claude_error` for an `agent_sdk:` failure, else
/// `unclassified`. Never the text itself.
pub fn detail_class(class_kind: Option<&str>, message: &str) -> FailureClass {
    specific_class(class_kind, message).unwrap_or_else(|| {
        if sdk_text(message).is_some() {
            FailureClass::ClaudeError
        } else {
            FailureClass::Unclassified
        }
    })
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

/// The one log line of a failed turn: fixed tokens only, never the message (rule #21).
pub fn log_failure(reason: TurnFailureReason, class: FailureClass) {
    tracing::info!(reason = ?reason, class = class.as_str(), "turn failed");
}

/// `s` without the ASCII prefix `p`, compared without case.
fn strip_ci<'a>(s: &'a str, p: &str) -> Option<&'a str> {
    let head = s.get(..p.len())?;
    head.eq_ignore_ascii_case(p).then(|| &s[p.len()..])
}

fn starts_ci(s: &str, p: &str) -> bool {
    strip_ci(s, p).is_some()
}

/// The text after chela's `agent_sdk:` anchor (original case, trimmed at the start), behind chela's own
/// wrappers (`retries exhausted: `, `<provider> failed after <N> attempts: `).
fn sdk_text(message: &str) -> Option<&str> {
    let lower = message.to_ascii_lowercase();
    let core = unwrapped(&lower);
    // ASCII lowercasing keeps byte lengths: the core is the same-length tail of the original.
    let original = &message[message.len() - core.len()..];
    strip_ci(original, "agent_sdk:").map(str::trim_start)
}

/// What chela's `agent_sdk:` wrapper `claude rejected the turn (…) and exited without a result event` holds:
/// what Claude Code itself said.
fn sdk_inner(sdk: &str) -> &str {
    const OPEN: &str = "claude rejected the turn (";
    const CLOSE: &str = ") and exited without a result event";
    let Some(rest) = strip_ci(sdk, OPEN) else {
        return sdk;
    };
    let cut = rest.len().checked_sub(CLOSE.len());
    match cut.and_then(|i| rest.get(i..).map(|t| (i, t))) {
        Some((i, tail)) if tail.eq_ignore_ascii_case(CLOSE) => rest[..i].trim(),
        _ => rest.trim(),
    }
}

/// Claude Code's `API Error: <status> <json body>` line, read structurally from the ORIGINAL text: the status,
/// the exact `error.type` and (for one case) the start of `error.message`, parsed with serde. Nothing inside a
/// message is searched.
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
    if let Some(rest) = strip_ci(text, "please run /login") {
        text = rest.trim_start_matches([' ', '\u{b7}', '\u{2219}']);
    }
    let rest = strip_ci(text, "api error: ")?;
    if starts_ci(rest, "claude code is unable to respond") {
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
        .is_some_and(|m| starts_ci(m.trim_start(), "prompt is too long"));
    Some(ApiHeader {
        status,
        kind,
        too_long,
        refusal: false,
    })
}

/// A reason from a parsed header, and whether it is definitive. The exact error type decides when it is one
/// we know; a header without a known type falls back to its status, and a status we have no card for is
/// generic and NOT definitive (chela's `kind` may still name it).
fn header_reason(h: &ApiHeader) -> (TurnFailureReason, bool) {
    use TurnFailureReason::*;
    match h.kind.as_deref() {
        Some("overloaded_error" | "api_error") => (ServiceBusy, true),
        Some("rate_limit_error") => (UsageLimit, true),
        Some("authentication_error" | "permission_error") => (SignInRequired, true),
        Some("not_found_error") => (ModelUnavailable, true),
        Some("request_too_large") => (ContextTooLong, true),
        Some("invalid_request_error") if h.too_long => (ContextTooLong, true),
        Some("invalid_request_error") => (ClaudeCodeFailed, true),
        _ => match h.status {
            Some(401 | 403) => (SignInRequired, true),
            Some(404) => (ModelUnavailable, true),
            Some(413) => (ContextTooLong, true),
            Some(429) => (UsageLimit, true),
            Some(s) if (500..600).contains(&s) => (ServiceBusy, true),
            _ => (ClaudeCodeFailed, false),
        },
    }
}

/// Claude Code's limit notices as they head its text (lowercase), each followed by the end of the text or a
/// separator. An explicit allowlist of observed Claude Code wording (not in chela's source), not a suffix match.
const LIMIT_NOTICES: &[&str] = &[
    "you've hit your limit",
    "you\u{2019}ve hit your limit",
    "claude ai usage limit reached",
    "claude usage limit reached",
    "5-hour limit reached",
    "weekly limit reached",
    "opus weekly limit reached",
    "sonnet weekly limit reached",
];

fn is_limit_notice(inner: &str) -> bool {
    let lower = inner.trim_start().to_ascii_lowercase();
    LIMIT_NOTICES.iter().any(|notice| {
        lower.strip_prefix(notice).is_some_and(|rest| {
            rest.chars()
                .next()
                .is_none_or(|c| matches!(c, ' ' | '\u{b7}' | '\u{2219}' | '|' | ',' | '.'))
        })
    })
}

/// Claude Code's own plain-text notices (no `API Error:` header), each read only at the start of the text.
fn phrase_reason(inner: &str) -> Option<TurnFailureReason> {
    use TurnFailureReason::*;
    let inner = inner.trim_start();
    if starts_ci(inner, "not logged in")
        || starts_ci(inner, "invalid api key")
        || starts_ci(inner, "please run /login")
        || starts_ci(inner, "oauth token has expired")
    {
        Some(SignInRequired)
    } else if is_limit_notice(inner) {
        Some(UsageLimit)
    } else if starts_ci(inner, "prompt is too long") {
        Some(ContextTooLong)
    } else if starts_ci(inner, "there's an issue with the selected model")
        || starts_ci(inner, "there\u{2019}s an issue with the selected model")
    {
        Some(ModelUnavailable)
    } else {
        None
    }
}

/// A failure of the Claude Code (`agent/…`) path, from the text after `agent_sdk:`: the reason, and whether
/// the message itself was definitive. chela's `claude exited before initialize` and its other fixed phrases are
/// generic here (not definitive): chela's own `kind` may still say why.
fn claude_code(sdk: &str) -> (TurnFailureReason, bool) {
    use TurnFailureReason::*;
    if starts_ci(sdk, "interrupted by the user") {
        // The person's own stop, not a failure to explain.
        return (Unknown, true);
    }
    let inner = sdk_inner(sdk);
    if let Some(header) = api_header(inner) {
        return if header.refusal {
            (ClaudeCodeFailed, true)
        } else {
            header_reason(&header)
        };
    }
    match phrase_reason(inner) {
        Some(reason) => (reason, true),
        None => (ClaudeCodeFailed, false),
    }
}

/// The class the message or chela's `kind` names outright; `None` when it is generic.
fn specific_class(class_kind: Option<&str>, message: &str) -> Option<FailureClass> {
    use FailureClass::*;
    let by_message = if let Some(sdk) = sdk_text(message) {
        if starts_ci(sdk, "timed out waiting for initialize response") {
            Some(InitTimeout)
        } else if starts_ci(sdk, "claude exited before initialize response")
            || starts_ci(sdk, "claude subprocess exited with")
            || starts_ci(sdk, "wait after eof")
        {
            Some(ClaudeExit)
        } else if starts_ci(sdk, "stream timeout") {
            Some(StreamTimeout)
        } else if starts_ci(sdk, "spawn claude") {
            Some(SpawnFailed)
        } else if starts_ci(sdk, "interrupted by the user") {
            Some(Interrupted)
        } else {
            let inner = sdk_inner(sdk);
            if let Some(header) = api_header(inner) {
                Some(if header.refusal { Refused } else { ApiError })
            } else if starts_ci(inner, "mcp server") {
                Some(ToolError)
            } else if phrase_reason(inner).is_some() {
                Some(ApiError)
            } else if starts_ci(sdk, "claude rejected the turn") {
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

pub fn classify(message: &str) -> TurnFailureReason {
    classify_message(message).0
}

/// The reason the message names, and whether that is definitive (see [`classify_turn`]).
fn classify_message(message: &str) -> (TurnFailureReason, bool) {
    use TurnFailureReason::*;
    // The Claude Code family is read on its own and first: what Claude Code printed may quote any phrase the
    // generic checks below look for (a status, a body code, "usage limit"), and none of it may decide.
    if let Some(sdk) = sdk_text(message) {
        let lower = message.to_ascii_lowercase();
        return if spawn_claude_missing(unwrapped(&lower)) {
            (ClaudeNotFound, true)
        } else {
            claude_code(sdk)
        };
    }
    let reason = classify_generic(message);
    (reason, reason != Unknown)
}

fn classify_generic(message: &str) -> TurnFailureReason {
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
    } else {
        Unknown
    }
}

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
    fn detail_class_names_the_family() {
        use FailureClass::*;
        let d = |m: &str| detail_class(None, m);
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
        // chela's budget kind, only when the message says nothing.
        assert_eq!(detail_class(Some("credits_exhausted"), "x"), Budget);
        assert_eq!(detail_class(Some("turn_failed"), "x"), Unclassified);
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
        // The same quoted text does not move the detail class either.
        assert_eq!(
            detail_class(
                None,
                r#"agent_sdk: API Error: 529 {"message":"MCP server failed"}"#
            ),
            FailureClass::ApiError
        );
        assert_eq!(
            detail_class(
                None,
                "agent_sdk: the log says stream timeout and spawn claude"
            ),
            FailureClass::ClaudeError
        );
    }

    /// The generic Claude failure class is the fallback: a specific phrase or chela's budget `kind` beats it.
    #[test]
    fn generic_claude_error_is_the_fallback() {
        let generic = "agent_sdk: claude initialize failed: initialization failed";
        assert_eq!(detail_class(None, generic), FailureClass::ClaudeError);
        assert_eq!(
            detail_class(Some("credits_exhausted"), generic),
            FailureClass::Budget
        );
        assert_eq!(detail_class(None, INIT_TIMEOUT), FailureClass::InitTimeout);
    }

    const BAD_REQUEST_API_KEY: &str = r#"agent_sdk: API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"x-api-key header is invalid; check your api_key"}}"#;

    /// A recognised SDK header always beats chela's `kind`, even one that looks like a match for the text.
    #[test]
    fn a_recognised_header_beats_kind() {
        // A 400 invalid_request_error that mentions api_key is a generic Claude Code failure, never sign-in.
        assert_eq!(
            classify_turn(None, Some("provider_auth"), BAD_REQUEST_API_KEY),
            ClaudeCodeFailed
        );
        for (message, want) in [
            (API_529, ServiceBusy),
            (API_429, UsageLimit),
            (API_404, ModelUnavailable),
            (TOO_LARGE, ContextTooLong),
            (TOO_LONG_API, ContextTooLong),
            (API_401, SignInRequired),
            (LIMIT, UsageLimit),
            (BAD_MODEL, ModelUnavailable),
            (REFUSAL, ClaudeCodeFailed),
        ] {
            for kind in [
                "provider_auth",
                "model_unavailable",
                "context_exhausted",
                "policy_capability_denied",
            ] {
                assert_eq!(
                    classify_turn(None, Some(kind), message),
                    want,
                    "{kind} {message}"
                );
            }
        }
    }

    /// `kind` decides only when the message gave no definitive evidence: no header, an unrecognised type with an
    /// unmapped status, or no anchored notice.
    #[test]
    fn kind_is_used_when_the_message_is_not_definitive() {
        // No header, no notice: chela's own generic phrases.
        for message in [
            EXIT_BEFORE_INIT,
            INIT_TIMEOUT,
            STREAM_TIMEOUT,
            REJECTED_PLAIN,
            MAX_TURNS,
            "http error: something else",
            "",
        ] {
            assert_eq!(
                classify_turn(None, Some("provider_auth"), message),
                SignInRequired,
                "{message}"
            );
            assert_eq!(
                classify_turn(None, Some("model_unavailable"), message),
                ModelUnavailable,
                "{message}"
            );
            assert_eq!(
                classify_turn(None, Some("context_exhausted"), message),
                ContextTooLong,
                "{message}"
            );
        }
        // A header whose type is unknown and whose status has no card.
        let odd = r#"agent_sdk: API Error: 400 {"type":"error","error":{"type":"some_new_error","message":"x"}}"#;
        assert_eq!(
            classify_turn(None, Some("provider_auth"), odd),
            SignInRequired
        );
        assert_eq!(
            classify_turn(None, Some("provider_auth"), "agent_sdk: API Error: 400"),
            SignInRequired
        );
        // A quoted limit phrase later in the text is no notice.
        assert_eq!(
            classify_turn(
                None,
                Some("provider_auth"),
                "agent_sdk: the model said you've hit your limit"
            ),
            SignInRequired
        );
        // An unlisted kind is ignored.
        assert_eq!(
            classify_turn(None, Some("turn_failed"), EXIT_BEFORE_INIT),
            ClaudeCodeFailed
        );
        assert_eq!(classify_turn(None, Some("SYNTHETIC_TOKEN"), "x"), Unknown);
        assert_eq!(
            classify_turn(None, None, EXIT_BEFORE_INIT),
            ClaudeCodeFailed
        );
        // The person's own stop is definitive: no kind turns it into a failure card.
        assert_eq!(
            classify_turn(None, Some("provider_auth"), INTERRUPTED),
            Unknown
        );
    }

    /// Limit notices are an explicit allowlist, each at the start and ended by the text's end or a separator.
    #[test]
    fn limit_notices_are_an_allowlist() {
        all(
            &[
                "agent_sdk: You've hit your limit",
                "agent_sdk: You\u{2019}ve hit your limit \u{b7} resets 3pm",
                "agent_sdk: 5-hour limit reached \u{2219} resets 3pm",
                "agent_sdk: Weekly limit reached | resets Mon",
                "agent_sdk: Claude AI usage limit reached|1760000000",
                r#"agent_sdk: claude rejected the turn (5-hour limit reached \u{b7} resets 3pm) and exited without a result event"#,
            ],
            UsageLimit,
        );
        all(
            &[
                "agent_sdk: Request limit reached",
                "agent_sdk: Rate limit reached for tool x",
                "agent_sdk: 5-hour limit reachedXYZ",
                "agent_sdk: Your retry limit reached",
                "agent_sdk: You've hit your limiter",
            ],
            ClaudeCodeFailed,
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
            let detail = detail_class(None, &message);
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
