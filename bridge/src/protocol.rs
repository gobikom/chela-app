use crate::{
    helper_text::{AgentName, HelperText},
    models::Provider,
    tool_detail::{CommandText, OutputLine, ToolDetail},
    wire::SandboxPreset,
};
use serde::{Deserialize, Serialize};

/// chela's cap on one whole signed stdin line (`INPUT_LINE_MAX_BYTES` in chela-transport), in bytes.
pub const INPUT_LINE_MAX: usize = 64 * 1024;

/// What a signed prompt line holds besides the text: id, type, epoch, n and the MAC, with room to spare (#507).
pub const FRAME_MARGIN: usize = 512;

/// Longest accepted prompt text (B5), counted as the JSON-escaped bytes that go on the wire (a quote or a
/// newline counts two, a control character six), so a signed line always fits `INPUT_LINE_MAX` (#507).
pub const MAX_TEXT: usize = INPUT_LINE_MAX - FRAME_MARGIN;

/// Bytes `text` takes inside a JSON string (without its quotes).
pub fn escaped_len(text: &str) -> usize {
    serde_json::to_string(text).map_or(usize::MAX, |s| s.len() - 2)
}

/// Longest `preview` path accepted, in bytes: every path the list can hold. A file tool's path
/// is listed up to `MAX_INPUT_PATH` bytes; a folder comparison's row up to `MAX_SHOWN_CHARS`
/// characters of at most 4 bytes each (separators included), which is more.
pub const MAX_PREVIEW_PATH: usize = {
    let rows = crate::changes::MAX_SHOWN_CHARS * 4;
    if rows > crate::changes::MAX_INPUT_PATH {
        rows
    } else {
        crate::changes::MAX_INPUT_PATH
    }
};

/// Longest `preview` request id, in bytes.
pub const MAX_PREVIEW_ID: usize = 32;

/// A preview request id: 1 to 32 characters of `[A-Za-z0-9_-]`. It is opaque to the bridge, only echoed.
pub fn valid_preview_id(id: &str) -> bool {
    (1..=MAX_PREVIEW_ID).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub(crate) fn valid_prompt(text: &str) -> bool {
    // The raw length is never more than the escaped one, so it bounds the work before the escape is measured.
    !text.trim().is_empty() && fits(text)
}

fn fits(text: &str) -> bool {
    text.len() <= MAX_TEXT && escaped_len(text) <= MAX_TEXT
}

/// A prompt as the UI sends it: without `skill`, `text` must not be blank. With `skill` (a name that passes the
/// skill-name check) `text` is the skill's arguments and may be empty (chela#65: `$ARGUMENTS`).
pub(crate) fn valid_skill_prompt(text: &str, skill: Option<&str>) -> bool {
    match skill {
        None => valid_prompt(text),
        Some(name) => crate::start_lists::name_ok(name) && fits(text),
    }
}

/// Which window sent a prompt and that window's own number for it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Ticket {
    pub(crate) socket: u64,
    pub(crate) id: u32,
    pub(crate) prompt_id: Option<[u8; 32]>,
}

impl std::fmt::Debug for Ticket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Ticket(****)")
    }
}

/// The bridge's delivery state for a managed prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptFate {
    /// Waiting here for a Safety change to be over.
    Held,
    /// The line was written to chela's input; this does not prove a turn started.
    Sent,
    /// The bridge did not write it to chela.
    NotSent,
    /// chela never got it: it runs looser than the prompt's `limit`. The page keeps it for later (#568).
    OverLimit,
    /// A write may have been partial, or a Safety replacement discarded an unstarted prompt.
    Unsure,
}

/// Longest accepted goal text, in characters (`chars().count()`); the engine's own limit.
pub const MAX_GOAL_CHARS: usize = 2_000;
/// Longest text chela reads from one command frame, in bytes. A goal in Thai or Japanese reaches it first.
pub const MAX_GOAL_BYTES: usize = 4_096;

/// A chat goal's text, as the engine reported it (made safe to show) or the page sent it.
/// Its `Debug` hides the text, like [`SteerText`].
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct GoalText(pub(crate) String);

impl std::fmt::Debug for GoalText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GoalText(****)")
    }
}

/// The shown state of a chat's goal: set with text, or none.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GoalState {
    Set,
    None,
}

/// The goal state as the page shows it (the `goal` event object and `task_info.goal`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct GoalInfo {
    pub state: GoalState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<GoalText>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved: Option<bool>,
}

/// How a `set_goal` ended: the bridge's fixed code, never engine text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GoalResultCode {
    Done,
    Refused,
    Failed,
    Busy,
    Unavailable,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct GoalResult {
    pub request: String,
    pub code: GoalResultCode,
}

impl GoalResult {
    pub(crate) fn event(self) -> UiEvent {
        UiEvent::GoalResult {
            request: self.request,
            code: self.code,
        }
    }
}

/// The engine arguments of a `goal` command from the page's `set_goal` text:
/// `""` clears; otherwise the text is made one line and trimmed, and 1..=2000 characters
/// (at most 4096 bytes) that are not the word `clear` set the goal. Anything else is refused without a write.
/// chela turns down a whole command frame with a line break or another control character in it.
pub(crate) fn goal_args(text: &str) -> Option<String> {
    if text.is_empty() {
        return Some("clear".into());
    }
    let line = one_line(text);
    let trimmed = line.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_GOAL_CHARS
        || trimmed.len() > MAX_GOAL_BYTES
        || trimmed.eq_ignore_ascii_case("clear")
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// `text` with every run of line breaks and other control characters (tabs stay) as one space.
fn one_line(text: &str) -> String {
    let mut line = String::with_capacity(text.len());
    let mut in_run = false;
    for c in text.chars() {
        let cut = c != '\t' && (c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'));
        if !cut {
            line.push(c);
        } else if !in_run {
            line.push(' ');
        }
        in_run = cut;
    }
    line
}

/// The most background items kept from one `bg_state` list.
pub const MAX_BACKGROUND_ITEMS: usize = 50;

/// What kind of background entry chela listed (`bg_state.items[].kind`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundKind {
    Agent,
    Monitor,
}

/// Whether chela could read its background list (`bg_state.state`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundState {
    Ok,
    Unavailable,
}

/// A background item's label: the person's own data, hidden from `Debug` like [`GoalText`].
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct BackgroundLabel(pub(crate) String);

impl std::fmt::Debug for BackgroundLabel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BackgroundLabel(****)")
    }
}

/// A monitor's stop target, opaque user data: sent only to the child that named it, never logged or shown in `Debug`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct BackgroundTarget(pub(crate) String);

impl std::fmt::Debug for BackgroundTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BackgroundTarget(****)")
    }
}

/// One background item as the page sees it. `label` and `target` are user data: `Debug` hides them.
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct BackgroundItem {
    pub kind: BackgroundKind,
    pub id: String,
    pub label: BackgroundLabel,
    /// When the item was first seen, from chela's `age_secs`; kept so the page's clock does not jump.
    pub started_ms: u64,
    /// The target chela named, only when this child can stop it (`bg_stop` is listed).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<BackgroundTarget>,
    /// A taken stop has not removed this item yet.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopping: Option<bool>,
}

impl std::fmt::Debug for BackgroundItem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BackgroundItem")
            .field("kind", &self.kind)
            .field("id", &self.id)
            .field("started_ms", &self.started_ms)
            .field("stoppable", &self.target.is_some())
            .field("stopping", &self.stopping)
            .finish()
    }
}

/// What chela keeps running in the background of a chat (`bg_state`, and `task_info.background`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct BackgroundInfo {
    pub state: BackgroundState,
    pub items: Vec<BackgroundItem>,
    pub queued: u32,
    pub omitted: u32,
}

/// How a `stop_background` ended (bridge/src/protocol.rs `BackgroundStopCode`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundStopCode {
    Stopping,
    AlreadyFinished,
    NotFound,
    Unavailable,
    Unknown,
}

/// The one answer to a `stop_background`, with that command's `request`; `target` is the one the bridge forwarded.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct BackgroundStopResult {
    pub request: String,
    pub target: BackgroundTarget,
    pub code: BackgroundStopCode,
}

/// Steering text stays in the command/session, never in events or debug output.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(transparent)]
pub struct SteerText(pub(crate) String);

impl std::fmt::Debug for SteerText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SteerText(****)")
    }
}

/// UI -> bridge commands. Closed set; `deny_unknown_fields` rejects extras (B5).
/// The UI never supplies a wire frame, a hash or a frame id (Invariant b).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum UiCommand {
    Prompt {
        text: String,
        /// A skill the prompt names (a listed name): chela loads it for this turn and `text` becomes its arguments.
        #[serde(default)]
        skill: Option<String>,
        /// What the person sees of this prompt when it differs from `text` (#488), for the host's open-chat
        /// journal only; chela never gets it. Only the managed envelope can set it.
        #[serde(skip)]
        shown: Option<crate::journal::Shown>,
        /// Whom to tell if it does not go straight to chela (#559); only the managed envelope sets it.
        #[serde(skip)]
        ticket: Option<Ticket>,
        #[serde(skip)]
        file_ids: Vec<String>,
        /// The loosest level chela may be running at when this is written (#568); at any looser one it is
        /// not written. Only the managed envelope sets it; without one, the level is not looked at.
        #[serde(skip)]
        limit: Option<SafetyLevel>,
    },
    /// `nonce`: the card nonce of the `approval_asked` this answers (#251). A reply whose nonce
    /// is not that of the card pending for `id` is refused with `stale_approval`.
    ApprovalReply {
        id: String,
        nonce: String,
        decision: String,
    },
    Interrupt {},
    /// Read one file of the changed-files list as text (#214). `path` is a listed name,
    /// `/`-separated; the bridge checks it against its own list before touching the disk.
    Preview {
        /// Names this request: every reply to it (text, a refusal, or an error that can be tied to it)
        /// carries the same `id`, so a reply is never matched to a request by guessing.
        id: String,
        path: String,
    },
    /// Read one skill's description (D2). `name` must be one the task's own `skills` list holds; the
    /// bridge, never the UI, decides which file that is. Answered with `UiEvent::SkillInfo`.
    SkillInfo {
        id: String,
        name: String,
    },
    /// Manually compact the task's context, without sending a prompt.
    Compact {
        request: String,
        #[serde(skip)]
        generation: u64,
    },
    StopCompact {
        request: String,
    },
    /// Set or remove the chat's goal. `text: ""` removes it; the driver trims and checks it.
    SetGoal {
        request: String,
        text: GoalText,
        #[serde(skip)]
        generation: u64,
    },
    /// Stop one listed background monitor by the target the bridge last sent for it.
    StopBackground {
        request: String,
        target: BackgroundTarget,
    },
    /// Add plain text to the reply that was running at socket admission.
    Steer {
        request: String,
        text: SteerText,
        #[serde(default)]
        limit: Option<SafetyLevel>,
        #[serde(skip)]
        generation: u64,
        #[serde(skip)]
        reply: u64,
    },
    /// Change the task's model from the next turn (chela `set_model`). The host checks `model`
    /// against its own catalog and [`crate::models::switchable`] before anything is written.
    /// Every request is answered with one `UiEvent::ModelSwitchResult` carrying its `request`,
    /// an id the page chose.
    SetModel {
        model: String,
        request: String,
    },
    /// Change the task's Safety level (#559). It takes effect when nothing is running: chela is
    /// started again on the same conversation. The level in use cancels a waiting change.
    SetSafety {
        sandbox: SandboxPreset,
        #[serde(default)]
        ask: bool,
        /// Required to pick Allow all, at every pick.
        #[serde(default)]
        confirm_allow_all: bool,
        /// Never loosen: take no looser than where the chat is heading. Sent for what a window
        /// asks without a new pick, as it may not have heard of another window's change yet.
        #[serde(default)]
        tighten: bool,
        /// The window's number for this command; the Safety report names the last one read (`heard`).
        #[serde(default)]
        id: Option<u64>,
    },
    /// Drop the waiting Safety change.
    CancelSafety {
        #[serde(default)]
        id: Option<u64>,
    },
    /// Stop what is running and make the waiting change now.
    SafetyNow {},
    /// Close the notice of a change that failed.
    DismissSafety {},
}

/// A Safety level: chela's preset (Allow all included) and "Ask before running commands".
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SafetyLevel {
    pub sandbox: SandboxPreset,
    pub ask: bool,
}

/// Whether a chat was asking, or was to ask. Sent as `true`, `false` or `null`.
pub type AskBefore = Option<bool>;

/// What became of the chat after a change that did not work.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SafetyOutcome {
    /// Open again at the level it had.
    Kept,
    /// It could not be opened again; its transcript stays readable.
    Lost,
    /// Open again at the level it had: this chela cannot ask before running commands, and the
    /// level asked for was to ask.
    CannotAsk,
    /// Open again at the level it had: the level asked for was to ask, and chela did not say
    /// whether it can (no answer in time, or none that could be read).
    AskUnanswered,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct SafetyFailure {
    /// The level that was asked for.
    pub level: SafetyLevel,
    pub outcome: SafetyOutcome,
}

/// Parse one UI text frame; any failure is `bad_command` (B5, B6). The decision
/// of an `approval_reply` is validated later, against the recorded approval.
pub fn parse_command(raw: &str) -> Result<UiCommand, &'static str> {
    let command: UiCommand = serde_json::from_str(raw).map_err(|_| "bad_command")?;
    match &command {
        UiCommand::Prompt { text, skill, .. } if !valid_skill_prompt(text, skill.as_deref()) => {
            Err("bad_command")
        }
        UiCommand::ApprovalReply { id, nonce, .. } if id.trim().is_empty() || nonce.is_empty() => {
            Err("bad_command")
        }
        UiCommand::Preview { id, path }
            if !valid_preview_id(id) || path.is_empty() || path.len() > MAX_PREVIEW_PATH =>
        {
            Err("bad_command")
        }
        UiCommand::SkillInfo { id, name }
            if !valid_preview_id(id) || !crate::start_lists::name_ok(name) =>
        {
            Err("bad_command")
        }
        UiCommand::Compact { request, .. } | UiCommand::StopCompact { request }
            if !valid_preview_id(request) =>
        {
            Err("bad_command")
        }
        UiCommand::SetGoal { request, .. } if !valid_preview_id(request) => Err("bad_command"),
        UiCommand::StopBackground { request, target }
            if !valid_preview_id(request) || target.0.is_empty() =>
        {
            Err("bad_command")
        }
        UiCommand::Steer { request, limit, .. }
            if !valid_preview_id(request)
                || limit.is_some_and(|l| l.sandbox == SandboxPreset::DangerFullAccess) =>
        {
            Err("bad_command")
        }
        UiCommand::SetModel { model, request }
            if crate::models::check(model).is_err() || !valid_preview_id(request) =>
        {
            Err("bad_command")
        }
        _ => Ok(command),
    }
}

impl UiCommand {
    /// The id of a read-only command (a `preview` or a `skill_info`): chela's stop does not refuse
    /// it, only the task's close does, and every error that answers it echoes this id.
    pub fn read_only_id(&self) -> Option<&str> {
        match self {
            Self::Preview { id, .. } | Self::SkillInfo { id, .. } => Some(id),
            _ => None,
        }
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
    /// A chela helper (sub-agent) started / finished: announced once each in the Activity list.
    HelperStarted,
    HelperFinished,
    /// chela blocked an action and said so without naming the call: a turn-level notice, attached to no step.
    ActionBlocked,
}

/// A `set_model` written to chela and not answered yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PendingSwitch {
    pub request: String,
    pub model: String,
}

/// Manual compaction outcomes. The child supplies no text to the page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactCode {
    Done,
    Nothing,
    Blocked,
    Interrupted,
    Failed,
    Unknown,
    Busy,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CompactResult {
    pub request: String,
    pub code: CompactCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<u64>,
}

impl CompactResult {
    pub(crate) fn new(request: String, code: CompactCode) -> Self {
        Self {
            request,
            code,
            before: None,
            after: None,
        }
    }

    pub(crate) fn event(self) -> UiEvent {
        let Self {
            request,
            code,
            before,
            after,
        } = self;
        UiEvent::CompactResult {
            request,
            code,
            before,
            after,
        }
    }
}

/// Whether a reply-only steer entered its reply. No engine text crosses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SteerCode {
    Applied,
    Returned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SteerResult {
    pub request: String,
    pub code: SteerCode,
}

impl SteerResult {
    pub(crate) fn event(self) -> UiEvent {
        UiEvent::SteerResult {
            request: self.request,
            code: self.code,
        }
    }
}

/// How a `set_model` request ended: chela's `model_switch_result` codes, the reasons it (or
/// the host) can refuse the frame, and `unknown` for a code this app does not know. Never
/// carries chela's text or a model name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSwitchCode {
    Switched,
    AlreadyActive,
    InvalidModel,
    RestartRequired,
    SignInRequired,
    BuildFailed,
    QueueFull,
    /// The frame was not taken: the task cannot switch, or chela refused it.
    Refused,
    Unknown,
}

impl ModelSwitchCode {
    /// A `model_switch_result.code`.
    pub(crate) fn from_result(code: Option<&str>) -> Self {
        match code {
            Some("switched") => Self::Switched,
            Some("already_active") => Self::AlreadyActive,
            Some("invalid_model") => Self::InvalidModel,
            Some("restart_required") => Self::RestartRequired,
            Some("sign_in_required") => Self::SignInRequired,
            Some("build_failed") => Self::BuildFailed,
            _ => Self::Unknown,
        }
    }
}

/// What kind of helper chela started, from a closed set. Never carries chela's own `subagent_type`
/// text (#21); a name the bridge does not know is `Custom`, a missing one `Other`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HelperKind {
    General,
    Explore,
    Fork,
    Custom,
    Other,
}

/// The kind of tool a helper used last, from a closed set (chela's `last_tool_kind`); never a tool
/// name, argument or path. Anything else is `Other`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HelperTool {
    Read,
    Search,
    Edit,
    Command,
    Web,
    Connector,
    Other,
}

/// How a helper ended, from a closed set; anything chela sends that is not listed is `Other`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HelperStatus {
    Ok,
    Error,
    Timeout,
    Interrupted,
    Other,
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
    /// chela could not send the request to the AI service (connection failed, #480).
    Network,
    /// chela could not start Claude Code: it is not installed or not where chela looks (#498).
    ClaudeNotFound,
    /// The AI service is overloaded or temporarily unavailable (Claude Code's 529 / 5xx).
    ServiceBusy,
    /// The conversation (with what was attached) is longer than the model can read at once.
    ContextTooLong,
    /// Claude Code started but ended the reply with an error, or stopped before it answered (init
    /// timeout, process exit, stream timeout, a rejected turn, an error result).
    ClaudeCodeFailed,
    Unknown,
}

/// A coarse, fixed class of a failed turn, for the log and the "Details" line of the generic cards.
/// Chosen by fixed-substring match and never carries upstream text, codes or identifiers (#21).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureClass {
    Unclassified,
    /// A fixed budget or credit stop chela itself reported.
    Budget,
    /// The turn was interrupted by the person.
    Interrupted,
    /// chela could not start the `claude` process (other than not installed).
    SpawnFailed,
    /// Claude Code reported an error result or its initialize failed.
    ClaudeError,
    /// Claude Code declined the request.
    Refused,
    /// An MCP server or tool failed.
    ToolError,
    /// The AI service answered with an API error (a status chela has no card for).
    ApiError,
    /// Claude Code rejected the turn without a result.
    TurnRejected,
    /// Claude Code did not answer its initialize request in time.
    InitTimeout,
    /// Claude Code went silent mid-turn.
    StreamTimeout,
    /// The `claude` process exited without a result.
    ClaudeExit,
}

impl FailureClass {
    pub const ALL: [FailureClass; 12] = [
        Self::Unclassified,
        Self::Budget,
        Self::Interrupted,
        Self::SpawnFailed,
        Self::ClaudeError,
        Self::Refused,
        Self::ToolError,
        Self::ApiError,
        Self::TurnRejected,
        Self::InitTimeout,
        Self::StreamTimeout,
        Self::ClaudeExit,
    ];

    /// The fixed token logged and sent: the same text serde writes.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unclassified => "unclassified",
            Self::Budget => "budget",
            Self::Interrupted => "interrupted",
            Self::SpawnFailed => "spawn_failed",
            Self::ClaudeError => "claude_error",
            Self::Refused => "refused",
            Self::ToolError => "tool_error",
            Self::ApiError => "api_error",
            Self::TurnRejected => "turn_rejected",
            Self::InitTimeout => "init_timeout",
            Self::StreamTimeout => "stream_timeout",
            Self::ClaudeExit => "claude_exit",
        }
    }

    /// Only a token of the closed set parses; anything else is `None`.
    pub fn from_token(token: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|c| c.as_str() == token)
    }
}

/// chela's own phase report (its hidden `report_phase` call), from a closed set: only `plan` is shown
/// (#481); any other string chela sends is `Other`. Never carries chela's text (#21).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnPhase {
    Plan,
    Other,
}

/// Why the agent stopped, from a closed set. Never carries chela's own `process_end` text (#21, #200);
/// how the exit was observed (status, or a stop requested after the exit deadline) is logged only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    /// chela announced its own end (`process_end`).
    ChelaEnded,
    /// chela closed its stdout without announcing an end.
    StdoutClosed,
    /// A chela stdout line was longer than the bridge accepts (B15).
    LineTooLong,
    /// Reading chela's stdout failed.
    ReadFailed,
    /// The bridge's chela event reader ended without an end event.
    ReaderStopped,
    /// A write to chela's stdin failed or timed out.
    WriteFailed,
    /// The bridge's driver task failed.
    DriverFailed,
}

impl StopReason {
    /// The `reason` of a `process_end` the bridge's reader synthesizes (`wire::Events`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ChelaEnded => "chela_ended",
            Self::StdoutClosed => "stdout_closed",
            Self::LineTooLong => "line_too_long",
            Self::ReadFailed => "read_failed",
            Self::ReaderStopped => "reader_stopped",
            Self::WriteFailed => "write_failed",
            Self::DriverFailed => "driver_failed",
        }
    }

    /// A `process_end`'s reason. Only the reader's own end codes are recognised; anything else,
    /// including every reason chela itself sends, is `ChelaEnded`. chela can at most pick one of
    /// these fixed codes, never put its text on the wire.
    pub fn of_process_end(reason: Option<&str>) -> Self {
        [
            Self::StdoutClosed,
            Self::LineTooLong,
            Self::ReadFailed,
            Self::ReaderStopped,
        ]
        .into_iter()
        .find(|known| Some(known.as_str()) == reason)
        .unwrap_or(Self::ChelaEnded)
    }
}

/// Where chela found a skill: a closed set, so chela's own text never crosses (an unknown one
/// reads as `other`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillSource {
    ProjectCommands,
    ProjectSkills,
    Other,
}

/// One skill whose name passed the charset check.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SkillItem {
    pub name: String,
    pub source: SkillSource,
}

/// The skills chela reported. `hidden` counts the entries that were not shown (a name that failed
/// the check, or past the cap).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SkillList {
    pub items: Vec<SkillItem>,
    pub hidden: u16,
}

/// Where chela found an agent definition (`process_start.agents[].source`): a closed set. A source
/// outside it is not listed at all (the entry counts as hidden).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentSource {
    /// A file in the task's work folder (chela's `project`).
    Project,
    /// A file in the person's own agents folder (chela's `user`).
    User,
    /// An agent chela ships with (chela's `built-in`).
    BuiltIn,
}

/// One agent whose name passed the check. `description` is the author's own first line, cleaned and
/// cut; it is shown in the app window only and never logged, so `Debug` leaves it out (rule #21).
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct AgentItem {
    pub name: String,
    pub source: AgentSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

impl std::fmt::Debug for AgentItem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentItem")
            .field("source", &self.source)
            .finish_non_exhaustive()
    }
}

/// The agents chela reported. `hidden` counts the entries that were not shown (a name or source that
/// failed the check, a repeat, or past the cap).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AgentList {
    pub items: Vec<AgentItem>,
    pub hidden: u16,
}

/// The instruction layers chela can read.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstructionKind {
    Claude,
    Codex,
    Chela,
    Folder,
}

/// One instruction layer's load summary: no file name, path or content.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct InstructionRow {
    pub kind: InstructionKind,
    pub loaded: bool,
    pub file_count: u16,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub deduplicated: bool,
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
    /// A reply being written (chela `message_delta`, #467): a preview only, voided by
    /// `text_delta_reset` and replaced by the authoritative `text`. Display only, never logged.
    TextDelta {
        text: String,
    },
    /// Chela withdrew the preview it streamed (`message_delta_reset`).
    TextDeltaReset,
    /// A tool call the bridge does not show (chela bookkeeping, #476) began: the reply's next
    /// segment starts, so its deltas stream again (what `tool_started` does for a shown call).
    ReplyContinues,
    /// chela reported its phase (hidden `report_phase`, #481): a closed value, never its text.
    /// Sent just before the `reply_continues` of the same call.
    TurnPhase {
        phase: TurnPhase,
    },
    /// The tool's name and a bounded display `detail` derived from its input (#467, reopening
    /// #200 for this one field): the raw `input` never crosses, and the detail is never logged.
    ToolStarted {
        id: String,
        name: String,
        detail: ToolDetail,
        /// The full text of a shell command (#476), bounded, for the UI to show on request. Its
        /// `Debug` hides the text; never logged, never in `detail`.
        #[serde(skip_serializing_if = "Option::is_none")]
        command: Option<CommandText>,
    },
    /// The bounded, display-only tail of a running shell call (a replacement, never a delta).
    ToolOutput {
        id: String,
        lines: Vec<OutputLine>,
    },
    /// The task's model changed (chela `model_switch`); a syntax-checked id and its provider,
    /// which always change together.
    ModelSwitched {
        model: String,
        provider: Provider,
    },
    /// The one answer to a reply-only steer, carrying no text.
    SteerResult {
        request: String,
        code: SteerCode,
    },
    /// The one terminal answer to a manual `compact` command.
    CompactResult {
        request: String,
        code: CompactCode,
        #[serde(skip_serializing_if = "Option::is_none")]
        before: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        after: Option<u64>,
    },
    /// The chat's goal state (the same object as `task_info.goal`) when it changes.
    Goal {
        state: GoalState,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<GoalText>,
        #[serde(skip_serializing_if = "Option::is_none")]
        saved: Option<bool>,
    },
    /// The one answer to a `set_goal`, with that command's `request`.
    GoalResult {
        request: String,
        code: GoalResultCode,
    },
    /// What chela keeps running in the background (the same object as `task_info.background`) when something
    /// other than an age changed.
    Background {
        state: BackgroundState,
        items: Vec<BackgroundItem>,
        queued: u32,
        omitted: u32,
    },
    /// The one answer to a `stop_background`, with that command's `request`.
    BackgroundStop {
        request: String,
        target: BackgroundTarget,
        code: BackgroundStopCode,
    },
    /// The one answer to a `set_model`, with that command's `request`. A switch itself is
    /// reported by `ModelSwitched`.
    ModelSwitchResult {
        code: ModelSwitchCode,
        request: String,
        /// Effective picture support after a successful result; omitted on refusals.
        #[serde(skip_serializing_if = "Option::is_none")]
        pictures: Option<bool>,
    },
    /// A tool call finished (#467). No result text on this frame: `code` is fixed (`ok`, `error`,
    /// `blocked`, `unknown` (a shell result chela cut or the bridge could not read: ok, but with no mark), or for a failed shell command `exit`, `timeout`, `interrupted`, `signal`,
    /// `output_limit`); `exit` is the exit status 1..=255 when `code` is `exit` (#476).
    ToolFinished {
        id: String,
        ok: bool,
        code: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        exit: Option<u8>,
    },
    /// Sent first in the replay to a socket that attaches mid-turn (#467): how many earlier steps,
    /// and how many of them failed, the bridge no longer holds a row for. They count in the totals.
    EarlierSteps {
        steps: u32,
        failed: u32,
    },
    /// `nonce` (#251): the bridge's own unguessable card nonce (128 random bits, hex). The UI
    /// echoes it in `approval_reply`, so a reply can only ever answer the card it was given for.
    /// `action_masked` (#203): true only when chela supplied `action_display`, its own text with
    /// secrets masked, and `action` is that text. When false, `action` is chela's raw action (the
    /// B10 fallback); the UI shows it too (Q1 = A, #260), which is sound only because the bridge
    /// serves chela >= 1.50.0, whose chela#1253 denies an ask it cannot show in full.
    ApprovalAsked {
        id: String,
        nonce: String,
        tool: String,
        action: String,
        action_masked: bool,
        reason: String,
    },
    ApprovalResolved {
        id: String,
        decision: String,
        /// A fixed code, never chela's text: an ack reason from `codes::ack_reason`, the bridge's
        /// own `turn ended` / `chela error`, or `approval_cancelled` when chela withdrew the
        /// request itself (chela#1192).
        error: Option<String>,
    },
    /// The bridge denied an approval itself; `code` is stable (`no_readable_action`,
    /// `malformed_approval`, `duplicate_approval`) so the UI can map it to text.
    /// `duplicate_approval` (#251): chela used `id` again in this session, so its card (if any)
    /// is cancelled for safety and any later reply to it gets `error` `duplicate_approval`.
    /// `approval_limit` (#251): the session has seen too many approval ids; every new approval
    /// is denied. `approval_unavailable`: no card nonce could be made, so nothing is shown.
    ApprovalAutoDenied {
        id: String,
        code: String,
    },
    TurnEnded {
        stop_reason: String,
    },
    /// The one terminal event. Only the fixed reason crosses, never chela's text (#200).
    AgentStopped {
        reason: StopReason,
    },
    Activity {
        category: ActivityCategory,
    },
    /// The running turn failed; sent before its `turn_ended`. Only the fixed reason crosses (#184).
    TurnFailed {
        reason: TurnFailureReason,
        /// Only for the cards that say nothing specific (`unknown`, `claude_code_failed`).
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<FailureClass>,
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
    /// `confined`: true only when chela runs confined to the folder on this platform (#239).
    /// The task's Safety state (#559), read-only: sent on attach and on every change.
    Safety {
        /// `false`: this chat cannot change its level; a new task can.
        changeable: bool,
        /// The level the running chela was started with and reported.
        level: SafetyLevel,
        /// Waiting for the reply (and background work) to finish.
        pending: Option<SafetyLevel>,
        /// Being made now: Send is off.
        changing: Option<SafetyLevel>,
        failed: Option<SafetyFailure>,
        /// The pending change waits for a background command, possibly alongside a summary.
        on_command: bool,
        /// That command may go on after the change: closing chela may not stop it.
        command_left: bool,
        /// Whether this chat was asking, or was to ask, when it last had a level that can.
        /// `None`: it started at Allow all. Used when a change leaves Allow all.
        ask_before: AskBefore,
        /// The `id` of the last pick or cancel taken from a window: what it asked for is in this report.
        heard: Option<u64>,
    },
    /// What became of a managed prompt (#559).
    ManagedPromptState {
        /// Which socket sent it; only that one is told.
        #[serde(skip)]
        socket: u64,
        /// The window's own number of the `managed_prompt`.
        id: u32,
        /// Stable page prompt identity, when the managed envelope supplied it.
        #[serde(skip_serializing_if = "Option::is_none")]
        prompt_id: Option<String>,
        state: PromptFate,
    },
    PromptFileRefused {
        #[serde(skip_serializing_if = "Option::is_none")]
        prompt_id: Option<String>,
        rule: crate::prompt_file_protocol::Refusal,
        #[serde(skip_serializing_if = "Option::is_none")]
        index: Option<usize>,
    },
    /// All remaining prompt fates on this task socket precede this explicit-close marker.
    ManagedPromptTail,
    /// The level changed; a line for the transcript.
    SafetyChanged {
        /// The task had Allow all before: a command it started then may still be running.
        left_allow_all: bool,
        level: SafetyLevel,
        /// A background command started earlier may still be running, with the access it
        /// started with.
        may_run: bool,
    },
    TaskInfo {
        folder: String,
        sandbox: Option<SandboxPreset>,
        confined: bool,
        model: String,
        provider: Provider,
        /// Whether the live child and the current model support native pictures.
        #[serde(skip_serializing_if = "Option::is_none")]
        pictures: Option<bool>,
        skills: Option<u16>,
        connectors: Option<u16>,
        /// Present (`true`) when this task asks before running commands (macOS, the person's switch).
        #[serde(skip_serializing_if = "Option::is_none")]
        ask_commands: Option<bool>,
        /// Present (`true`) when the person wants to be asked and this task could not be: it runs
        /// commands without asking, so the page holds Send until the setting is off.
        #[serde(skip_serializing_if = "Option::is_none")]
        ask_unmet: Option<bool>,
        /// Present (`true`) when this task has been at a level that could write: being Read only
        /// now does not say it changed nothing.
        #[serde(skip_serializing_if = "Option::is_none")]
        was_writable: Option<bool>,
        /// chela's own skill names (chela main, after 1.55): charset-checked, at most
        /// [`crate::start_lists::MAX_SKILLS`]. Absent when chela did not report any.
        #[serde(skip_serializing_if = "Option::is_none")]
        skill_list: Option<SkillList>,
        /// chela's own agent list (name, source, the author's one-line description): checked and
        /// capped like the skills, shown in the app window only and never logged. Absent when
        /// chela did not report any (an older chela, or no `agent` tool).
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_list: Option<AgentList>,
        /// The instruction layers chela reported as loaded or not: fixed kinds and counts, never a
        /// path or content. Absent when chela did not report them.
        #[serde(skip_serializing_if = "Option::is_none")]
        instructions: Option<Vec<InstructionRow>>,
        /// Present (`true`) when this bridge answers `skill_info`. An older bridge sends no such
        /// field (it would refuse the command as `bad_command`), so the UI never sends it then.
        #[serde(skip_serializing_if = "Option::is_none")]
        skill_details: Option<bool>,
        /// Present (`true`) when this chela loads a skill named in a prompt's `skill` (chela >= 1.62.0). Without it
        /// the UI sends `/name args` as plain text, which is what the bridge itself does for such a chela.
        #[serde(skip_serializing_if = "Option::is_none")]
        skill_prompts: Option<bool>,
        /// Present (`true`) when this chela also loads a per-turn skill on a Claude Code model (chela >= 1.64.0,
        /// chela#536). Without it the UI keeps the skill picker and skill prompts off on such a model.
        #[serde(skip_serializing_if = "Option::is_none")]
        skills_on_claude_code: Option<bool>,
        /// Present when the host keeps a safety copy of this open chat (#488): the 32-hex id the chat is kept
        /// under when the task closes, so the saved chat and the copy are one. Never changes for a task.
        #[serde(skip_serializing_if = "Option::is_none")]
        history_id: Option<String>,
        /// Present when the model can be changed during this task: the model it was started
        /// with (chela's chain and API key are that model's).
        #[serde(skip_serializing_if = "Option::is_none")]
        switch_from: Option<String>,
        /// Present (`true`) when this chela cannot change the model during a task.
        #[serde(skip_serializing_if = "Option::is_none")]
        switch_unmet: Option<bool>,
        /// Present (`true`) when the check for that did not work, so nothing is known.
        #[serde(skip_serializing_if = "Option::is_none")]
        switch_unchecked: Option<bool>,
        /// The `set_model` requests chela has not answered yet, oldest first: a page that
        /// reattaches, or lost events, takes them from here.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        switch_pending: Vec<PendingSwitch>,
        /// Present (`true`) when this task's current chela accepts manual compaction.
        #[serde(skip_serializing_if = "Option::is_none")]
        can_compact: Option<bool>,
        /// The one manual compact request still outstanding, if any.
        #[serde(skip_serializing_if = "Option::is_none")]
        compact_request: Option<String>,
        /// The last settled manual compact request for this chat.
        #[serde(skip_serializing_if = "Option::is_none")]
        compact_result: Option<Box<CompactResult>>,
        /// Present (`true`) only with confirmed reply-only steering and outcomes.
        #[serde(skip_serializing_if = "Option::is_none")]
        can_steer: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        steer_request: Option<Box<str>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        steer_result: Option<Box<SteerResult>>,
        /// The chat's goal, once a `goal_state` proved the child supports it.
        #[serde(skip_serializing_if = "Option::is_none")]
        goal: Option<Box<GoalInfo>>,
        /// The one outstanding `set_goal` change, if any.
        #[serde(skip_serializing_if = "Option::is_none")]
        goal_request: Option<Box<str>>,
        /// The last settled `set_goal` change for this chat.
        #[serde(skip_serializing_if = "Option::is_none")]
        goal_result: Option<Box<GoalResult>>,
        /// What chela keeps running in the background, once a `bg_state` proved it supports `bg`.
        #[serde(skip_serializing_if = "Option::is_none")]
        background: Option<Box<BackgroundInfo>>,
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
    /// Latest token totals for the open task, sent on attach and when the snapshot changes.
    TaskUsage {
        read: u64,
        written: u64,
        missing: bool,
        helpers: bool,
        continued: bool,
    },
    /// The answer to a `preview` command (#214): exactly one of `text` (the file as it is now,
    /// at most 64 KiB of text) or `refused`, a fixed code: `too_large`, `binary`, `secret`,
    /// `not_found`, `not_listed`, `busy` or `unavailable`. `path` is the listed name the reply
    /// is for; it is empty when the request named nothing in the list (`not_listed`) or the task
    /// has no preview (`unavailable`), so a request's own text is never echoed. `id` is the
    /// request's own id, echoed on every reply (the path rule above is unchanged).
    Preview {
        id: String,
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        refused: Option<&'static str>,
    },
    /// The answer to a `skill_info` command: `status` is `ok` (with the skill's `description`, at
    /// most 500 characters of plain text), `none` (no readable description) or `unavailable` (could
    /// not be read now). Never carries a name or a path; `id` is the request's own.
    SkillInfo {
        id: String,
        status: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
    },
    /// A chela helper (sub-agent) started. `helper` is the bridge's own per-session counter (chela's
    /// call id never crosses). `model` passes the same id rule as `task_info.model` (empty: none).
    /// `step`: the id of the `agent` tool step (an id `tool_started` already sent) this helper runs
    /// for, so the page can join them; absent when no such step was seen. `agent`: the name of a
    /// custom agent, only when it is exactly a name chela itself listed in `process_start.agents`.
    /// `description` / `prompt`: the model's own text from the `agent` call, for the person's screen
    /// only (see `helper_text`); never logged (their `Debug` is hidden).
    HelperStarted {
        helper: u32,
        kind: HelperKind,
        model: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        step: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent: Option<AgentName>,
        /// `true` only for a helper the model started in the background: its answer goes back to chela,
        /// not to the page, so the card says so instead of waiting for one.
        #[serde(skip_serializing_if = "Option::is_none")]
        background: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<HelperText>,
        #[serde(skip_serializing_if = "Option::is_none")]
        prompt: Option<HelperText>,
    },
    /// A running helper's counts (chela's `subagent_progress`, at most one per 2 s): `tools` is
    /// clamped to 9999, `last` is a fixed kind and `elapsed_secs` chela's own finite, non-negative
    /// figure. Never sent for a helper that is not running.
    HelperProgress {
        helper: u32,
        tools: u16,
        last: HelperTool,
        #[serde(skip_serializing_if = "Option::is_none")]
        elapsed_secs: Option<f64>,
    },
    /// The final answer of a helper that finished (its `agent` call's result), for the person's
    /// screen only. Sent only for a call that did not fail and did not run in the background.
    HelperAnswer {
        helper: u32,
        text: HelperText,
    },
    /// A helper ended. `duration_secs` is chela's own figure when it is a finite, non-negative number.
    /// Cost, log path and agent id are never sent (#21).
    HelperEnded {
        helper: u32,
        status: HelperStatus,
        duration_secs: Option<f64>,
    },
    /// `id`: set only when the error answers a `preview` command (it carries that command's id).
    Error {
        code: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_goal_is_sent_as_one_line() {
        assert_eq!(
            goal_args("Sort photos\r\n\n by\tyear\u{85}and\u{2028}\u{2029}place\u{b}\u{c}\u{0}!\n")
                .as_deref(),
            Some("Sort photos  by\tyear and place !")
        );
        // Judged after the line is made: only breaks is blank, and the word `clear` stays refused.
        assert_eq!(goal_args("\n\u{2028}\r\n"), None);
        assert_eq!(goal_args("\nClear\n"), None);
        assert_eq!(goal_args("").as_deref(), Some("clear"));
    }

    #[test]
    fn a_goal_has_a_limit_in_characters_and_in_bytes() {
        assert!(goal_args(&"a".repeat(MAX_GOAL_CHARS)).is_some());
        assert!(goal_args(&"a".repeat(MAX_GOAL_CHARS + 1)).is_none());
        // Three bytes each: 1,365 of them are 4,095 bytes.
        let thai = "\u{e01}".repeat(1_365);
        assert!(goal_args(&format!("{thai}a")).is_some());
        assert!(goal_args(&format!("{thai}ab")).is_none());
        assert!(goal_args(&format!("\n{thai}a\n")).is_some());
    }

    #[test]
    fn a_preview_id_is_one_to_32_of_letters_digits_underscore_and_dash() {
        for ok in ["a", "Z9_-", &"x".repeat(32), "r-1_A"] {
            assert!(valid_preview_id(ok), "{ok:?}");
        }
        for bad in [
            "",
            &"x".repeat(33),
            "a b",
            "a/b",
            "a.b",
            "é",
            "a\n",
            "a\u{0}",
            "ก",
        ] {
            assert!(!valid_preview_id(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_skill_info_command_needs_a_valid_id_and_a_checked_name() {
        assert_eq!(
            parse_command(r#"{"type":"skill_info","id":"s1","name":"review:quick"}"#),
            Ok(UiCommand::SkillInfo {
                id: "s1".into(),
                name: "review:quick".into()
            })
        );
        for bad in [
            r#"{"type":"skill_info","name":"a"}"#,
            r#"{"type":"skill_info","id":"","name":"a"}"#,
            r#"{"type":"skill_info","id":"a b","name":"a"}"#,
            r#"{"type":"skill_info","id":"s1","name":""}"#,
            r#"{"type":"skill_info","id":"s1","name":"../etc"}"#,
            r#"{"type":"skill_info","id":"s1","name":"Upper"}"#,
            r#"{"type":"skill_info","id":"s1","name":"a/b"}"#,
            r#"{"type":"skill_info","id":"s1","name":"a","path":"x"}"#,
        ] {
            assert_eq!(parse_command(bad), Err("bad_command"), "{bad}");
        }
    }

    #[test]
    fn a_prompt_may_name_a_skill_and_then_its_text_may_be_empty() {
        assert_eq!(
            parse_command(r#"{"type":"prompt","text":"hi"}"#),
            Ok(UiCommand::Prompt {
                ticket: None,
                shown: None,
                text: "hi".into(),
                skill: None,
                file_ids: vec![],
                limit: None
            })
        );
        assert_eq!(
            parse_command(r#"{"type":"prompt","text":"fix it","skill":"review:quick"}"#),
            Ok(UiCommand::Prompt {
                ticket: None,
                shown: None,
                text: "fix it".into(),
                skill: Some("review:quick".into()),
                file_ids: vec![],
                limit: None
            })
        );
        // The arguments of a skill may be blank (chela's `$ARGUMENTS`); a plain prompt may not.
        for blank in ["", " ", "\n"] {
            let raw =
                serde_json::json!({"type":"prompt","text":blank,"skill":"deploy"}).to_string();
            assert!(parse_command(&raw).is_ok(), "{raw}");
            let raw = serde_json::json!({"type":"prompt","text":blank}).to_string();
            assert_eq!(parse_command(&raw), Err("bad_command"), "{raw}");
        }
        for bad in [
            r#"{"type":"prompt","text":"x","skill":""}"#,
            r#"{"type":"prompt","text":"x","skill":"Upper"}"#,
            r#"{"type":"prompt","text":"x","skill":"a b"}"#,
            r#"{"type":"prompt","text":"x","skill":"../x"}"#,
            r#"{"type":"prompt","text":"x","skill":3}"#,
            r#"{"type":"prompt","text":"x","skill":"a","extra":1}"#,
        ] {
            assert_eq!(parse_command(bad), Err("bad_command"), "{bad}");
        }
        // The size limit holds for the arguments of a skill too.
        let long =
            serde_json::json!({"type":"prompt","text":"a".repeat(MAX_TEXT + 1),"skill":"deploy"})
                .to_string();
        assert_eq!(parse_command(&long), Err("bad_command"));
    }

    /// #488: `shown` belongs to the managed envelope; a plain `prompt` that carries one is refused like any unknown field.
    #[test]
    fn a_plain_prompt_cannot_carry_shown() {
        let raw = r#"{"type":"prompt","text":"hi","shown":{"text":"x"}}"#;
        assert_eq!(parse_command(raw), Err("bad_command"));
    }

    #[test]
    fn only_preview_and_skill_info_are_read_only() {
        let ask = parse_command(r#"{"type":"skill_info","id":"s1","name":"a"}"#).unwrap();
        assert_eq!(ask.read_only_id(), Some("s1"));
        let prompt = parse_command(r#"{"type":"prompt","text":"hi"}"#).unwrap();
        assert_eq!(prompt.read_only_id(), None);
    }

    #[test]
    fn a_preview_command_needs_a_valid_id_and_path() {
        assert_eq!(
            parse_command(r#"{"type":"preview","id":"r1","path":"a.txt"}"#),
            Ok(UiCommand::Preview {
                id: "r1".into(),
                path: "a.txt".into()
            })
        );
        for bad in [
            r#"{"type":"preview","path":"a.txt"}"#,
            r#"{"type":"preview","id":"","path":"a.txt"}"#,
            r#"{"type":"preview","id":"a b","path":"a.txt"}"#,
            r#"{"type":"preview","id":"r1","path":""}"#,
            r#"{"type":"preview","id":"r1","path":"a.txt","x":1}"#,
        ] {
            assert_eq!(parse_command(bad), Err("bad_command"), "{bad}");
        }
    }

    #[test]
    fn replies_carry_the_request_id_and_an_error_only_when_tied() {
        let reply = UiEvent::Preview {
            id: "r1".into(),
            path: String::new(),
            text: None,
            refused: Some("not_listed"),
        };
        assert_eq!(
            serde_json::to_string(&reply).unwrap(),
            r#"{"type":"preview","id":"r1","path":"","refused":"not_listed"}"#
        );
        let tied = UiEvent::Error {
            code: "agent_stopped".into(),
            id: Some("r1".into()),
        };
        assert_eq!(
            serde_json::to_string(&tied).unwrap(),
            r#"{"type":"error","code":"agent_stopped","id":"r1"}"#
        );
        let plain = UiEvent::Error {
            code: "bad_command".into(),
            id: None,
        };
        assert_eq!(
            serde_json::to_string(&plain).unwrap(),
            r#"{"type":"error","code":"bad_command"}"#
        );
    }
}
