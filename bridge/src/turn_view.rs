//! What a socket that attaches mid-turn is told (#467): chela's running turn as the events a
//! socket would have seen, replayed from this record. It holds the steps so far (a tool's name,
//! its allowlisted detail, bounded command and live output tail and, once finished, a fixed result
//! code and count), never any text of the reply. It also holds the model the task switched to and
//! the phase chela last reported (a closed value).
//! Replaying it adds no new data fields (rule #21 as for the live events).
use crate::{
    models::Provider,
    protocol::{TurnPhase, UiEvent},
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
    /// `set_model` requests not answered yet (told in `task_info`, not replayed as events).
    pub switches: Vec<crate::protocol::PendingSwitch>,
    /// The outstanding manual compaction request, mirrored in the task info snapshot.
    pub compact_request: Option<String>,
    /// The last settled manual compaction, also mirrored in the task info snapshot.
    pub compact_result: Option<crate::protocol::CompactResult>,
    /// The phase chela last reported in this running turn (#484), so a reattached page still says "Planning…".
    pub phase: Option<TurnPhase>,
}

impl TurnView {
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
