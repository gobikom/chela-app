//! chela event -> UiEvent + session state. Approval rules: B7-B11, B16.
use crate::{
    changes::{ChangeSet, ChangedFiles},
    codes,
    protocol::{ActivityCategory, StopReason, UiEvent},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
};

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum ReplyError {
    #[error("unknown_approval")]
    UnknownApproval,
    #[error("bad_decision")]
    BadDecision,
}

/// Fixed `tool_finished.output` for a `policy_block`: chela's `reason` is never forwarded (#21).
pub const POLICY_BLOCKED_OUTPUT: &str = "blocked by policy";

#[derive(Default)]
pub struct Session {
    pending: BTreeMap<String, String>, // approval id -> recorded action_hash
    answered: BTreeMap<String, (String, String)>, // frame id -> (approval id, UI decision)
    /// Answered frames whose turn already ended: a late ack still resolves them, but they no
    /// longer count as waiting.
    ended: BTreeSet<String>,
    auto_denials: Vec<Value>,
    last_tool: String,
    active: bool,
    /// #190: this running turn hit chela's run-wide bash denial (policy_block), consumed by its turn_error.
    commands_blocked: bool,
    gone: bool,
    /// Item 5: files chela's file tools changed. Tracked beside `on_event`, never in its output.
    changes: ChangeSet,
    /// How many approval requests the bridge denied itself: logged instead of any id (#200).
    auto_denied: u64,
}

/// Frame ids of the bridge's own auto-denials: they answer requests that were never shown.
pub const AUTO_DENY_PREFIX: &str = "bridge-deny-";

/// Shown to the UI in place of an approval id that is not a short token (#200). chela still gets
/// its own id back in the denial; the UI and the logs never see it.
pub const MALFORMED_APPROVAL_ID: &str = "bridge-malformed-approval";

/// An approval id the bridge repeats to the UI: `^[A-Za-z0-9._:-]{1,128}$` (chela's own ids are
/// `approval-N`). Anything else could carry chela text, newlines or terminal escapes.
pub fn valid_approval_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// The id the UI may see for `id`: itself when it is a short token, else the fixed placeholder.
fn shown_id(id: &str) -> String {
    if valid_approval_id(id) {
        id.to_owned()
    } else {
        MALFORMED_APPROVAL_ID.to_owned()
    }
}

fn s(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap_or_default().to_owned()
}

fn shown<'a>(v: &'a Value, display: &str, plain: &str) -> Option<&'a str> {
    // B10: the plain field is used only when the display key is absent/null
    // (chela unmasked). A present display value, even blank, never falls back
    // to the raw text, which may hold what masking hid.
    let field = match v.get(display) {
        Some(d) if !d.is_null() => d,
        _ => &v[plain],
    };
    field.as_str().filter(|t| !t.trim().is_empty())
}

impl Session {
    /// A session for a task whose canonical work folder is `root` (text only; never read).
    /// `Session::default()` has no root: every absolute file-tool path then counts as outside.
    pub fn with_root(root: PathBuf) -> Self {
        Self {
            changes: ChangeSet::new(Some(root)),
            ..Self::default()
        }
    }

    /// The changed-files snapshot (item 5). Read-only; `on_event` keeps it current.
    pub fn changes(&self) -> &ChangedFiles {
        self.changes.snapshot()
    }

    pub fn pending_ids(&self) -> Vec<&str> {
        self.pending.keys().map(String::as_str).collect()
    }

    /// Whether a displayed approval is unresolved: still pending, or answered with its ack not
    /// yet seen. Auto-denials of never-displayed requests do not count. This is what the bridge
    /// has observed, not a query of chela, which alone decides and expires requests.
    pub fn waiting(&self) -> bool {
        !self.pending.is_empty()
            || self
                .answered
                .keys()
                .any(|frame| !frame.starts_with(AUTO_DENY_PREFIX) && !self.ended.contains(frame))
    }

    /// Bodies of `approval_answer` frames the bridge must send itself (B9).
    /// Contract: the driver calls this after EVERY `on_event` and sends each body
    /// (then `correlate`s its frame as `reject`); a denial left queued is never sent.
    pub fn take_auto_denials(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.auto_denials)
    }

    /// Answer a RECORDED pending approval with its RECORDED hash (Invariant c).
    /// A bad decision leaves the approval pending so the UI bug surfaces (B8).
    pub fn reply(&mut self, id: &str, decision: &str) -> Result<Value, ReplyError> {
        if self.gone || !self.pending.contains_key(id) {
            return Err(ReplyError::UnknownApproval);
        }
        let wire = match decision {
            "once" => "allow",
            "always" => "allow_session",
            "reject" => "deny",
            _ => return Err(ReplyError::BadDecision),
        };
        let hash = self.pending.remove(id).unwrap_or_default();
        Ok(json!({"request_id":id,"action_hash":hash,"decision":wire}))
    }

    /// The write that carried `body` failed, so chela is still waiting on this approval:
    /// put it back (answerable again, with its recorded hash) and drop the frame's entry.
    pub fn restore(&mut self, frame: &str, id: &str, body: &Value) {
        self.answered.remove(frame);
        self.ended.remove(frame);
        if !self.gone
            && let Some(hash) = body["action_hash"].as_str()
        {
            self.pending.insert(id.into(), hash.into());
        }
    }

    /// Drop a frame whose write failed, so no `input_ack` can ever resolve it.
    pub fn forget(&mut self, frame: &str) {
        self.answered.remove(frame);
        self.ended.remove(frame);
    }

    /// Remember which frame carried the answer so its `input_ack` can resolve it.
    /// An id that is not a short token is remembered as [`MALFORMED_APPROVAL_ID`], so its
    /// resolution never repeats it to the UI (#200).
    pub fn correlate(&mut self, frame: &str, id: &str, decision: &str) {
        self.answered
            .insert(frame.into(), (shown_id(id), decision.into()));
    }

    /// The turn is over: answers still awaiting an ack stop counting as waiting, but a late
    /// ack still resolves them.
    fn end_answers(&mut self) {
        self.ended.extend(self.answered.keys().cloned());
    }

    fn clear_pending(&mut self, why: &str, out: &mut Vec<UiEvent>) {
        self.end_answers();
        for id in std::mem::take(&mut self.pending).into_keys() {
            let error = Some(why.to_owned());
            out.push(UiEvent::ApprovalResolved {
                id,
                decision: "reject".into(),
                error,
            });
        }
    }

    /// The one terminal transition: resolve pending approvals, drop queued work, and emit
    /// exactly one `AgentStopped` (I-L). Empty once the agent is already gone.
    pub fn stop(&mut self, reason: StopReason) -> Vec<UiEvent> {
        let mut out = Vec::new();
        if self.gone {
            return out;
        }
        self.clear_pending("chela stopped", &mut out);
        self.answered.clear();
        self.ended.clear();
        self.auto_denials.clear();
        self.changes.end_turn();
        self.active = false;
        self.commands_blocked = false;
        self.gone = true;
        out.push(UiEvent::AgentStopped { reason });
        out
    }

    pub fn on_event(&mut self, v: &Value) -> Vec<UiEvent> {
        let mut out = Vec::new();
        let kind = v["type"].as_str().unwrap_or_default();
        if self.gone && kind != "process_end" {
            return out; // I-L: nothing after agent_stopped
        }
        match kind {
            "task_start" | "turn_start" if !self.active => {
                self.active = true;
                self.commands_blocked = false;
                out.push(UiEvent::TurnStarted);
            }
            "task_start" | "turn_start" => {}
            "thinking" => out.push(UiEvent::Thinking { text: s(v, "text") }),
            "message" => out.push(UiEvent::Text { text: s(v, "text") }),
            "tool_call" => {
                self.last_tool = s(v, "id");
                let (id, name) = (s(v, "id"), s(v, "name"));
                // The input is read for change tracking only; it never reaches the UI (#200).
                self.changes
                    .on_call(&id, &name, v["input"].as_str().unwrap_or_default());
                out.push(UiEvent::ToolStarted { id, name });
            }
            "tool_result" => {
                let (id, ok, output) = (s(v, "id"), v["is_error"] != true, s(v, "output"));
                // Tracking is stricter than the UI's `ok`: only an explicit `false` lists a write.
                self.changes.on_result(&id, v["is_error"].as_bool());
                out.push(UiEvent::ToolFinished { id, ok, output });
            }
            "policy_block" => {
                // Sticky for the rest of the turn: chela ends the turn with turn_error right after this
                // run-wide denial (captured in contract/fixtures/synthetic/commands_blocked.jsonl).
                if self.active && v["policy_id"] == crate::failure::BASH_CAPABILITY_POLICY {
                    self.commands_blocked = true;
                }
                let id = v["id"]
                    .as_str()
                    .map_or_else(|| self.last_tool.clone(), str::to_owned);
                self.changes.on_blocked(&id);
                // #21/#190: chela's policy reason is diagnostic text (it even suggests turning the
                // policy off), so only a fixed marker reaches the UI.
                out.push(UiEvent::ToolFinished {
                    id,
                    ok: false,
                    output: POLICY_BLOCKED_OUTPUT.to_owned(),
                });
            }
            "approval_request" => self.on_approval(v, &mut out),
            "input_ack" => {
                let input_id = s(v, "input_id");
                self.ended.remove(&input_id);
                if let Some((id, decision)) = self.answered.remove(&input_id) {
                    let rejected = v["status"] != "accepted";
                    // chela's reason, as a fixed code (#200).
                    let error =
                        rejected.then(|| codes::ack_reason(v["reason"].as_str()).to_owned());
                    let decision = if rejected { "reject".into() } else { decision };
                    out.push(UiEvent::ApprovalResolved {
                        id,
                        decision,
                        error,
                    });
                } else if v["status"] != "accepted" {
                    out.push(UiEvent::Activity {
                        category: ActivityCategory::InputNotAccepted,
                    });
                }
            }
            "turn_end" => {
                // B11: an interrupt can leave an approval pending; no card survives the turn.
                self.clear_pending("turn ended", &mut out);
                self.changes.end_turn();
                self.active = false;
                self.commands_blocked = false;
                out.push(UiEvent::TurnEnded {
                    stop_reason: s(v, "stop_reason"),
                });
            }
            "input_rejected" => out.push(UiEvent::Error {
                code: "input_rejected".into(),
            }),
            // #184: a failed turn gets one fixed reason; the message itself never leaves the bridge.
            "error" if v["fatal"] == false && v["code"] == "turn_error" && self.active => {
                let blocked = std::mem::take(&mut self.commands_blocked)
                    .then_some(crate::failure::BASH_CAPABILITY_POLICY);
                let reason = crate::failure::classify_turn(
                    blocked,
                    v["message"].as_str().unwrap_or_default(),
                );
                tracing::info!(reason = ?reason, "turn failed"); // the enum only, never the message
                out.push(UiEvent::TurnFailed { reason });
            }
            // The fixed code only; chela's message names a secret path and never leaves the bridge (#21).
            "error" if v["fatal"] == false && v["code"] == "sandbox_confinement_downgraded" => {
                tracing::warn!(
                    code = "sandbox_confinement_downgraded",
                    "chela cannot confine commands to this project folder; commands stay blocked"
                );
                out.push(UiEvent::Activity {
                    category: ActivityCategory::SandboxUnavailable,
                });
            }
            "error" if v["fatal"] == false => {
                out.push(UiEvent::Activity {
                    category: ActivityCategory::UpstreamWarning,
                });
            }
            "error" => {
                // A fatal error ends the turn even if no turn_end/process_end follows: no
                // card survives it and the UI must stop showing "running".
                let was_active = self.active;
                if was_active {
                    self.clear_pending("chela error", &mut out);
                } else {
                    // Never displayed (no live turn): nothing to resolve in the UI, but the
                    // bridge must not keep reporting it as waiting.
                    self.pending.clear();
                    self.end_answers();
                }
                self.changes.end_turn();
                self.active = false;
                self.commands_blocked = false;
                // A fixed code only: the UI may show it (#200).
                out.push(UiEvent::Error {
                    code: codes::error_code(v["code"].as_str()).to_owned(),
                });
                if was_active {
                    out.push(UiEvent::TurnEnded {
                        stop_reason: "error".into(),
                    });
                }
            }
            "process_end" if !self.gone => {
                out.extend(self.stop(StopReason::of_process_end(v["reason"].as_str())));
            }
            "process_end" => {} // idempotent after the first stop (I-L: exactly one agent_stopped)
            "provider_usage" => {} // per-turn usage telemetry; not shown in the UI
            other => out.push(UiEvent::Diagnostic {
                // A known chela event name or a fixed word, never chela's own text (#200).
                message: format!(
                    "unhandled chela event: {:?}",
                    codes::event_type(Some(other))
                ),
            }), // B16
        }
        out
    }

    fn on_approval(&mut self, v: &Value, out: &mut Vec<UiEvent>) {
        let (id, hash) = (s(v, "id"), s(v, "action_hash"));
        if id.trim().is_empty() {
            // chela cannot be answered without an id, so there is nothing to deny.
            tracing::warn!("approval_request without an id dropped");
            out.push(UiEvent::Error {
                code: "malformed_approval".into(),
            });
        } else if !valid_approval_id(&id) || hash.trim().is_empty() {
            // #200: an id that is not a short token is never shown or logged; chela gets its denial.
            self.auto_deny(id, hash, "malformed_approval", out);
        } else if let Some(action) = shown(v, "action_display", "action") {
            let reason = shown(v, "reason_display", "reason").unwrap_or_default();
            self.pending.insert(id.clone(), hash);
            out.push(UiEvent::ApprovalAsked {
                id,
                tool: s(v, "tool"),
                action: action.into(),
                reason: reason.into(),
            });
        } else {
            // B9: never show a blank card; deny with the hash chela sent.
            self.auto_deny(id, hash, "no_readable_action", out);
        }
    }

    fn auto_deny(&mut self, id: String, hash: String, code: &str, out: &mut Vec<UiEvent>) {
        // A bridge counter and the fixed code, never chela's id (#200).
        self.auto_denied += 1;
        tracing::warn!(
            count = self.auto_denied,
            code,
            "auto-denied an approval request"
        );
        let shown = shown_id(&id);
        self.auto_denials
            .push(json!({"request_id":id,"action_hash":hash,"decision":"deny"}));
        out.push(UiEvent::ApprovalAutoDenied {
            id: shown,
            code: code.to_owned(),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(id: &str, name: &str, path: &str) -> Value {
        let input = json!({"path": path, "content": "x"}).to_string();
        json!({"type":"tool_call","id":id,"name":name,"input":input})
    }

    fn result(id: &str, is_error: bool) -> Value {
        json!({"type":"tool_result","id":id,"output":"ok","is_error":is_error})
    }

    fn feed(s: &mut Session, events: &[Value]) -> Vec<UiEvent> {
        events.iter().flat_map(|e| s.on_event(e)).collect()
    }

    /// #200: chela's text in an approval ack reason, a fatal error code, an unknown event type or a
    /// `process_end` reason reaches no UI event; only fixed codes do.
    #[test]
    fn chela_text_never_reaches_a_ui_event() {
        const MARKER: &str = "ac21_marker";
        let mut s = Session::with_root("/work".into());
        s.on_event(&json!({"type":"turn_start"}));
        s.on_event(&json!({"type":"approval_request","id":"p","action_hash":"h","tool":"bash","action":"ls"}));
        s.reply("p", "once").unwrap();
        s.correlate("f1", "p", "once");
        let mut out = s.on_event(
            &json!({"type":"input_ack","input_id":"f1","status":"rejected","reason":MARKER}),
        );
        assert_eq!(
            out,
            [UiEvent::ApprovalResolved {
                id: "p".into(),
                decision: "reject".into(),
                error: Some("other".into()),
            }]
        );
        out.extend(feed(
            &mut s,
            &[
                call("t", "write_file", MARKER),
                json!({"type":MARKER}),
                json!({"type":"error","code":MARKER,"fatal":true,"message":MARKER}),
                json!({"type":"process_end","reason":MARKER}),
            ],
        ));
        let frames = serde_json::to_string(&out).unwrap();
        assert!(!frames.contains(MARKER), "{frames}");
        assert!(
            out.contains(&UiEvent::ToolStarted {
                id: "t".into(),
                name: "write_file".into()
            }),
            "{out:?}"
        );
        assert!(out.contains(&UiEvent::Error {
            code: "other".into()
        }));
        assert_eq!(
            out.last(),
            Some(&UiEvent::AgentStopped {
                reason: StopReason::ChelaEnded
            })
        );
    }

    #[test]
    fn approval_ids_must_be_short_tokens() {
        for good in ["approval-1", "a", "A.b_c:d-9", &"x".repeat(128)] {
            assert!(valid_approval_id(good), "{good}");
        }
        for bad in [
            "",
            " ",
            "a b",
            "a\nWARN forged log line",
            "\u{1b}[31m",
            "a/b",
            "ก",
            &"x".repeat(129),
        ] {
            assert!(!valid_approval_id(bad), "{bad:?}");
        }
    }

    /// #200: a crafted approval id is denied to chela with its own id, but the UI and the log see
    /// only the fixed placeholder and a counter; its ack resolves under the placeholder too.
    #[test]
    fn a_malformed_approval_id_is_auto_denied_and_never_repeated() {
        use crate::lifecycle::warnings;
        let crafted = "x\nWARN chela_bridge: forged ac21_marker";
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        let request = json!({"type":"approval_request","id":crafted,"action_hash":"h","tool":"bash","action":"ls"});
        let (out, warned) = warnings::during(|| s.on_event(&request));
        assert_eq!(
            out,
            [UiEvent::ApprovalAutoDenied {
                id: MALFORMED_APPROVAL_ID.into(),
                code: "malformed_approval".into()
            }]
        );
        assert_eq!(warned, ["auto-denied an approval request"]);
        assert!(!s.waiting());
        let denials = s.take_auto_denials();
        assert_eq!(
            denials,
            [json!({"request_id":crafted,"action_hash":"h","decision":"deny"})]
        );
        // The driver correlates with chela's id; the ack still never repeats it.
        s.correlate("bridge-deny-1", crafted, "reject");
        let out = s.on_event(
            &json!({"type":"input_ack","input_id":"bridge-deny-1","status":"rejected","reason":"unknown_request"}),
        );
        assert_eq!(
            out,
            [UiEvent::ApprovalResolved {
                id: MALFORMED_APPROVAL_ID.into(),
                decision: "reject".into(),
                error: Some("unknown_request".into()),
            }]
        );
        assert!(!serde_json::to_string(&out).unwrap().contains("ac21_marker"));
        // A valid id is unaffected.
        let out = s.on_event(&json!({"type":"approval_request","id":"approval-7","action_hash":"h","tool":"bash","action":"ls"}));
        assert!(matches!(&out[..], [UiEvent::ApprovalAsked { id, .. }] if id == "approval-7"));
    }

    #[test]
    fn only_the_readers_own_end_codes_name_a_stop() {
        for (reason, expected) in [
            (Some("stdout_closed"), StopReason::StdoutClosed),
            (Some("line_too_long"), StopReason::LineTooLong),
            (Some("read_failed"), StopReason::ReadFailed),
            (Some("reader_stopped"), StopReason::ReaderStopped),
            // Bridge-only causes and anything chela sends read as chela's own end.
            (Some("write_failed"), StopReason::ChelaEnded),
            (Some("driver_failed"), StopReason::ChelaEnded),
            (Some("killed by signal"), StopReason::ChelaEnded),
            (Some(""), StopReason::ChelaEnded),
            (None, StopReason::ChelaEnded),
        ] {
            assert_eq!(StopReason::of_process_end(reason), expected, "{reason:?}");
            let mut s = Session::default();
            let mut end = json!({"type":"process_end"});
            if let Some(reason) = reason {
                end["reason"] = json!(reason);
            }
            assert_eq!(
                s.on_event(&end),
                [UiEvent::AgentStopped { reason: expected }]
            );
        }
        for reason in [
            StopReason::ChelaEnded,
            StopReason::StdoutClosed,
            StopReason::LineTooLong,
            StopReason::ReadFailed,
            StopReason::ReaderStopped,
            StopReason::WriteFailed,
            StopReason::DriverFailed,
        ] {
            // The serialized code is `as_str`, the spelling the reader writes.
            assert_eq!(
                serde_json::to_value(reason).unwrap(),
                json!(reason.as_str())
            );
        }
    }

    #[test]
    fn a_call_without_its_result_never_lists_the_path() {
        let mut s = Session::with_root("/work".into());
        feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                call("1", "write_file", "a.txt"),
            ],
        );
        assert!(s.changes().files.is_empty());
        feed(
            &mut s,
            &[json!({"type":"turn_end","stop_reason":"interrupted"})],
        );
        assert!(s.changes().unlisted, "the interrupted write may have run");
        feed(&mut s, &[result("1", false)]);
        assert!(s.changes().files.is_empty(), "the turn dropped the call");
        // Same after chela stops.
        let mut s = Session::with_root("/work".into());
        feed(&mut s, &[call("1", "edit_file", "a.txt")]);
        s.stop(StopReason::WriteFailed);
        assert!(s.changes().files.is_empty());
        assert!(s.changes().unlisted, "dropped at stop");
    }

    #[test]
    fn interleaved_ids_map_to_their_own_calls() {
        let mut s = Session::with_root("/work".into());
        feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                call("x", "write_file", "/work/x.txt"),
                call("y", "edit_file", "y.txt"),
                call("z", "write_file", "z.txt"),
                result("y", false),
                result("z", true),
                result("x", false),
            ],
        );
        assert_eq!(s.changes().files, ["x.txt", "y.txt"]);
        assert!(!s.changes().unlisted);
    }

    #[test]
    fn a_policy_block_without_an_id_settles_the_last_call() {
        let mut s = Session::with_root("/work".into());
        feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                call("1", "bash", "ignored"),
                json!({"type":"policy_block","reason":"blocked by tier"}),
                call("2", "write_file", "a.txt"),
                json!({"type":"policy_block","id":"2","reason":"blocked"}),
                result("2", false),
            ],
        );
        assert!(s.changes().files.is_empty());
        // Both blocked calls never ran; the write's paired result is ignored.
        assert!(!s.changes().unlisted);
        let mut s = Session::with_root("/work".into());
        feed(
            &mut s,
            &[
                call("1", "bash", "ignored"),
                json!({"type":"policy_block","reason":"blocked by tier"}),
            ],
        );
        assert!(!s.changes().unlisted);
    }

    #[test]
    fn a_result_without_is_error_lists_nothing_and_fails_closed() {
        let mut s = Session::with_root("/work".into());
        let out = feed(
            &mut s,
            &[
                call("1", "write_file", "a.txt"),
                json!({"type":"tool_result","id":"1","output":"ok"}),
                call("2", "write_file", "b.txt"),
                json!({"type":"tool_result","id":"2","output":"ok","is_error":"false"}),
            ],
        );
        assert!(s.changes().files.is_empty());
        assert!(s.changes().unlisted);
        // The UI mapping is unchanged: a missing flag still reads as ok there.
        assert!(
            matches!(&out[1], UiEvent::ToolFinished { ok: true, .. }),
            "{out:?}"
        );
    }

    #[test]
    fn a_blocked_bash_with_its_error_result_does_not_set_unlisted() {
        let mut s = Session::with_root("/work".into());
        feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                call("1", "bash", "ignored"),
                json!({"type":"policy_block","id":"1","policy_id":"fixture","reason":"blocked"}),
                json!({"type":"tool_result","id":"1","output":"blocked","is_error":true}),
                json!({"type":"turn_end","stop_reason":"done"}),
            ],
        );
        assert_eq!(*s.changes(), ChangedFiles::default());
    }

    #[test]
    fn tracking_leaves_the_ui_events_unchanged() {
        let events = [
            json!({"type":"turn_start"}),
            call("1", "write_file", "/work/a.txt"),
            result("1", false),
            call("2", "bash", "x"),
            result("2", true),
            call("3", "edit_file", "../out.txt"),
            json!({"type":"policy_block","id":"3","reason":"blocked"}),
            json!({"type":"turn_end","stop_reason":"done"}),
        ];
        let tracked = feed(&mut Session::with_root("/work".into()), &events);
        let plain = feed(&mut Session::default(), &events);
        assert_eq!(tracked, plain);
        assert!(
            !tracked
                .iter()
                .any(|e| matches!(e, UiEvent::ChangedFiles { .. })),
            "the snapshot is published by the driver, never as an on_event output"
        );
    }
}
