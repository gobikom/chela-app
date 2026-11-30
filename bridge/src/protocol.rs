use serde::Serialize;

/// bridge -> UI events. Closed set; the commands (UI -> bridge) land in PR-1b.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UiEvent {
    TurnStarted,
    Text {
        text: String,
    },
    Thinking {
        text: String,
    },
    ToolStarted {
        id: String,
        name: String,
        input: String,
    },
    ToolFinished {
        id: String,
        ok: bool,
        output: String,
    },
    ApprovalAsked {
        id: String,
        tool: String,
        action: String,
        reason: String,
    },
    ApprovalResolved {
        id: String,
        decision: String,
        error: Option<String>,
    },
    TurnEnded {
        stop_reason: String,
    },
    AgentStopped {
        reason: String,
    },
    Diagnostic {
        message: String,
    },
    Error {
        code: String,
    },
}
