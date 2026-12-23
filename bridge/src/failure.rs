//! chela `turn_error` message -> fixed `TurnFailureReason` (#184). chela 1.49.x puts no class on the
//! wire (session_mode.rs `finish_turn`), so this reads the message, structure first:
//! 0. a `policy_block` for the bash capability seen in the same turn (`classify_turn`, #190)
//! 1. the provider JSON body chela embeds after "returned <status>…: " -> `error.code`
//! 2. the HTTP status chela prints after " returned "
//! 3. a few fixed chela phrases (including a missing Claude Code #498, the bash-capability denial wording, #190, the
//!    connection failure #480 and a missing provider credential #482).
//!
//! The message is never stored, logged or returned.
use crate::protocol::TurnFailureReason;
use serde_json::Value;

/// chela's `policy_id` for the run-wide `bash` denial (chela-policy `HeadlessPolicy`, chela#24).
pub const BASH_CAPABILITY_POLICY: &str = "headless.bash-capability";

/// Structured first: a `policy_block` for the bash capability seen in this turn decides (#190).
pub fn classify_turn(blocked_policy: Option<&str>, message: &str) -> TurnFailureReason {
    if blocked_policy == Some(BASH_CAPABILITY_POLICY) {
        return TurnFailureReason::CommandsBlocked;
    }
    classify(message)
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
    } else {
        Unknown
    }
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
        // Not it: another spawn failure, another program, or the phrase only quoted later.
        all(
            &[
                "agent_sdk: spawn claude (bridge): Permission denied (os error 13)",
                "agent_sdk: spawn node (bridge): No such file or directory (os error 2)",
                "note: agent_sdk: spawn claude (bridge): No such file or directory",
                "agent_sdk: spawn claude-helper (bridge): No such file or directory (os error 2)",
                "agent_sdk: spawn claude (bridge): Permission denied: No such file or directory",
                "agent_sdk: spawn claude (other): No such file or directory",
            ],
            Unknown,
        );
        let frame = serde_json::to_string(&UiEvent::TurnFailed {
            reason: classify(spawn),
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
            classify_turn(Some(BASH_CAPABILITY_POLICY), auth),
            CommandsBlocked
        );
        assert_eq!(
            classify_turn(Some(BASH_CAPABILITY_POLICY), ""),
            CommandsBlocked
        );
        assert_eq!(classify_turn(None, BASH_DENIED), CommandsBlocked);
        assert_eq!(
            classify_turn(Some("headless.credential-path"), auth),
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
}
