//! What a socket that attaches mid-turn is told (#467): chela's running turn as the events a
//! socket would have seen, replayed from this record. It holds the steps so far (a tool's name,
//! its allowlisted detail, bounded command and live output tail and, once finished, a fixed result
//! code and count), never any text of the reply. It also holds the model the task switched to and
//! the phase chela last reported (a closed value).
//! Replaying it adds no new data fields (rule #21 as for the live events).
use crate::{
    models::Provider,
    protocol::{BackgroundInfo, GoalInfo, GoalResult, TurnPhase, UiEvent},
    tool_detail::{CommandText, OutputLine, ToolDetail},
};

/// The most steps kept (the UI keeps at most as many rows).
pub const MAX_STEPS: usize = 200;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StepView {
    pub id: String,
    pub name: String,
    pub detail: ToolDetail,
    /// The shell command text, for the UI's expandable row (#476). Hidden from `Debug`.
    pub command: Option<CommandText>,
    /// What was seen while the command ran. Only retained by the bridge for this turn.
    pub output: Vec<OutputLine>,
    /// `(ok, code, exit)` once the call finished.
    pub done: Option<(bool, String, Option<u8>)>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TurnView {
    pub active: bool,
    pub steps: Vec<StepView>,
    /// Steps older than `steps` (dropped at the cap) and how many of them failed: totals only.
    pub earlier: (u32, u32),
    /// The model the task switched to and its provider (chela `model_switch`).
    pub model: Option<(String, Provider)>,
    /// The current picture capability, once the driver has started.
    pub pictures: Option<bool>,
    /// Bounded fixed-code outcomes for a page that reconnects before it sees a refusal.
    pub(crate) file_refusals: Vec<(String, crate::prompt_file_protocol::Refusal, Option<usize>)>,
    /// `set_model` requests not answered yet (told in `task_info`, not replayed as events).
    pub switches: Vec<crate::protocol::PendingSwitch>,
    /// The outstanding manual compaction request, mirrored in the task info snapshot.
    pub compact_request: Option<String>,
    /// The last settled manual compaction, also mirrored in the task info snapshot.
    pub compact_result: Option<crate::protocol::CompactResult>,
    /// The chat's goal, once proven supported.
    pub goal: Option<GoalInfo>,
    /// The outstanding goal change, mirrored in the task info snapshot.
    pub goal_request: Option<String>,
    /// The last settled goal change, mirrored in the task info snapshot.
    pub goal_result: Option<GoalResult>,
    /// What chela keeps running in the background, once a `bg_state` proved support.
    pub background: Option<BackgroundInfo>,
    /// Local reply number, used to fence a steer across turn boundaries; never sent to the page.
    pub(crate) reply: u64,
    /// Pending and last settled steering, without text.
    pub steer_request: Option<String>,
    pub steer_result: Option<crate::protocol::SteerResult>,
    /// Settled ids stay burned across turns and Safety changes, even after a newer result is shown.
    pub(crate) steer_seen: std::sync::Arc<std::collections::HashSet<String>>,
    /// The phase chela last reported in this running turn (#484), so a reattached page still says "Planning…".
    pub phase: Option<TurnPhase>,
}

impl TurnView {
    /// Returns false for an already settled id. Once the memory bound is hit no new steer can be written.
    pub(crate) fn record_steer(&mut self, result: &crate::protocol::SteerResult) -> bool {
        if self.steer_settled(&result.request) {
            return false;
        }
        if !self.steer_at_capacity() {
            std::sync::Arc::make_mut(&mut self.steer_seen).insert(result.request.clone());
        }
        if self.steer_request.as_ref() == Some(&result.request) {
            self.steer_request = None;
        }
        self.steer_result = Some(result.clone());
        true
    }

    pub(crate) fn steer_settled(&self, request: &str) -> bool {
        self.steer_seen.contains(request)
            || self
                .steer_result
                .as_ref()
                .is_some_and(|last| last.request == request)
    }

    pub(crate) fn steer_at_capacity(&self) -> bool {
        self.steer_seen.len() >= 10_000
    }

    pub(crate) fn file_refusals(&self) -> impl Iterator<Item = UiEvent> + '_ {
        self.file_refusals
            .iter()
            .map(|(id, rule, index)| UiEvent::PromptFileRefused {
                prompt_id: Some(id.clone()),
                rule: *rule,
                index: *index,
            })
    }

    /// The events that bring a fresh socket to this turn: `turn_started` and the steps so far.
    /// Nothing when no turn is running (the UI keeps its own finished turns).
    pub fn replay(&self) -> Vec<UiEvent> {
        if !self.active {
            return Vec::new();
        }
        let mut out = vec![UiEvent::TurnStarted];
        if self.earlier.0 > 0 {
            out.push(UiEvent::EarlierSteps {
                steps: self.earlier.0,
                failed: self.earlier.1,
            });
        }
        for step in &self.steps {
            out.push(UiEvent::ToolStarted {
                id: step.id.clone(),
                name: step.name.clone(),
                detail: step.detail.clone(),
                command: step.command.clone(),
            });
            if !step.output.is_empty() {
                out.push(UiEvent::ToolOutput {
                    id: step.id.clone(),
                    lines: step.output.clone(),
                });
            }
            if let Some((ok, code, exit)) = &step.done {
                out.push(UiEvent::ToolFinished {
                    id: step.id.clone(),
                    ok: *ok,
                    code: code.clone(),
                    exit: *exit,
                });
            }
        }
        // After the steps: a step clears the phase, so it is the last thing the page is told.
        if let Some(phase) = self.phase {
            out.push(UiEvent::TurnPhase { phase });
        }
        out
    }
}
