//! chela event -> UiEvent + session state. Approval rules: B7-B11, B16.
use crate::{
    changes::{ChangeSet, ChangedFiles},
    codes,
    helper_text::{AgentCall, AgentName},
    protocol::{
        ActivityCategory, BackgroundInfo, BackgroundItem, BackgroundKind, BackgroundLabel,
        BackgroundState, BackgroundStopCode, BackgroundTarget, CompactCode, GoalInfo,
        GoalResultCode, GoalState, GoalText, HelperKind, HelperStatus, HelperTool,
        MAX_BACKGROUND_ITEMS, ModelSwitchCode, SteerCode, SteerResult, SteerText, StopReason,
        UiEvent,
    },
    tool_detail::{ToolDetail, ToolKind},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    path::PathBuf,
};

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum ReplyError {
    #[error("unknown_approval")]
    UnknownApproval,
    #[error("bad_decision")]
    BadDecision,
    /// #251: chela repeated this approval id, so no answer can tell which action it would apply
    /// to. The id is never answerable again in this session (ids are never forgotten).
    #[error("duplicate_approval")]
    DuplicateApproval,
    /// #251: the reply's card nonce is not the one of the card pending for this id, so the reply
    /// was meant for another card (a stale or doubled click). Nothing is sent to chela.
    #[error("stale_approval")]
    StaleApproval,
}

/// #251: the fixed code for an approval id chela used more than once. It is the
/// `approval_auto_denied.code` that cancels the open card and the `error.code` of a refused reply.
pub const DUPLICATE_APPROVAL: &str = "duplicate_approval";

/// chela#1192: the fixed `approval_resolved.error` for a request chela withdrew itself
/// (`approval_cancelled`: interrupted, timed out or no human). chela's own reason is never
/// forwarded (#21); this one code covers every cause.
pub const APPROVAL_CANCELLED: &str = "approval_cancelled";

/// #251: how many distinct approval ids one session remembers. Every id stays burned for the
/// whole session (none is ever evicted); once this many are known the session fails closed and
/// denies every new approval with `approval_limit`. chela's ids are `approval-N` from a
/// per-process counter, and each shown one needs a human answer, so a real session stays far
/// below this; it only bounds memory against a misbehaving chela (at most ~1.3 MiB of ids).
pub const MAX_APPROVAL_IDS: usize = 10_000;

/// One shown approval: chela's hash and the bridge's own card nonce (#251).
struct Pending {
    hash: String,
    nonce: String,
}

/// A fresh, unguessable card nonce: 128 random bits as hex. `None` if the OS refuses randomness.
fn card_nonce() -> Option<String> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).ok()?;
    Some(random.iter().map(|b| format!("{b:02x}")).collect())
}

pub(crate) const COMPACT_FRAME_PREFIX: &str = "bridge-compact-";
pub(crate) const STEER_FRAME_PREFIX: &str = "bridge-steer-";
pub(crate) const GOAL_FRAME_PREFIX: &str = "bridge-goal-";
pub(crate) const BG_FRAME_PREFIX: &str = "bridge-bg-";
pub(crate) const BG_STOP_FRAME_PREFIX: &str = "bridge-bg-stop-";

/// The one `bg` show command waiting for its `command_reply` (its answer has no frame id).
struct BgShowFrame {
    id: String,
    /// A `bg_state` with this frame's id was seen; without one a `command_reply` means not supported.
    saw_state: bool,
}

struct BgStopFrame {
    id: String,
    request: String,
    /// Requests for the same target that joined this frame while it was unanswered.
    extra: Vec<String>,
    target: BackgroundTarget,
    /// `bg_stopped` for this frame was seen; its `command_reply` then settles nothing more.
    got_event: bool,
}

impl BgStopFrame {
    /// One answer per request this frame stands for: the first request, then any that joined it.
    fn answers(&self, code: BackgroundStopCode) -> Vec<UiEvent> {
        std::iter::once(&self.request)
            .chain(self.extra.iter())
            .map(|request| UiEvent::BackgroundStop {
                request: request.clone(),
                target: self.target.clone(),
                code,
            })
            .collect()
    }
}

/// What the driver should do with a `stop_background` request.
pub(crate) enum BackgroundStopPlan {
    /// Write `bg_stop` to the child.
    Send,
    /// Join a `bg_stop` for this target that was already written and is unanswered.
    Wait,
    /// Answer without writing (the engine did not name this target, or it is already stopping).
    Answer(BackgroundStopCode),
    /// The same request id was already handled: exactly one answer per request.
    Ignore,
}

/// Now, in milliseconds since the Unix epoch.
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// What a goal command frame was for; its reply has no frame id.
#[derive(Clone, PartialEq, Eq)]
enum GoalFrameKind {
    Show,
    Change { request: String },
}

struct GoalFrame {
    id: String,
    kind: GoalFrameKind,
    /// A `goal_state` with this frame's id was seen; without one a `command_reply` means not supported.
    saw_state: bool,
}

struct Steer {
    frame: String,
    request: String,
    text: SteerText,
}

/// The one manual command in flight. Its reply has no frame id.
struct Compact {
    frame: String,
    request: String,
    stop_sent: bool,
    before: Option<u64>,
    after: Option<u64>,
}

#[derive(Default)]
pub struct Session {
    compact: Option<Compact>,
    steer: Option<Steer>,
    /// The goal as the engine last reported it; `None` until proven or when not supported.
    goal: Option<GoalInfo>,
    /// `None`: not answered yet; `Some(true)`: a `goal_state` proved support; `Some(false)`: not supported.
    goal_supported: Option<bool>,
    /// Goal command frames without their `command_reply` (or a rejected ack), oldest first.
    goal_frames: VecDeque<GoalFrame>,
    /// What chela keeps running in the background, once a `bg_state` proved support.
    background: Option<BackgroundInfo>,
    /// `None` until the first answer, `Some(true)` once a `bg_state` proved support, `Some(false)` after a `command_reply` without one.
    bg_supported: Option<bool>,
    /// The current child lists `bg_stop` in `process_start.commands`.
    bg_stop_supported: bool,
    /// The one `bg` show command waiting for its answer.
    bg_show: Option<BgShowFrame>,
    /// `bg_stop` frames without their `command_reply` (or a rejected ack), oldest first.
    bg_stops: VecDeque<BgStopFrame>,
    /// Recent `stop_background` request ids already handled (one answer each).
    bg_requests: VecDeque<String>,
    /// Targets of stops the engine took and has not yet removed (kept across an unavailable list).
    bg_stopping_targets: BTreeSet<String>,
    reply: u64,
    reply_stopped: bool,
    pending: BTreeMap<String, Pending>, // approval id -> recorded action_hash + card nonce
    answered: BTreeMap<String, (String, String)>, // frame id -> (approval id, UI decision)
    /// Answered frames whose turn already ended: a late ack still resolves them, but they no
    /// longer count as waiting.
    ended: BTreeSet<String>,
    auto_denials: Vec<Value>,
    /// #467: the running turn's steps and the model it switched to, for a socket attaching mid-turn.
    steps: Vec<crate::turn_view::StepView>,
    /// #476: ids of chela's bookkeeping calls (`tool_detail::quiet`): never shown or counted, so
    /// their result and policy block are swallowed too. Bounded, cleared with `steps`.
    quiet_ids: HashSet<String>,
    model: Option<(String, crate::models::Provider)>,
    prompt_files: bool,
    pictures: Option<bool>,
    /// `set_model` requests chela has not answered, oldest first.
    switches: Vec<crate::protocol::PendingSwitch>,
    /// Steps dropped at the cap, and how many of those failed (totals only; see `TurnView::earlier`).
    earlier: (u32, u32),
    active: bool,
    /// #484: the phase chela last reported in this turn (closed value), kept for a socket attaching mid-turn. Cleared
    /// where the page clears "Planning…": the next tool step, hidden call, reply text or delta, and the turn's start and end.
    phase: Option<crate::protocol::TurnPhase>,
    /// #190: this running turn hit chela's run-wide bash denial (policy_block), consumed by its turn_error.
    commands_blocked: bool,
    gone: bool,
    /// The task runs Allow all: chela's note that this waives its headless rules is what the
    /// person just confirmed, not a warning to raise.
    allow_all: bool,
    /// Item 5: files chela's file tools changed. Tracked beside `on_event`, never in its output.
    changes: ChangeSet,
    /// How many approval requests the bridge denied itself: logged instead of any id (#200).
    auto_denied: u64,
    /// #251: every valid approval id seen in this session, never forgotten: a repeat of any of
    /// them is refused. At most [`MAX_APPROVAL_IDS`] (then new approvals fail closed).
    seen: HashSet<String>,
    /// #251: the ids of `seen` that chela repeated: a reply to one is `duplicate_approval`.
    repeated: HashSet<String>,
    /// Running helpers: chela's call id -> the bridge's helper number. Ids stay here only until the
    /// helper ends, the turn ends or the agent stops; they never reach the UI or a log.
    helpers: BTreeMap<String, u32>,
    /// The next helper number (per session, never reused).
    next_helper: u32,
    /// The `agent` tool calls of the running turn, by chela's tool call id, until their helper starts
    /// (or the turn ends): what the model asked, for the helper's details. In memory only; never
    /// logged (`AgentCall`'s `Debug` is hidden).
    agent_calls: HashMap<String, AgentCall>,
    /// A started helper by its `agent` call id, until that call's result (its answer) arrives or the
    /// turn ends: the helper number and whether the call runs in the background.
    agent_results: HashMap<String, (u32, bool)>,
    /// The last progress sent per helper: an identical report is not sent again.
    progress_sent: BTreeMap<u32, (u16, HelperTool, u64)>,
    /// The agent names chela listed in `process_start.agents` (see [`crate::helper_text`]): the only
    /// custom names that may be shown.
    agent_names: Vec<String>,
    /// chela's `skill_loaded` comes before its turn's `turn_start`: the checked name waits here and becomes the
    /// turn's first step when the turn starts. Never kept past the turn it was for.
    pending_skill: Option<String>,
    /// Counts the "loaded skill" steps of this session, so each has an id of its own.
    next_skill_step: u32,
}

/// How many helpers one turn may have open at once; further starts are ignored (memory bound).
pub const MAX_OPEN_HELPERS: usize = 256;
/// Longest chela call id the bridge keeps, in bytes.
const MAX_CALL_ID: usize = 256;

/// The tool name of the step the bridge makes from chela's `skill_loaded` (not a chela tool: the UI reads it as "Loaded skill").
pub const SKILL_LOADED_STEP: &str = "skill_loaded";

/// Non-fatal chela `error` codes that make no Activity row (#476): `goal_nudge` and
/// `unplanned_edit_warning` are chela kernel notes addressed to the model ("call set_task_goal ...")
/// emitted on healthy turns once a task runs a few turns without a goal (the app never sets one);
/// `provider_warning` is a transient provider diagnostic (a retry, a dropped delta).
const QUIET_NOTES: &[&str] = &["goal_nudge", "unplanned_edit_warning", "provider_warning"];

/// The `turn_end` stop reasons chela sends (`stop_reason_for` in chela's main.rs), plus `end_turn`: anything
/// else crosses as `unknown` (rule #21: chela's own text never rides on this field). The UI reads an
/// unlisted reason as not clean.
const STOP_REASONS: &[&str] = &[
    "done",
    "done_failure",
    "assistant_stopped",
    "context_exhausted",
    "duplicate_skipped",
    "interrupted",
    "end_turn",
    "error",
];

fn stop_reason(raw: Option<&str>) -> String {
    raw.filter(|r| STOP_REASONS.contains(r))
        .unwrap_or("unknown")
        .to_owned()
}

fn is_quiet_note(code: Option<&str>) -> bool {
    code.is_some_and(|c| QUIET_NOTES.contains(&c))
}

fn helper_kind(raw: &Value) -> HelperKind {
    match raw.as_str() {
        None => HelperKind::Other,
        Some("general-purpose") => HelperKind::General,
        Some("Explore") => HelperKind::Explore,
        Some("fork") => HelperKind::Fork,
        Some(_) => HelperKind::Custom,
    }
}

fn helper_tool(raw: &Value) -> HelperTool {
    match raw.as_str() {
        Some("read") => HelperTool::Read,
        Some("search") => HelperTool::Search,
        Some("edit") => HelperTool::Edit,
        Some("command") => HelperTool::Command,
        Some("web") => HelperTool::Web,
        Some("connector") => HelperTool::Connector,
        _ => HelperTool::Other,
    }
}

fn helper_status(raw: &Value) -> HelperStatus {
    match raw.as_str() {
        Some("ok") => HelperStatus::Ok,
        Some("error") => HelperStatus::Error,
        Some("timeout") => HelperStatus::Timeout,
        Some("interrupted") => HelperStatus::Interrupted,
        _ => HelperStatus::Other,
    }
}

/// Frame ids of the bridge's own auto-denials: they answer requests that were never shown.
pub const AUTO_DENY_PREFIX: &str = "bridge-deny-";

/// The most unanswered `set_model` requests kept.
const MAX_PENDING_SWITCHES: usize = 32;

/// Frame ids of `set_model` frames: their `input_ack` and `model_switch_result` carry it back.
pub const MODEL_FRAME_PREFIX: &str = "bridge-model-";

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

/// Compare card nonces without an early exit on the first differing byte.
fn same_nonce(recorded: &str, given: &str) -> bool {
    recorded.len() == given.len()
        && recorded
            .bytes()
            .zip(given.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

fn s(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap_or_default().to_owned()
}

/// Whether `shown(v, display, _)` took chela's display (masked) field rather than the plain one:
/// the display key is present and not null. Only then is the text chela's masked copy (#203 Q1).
fn masked(v: &Value, display: &str) -> bool {
    v.get(display).is_some_and(|d| !d.is_null())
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

    /// The folder comparison for the turn that just ended. `Some(paths)`: each changed path is
    /// added to the list. `None`: it could not finish, so nothing is added. It never changes
    /// `unlisted`: the comparison makes no claim that the list is complete. No file access here.
    pub fn apply_snapshot(&mut self, changed: Option<&[Vec<String>]>) {
        for path in changed.unwrap_or_default() {
            self.changes.add_relative(path);
        }
    }

    /// Whether a turn is open (started and not yet ended).
    /// The running turn as a socket attaching mid-turn needs it (#467).
    pub fn view(&self) -> crate::turn_view::TurnView {
        crate::turn_view::TurnView {
            active: self.active && !self.gone,
            steps: self.steps.clone(),
            earlier: self.earlier,
            model: self.model.clone(),
            pictures: self.pictures,
            file_refusals: Vec::new(),
            switches: self.switches.clone(),
            compact_request: self.compact_request().map(str::to_owned),
            compact_result: None,
            goal: self.goal.clone(),
            goal_request: self.goal_change_request().map(str::to_owned),
            goal_result: None,
            background: self.background.clone(),
            reply: self.reply,
            steer_request: self.steer.as_ref().map(|steer| steer.request.clone()),
            steer_result: None,
            steer_seen: Default::default(),
            phase: self.phase,
        }
    }

    /// The agent names chela listed at start: the only custom helper names that may be shown.
    pub fn set_agent_names(&mut self, names: Vec<String>) {
        self.agent_names = names;
    }

    /// Closes every request still open before chela is replaced (#559): none is answered.
    pub(crate) fn retire_approvals(&mut self) -> Vec<UiEvent> {
        let mut out = Vec::new();
        self.clear_pending("chela restarted", &mut out);
        out
    }

    /// The task's chela was started again (#559): everything tied to the old process (ids,
    /// approvals, helpers, switches) is forgotten; the changed files and the helper and step
    /// numbers go on. The model the new one runs is the one in `task_info`.
    pub(crate) fn new_process(&mut self, allow_all: bool) {
        let old = std::mem::take(self);
        self.changes = old.changes;
        self.agent_names = old.agent_names;
        self.next_helper = old.next_helper;
        self.next_skill_step = old.next_skill_step;
        self.reply = old.reply;
        self.auto_denied = old.auto_denied;
        self.allow_all = allow_all;
    }

    pub(crate) fn prompt_files(&self) -> bool {
        self.prompt_files
    }

    pub(crate) fn picture_capability(&self) -> Option<bool> {
        self.pictures
    }

    pub(crate) fn set_pictures(&mut self, prompt_files: bool, pictures: Option<bool>) {
        self.prompt_files = prompt_files;
        self.pictures = if prompt_files { pictures } else { None };
    }

    /// The model chela switched to, when it did.
    pub(crate) fn switched_model(&self) -> Option<&str> {
        self.model.as_ref().map(|(model, _)| model.as_str())
    }

    /// A new chela was switched to `model` before the chat spoke to it.
    pub(crate) fn restored_model(&mut self, model: &str) {
        let model = crate::models::shown(model);
        let provider = crate::models::Provider::for_id(&model);
        self.model = Some((model, provider));
    }

    /// Takes the `set_model` requests chela never answered.
    pub(crate) fn take_switches(&mut self) -> Vec<crate::protocol::PendingSwitch> {
        std::mem::take(&mut self.switches)
    }

    pub(crate) fn switching(&self) -> bool {
        !self.switches.is_empty()
    }

    pub(crate) fn can_steer_reply(&self, reply: u64) -> bool {
        self.is_active()
            && self.reply == reply
            && !self.reply_stopped
            && self.steer.is_none()
            && !self.waiting()
            && !self.compacting()
            && !self.switching()
    }

    pub(crate) fn stop_reply(&mut self) {
        self.reply_stopped = self.is_active();
    }

    pub(crate) fn steer_sent(&mut self, frame: String, request: String, text: SteerText) {
        self.steer = Some(Steer {
            frame,
            request,
            text,
        });
    }

    pub(crate) fn return_steer(&mut self) -> Option<UiEvent> {
        self.finish_steer(SteerCode::Returned, None)
    }

    fn finish_steer(
        &mut self,
        code: SteerCode,
        journal: Option<&crate::journal::Journal>,
    ) -> Option<UiEvent> {
        let steer = self.steer.take()?;
        if code == SteerCode::Applied
            && let Some(journal) = journal
        {
            journal.steer(&steer.request, &steer.text.0);
        }
        Some(
            SteerResult {
                request: steer.request,
                code,
            }
            .event(),
        )
    }

    pub(crate) fn compact_request(&self) -> Option<&str> {
        self.compact
            .as_ref()
            .map(|compact| compact.request.as_str())
    }

    pub(crate) fn compacting(&self) -> bool {
        self.compact.is_some()
    }

    pub(crate) fn compact_sent(&mut self, frame: String, request: String) {
        self.compact = Some(Compact {
            frame,
            request,
            stop_sent: false,
            before: None,
            after: None,
        });
    }

    pub(crate) fn stop_compact(&mut self, request: &str) -> bool {
        self.compact.as_mut().is_some_and(|compact| {
            compact.request == request && !std::mem::replace(&mut compact.stop_sent, true)
        })
    }

    /// The goal as the engine last told it, once supported.
    #[cfg(test)]
    pub(crate) fn goal_state(&self) -> Option<&GoalInfo> {
        self.goal.as_ref()
    }

    /// `None` until the first answer, `Some(true)` once a `goal_state` proved support,
    /// `Some(false)` after a `command_reply` for `goal` without one.
    pub(crate) fn goal_supported(&self) -> Option<bool> {
        self.goal_supported
    }

    pub(crate) fn goal_show_waiting(&self) -> bool {
        self.goal_frames
            .iter()
            .any(|frame| frame.kind == GoalFrameKind::Show)
    }

    pub(crate) fn goal_changing(&self) -> bool {
        self.goal_frames
            .iter()
            .any(|frame| matches!(&frame.kind, GoalFrameKind::Change { .. }))
    }

    pub(crate) fn goal_change_request(&self) -> Option<&str> {
        self.goal_frames.iter().find_map(|frame| match &frame.kind {
            GoalFrameKind::Change { request } => Some(request.as_str()),
            GoalFrameKind::Show => None,
        })
    }

    /// Record that a goal show command was written with `frame`.
    pub(crate) fn goal_show_sent(&mut self, frame: String) {
        self.goal_frames.push_back(GoalFrame {
            id: frame,
            kind: GoalFrameKind::Show,
            saw_state: false,
        });
    }

    /// Record that a goal change command was written with `frame` for `request`.
    pub(crate) fn goal_change_sent(&mut self, frame: String, request: String) {
        self.goal_frames.push_back(GoalFrame {
            id: frame,
            kind: GoalFrameKind::Change { request },
            saw_state: false,
        });
    }

    /// A goal show command that was not written: forget its frame so the next answer is not held.
    pub(crate) fn goal_show_failed(&mut self, id: &str) {
        if let Some(at) = self.goal_frames.iter().position(|frame| frame.id == id) {
            self.goal_frames.remove(at);
        }
    }

    /// Settle the outstanding goal change (not a show) as `code`.
    pub(crate) fn finish_goal_change(&mut self, code: GoalResultCode) -> Option<UiEvent> {
        let at = self
            .goal_frames
            .iter()
            .position(|frame| matches!(&frame.kind, GoalFrameKind::Change { .. }))?;
        let frame = self.goal_frames.remove(at)?;
        let GoalFrameKind::Change { request } = frame.kind else {
            return None;
        };
        Some(UiEvent::GoalResult { request, code })
    }

    /// Whether the current child lists `bg_stop` in `process_start.commands`.
    pub(crate) fn set_bg_stop_supported(&mut self, supported: bool) {
        self.bg_stop_supported = supported;
    }

    /// `None` until the first answer, `Some(true)` once a `bg_state` proved support, `Some(false)` after an older chela.
    pub(crate) fn bg_supported(&self) -> Option<bool> {
        self.bg_supported
    }

    pub(crate) fn bg_show_waiting(&self) -> bool {
        self.bg_show.is_some()
    }

    /// Record that a `bg` show command was written with `frame`.
    pub(crate) fn bg_show_sent(&mut self, frame: String) {
        self.bg_show = Some(BgShowFrame {
            id: frame,
            saw_state: false,
        });
    }

    /// A `bg` show command that was not written: forget its frame so the next answer is not held.
    pub(crate) fn bg_show_failed(&mut self, id: &str) {
        if self.bg_show.as_ref().is_some_and(|frame| frame.id == id) {
            self.bg_show = None;
        }
    }

    /// Whether the last list was anything but a confirmed empty one: an idle chat with an empty list is not asked.
    pub(crate) fn background_not_empty(&self) -> bool {
        match &self.background {
            Some(info) => {
                info.state == BackgroundState::Unavailable
                    || !info.items.is_empty()
                    || info.queued > 0
                    || info.omitted > 0
            }
            None => false,
        }
    }

    /// Whether a taken stop has not yet removed its item, or a stop answer still waits.
    pub(crate) fn bg_stopping(&self) -> bool {
        !self.bg_stopping_targets.is_empty()
            || self.bg_stops.iter().any(|frame| !frame.got_event)
            || self
                .background
                .as_ref()
                .is_some_and(|info| info.items.iter().any(|item| item.stopping == Some(true)))
    }

    #[cfg(test)]
    pub(crate) fn background_state(&self) -> Option<&BackgroundInfo> {
        self.background.as_ref()
    }

    fn apply_background(&mut self, next: BackgroundInfo, out: &mut Vec<UiEvent>) {
        if self.background.as_ref() == Some(&next) {
            return;
        }
        let event = UiEvent::Background {
            state: next.state,
            items: next.items.clone(),
            queued: next.queued,
            omitted: next.omitted,
        };
        self.background = Some(next);
        out.push(event);
    }

    fn on_bg_state(&mut self, v: &Value, out: &mut Vec<UiEvent>) {
        let id = v["input_id"].as_str().unwrap_or_default();
        let matched = self.bg_show.as_mut().is_some_and(|frame| {
            if frame.id == id {
                frame.saw_state = true;
                true
            } else {
                false
            }
        });
        if !matched {
            return;
        }
        self.bg_supported = Some(true);
        // Build the page's items, keeping `started_ms` and `stopping` of items seen before.
        let state = match v["state"].as_str() {
            Some("ok") => BackgroundState::Ok,
            _ => BackgroundState::Unavailable,
        };
        let queued = v["queued"].as_u64().unwrap_or(0).min(u32::MAX as u64) as u32;
        let mut omitted = v["omitted"].as_u64().unwrap_or(0).min(u32::MAX as u64) as u32;
        let now = now_ms();
        let mut items = Vec::new();
        if state == BackgroundState::Ok {
            let raw = v["items"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            for entry in raw {
                if items.len() >= MAX_BACKGROUND_ITEMS {
                    omitted = omitted.saturating_add(1);
                    continue;
                }
                let kind = match entry["kind"].as_str() {
                    Some("agent") => BackgroundKind::Agent,
                    Some("monitor") => BackgroundKind::Monitor,
                    _ => continue,
                };
                let Some(id) = entry["id"].as_str().filter(|id| !id.is_empty()) else {
                    continue;
                };
                let label = entry["label"].as_str().unwrap_or_default();
                let age = entry["age_secs"].as_u64().unwrap_or(0);
                let target = if kind == BackgroundKind::Monitor && self.bg_stop_supported {
                    entry["target"]
                        .as_str()
                        .filter(|target| !target.is_empty())
                        .map(|target| BackgroundTarget(target.to_owned()))
                } else {
                    None
                };
                let old = self.background.as_ref().and_then(|info| {
                    info.items.iter().find(|item| {
                        item.kind == kind
                            && item.id == id
                            && match (&item.target, &target) {
                                (Some(a), Some(b)) => a == b,
                                _ => true,
                            }
                    })
                });
                let started_ms = old.map_or_else(
                    || now.saturating_sub(age.saturating_mul(1000)),
                    |item| item.started_ms,
                );
                let stopping = (old.and_then(|item| item.stopping) == Some(true)
                    || target
                        .as_ref()
                        .is_some_and(|target| self.bg_stopping_targets.contains(&target.0)))
                .then_some(true);
                items.push(BackgroundItem {
                    kind,
                    id: id.to_owned(),
                    label: BackgroundLabel(label.to_owned()),
                    started_ms,
                    target,
                    stopping,
                });
            }
        }
        if state == BackgroundState::Ok {
            let present: BTreeSet<&str> = items
                .iter()
                .filter_map(|item| item.target.as_ref().map(|target| target.0.as_str()))
                .collect();
            self.bg_stopping_targets
                .retain(|target| present.contains(target.as_str()));
        }
        self.apply_background(
            BackgroundInfo {
                state,
                items,
                queued,
                omitted,
            },
            out,
        );
    }

    fn on_bg_reply(&mut self) {
        let Some(frame) = self.bg_show.take() else {
            return;
        };
        if frame.saw_state || self.bg_supported == Some(true) {
            if frame.saw_state {
                self.bg_supported = Some(true);
            }
            return;
        }
        // An older chela lists `bg` too but sends only `command_reply`: never ask that child again.
        self.bg_supported = Some(false);
        self.background = None;
    }

    fn on_bg_stop_event(&mut self, v: &Value, out: &mut Vec<UiEvent>) {
        let id = s(v, "input_id");
        let Some(at) = self.bg_stops.iter().position(|frame| frame.id == id) else {
            return;
        };
        if self.bg_stops[at].got_event {
            return;
        }
        self.bg_stops[at].got_event = true;
        let target = self.bg_stops[at].target.clone();
        let code = match v["outcome"].as_str() {
            Some("stopping") => BackgroundStopCode::Stopping,
            Some("already_finished") => BackgroundStopCode::AlreadyFinished,
            Some("not_found") => BackgroundStopCode::NotFound,
            Some("unavailable") => BackgroundStopCode::Unavailable,
            _ => BackgroundStopCode::Unknown,
        };
        if code == BackgroundStopCode::Stopping
            && let Some(event) = self.mark_background_stopping(&target)
        {
            out.push(event);
        }
        out.extend(self.bg_stops[at].answers(code));
    }

    fn mark_background_stopping(&mut self, target: &BackgroundTarget) -> Option<UiEvent> {
        // A taken stop is remembered even when the list is absent, unavailable or lacks the item.
        self.bg_stopping_targets.insert(target.0.clone());
        let info = self.background.as_mut()?;
        let item = info
            .items
            .iter_mut()
            .find(|item| item.target.as_ref() == Some(target))?;
        if item.stopping == Some(true) {
            return None;
        }
        item.stopping = Some(true);
        let event = UiEvent::Background {
            state: info.state,
            items: info.items.clone(),
            queued: info.queued,
            omitted: info.omitted,
        };
        Some(event)
    }

    fn on_bg_stop_reply(&mut self, out: &mut Vec<UiEvent>) {
        let Some(frame) = self.bg_stops.pop_front() else {
            return;
        };
        if frame.got_event {
            return;
        }
        out.extend(frame.answers(BackgroundStopCode::Unknown));
    }

    fn on_bg_rejected(&mut self, id: &str, out: &mut Vec<UiEvent>) {
        let events = self.finish_bg_stop(id, BackgroundStopCode::Unknown);
        if !events.is_empty() {
            out.extend(events);
            return;
        }
        if self.bg_show.as_ref().is_some_and(|frame| frame.id == id) {
            self.bg_show = None;
        }
    }

    /// Record a `stop_background` request id; false when it was already seen (one answer per request).
    pub(crate) fn first_bg_request(&mut self, request: &str) -> bool {
        if self.bg_requests.iter().any(|seen| seen == request) {
            return false;
        }
        if self.bg_requests.len() >= 1024 {
            self.bg_requests.pop_front();
        }
        self.bg_requests.push_back(request.to_owned());
        true
    }

    /// Decide what to do with a `stop_background` request, remembering its id so it gets one answer.
    pub(crate) fn plan_background_stop(
        &mut self,
        request: &str,
        target: &BackgroundTarget,
    ) -> BackgroundStopPlan {
        if !self.first_bg_request(request) {
            return BackgroundStopPlan::Ignore;
        }
        // A stop for this target is already written and unanswered: join it, never write twice.
        if let Some(frame) = self
            .bg_stops
            .iter_mut()
            .find(|frame| !frame.got_event && &frame.target == target)
        {
            frame.extra.push(request.to_owned());
            return BackgroundStopPlan::Wait;
        }
        if self.bg_stopping_targets.contains(&target.0) {
            return BackgroundStopPlan::Answer(BackgroundStopCode::Stopping);
        }
        let Some(info) = self.background.as_ref() else {
            return BackgroundStopPlan::Answer(BackgroundStopCode::Unavailable);
        };
        if self.bg_supported != Some(true) || info.state == BackgroundState::Unavailable {
            return BackgroundStopPlan::Answer(BackgroundStopCode::Unavailable);
        }
        let Some(item) = info
            .items
            .iter()
            .find(|item| item.target.as_ref() == Some(target))
        else {
            return BackgroundStopPlan::Answer(BackgroundStopCode::NotFound);
        };
        if item.stopping == Some(true) {
            return BackgroundStopPlan::Answer(BackgroundStopCode::Stopping);
        }
        BackgroundStopPlan::Send
    }

    /// Record that a `bg_stop` command was written with `frame`.
    pub(crate) fn bg_stop_sent(
        &mut self,
        frame: String,
        request: String,
        target: BackgroundTarget,
    ) {
        self.bg_stops.push_back(BgStopFrame {
            id: frame,
            request,
            extra: Vec::new(),
            target,
            got_event: false,
        });
    }

    /// Settle one `bg_stop` frame that was not written (or rejected) as `code`.
    pub(crate) fn finish_bg_stop(&mut self, id: &str, code: BackgroundStopCode) -> Vec<UiEvent> {
        let Some(at) = self.bg_stops.iter().position(|frame| frame.id == id) else {
            return Vec::new();
        };
        let Some(frame) = self.bg_stops.remove(at) else {
            return Vec::new();
        };
        if frame.got_event {
            Vec::new()
        } else {
            frame.answers(code)
        }
    }

    /// Settle every outstanding stop as `code` and clear the list (process end, replacement, closing).
    pub(crate) fn finish_background(&mut self, code: BackgroundStopCode) -> Vec<UiEvent> {
        let out: Vec<UiEvent> = self
            .bg_stops
            .drain(..)
            .filter(|frame| !frame.got_event)
            .flat_map(|frame| frame.answers(code))
            .collect();
        self.bg_show = None;
        self.background = None;
        self.bg_supported = None;
        self.bg_stop_supported = false;
        self.bg_stopping_targets.clear();
        out
    }

    fn set_goal(&mut self, next: GoalInfo, out: &mut Vec<UiEvent>) {
        if self.goal.as_ref() == Some(&next) {
            return;
        }
        let event = UiEvent::Goal {
            state: next.state,
            text: next.text.clone(),
            saved: next.saved,
        };
        self.goal = Some(next);
        out.push(event);
    }

    fn on_goal_state(&mut self, v: &Value, out: &mut Vec<UiEvent>) {
        let id = v["input_id"].as_str().unwrap_or_default();
        let found = match self.goal_frames.iter_mut().find(|frame| frame.id == id) {
            Some(frame) => {
                frame.saw_state = true;
                true
            }
            None => false,
        };
        if !found {
            return;
        }
        self.goal_supported = Some(true);
        match v["state"].as_str() {
            Some("none") => self.set_goal(
                GoalInfo {
                    state: GoalState::None,
                    text: None,
                    saved: None,
                },
                out,
            ),
            Some("set") => {
                if let Some(text) = v["text"].as_str() {
                    self.set_goal(
                        GoalInfo {
                            state: GoalState::Set,
                            text: Some(GoalText(text.to_owned())),
                            saved: Some(v["saved"].as_bool().unwrap_or(false)),
                        },
                        out,
                    );
                }
            }
            _ => {}
        }
    }

    fn on_goal_reply(&mut self, code: Option<&str>, out: &mut Vec<UiEvent>) {
        let Some(frame) = self.goal_frames.pop_front() else {
            return;
        };
        if !frame.saw_state && self.goal_supported != Some(true) {
            // An older chela lists `goal` too but never sends `goal_state`: offer nothing more.
            self.goal_supported = Some(false);
            self.goal = None;
            if let GoalFrameKind::Change { request } = frame.kind {
                out.push(UiEvent::GoalResult {
                    request,
                    code: GoalResultCode::Unknown,
                });
            }
            return;
        }
        if frame.saw_state {
            self.goal_supported = Some(true);
        }
        if let GoalFrameKind::Change { request } = frame.kind {
            let code = match code {
                Some("ok") => GoalResultCode::Done,
                Some("refused") => GoalResultCode::Refused,
                Some("failed") => GoalResultCode::Failed,
                _ => GoalResultCode::Unknown,
            };
            out.push(UiEvent::GoalResult { request, code });
        }
    }

    fn on_goal_rejected(&mut self, id: &str, reason: Option<&str>, out: &mut Vec<UiEvent>) {
        let Some(at) = self.goal_frames.iter().position(|frame| frame.id == id) else {
            return;
        };
        let Some(frame) = self.goal_frames.remove(at) else {
            return;
        };
        if let GoalFrameKind::Change { request } = frame.kind {
            let code = if reason == Some("queue_full") {
                GoalResultCode::Busy
            } else {
                GoalResultCode::Failed
            };
            out.push(UiEvent::GoalResult { request, code });
        }
    }

    pub(crate) fn finish_compact(&mut self, code: CompactCode) -> Option<UiEvent> {
        let compact = self.compact.take()?;
        // Both counts travel together, only for success and within the page's exact integer range.
        const MAX_PAGE_INTEGER: u64 = (1 << 53) - 1;
        let (before, after) = compact
            .before
            .zip(compact.after)
            .filter(|&(before, after)| {
                code == CompactCode::Done && before <= MAX_PAGE_INTEGER && after <= MAX_PAGE_INTEGER
            })
            .map_or((None, None), |(before, after)| (Some(before), Some(after)));
        Some(UiEvent::CompactResult {
            request: compact.request,
            code,
            before,
            after,
        })
    }

    /// The task was started with Allow all.
    pub fn set_allow_all(&mut self, allow_all: bool) {
        self.allow_all = allow_all;
    }

    /// Keeps `step` for a socket that attaches mid-turn, dropping the oldest at the cap (counted in `earlier`).
    /// A `set_model` was written to chela: it is pending until chela answers it.
    pub fn switch_sent(&mut self, request: String, model: String) {
        // chela's queue is far smaller; this only bounds frames it never answers.
        if self.switches.len() >= MAX_PENDING_SWITCHES {
            self.switches.remove(0);
        }
        self.switches
            .push(crate::protocol::PendingSwitch { request, model });
    }

    /// The answer to the frame `id` (`bridge-model-<n>-<request>`), if this bridge sent it.
    fn switch_answered(
        &mut self,
        id: &str,
        code: ModelSwitchCode,
        advertised: Option<bool>,
    ) -> Option<UiEvent> {
        let (_, request) = id.strip_prefix(MODEL_FRAME_PREFIX)?.split_once('-')?;
        let settled = self.switches.iter().any(|s| s.request == request);
        self.switches.retain(|s| s.request != request);
        let pictures = if settled
            && self.prompt_files
            && matches!(
                code,
                ModelSwitchCode::Switched | ModelSwitchCode::AlreadyActive
            ) {
            self.set_pictures(true, advertised);
            self.picture_capability()
        } else {
            None
        };
        Some(UiEvent::ModelSwitchResult {
            code,
            request: request.to_owned(),
            pictures,
        })
    }

    fn record_step(&mut self, step: crate::turn_view::StepView) {
        self.phase = None;
        if self.steps.len() >= crate::turn_view::MAX_STEPS {
            let gone = self.steps.remove(0);
            self.earlier.0 = self.earlier.0.saturating_add(1);
            if matches!(gone.done, Some((false, _, _))) {
                self.earlier.1 = self.earlier.1.saturating_add(1);
            }
        }
        self.steps.push(step);
    }

    /// The step "Loaded skill: name" of the running turn: a finished step of kind `skill` named
    /// [`SKILL_LOADED_STEP`]. `name` already passed the skill-name check.
    fn skill_step(&mut self, name: String, out: &mut Vec<UiEvent>) {
        self.next_skill_step = self.next_skill_step.saturating_add(1);
        let id = format!("{SKILL_LOADED_STEP}-{}", self.next_skill_step);
        let detail = ToolDetail {
            kind: ToolKind::Skill,
            subject: Some(name),
            count: None,
            added: None,
            removed: None,
        };
        self.record_step(crate::turn_view::StepView {
            id: id.clone(),
            name: SKILL_LOADED_STEP.to_owned(),
            detail: detail.clone(),
            command: None,
            output: Vec::new(),
            done: Some((true, "ok".to_owned(), None)),
        });
        out.push(UiEvent::ToolStarted {
            id: id.clone(),
            name: SKILL_LOADED_STEP.to_owned(),
            detail,
            command: None,
        });
        out.push(UiEvent::ToolFinished {
            id,
            ok: true,
            code: "ok".to_owned(),
            exit: None,
        });
    }

    fn forget_agent_calls(&mut self) {
        self.agent_calls.clear();
        self.agent_results.clear();
        self.progress_sent.clear();
    }

    fn on_tool_progress(&mut self, v: &Value) -> Option<UiEvent> {
        let id = v["id"].as_str()?;
        if id.is_empty() || id.len() > MAX_CALL_ID {
            return None;
        }
        // Outside a turn there is no step, and a quiet tool never gets one.
        let step = self.steps.iter_mut().rev().find(|s| s.id == id)?;
        // The command classification also includes monitor_start; chela only streams bash.
        if step.done.is_some()
            || step.detail.kind != ToolKind::Command
            || !matches!(step.name.as_str(), "bash" | "mcp__chela__bash")
        {
            return None;
        }
        let mut lines = crate::tool_detail::output_lines(v["chunk"].as_str()?).peekable();
        lines.peek()?;
        step.output.extend(lines);
        let excess = step
            .output
            .len()
            .saturating_sub(crate::tool_detail::OUTPUT_LINES);
        step.output.drain(..excess);
        Some(UiEvent::ToolOutput {
            id: step.id.clone(),
            lines: step.output.clone(),
        })
    }

    fn finish_step(&mut self, id: &str, ok: bool, code: &str, exit: Option<u8>) {
        if let Some(step) = self.steps.iter_mut().rev().find(|s| s.id == id) {
            // The first outcome stands: chela follows a `policy_block` with an error result for the same call.
            if step.done.is_none() {
                step.done = Some((ok, code.to_owned(), exit));
            }
        } else if !ok {
            // A result for a step already dropped at the cap: a failure still counts.
            self.earlier.1 = self.earlier.1.saturating_add(1);
        }
    }

    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn pending_ids(&self) -> Vec<&str> {
        self.pending.keys().map(String::as_str).collect()
    }

    /// The card nonce of the approval pending for `id`, as sent in its `approval_asked`.
    pub fn nonce_of(&self, id: &str) -> Option<&str> {
        self.pending.get(id).map(|p| p.nonce.as_str())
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
    /// #251: the reply must carry the nonce of the card pending for `id` (fail closed with
    /// `StaleApproval`, leaving it pending), and a repeated id is refused: the bridge cannot know
    /// which action an answer would apply to.
    pub fn reply(&mut self, id: &str, nonce: &str, decision: &str) -> Result<Value, ReplyError> {
        if self.gone {
            return Err(ReplyError::UnknownApproval);
        }
        if self.repeated.contains(id) {
            return Err(ReplyError::DuplicateApproval);
        }
        let Some(pending) = self.pending.get(id) else {
            return Err(ReplyError::UnknownApproval);
        };
        if !same_nonce(&pending.nonce, nonce) {
            return Err(ReplyError::StaleApproval);
        }
        let wire = match decision {
            "once" => "allow",
            "always" => "allow_session",
            "reject" => "deny",
            _ => return Err(ReplyError::BadDecision),
        };
        let hash = self.pending.remove(id).map(|p| p.hash).unwrap_or_default();
        Ok(json!({"request_id":id,"action_hash":hash,"decision":wire}))
    }

    /// The write that carried `body` failed, so chela is still waiting on this approval:
    /// put it back (answerable again, with its recorded hash and the same card nonce) and drop
    /// the frame's entry.
    pub fn restore(&mut self, frame: &str, id: &str, nonce: &str, body: &Value) {
        self.answered.remove(frame);
        self.ended.remove(frame);
        // Never overwrites (#251): an id that is open again or was repeated stays as it is.
        if !self.gone
            && !self.repeated.contains(id)
            && !self.pending.contains_key(id)
            && let Some(hash) = body["action_hash"].as_str()
        {
            let pending = Pending {
                hash: hash.into(),
                nonce: nonce.into(),
            };
            self.pending.insert(id.into(), pending);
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
        self.helpers.clear();
        self.forget_agent_calls();
        self.pending_skill = None;
        self.switches.clear();
        self.active = false;
        self.steps.clear();
        self.phase = None;
        self.commands_blocked = false;
        self.gone = true;
        out.extend(self.finish_compact(CompactCode::Unknown));
        out.extend(self.return_steer());
        out.extend(self.finish_goal_change(GoalResultCode::Unknown));
        self.goal_frames.clear();
        out.extend(self.finish_background(BackgroundStopCode::Unknown));
        out.push(UiEvent::AgentStopped { reason });
        out
    }

    pub fn on_event(&mut self, v: &Value) -> Vec<UiEvent> {
        self.on_journaled_event(v, None)
    }

    pub(crate) fn on_journaled_event(
        &mut self,
        v: &Value,
        journal: Option<&crate::journal::Journal>,
    ) -> Vec<UiEvent> {
        let mut out = Vec::new();
        let kind = v["type"].as_str().unwrap_or_default();
        if self.gone && kind != "process_end" {
            return out; // I-L: nothing after agent_stopped
        }
        match kind {
            "task_start" | "turn_start" if !self.active => {
                self.active = true;
                self.reply += 1;
                self.reply_stopped = false;
                self.phase = None;
                self.steps.clear();
                self.quiet_ids.clear();
                self.earlier = (0, 0);
                self.commands_blocked = false;
                self.forget_agent_calls();
                out.push(UiEvent::TurnStarted);
                if let Some(name) = self.pending_skill.take() {
                    self.skill_step(name, &mut out);
                }
            }
            "task_start" | "turn_start" => {}
            // chela#65: a framed prompt's `skill` was resolved. Only the name crosses, and only a plain one
            // (the same check as the Skills list); chela's own text never does.
            "skill_loaded" => {
                if let Some(name) = v["name"]
                    .as_str()
                    .filter(|n| crate::start_lists::name_ok(n))
                {
                    if self.active {
                        self.skill_step(name.to_owned(), &mut out);
                    } else {
                        self.pending_skill = Some(name.to_owned());
                    }
                }
            }
            "thinking" => out.push(UiEvent::Thinking { text: s(v, "text") }),
            "message" => {
                self.phase = None;
                out.push(UiEvent::Text { text: s(v, "text") });
            }
            // #467: a preview of the reply being written; only inside a turn.
            "message_delta" if self.active => {
                self.phase = None;
                out.push(UiEvent::TextDelta { text: s(v, "text") });
            }
            "message_delta_reset" if self.active => out.push(UiEvent::TextDeltaReset),
            "message_delta" | "message_delta_reset" => {}
            // chela's validated phase report (`report_phase`, bare or `mcp__chela__`-prefixed, #481): only a
            // closed value crosses, never chela's text. Outside a turn it is not shown.
            "phase_change" if self.active => {
                if let Some(to) = v["to"].as_str() {
                    let phase = crate::tool_detail::phase(to);
                    self.phase = Some(phase);
                    out.push(UiEvent::TurnPhase { phase });
                }
            }
            "phase_change" => {}
            "model_switch" => {
                // A model change is not proof the new model can take pictures. Wait for its result.
                self.pictures = None;
                let model = crate::models::shown(v["to"].as_str().unwrap_or_default());
                if !model.is_empty() {
                    let provider = crate::models::Provider::for_id(&model);
                    self.model = Some((model.clone(), provider));
                    out.push(UiEvent::ModelSwitched { model, provider });
                }
            }
            "tool_call" => {
                let (id, name) = (s(v, "id"), s(v, "name"));
                let input = v["input"].as_str().unwrap_or_default();
                self.changes.on_call(&id, &name, input);
                if crate::tool_detail::quiet(&name) {
                    // #476: chela's bookkeeping is neither shown nor counted.
                    if self.quiet_ids.len() < 4 * crate::turn_view::MAX_STEPS {
                        self.quiet_ids.insert(id);
                    }
                    // The page drops reply deltas after the authoritative text until the next tool
                    // call; a hidden call still opens the next segment of the reply.
                    self.phase = None;
                    out.push(UiEvent::ReplyContinues);
                    return out;
                }
                // #467: only a bounded display summary of the input crosses, never the input.
                let detail = crate::tool_detail::detail(&name, input);
                let command = crate::tool_detail::command_text(&name, input);
                // The model's own ask of a helper (description, prompt), kept in memory until the helper starts.
                if name == "agent"
                    && id.len() <= MAX_CALL_ID
                    && self.agent_calls.len() < MAX_OPEN_HELPERS
                {
                    self.agent_calls
                        .insert(id.clone(), AgentCall::from_input(input));
                }
                self.record_step(crate::turn_view::StepView {
                    id: id.clone(),
                    name: name.clone(),
                    detail: detail.clone(),
                    command: command.clone(),
                    output: Vec::new(),
                    done: None,
                });
                out.push(UiEvent::ToolStarted {
                    id,
                    name,
                    detail,
                    command,
                });
            }
            "tool_progress" => {
                if let Some(event) = self.on_tool_progress(v) {
                    out.push(event);
                }
            }
            "tool_result" => {
                let (id, ok) = (s(v, "id"), v["is_error"] != true);
                // Tracking is stricter than the UI's `ok`: only an explicit `false` lists a write.
                self.changes.on_result(&id, v["is_error"].as_bool());
                if self.quiet_ids.remove(&id) {
                    return out; // #476: bookkeeping, nothing to show
                }
                // A background call's result only acknowledges it: its text stays for the helper's start, which
                // may come after it (it goes with the turn). A refused call (`!ok`) never starts a helper: nothing to keep.
                if !ok || self.agent_calls.get(&id).is_none_or(|a| !a.background) {
                    self.agent_calls.remove(&id);
                }
                // A finished helper's answer is its `agent` call's result: only a result that did not fail
                // and is not a background call's acknowledgement.
                if let Some((helper, background)) = self.agent_results.remove(&id)
                    && ok
                    && !background
                    && let Some(text) =
                        crate::helper_text::answer(v["output"].as_str().unwrap_or_default())
                {
                    out.push(UiEvent::HelperAnswer { helper, text });
                }
                // #467: the result frame carries only a fixed code (#476: for a failed shell
                // command, the closed reason read from its output). Live progress is separate.
                // chela returns a shell command that exited nonzero as a normal result
                // (`is_error: false`) whose output names the exit, so a shell result is read
                // either way; any other tool fails only on `is_error`.
                let name = self
                    .steps
                    .iter()
                    .rev()
                    .find(|s| s.id == id)
                    .map_or("", |s| s.name.as_str());
                let output = v["output"].as_str().unwrap_or_default();
                // A shell result is a success only when a clean exit was parsed, a failure only when a
                // nonzero exit or a stop was; a result chela cut or this parser does not know is
                // `unknown` (not ok-marked, not failed).
                // chela#408: its typed `status` is read when it sent a usable one; an older chela's
                // result is read from its text, as before.
                let (ok, code, exit) =
                    match crate::tool_detail::result_outcome(name, output, !ok, v.get("status")) {
                        crate::tool_detail::Outcome::Clean => (true, "ok", None),
                        crate::tool_detail::Outcome::Failed(f) => (false, f.code(), f.exit()),
                        crate::tool_detail::Outcome::Unknown => (true, "unknown", None),
                    };
                self.finish_step(&id, ok, code, exit);
                out.push(UiEvent::ToolFinished {
                    id,
                    ok,
                    code: code.to_owned(),
                    exit,
                });
            }
            "policy_block" => {
                // Sticky for the rest of the turn: chela ends the turn with turn_error right after this
                // run-wide denial (captured in contract/fixtures/synthetic/commands_blocked.jsonl).
                if self.active && v["policy_id"] == crate::failure::BASH_CAPABILITY_POLICY {
                    self.commands_blocked = true;
                }
                // The outcome of a call comes only from its own id-carrying `tool_result` (and a block
                // that names its call). A block without an id is never attributed to a guessed call:
                // it marks no step, and the turn gets a fixed notice.
                let Some(id) = v["id"].as_str().map(str::to_owned) else {
                    if v["policy_id"] != crate::failure::BASH_CAPABILITY_POLICY {
                        out.push(UiEvent::Activity {
                            category: ActivityCategory::ActionBlocked,
                        });
                    }
                    return out;
                };
                self.changes.on_blocked(&id);
                // A denied bookkeeping call is still followed by its error result: the id stays
                // until that arrives (it is dropped there, or with the turn).
                if self.quiet_ids.contains(&id) {
                    return out;
                }
                // #21/#190: chela's policy reason is diagnostic text (it even suggests turning the
                // policy off), so only a fixed marker reaches the UI.
                self.finish_step(&id, false, "blocked", None);
                out.push(UiEvent::ToolFinished {
                    id,
                    ok: false,
                    code: "blocked".to_owned(),
                    exit: None,
                });
            }
            "approval_request" => self.on_approval(v, &mut out),
            "approval_cancelled" => self.on_cancelled(v, &mut out),
            // chela's one answer to an accepted `set_model`; only to a frame this bridge sent.
            "model_switch_result" => {
                let code = ModelSwitchCode::from_result(v["code"].as_str());
                out.extend(self.switch_answered(&s(v, "id"), code, v["pictures"].as_bool()));
            }
            "steer_applied" => {
                if self.steer.as_ref().is_some_and(|steer| {
                    v["input_ids"].as_array().is_some_and(|ids| {
                        ids.iter()
                            .any(|id| id.as_str() == Some(steer.frame.as_str()))
                    })
                }) {
                    out.extend(self.finish_steer(SteerCode::Applied, journal));
                }
            }
            "goal_state" => self.on_goal_state(v, &mut out),
            "bg_state" => self.on_bg_state(v, &mut out),
            "bg_stopped" => self.on_bg_stop_event(v, &mut out),
            "input_ack"
                if v["input_id"].as_str().is_some_and(|id| {
                    id.starts_with(BG_FRAME_PREFIX) || id.starts_with(BG_STOP_FRAME_PREFIX)
                }) =>
            {
                if v["status"] != "accepted" {
                    self.on_bg_rejected(&s(v, "input_id"), &mut out);
                }
            }
            "input_ack"
                if v["input_id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with(GOAL_FRAME_PREFIX)) =>
            {
                if v["status"] != "accepted" {
                    self.on_goal_rejected(&s(v, "input_id"), v["reason"].as_str(), &mut out);
                }
            }
            "input_ack"
                if v["input_id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with(STEER_FRAME_PREFIX)) =>
            {
                if v["status"] == "rejected"
                    && self
                        .steer
                        .as_ref()
                        .is_some_and(|steer| v["input_id"].as_str() == Some(steer.frame.as_str()))
                {
                    out.extend(self.return_steer());
                }
            }
            "input_ack" if s(v, "input_id").starts_with(COMPACT_FRAME_PREFIX) => {
                if v["status"] == "rejected"
                    && self.compact.as_ref().is_some_and(|compact| {
                        v["input_id"].as_str() == Some(compact.frame.as_str())
                    })
                {
                    let code = if v["reason"] == "queue_full" {
                        CompactCode::Busy
                    } else {
                        CompactCode::Failed
                    };
                    out.extend(self.finish_compact(code));
                }
            }
            "compact" => {
                if !self.active
                    && let Some(compact) = self.compact.as_mut()
                {
                    compact.before = v["before_tokens"].as_u64();
                    compact.after = v["after_tokens"].as_u64();
                }
            }
            "command_reply" => {
                if v["command"] == "compact" && self.compacting() {
                    let code = match v["code"].as_str() {
                        Some("ok") => CompactCode::Done,
                        Some("nothing_to_compact") => CompactCode::Nothing,
                        Some("blocked") => CompactCode::Blocked,
                        Some("interrupted") => CompactCode::Interrupted,
                        Some("failed") => CompactCode::Failed,
                        _ => CompactCode::Unknown,
                    };
                    out.extend(self.finish_compact(code));
                } else if v["command"] == "goal" {
                    self.on_goal_reply(v["code"].as_str(), &mut out);
                } else if v["command"] == "bg" {
                    self.on_bg_reply();
                } else if v["command"] == "bg_stop" {
                    self.on_bg_stop_reply(&mut out);
                }
            }
            "compact_notice" => {}
            "input_ack" if s(v, "input_id").starts_with(MODEL_FRAME_PREFIX) => {
                // Accepted: the result follows at the turn boundary.
                if v["status"] != "accepted" {
                    let code = if v["reason"] == "queue_full" {
                        ModelSwitchCode::QueueFull
                    } else {
                        ModelSwitchCode::Refused
                    };
                    out.extend(self.switch_answered(&s(v, "input_id"), code, None));
                }
            }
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
                self.helpers.clear(); // the UI marks a helper still running as stopped
                self.forget_agent_calls();
                self.pending_skill = None;
                self.active = false;
                self.steps.clear();
                self.phase = None;
                self.commands_blocked = false;
                out.push(UiEvent::TurnEnded {
                    stop_reason: stop_reason(v["stop_reason"].as_str()),
                });
                out.extend(self.return_steer());
            }
            "input_rejected" => out.push(UiEvent::Error {
                code: "input_rejected".into(),
                id: None,
            }),
            // #184: a failed turn gets one fixed reason; the message itself never leaves the bridge.
            "error" if v["fatal"] == false && v["code"] == "turn_error" && self.active => {
                let blocked = std::mem::take(&mut self.commands_blocked)
                    .then_some(crate::failure::BASH_CAPABILITY_POLICY);
                let message = v["message"].as_str().unwrap_or_default();
                // chela's own fixed failure word (chela#1299: top-level `kind` on the error event): only ever
                // compared against fixed lists, never kept or logged. Nothing else is read for the class.
                let class_kind = v["kind"].as_str();
                let reason = crate::failure::classify_turn(blocked, class_kind, message);
                let class = crate::failure::detail_class(class_kind, message);
                crate::failure::log_failure(reason, class); // fixed words only, never the message
                // The generic cards say nothing specific: they carry the class so the person can tell us.
                let detail = matches!(
                    reason,
                    crate::protocol::TurnFailureReason::Unknown
                        | crate::protocol::TurnFailureReason::ClaudeCodeFailed
                )
                .then_some(class);
                out.push(UiEvent::TurnFailed { reason, detail });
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
            // chela#65: the prompt's skill was refused before any event, so no turn runs for it. Only the fixed code
            // crosses (the UI knows which message it sent); chela's message names the skill and never leaves here.
            "error"
                if v["fatal"] == false
                    && v["code"]
                        .as_str()
                        .is_some_and(|c| codes::SKILL_REFUSALS.contains(&c)) =>
            {
                self.pending_skill = None;
                out.push(UiEvent::Error {
                    code: codes::error_code(v["code"].as_str()).to_owned(),
                    id: None,
                });
            }
            // #476: notes addressed to the model, or transient provider diagnostics: nothing the
            // person can act on, and a real failure still arrives as turn_error. Only the fixed
            // code is logged, at debug level.
            "error" if v["fatal"] == false && is_quiet_note(v["code"].as_str()) => {
                tracing::debug!(
                    code = codes::error_code(v["code"].as_str()),
                    "chela note not shown"
                );
            }
            // Sent only for an explicit `--policy allow-all`; an Allow all task asked for it.
            "error" if v["fatal"] == false && v["code"] == "policy_waived" && self.allow_all => {
                tracing::debug!("chela note not shown");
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
                self.helpers.clear();
                self.forget_agent_calls();
                self.pending_skill = None;
                self.active = false;
                self.steps.clear();
                self.phase = None;
                self.commands_blocked = false;
                // A fixed code only: the UI may show it (#200).
                out.push(UiEvent::Error {
                    code: codes::error_code(v["code"].as_str()).to_owned(),
                    id: None,
                });
                if was_active {
                    out.push(UiEvent::TurnEnded {
                        stop_reason: "error".into(),
                    });
                }
                out.extend(self.return_steer());
            }
            "process_end" if !self.gone => {
                out.extend(self.stop(StopReason::of_process_end(v["reason"].as_str())));
            }
            "process_end" => {} // idempotent after the first stop (I-L: exactly one agent_stopped)
            "subagent_start" => self.on_helper_start(v, &mut out),
            "subagent_end" => self.on_helper_end(v, &mut out),
            "subagent_progress" => self.on_helper_progress(v, &mut out),
            "provider_usage" => {} // accounted for by the task's reader, not the turn view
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

    /// A helper started. Only its kind (from a fixed list) and a syntax-checked model id cross; the
    /// raw `subagent_type`, `child_agent_id` and the call id never do (#21). A start without a usable
    /// call id, outside a turn, a repeat of an open one, or one past the bound is ignored.
    fn on_helper_start(&mut self, v: &Value, out: &mut Vec<UiEvent>) {
        let Some(call) = v["call_id"].as_str() else {
            return;
        };
        if !self.active
            || call.is_empty()
            || call.len() > MAX_CALL_ID
            || self.helpers.contains_key(call)
            || self.helpers.len() >= MAX_OPEN_HELPERS
        {
            return;
        }
        let helper = self.next_helper;
        self.next_helper = self.next_helper.saturating_add(1);
        self.helpers.insert(call.to_owned(), helper);
        let kind = helper_kind(&v["subagent_type"]);
        // Joined to its `agent` tool step by chela's call id (the tool call's own id, already sent in
        // `tool_started`); a start with no such call (a fork) has no step.
        // A fan-out member's call id is its call's id plus `#<item>`: the page gets neither a card nor text
        // for it (the call's result is one summary of all items, not an answer of this helper).
        let asked = self.agent_calls.remove(call);
        let step = asked.is_some().then(|| call.to_owned());
        let background = asked.as_ref().is_some_and(|a| a.background);
        if step.is_some() {
            self.agent_results
                .insert(call.to_owned(), (helper, background));
        }
        // A custom name only when it is exactly a name chela itself listed.
        let agent = (kind == HelperKind::Custom)
            .then(|| v["subagent_type"].as_str())
            .flatten()
            .filter(|n| self.agent_names.iter().any(|known| known == n))
            .map(AgentName::new);
        let asked = asked.unwrap_or_default();
        out.push(UiEvent::HelperStarted {
            helper,
            kind,
            model: crate::models::shown(v["model"].as_str().unwrap_or_default()),
            step,
            agent,
            background: background.then_some(true),
            description: asked.description,
            prompt: asked.prompt,
        });
        out.push(UiEvent::Activity {
            category: ActivityCategory::HelperStarted,
        });
    }

    /// A running helper's counts. An unknown or ended call id, a report outside a turn, one without
    /// a tool count and one identical to the last sent is ignored; chela's own rate is at most one per
    /// 2 s. Only the count (clamped), a fixed tool kind and the elapsed seconds cross.
    fn on_helper_progress(&mut self, v: &Value, out: &mut Vec<UiEvent>) {
        let Some(&helper) = v["call_id"].as_str().and_then(|c| self.helpers.get(c)) else {
            return;
        };
        let Some(tools) = v["tools"].as_u64() else {
            return;
        };
        let tools = u16::try_from(tools.min(u64::from(crate::lifecycle::MAX_COUNT)))
            .unwrap_or(crate::lifecycle::MAX_COUNT);
        let last = helper_tool(&v["last_tool_kind"]);
        let elapsed_secs = v["elapsed_secs"]
            .as_f64()
            .filter(|d| d.is_finite() && *d >= 0.0);
        let whole = elapsed_secs.map_or(0, |d| d as u64);
        if self.progress_sent.get(&helper) == Some(&(tools, last, whole)) {
            return;
        }
        self.progress_sent.insert(helper, (tools, last, whole));
        out.push(UiEvent::HelperProgress {
            helper,
            tools,
            last,
            elapsed_secs,
        });
    }

    /// A helper ended. An unknown or already-ended call id is ignored, never echoed. The cost and
    /// the child log path are never read.
    fn on_helper_end(&mut self, v: &Value, out: &mut Vec<UiEvent>) {
        let Some(helper) = v["call_id"].as_str().and_then(|c| self.helpers.remove(c)) else {
            return;
        };
        self.progress_sent.remove(&helper);
        let duration_secs = v["duration_secs"]
            .as_f64()
            .filter(|d| d.is_finite() && *d >= 0.0);
        out.push(UiEvent::HelperEnded {
            helper,
            status: helper_status(&v["status"]),
            duration_secs,
        });
        out.push(UiEvent::Activity {
            category: ActivityCategory::HelperFinished,
        });
    }

    fn on_approval(&mut self, v: &Value, out: &mut Vec<UiEvent>) {
        let (id, hash) = (s(v, "id"), s(v, "action_hash"));
        if id.trim().is_empty() {
            // chela cannot be answered without an id, so there is nothing to deny.
            tracing::warn!("approval_request without an id dropped");
            out.push(UiEvent::Error {
                code: "malformed_approval".into(),
                id: None,
            });
        } else if !valid_approval_id(&id) {
            // #200: an id that is not a short token is never shown or logged; chela gets its denial.
            self.auto_deny(id, hash, "malformed_approval", out);
        } else if self.seen.contains(&id) {
            // #251: any id seen before in this session, settled or not, is burned. Checked before
            // anything else about the request, so even an unreadable repeat cancels an open one.
            self.refuse_duplicate(id, hash, out);
        } else if self.seen.len() >= MAX_APPROVAL_IDS {
            // #251: never evict a burned id; past the bound every new approval is denied.
            self.auto_deny(id, hash, "approval_limit", out);
        } else if hash.trim().is_empty() {
            self.seen.insert(id.clone());
            self.auto_deny(id, hash, "malformed_approval", out);
        } else if let Some(action) = shown(v, "action_display", "action") {
            self.seen.insert(id.clone());
            let Some(nonce) = card_nonce() else {
                // No card can be bound to its reply: fail closed.
                self.auto_deny(id, hash, "approval_unavailable", out);
                return;
            };
            let reason = shown(v, "reason_display", "reason").unwrap_or_default();
            let card = Pending {
                hash,
                nonce: nonce.clone(),
            };
            self.pending.insert(id.clone(), card);
            out.push(UiEvent::ApprovalAsked {
                id,
                nonce,
                tool: s(v, "tool"),
                action: action.into(),
                action_masked: masked(v, "action_display"),
                reason: reason.into(),
            });
        } else {
            self.seen.insert(id.clone());
            // B9: never show a blank card; deny with the hash chela sent.
            self.auto_deny(id, hash, "no_readable_action", out);
        }
    }

    /// chela#1192: chela withdrew an open request (it was interrupted, timed out or had no
    /// human) and will act on no answer to it. The pending entry is dropped, so the bridge stops
    /// reporting a wait and any later reply is refused (`unknown_approval`); the id stays in
    /// `seen`, so it is burned for the session like every other. The UI gets one
    /// `approval_resolved` with the fixed [`APPROVAL_CANCELLED`] code, never chela's reason
    /// (#21). Nothing is sent to chela. An id that is not pending (unknown, already answered or
    /// already settled) is ignored: an in-flight answer is still resolved by its ack.
    fn on_cancelled(&mut self, v: &Value, out: &mut Vec<UiEvent>) {
        let Some(id) = v["id"].as_str() else {
            tracing::debug!("approval_cancelled without an id ignored");
            return;
        };
        if self.pending.remove(id).is_none() {
            // A fixed message only, never chela's id (#200).
            tracing::debug!("approval_cancelled for no open request ignored");
            return;
        }
        tracing::info!(code = APPROVAL_CANCELLED, "chela withdrew an open approval");
        out.push(UiEvent::ApprovalResolved {
            id: id.to_owned(),
            decision: "reject".into(),
            error: Some(APPROVAL_CANCELLED.to_owned()),
        });
    }

    /// #251: chela used an approval id it had used before in this session. Recording the new
    /// hash would let an Allow given for the action on screen (or a late click on an older card)
    /// approve this unseen one, so nothing is overwritten and nothing of the repeat is shown: the
    /// repeat is denied with its own hash, an open request with that id is taken out of
    /// `pending` and denied with its recorded hash (chela keeps one request per id, so one of
    /// the two denials reaches it), and the id is never answerable again in this session. The
    /// UI gets one `approval_auto_denied` with the fixed code, which drops its card for that id.
    fn refuse_duplicate(&mut self, id: String, hash: String, out: &mut Vec<UiEvent>) {
        // The fixed message and code only, never chela's id or text (#21, #200).
        tracing::warn!(code = DUPLICATE_APPROVAL, "refused a repeated approval id");
        self.repeated.insert(id.clone());
        if let Some(first) = self.pending.remove(&id) {
            self.deny(id.clone(), first.hash);
        }
        self.auto_deny(id, hash, DUPLICATE_APPROVAL, out);
    }

    /// Queue a denial for chela, counted and logged by a bridge counter only (#200).
    fn deny(&mut self, id: String, hash: String) {
        self.auto_denied += 1;
        self.auto_denials
            .push(json!({"request_id":id,"action_hash":hash,"decision":"deny"}));
    }

    fn auto_deny(&mut self, id: String, hash: String, code: &str, out: &mut Vec<UiEvent>) {
        let shown = shown_id(&id);
        self.deny(id, hash);
        // A bridge counter and the fixed code, never chela's id (#200).
        tracing::warn!(
            count = self.auto_denied,
            code,
            "auto-denied an approval request"
        );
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

    /// #467 T-B3: the tool input reaches the UI only as a bounded `detail.subject`; the raw input
    /// text and the detail never reach a log line.
    #[test]
    fn tool_input_crosses_only_as_detail_and_is_never_logged() {
        const MARKER: &str = "ac21_marker";
        let mut s = Session::default();
        let (out, logged) = crate::lifecycle::warnings::during(|| {
            feed(
                &mut s,
                &[
                    json!({"type":"turn_start"}),
                    json!({"type":"message_delta","text":MARKER}),
                    json!({"type":"tool_call","id":"t1","name":"read_file",
                           "input":json!({"path":MARKER,"extra":MARKER}).to_string()}),
                ],
            )
        });
        assert!(logged.iter().all(|l| !l.contains(MARKER)), "{logged:?}");
        let started = out
            .iter()
            .find(|e| matches!(e, UiEvent::ToolStarted { .. }))
            .unwrap();
        assert_eq!(
            serde_json::to_string(started).unwrap(),
            format!(
                r#"{{"type":"tool_started","id":"t1","name":"read_file","detail":{{"kind":"read","subject":"{MARKER}"}}}}"#
            )
        );
    }

    /// #467 T-B5: deltas outside a turn are ignored; a model switch with a bad id is dropped.
    /// #467 / rule #21: secrets in a tool's input or output reach no log line.
    #[test]
    fn tool_secrets_are_never_logged() {
        let (_, logged) = crate::lifecycle::warnings::during(|| {
            let mut s = Session::default();
            feed(
                &mut s,
                &[
                    json!({"type":"turn_start"}),
                    json!({"type":"tool_call","id":"a","name":"bash","input":"{\"command\":\"tool password=hunter2\"}"}),
                    json!({"type":"tool_result","id":"a","output":"sk-test-SECRET","is_error":true}),
                    json!({"type":"tool_call","id":"b","name":"grep_search","input":"{\"pattern\":\"hunter2\"}"}),
                    json!({"type":"tool_result","id":"b","output":"file-body-line","is_error":false}),
                    json!({"type":"policy_block","id":"b","reason":"sk-test-SECRET"}),
                ],
            );
            s.view().replay()
        });
        for secret in ["hunter2", "sk-test-SECRET", "file-body-line"] {
            assert!(logged.iter().all(|l| !l.contains(secret)), "{logged:?}");
        }
    }

    /// #467: steps dropped at the cap, and a failure that arrives for one, stay in the totals the replay carries.
    #[test]
    fn dropped_steps_and_late_failures_count_in_the_replay_totals() {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        let over = crate::turn_view::MAX_STEPS as u32 + 3;
        for i in 0..over {
            s.on_event(
                &json!({"type":"tool_call","id":format!("t{i}"),"name":"bash","input":"{}"}),
            );
            if i < 2 {
                s.on_event(
                    &json!({"type":"tool_result","id":format!("t{i}"),"output":"","is_error":true}),
                );
            }
        }
        // t2 was dropped while running: its failure arrives later and still counts.
        s.on_event(&json!({"type":"tool_result","id":"t2","output":"","is_error":true}));
        let replay = s.view().replay();
        assert_eq!(
            replay[1],
            UiEvent::EarlierSteps {
                steps: 3,
                failed: 3
            },
            "{:?}",
            &replay[..2]
        );
    }

    /// #467: a socket attaching mid-turn is told the turn, its steps so far (with fixed results) and the model.
    #[test]
    fn the_view_replays_a_running_turn() {
        let mut s = Session::default();
        assert!(s.view().replay().is_empty());
        feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                json!({"type":"tool_call","id":"a","name":"read_file","input":"{\"path\":\"/x/n.md\"}"}),
                json!({"type":"tool_result","id":"a","output":"body","is_error":false}),
                json!({"type":"tool_call","id":"b","name":"grep_search","input":"{\"pattern\":\"p\"}"}),
                json!({"type":"model_switch","to":"gpt-6.2"}),
            ],
        );
        let v = s.view();
        assert_eq!(v.model.as_ref().map(|m| m.0.as_str()), Some("gpt-6.2"));
        let replay = v.replay();
        assert_eq!(replay.len(), 4, "{replay:?}");
        assert_eq!(replay[0], UiEvent::TurnStarted);
        assert!(matches!(&replay[2], UiEvent::ToolFinished { ok: true, code, .. } if code == "ok"));
        feed(&mut s, &[json!({"type":"turn_end","stop_reason":"done"})]);
        assert!(s.view().replay().is_empty(), "no turn is running");
        assert!(s.view().model.is_some(), "the model stays");
    }

    /// Every `model_switch_result` code and every refused `set_model` frame becomes one of the
    /// fixed codes; one this bridge does not know is `unknown`, never passed through.
    #[test]
    fn set_model_answers_map_to_fixed_codes() {
        use ModelSwitchCode::*;
        let id = format!("{MODEL_FRAME_PREFIX}1-r1");
        let mut s = Session::default();
        for (code, want) in [
            ("switched", Switched),
            ("already_active", AlreadyActive),
            ("invalid_model", InvalidModel),
            ("restart_required", RestartRequired),
            ("sign_in_required", SignInRequired),
            ("build_failed", BuildFailed),
            ("something_new", Unknown),
        ] {
            assert_eq!(
                feed(
                    &mut s,
                    &[json!({"type":"model_switch_result","id":id,"code":code})]
                ),
                [UiEvent::ModelSwitchResult {
                    code: want,
                    request: "r1".into(),
                    pictures: None,
                }],
                "{code}"
            );
        }
        let ack = |status: &str, reason: &str| json!({"type":"input_ack","input_id":id,"status":status,"reason":reason});
        assert!(feed(&mut s, &[ack("accepted", "")]).is_empty());
        for (reason, want) in [
            ("queue_full", QueueFull),
            ("not_permitted", Refused),
            ("malformed", Refused),
            ("something_new", Refused),
        ] {
            assert_eq!(
                feed(&mut s, &[ack("rejected", reason)]),
                [UiEvent::ModelSwitchResult {
                    code: want,
                    request: "r1".into(),
                    pictures: None,
                }],
                "{reason}"
            );
        }
        // Not an answer to a frame of this bridge.
        assert!(
            feed(
                &mut s,
                &[json!({"type":"model_switch_result","id":"other","code":"switched"})]
            )
            .is_empty()
        );
        assert!(s.view().model.is_none(), "a result alone changes no model");
    }

    #[test]
    fn pictures_follow_only_the_current_child_and_successful_switches() {
        let mut s = Session::default();
        s.set_pictures(false, Some(true));
        assert_eq!(s.picture_capability(), None);
        s.set_pictures(true, Some(true));
        assert_eq!(s.picture_capability(), Some(true));
        let reply = |id, code, pictures| json!({"type":"model_switch_result","id":id,"code":code,"pictures":pictures});
        s.switch_sent("r1".into(), "text-only".into());
        let browser = s.on_event(&reply("bridge-model-1-r1", "build_failed", json!(false)));
        assert!(matches!(
            browser.as_slice(),
            [UiEvent::ModelSwitchResult { pictures: None, .. }]
        ));
        assert_eq!(
            s.picture_capability(),
            Some(true),
            "a refusal does not change the current model"
        );

        s.switch_sent("r2".into(), "text-only".into());
        s.on_event(&json!({"type":"model_switch","to":"text-only"}));
        assert_eq!(
            s.picture_capability(),
            None,
            "never carry the previous model's pictures into a switch"
        );
        let browser = s.on_event(&reply("bridge-model-2-r2", "switched", json!("true")));
        assert!(matches!(
            browser.as_slice(),
            [UiEvent::ModelSwitchResult { pictures: None, .. }]
        ));
        s.on_event(&reply("bridge-model-2-r2", "switched", json!(true)));
        assert_eq!(
            s.picture_capability(),
            None,
            "a duplicate cannot re-enable pictures"
        );

        s.switch_sent("r3".into(), "image-model".into());
        s.on_event(&json!({"type":"model_switch","to":"image-model"}));
        let browser = s.on_event(&reply("bridge-model-3-r3", "switched", json!(true)));
        assert!(matches!(
            browser.as_slice(),
            [UiEvent::ModelSwitchResult {
                pictures: Some(true),
                ..
            }]
        ));
        assert_eq!(s.view().pictures, Some(true));
        s.new_process(false);
        assert_eq!(
            s.picture_capability(),
            None,
            "a replacement must prove its capabilities again"
        );
    }

    /// A result names the request it answers, by the id in its frame, never by position; an
    /// answered request is no longer pending, the others still are.
    #[test]
    fn a_result_answers_the_request_its_id_names() {
        let mut s = Session::default();
        s.switch_sent("aa".into(), "m-a".into());
        s.switch_sent("bb".into(), "m-b".into());
        s.switch_sent("cc".into(), "m-c".into());
        let pending = |s: &Session| {
            let view = s.view();
            view.switches
                .into_iter()
                .map(|p| p.request)
                .collect::<Vec<_>>()
        };
        assert_eq!(pending(&s), ["aa", "bb", "cc"]);
        // The newest is refused first: the two older ones are not blamed for it.
        let refused = json!({"type":"input_ack","input_id":format!("{MODEL_FRAME_PREFIX}3-cc"),
            "status":"rejected","reason":"queue_full"});
        assert_eq!(
            feed(&mut s, &[refused]),
            [UiEvent::ModelSwitchResult {
                code: ModelSwitchCode::QueueFull,
                request: "cc".into(),
                pictures: None,
            }]
        );
        assert_eq!(pending(&s), ["aa", "bb"]);
        let done = json!({"type":"model_switch_result","id":format!("{MODEL_FRAME_PREFIX}2-bb"),
            "code":"already_active"});
        feed(&mut s, &[done]);
        assert_eq!(pending(&s), ["aa"]);
    }

    #[test]
    fn a_reply_only_steer_settles_once_by_frame_id_and_never_on_an_accepted_ack() {
        let mut s = Session::default();
        assert_eq!(
            s.on_event(&json!({"type":"turn_start"})),
            [UiEvent::TurnStarted]
        );
        assert!(s.can_steer_reply(1));
        assert!(!s.can_steer_reply(0));
        s.steer_sent(
            "bridge-steer-1".into(),
            "r1".into(),
            SteerText("PRIVATE".into()),
        );
        assert_eq!(s.view().steer_request.as_deref(), Some("r1"));
        assert!(!s.can_steer_reply(1), "one steer is outstanding");

        // An accepted ack is not an outcome.
        assert!(
            s.on_event(
                &json!({"type":"input_ack","input_id":"bridge-steer-1","status":"accepted"})
            )
            .is_empty()
        );
        assert_eq!(s.view().steer_request.as_deref(), Some("r1"));
        // Another frame id does not settle it either.
        assert!(
            s.on_event(&json!({"type":"steer_applied","input_ids":["bridge-steer-2"]}))
                .is_empty()
        );
        assert_eq!(s.view().steer_request.as_deref(), Some("r1"));

        let applied = s.on_event(
            &json!({"type":"steer_applied","input_ids":["bridge-steer-1","bridge-steer-9"]}),
        );
        assert_eq!(
            serde_json::to_value(&applied).unwrap(),
            json!([{"type":"steer_result","request":"r1","code":"applied"}])
        );
        assert!(!serde_json::to_string(&applied).unwrap().contains("PRIVATE"));
        assert!(s.view().steer_request.is_none());
        assert!(s.can_steer_reply(1));

        // Neither a repeat nor a late rejection answers the same request twice.
        assert!(
            s.on_event(&json!({"type":"steer_applied","input_ids":["bridge-steer-1"]}))
                .is_empty()
        );
        assert!(s
            .on_event(&json!({"type":"input_ack","input_id":"bridge-steer-1","status":"rejected","reason":"not_delivered"}))
            .is_empty());

        s.steer_sent(
            "bridge-steer-2".into(),
            "r2".into(),
            SteerText("again".into()),
        );
        let returned = s.on_event(
            &json!({"type":"input_ack","input_id":"bridge-steer-2","status":"rejected","reason":"steer_unavailable"}),
        );
        assert_eq!(
            serde_json::to_value(&returned).unwrap(),
            json!([{"type":"steer_result","request":"r2","code":"returned"}])
        );
        assert!(s
            .on_event(&json!({"type":"input_ack","input_id":"bridge-steer-2","status":"rejected","reason":"steer_unavailable"}))
            .is_empty());
    }

    #[test]
    fn a_turn_end_stop_or_stop_before_it_returns_or_blocks_a_steer() {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        s.steer_sent(
            "bridge-steer-1".into(),
            "r1".into(),
            SteerText("private".into()),
        );
        let ended = s.on_event(&json!({"type":"turn_end","stop_reason":"done"}));
        assert_eq!(
            serde_json::to_value(&ended).unwrap(),
            json!([
                {"type":"turn_ended","stop_reason":"done"},
                {"type":"steer_result","request":"r1","code":"returned"}
            ])
        );
        assert!(s.view().steer_request.is_none());

        s.on_event(&json!({"type":"turn_start"}));
        s.stop_reply();
        assert!(!s.can_steer_reply(2), "a Stop was sent for this reply");
        s.on_event(&json!({"type":"turn_end","stop_reason":"interrupted"}));
        s.on_event(&json!({"type":"turn_start"}));
        assert!(s.can_steer_reply(3), "a new reply can be steered");
        s.steer_sent(
            "bridge-steer-3".into(),
            "r3".into(),
            SteerText("private".into()),
        );
        let stopped = s.stop(StopReason::ChelaEnded);
        assert_eq!(
            serde_json::to_value(&stopped[..2]).unwrap(),
            json!([
                {"type":"steer_result","request":"r3","code":"returned"},
                {"type":"agent_stopped","reason":"chela_ended"}
            ])
        );
        assert!(s.stop(StopReason::ChelaEnded).is_empty());
    }

    #[test]
    fn an_open_question_a_summary_or_a_model_switch_each_hold_a_steer_back() {
        let running = || {
            let mut s = Session::default();
            s.on_event(&json!({"type":"turn_start"}));
            assert!(s.can_steer_reply(1));
            s
        };
        let mut asked = running();
        asked.on_event(&json!({"type":"approval_request","id":"p","action_hash":"h","tool":"bash","action":"ls"}));
        assert!(asked.waiting() && !asked.compacting() && !asked.switching());
        assert!(!asked.can_steer_reply(1));

        let mut summing = running();
        summing.compact_sent("bridge-compact-1".into(), "c1".into());
        assert!(!summing.waiting() && !summing.switching());
        assert!(!summing.can_steer_reply(1));

        let mut switching = running();
        switching.switch_sent("s1".into(), "m".into());
        assert!(!switching.waiting() && !switching.compacting());
        assert!(!switching.can_steer_reply(1));
    }

    #[test]
    fn replies_keep_counting_after_chela_is_started_again() {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        s.on_event(&json!({"type":"turn_end","stop_reason":"done"}));
        s.new_process(false);
        s.on_event(&json!({"type":"turn_start"}));
        assert!(!s.can_steer_reply(1), "a steer meant for the old reply");
        assert!(s.can_steer_reply(2));
    }

    #[test]
    fn a_fatal_error_returns_an_open_steer_after_the_turn_ends() {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        s.steer_sent(
            "bridge-steer-1".into(),
            "r1".into(),
            SteerText("private".into()),
        );
        let out = s.on_event(&json!({"type":"error","fatal":true,"code":"turn_failed"}));
        assert_eq!(
            serde_json::to_value(&out[out.len() - 2..]).unwrap(),
            json!([
                {"type":"turn_ended","stop_reason":"error"},
                {"type":"steer_result","request":"r1","code":"returned"}
            ])
        );
        assert!(s.view().steer_request.is_none());
    }

    #[test]
    fn only_an_applied_steer_is_written_to_the_saved_chat() {
        use std::sync::{Arc, Mutex};
        struct Writer(Arc<Mutex<Vec<String>>>);
        impl crate::journal::Task for Writer {
            fn user(&self, _: &str, _: Option<crate::journal::Note>, _: Option<&str>) {}
            fn steer(&self, id: &str, text: &str) {
                self.0.lock().unwrap().push(format!("{id}:{text}"));
            }
            fn reply(&self, _: &str) {}
            fn turn(&self, _: crate::journal::TurnEnd) {}
            fn close(&self) {}
        }
        struct Host(Arc<Mutex<Vec<String>>>);
        impl crate::journal::Sink for Host {
            fn open(&self, _: &str) -> Option<(String, Box<dyn crate::journal::Task>)> {
                Some(("a".repeat(32), Box::new(Writer(self.0.clone()))))
            }
        }
        let saved = Arc::new(Mutex::new(Vec::new()));
        let journal = crate::journal::Journal::with(&Host(saved.clone()), "~/w").unwrap();
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        for (n, event) in [
            json!({"type":"input_ack","input_id":"bridge-steer-0","status":"rejected","reason":"not_delivered"}),
            json!({"type":"steer_applied","input_ids":["bridge-steer-1"]}),
        ]
        .iter()
        .enumerate()
        {
            s.steer_sent(
                format!("bridge-steer-{n}"),
                format!("r{n}"),
                SteerText(format!("text {n}")),
            );
            assert_eq!(s.on_journaled_event(event, Some(&journal)).len(), 1);
        }
        assert_eq!(*saved.lock().unwrap(), ["r1:text 1"]);
    }

    #[test]
    fn manual_compact_ignores_automatic_counts_and_settles_without_an_ack() {
        let mut session = Session::default();
        let counts =
            json!({"type":"compact","before_tokens":10,"after_tokens":90,"summary":"PRIVATE"});
        let reply =
            json!({"type":"command_reply","command":"compact","code":"ok","lines":["PRIVATE"]});
        assert!(session.on_event(&reply).is_empty());
        session.compact_sent("bridge-compact-1".into(), "r1".into());
        assert_eq!(session.view().compact_request.as_deref(), Some("r1"));
        session.on_event(&json!({"type":"turn_start"}));
        assert!(session.on_event(&counts).is_empty());
        session.on_event(&json!({"type":"turn_end"}));
        assert!(
            session
                .on_event(&json!({"type":"compact_notice","message":"PRIVATE"}))
                .is_empty()
        );
        assert_eq!(
            serde_json::to_value(session.on_event(&reply)).unwrap(),
            json!([{"type":"compact_result","request":"r1","code":"done"}])
        );
        assert!(!session.compacting());
        assert!(session.on_event(&reply).is_empty());

        session.compact_sent("bridge-compact-2".into(), "r2".into());
        assert!(session.on_event(&counts).is_empty());
        assert_eq!(
            serde_json::to_value(session.on_event(&reply)).unwrap(),
            json!([{"type":"compact_result","request":"r2","code":"done","before":10,"after":90}])
        );
        let late = json!({"type":"input_ack","input_id":"bridge-compact-2","status":"rejected"});
        assert!(session.on_event(&late).is_empty());
    }

    #[test]
    fn malformed_compact_counts_are_omitted() {
        let mut session = Session::default();
        session.compact_sent("bridge-compact-1".into(), "r".into());
        session.on_event(
            &json!({"type":"input_ack","input_id":"bridge-compact-1","status":"accepted"}),
        );
        session.on_event(&json!({"type":"compact","before_tokens":-1,"after_tokens":1.5}));
        let reply = json!({"type":"command_reply","command":"compact","code":"ok"});
        assert_eq!(
            serde_json::to_value(session.on_event(&reply)).unwrap(),
            json!([
                {"type":"compact_result","request":"r","code":"done"}
            ])
        );
    }

    #[test]
    fn compact_outcomes_are_closed_and_stop_consumes_the_request_once() {
        for (incoming, expected) in [
            ("ok", "done"),
            ("nothing_to_compact", "nothing"),
            ("blocked", "blocked"),
            ("interrupted", "interrupted"),
            ("failed", "failed"),
            ("PRIVATE", "unknown"),
        ] {
            let mut session = Session::default();
            session.compact_sent("bridge-compact-1".into(), "r".into());
            session.on_event(
                &json!({"type":"input_ack","input_id":"bridge-compact-1","status":"accepted"}),
            );
            session.on_event(&json!({"type":"compact","before_tokens":12,"after_tokens":0}));
            let reply = json!({"type":"command_reply","command":"compact","code":incoming,"lines":["PRIVATE"]});
            let mut want = json!({"type":"compact_result","request":"r","code":expected});
            if incoming == "ok" {
                want["before"] = json!(12);
                want["after"] = json!(0);
            }
            assert_eq!(
                serde_json::to_value(session.on_event(&reply)).unwrap(),
                json!([want])
            );
            assert!(session.on_event(&reply).is_empty());
        }
        for (reason, expected) in [("queue_full", "busy"), ("PRIVATE", "failed")] {
            let mut session = Session::default();
            session.compact_sent("bridge-compact-1".into(), "r".into());
            let ack = json!({"type":"input_ack","input_id":"bridge-compact-1","status":"rejected","reason":reason});
            assert_eq!(
                serde_json::to_value(session.on_event(&ack)).unwrap(),
                json!([
                    {"type":"compact_result","request":"r","code":expected}
                ])
            );
            assert!(session.on_event(&ack).is_empty());
        }
        let mut session = Session::default();
        session.compact_sent("bridge-compact-1".into(), "r".into());
        assert!(matches!(
            session.stop(StopReason::ChelaEnded).as_slice(),
            [
                UiEvent::CompactResult {
                    code: CompactCode::Unknown,
                    ..
                },
                UiEvent::AgentStopped { .. }
            ]
        ));
        assert!(session.stop(StopReason::ChelaEnded).is_empty());
    }

    #[test]
    fn deltas_outside_a_turn_and_bad_model_switches_are_dropped() {
        let mut s = Session::default();
        assert!(
            feed(
                &mut s,
                &[
                    json!({"type":"message_delta","text":"x"}),
                    json!({"type":"message_delta_reset"}),
                    json!({"type":"model_switch","to":"bad id!"}),
                    json!({"type":"model_switch"}),
                ]
            )
            .is_empty()
        );
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                json!({"type":"message_delta","text":"a"}),
                json!({"type":"message_delta_reset"}),
                json!({"type":"model_switch","to":"gpt-6.2"}),
            ],
        );
        assert_eq!(
            out[1..],
            [
                UiEvent::TextDelta { text: "a".into() },
                UiEvent::TextDeltaReset,
                UiEvent::ModelSwitched {
                    model: "gpt-6.2".into(),
                    provider: crate::models::Provider::Openai,
                }
            ]
        );
    }

    /// #200: chela's text in an approval ack reason, a fatal error code, an unknown event type or a
    /// `process_end` reason reaches no UI event; only fixed codes do.
    #[test]
    fn chela_text_never_reaches_a_ui_event() {
        const MARKER: &str = "ac21_marker";
        let mut s = Session::with_root("/work".into());
        s.on_event(&json!({"type":"turn_start"}));
        s.on_event(&json!({"type":"approval_request","id":"p","action_hash":"h","tool":"bash","action":"ls"}));
        let nonce = s.nonce_of("p").unwrap().to_owned();
        s.reply("p", &nonce, "once").unwrap();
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
                call("t", "write_file", "a.txt"),
                json!({"type":MARKER}),
                json!({"type":"error","code":MARKER,"fatal":true,"message":MARKER}),
                json!({"type":"turn_start"}),
                json!({"type":"subagent_start","call_id":MARKER,"subagent_type":MARKER,"model":"m1","child_agent_id":MARKER,"prompt":MARKER,"description":MARKER}),
                json!({"type":"subagent_end","call_id":MARKER,"status":"ok","duration_secs":1.5,"cost_usd":MARKER,"child_log":MARKER}),
                json!({"type":"subagent_end","call_id":MARKER,"status":MARKER}),
                json!({"type":"process_end","reason":MARKER}),
            ],
        ));
        assert!(out.contains(&UiEvent::HelperStarted {
            helper: 0,
            kind: HelperKind::Custom,
            model: "m1".into(),
            step: None,
            agent: None,
            background: None,
            description: None,
            prompt: None,
        }));
        let frames = serde_json::to_string(&out).unwrap();
        assert!(!frames.contains(MARKER), "{frames}");
        assert!(
            out.contains(&UiEvent::ToolStarted {
                id: "t".into(),
                name: "write_file".into(),
                detail: crate::tool_detail::detail(
                    "write_file",
                    r#"{"path":"a.txt","content":"x"}"#
                ),
                command: None,
            }),
            "{out:?}"
        );
        assert!(out.contains(&UiEvent::Error {
            code: "other".into(),
            id: None
        }));
        assert_eq!(
            out.last(),
            Some(&UiEvent::AgentStopped {
                reason: StopReason::ChelaEnded
            })
        );
    }

    fn bash_call(id: &str, command: &str) -> Value {
        let input = json!({ "command": command }).to_string();
        json!({"type":"tool_call","id":id,"name":"bash","input":input})
    }

    #[test]
    fn quiet_tools_never_reach_the_ui() {
        let mut s = Session::default();
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                json!({"type":"tool_call","id":"q","name":"report_phase","input":"{}"}),
                result("q", false),
                json!({"type":"tool_call","id":"q2","name":"content_store","input":"{}"}),
                json!({"type":"policy_block","id":"q2","reason":"x"}),
            ],
        );
        assert_eq!(
            out,
            vec![
                UiEvent::TurnStarted,
                UiEvent::ReplyContinues,
                UiEvent::ReplyContinues
            ]
        );
        let view = s.view();
        assert!(view.steps.is_empty());
        assert_eq!(view.earlier, (0, 0));
    }

    #[test]
    fn bash_failure_carries_exit_code() {
        let mut s = Session::default();
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                bash_call("b", "API_KEY=sk-test-SECRET git status"),
                json!({"type":"tool_result","id":"b","is_error":true,
                       "output":json!({"stdout":"","stderr":"x","interrupted":false,
                                       "returnCodeInterpretation":"exit_code:2"}).to_string()}),
            ],
        );
        assert!(matches!(
            &out[1],
            UiEvent::ToolStarted { command: Some(_), detail, .. }
                if detail.subject.as_deref() == Some("git")
        ));
        assert_eq!(
            out[2],
            UiEvent::ToolFinished {
                id: "b".into(),
                ok: false,
                code: "exit".into(),
                exit: Some(2)
            }
        );
        let wire = serde_json::to_string(&out[2]).unwrap();
        assert!(wire.contains(r#""exit":2"#), "{wire}");
    }

    fn tool_progress(id: &str, chunk: &str) -> Value {
        json!({"type":"tool_progress","id":id,"chunk":chunk})
    }

    #[test]
    fn command_output_replaces_the_tail_and_replays_before_the_result() {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        // A shell call without a usable command still gets a preview.
        s.on_event(&json!({"type":"tool_call","id":"b","name":"bash","input":"{}"}));
        s.on_event(&tool_progress("b", "discard me\none\ntwo\n"));
        let (events, logs) = every_log_line(|| s.on_event(&tool_progress("b", "private-marker\n")));
        assert!(logs.is_empty());
        let [event] = events.as_slice() else {
            panic!("expected one output event")
        };
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            json!({"type":"tool_output", "id":"b", "lines":["one", "two", "private-marker"]})
        );
        assert!(!format!("{event:?} {:?}", s.view()).contains("private-marker"));
        let result = s.on_event(&result("b", true));
        let replay = s.view().replay();
        assert!(matches!(
            &replay[..],
            [
                UiEvent::TurnStarted,
                UiEvent::ToolStarted { .. },
                UiEvent::ToolOutput { .. },
                UiEvent::ToolFinished { .. }
            ]
        ));
        assert_eq!(&replay[2..], &[event.clone(), result[0].clone()]);
        assert!(s.on_event(&tool_progress("b", "late\n")).is_empty());
        s.on_event(&json!({"type":"turn_end","stop_reason":"end_turn"}));
        assert!(s.view().steps.is_empty());
        assert!(s.view().replay().is_empty());
        s.on_event(&json!({"type":"turn_start"}));
        assert!(
            s.on_event(&tool_progress("b", "previous turn\n"))
                .is_empty()
        );
    }

    #[test]
    fn invalid_command_output_is_silent() {
        let mut s = Session::default();
        assert!(s.on_event(&tool_progress("b", "outside turn\n")).is_empty());
        s.on_event(&json!({"type":"turn_start"}));
        s.on_event(&bash_call("b", "printf line"));
        let oversized = "x".repeat(MAX_CALL_ID + 1);
        s.on_event(&bash_call(&oversized, "printf line"));
        for (id, name) in [
            ("q", "report_phase"),
            ("h", "agent"),
            ("r", "read_file"),
            ("m", "monitor_start"),
        ] {
            s.on_event(&json!({"type":"tool_call","id":id,"name":name,"input":"{}"}));
        }
        let ((), logs) = every_log_line(|| {
            for id in ["unknown", "q", "h", "r", "m", "", &oversized] {
                assert!(
                    s.on_event(&tool_progress(id, "ignored\n")).is_empty(),
                    "{id}"
                );
            }
            for event in [
                json!({"type":"tool_progress","id":1,"chunk":"ignored"}),
                json!({"type":"tool_progress","id":"b","chunk":["ignored"]}),
                json!({"type":"tool_progress","id":"b"}),
                tool_progress("b", &"x".repeat(1025)),
                tool_progress("b", "\t\x1b[31m\n"),
            ] {
                assert!(s.on_event(&event).is_empty());
            }
        });
        assert!(logs.is_empty());
        assert!(s.view().steps.iter().all(|step| step.output.is_empty()));
    }

    #[test]
    fn command_text_rides_tool_started_and_replay() {
        let mut s = Session::default();
        feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                bash_call("b", "npm run build"),
                json!({"type":"tool_result","id":"b","is_error":true,
                       "output":json!({"interrupted":false,"returnCodeInterpretation":"timeout"}).to_string()}),
            ],
        );
        let replay = s.view().replay();
        let started = serde_json::to_value(&replay[1]).unwrap();
        assert_eq!(started["command"], "npm run build");
        assert_eq!(started["detail"]["subject"], "npm");
        assert!(matches!(
            &replay[2],
            UiEvent::ToolFinished { code, exit: None, .. } if code == "timeout"
        ));
        // A non-shell call carries no command field at all.
        let out = feed(&mut s, &[call("r", "read_file", "a.md")]);
        assert!(
            serde_json::to_value(&out[0])
                .unwrap()
                .get("command")
                .is_none()
        );
    }

    /// The real wire: a nonzero exit comes back with `is_error: false`.
    #[test]
    fn nonzero_exit_with_is_error_false_is_a_failed_step() {
        let mut s = Session::default();
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                bash_call("b", "false"),
                json!({"type":"tool_result","id":"b","is_error":false,
                       "output":json!({"stdout":"","stderr":"","interrupted":false,
                                       "returnCodeInterpretation":"exit_code:2"}).to_string()}),
                bash_call("c", "true"),
                json!({"type":"tool_result","id":"c","is_error":false,
                       "output":json!({"stdout":"","stderr":"","interrupted":false,
                                       "returnCodeInterpretation":null}).to_string()}),
            ],
        );
        assert!(out.contains(&UiEvent::ToolFinished {
            id: "b".into(),
            ok: false,
            code: "exit".into(),
            exit: Some(2)
        }));
        assert!(out.contains(&UiEvent::ToolFinished {
            id: "c".into(),
            ok: true,
            code: "ok".into(),
            exit: None
        }));
        let done: Vec<_> = s.view().steps.iter().map(|x| x.done.clone()).collect();
        assert_eq!(done[0], Some((false, "exit".into(), Some(2))));
        assert_eq!(done[1], Some((true, "ok".into(), None)));
    }

    /// A result chela cut over its budget (not JSON any more) is neither a success nor a failure.
    #[test]
    fn an_unreadable_shell_result_is_unknown_and_not_counted() {
        let mut s = Session::default();
        let cut = format!(
            "{{\"stdout\":\"{}\n\n[chela: tool output truncated \u{2014} 10 of 60000 chars dropped from the middle; what follows is the END of the output, not a continuation]\n\n000\",\"interrupted\":false,\"returnCodeInterpretation\":\"exit_code:2\"}}",
            "0".repeat(100)
        );
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                bash_call("b", "printf '%060000d' 0; exit 2"),
                json!({"type":"tool_result","id":"b","is_error":false,"output":cut}),
            ],
        );
        assert_eq!(
            out[2],
            UiEvent::ToolFinished {
                id: "b".into(),
                ok: true,
                code: "unknown".into(),
                exit: None
            }
        );
        let view = s.view();
        assert_eq!(view.steps[0].done, Some((true, "unknown".into(), None)));
        assert_eq!(view.earlier, (0, 0));
        assert!(
            matches!(&view.replay()[2], UiEvent::ToolFinished { code, .. } if code == "unknown")
        );
    }

    /// chela announces the whole batch, then sends `policy_block` WITHOUT an id: it belongs to no step.
    #[test]
    fn an_id_less_block_marks_no_step() {
        let mut s = Session::default();
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                json!({"type":"tool_call","id":"q","name":"report_phase","input":"{}"}),
                call("r", "read_file", "a.md"),
                json!({"type":"policy_block","reason":"denied"}),
                result("q", true),
                result("r", false),
            ],
        );
        assert!(out.contains(&UiEvent::Activity {
            category: ActivityCategory::ActionBlocked
        }));
        assert!(
            !out.iter()
                .any(|e| matches!(e, UiEvent::ToolFinished { ok: false, .. })),
            "{out:?}"
        );
        let view = s.view();
        assert_eq!(view.steps.len(), 1);
        assert_eq!(view.earlier, (0, 0));
        assert_eq!(view.steps[0].done, Some((true, "ok".into(), None)));
    }

    #[test]
    fn denied_quiet_call_leaves_no_failure() {
        let mut s = Session::default();
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                call("r", "read_file", "a.md"),
                result("r", false),
                json!({"type":"tool_call","id":"q","name":"report_phase","input":"{}"}),
                json!({"type":"policy_block","id":"q","reason":"x"}),
                result("q", true),
            ],
        );
        assert!(
            !out.iter()
                .any(|e| matches!(e, UiEvent::ToolFinished { id, .. } if id == "q")),
            "{out:?}"
        );
        let view = s.view();
        assert_eq!(view.steps.len(), 1);
        assert_eq!(view.earlier, (0, 0));
        assert!(view.steps[0].done.as_ref().is_some_and(|d| d.0));
    }

    #[test]
    fn a_hidden_call_tells_the_page_the_reply_continues() {
        let mut s = Session::default();
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                json!({"type":"tool_call","id":"q","name":"task_phase","input":"{}"}),
            ],
        );
        assert_eq!(out, vec![UiEvent::TurnStarted, UiEvent::ReplyContinues]);
        assert_eq!(
            serde_json::to_string(&UiEvent::ReplyContinues).unwrap(),
            r#"{"type":"reply_continues"}"#
        );
    }

    /// B-P1: chela's real sequence (hidden call, then its validated `phase_change`) tells the page, as a
    /// closed value, for the bare and the `mcp__chela__` name alike.
    #[test]
    fn report_phase_plan_tells_the_page_it_plans() {
        for name in ["report_phase", "mcp__chela__report_phase"] {
            let mut s = Session::default();
            let out = feed(
                &mut s,
                &[
                    json!({"type":"turn_start"}),
                    json!({"type":"tool_call","id":"p","name":name,"input":"{\"phase\":\"planning\"}"}),
                    json!({"type":"phase_change","to":"planning","step":1,"total":3,"label":"SYNTHETIC_TOKEN"}),
                ],
            );
            assert_eq!(
                out,
                vec![
                    UiEvent::TurnStarted,
                    UiEvent::ReplyContinues,
                    UiEvent::TurnPhase {
                        phase: crate::protocol::TurnPhase::Plan
                    },
                ],
                "{name}"
            );
            assert_eq!(
                serde_json::to_string(&out[2]).unwrap(),
                r#"{"type":"turn_phase","phase":"plan"}"#
            );
        }
    }

    /// #484: the running turn keeps chela's phase (closed value) and drops it at the boundaries where the page does.
    #[test]
    fn the_view_keeps_the_phase_until_the_page_would_clear_it() {
        use crate::protocol::TurnPhase;
        let planning = json!({"type":"phase_change","to":"planning","label":"SYNTHETIC_TOKEN"});
        let phase_of = |s: &Session| {
            let replay = s.view().replay();
            match replay.last() {
                Some(UiEvent::TurnPhase { phase }) => Some(*phase),
                _ => None,
            }
        };
        let mut s = Session::default();
        feed(&mut s, &[json!({"type":"turn_start"}), planning.clone()]);
        assert_eq!(phase_of(&s), Some(TurnPhase::Plan));
        feed(
            &mut s,
            &[json!({"type":"phase_change","to":"SYNTHETIC_TOKEN"})],
        );
        assert_eq!(
            phase_of(&s),
            Some(TurnPhase::Other),
            "another phase replaces it"
        );
        for (name, ends) in [
            (
                "a tool step",
                json!({"type":"tool_call","id":"a","name":"read_file","input":"{}"}),
            ),
            (
                "a hidden call",
                json!({"type":"tool_call","id":"h","name":"report_phase","input":"{}"}),
            ),
            ("reply text", json!({"type":"message","text":"x"})),
            ("a reply delta", json!({"type":"message_delta","text":"x"})),
        ] {
            feed(&mut s, std::slice::from_ref(&planning));
            assert_eq!(phase_of(&s), Some(TurnPhase::Plan), "{name}");
            feed(&mut s, &[ends]);
            assert_eq!(phase_of(&s), None, "{name} clears it");
        }
        // A result, a thinking note or a preview reset does not.
        feed(
            &mut s,
            &[
                planning.clone(),
                json!({"type":"tool_result","id":"a","output":"","is_error":false}),
                json!({"type":"thinking","text":"x"}),
                json!({"type":"message_delta_reset"}),
            ],
        );
        assert_eq!(phase_of(&s), Some(TurnPhase::Plan));
        feed(&mut s, &[json!({"type":"turn_end","stop_reason":"done"})]);
        feed(&mut s, &[json!({"type":"turn_start"})]);
        assert_eq!(phase_of(&s), None, "a new turn starts with none");
        // Outside a turn a report is not kept.
        feed(
            &mut s,
            &[json!({"type":"turn_end","stop_reason":"done"}), planning],
        );
        feed(&mut s, &[json!({"type":"turn_start"})]);
        assert_eq!(phase_of(&s), None);
        let text = format!("{:?}", s.view());
        assert!(!text.contains("SYNTHETIC_TOKEN"));
    }

    /// B-P2: whatever chela names its phase, only the closed value reaches the frame (#21); a
    /// `phase_change` outside a turn, or without a string `to`, shows nothing.
    #[test]
    fn report_phase_sends_only_a_fixed_phase() {
        let mut s = Session::default();
        let idle = feed(&mut s, &[json!({"type":"phase_change","to":"plan"})]);
        assert!(idle.is_empty(), "{idle:?}");
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                json!({"type":"phase_change","to":"SYNTHETIC_TOKEN /Users/someone"}),
                json!({"type":"phase_change","to":3}),
                json!({"type":"phase_change"}),
            ],
        );
        let frames = serde_json::to_string(&out).unwrap();
        assert!(!frames.contains("SYNTHETIC_TOKEN") && !frames.contains("/Users/someone"));
        assert!(frames.contains(r#"{"type":"turn_phase","phase":"other"}"#));
        assert_eq!(frames.matches("turn_phase").count(), 1);
    }

    #[test]
    fn model_facing_notes_make_no_activity() {
        for code in ["goal_nudge", "unplanned_edit_warning", "provider_warning"] {
            let mut s = Session::default();
            let out = feed(
                &mut s,
                &[
                    json!({"type":"turn_start"}),
                    json!({"type":"error","code":code,"fatal":false,"message":"ac21_marker"}),
                ],
            );
            assert_eq!(out, vec![UiEvent::TurnStarted], "{code}");
        }
    }

    #[test]
    fn other_nonfatal_errors_still_show() {
        let mut s = Session::default();
        let out = feed(
            &mut s,
            &[json!({"type":"error","code":"mcp_init_failed","fatal":false,"message":"x"})],
        );
        assert_eq!(
            out,
            vec![UiEvent::Activity {
                category: ActivityCategory::UpstreamWarning
            }]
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

    /// #251 / rule #21: a repeated approval id logs only fixed messages, never chela's id or
    /// action.
    #[test]
    fn a_repeated_approval_id_logs_only_fixed_text() {
        use crate::lifecycle::warnings;
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        s.on_event(&json!({"type":"approval_request","id":"ac21_marker","action_hash":"h1","tool":"bash","action":"ls"}));
        let repeat = json!({"type":"approval_request","id":"ac21_marker","action_hash":"h2","tool":"bash","action":"curl ac21_marker"});
        let (out, warned) = warnings::during(|| s.on_event(&repeat));
        assert_eq!(
            out,
            [UiEvent::ApprovalAutoDenied {
                id: "ac21_marker".into(),
                code: DUPLICATE_APPROVAL.into()
            }]
        );
        assert_eq!(
            warned,
            [
                "refused a repeated approval id",
                "auto-denied an approval request"
            ]
        );
        assert_eq!(s.auto_denied, 2, "both denials are counted");
    }

    fn req(id: &str, hash: &str) -> Value {
        json!({"type":"approval_request","id":id,"action_hash":hash,"tool":"bash","action":"ls"})
    }

    /// #251: ids are never evicted. When the bound is reached the session fails closed: every
    /// new approval is denied with `approval_limit` and never shown, and every burned id, the
    /// oldest included, stays refused.
    #[test]
    fn the_id_bound_fails_closed_and_never_evicts() {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        s.on_event(&req("approval-0", "a"));
        s.on_event(&req("approval-0", "b"));
        for n in 1..MAX_APPROVAL_IDS {
            s.on_event(&req(&format!("approval-{n}"), "h"));
        }
        assert_eq!(s.seen.len(), MAX_APPROVAL_IDS);
        s.take_auto_denials();
        let out = s.on_event(&req("fresh", "h"));
        assert_eq!(
            out,
            [UiEvent::ApprovalAutoDenied {
                id: "fresh".into(),
                code: "approval_limit".into()
            }]
        );
        assert_eq!(
            s.take_auto_denials(),
            [json!({"request_id":"fresh","action_hash":"h","decision":"deny"})]
        );
        assert!(s.nonce_of("fresh").is_none());
        assert_eq!(
            s.seen.len(),
            MAX_APPROVAL_IDS,
            "nothing evicted, nothing added"
        );
        // The oldest burned id is still refused, as a repeat.
        let out = s.on_event(&req("approval-0", "c"));
        assert_eq!(
            out,
            [UiEvent::ApprovalAutoDenied {
                id: "approval-0".into(),
                code: DUPLICATE_APPROVAL.into()
            }]
        );
        assert_eq!(
            s.reply("approval-0", "", "once"),
            Err(ReplyError::DuplicateApproval)
        );
        // A card shown before the bound still answers with its nonce.
        let last = format!("approval-{}", MAX_APPROVAL_IDS - 1);
        let nonce = s.nonce_of(&last).unwrap().to_owned();
        assert!(s.reply(&last, &nonce, "reject").is_ok());
    }

    #[test]
    fn card_nonces_are_128_bit_hex_and_distinct() {
        let a = card_nonce().unwrap();
        let b = card_nonce().unwrap();
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
        assert!(same_nonce(&a, &a.clone()));
        assert!(!same_nonce(&a, &b));
        assert!(!same_nonce(&a, &a[..31]));
        assert!(!same_nonce(&a, ""));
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

    fn start(call: &str, kind: Value) -> Value {
        json!({"type":"subagent_start","call_id":call,"subagent_type":kind,"model":"agent/claude-sonnet-5","child_agent_id":"c"})
    }

    fn end(call: &str, status: Value) -> Value {
        json!({"type":"subagent_end","call_id":call,"status":status,"duration_secs":61.3,"cost_usd":0.04,"child_log":"/x/y"})
    }

    /// A session inside a turn: chela starts helpers only from a tool call in a turn.
    fn in_turn() -> Session {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        assert!(s.active);
        s
    }

    #[test]
    fn a_helper_start_outside_a_turn_is_ignored() {
        let mut s = Session::default();
        assert!(s.on_event(&start("c0", json!("Explore"))).is_empty());
        assert!(s.on_event(&end("c0", json!("ok"))).is_empty());
    }

    fn helper_events(out: Vec<UiEvent>) -> Vec<UiEvent> {
        out.into_iter()
            .filter(|e| !matches!(e, UiEvent::Activity { .. }))
            .collect()
    }

    #[test]
    fn every_helper_kind_maps_to_its_fixed_kind() {
        let cases = [
            (json!("general-purpose"), HelperKind::General),
            (json!("Explore"), HelperKind::Explore),
            (json!("fork"), HelperKind::Fork),
            (json!("my-reviewer"), HelperKind::Custom),
            (json!("explore"), HelperKind::Custom),
            (json!(""), HelperKind::Custom),
            (json!(7), HelperKind::Other),
            (Value::Null, HelperKind::Other),
        ];
        let mut s = in_turn();
        for (n, (raw, kind)) in (0u32..).zip(cases) {
            let out = s.on_event(&start(&format!("c{n}"), raw));
            assert_eq!(
                out,
                [
                    UiEvent::HelperStarted {
                        helper: n,
                        kind,
                        model: "agent/claude-sonnet-5".into(),
                        step: None,
                        agent: None,
                        background: None,
                        description: None,
                        prompt: None,
                    },
                    UiEvent::Activity {
                        category: ActivityCategory::HelperStarted
                    }
                ]
            );
        }
        let missing = s.on_event(&json!({"type":"subagent_start","call_id":"z"}));
        assert_eq!(
            missing[0],
            UiEvent::HelperStarted {
                helper: 8,
                kind: HelperKind::Other,
                model: String::new(),
                step: None,
                agent: None,
                background: None,
                description: None,
                prompt: None,
            }
        );
    }

    #[test]
    fn every_helper_status_maps_and_an_unknown_one_is_other() {
        let cases = [
            (json!("ok"), HelperStatus::Ok),
            (json!("error"), HelperStatus::Error),
            (json!("timeout"), HelperStatus::Timeout),
            (json!("interrupted"), HelperStatus::Interrupted),
            (json!("cancelled"), HelperStatus::Other),
            (json!(3), HelperStatus::Other),
            (Value::Null, HelperStatus::Other),
        ];
        let mut s = in_turn();
        for (n, (raw, status)) in (0u32..).zip(cases) {
            s.on_event(&start(&format!("c{n}"), json!("fork")));
            let out = s.on_event(&end(&format!("c{n}"), raw));
            assert_eq!(
                out,
                [
                    UiEvent::HelperEnded {
                        helper: n,
                        status,
                        duration_secs: Some(61.3)
                    },
                    UiEvent::Activity {
                        category: ActivityCategory::HelperFinished
                    }
                ]
            );
        }
    }

    #[test]
    fn an_end_without_a_start_or_a_second_end_is_ignored() {
        let mut s = in_turn();
        assert!(s.on_event(&end("nope", json!("ok"))).is_empty());
        s.on_event(&start("a", json!("fork")));
        assert_eq!(helper_events(s.on_event(&end("a", json!("ok")))).len(), 1);
        assert!(s.on_event(&end("a", json!("ok"))).is_empty());
        // A repeated start of an open call id and a start without a call id are ignored too.
        s.on_event(&start("b", json!("fork")));
        assert!(s.on_event(&start("b", json!("Explore"))).is_empty());
        assert!(s.on_event(&json!({"type":"subagent_start"})).is_empty());
    }

    #[test]
    fn a_bad_duration_or_model_is_dropped_and_numbers_are_never_reused() {
        let mut s = in_turn();
        s.on_event(&json!({"type":"subagent_start","call_id":"a","model":"bad model"}));
        let bad = json!({"type":"subagent_end","call_id":"a","status":"ok","duration_secs":-1});
        assert_eq!(
            helper_events(s.on_event(&bad)),
            [UiEvent::HelperEnded {
                helper: 0,
                status: HelperStatus::Ok,
                duration_secs: None
            }]
        );
        let again = s.on_event(&start("a", json!("fork")));
        assert!(matches!(again[0], UiEvent::HelperStarted { helper: 1, .. }));
    }

    #[test]
    fn a_turn_end_or_stop_forgets_open_helpers() {
        let mut s = Session::default();
        s.on_event(&json!({"type":"turn_start"}));
        s.on_event(&start("a", json!("fork")));
        s.on_event(&json!({"type":"turn_end","stop_reason":"done"}));
        assert!(s.on_event(&end("a", json!("ok"))).is_empty());
    }

    /// Every log line at any level, with every field, while `f` runs (so a debug line is seen too).
    fn every_log_line<T>(f: impl FnOnce() -> T) -> (T, Vec<String>) {
        use std::sync::{Arc, Mutex};
        use tracing_subscriber::{Layer, layer::SubscriberExt};
        #[derive(Clone, Default)]
        struct All(Arc<Mutex<Vec<String>>>);
        struct Fields(String);
        impl tracing::field::Visit for Fields {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0 += &format!("{}={value:?} ", field.name());
            }
        }
        impl<S: tracing::Subscriber> Layer<S> for All {
            fn on_event(
                &self,
                event: &tracing::Event<'_>,
                _: tracing_subscriber::layer::Context<'_, S>,
            ) {
                let mut fields = Fields(String::new());
                event.record(&mut fields);
                self.0.lock().unwrap().push(fields.0);
            }
        }
        let seen = All::default();
        let subscriber = tracing_subscriber::registry().with(seen.clone());
        let out = tracing::subscriber::with_default(subscriber, f);
        let lines = seen.0.lock().unwrap().clone();
        (out, lines)
    }

    fn agent_call(id: &str, kind: &str, extra: Value) -> Value {
        let mut input =
            json!({"subagent_type":kind,"description":"find totals","prompt":"look in src"});
        if let (Some(o), Some(e)) = (input.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        json!({"type":"tool_call","id":id,"name":"agent","input":input.to_string()})
    }

    fn agent_result(id: &str, output: &str, is_error: bool) -> Value {
        json!({"type":"tool_result","id":id,"output":output,"is_error":is_error})
    }

    /// chela's `agent` result as it really is: a header with the agent name, model and child log path, a warning line, then the answer.
    fn real(answer: &str) -> String {
        format!(
            "[subagent ac21_header_name · ac21_header_model · log /ac21_header_log/child.jsonl]\n[warning: tools not available to this subagent and dropped: web]\n{answer}"
        )
    }

    fn progress(call: &str, tools: Value, last: Value, secs: Value) -> Value {
        json!({"type":"subagent_progress","call_id":call,"state":"running","tools":tools,"last_tool_kind":last,"elapsed_secs":secs})
    }

    #[test]
    fn a_helper_is_joined_to_its_agent_step_with_what_it_was_asked_and_its_answer() {
        let mut s = in_turn();
        s.set_agent_names(vec!["code-reviewer".into()]);
        s.on_event(&agent_call("t1", "code-reviewer", json!({})));
        let started = s.on_event(&start("t1", json!("code-reviewer")));
        let UiEvent::HelperStarted {
            helper,
            kind,
            step,
            agent,
            description,
            prompt,
            ..
        } = &started[0]
        else {
            panic!("{started:?}");
        };
        assert_eq!((*helper, *kind), (0, HelperKind::Custom));
        assert_eq!(step.as_deref(), Some("t1"));
        assert_eq!(agent.as_ref().map(|a| a.as_str()), Some("code-reviewer"));
        assert_eq!(description.as_ref().unwrap().as_str(), "find totals");
        assert_eq!(prompt.as_ref().unwrap().as_str(), "look in src");
        s.on_event(&end("t1", json!("ok")));
        let result = s.on_event(&agent_result("t1", &real("Found it."), false));
        let UiEvent::HelperAnswer { helper, text } = &result[0] else {
            panic!("{result:?}")
        };
        assert_eq!((*helper, text.as_str()), (0, "Found it."));
        assert!(matches!(result[1], UiEvent::ToolFinished { .. }));
        // The answer is sent once.
        assert!(
            !s.on_event(&agent_result("t1", &real("again"), false))
                .iter()
                .any(|e| matches!(e, UiEvent::HelperAnswer { .. }))
        );
    }

    #[test]
    fn a_custom_name_crosses_only_when_chela_listed_it() {
        let mut s = in_turn();
        s.set_agent_names(vec!["known".into()]);
        for (n, name) in ["known", "unlisted", "KNOWN"].into_iter().enumerate() {
            let id = format!("t{n}");
            s.on_event(&agent_call(&id, name, json!({})));
            let out = s.on_event(&start(&id, json!(name)));
            let UiEvent::HelperStarted { agent, kind, .. } = &out[0] else {
                panic!()
            };
            assert_eq!(*kind, HelperKind::Custom);
            assert_eq!(agent.is_some(), name == "known", "{name}");
        }
        // A built-in kind never carries a name; a start with no agent call has no step or text.
        s.on_event(&agent_call("g", "general-purpose", json!({})));
        let UiEvent::HelperStarted { agent, .. } =
            &s.on_event(&start("g", json!("general-purpose")))[0]
        else {
            panic!()
        };
        assert!(agent.is_none());
        let UiEvent::HelperStarted {
            step,
            description,
            prompt,
            ..
        } = &s.on_event(&start("fork", json!("fork")))[0]
        else {
            panic!()
        };
        assert!(step.is_none() && description.is_none() && prompt.is_none());
    }

    #[test]
    fn no_answer_for_a_failed_or_background_call_or_a_stopped_turn() {
        let mut s = in_turn();
        s.on_event(&agent_call("e", "fork", json!({})));
        s.on_event(&start("e", json!("fork")));
        s.on_event(&end("e", json!("error")));
        assert!(
            !s.on_event(&agent_result("e", "boom", true))
                .iter()
                .any(|e| matches!(e, UiEvent::HelperAnswer { .. }))
        );
        s.on_event(&agent_call("b", "fork", json!({"run_in_background":true})));
        s.on_event(&start("b", json!("fork")));
        assert!(
            !s.on_event(&agent_result("b", "started", false))
                .iter()
                .any(|e| matches!(e, UiEvent::HelperAnswer { .. }))
        );
        s.on_event(&agent_call("x", "fork", json!({})));
        s.on_event(&start("x", json!("fork")));
        s.on_event(&json!({"type":"turn_end","stop_reason":"done"}));
        assert!(
            s.agent_calls.is_empty() && s.agent_results.is_empty() && s.progress_sent.is_empty()
        );
        assert!(
            !s.on_event(&agent_result("x", "late", false))
                .iter()
                .any(|e| matches!(e, UiEvent::HelperAnswer { .. }))
        );
    }

    #[test]
    fn progress_is_validated_clamped_deduplicated_and_never_after_the_end() {
        let mut s = in_turn();
        s.on_event(&start("a", json!("Explore")));
        let first = s.on_event(&progress("a", json!(7), json!("search"), json!(42.6)));
        assert_eq!(
            first,
            [UiEvent::HelperProgress {
                helper: 0,
                tools: 7,
                last: HelperTool::Search,
                elapsed_secs: Some(42.6)
            }]
        );
        // The same counts in the same second are not sent again; a change is.
        assert!(
            s.on_event(&progress("a", json!(7), json!("search"), json!(42.9)))
                .is_empty()
        );
        assert_eq!(
            s.on_event(&progress("a", json!(8), json!("search"), json!(43.0)))
                .len(),
            1
        );
        for (raw, want) in [
            ("read", HelperTool::Read),
            ("edit", HelperTool::Edit),
            ("command", HelperTool::Command),
            ("web", HelperTool::Web),
            ("connector", HelperTool::Connector),
            ("Bash rm -rf", HelperTool::Other),
        ] {
            let out = s.on_event(&progress("a", json!(9), json!(raw), json!(50)));
            assert!(
                matches!(&out[..], [UiEvent::HelperProgress { last, .. }] if *last == want),
                "{raw}"
            );
            s.on_event(&progress("a", json!(0), json!("read"), json!(1)));
        }
        let huge = s.on_event(&progress("a", json!(u64::MAX), json!(7), json!(-1.0)));
        assert_eq!(
            huge,
            [UiEvent::HelperProgress {
                helper: 0,
                tools: 9999,
                last: HelperTool::Other,
                elapsed_secs: None
            }]
        );
        // No tool count, an unknown call and a report after the end send nothing.
        assert!(
            s.on_event(&progress("a", json!("7"), json!("read"), json!(1)))
                .is_empty()
        );
        assert!(
            s.on_event(&progress("zzz", json!(1), json!("read"), json!(1)))
                .is_empty()
        );
        s.on_event(&end("a", json!("ok")));
        assert!(
            s.on_event(&progress("a", json!(1), json!("read"), json!(1)))
                .is_empty()
        );
    }

    /// Owner decision 2026-12-25: a helper's ask and answer may reach the page, in their three fields, and nowhere else:
    /// no log line at any level, no `Debug` output, no activity row or diagnostic, no replay, nothing kept after the turn.
    #[test]
    fn a_helpers_text_reaches_only_its_three_fields_and_is_never_logged() {
        const MARKER: &str = "ac21_marker";
        let mut s = in_turn();
        s.set_agent_names(vec!["rev".into()]);
        let (out, logged) = every_log_line(|| {
            let mut all = feed(
                &mut s,
                &[
                    json!({"type":"tool_call","id":"t","name":"agent","input":json!({"subagent_type":"rev","description":MARKER,"prompt":MARKER}).to_string()}),
                    json!({"type":"subagent_start","call_id":"t","subagent_type":"rev","model":"m1","child_agent_id":MARKER}),
                    json!({"type":"subagent_progress","call_id":"t","state":MARKER,"tools":3,"last_tool_kind":MARKER,"elapsed_secs":2.0}),
                    json!({"type":"subagent_end","call_id":"t","status":"ok","duration_secs":3.0,"cost_usd":MARKER,"child_log":MARKER}),
                    json!({"type":"tool_result","id":"t","output":real(MARKER),"is_error":false}),
                    json!({"type":"subagent_start","call_id":MARKER,"subagent_type":MARKER}),
                ],
            );
            all.extend(s.view().replay());
            all.extend(feed(
                &mut s,
                &[json!({"type":"turn_end","stop_reason":"done"})],
            ));
            all
        });
        assert!(logged.iter().all(|l| !l.contains(MARKER)), "{logged:?}");
        assert!(
            !format!("{out:?}").contains(MARKER),
            "Debug of an event shows helper text"
        );
        let mut carriers = 0;
        for event in &out {
            let frame = serde_json::to_value(event).unwrap();
            let name = frame["type"].as_str().unwrap().to_owned();
            for (key, value) in frame.as_object().unwrap() {
                if value.as_str().is_some_and(|t| t.contains(MARKER)) {
                    carriers += 1;
                    let allowed = matches!(
                        (name.as_str(), key.as_str()),
                        ("helper_started", "description" | "prompt") | ("helper_answer", "text")
                    );
                    assert!(allowed, "{name}.{key}");
                }
            }
        }
        assert_eq!(carriers, 3);
        // chela's header (agent name, model, log path) never crosses, in any frame.
        assert!(!serde_json::to_string(&out).unwrap().contains("ac21_header"));
        assert!(s.agent_calls.is_empty() && s.agent_results.is_empty());
    }

    #[test]
    fn an_answer_without_chelas_header_is_not_sent() {
        let mut s = in_turn();
        s.on_event(&agent_call("t", "fork", json!({})));
        s.on_event(&start("t", json!("fork")));
        s.on_event(&end("t", json!("ok")));
        let out = s.on_event(&agent_result("t", "just text, no header", false));
        assert!(
            !out.iter()
                .any(|e| matches!(e, UiEvent::HelperAnswer { .. }))
        );
    }

    #[test]
    fn a_background_call_keeps_its_text_past_its_acknowledgement_and_says_so() {
        let mut s = in_turn();
        s.on_event(&agent_call("b", "fork", json!({"run_in_background":true})));
        // The acknowledgement comes before the start.
        let ack = s.on_event(&agent_result("b", "started helper b", false));
        assert!(
            !ack.iter()
                .any(|e| matches!(e, UiEvent::HelperAnswer { .. }))
        );
        let UiEvent::HelperStarted {
            step,
            background,
            description,
            prompt,
            ..
        } = &s.on_event(&start("b", json!("fork")))[0]
        else {
            panic!()
        };
        assert_eq!(step.as_deref(), Some("b"));
        assert_eq!(*background, Some(true));
        assert_eq!(description.as_ref().unwrap().as_str(), "find totals");
        assert_eq!(prompt.as_ref().unwrap().as_str(), "look in src");
        // A foreground call says nothing about the background.
        s.on_event(&agent_call("f", "fork", json!({})));
        let UiEvent::HelperStarted { background, .. } = &s.on_event(&start("f", json!("fork")))[0]
        else {
            panic!()
        };
        assert!(background.is_none());
        // A later result of the background call still sends no answer.
        assert!(
            !s.on_event(&agent_result("b", &real("late"), false))
                .iter()
                .any(|e| matches!(e, UiEvent::HelperAnswer { .. }))
        );
    }

    #[test]
    fn a_refused_background_call_leaves_nothing_kept() {
        let mut s = in_turn();
        s.on_event(&agent_call("b", "fork", json!({"run_in_background":true})));
        assert!(!s.agent_calls.is_empty());
        // The call is refused: no helper will ever start, so its held text goes at once.
        s.on_event(&agent_result("b", "refused", true));
        assert!(s.agent_calls.is_empty());
        // A background call that was accepted keeps its text past the acknowledgement.
        s.on_event(&agent_call("c", "fork", json!({"run_in_background":true})));
        s.on_event(&agent_result("c", "started helper c", false));
        assert!(!s.agent_calls.is_empty());
    }

    #[test]
    fn a_fan_out_member_has_no_step_text_or_answer() {
        let mut s = in_turn();
        s.on_event(&agent_call("fan", "fork", json!({})));
        let UiEvent::HelperStarted {
            step,
            description,
            prompt,
            ..
        } = &s.on_event(&start("fan#0", json!("fork")))[0]
        else {
            panic!()
        };
        assert!(step.is_none() && description.is_none() && prompt.is_none());
        s.on_event(&end("fan#0", json!("ok")));
        assert!(
            !s.on_event(&agent_result("fan", &real("summary of all"), false))
                .iter()
                .any(|e| matches!(e, UiEvent::HelperAnswer { .. }))
        );
        assert!(s.agent_calls.is_empty());
    }

    #[test]
    fn held_agent_text_is_dropped_by_a_result_a_stop_and_a_fatal_error() {
        let mut s = in_turn();
        s.on_event(&agent_call("r", "fork", json!({})));
        s.on_event(&agent_result("r", "refused", true));
        assert!(s.agent_calls.is_empty());
        for stop in [true, false] {
            let mut s = in_turn();
            s.on_event(&agent_call("x", "fork", json!({})));
            s.on_event(&agent_call("y", "fork", json!({})));
            s.on_event(&start("y", json!("fork")));
            s.on_event(&progress("y", json!(1), json!("read"), json!(1)));
            assert!(
                !s.agent_calls.is_empty()
                    && !s.agent_results.is_empty()
                    && !s.progress_sent.is_empty()
            );
            if stop {
                s.stop(StopReason::ChelaEnded);
            } else {
                s.on_event(&json!({"type":"error","code":"x","fatal":true,"message":"m"}));
            }
            assert!(
                s.agent_calls.is_empty()
                    && s.agent_results.is_empty()
                    && s.progress_sent.is_empty(),
                "stop={stop}"
            );
        }
        // The end of a helper drops its progress memory.
        let mut s = in_turn();
        s.on_event(&start("p", json!("fork")));
        s.on_event(&progress("p", json!(1), json!("read"), json!(1)));
        assert_eq!(s.progress_sent.len(), 1);
        s.on_event(&end("p", json!("ok")));
        assert!(s.progress_sent.is_empty());
    }
    fn loaded_step(out: &[UiEvent]) -> Vec<&UiEvent> {
        out.iter()
            .filter(|e| matches!(e, UiEvent::ToolStarted { name, .. } if name == SKILL_LOADED_STEP))
            .collect()
    }

    #[test]
    fn skill_loaded_becomes_the_first_step_of_the_turn_that_follows() {
        let mut s = Session::default();
        // It arrives before the turn starts: nothing yet, the name waits for the turn.
        assert!(
            s.on_event(&json!({"type":"skill_loaded","name":"deploy"}))
                .is_empty()
        );
        let out = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                call("1", "read_file", "a.txt"),
            ],
        );
        assert!(matches!(out[0], UiEvent::TurnStarted));
        let UiEvent::ToolStarted {
            id,
            name,
            detail,
            command,
        } = &out[1]
        else {
            panic!("{out:?}")
        };
        assert_eq!(name, SKILL_LOADED_STEP);
        assert_eq!(detail.kind, ToolKind::Skill);
        assert_eq!(detail.subject.as_deref(), Some("deploy"));
        assert!(command.is_none());
        assert!(matches!(&out[2], UiEvent::ToolFinished { id: done, ok: true, .. } if done == id));
        // The call after it is a step of its own, and a socket attaching mid-turn sees both.
        assert!(matches!(&out[3], UiEvent::ToolStarted { name, .. } if name == "read_file"));
        let replay = s.view().replay();
        assert!(
            matches!(&replay[1], UiEvent::ToolStarted { name, .. } if name == SKILL_LOADED_STEP)
        );
        assert!(matches!(&replay[2], UiEvent::ToolFinished { ok: true, .. }));
        // It is for that turn only.
        let next = feed(
            &mut s,
            &[
                json!({"type":"turn_end","stop_reason":"done"}),
                json!({"type":"turn_start"}),
            ],
        );
        assert!(loaded_step(&next).is_empty(), "{next:?}");
    }

    #[test]
    fn a_skipped_duplicate_does_not_leave_its_skill_for_the_next_turn() {
        let mut s = Session::default();
        s.on_event(&json!({"type":"skill_loaded","name":"deploy"}));
        // chela ended the prompt without a turn of its own (a repeat of the message just sent).
        s.on_event(&json!({"type":"turn_end","stop_reason":"duplicate_skipped"}));
        let next = feed(
            &mut s,
            &[
                json!({"type":"turn_start"}),
                call("1", "read_file", "a.txt"),
            ],
        );
        assert!(loaded_step(&next).is_empty(), "{next:?}");
        assert!(s.view().steps.iter().all(|st| st.name != SKILL_LOADED_STEP));
    }

    #[test]
    fn skill_loaded_inside_a_running_turn_is_a_step_at_once() {
        let mut s = in_turn();
        let out = s.on_event(&json!({"type":"skill_loaded","name":"review:quick"}));
        assert_eq!(loaded_step(&out).len(), 1, "{out:?}");
        // Another one is another step with an id of its own.
        let again = s.on_event(&json!({"type":"skill_loaded","name":"review:quick"}));
        let (UiEvent::ToolStarted { id: a, .. }, UiEvent::ToolStarted { id: b, .. }) =
            (&out[0], &again[0])
        else {
            panic!()
        };
        assert_ne!(a, b);
    }

    #[test]
    fn only_a_plain_skill_name_is_shown() {
        const MARKER: &str = "ac21_marker /Users/someone";
        for name in [
            json!(MARKER),
            json!("Upper"),
            json!(""),
            json!("../x"),
            json!(null),
            json!(7),
            json!("a".repeat(65)),
        ] {
            let mut s = Session::default();
            assert!(
                s.on_event(&json!({"type":"skill_loaded","name":name}))
                    .is_empty()
            );
            let out = s.on_event(&json!({"type":"turn_start"}));
            assert_eq!(out, [UiEvent::TurnStarted], "{name}");
        }
        assert!(
            Session::default()
                .on_event(&json!({"type":"skill_loaded"}))
                .is_empty()
        );
    }

    #[test]
    fn a_refused_skill_is_one_fixed_error_and_never_chelas_message() {
        const MARKER: &str = "ac21_marker_skill";
        for code in ["unknown_skill", "skill_unreadable"] {
            let mut s = Session::default();
            s.on_event(&json!({"type":"skill_loaded","name":"deploy"}));
            let out = s.on_event(&json!({"type":"error","fatal":false,"code":code,"message":format!("unknown skill `{MARKER}`")}));
            assert_eq!(
                out,
                [UiEvent::Error {
                    code: code.into(),
                    id: None
                }]
            );
            assert!(!format!("{out:?}").contains(MARKER));
            // No turn, no step: the name that waited is gone.
            assert_eq!(
                s.on_event(&json!({"type":"turn_start"})),
                [UiEvent::TurnStarted]
            );
        }
        // A fatal one with such a code is an ordinary fatal error (its code is on the known list).
        let mut s = in_turn();
        let out = s.on_event(&json!({"type":"error","fatal":true,"code":"unknown_skill"}));
        assert!(out.iter().any(|e| matches!(e, UiEvent::TurnEnded { .. })));
    }

    #[test]
    fn skill_events_and_codes_are_on_the_known_lists() {
        assert_eq!(codes::event_type(Some("skill_loaded")), "skill_loaded");
        assert_eq!(codes::error_code(Some("unknown_skill")), "unknown_skill");
        assert_eq!(
            codes::error_code(Some("skill_unreadable")),
            "skill_unreadable"
        );
    }

    #[test]
    fn goal_states_are_matched_by_id_and_prove_support() {
        let mut s = Session::default();
        assert_eq!(s.goal_supported(), None);
        s.goal_show_sent("bridge-goal-1".into());
        assert!(s.goal_show_waiting());
        // A goal_state with no frame of ours is ignored.
        assert!(
            s.on_event(&json!({"type":"goal_state","input_id":"other","state":"set","text":"Wrong","saved":true}))
                .is_empty()
        );
        assert_eq!(s.goal_supported(), None);
        let out = s.on_event(&json!({"type":"goal_state","input_id":"bridge-goal-1","state":"set","text":"Sort photos","saved":false}));
        assert_eq!(
            out,
            [UiEvent::Goal {
                state: GoalState::Set,
                text: Some(GoalText("Sort photos".into())),
                saved: Some(false),
            }]
        );
        assert_eq!(s.goal_supported(), Some(true));
        assert_eq!(s.goal_state().unwrap().state, GoalState::Set);
        // The goal text never reaches Debug output.
        assert!(!format!("{out:?}").contains("Sort photos"));
        assert!(
            !format!("{:?}", s.goal_state().unwrap()).contains("Sort photos"),
            "goal Debug hid the text"
        );
        assert!(
            !format!(
                "{:?}",
                crate::protocol::UiCommand::SetGoal {
                    request: "r1".into(),
                    text: GoalText("hidden goal".into()),
                    generation: 0,
                }
            )
            .contains("hidden goal")
        );
        // No change, no second event.
        assert!(
            s.on_event(&json!({"type":"goal_state","input_id":"bridge-goal-1","state":"set","text":"Sort photos","saved":false}))
            .is_empty()
        );
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"goal","code":"ok"}))
                .is_empty()
        );
        assert!(!s.goal_show_waiting());
        s.goal_show_sent("bridge-goal-2".into());
        assert_eq!(
            s.on_event(&json!({"type":"goal_state","input_id":"bridge-goal-2","state":"none","text":"ignored","saved":true})),
            [UiEvent::Goal {
                state: GoalState::None,
                text: None,
                saved: None,
            }]
        );
        assert_eq!(s.goal_state().unwrap().state, GoalState::None);
        assert!(s.goal_state().unwrap().text.is_none());
    }

    #[test]
    fn goal_frames_settle_in_order_and_an_older_chela_is_not_asked_again() {
        let mut s = Session::default();
        s.goal_show_sent("bridge-goal-1".into());
        s.goal_change_sent("bridge-goal-2".into(), "change".into());
        assert_eq!(s.goal_change_request(), Some("change"));
        assert!(s.goal_changing());
        assert_eq!(
            s.on_event(&json!({"type":"goal_state","input_id":"bridge-goal-2","state":"set","text":"New goal","saved":true})),
            [UiEvent::Goal {
                state: GoalState::Set,
                text: Some(GoalText("New goal".into())),
                saved: Some(true),
            }]
        );
        // The first reply settles the oldest frame: the show.
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"goal","code":"ok"}))
                .is_empty()
        );
        assert_eq!(s.goal_change_request(), Some("change"));
        // The next settles the change by its command_reply code.
        assert_eq!(
            s.on_event(&json!({"type":"command_reply","command":"goal","code":"refused"})),
            [UiEvent::GoalResult {
                request: "change".into(),
                code: GoalResultCode::Refused,
            }]
        );
        assert!(!s.goal_changing());
        // A rejected ack settles its own frame (the change first here), not the oldest show.
        s.goal_show_sent("bridge-goal-show".into());
        s.goal_change_sent("bridge-goal-change-2".into(), "r2".into());
        assert_eq!(
            s.on_event(&json!({"type":"input_ack","input_id":"bridge-goal-change-2","status":"rejected","reason":"queue_full"})),
            [UiEvent::GoalResult {
                request: "r2".into(),
                code: GoalResultCode::Busy,
            }]
        );
        assert!(s.goal_show_waiting());
        assert!(!s.goal_changing());
        // An accepted ack settles nothing.
        assert!(
            s.on_event(
                &json!({"type":"input_ack","input_id":"bridge-goal-show","status":"accepted"})
            )
            .is_empty()
        );
        assert!(s.goal_show_waiting());

        // An older chela lists goal but sends command_reply without goal_state: not supported, offer nothing.
        let mut old = Session::default();
        old.goal_show_sent("bridge-goal-1".into());
        assert!(
            old.on_event(&json!({"type":"command_reply","command":"goal","code":"ok"}))
                .is_empty()
        );
        assert_eq!(old.goal_supported(), Some(false));
        assert!(old.goal_state().is_none());
        assert!(!old.goal_show_waiting());
    }

    #[test]
    fn each_goal_reply_code_is_told_as_it_is() {
        for (reply, expected) in [
            (json!("ok"), GoalResultCode::Done),
            (json!("refused"), GoalResultCode::Refused),
            (json!("failed"), GoalResultCode::Failed),
            (json!("a_later_code"), GoalResultCode::Unknown),
            (Value::Null, GoalResultCode::Unknown),
        ] {
            let mut s = Session::default();
            s.goal_change_sent("bridge-goal-1".into(), "r1".into());
            s.on_event(&json!({"type":"goal_state","input_id":"bridge-goal-1","state":"none"}));
            assert_eq!(
                s.on_event(&json!({"type":"command_reply","command":"goal","code":reply})),
                [UiEvent::GoalResult {
                    request: "r1".into(),
                    code: expected,
                }],
                "{reply}"
            );
        }
    }

    #[test]
    fn stopping_settles_a_goal_change_as_unknown_and_clears_its_frames() {
        let mut s = Session::default();
        s.goal_change_sent("bridge-goal-1".into(), "r1".into());
        s.goal_show_sent("bridge-goal-2".into());
        let out = s.stop(StopReason::ChelaEnded);
        let at = out
            .iter()
            .position(|event| {
                *event
                    == UiEvent::GoalResult {
                        request: "r1".into(),
                        code: GoalResultCode::Unknown,
                    }
            })
            .expect("goal result unknown before agent_stopped");
        assert!(matches!(out.last(), Some(UiEvent::AgentStopped { .. })));
        assert!(at < out.len() - 1);
        assert!(!s.goal_changing());
        assert!(!s.goal_show_waiting());
    }

    #[test]
    fn a_show_frame_that_was_not_written_is_forgotten() {
        let mut s = Session::default();
        s.goal_show_sent("bridge-goal-1".into());
        s.goal_show_failed("bridge-goal-1");
        assert!(!s.goal_show_waiting());
        s.goal_show_sent("bridge-goal-2".into());
        assert!(s.goal_show_waiting());
    }

    fn bg_ready(s: &mut Session, item_label: &str, target: &str) -> BackgroundTarget {
        s.set_bg_stop_supported(true);
        s.bg_show_sent("bridge-bg-1".into());
        let out = s.on_event(&json!({
            "type":"bg_state",
            "input_id":"bridge-bg-1",
            "state":"ok",
            "items":[{"kind":"monitor","id":"m1","label":item_label,"age_secs":10,"source":"session","target":target}],
            "queued":0,
            "omitted":0
        }));
        assert_eq!(out.len(), 1);
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );
        BackgroundTarget(target.into())
    }

    #[test]
    fn background_states_match_by_id_keep_started_ms_and_ages_do_not_emit() {
        let mut s = Session::default();
        s.set_bg_stop_supported(true);
        s.bg_show_sent("bridge-bg-1".into());
        // A bg_state that names no frame of ours is ignored.
        assert!(
            s.on_event(&json!({
                "type":"bg_state","input_id":"other","state":"ok","items":[],"queued":0,"omitted":0
            }))
            .is_empty()
        );
        assert_eq!(s.bg_supported(), None);

        let first = s.on_event(&json!({
            "type":"bg_state",
            "input_id":"bridge-bg-1",
            "state":"ok",
            "items":[
                {"kind":"monitor","id":"m1","label":"Watch the invoice folder","age_secs":10,"source":"session","target":"monitor:session:m1:100"},
                {"kind":"agent","id":"call-1","label":"","age_secs":3}
            ],
            "queued":1,
            "omitted":2,
            "lines":["never forwarded"]
        }));
        assert_eq!(s.bg_supported(), Some(true));
        assert_eq!(first.len(), 1);
        let UiEvent::Background {
            state,
            items,
            queued,
            omitted,
        } = &first[0]
        else {
            panic!("expected background event, got {:?}", first[0]);
        };
        assert_eq!(*state, BackgroundState::Ok);
        assert_eq!((*queued, *omitted), (1, 2));
        assert_eq!(items.len(), 2);
        let monitor = items
            .iter()
            .find(|i| i.kind == BackgroundKind::Monitor)
            .unwrap();
        assert_eq!(monitor.label.0, "Watch the invoice folder");
        assert_eq!(monitor.target.as_ref().unwrap().0, "monitor:session:m1:100");
        let agent = items
            .iter()
            .find(|i| i.kind == BackgroundKind::Agent)
            .unwrap();
        assert_eq!(agent.label.0, "");
        assert!(agent.target.is_none());
        let started = monitor.started_ms;
        // Labels and targets never reach Debug output.
        let debug = format!("{first:?}");
        assert!(!debug.contains("Watch the invoice folder"), "{debug}");
        assert!(!debug.contains("monitor:session:m1:100"), "{debug}");
        assert!(!format!("{:?}", monitor).contains("Watch the invoice folder"));
        assert!(!format!("{:?}", monitor).contains("monitor:session:m1:100"));
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );

        // Ages alone do not emit and never move `started_ms`.
        s.bg_show_sent("bridge-bg-2".into());
        let second = s.on_event(&json!({
            "type":"bg_state",
            "input_id":"bridge-bg-2",
            "state":"ok",
            "items":[
                {"kind":"monitor","id":"m1","label":"Watch the invoice folder","age_secs":40,"source":"session","target":"monitor:session:m1:100"},
                {"kind":"agent","id":"call-1","label":"","age_secs":33}
            ],
            "queued":1,
            "omitted":2
        }));
        assert!(second.is_empty(), "only ages changed: {second:?}");
        let kept = s.background_state().unwrap().items[0].started_ms;
        assert_eq!(kept, started);
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );

        // A different list emits once and keeps the old item's start.
        s.bg_show_sent("bridge-bg-3".into());
        let third = s.on_event(&json!({
            "type":"bg_state",
            "input_id":"bridge-bg-3",
            "state":"ok",
            "items":[
                {"kind":"monitor","id":"m1","label":"Watch the invoice folder","age_secs":50,"source":"session","target":"monitor:session:m1:100"},
                {"kind":"monitor","id":"m2","label":"Preview the web page","age_secs":2,"source":"bridge","target":"monitor:bridge:m2:200"}
            ],
            "queued":0,
            "omitted":0
        }));
        assert_eq!(third.len(), 1);
        let UiEvent::Background {
            items,
            queued,
            omitted,
            ..
        } = &third[0]
        else {
            panic!()
        };
        assert_eq!((*queued, *omitted), (0, 0));
        assert_eq!(items[0].started_ms, started);
        assert!(items[1].started_ms > started);
    }

    #[test]
    fn an_older_chela_is_not_asked_again_and_a_failed_show_is_forgotten() {
        let mut s = Session::default();
        s.bg_show_sent("bridge-bg-1".into());
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );
        assert_eq!(s.bg_supported(), Some(false));
        assert!(s.background_state().is_none());
        assert!(!s.bg_show_waiting());

        let mut s = Session::default();
        s.bg_show_sent("bridge-bg-1".into());
        s.bg_show_failed("bridge-bg-1");
        assert!(!s.bg_show_waiting());
        assert_eq!(s.bg_supported(), None);

        // A rejected ack forgets the show frame without proving support.
        s.bg_show_sent("bridge-bg-2".into());
        assert!(s.on_event(&json!({"type":"input_ack","input_id":"bridge-bg-2","status":"rejected","reason":"queue_full"})).is_empty());
        assert!(!s.bg_show_waiting());
        assert_eq!(s.bg_supported(), None);
    }

    #[test]
    fn target_is_offered_only_when_stop_is_supported_and_lists_are_capped() {
        let mut s = Session::default();
        s.bg_show_sent("bridge-bg-1".into());
        let out = s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-1","state":"ok",
            "items":[{"kind":"monitor","id":"m1","label":"x","age_secs":1,"source":"session","target":"monitor:session:m1:1"}],
            "queued":0,"omitted":0
        }));
        let UiEvent::Background { items, .. } = &out[0] else {
            panic!()
        };
        assert!(
            items[0].target.is_none(),
            "no bg_stop in commands means no target"
        );
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );

        let mut s = Session::default();
        s.set_bg_stop_supported(true);
        s.bg_show_sent("bridge-bg-1".into());
        let many: Vec<Value> = (0..55)
            .map(|i| json!({"kind":"monitor","id":format!("m{i}"),"label":"","age_secs":1,"source":"session","target":format!("t{i}")}))
            .collect();
        let out = s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-1","state":"ok","items":many,"queued":0,"omitted":0
        }));
        let UiEvent::Background { items, omitted, .. } = &out[0] else {
            panic!()
        };
        assert_eq!(items.len(), MAX_BACKGROUND_ITEMS);
        assert_eq!(*omitted, 5);
        // Unavailable replaces the rows and says so once.
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );
        s.bg_show_sent("bridge-bg-2".into());
        let out = s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-2","state":"unavailable","items":[],"queued":0,"omitted":0
        }));
        let UiEvent::Background { state, items, .. } = &out[0] else {
            panic!()
        };
        assert_eq!(*state, BackgroundState::Unavailable);
        assert!(items.is_empty());
        assert!(
            s.background_not_empty(),
            "unavailable is not a confirmed empty list"
        );
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );
        s.bg_show_sent("bridge-bg-3".into());
        assert!(s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-3","state":"unavailable","items":[],"queued":0,"omitted":0
        })).is_empty());
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );
        s.bg_show_sent("bridge-bg-4".into());
        assert!(s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-4","state":"ok","items":[],"queued":0,"omitted":0
        })).len() == 1);
        assert!(!s.background_not_empty());
    }

    #[test]
    fn stop_plans_only_listed_targets_and_marks_a_taken_stop() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop(
                "unknown",
                &BackgroundTarget("monitor:session:m1:999".into())
            ),
            BackgroundStopPlan::Answer(BackgroundStopCode::NotFound)
        ));
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        assert!(!s.bg_stopping(), "nothing was written yet");
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target.clone());
        assert!(s.bg_stopping());
        // The same request id is answered only once.
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Ignore
        ));
        // The engine's outcome names the target we sent; anything else it says is ignored.
        let out = s.on_event(&json!({
            "type":"bg_stopped","input_id":"bridge-bg-stop-1","target":"something else","outcome":"stopping"
        }));
        assert_eq!(out.len(), 2, "{out:?}");
        let UiEvent::Background { items, .. } = &out[0] else {
            panic!()
        };
        assert_eq!(items[0].stopping, Some(true));
        let UiEvent::BackgroundStop {
            request,
            target: got,
            code,
        } = &out[1]
        else {
            panic!()
        };
        assert_eq!(request, "r1");
        assert_eq!(got, &target);
        assert_eq!(*code, BackgroundStopCode::Stopping);
        assert!(!format!("{out:?}").contains("Watch files"));
        assert!(!format!("{out:?}").contains("monitor:session:m1:100"));
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg_stop","code":"ok"}))
                .is_empty()
        );
        // A second request for the target already stopping answers `stopping` without a write.
        assert!(matches!(
            s.plan_background_stop("r2", &target),
            BackgroundStopPlan::Answer(BackgroundStopCode::Stopping)
        ));
        // A fresh list that still lists the item keeps it stopping; a list without it clears the stop.
        s.bg_show_sent("bridge-bg-2".into());
        let out = s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-2","state":"ok",
            "items":[{"kind":"monitor","id":"m1","label":"Watch files","age_secs":20,"source":"session","target":"monitor:session:m1:100"}],
            "queued":0,"omitted":0
        }));
        assert!(out.is_empty(), "still stopping, nothing else changed");
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );
        s.bg_show_sent("bridge-bg-3".into());
        let out = s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-3","state":"ok","items":[],"queued":0,"omitted":0
        }));
        assert_eq!(out.len(), 1);
        assert!(!s.bg_stopping());
        assert!(matches!(
            s.plan_background_stop("r3", &target),
            BackgroundStopPlan::Answer(BackgroundStopCode::NotFound)
        ));
    }

    #[test]
    fn a_reused_id_is_a_new_item_and_only_monitors_offer_a_target() {
        // The item hides its label itself; the types must hide on their own too.
        assert_eq!(
            format!("{:?}", BackgroundLabel("Pay the invoice".into())),
            "BackgroundLabel(****)"
        );
        let mut s = Session::default();
        let before = now_ms();
        bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        let after = now_ms();
        let first = s.background_state().unwrap().items[0].started_ms;
        // `bg_ready` lists it as 10 seconds old.
        assert!(
            (before - 10_000..=after - 10_000).contains(&first),
            "{before} {first} {after}"
        );
        s.bg_show_sent("bridge-bg-2".into());
        let before = now_ms();
        s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-2","state":"ok",
            "items":[
                {"kind":"monitor","id":"m1","label":"Watch files","age_secs":1,"source":"session","target":"monitor:session:m1:200"},
                {"kind":"agent","id":"call-1","label":"","age_secs":1,"target":"monitor:session:m9:300"}
            ],
            "queued":0,"omitted":0
        }));
        let items = &s.background_state().unwrap().items;
        // The same id with another target is another command, with its own start.
        assert!(items[0].started_ms >= before - 1_000, "{items:?}");
        assert_eq!(
            items[0].target,
            Some(BackgroundTarget("monitor:session:m1:200".into()))
        );
        assert_eq!(items[1].kind, BackgroundKind::Agent);
        assert!(items[1].target.is_none(), "a helper can't be stopped alone");
    }

    #[test]
    fn a_stop_is_answered_once_and_only_by_its_own_event() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target);
        let event =
            |id: &str| json!({"type":"bg_stopped","input_id":id,"outcome":"already_finished"});
        assert!(s.on_event(&event("someone-else")).is_empty());
        assert_eq!(s.on_event(&event("bridge-bg-stop-1")).len(), 1);
        assert!(s.on_event(&event("bridge-bg-stop-1")).is_empty());
    }

    #[test]
    fn a_stop_while_the_list_is_unavailable_is_unavailable_not_gone() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        s.bg_show_sent("bridge-bg-2".into());
        s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-2","state":"unavailable","items":[],"queued":0,"omitted":0
        }));
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Answer(BackgroundStopCode::Unavailable)
        ));
    }

    #[test]
    fn every_stop_outcome_has_its_own_code() {
        for (outcome, code) in [
            ("stopping", BackgroundStopCode::Stopping),
            ("already_finished", BackgroundStopCode::AlreadyFinished),
            ("not_found", BackgroundStopCode::NotFound),
            ("unavailable", BackgroundStopCode::Unavailable),
            ("something new", BackgroundStopCode::Unknown),
        ] {
            let mut s = Session::default();
            let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
            s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target.clone());
            let out = s.on_event(
                &json!({"type":"bg_stopped","input_id":"bridge-bg-stop-1","outcome":outcome}),
            );
            assert_eq!(
                out.last(),
                Some(&UiEvent::BackgroundStop {
                    request: "r1".into(),
                    target,
                    code,
                }),
                "{outcome}"
            );
        }
    }

    #[test]
    fn an_answered_stop_is_not_answered_again_at_the_end_and_support_is_forgotten() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target);
        s.on_event(
            &json!({"type":"bg_stopped","input_id":"bridge-bg-stop-1","outcome":"already_finished"}),
        );
        // Its `command_reply` never came: the end must not answer the same request twice.
        assert!(s.finish_background(BackgroundStopCode::Unknown).is_empty());
        assert!(
            !s.bg_stop_supported,
            "the next child must offer the stop itself"
        );
    }

    #[test]
    fn waiting_work_alone_keeps_the_list_not_empty() {
        for (queued, omitted, expected) in [(0, 0, false), (1, 0, true), (0, 1, true)] {
            let mut s = Session::default();
            s.bg_show_sent("bridge-bg-1".into());
            s.on_event(&json!({
                "type":"bg_state","input_id":"bridge-bg-1","state":"ok","items":[],
                "queued":queued,"omitted":omitted
            }));
            assert_eq!(s.background_not_empty(), expected, "{queued} {omitted}");
        }
    }

    #[test]
    fn stop_outcomes_and_rejections_settle_once_and_process_end_clears_the_list() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Preview", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target.clone());
        let out = s.on_event(&json!({"type":"bg_stopped","input_id":"bridge-bg-stop-1","outcome":"already_finished"}));
        assert_eq!(
            out,
            [UiEvent::BackgroundStop {
                request: "r1".into(),
                target: target.clone(),
                code: BackgroundStopCode::AlreadyFinished,
            }]
        );
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg_stop","code":"ok"}))
                .is_empty()
        );
        assert!(!s.bg_stopping());

        // A rejected ack settles its own frame as unknown, without a second answer.
        assert!(matches!(
            s.plan_background_stop("r2", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-2".into(), "r2".into(), target.clone());
        assert_eq!(
            s.on_event(&json!({"type":"input_ack","input_id":"bridge-bg-stop-2","status":"rejected","reason":"queue_full"})),
            [UiEvent::BackgroundStop {
                request: "r2".into(),
                target: target.clone(),
                code: BackgroundStopCode::Unknown,
            }]
        );
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg_stop","code":"ok"}))
                .is_empty()
        );
        assert!(!s.bg_stopping());

        // Process end settles an open stop as unknown before agent_stopped and clears the list.
        assert!(matches!(
            s.plan_background_stop("r3", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-3".into(), "r3".into(), target.clone());
        let out = s.stop(StopReason::ChelaEnded);
        let at = out
            .iter()
            .position(|event| {
                *event
                    == UiEvent::BackgroundStop {
                        request: "r3".into(),
                        target: target.clone(),
                        code: BackgroundStopCode::Unknown,
                    }
            })
            .expect("stop result unknown before agent_stopped");
        assert!(matches!(out.last(), Some(UiEvent::AgentStopped { .. })));
        assert!(at < out.len() - 1);
        assert!(s.background_state().is_none());
        assert!(!s.bg_stopping());
    }

    #[test]
    fn a_replacement_clears_the_list_and_settles_stops_as_unknown() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Preview", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target.clone());
        assert_eq!(
            s.finish_background(BackgroundStopCode::Unknown),
            [UiEvent::BackgroundStop {
                request: "r1".into(),
                target: target.clone(),
                code: BackgroundStopCode::Unknown,
            }]
        );
        assert!(s.background_state().is_none());
        assert!(!s.bg_stopping());
        assert_eq!(
            s.bg_supported(),
            None,
            "the replacement child must prove support again"
        );
    }

    #[test]
    fn a_stop_that_was_answered_is_not_answered_again_when_its_command_is_rejected() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target);
        let answered = s.on_event(&json!({
            "type":"bg_stopped","input_id":"bridge-bg-stop-1","outcome":"stopping"
        }));
        assert!(
            matches!(answered.last(), Some(UiEvent::BackgroundStop { .. })),
            "{answered:?}"
        );
        let late = s.on_event(&json!({
            "type":"input_ack","input_id":"bridge-bg-stop-1","status":"rejected","reason":"queue_full"
        }));
        assert!(
            !late
                .iter()
                .any(|event| matches!(event, UiEvent::BackgroundStop { .. })),
            "{late:?}"
        );
    }

    #[test]
    fn a_second_request_joins_a_waiting_stop_and_both_are_answered() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target.clone());
        assert!(matches!(
            s.plan_background_stop("r2", &target),
            BackgroundStopPlan::Wait
        ));
        // A stop for something else does not join it: it would get this one's answer.
        assert!(matches!(
            s.plan_background_stop("r3", &BackgroundTarget("monitor:session:m2:100".into())),
            BackgroundStopPlan::Answer(BackgroundStopCode::NotFound)
        ));
        // A repeated id is ignored, even after it joined the waiting frame.
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Ignore
        ));
        assert!(matches!(
            s.plan_background_stop("r2", &target),
            BackgroundStopPlan::Ignore
        ));
        let out = s.on_event(&json!({
            "type":"bg_stopped","input_id":"bridge-bg-stop-1","outcome":"stopping"
        }));
        assert_eq!(out.len(), 3, "{out:?}");
        assert!(matches!(out[0], UiEvent::Background { .. }));
        assert_eq!(
            out[1],
            UiEvent::BackgroundStop {
                request: "r1".into(),
                target: target.clone(),
                code: BackgroundStopCode::Stopping,
            }
        );
        assert_eq!(
            out[2],
            UiEvent::BackgroundStop {
                request: "r2".into(),
                target: target.clone(),
                code: BackgroundStopCode::Stopping,
            }
        );
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg_stop","code":"ok"}))
                .is_empty()
        );
        assert!(
            s.on_event(&json!({
                "type":"bg_stopped","input_id":"bridge-bg-stop-1","outcome":"stopping"
            }))
            .is_empty(),
            "a repeated outcome answers nothing more"
        );
    }

    #[test]
    fn a_command_reply_alone_answers_both_requests_of_a_waiting_stop() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target.clone());
        assert!(matches!(
            s.plan_background_stop("r2", &target),
            BackgroundStopPlan::Wait
        ));
        assert_eq!(
            s.on_event(&json!({"type":"command_reply","command":"bg_stop","code":"ok"})),
            [
                UiEvent::BackgroundStop {
                    request: "r1".into(),
                    target: target.clone(),
                    code: BackgroundStopCode::Unknown,
                },
                UiEvent::BackgroundStop {
                    request: "r2".into(),
                    target: target.clone(),
                    code: BackgroundStopCode::Unknown,
                },
            ]
        );
        assert!(!s.bg_stopping());
    }

    #[test]
    fn finish_background_answers_both_requests_of_a_waiting_stop() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target.clone());
        assert!(matches!(
            s.plan_background_stop("r2", &target),
            BackgroundStopPlan::Wait
        ));
        assert_eq!(
            s.finish_background(BackgroundStopCode::Unavailable),
            [
                UiEvent::BackgroundStop {
                    request: "r1".into(),
                    target: target.clone(),
                    code: BackgroundStopCode::Unavailable,
                },
                UiEvent::BackgroundStop {
                    request: "r2".into(),
                    target: target.clone(),
                    code: BackgroundStopCode::Unavailable,
                },
            ]
        );
        assert!(s.background_state().is_none());
    }

    #[test]
    fn after_a_waiting_stop_is_settled_as_already_finished_a_new_request_sends_again() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target.clone());
        assert!(matches!(
            s.plan_background_stop("r2", &target),
            BackgroundStopPlan::Wait
        ));
        assert_eq!(
            s.on_event(&json!({
                "type":"bg_stopped","input_id":"bridge-bg-stop-1","outcome":"already_finished"
            })),
            [
                UiEvent::BackgroundStop {
                    request: "r1".into(),
                    target: target.clone(),
                    code: BackgroundStopCode::AlreadyFinished,
                },
                UiEvent::BackgroundStop {
                    request: "r2".into(),
                    target: target.clone(),
                    code: BackgroundStopCode::AlreadyFinished,
                },
            ]
        );
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg_stop","code":"ok"}))
                .is_empty()
        );
        assert!(matches!(
            s.plan_background_stop("r3", &target),
            BackgroundStopPlan::Send
        ));
    }

    #[test]
    fn a_taken_stop_is_remembered_across_an_unavailable_list() {
        let mut s = Session::default();
        let target = bg_ready(&mut s, "Watch files", "monitor:session:m1:100");
        assert!(matches!(
            s.plan_background_stop("r1", &target),
            BackgroundStopPlan::Send
        ));
        s.bg_stop_sent("bridge-bg-stop-1".into(), "r1".into(), target.clone());
        // A poll says the list is unavailable before chela reports the stop outcome.
        s.bg_show_sent("bridge-bg-2".into());
        let out = s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-2","state":"unavailable",
            "items":[],"queued":0,"omitted":0
        }));
        assert_eq!(out.len(), 1, "{out:?}");
        assert!(matches!(
            &out[0],
            UiEvent::Background {
                state: BackgroundState::Unavailable,
                ..
            }
        ));
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );
        let out = s.on_event(&json!({
            "type":"bg_stopped","input_id":"bridge-bg-stop-1","outcome":"stopping"
        }));
        assert_eq!(
            out,
            [UiEvent::BackgroundStop {
                request: "r1".into(),
                target: target.clone(),
                code: BackgroundStopCode::Stopping,
            }]
        );
        assert!(s.bg_stopping());
        // Remembered even while the list is unavailable.
        assert!(matches!(
            s.plan_background_stop("r2", &target),
            BackgroundStopPlan::Answer(BackgroundStopCode::Stopping)
        ));
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg_stop","code":"ok"}))
                .is_empty()
        );
        // The next ok list still lists the target: it shows as stopping.
        s.bg_show_sent("bridge-bg-3".into());
        let out = s.on_event(&json!({
            "type":"bg_state","input_id":"bridge-bg-3","state":"ok",
            "items":[{
                "kind":"monitor","id":"m1","label":"Watch files","age_secs":10,
                "source":"session","target":"monitor:session:m1:100"
            }],
            "queued":0,"omitted":0
        }));
        let UiEvent::Background { items, .. } = &out[0] else {
            panic!("expected background event, got {out:?}");
        };
        assert_eq!(items[0].stopping, Some(true));
        assert!(
            s.on_event(&json!({"type":"command_reply","command":"bg","code":"ok"}))
                .is_empty()
        );
        // A new request is answered stopping without a write.
        assert!(matches!(
            s.plan_background_stop("r3", &target),
            BackgroundStopPlan::Answer(BackgroundStopCode::Stopping)
        ));
    }
}
