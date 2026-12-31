//! chela-supplied tokens -> fixed codes compiled into the bridge (rule #21, #200).
//!
//! chela's codes, reasons and event names are upstream text: a fake or future chela can put
//! anything there. Each function here returns a `&'static str` from a closed list, so what
//! reaches a log, a startup error or a UI frame is always bridge text, never chela's bytes.
//! The lists are chela 1.49.x's own names (chela-transport `Event`, `RejectReason`, and the
//! `code` of its `error` events); anything else reads as `"other"`.

/// chela's `error.code` values (chela 1.49.x `Event::Error` and `fail(..)` call sites).
const ERROR_CODES: &[&str] = &[
    "bad_cwd",
    "bash_unavailable",
    "compact_blocked",
    "compact_hook_failed",
    "compact_interrupted",
    "compact_noop",
    "compact_transcript_unavailable",
    "context_exhausted",
    "credits_exhausted",
    "delivery_watchdog_panicked",
    "delivery_watchdog_spawn_failed",
    "goal_nudge",
    "interrupt_token_unavailable",
    "mcp_init_failed",
    "memory_mcp_init_failed",
    "other",
    "panic",
    "policy_capability_denied",
    "policy_waived",
    "post_compact_context_added",
    "post_compact_hook_failed",
    "prompt",
    "provider_auth",
    "provider_init",
    "provider_warning",
    "result_path",
    "retry_failed",
    "sandbox_confinement_downgraded",
    "sandbox_gh_conflict",
    "sandbox_unavailable",
    "server_error",
    "share_unknown",
    "signal_thread_dead",
    "skill_unreadable",
    "token_expired",
    "turn_error",
    "turn_failed",
    "unknown_skill",
    "unplanned_edit_warning",
    "usage",
];

/// The non-fatal `error.code`s with which chela refuses a prompt's `skill` (chela#65): the prompt was acked, no turn runs.
pub const SKILL_REFUSALS: &[&str] = &["unknown_skill", "skill_unreadable"];

/// chela's `input_ack.reason` values (chela-transport `RejectReason`, snake_case).
const ACK_REASONS: &[&str] = &[
    "action_mismatch",
    "duplicate",
    "invalid_transition",
    "malformed",
    "no_human_channel",
    "no_turn_running",
    "not_delivered",
    "queue_full",
    "replay",
    "stale_attach",
    "stale_hello",
    "steer_unavailable",
    "unknown_request",
    "unsupported_in_this_phase",
];

/// chela's stream-json event `type` names (chela-transport `Event::kind`, plus the older
/// `task_start` / `turn_start` / `thinking`).
const EVENT_TYPES: &[&str] = &[
    "approval_request",
    "attach_changed",
    "attach_rejected",
    "budget_charge",
    "budget_exhausted",
    "budget_raised",
    "compact",
    "compact_notice",
    "error",
    "goal_done",
    "goal_wake_held",
    "heartbeat",
    "input_ack",
    "input_rejected",
    "interrupt_pending",
    "killed_by_switch",
    "message",
    "message_delta",
    "message_delta_reset",
    "model_switch",
    "model_switch_result",
    "phase_change",
    "plan_progress",
    "plan_proposed",
    "plan_resolved",
    "policy_block",
    "policy_evaluated",
    "policy_override",
    "process_end",
    "process_start",
    "provider_usage",
    "read_file_result",
    "session_note",
    "skill_loaded",
    "spawn_decision",
    "steer_applied",
    "subagent_end",
    "subagent_progress",
    "subagent_start",
    "task_end",
    "task_start",
    "thinking",
    "tool_call",
    "tool_result",
    "turn_end",
    "turn_retry",
    "turn_start",
    "user_shell_result",
];

/// Shown for a value that is not on the list. Never the value itself.
pub const OTHER: &str = "other";
/// Shown when chela sent no value (or not a string).
pub const MISSING: &str = "missing";

fn fixed(list: &'static [&'static str], raw: Option<&str>) -> &'static str {
    match raw {
        None => MISSING,
        Some(raw) => list
            .iter()
            .find(|known| **known == raw)
            .map_or(OTHER, |k| k),
    }
}

/// The fixed form of a chela `error.code`.
pub fn error_code(raw: Option<&str>) -> &'static str {
    fixed(ERROR_CODES, raw)
}

/// The fixed `error.code`s that mean chela could not sign in to its AI service. A startup that
/// ends on one keeps it as its cause even when the probe write failed, the error came first or
/// stdout closed (the desktop shows a sign-in page for it).
pub fn sign_in_cause(code: &str) -> Option<&'static str> {
    ["provider_auth", "token_expired"]
        .into_iter()
        .find(|known| *known == code)
}

/// The fixed form of a chela `input_ack.reason`.
pub fn ack_reason(raw: Option<&str>) -> &'static str {
    fixed(ACK_REASONS, raw)
}

/// The fixed form of a chela event `type`.
pub fn event_type(raw: Option<&str>) -> &'static str {
    fixed(EVENT_TYPES, raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MARKER: &str = "ac21_marker_7f3e";

    #[test]
    fn known_values_map_to_themselves() {
        for list in [ERROR_CODES, ACK_REASONS, EVENT_TYPES] {
            for known in list {
                assert_eq!(fixed(list, Some(known)), *known);
                // Every entry is a short snake_case token.
                assert!(
                    (1..=40).contains(&known.len())
                        && known.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'),
                    "{known}"
                );
            }
        }
        assert_eq!(error_code(Some("provider_auth")), "provider_auth");
        assert_eq!(ack_reason(Some("no_turn_running")), "no_turn_running");
        assert_eq!(event_type(Some("policy_evaluated")), "policy_evaluated");
    }

    #[test]
    fn anything_else_is_a_fixed_word_never_the_input() {
        for raw in [
            MARKER,
            "",
            "Usage",
            "usage ",
            "usage\n",
            "/Users/someone",
            "https://example.invalid",
            "\u{1b}[31m",
            "ก",
        ] {
            for f in [error_code, ack_reason, event_type] {
                assert_eq!(f(Some(raw)), OTHER, "{raw:?}");
            }
        }
        for f in [error_code, ack_reason, event_type] {
            assert_eq!(f(None), MISSING);
        }
    }

    #[test]
    fn the_results_are_the_bridges_own_strings() {
        // Same text, but never the caller's allocation: nothing chela sent is kept.
        let raw = String::from("usage");
        let code = error_code(Some(&raw));
        assert_eq!(code, "usage");
        assert_ne!(code.as_ptr(), raw.as_ptr());
    }

    #[test]
    fn only_the_fixed_sign_in_codes_are_sign_in_causes() {
        assert_eq!(sign_in_cause("provider_auth"), Some("provider_auth"));
        assert_eq!(sign_in_cause("token_expired"), Some("token_expired"));
        for other in [
            "provider_init",
            "usage",
            "other",
            "missing",
            "provider_auth_x",
            "",
        ] {
            assert_eq!(sign_in_cause(other), None, "{other}");
        }
        // Each is one of chela's own error codes, so `error_code` keeps it.
        for code in ["provider_auth", "token_expired"] {
            assert_eq!(error_code(Some(code)), code);
        }
    }
}
