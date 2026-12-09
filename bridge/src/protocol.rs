use crate::{models::Provider, wire::SandboxPreset};
use serde::{Deserialize, Serialize};

/// Longest accepted prompt text (B5).
pub const MAX_TEXT: usize = 64 * 1024;

pub(crate) fn valid_prompt(text: &str) -> bool {
    !text.trim().is_empty() && text.len() <= MAX_TEXT
}

/// UI -> bridge commands. Closed set; `deny_unknown_fields` rejects extras (B5).
/// The UI never supplies a wire frame, a hash or a frame id (Invariant b).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum UiCommand {
    Prompt { text: String },
    ApprovalReply { id: String, decision: String },
    Interrupt {},
}

/// Parse one UI text frame; any failure is `bad_command` (B5, B6). The decision
/// of an `approval_reply` is validated later, against the recorded approval.
pub fn parse_command(raw: &str) -> Result<UiCommand, &'static str> {
    let command: UiCommand = serde_json::from_str(raw).map_err(|_| "bad_command")?;
    match &command {
        UiCommand::Prompt { text } if !valid_prompt(text) => Err("bad_command"),
        UiCommand::ApprovalReply { id, .. } if id.trim().is_empty() => Err("bad_command"),
        _ => Ok(command),
    }
}

/// Passive observations only; never carry upstream text or identifiers.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityCategory {
    InputNotAccepted,
    UpstreamWarning,
    ApprovalChannelUnavailable,
    /// chela could not confine commands to this project folder (it holds chela credentials),
    /// so commands stay blocked. From `sandbox_confinement_downgraded`.
    SandboxUnavailable,
}

/// Why a turn failed, from a closed set. Never carries upstream text, codes or identifiers (#21, #184).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnFailureReason {
    ModelUnavailable,
    SignInRequired,
    UsageLimit,
    /// chela's headless policy denied shell commands for this run (#190).
    CommandsBlocked,
    Unknown,
}

/// bridge -> UI events. Closed set.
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
    /// The bridge denied an approval itself; `code` is stable (`no_readable_action`,
    /// `malformed_approval`) so the UI can map it to text.
    ApprovalAutoDenied {
        id: String,
        code: String,
    },
    TurnEnded {
        stop_reason: String,
    },
    AgentStopped {
        reason: String,
    },
    Activity {
        category: ActivityCategory,
    },
    /// The running turn failed; sent before its `turn_ended`. Only the fixed reason crosses (#184).
    TurnFailed {
        reason: TurnFailureReason,
    },
    Diagnostic {
        message: String,
    },
    /// Read-only state, not an event: whether the bridge currently observes an approval request
    /// that chela has not resolved. Sent on attach, on every change and after a lag. It carries
    /// no id, action, reason or hash, and answers nothing; chela alone decides and expires.
    ApprovalStatus {
        waiting: bool,
    },
    /// Read-only state: the work folder (canonical, home shown as `~`), the `--sandbox` preset
    /// (`null`: none was passed), the `--model` id and its service this task's chela was started
    /// with. Sent once per socket on attach, after `approval_status`. Never changes for a task.
    /// `skills` / `connectors`: chela's own `process_start` counts of folder skills and connected
    /// MCP servers, at most 9999 (`null`: chela did not report a usable number). Numbers only.
    TaskInfo {
        folder: String,
        sandbox: Option<SandboxPreset>,
        model: String,
        provider: Provider,
        skills: Option<u16>,
        connectors: Option<u16>,
    },
    /// Read-only state, whole-state replace: the files chela's own file tools (`write_file`,
    /// `edit_file`) changed in this task, relative to the work folder, most recent first (at most
    /// 200; `more` counts the rest). `outside` and `unshown` count changes that are never shown
    /// (outside the folder, or a name that cannot be shown safely). `unlisted`: chela ran a tool
    /// that may change files without naming them. Sent on attach, on every change and after a lag.
    ChangedFiles {
        files: Vec<String>,
        more: u32,
        outside: u32,
        unshown: u32,
        unlisted: bool,
    },
    Error {
        code: String,
    },
}
