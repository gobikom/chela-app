//! Drives one chela child: one driver task is the only writer to chela's stdin.
//! I-L: after the child exits, UI commands other than `preview` get `error{agent_stopped}`
//! (a `preview` is served until the task closes); no auto-restart.
//! Terminal state is state, not an event: `Handle::stopped` holds the reason once chela
//! is gone, so a controller that connects late or lags still learns it.
//! Invariant: chela's exit is reported as confirmed (`Teardown::Exited`) only after its OS
//! owner thread observed the exit. A caller deadline (`TimedOut`) and a bounded reap that
//! saw no exit (`Unconfirmed`, chela may still be running) stay distinct and visible.
use crate::{
    changes::ChangedFiles,
    child_owner::{Observer, Slot, Terminal, Watched},
    protocol::{
        BackgroundStopCode, CompactCode, CompactResult, GoalResult, GoalResultCode,
        ModelSwitchCode, PromptFate, SafetyLevel, SafetyOutcome, SteerCode, SteerResult,
        StopReason, Ticket, UiCommand, UiEvent, valid_prompt,
    },
    safety::{Background, Fresh, LaunchFailed, Relaunch, Replaceable, Safety, SessionId},
    session::{
        AUTO_DENY_PREFIX, BG_FRAME_PREFIX, BG_STOP_FRAME_PREFIX, BackgroundStopPlan,
        COMPACT_FRAME_PREFIX, GOAL_FRAME_PREFIX, MODEL_FRAME_PREFIX, ReplyError,
        STEER_FRAME_PREFIX, Session,
    },
    start_lists::{Lists, can_bg, can_bg_stop, can_compact, can_goal, can_steer, lists_from_start},
    usage::Usage,
    wire::{Events, Input, SandboxPreset, Wire},
};
use serde_json::json;
use std::{
    collections::VecDeque,
    fmt,
    future::Future,
    path::PathBuf,
    process::ExitStatus,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    sync::{broadcast, mpsc, oneshot, watch},
    task::JoinHandle,
};

/// `STOP_DEADLINE` and the desktop's `EXIT_WAIT` bound the caller's wait, not the
/// owner's reap. `TimedOut` means only that no exit was recorded by then: the owner may still
/// be ending chela normally. `KILL_MARGIN` reserves time for kill and observation; it is not a limit.
pub const STOP_DEADLINE: Duration = Duration::from_secs(10);
/// How long chela has to end by itself when a task is closed, before it is killed. A killed chela
/// holds its session for 120 s and `--continue` is refused for that long. Measured with chela
/// 1.64.0: idle it exits in under 1 s; interrupted during a command it kills the command at once
/// but exits only after 5 to 6 s, when its provider call has ended.
pub(crate) const CLOSE_GRACE: Duration = Duration::from_secs(8);
/// What of a caller's deadline is kept for the kill and for seeing the exit.
const KILL_MARGIN: Duration = Duration::from_secs(1);

/// The time chela gets to end by itself for a caller that waits until `deadline`.
fn grace_until(deadline: Instant) -> Duration {
    deadline
        .saturating_duration_since(Instant::now())
        .saturating_sub(KILL_MARGIN)
        .min(CLOSE_GRACE)
}

/// How a stop ended, as the OS owner observed it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Teardown {
    /// The owner observed chela's exit; nothing is left running.
    Exited(ExitStatus),
    /// No child was ever spawned.
    NotSpawned,
    /// The owner's bounded kill-and-reap ended without an exit: chela may still be running.
    Unconfirmed(String),
    /// The caller's deadline passed first; the owner may still confirm the exit later.
    TimedOut,
}

impl Teardown {
    /// `Err` unless the child is known to be gone.
    pub fn into_result(self) -> crate::Result<()> {
        match self {
            Self::Exited(_) | Self::NotSpawned => Ok(()),
            failed => Err(crate::error(&failed.to_string()).into()),
        }
    }

    /// The convenience path: logs an unconfirmed end instead of returning it.
    pub(crate) fn report(self) {
        if let Err(e) = self.into_result() {
            tracing::error!("{e}");
        }
    }
}

impl fmt::Display for Teardown {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Exited(status) => write!(f, "chela exited ({status})"),
            Self::NotSpawned => f.write_str("chela was never spawned"),
            Self::Unconfirmed(why) => {
                write!(
                    f,
                    "chela exit not confirmed ({why}); it may still be running"
                )
            }
            Self::TimedOut => {
                f.write_str("chela exit not observed before the deadline; it may still be running")
            }
        }
    }
}

/// Waits up to `deadline` for the owner's terminal record. The caller's timeout never
/// changes that record.
pub(crate) async fn observe(exit: &Observer, deadline: Duration) -> Teardown {
    match tokio::time::timeout(deadline, exit.terminal()).await {
        Ok(terminal) => teardown_of(terminal),
        Err(_) => Teardown::TimedOut,
    }
}

/// [`observe`] that blocks the calling OS thread instead: it needs no runtime progress.
/// `TimedOut` means the caller's `timeout` passed first; the record is unchanged.
#[cfg(all(test, unix))]
pub(crate) fn observe_blocking(exit: &Observer, timeout: Duration) -> Teardown {
    exit.wait_blocking(timeout)
        .map_or(Teardown::TimedOut, teardown_of)
}

pub(crate) fn observe_until(exit: &Observer, deadline: Instant) -> Teardown {
    exit.wait_until(deadline)
        .map_or(Teardown::TimedOut, teardown_of)
}

/// A task's outcome if it has already ended, read without a runtime and without waiting:
/// one poll with a no-op waker outside the caller's cooperative task budget.
/// `None` means the handle is still pending; a completed cancellation is a join error.
pub(crate) fn finished<T>(
    task: &mut JoinHandle<T>,
) -> Option<std::result::Result<T, tokio::task::JoinError>> {
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    let mut unbudgeted = tokio::task::unconstrained(task);
    match std::pin::Pin::new(&mut unbudgeted).poll(&mut cx) {
        std::task::Poll::Ready(outcome) => Some(outcome),
        std::task::Poll::Pending => None,
    }
}

/// Only an observed exit becomes `Exited`.
pub(crate) fn teardown_of(terminal: Terminal) -> Teardown {
    match terminal {
        Terminal::Exited { status, .. } => Teardown::Exited(status),
        Terminal::SpawnFailed(_) => Teardown::NotSpawned,
        Terminal::Unconfirmed { stop, last, .. } => {
            Teardown::Unconfirmed(format!("{last:?} after stop {stop:?}"))
        }
    }
}

/// Sent to each controller socket once, live or on attach (see `Handle::sandbox_unavailable`).
pub(crate) const SANDBOX_NOTICE: UiEvent = UiEvent::Activity {
    category: crate::protocol::ActivityCategory::SandboxUnavailable,
};

/// What a task's controller sockets are told on attach (`UiEvent::TaskInfo`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskInfo {
    /// Display form only (home as `~`); never used to spawn anything.
    pub folder: String,
    /// The preset chela was actually started with.
    pub sandbox: Option<crate::wire::SandboxPreset>,
    /// The id chela got as `--model` (an offered one, or the launch model), or empty when the
    /// launch model fails the catalog's id rule ([`crate::models::shown`]).
    pub model: String,
    pub provider: crate::models::Provider,
    /// Never `On` or `Unmet` on Linux, where every task has the channel.
    pub ask: crate::folder::AskCommands,
}

impl TaskInfo {
    pub(crate) fn event(&self, counts: Counts, lists: &Lists) -> UiEvent {
        UiEvent::TaskInfo {
            folder: self.folder.clone(),
            sandbox: self.sandbox,
            confined: crate::wire::confines(self.sandbox),
            model: self.model.clone(),
            provider: self.provider,
            // Added from the current model state by `server::info_frame`.
            pictures: None,
            ask_commands: (self.ask == crate::folder::AskCommands::On).then_some(true),
            ask_unmet: (self.ask == crate::folder::AskCommands::Unmet).then_some(true),
            skills: counts.skills,
            connectors: counts.connectors,
            skill_list: lists.skills.clone(),
            agent_list: lists.agents.clone(),
            instructions: lists.instructions.clone(),
            skill_details: Some(true),
            skill_prompts: lists.skill_prompts.then_some(true),
            skills_on_claude_code: lists.skills_on_claude_code.then_some(true),
            was_writable: lists.was_writable.then_some(true),
            history_id: lists.history_id.clone(),
            switch_from: lists.switch_from.clone(),
            switch_unmet: lists.switch_unmet.then_some(true),
            switch_unchecked: lists.switch_unchecked.then_some(true),
            // Added to the frame from the running state (`server::info_frame`).
            switch_pending: Vec::new(),
            can_compact: lists.can_compact.then_some(true),
            compact_request: None,
            compact_result: None,
            can_steer: lists.can_steer.then_some(true),
            steer_request: None,
            steer_result: None,
            goal: None,
            goal_request: None,
            goal_result: None,
            background: None,
        }
    }
}

/// How many folder skills and connected MCP servers chela reported in its `process_start`
/// (item 7, D2). Only [`counts_from_start`] makes one, so no caller can set them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Counts {
    pub(crate) skills: Option<u16>,
    pub(crate) connectors: Option<u16>,
}

/// A shown count is at most this; chela's own number can be larger.
pub(crate) const MAX_COUNT: u16 = 9999;

/// The [`Counts`] in chela's `process_start`: only `skill_count` and `mcp_server_count`
/// are read, and only a JSON non-negative integer counts (clamped to [`MAX_COUNT`]). Anything else
/// (missing, negative, a float, a string) is `None`. No string from `process_start` is kept.
pub(crate) fn counts_from_start(start: &serde_json::Value) -> Counts {
    let count = |key: &str| {
        start
            .get(key)
            .and_then(serde_json::Value::as_u64)
            .map(|n| u16::try_from(n.min(u64::from(MAX_COUNT))).unwrap_or(MAX_COUNT))
    };
    Counts {
        skills: count("skill_count"),
        connectors: count("mcp_server_count"),
    }
}

pub struct Handle {
    pub commands: mpsc::Sender<UiCommand>,
    pub events: broadcast::Sender<UiEvent>,
    /// `Some(reason)` once chela is gone (or the driver died). Never reset.
    pub stopped: watch::Sender<Option<StopReason>>,
    /// Whether an unresolved approval is observed (see `Session::waiting`); `false` once chela
    /// is gone. A read-only mirror for controller sockets; it answers nothing.
    pub approval: watch::Sender<bool>,
    /// `true` once chela reported it cannot confine commands to the project folder. Never
    /// reset; late joiners read it so the notice reaches every controller socket once.
    pub sandbox_unavailable: watch::Sender<bool>,
    /// The files chela's file tools changed in this task (item 5; see `Session::changes`). A
    /// read-only mirror for controller sockets; kept after chela is gone.
    pub changes: watch::Sender<ChangedFiles>,
    /// In-memory token totals for the task, shared by successive chela processes.
    pub(crate) usage: watch::Sender<Usage>,
    /// The running turn's steps and model switch (#467), mirrored for sockets that attach mid-turn.
    pub turn: watch::Sender<crate::turn_view::TurnView>,
    /// How many baseline walks have resolved (complete or not) in this task; `None` where the
    /// folder is not compared. Lets a test write its fixture only once the turn's baseline is
    /// taken. Read by nothing in the bridge.
    #[doc(hidden)]
    pub baselines: Option<watch::Sender<u64>>,
    /// Test hooks like `baselines`: how many comparisons the driver has taken in, and how many
    /// prompts a rejecting ack has dropped. Read by nothing in the bridge.
    #[doc(hidden)]
    pub compared: Option<watch::Sender<u64>>,
    #[doc(hidden)]
    pub dropped: Option<watch::Sender<u64>>,
    /// Counts turns that ended with no comparison to make (a tainted turn, or a baseline that
    /// was dropped, still pending or failed): the positive "no rows" decision.
    #[doc(hidden)]
    pub skipped: Option<watch::Sender<u64>>,
    /// `true` once the bridge is stopping: every controller socket then closes, whatever
    /// sender references its peer task still holds.
    pub(crate) closing: Arc<AtomicBool>,
    /// Closes managed prompt admission atomically with the driver taking its terminal queue.
    pub(crate) prompt_admission: Arc<std::sync::Mutex<bool>>,
    task: JoinHandle<()>,
    /// What a controller tells a socket about the task; republished when its Safety changes.
    pub(crate) published: watch::Sender<Published>,
    /// The Safety state (#559), once there is one to tell.
    pub(crate) safety: watch::Sender<Option<UiEvent>>,
    /// The only stop-capable handle on chela, held outside every task (the driver has a
    /// `Weak`), so a cancelled or stalled task cannot take it away. Dropping it stops chela.
    owner: Arc<Slot>,
}

/// The facts a controller socket is told, as they are for the chela running now.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Published {
    /// The `task_info` frame.
    pub(crate) info: String,
    /// Say that this task cannot ask for approval: chela runs without `--approval-channel`, and
    /// not because the task is Allow all (which never asks and may do everything, so the notice
    /// would be untrue).
    pub(crate) no_approval_notice: bool,
    /// The model chela was started with, when the model can be changed during the task.
    pub(crate) switch_from: Option<String>,
    pub(crate) can_compact: bool,
    /// This chela lists `goal` in `process_start.commands`.
    pub(crate) can_goal: bool,
    /// This chela lists `bg` in `process_start.commands`.
    pub(crate) can_bg: bool,
    /// This chela lists `bg_stop` in `process_start.commands`.
    pub(crate) can_bg_stop: bool,
    pub(crate) can_steer: bool,
    /// Fences compact, steer and goal across pending Safety changes and replacement children.
    pub(crate) compact_generation: u64,
}

fn published(info: &TaskInfo, approval_channel: bool, counts: Counts, lists: &Lists) -> Published {
    Published {
        info: crate::server::to_json(&info.event(counts, lists)),
        no_approval_notice: !approval_channel
            && info.sandbox != Some(crate::wire::SandboxPreset::AllowAll),
        switch_from: lists.switch_from.clone(),
        can_compact: lists.can_compact,
        can_goal: lists.can_goal,
        can_bg: lists.can_bg,
        can_bg_stop: lists.can_bg_stop,
        can_steer: lists.can_steer,
        compact_generation: 0,
    }
}

impl Handle {
    pub(crate) fn child_observer(&self) -> Watched {
        self.owner.watched()
    }

    #[cfg(all(test, unix))]
    pub(crate) fn with_test_owner(owner: crate::child_owner::Owner, task: JoinHandle<()>) -> Self {
        let info = TaskInfo {
            folder: "/w".into(),
            sandbox: None,
            model: "m1".into(),
            provider: crate::models::Provider::Anthropic,
            ask: Default::default(),
        };
        Self {
            published: watch::channel(published(&info, true, Counts::default(), &Lists::default()))
                .0,
            safety: watch::channel(None).0,
            commands: mpsc::channel(1).0,
            events: broadcast::channel(1).0,
            stopped: watch::channel(None).0,
            approval: watch::channel(false).0,
            sandbox_unavailable: watch::channel(false).0,
            changes: watch::channel(ChangedFiles::default()).0,
            usage: watch::channel(Usage::default()).0,
            turn: watch::channel(crate::turn_view::TurnView::default()).0,
            baselines: None,
            compared: None,
            dropped: None,
            skipped: None,
            prompt_admission: Arc::default(),
            closing: Arc::new(AtomicBool::new(false)),
            task,
            owner: Slot::new(owner),
        }
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn child_stop_requested(&self) -> bool {
        self.owner.stop_requested()
    }

    /// Asks chela to end, without touching its controller: no new command starts, the driver
    /// closes it (see [`end_chela`]), and it is killed after [`CLOSE_GRACE`]. Does not wait.
    pub(crate) fn request_child_stop(&self) {
        self.owner.close_within(CLOSE_GRACE);
    }

    /// [`Handle::request_child_stop`] with the controller sockets closing too.
    fn request_close(&self, grace: Duration) {
        self.closing.store(true, Ordering::Relaxed);
        self.owner.close_within(grace);
    }

    /// Kills chela now and publishes the controller stop, before runtime teardown.
    pub(crate) fn request_stop(&self) {
        self.owner.stop();
        self.closing.store(true, Ordering::Relaxed);
    }

    pub fn abort(&self) {
        self.request_stop();
        self.task.abort();
    }

    /// Closes chela (see [`Handle::request_child_stop`]), waits up to [`STOP_DEADLINE`] for the
    /// OS owner to observe its exit, then stops the driver.
    pub async fn shutdown(self) -> Teardown {
        self.request_close(CLOSE_GRACE);
        let _ = tokio::time::timeout(STOP_DEADLINE, self.owner.watched().terminal()).await;
        self.abort();
        if let Err(e) = self.task.await
            && e.is_panic()
        {
            tracing::warn!("the chela supervisor task panicked: {e}");
        }
        match tokio::time::timeout(STOP_DEADLINE, self.owner.watched().terminal()).await {
            Ok(terminal) => teardown_of(terminal),
            Err(_) => Teardown::TimedOut,
        }
    }

    /// [`Handle::shutdown`] for a plain OS thread: asks chela to end, then blocks up to
    /// `timeout` for the OS owner without joining the driver task. It needs no runtime
    /// progress: without it chela is only not closed politely, and is killed in time. The
    /// driver's cancellation and the socket closes are only scheduled: a stalled runtime runs
    /// them later, and an observed exit does not certify them.
    pub(crate) fn stop_blocking(self, timeout: Duration) -> Teardown {
        let grace = grace_until(Instant::now() + timeout);
        self.stop_and_observe(grace, |child| {
            child
                .wait_blocking(timeout)
                .map_or(Teardown::TimedOut, teardown_of)
        })
    }

    pub(crate) fn stop_until(self, deadline: Instant) -> Teardown {
        self.stop_and_observe(grace_until(deadline), |child| {
            child
                .wait_until(deadline)
                .map_or(Teardown::TimedOut, teardown_of)
        })
    }

    fn stop_and_observe(
        self,
        grace: Duration,
        wait: impl FnOnce(&Watched) -> Teardown,
    ) -> Teardown {
        self.request_close(grace);
        let end = wait(&self.owner.watched());
        // Kills a chela that is still there, after the wait.
        self.abort();
        let mut task = self.task;
        if let Some(Err(e)) = finished(&mut task)
            && e.is_panic()
        {
            tracing::warn!("the chela supervisor task panicked: {e}");
        }
        end
    }
}

/// `root` is the canonical work folder chela runs in, used as text only to show changed files
/// relative to it (`None`: unknown; absolute file-tool paths then count as outside).
pub fn spawn(wire: Wire, info: TaskInfo, root: Option<PathBuf>) -> Handle {
    spawn_with_preview_limits(
        wire,
        info,
        root,
        crate::preview::global_slots(),
        crate::preview::READ_WAIT,
    )
}

/// [`spawn`] with the counter of preview reads in flight and how long a request waits for its
/// read chosen: the product shares one counter among all tasks and waits 2 s; a test gives its own
/// counter (so that tests running side by side never take each other's slots) and a long wait (so
/// a slow runner cannot turn a read into `unavailable`).
#[doc(hidden)]
pub fn spawn_with_preview_limits(
    wire: Wire,
    info: TaskInfo,
    root: Option<PathBuf>,
    slots: &'static std::sync::atomic::AtomicUsize,
    wait: Duration,
) -> Handle {
    spawn_task(
        wire,
        info,
        root,
        slots,
        wait,
        None,
        None,
        None,
        None,
        BackgroundPoll::default(),
    )
}

/// [`spawn_with_preview_limits`] with the background poll intervals chosen by a test.
#[doc(hidden)]
pub fn spawn_with_preview_limits_and_poll(
    wire: Wire,
    info: TaskInfo,
    root: Option<PathBuf>,
    slots: &'static std::sync::atomic::AtomicUsize,
    wait: Duration,
    bg_poll: BackgroundPoll,
) -> Handle {
    spawn_task(
        wire, info, root, slots, wait, None, None, None, None, bg_poll,
    )
}

/// [`spawn`] for a task whose chela said the id of its conversation (never a bot's).
pub(crate) fn spawn_known(
    wire: Wire,
    info: TaskInfo,
    root: Option<PathBuf>,
    session: Option<SessionId>,
    continuing: Option<crate::journal::Continuation>,
    files: Option<crate::prompt_file_protocol::TaskFiles>,
) -> Handle {
    spawn_task(
        wire,
        info,
        root,
        crate::preview::global_slots(),
        crate::preview::READ_WAIT,
        None,
        session,
        continuing,
        files,
        BackgroundPoll::default(),
    )
}

/// [`spawn`] for a task whose Safety can be changed while it runs (#559).
pub(crate) fn spawn_replaceable(
    wire: Wire,
    info: TaskInfo,
    root: Option<PathBuf>,
    replaceable: Replaceable,
    continuing: Option<crate::journal::Continuation>,
    files: Option<crate::prompt_file_protocol::TaskFiles>,
) -> Handle {
    let session = replaceable.session.clone();
    spawn_task(
        wire,
        info,
        root,
        crate::preview::global_slots(),
        crate::preview::READ_WAIT,
        Some(replaceable),
        session,
        continuing,
        files,
        BackgroundPoll::default(),
    )
}

#[allow(clippy::too_many_arguments)] // one start, one call site each
fn spawn_task(
    wire: Wire,
    info: TaskInfo,
    root: Option<PathBuf>,
    slots: &'static std::sync::atomic::AtomicUsize,
    wait: Duration,
    replaceable: Option<Replaceable>,
    session: Option<SessionId>,
    continuing: Option<crate::journal::Continuation>,
    files: Option<crate::prompt_file_protocol::TaskFiles>,
    bg_poll: BackgroundPoll,
) -> Handle {
    let watch = FolderWatch::of(&wire.folder, info.sandbox);
    let preview = preview_pin(&wire.folder, info.sandbox, slots, wait);
    let mut lists = lists_from_start(&wire.start);
    let usage = watch::channel(Usage::new(continuing.is_some())).0;
    let journal = match continuing {
        Some(continuing) => crate::journal::Journal::continuing(continuing, &info.folder),
        None => crate::journal::Journal::open(&info.folder),
    };
    lists.history_id = journal.as_ref().map(|j| j.id().to_owned());
    if let (Some(journal), Some(session)) = (&journal, &session) {
        journal.engine(session.as_str(), wire.folder.path());
    }
    match wire.set_model {
        Some(true) => {
            lists.switch_from = Some(info.model.clone()).filter(|model| !model.is_empty());
        }
        Some(false) => lists.switch_unmet = true,
        None => lists.switch_unchecked = true,
    }
    let skill_root = launch_pin(&wire.folder, slots, wait);
    let skill_launch = Arc::new(match (&skill_root, &lists.skills) {
        (Some(source), Some(list)) => crate::skill_info::snapshot_launch(&source.pin, &list.items),
        _ => crate::skill_info::Launch::new(),
    });
    let baselines = watch.as_ref().map(|w| w.resolved.clone());
    let compared = watch.as_ref().map(|w| w.compared.clone());
    let dropped = watch.as_ref().map(|w| w.dropped.clone());
    let skipped = watch.as_ref().map(|w| w.skipped.clone());
    let counts = counts_from_start(&wire.start);
    let (commands, rx) = mpsc::channel(32);
    let (events, _) = broadcast::channel(256);
    let (stopped, _) = watch::channel(None);
    let (approval, _) = watch::channel(false);
    let (sandbox_unavailable, _) = watch::channel(false);
    let (changes, _) = watch::channel(ChangedFiles::default());
    let (turn, _) = watch::channel(crate::turn_view::TurnView {
        pictures: wire.events.pictures,
        ..Default::default()
    });
    let prompt_admission = Arc::new(std::sync::Mutex::new(false));
    let closing = Arc::new(AtomicBool::new(false));
    let approval_channel = wire.approval_channel;
    let owner = wire.owner;
    let (published_tx, _) = watch::channel(published(&info, approval_channel, counts, &lists));
    let changer = replaceable.and_then(|replaceable| {
        Changer::new(replaceable, &info, approval_channel, counts, lists.clone())
    });
    // A chat that cannot change its level says nothing about it, as before.
    let (safety, _) = watch::channel(changer.as_ref().and_then(Changer::first_event));
    let task = tokio::spawn(supervise(
        Arc::downgrade(&owner),
        owner.current(),
        wire.events,
        wire.input,
        rx,
        events.clone(),
        Shared {
            stopped: stopped.clone(),
            approval: approval.clone(),
            sandbox_unavailable: sandbox_unavailable.clone(),
            changes: changes.clone(),
            usage: usage.clone(),
            turn: turn.clone(),
            prompt_admission: prompt_admission.clone(),
            closing: closing.clone(),
            root,
            allow_all: info.sandbox == Some(crate::wire::SandboxPreset::AllowAll),
            watch,
            preview,
            skills: lists.skills.clone(),
            skill_root,
            skill_launch,
            agents: lists
                .agents
                .as_ref()
                .map(|l| l.items.iter().map(|i| i.name.clone()).collect())
                .unwrap_or_default(),
            skill_prompts: lists.skill_prompts,
            files,
            journal,
            published: published_tx.clone(),
            safety: safety.clone(),
            bg_poll,
        },
        changer,
    ));
    Handle {
        published: published_tx,
        safety,
        commands,
        events,
        stopped,
        approval,
        sandbox_unavailable,
        changes,
        usage,
        turn,
        baselines,
        compared,
        dropped,
        skipped,
        prompt_admission,
        closing,
        task,
        owner,
    }
}

/// The state the driver publishes for controller sockets.
#[derive(Clone)]
struct Shared {
    stopped: watch::Sender<Option<StopReason>>,
    approval: watch::Sender<bool>,
    sandbox_unavailable: watch::Sender<bool>,
    changes: watch::Sender<ChangedFiles>,
    usage: watch::Sender<Usage>,
    turn: watch::Sender<crate::turn_view::TurnView>,
    prompt_admission: Arc<std::sync::Mutex<bool>>,
    /// The task is closing (`Handle::abort`): the one thing that refuses a preview (#268).
    closing: Arc<AtomicBool>,
    /// The task's canonical work folder, for `Session::with_root`.
    root: Option<PathBuf>,
    /// The task runs Allow all ([`Session::set_allow_all`]).
    allow_all: bool,
    /// Set when the folder is compared before and after each turn (#215).
    watch: Option<FolderWatch>,
    /// The launch-pinned folder a file preview reads from (#214); `None`: no preview.
    preview: Option<crate::preview::Source>,
    /// The skills chela reported at start: a `skill_info` is answered only for a name in it, and its
    /// source says which file to read (D2).
    skills: Option<crate::protocol::SkillList>,
    /// The launch pin skill descriptions are read from. Unlike `preview` it exists for every
    /// sandbox preset, a Read only task included (a read follows no link and writes nothing).
    skill_root: Option<crate::preview::Source>,
    /// What the launch folder held for each listed skill when the task started: a description is
    /// read only from a file that is still exactly that one (see `skill_info`).
    skill_launch: Arc<crate::skill_info::Launch>,
    /// The agent names chela listed in `process_start.agents`: the only custom helper names the page may be told.
    agents: Vec<String>,
    /// chela takes a prompt's `skill` (chela >= 1.62.0). Otherwise the bridge writes `/name args` as the text.
    skill_prompts: bool,
    files: Option<crate::prompt_file_protocol::TaskFiles>,
    /// The host's safety copy of this open chat (#488), if it keeps one.
    journal: Option<Arc<crate::journal::Journal>>,
    published: watch::Sender<Published>,
    safety: watch::Sender<Option<UiEvent>>,
    /// How often the driver asks for the background list (injectable for tests).
    bg_poll: BackgroundPoll,
}

/// What the driver keeps to change a task's Safety level (#559).
struct Changer {
    safety: Safety,
    relaunch: Arc<Relaunch>,
    /// The model the running chela was started with.
    model: String,
    session: Option<SessionId>,
    info: TaskInfo,
    /// The task was to ask before commands and could not. It ends when chela does ask, or when
    /// the person turns asking off: in a change that is made, or for the level in use. A change
    /// to Allow all, or one that fails, leaves it. (Send stops being held when the person turns
    /// the setting off.)
    unmet: bool,
    approval_channel: bool,
    counts: Counts,
    lists: Lists,
}

impl Changer {
    fn new(
        replaceable: Replaceable,
        info: &TaskInfo,
        approval_channel: bool,
        counts: Counts,
        lists: Lists,
    ) -> Option<Self> {
        let level = SafetyLevel {
            sandbox: info.sandbox?,
            ask: info.ask == crate::folder::AskCommands::On,
        };
        let changeable = !replaceable.bot && replaceable.session.is_some();
        let unmet = info.ask == crate::folder::AskCommands::Unmet;
        let mut safety = Safety::new(level, changeable);
        safety.remember_asking(unmet);
        Some(Self {
            safety,
            relaunch: replaceable.relaunch,
            model: replaceable.model,
            session: replaceable.session,
            info: info.clone(),
            unmet,
            approval_channel,
            counts,
            lists,
        })
    }

    /// What the running chela was started with, and whether it does ask.
    fn running(&self) -> SafetyLevel {
        SafetyLevel {
            sandbox: self.safety.level.sandbox,
            ask: self.info.ask == crate::folder::AskCommands::On,
        }
    }

    /// What the chat says about asking, for a chela started again on `channel` at `level`.
    fn asking(
        &mut self,
        channel: crate::wire::Channel,
        level: SafetyLevel,
    ) -> crate::folder::AskCommands {
        use crate::folder::AskCommands;
        let ask = crate::safety::ask_of(channel, level.ask);
        self.unmet = match ask {
            AskCommands::On => false,
            AskCommands::Unmet => true,
            AskCommands::Off => self.unmet,
        };
        // Allow all never asks: there is nothing unmet to tell of while it is in force.
        if self.unmet && level.sandbox != SandboxPreset::AllowAll {
            AskCommands::Unmet
        } else {
            ask
        }
    }

    fn first_event(&self) -> Option<UiEvent> {
        let event = self.safety.event(None);
        matches!(
            event,
            UiEvent::Safety {
                changeable: true,
                ..
            }
        )
        .then_some(event)
    }
}

/// How the replacement of a task's chela ended.
enum Replaced {
    /// Running at the level asked for.
    Changed(Box<Fresh>),
    /// Running at the level it had: the one asked for did not start, and why.
    Kept(Box<Fresh>, SafetyOutcome),
    /// Nothing is running.
    Lost,
}

/// How often chela's processes are looked at during a reply.
const TURN_LOOK: Duration = Duration::from_millis(100);
/// The same between replies, while a change waits for a command.
const COMMAND_LOOK: Duration = Duration::from_secs(1);

/// How often the driver asks chela for its background list (`bg`): every 5 s while a reply
/// runs or the last list was not empty, every second while a stop is under way.
#[derive(Clone, Copy, Debug)]
pub struct BackgroundPoll {
    pub poll: Duration,
    pub stop: Duration,
}

impl Default for BackgroundPoll {
    fn default() -> Self {
        Self {
            poll: Duration::from_secs(5),
            stop: Duration::from_secs(1),
        }
    }
}

/// Closes the running chela and starts it again at `to`, or else at `from`. The old one is seen
/// to exit before another is started, so a chat never has two.
#[allow(clippy::too_many_arguments)] // each is one independent fact about the replacement
async fn replace_chela(
    slot: &Weak<Slot>,
    replacing: &Arc<crate::child_owner::Replacing>,
    input: &mut Input,
    lines: &mut mpsc::Receiver<(serde_json::Value, bool)>,
    usage: &watch::Sender<Usage>,
    changer: &Changer,
    model: &str,
    session: &SessionId,
    to: SafetyLevel,
) -> Replaced {
    const CLOSE_WAIT: Duration = Duration::from_secs(5);
    let Some(old) = slot.upgrade().map(|slot| slot.current()) else {
        return Replaced::Lost;
    };
    let mut unread = tokio::time::timeout(CLOSE_WAIT, close_input(input, lines))
        .await
        .is_err();
    if observe(&old, CLOSE_WAIT).await == Teardown::TimedOut {
        if let Some(slot) = slot.upgrade() {
            slot.stop_current_unless_closing();
        }
    } else if unread {
        // Slow, but not killed: only an output that still has no end is lost.
        unread = tokio::time::timeout(CLOSE_WAIT, drain(lines))
            .await
            .is_err();
    }
    if unread {
        usage.send_if_modified(Usage::output_lost);
    }
    if !matches!(observe(&old, STOP_DEADLINE).await, Teardown::Exited(_)) {
        return Replaced::Lost;
    }
    let from = changer.safety.level;
    let relaunch = &changer.relaunch;
    let base = changer.model.as_str();
    match relaunch
        .launch_for(slot, replacing, base, model, to, session)
        .await
    {
        Ok(fresh) => Replaced::Changed(Box::new(fresh)),
        Err(LaunchFailed::Stuck) => Replaced::Lost,
        Err(
            failed @ (LaunchFailed::Gone | LaunchFailed::CannotAsk | LaunchFailed::AskUnanswered),
        ) => {
            tracing::warn!("chela did not start at the new Safety level");
            let why = match failed {
                LaunchFailed::CannotAsk => SafetyOutcome::CannotAsk,
                LaunchFailed::AskUnanswered => SafetyOutcome::AskUnanswered,
                _ => SafetyOutcome::Kept,
            };
            match relaunch
                .launch_for(slot, replacing, base, model, from, session)
                .await
            {
                Ok(fresh) => Replaced::Kept(Box::new(fresh), why),
                Err(_) => Replaced::Lost,
            }
        }
    }
}

fn read_events(
    mut chela: Events,
    usage: watch::Sender<Usage>,
) -> (mpsc::Receiver<(serde_json::Value, bool)>, AbortOnDrop) {
    let (tx, lines) = mpsc::channel(64);
    // Abort-on-drop: if the driver is dropped the reader dies with it.
    let reader = AbortOnDrop(tokio::spawn(async move {
        while let Some(event) = chela.next_event_with_origin().await {
            // Count at the source, including the old process's tail drained during a Safety restart.
            usage.send_if_modified(|totals| totals.observe(&event.0));
            if event.0["type"] == "provider_usage" {
                continue;
            }
            if tx.send(event).await.is_err() {
                break;
            }
        }
    }));
    (lines, reader)
}

/// The most prompts held back behind a waiting Safety change.
const MAX_HELD: usize = 32;

/// The pin a preview reads from: the very folder chela was started in, whatever its sandbox
/// confines (a read follows no link and holds the handle, so it needs no confinement), but not
/// for a read-only task (nothing in it can have changed), and not where there are no handles.
fn preview_pin(
    folder: &crate::folder::Pinned,
    sandbox: Option<crate::wire::SandboxPreset>,
    slots: &'static std::sync::atomic::AtomicUsize,
    wait: Duration,
) -> Option<crate::preview::Source> {
    if sandbox == Some(crate::wire::SandboxPreset::ReadOnly) {
        return None;
    }
    launch_pin(folder, slots, wait)
}

/// The launch-pinned folder as a read source, whatever the sandbox preset.
fn launch_pin(
    folder: &crate::folder::Pinned,
    slots: &'static std::sync::atomic::AtomicUsize,
    wait: Duration,
) -> Option<crate::preview::Source> {
    let pin = Arc::new(crate::snapshot::Pin::of(folder)?);
    let root = folder.path().to_string_lossy().into();
    Some(crate::preview::Source {
        pin,
        slots,
        wait,
        root,
    })
}

/// Answers one `preview` command (#214) without waiting for the read: the reply is sent from its
/// own task. Refusals are decided from the bridge's own list and name rule before any
/// filesystem call. Only a fixed code is ever logged, never a path or content (rule #21).
fn preview_request(
    state: &Shared,
    busy: &Arc<AtomicBool>,
    out: &broadcast::Sender<UiEvent>,
    id: String,
    path: String,
) {
    use crate::preview::{self, Refusal};
    fn reply(
        out: &broadcast::Sender<UiEvent>,
        id: String,
        path: String,
        result: Result<String, Refusal>,
    ) {
        let event = match result {
            Ok(text) => UiEvent::Preview {
                id,
                path,
                text: Some(text),
                refused: None,
            },
            Err(refusal) => {
                tracing::debug!(code = refusal.as_str(), "preview refused");
                // A request that named nothing in the list is not echoed.
                let path = if refusal == Refusal::NotListed {
                    String::new()
                } else {
                    path
                };
                UiEvent::Preview {
                    id,
                    path,
                    text: None,
                    refused: Some(refusal.as_str()),
                }
            }
        };
        let _ = out.send(event); // no listener = no controller connected
    }
    let Some(source) = state.preview.clone() else {
        return reply(out, id, String::new(), Err(Refusal::Unavailable));
    };
    if !state.changes.borrow().files.contains(&path) {
        return reply(out, id, String::new(), Err(Refusal::NotListed));
    }
    if source.secret(&path) {
        return reply(out, id, path, Err(Refusal::Secret));
    }
    // Started here, in request order: a second request while one is in flight is `busy`.
    let pending = match preview::start(&source, path.clone(), busy) {
        Ok(pending) => pending,
        Err(refusal) => return reply(out, id, path, Err(refusal)),
    };
    let (out, changes, closing) = (out.clone(), state.changes.clone(), state.closing.clone());
    let source = source.clone();
    tokio::spawn(async move {
        let result = pending.result().await;
        // The read took time: the list may have moved on (the row evicted, the task changed)
        // meanwhile. Content goes out only while the path is still listed and still not secret,
        // and the check and the send are one step with respect to an eviction: the list's read
        // guard (a std lock; the driver's update waits for it) is held across the synchronous
        // broadcast send, and across no await.
        let listed = changes.borrow();
        let result = match result {
            Ok(_) if !listed.files.contains(&path) || source.secret(&path) => {
                Err(Refusal::NotListed)
            }
            // No content leaves once the task is closing (#268): the read finished too late.
            Ok(_) if closing.load(Ordering::Relaxed) => Err(Refusal::Unavailable),
            other => other,
        };
        reply(&out, id, path, result);
        drop(listed);
    });
}

/// Answers one `skill_info` command (D2) without waiting for the read. The name must be one chela
/// reported; the bridge builds the path from it and the reported source. Only a fixed status is
/// ever logged, never a name, path or text (rule #21).
fn skill_request(
    state: &Shared,
    busy: &Arc<AtomicBool>,
    out: &broadcast::Sender<UiEvent>,
    id: String,
    name: String,
) {
    use crate::{preview, protocol::SkillSource, skill_info};
    fn reply(
        out: &broadcast::Sender<UiEvent>,
        id: String,
        result: Result<String, preview::Refusal>,
    ) {
        let (status, description) = match result {
            Ok(text) => ("ok", Some(text)),
            Err(preview::Refusal::Busy | preview::Refusal::Unavailable) => ("unavailable", None),
            Err(_) => ("none", None),
        };
        tracing::debug!(status, "skill info answered");
        let _ = out.send(UiEvent::SkillInfo {
            id,
            status,
            description,
        }); // no listener = no controller connected
    }
    let source = state
        .skills
        .as_ref()
        .and_then(|list| list.items.iter().find(|item| item.name == name))
        .map(|item| item.source);
    let Some(source) = source else {
        return reply(out, id, Err(preview::Refusal::NotFound));
    };
    // `other`: chela did not say where it comes from, so no file is read.
    if source == SkillSource::Other {
        return reply(out, id, Err(preview::Refusal::NotFound));
    }
    let Some(root) = state.skill_root.clone() else {
        return reply(out, id, Err(preview::Refusal::Unavailable));
    };
    // A task started inside a secret folder (`.ssh`, `.git`, ...) reads nothing, as `preview` does.
    if root.secret(".claude/skills/x/SKILL.md") {
        return reply(out, id, Err(preview::Refusal::NotFound));
    }
    let launch = state.skill_launch.clone();
    let pending = match preview::start_job(&root, busy, move |pin| {
        skill_info::read_description(pin, &name, source, &launch)
    }) {
        Ok(pending) => pending,
        Err(refusal) => return reply(out, id, Err(refusal)),
    };
    let (out, closing) = (out.clone(), state.closing.clone());
    tokio::spawn(async move {
        let result = pending.result().await;
        // No content leaves once the task is closing (#268): the read finished too late.
        let result = match result {
            Ok(_) if closing.load(Ordering::Relaxed) => Err(preview::Refusal::Unavailable),
            other => other,
        };
        reply(&out, id, result);
    });
}

/// The folder a task is compared in, before a prompt and after its turn (#215). The bridge reads
/// it in process only (see `snapshot`): no process is started and no link is followed. It holds
/// the very directory handle chela was started in (a duplicate, checked against the launch
/// identity); no walk resolves a path, so a folder swapped in after the start is never read.
#[derive(Clone)]
struct FolderWatch {
    pin: std::sync::Arc<crate::snapshot::Pin>,
    /// Counts resolved baselines (see [`Handle::baselines`]); nobody need be listening.
    resolved: watch::Sender<u64>,
    /// Test hooks (see [`Handle::compared`], [`Handle::dropped`]); nobody need be listening.
    compared: watch::Sender<u64>,
    dropped: watch::Sender<u64>,
    skipped: watch::Sender<u64>,
}

/// Both walks run beside the driver, which never waits for one.
const WALK_BUDGET: Duration = Duration::from_secs(5);
// Unit tests stall a walk on purpose and must see the driver not wait for it: a wait this long
// can only be passed structurally, never by the clock.
#[cfg(not(test))]
const WALK_WAIT: Duration = Duration::from_secs(6);
#[cfg(test)]
const WALK_WAIT: Duration = Duration::from_secs(600);

/// A baseline walk that may still be running: `Some(snapshot)` once it finished complete,
/// `None` if it could not. Read with `try_recv` at turn end; a walk still pending then gives
/// the turn no rows.
type Baseline = oneshot::Receiver<Option<Arc<crate::snapshot::Snapshot>>>;

/// One finished comparison: the turn it belongs to, and the changed paths (`None`: incomplete).
type Compared = (u64, Option<Vec<Vec<String>>>);

impl FolderWatch {
    /// `None` (no comparison, today's behaviour) unless the task's commands are confined to the
    /// folder (`wire::confines`: with bash free to move a directory out of the folder mid-walk,
    /// a walk could list names from outside it), and for a read-only task (nothing can change),
    /// when the launch handle cannot be duplicated or no longer has its launch identity, or
    /// where there are no handles.
    fn of(
        folder: &crate::folder::Pinned,
        sandbox: Option<crate::wire::SandboxPreset>,
    ) -> Option<Self> {
        if !crate::wire::confines(sandbox) || sandbox == Some(crate::wire::SandboxPreset::ReadOnly)
        {
            return None;
        }
        Some(Self {
            pin: std::sync::Arc::new(crate::snapshot::Pin::of(folder)?),
            resolved: watch::channel(0).0,
            compared: watch::channel(0).0,
            dropped: watch::channel(0).0,
            skipped: watch::channel(0).0,
        })
    }

    /// Starts the walk before a prompt, detached, and returns at once: the driver never awaits a
    /// walk, so chela's events (a final one included) are never held behind it. Only a complete
    /// walk is kept: without it there is nothing to compare against and the turn adds no rows.
    fn before(&self) -> Baseline {
        let (tx, rx) = oneshot::channel();
        let pin = self.pin.clone();
        let resolved = self.resolved.clone();
        tokio::spawn(async move {
            let snap = crate::snapshot::take_bounded(pin, WALK_BUDGET, WALK_WAIT).await;
            let _ = tx.send(snap.is_complete().then(|| Arc::new(snap)));
            resolved.send_modify(|n| *n += 1);
        });
        rx
    }

    /// Walks again beside the driver and sends the comparison back, tagged with its turn.
    fn after(
        &self,
        before: Arc<crate::snapshot::Snapshot>,
        turn: u64,
        done: mpsc::Sender<Compared>,
    ) {
        let pin = self.pin.clone();
        tokio::spawn(async move {
            let after = crate::snapshot::take_bounded(pin, WALK_BUDGET, WALK_WAIT).await;
            let changed = crate::snapshot::diff(&before, &after);
            // Counts only, never a path.
            tracing::debug!(
                after = after.len(),
                changed = changed.as_ref().map_or(0, Vec::len),
                complete = changed.is_some(),
                "folder compared"
            );
            let _ = done.send((turn, changed)).await;
        });
    }
}

/// The turn that is open: what it is compared against, if anything, and whether another prompt
/// was sent while it ran (then its rows could include that prompt's edits, so it adds none).
struct Open {
    before: Option<Baseline>,
    tainted: bool,
}

/// A prompt written to chela whose turn has not started. `id` is the frame id chela's
/// `input_ack` echoes; only an ack with that id can drop it. `before` is its own baseline: set
/// only when it was sent with no turn open and no other prompt waiting.
struct Sent {
    id: String,
    before: Option<Baseline>,
}

/// The most prompts kept waiting for their turn; past it the oldest is forgotten.
struct PendingPrompt {
    frame: String,
    ticket: Option<Ticket>,
    file_count: usize,
    shown: Option<crate::journal::Shown>,
}

fn stable_prompt_id(ticket: Option<&Ticket>) -> Option<&str> {
    ticket
        .and_then(|t| t.prompt_id.as_ref())
        .and_then(|id| std::str::from_utf8(id).ok())
}

fn file_refused(
    ticket: Option<&Ticket>,
    rule: crate::prompt_file_protocol::Refusal,
    index: Option<usize>,
) -> UiEvent {
    UiEvent::PromptFileRefused {
        prompt_id: stable_prompt_id(ticket).map(str::to_owned),
        rule,
        index,
    }
}

// How many prompts can be kept waiting for their turn.
const MAX_SENT: usize = 64;

/// Adds a prompt waiting for its turn. Bounded: chela may read prompts and never start a turn
/// or reject one, so past [`MAX_SENT`] the oldest is forgotten. That prompt only gets no
/// comparison (no rows); nothing here clears `unlisted` or adds rows.
fn remember(sent: &mut Vec<Sent>, entry: Sent) {
    if sent.len() >= MAX_SENT {
        sent.remove(0);
    }
    sent.push(entry);
}

/// What a turn start takes from the prompts waiting: the baseline of the one prompt it can be
/// matched to, or `None` (no rows). Only a lone prompt is matched: with several waiting, a turn
/// cannot be told apart from a prompt chela dropped, and a later one was sent after this one's
/// baseline was taken.
fn claim_before(sent: &mut Vec<Sent>) -> Option<Baseline> {
    if sent.is_empty() {
        return None;
    }
    let first = sent.remove(0);
    if sent.is_empty() { first.before } else { None }
}

/// What the signed `prompt` frame holds. A skill goes as the `skill` member only for a chela that takes it (>= 1.62.0);
/// an older one ignores the member, so it gets what the box held, `/name args` (`/name` alone when there are none).
fn prompt_body(text: String, skill: Option<String>, skill_prompts: bool) -> serde_json::Value {
    match skill {
        Some(skill) if skill_prompts => json!({"text": text, "skill": skill}),
        Some(skill) if text.is_empty() => json!({"text": format!("/{skill}")}),
        Some(skill) => json!({"text": format!("/{skill} {text}")}),
        None => json!({"text": text}),
    }
}

/// Whether a chela event is the refusal of a prompt's `skill` (`unknown_skill`, `skill_unreadable`): the prompt was
/// acked accepted, then no turn ran for it.
fn refuses_skill(event: &serde_json::Value) -> bool {
    event["type"] == "error"
        && event["fatal"] == false
        && event["code"]
            .as_str()
            .is_some_and(|c| crate::codes::SKILL_REFUSALS.contains(&c))
}

/// Whether a chela event ends the turn, as `Session::end_turn` is called for it.
fn ends_turn(event: &serde_json::Value) -> bool {
    event["type"] == "turn_end" || (event["type"] == "error" && event["fatal"] != false)
}

/// Aborts the wrapped task when dropped, so aborting the supervisor also kills chela.
struct AbortOnDrop(JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A panicking driver is reported as `agent_stopped`, never a bare socket close.
#[allow(clippy::too_many_arguments)]
async fn supervise(
    owner: Weak<Slot>,
    exit: Observer,
    chela: Events,
    input: Input,
    commands: mpsc::Receiver<UiCommand>,
    out: broadcast::Sender<UiEvent>,
    state: Shared,
    changer: Option<Changer>,
) {
    let (drive_out, drive_state) = (out.clone(), state.clone());
    let mut driver = AbortOnDrop(tokio::spawn(drive(
        owner,
        exit,
        chela,
        input,
        commands,
        drive_out,
        drive_state,
        changer,
    )));
    let outcome = (&mut driver.0).await;
    state.approval.send_replace(false); // the driver is gone: nothing is awaited from here
    if let Err(e) = outcome
        && e.is_panic()
    {
        tracing::error!("driver task panicked: {e}");
        let compact_request = state.turn.borrow().compact_request.clone();
        if let Some(request) = compact_request {
            let result = CompactResult::new(request, CompactCode::Unknown);
            state.turn.send_modify(|turn| {
                turn.compact_request = None;
                turn.compact_result = Some(result.clone());
            });
            let _ = out.send(result.event());
        }
        let steer_request = state.turn.borrow().steer_request.clone();
        if let Some(request) = steer_request {
            let result = SteerResult {
                request,
                code: SteerCode::Returned,
            };
            state.turn.send_modify(|turn| {
                turn.steer_request = None;
                turn.steer_result = Some(result.clone());
            });
            let _ = out.send(result.event());
        }
        let goal_request = state.turn.borrow().goal_request.clone();
        if let Some(request) = goal_request {
            let result = GoalResult {
                request,
                code: GoalResultCode::Unknown,
            };
            state.turn.send_modify(|turn| {
                turn.goal_request = None;
                turn.goal_result = Some(result.clone());
            });
            let _ = out.send(result.event());
        }
        let reason = StopReason::DriverFailed;
        state.stopped.send_replace(Some(reason));
        let _ = out.send(UiEvent::AgentStopped { reason });
    }
}

/// Closes the task's journal when the driver ends, whichever way it ends.
struct CloseJournal(Option<Arc<crate::journal::Journal>>);

impl Drop for CloseJournal {
    fn drop(&mut self) {
        if let Some(journal) = &self.0 {
            journal.close();
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn drive(
    owner: Weak<Slot>,
    mut exit: Observer,
    chela: Events,
    mut input: Input,
    mut commands: mpsc::Receiver<UiCommand>,
    out: broadcast::Sender<UiEvent>,
    mut state: Shared,
    mut changer: Option<Changer>,
) {
    input.slot = Some(owner.clone());
    // Every way out of the driver tells the host its journal is finished (#488), so it holds no file for an ended task.
    let _journal_closed = CloseJournal(state.journal.clone());
    // Gone only once the `Handle` dropped it, which already stopped chela.
    let slot = owner.clone();
    let stop = move |cause| {
        // A chela that is closing is left to end: the owner kills it in time.
        if let Some(owner) = slot.upgrade().filter(|slot| !slot.closing()) {
            owner.stop_with_cause(cause);
        }
    };
    use crate::child_owner::StopRequest;
    // The running chela, when its processes can tell whether a command still runs.
    let probe = chela.probe;
    let (prompt_files, pictures) = (chela.prompt_files, chela.pictures);
    let mut next_look = None::<tokio::time::Instant>;
    let (mut lines, mut reader) = read_events(chela, state.usage.clone());
    let session = match state.root.clone() {
        Some(root) => Session::with_root(root),
        None => Session::default(),
    };
    let mut session = session;
    session.set_agent_names(state.agents.clone());
    session.set_allow_all(state.allow_all);
    session.set_pictures(prompt_files, pictures);
    session.set_bg_stop_supported(state.published.borrow().can_bg_stop);
    let bg_poll = state.bg_poll;
    let (mut session, mut stopped, mut n) = (session, false, 0u64);
    // The open turn (if any) with what it is compared against; the number of the latest turn;
    // and the prompts written whose turn has not started, each with its own baseline bound to
    // its frame id (#215).
    let (mut open, mut turn, mut sent, (compared, mut results)) = (
        None::<Open>,
        0u64,
        Vec::<Sent>::new(),
        mpsc::channel::<Compared>(4),
    );
    let (mut reader_done, mut write_failed) = (false, false);
    // For a Safety change (#559): prompts written whose turn has not started (closing chela would
    // lose them), prompts held back to be sent after the change, and work that outlives a turn.
    // File-bearing prompts are journaled only on acceptance at the turn, not on writing
    // the frame: a later engine refusal is not a sent message.
    let mut in_flight = Vec::<PendingPrompt>::new();
    let mut held = VecDeque::<UiCommand>::new();
    // Other commands that arrived while chela was being started again, still to be acted on.
    let mut backlog = VecDeque::<UiCommand>::new();
    let mut background = Background::default();
    background.start(probe);
    let emit = |event: UiEvent| {
        if let UiEvent::PromptFileRefused {
            prompt_id: Some(id),
            rule,
            index,
        } = &event
        {
            state.turn.send_modify(|turn| {
                if turn.file_refusals.len() >= MAX_SENT {
                    turn.file_refusals.remove(0);
                }
                turn.file_refusals.push((id.clone(), *rule, *index));
            });
        }
        if let UiEvent::CompactResult {
            request,
            code,
            before,
            after,
        } = &event
        {
            state.turn.send_modify(|turn| {
                if turn.compact_request.as_ref() == Some(request) {
                    turn.compact_request = None;
                }
                turn.compact_result = Some(CompactResult {
                    request: request.clone(),
                    code: *code,
                    before: *before,
                    after: *after,
                });
            });
        }
        if let UiEvent::GoalResult { request, code } = &event {
            let result = GoalResult {
                request: request.clone(),
                code: *code,
            };
            state.turn.send_modify(|turn| {
                if turn.goal_request.as_ref() == Some(request) {
                    turn.goal_request = None;
                }
                turn.goal_result = Some(result);
            });
        }
        if let UiEvent::SteerResult { request, code } = &event {
            let result = SteerResult {
                request: request.clone(),
                code: *code,
            };
            if !state
                .turn
                .send_if_modified(|turn| turn.record_steer(&result))
            {
                return;
            }
        }
        if let UiEvent::AgentStopped { reason } = event {
            tracing::warn!(reason = reason.as_str(), "chela stopped"); // a fixed code (#200)
            state.stopped.send_replace(Some(reason)); // before the broadcast: late joiners read it
        }
        if event == SANDBOX_NOTICE {
            state.sandbox_unavailable.send_replace(true); // before the broadcast: late joiners read it
        }
        // The producer, not a subscriber of the broadcast (#488): a lagging subscriber would leave holes.
        if let Some(journal) = &state.journal {
            journal.event(&event);
        }
        let _ = out.send(event); // no listener = no controller connected; `state` still holds a stop
    };
    // Mirror what the session observed; only a change wakes the sockets. Read-only: sends nothing to chela.
    let publish = |session: &Session| {
        let waiting = session.waiting();
        state.approval.send_if_modified(|current| {
            let changed = *current != waiting;
            *current = waiting;
            changed
        });
        let mut view = session.view();
        state.turn.send_if_modified(|current| {
            view.compact_result.clone_from(&current.compact_result);
            view.file_refusals.clone_from(&current.file_refusals);
            view.steer_result.clone_from(&current.steer_result);
            view.steer_seen.clone_from(&current.steer_seen);
            view.goal_result.clone_from(&current.goal_result);
            if view.steer_request.is_none() {
                view.steer_request.clone_from(&current.steer_request);
            }
            // Clearing a request and recording its answer are one snapshot update (in emit).
            if view.compact_request.is_none() {
                view.compact_request.clone_from(&current.compact_request);
            }
            if view.goal_request.is_none() {
                view.goal_request.clone_from(&current.goal_request);
            }
            if *current == view {
                return false;
            }
            *current = view;
            true
        });
        let files = session.changes();
        state.changes.send_if_modified(|current| {
            if current == files {
                return false;
            }
            current.clone_from(files);
            tracing::debug!(files = files.files.len(), "changed files updated"); // a count, never a path
            true
        });
    };
    let fail = |code: &str| {
        emit(UiEvent::Error {
            code: code.into(),
            id: None,
        })
    };
    // What became of a managed prompt, told only to the window that sent it.
    let tell = |ticket: Option<Ticket>, state: PromptFate| match ticket {
        Some(Ticket {
            socket,
            id,
            prompt_id,
        }) => emit(UiEvent::ManagedPromptState {
            socket,
            id,
            prompt_id: prompt_id.and_then(|id| String::from_utf8(id.to_vec()).ok()),
            state,
        }),
        None if matches!(state, PromptFate::NotSent | PromptFate::OverLimit) => {
            emit(UiEvent::Error {
                code: "input_rejected".into(),
                id: None,
            })
        }
        None => {}
    };
    // Stop and queue drain are atomic with admission, including a socket that already reserved
    // a channel slot. Read-only commands still work after an agent stop.
    let seal_prompts = || {
        *state
            .prompt_admission
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = true;
    };
    let give_back = |held: &mut VecDeque<UiCommand>,
                     commands: &mut mpsc::Receiver<UiCommand>,
                     backlog: &mut VecDeque<UiCommand>| {
        let admission = state
            .prompt_admission
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for _ in 0..commands.len() {
            let Ok(command) = commands.try_recv() else {
                break;
            };
            match command {
                UiCommand::Prompt {
                    ticket: Some(_), ..
                } => held.push_back(command),
                UiCommand::Prompt { ticket: None, .. } if !*admission => held.push_back(command),
                other => backlog.push_back(other),
            }
        }
        drop(admission);
        for command in held.drain(..) {
            if let UiCommand::Prompt { ticket, .. } = command {
                tell(ticket, PromptFate::NotSent);
            }
        }
    };
    let compact_refusal = |request, code| emit(CompactResult::new(request, code).event());
    let was_settled = |request: &str| {
        state
            .turn
            .borrow()
            .compact_result
            .as_ref()
            .is_some_and(|result| result.request == request)
    };
    let goal_refusal = |request: String, code: GoalResultCode| {
        emit(UiEvent::GoalResult { request, code });
    };
    let was_goal_settled = |request: &str| {
        state
            .turn
            .borrow()
            .goal_result
            .as_ref()
            .is_some_and(|result| result.request == request)
    };
    let return_steer = |request| {
        emit(
            SteerResult {
                request,
                code: SteerCode::Returned,
            }
            .event(),
        )
    };
    // With admission sealed and the receiver drained, settle requests that were never written.
    let refuse_queued =
        |session: &mut Session, backlog: &mut VecDeque<UiCommand>, pending: Option<&str>| {
            backlog.retain(|command| {
                if let UiCommand::Compact { request, .. } = command {
                    if pending != Some(request.as_str()) && !was_settled(request) {
                        compact_refusal(request.clone(), CompactCode::Unavailable);
                    }
                    false
                } else if let UiCommand::SetGoal { request, .. } = command {
                    let pending = state.turn.borrow().goal_request.as_ref() == Some(request);
                    if !pending && !was_goal_settled(request) {
                        goal_refusal(request.clone(), GoalResultCode::Unavailable);
                    }
                    false
                } else if let UiCommand::StopBackground { request, target } = command {
                    if session.first_bg_request(request) {
                        emit(UiEvent::BackgroundStop {
                            request: request.clone(),
                            target: target.clone(),
                            code: BackgroundStopCode::Unavailable,
                        });
                    }
                    false
                } else if let UiCommand::Steer { request, .. } = command {
                    let pending = state.turn.borrow().steer_request.as_ref() == Some(request);
                    if !pending {
                        return_steer(request.clone());
                    }
                    false
                } else {
                    true
                }
            });
        };
    let unsure = |in_flight: &mut Vec<PendingPrompt>| {
        for pending in in_flight.drain(..) {
            tell(pending.ticket, PromptFate::Unsure);
        }
    };
    // The same, for a command that carries its own id (a `preview`): the error is tied to it.
    let fail_for = |code: &str, id: String| {
        emit(UiEvent::Error {
            code: code.into(),
            id: Some(id),
        })
    };
    // One preview read in flight per task (#214); held by the read's thread until it ends.
    let previewing = Arc::new(AtomicBool::new(false));
    // The same for a skill's description (D2): one read in flight per task.
    let skill_reading = Arc::new(AtomicBool::new(false));
    let mut moves = owner.upgrade().map(|slot| slot.moves());
    let closing = || owner.upgrade().is_some_and(|slot| slot.closing());
    let mut goal_advertised = state.published.borrow().can_goal;
    let mut goal_show_due = goal_advertised;
    let mut bg_advertised = state.published.borrow().can_bg;
    let mut bg_due = bg_advertised;
    let mut next_bg = None::<tokio::time::Instant>;
    loop {
        // Before anything more is read or written: nothing held or queued may start now.
        if closing() {
            break;
        }
        // A show command is not work: it holds nothing, counts as busy for nothing, and at most one waits.
        if goal_show_due
            && goal_advertised
            && !stopped
            && session.goal_supported() != Some(false)
            && !session.goal_show_waiting()
            && let Some(claim) = exit.claim_command()
        {
            n += 1;
            let frame = format!("{GOAL_FRAME_PREFIX}{n}");
            session.goal_show_sent(frame.clone());
            let body = json!({"name":"goal","args":""});
            match input
                .send_claimed(claim, "command", Some(&frame), body)
                .await
            {
                Ok(()) => {
                    goal_show_due = false;
                }
                Err(_) => {
                    // The show is optional and not work: a failed write (including InvalidInput) must not
                    // stop the task; let any pending `process_end` or fatal `error` be read as usual.
                    session.goal_show_failed(&frame);
                    goal_show_due = false;
                    tracing::warn!("goal show command was not written");
                }
            }
        }
        // The background list is shown the same way: one optional show at a time, never work.
        if bg_due
            && bg_advertised
            && !stopped
            && session.bg_supported() != Some(false)
            && !session.bg_show_waiting()
            && let Some(claim) = exit.claim_command()
        {
            n += 1;
            let frame = format!("{BG_FRAME_PREFIX}{n}");
            session.bg_show_sent(frame.clone());
            let body = json!({"name":"bg","args":""});
            match input
                .send_claimed(claim, "command", Some(&frame), body)
                .await
            {
                Ok(()) => {
                    bg_due = false;
                }
                Err(_) => {
                    session.bg_show_failed(&frame);
                    bg_due = false;
                    tracing::warn!("background list command was not written");
                }
            }
        }
        let waiting_change = changer
            .as_ref()
            .is_some_and(|c| c.safety.pending().is_some());
        // While a Safety change waits, prompts go out only after the change, at the new level.
        // Compaction and a goal change also hold prompts so that no turn can overlap their uncorrelated reply.
        // Once chela has stopped nothing would ever release a held prompt.
        let holding = (waiting_change
            || session.compacting()
            || session.goal_changing()
            || session.switching())
            && !stopped;
        let monitor_end = background
            .next_end(tokio::time::Instant::now())
            .filter(|_| waiting_change);
        // Looked at through every reply, change waiting or not: a command may be over before
        // chela announces it. Between replies only while a change waits for one.
        let looks = changer.as_ref().is_some_and(|c| c.safety.changeable()) && !stopped;
        let every = if !looks || !background.watches() {
            None
        } else if session.is_active() {
            Some(TURN_LOOK)
        } else {
            (waiting_change && background.has_commands()).then_some(COMMAND_LOOK)
        };
        next_look = every.map(|every| {
            let at = tokio::time::Instant::now() + every;
            next_look.map_or(at, |next| next.min(at))
        });
        let bg_every = if bg_advertised
            && !stopped
            && session.bg_supported() != Some(false)
            && !session.bg_show_waiting()
            && (session.is_active() || session.bg_stopping() || session.background_not_empty())
        {
            Some(if session.bg_stopping() {
                bg_poll.stop
            } else {
                bg_poll.poll
            })
        } else {
            None
        };
        next_bg = bg_every.map(|every| {
            let at = tokio::time::Instant::now() + every;
            next_bg.map_or(at, |next| next.min(at))
        });
        tokio::select! {
            () = moved(&mut moves) => {}
            () = tokio::time::sleep_until(next_look.unwrap_or_else(tokio::time::Instant::now)),
                if next_look.is_some() => {
                next_look = None;
                background.look();
            }
            () = tokio::time::sleep_until(next_bg.unwrap_or_else(tokio::time::Instant::now)),
                if next_bg.is_some() => {
                next_bg = None;
                bg_due = true;
            }
            () = tokio::time::sleep_until(monitor_end.unwrap_or_else(tokio::time::Instant::now)),
                if monitor_end.is_some() => {}
            event = lines.recv(), if !reader_done && !stopped => {
                let (mut event, reader_ended) = match event {
                    Some(event) => event,
                    None => {
                        // The reader ended (after `process_end` it always does); if it
                        // ended without one it died, which must still stop the agent.
                        reader_done = true;
                        // It has finished, so this returns at once; name a panic.
                        if let Err(e) = (&mut reader.0).await
                            && e.is_panic()
                        {
                            tracing::error!("chela event reader panicked: {e}");
                        }
                        if !stopped {
                            tracing::error!("chela event reader ended without process_end");
                        }
                        (crate::wire::end(StopReason::ReaderStopped), true)
                    }
                };
                if event["type"] == "process_end" {
                    // #200, load-bearing: chela's own `reason` is upstream text, and `Session` would read a
                    // reader code in it (`StopReason::of_process_end`) as the reader's own. Stripping it here,
                    // for every `process_end` the reader did not synthesize, is the one place that keeps a
                    // chela end `chela_ended`. Tested by `a_chela_process_end_cannot_claim_a_reader_stop_code`.
                    if !reader_ended && let Some(end) = event.as_object_mut() {
                        end.remove("reason");
                    }
                    // The owner reaps chela. How the exit was observed is logged (bridge text and the
                    // OS exit status only); the terminal event carries the fixed reason alone.
                    match tokio::time::timeout(Duration::from_millis(500), exit.terminal()).await {
                        Ok(Terminal::Exited { status, .. }) => {
                            tracing::info!(%status, "chela exited");
                        }
                        Ok(other) => tracing::error!(?other, "chela exit not confirmed"),
                        Err(_) => {
                            let cause = if reader_ended {
                                StopRequest::EventStreamEnded
                            } else {
                                StopRequest::ProcessEndDeadline
                            };
                            tracing::warn!(?cause, "chela was still running after the exit deadline; stopping it");
                            stop(cause);
                        }
                    }
                }
                // One incoming approval produces at most one UI notice, sent after its
                // first denial reaches the pipe. A repeated id (#251) queues two denials:
                // the repeat's and the open request's it cancels.
                let mut denial_notice = None;
                // Read before `on_event` moves the session on: a start is only the first one of a turn.
                let starts = !session.is_active()
                    && matches!(event["type"].as_str(), Some("task_start" | "turn_start"));
                // Only an ack carrying a prompt's own id and not accepting it drops that prompt's
                // baseline; every other ack, and an event with no id, leaves them all alone.
                if event["type"] == "input_ack"
                    && event["status"] != "accepted"
                    && let Some(id) = event["input_id"].as_str()
                {
                    let held = sent.len();
                    sent.retain(|s| s.id != id);
                    in_flight.retain(|pending| pending.frame != id);
                    if sent.len() != held && let Some(watch) = &state.watch {
                        watch.dropped.send_modify(|n| *n += 1);
                    }
                }
                if let Some((rule, index)) = crate::prompt_file_protocol::refusal(
                    &event, in_flight.first().map_or(0, |pending| pending.file_count),
                ) {
                    // The contract has no correlation id: this is the next prompt's pre-turn refusal.
                    if in_flight.first().is_some_and(|pending| pending.file_count != 0) {
                        let pending = in_flight.remove(0);
                        sent.retain(|baseline| baseline.id != pending.frame);
                        if let Some(watch) = &state.watch {
                            watch.dropped.send_modify(|n| *n += 1);
                        }
                        emit(file_refused(pending.ticket.as_ref(), rule, index));
                    }
                    continue;
                }
                // chela refused the skill of the oldest prompt waiting: no turn will start for it (chela#65), so its
                // baseline goes the way a rejected prompt's does.
                if refuses_skill(&event) && !in_flight.is_empty() {
                    in_flight.remove(0);
                }
                if refuses_skill(&event) && !sent.is_empty() {
                    sent.remove(0);
                    if let Some(watch) = &state.watch {
                        watch.dropped.send_modify(|n| *n += 1);
                    }
                }
                background.observe(&event, tokio::time::Instant::now());
                // At once when chela tells of a call, or of the reply's end.
                if matches!(event["type"].as_str(), Some("tool_call" | "tool_result" | "turn_end")) {
                    background.look();
                }
                // chela skipped a repeated prompt: no turn starts for it, only this end.
                let skipped = !session.is_active()
                    && event["type"] == "turn_end"
                    && event["stop_reason"] == "duplicate_skipped";
                if (starts || skipped) && !in_flight.is_empty() {
                    let pending = in_flight.remove(0);
                    if let (Some(journal), Some(shown)) = (&state.journal, &pending.shown) {
                        journal.user(&shown.text, Some(shown), stable_prompt_id(pending.ticket.as_ref()));
                    }
                }
                let pending_compact = (event["type"] == "process_end")
                    .then(|| session.compact_request().map(str::to_owned))
                    .flatten();
                let uis = session.on_journaled_event(&event, state.journal.as_deref());
                // Publish before broadcasting (#467): a socket that attaches between the two reads the new state
                // (a finished turn is not replayed as a running one) and still gets the event, having subscribed first.
                publish(&session);
                for ui in uis {
                    if matches!(ui, UiEvent::ApprovalAutoDenied { .. }) {
                        denial_notice = Some(ui);
                        continue;
                    }
                    if matches!(ui, UiEvent::BackgroundStop { .. }) {
                        bg_due = true;
                    }
                    if matches!(ui, UiEvent::AgentStopped { .. }) {
                        stopped = true;
                        seal_prompts();
                        give_back(&mut held, &mut commands, &mut backlog);
                        refuse_queued(&mut session, &mut backlog, pending_compact.as_deref());
                    }
                    emit(ui);
                }
                if starts && state.watch.is_some() {
                    turn += 1;
                    open = Some(Open { before: claim_before(&mut sent), tainted: false });
                }
                // A finished reply may have set the goal itself: ask again.
                if ends_turn(&event) && !stopped {
                    goal_show_due = goal_advertised;
                }
                // The background list changes while a reply runs too: ask when a reply starts or ends.
                if (starts || ends_turn(&event)) && !stopped {
                    bg_due = bg_advertised;
                }
                if ends_turn(&event)
                    && let Some(was) = open.take()
                    && let Some(watch) = &state.watch
                {
                    // A baseline still being taken (or failed) leaves the turn without rows.
                    let before = was
                        .before
                        .filter(|_| !was.tainted)
                        .and_then(|mut before| before.try_recv().ok().flatten());
                    match before {
                        Some(before) => watch.after(before, turn, compared.clone()),
                        None => watch.skipped.send_modify(|n| *n += 1),
                    }
                }
                for body in session.take_auto_denials() {
                    let Some(claim) = exit.claim_command() else {
                        fail("agent_stopped");
                        break;
                    };
                    n += 1;
                    let frame = format!("{AUTO_DENY_PREFIX}{n}");
                    session.correlate(&frame, body["request_id"].as_str().unwrap_or_default(), "reject");
                    if let Err(e) = input.send_claimed(claim, "approval_answer", Some(&frame), body).await {
                        tracing::warn!("auto-deny not delivered: {e}");
                        session.forget(&frame);
                        write_failed = true;
                        break;
                    }
                    if let Some(notice) = denial_notice.take() {
                        emit(notice);
                    }
                }
            }
            Some((of, changed)) = results.recv() => {
                // A turn's rows stay its own; one that lands after the next turn began is still its rows.
                if of <= turn && state.watch.is_some() {
                    session.apply_snapshot(changed.as_deref());
                    publish(&session);
                }
                if let Some(watch) = &state.watch {
                    watch.compared.send_modify(|n| *n += 1);
                }
            }
            command = next_command(&mut commands, &mut backlog, &mut held, holding) => {
                let Some((command, was_held)) = command else { break };
                if closing() {
                    if matches!(command, UiCommand::Prompt { .. }) {
                        held.push_back(command);
                    } else if let UiCommand::StopBackground { request, target } = &command {
                        if session.first_bg_request(request) {
                            emit(UiEvent::BackgroundStop {
                                request: request.clone(),
                                target: target.clone(),
                                code: BackgroundStopCode::Unavailable,
                            });
                        }
                    } else if matches!(
                        command,
                        UiCommand::Compact { .. }
                            | UiCommand::SetGoal { .. }
                            | UiCommand::Steer { .. }
                    ) {
                        backlog.push_front(command);
                    }
                    break;
                }
                // One that arrives while held ones are being let go waits its turn behind them.
                if (holding || (!was_held && !held.is_empty()))
                    && let UiCommand::Prompt { ticket, .. } = &command
                {
                    let ticket = *ticket;
                    if held.len() < MAX_HELD {
                        held.push_back(command);
                        tell(ticket, PromptFate::Held);
                    } else {
                        tell(ticket, PromptFate::NotSent);
                    }
                    continue;
                }
                // A preview only reads the folder and writes nothing to chela, so it takes no claim.
                let command = match command {
                    UiCommand::Preview { id, path } => {
                        // Read-only, so chela's stop does not refuse it (#268): only the task's close.
                        if state.closing.load(Ordering::Relaxed) {
                            fail_for("agent_stopped", id);
                            continue;
                        }
                        preview_request(&state, &previewing, &out, id, path);
                        continue;
                    }
                    UiCommand::SkillInfo { id, name } => {
                        if state.closing.load(Ordering::Relaxed) {
                            fail_for("agent_stopped", id);
                            continue;
                        }
                        skill_request(&state, &skill_reading, &out, id, name);
                        continue;
                    }
                    other => other,
                };
                if let UiCommand::StopBackground { request, target } = &command {
                    match session.plan_background_stop(request, target) {
                        BackgroundStopPlan::Ignore | BackgroundStopPlan::Wait => continue,
                        BackgroundStopPlan::Answer(code) => {
                            emit(UiEvent::BackgroundStop {
                                request: request.clone(),
                                target: target.clone(),
                                code,
                            });
                            bg_due = true;
                            continue;
                        }
                        BackgroundStopPlan::Send => {}
                    }
                }
                if let UiCommand::Compact { request, generation } = &command {
                    if session.compact_request() == Some(request.as_str()) || was_settled(request) {
                        continue;
                    }
                    let (can_compact, current) = {
                        let facts = state.published.borrow();
                        (facts.can_compact, facts.compact_generation)
                    };
                    // Background commands can outlive a turn and do not block a summary.
                    if *generation != current || session.is_active() || session.waiting()
                        || session.compacting() || session.goal_changing()
                        || session.switching() || !in_flight.is_empty()
                        || !held.is_empty() || waiting_change
                    {
                        compact_refusal(request.clone(), CompactCode::Busy);
                        continue;
                    }
                    if !can_compact {
                        compact_refusal(request.clone(), CompactCode::Unavailable);
                        continue;
                    }
                }
                if let UiCommand::Steer { request, text, limit, generation, reply } = &command {
                    let blocked = {
                        let view = state.turn.borrow();
                        if view.steer_request.as_ref() == Some(request) || view.steer_settled(request) {
                            continue;
                        }
                        view.steer_at_capacity() || view.steer_request.is_some()
                    };
                    let supported = {
                        let facts = state.published.borrow();
                        facts.can_steer && facts.compact_generation == *generation
                    };
                    if !supported || blocked || waiting_change || !session.can_steer_reply(*reply)
                        || !valid_prompt(&text.0)
                        || limit.is_some_and(|limit| changer.as_ref().is_none_or(|c| c.running().allows_more_than(limit)))
                    {
                        return_steer(request.clone());
                        continue;
                    }
                }
                if let UiCommand::SetGoal { request, text, generation } = &command {
                    let duplicate = {
                        let view = state.turn.borrow();
                        view.goal_request.as_ref() == Some(request)
                            || view
                                .goal_result
                                .as_ref()
                                .is_some_and(|result| result.request == *request)
                    };
                    if duplicate {
                        continue;
                    }
                    if crate::protocol::goal_args(&text.0).is_none() {
                        goal_refusal(request.clone(), GoalResultCode::Refused);
                        continue;
                    }
                    let (can_goal, current) = {
                        let facts = state.published.borrow();
                        (facts.can_goal, facts.compact_generation)
                    };
                    let supported = can_goal && session.goal_supported() == Some(true);
                    let safety_changing = state.safety.borrow().as_ref().is_some_and(|event| {
                        matches!(
                            event,
                            UiEvent::Safety {
                                changing: Some(_),
                                ..
                            }
                        )
                    });
                    if !supported {
                        goal_refusal(request.clone(), GoalResultCode::Unavailable);
                        continue;
                    }
                    if *generation != current
                        || session.is_active()
                        || session.waiting()
                        || session.compacting()
                        || session.goal_changing()
                        || session.switching()
                        || !in_flight.is_empty()
                        || !held.is_empty()
                        || waiting_change
                        || safety_changing
                    {
                        goal_refusal(request.clone(), GoalResultCode::Busy);
                        continue;
                    }
                }
                if let UiCommand::StopCompact { request } = &command {
                    // As with any Stop, chela may finish before the bridge reads its answer.
                    if stopped || session.is_active() || !session.stop_compact(request) {
                        continue;
                    }
                }
                let Some(claim) = exit.claim_command().filter(|_| !stopped) else {
                    // No write was claimed. Give any managed prompt back to its sender.
                    if let UiCommand::Prompt { ticket, .. } = &command
                        && (was_held || ticket.is_some())
                    {
                        tell(*ticket, PromptFate::NotSent);
                    }
                    if let UiCommand::Compact { request, .. } = command {
                        compact_refusal(request, CompactCode::Unavailable);
                        continue;
                    }
                    if let UiCommand::StopBackground { request, target } = command {
                        // Planned above as a first request that is to be written, so it has no answer yet.
                        emit(UiEvent::BackgroundStop {
                            request,
                            target,
                            code: BackgroundStopCode::Unavailable,
                        });
                        bg_due = true;
                        continue;
                    }
                    if let UiCommand::Steer { request, .. } = command {
                        return_steer(request);
                        continue;
                    }
                    if let UiCommand::SetGoal { request, .. } = command {
                        goal_refusal(request, GoalResultCode::Unavailable);
                        continue;
                    }
                    if matches!(command, UiCommand::StopCompact { .. }) {
                        continue;
                    }
                    fail("agent_stopped");
                    continue;
                };
                // The last word on the access a prompt was sent with (#568), whether it was held or not.
                // A chat whose level is not known cannot keep a promise about it.
                if let UiCommand::Prompt { limit: Some(limit), ticket, .. } = &command {
                    match &changer {
                        None => {
                            tell(*ticket, PromptFate::NotSent);
                            continue;
                        }
                        Some(c) if c.running().allows_more_than(*limit) => {
                            tell(*ticket, PromptFate::OverLimit);
                            // Where chela stands, after it: the page sends the prompt again only after reading this.
                            emit(c.safety.event(None));
                            continue;
                        }
                        Some(_) => {}
                    }
                }
                n += 1;
                let sent = match command {
                    UiCommand::Prompt { text, skill, shown, ticket, file_ids, limit: _ } => {
                        use crate::prompt_file_protocol::Refusal;
                        let file_count = file_ids.len();
                        let files = if file_count == 0 {
                            Vec::new()
                        } else if !cfg!(unix) || !session.prompt_files() {
                            emit(file_refused(ticket.as_ref(), Refusal::NeedsUpdate, Some(0)));
                            continue;
                        } else if in_flight.len() >= MAX_SENT {
                            emit(file_refused(ticket.as_ref(), Refusal::Other, None));
                            continue;
                        } else if let Some(files) = &state.files {
                            match files.cache.resolve(&files.scope, &file_ids, session.picture_capability()) {
                                Ok(files) => files,
                                Err(error) => {
                                    emit(file_refused(ticket.as_ref(), error.code, error.ordinal));
                                    continue;
                                }
                            }
                        } else {
                            emit(file_refused(ticket.as_ref(), Refusal::Gone, Some(0)));
                            continue;
                        };
                        let journaled = state.journal.as_ref().map(|_| (text.clone(), shown));
                        // Bound to this frame's id, so only an ack for it can drop its baseline.
                        let id = format!("bridge-prompt-{n}");
                        if let Some(watch) = &state.watch {
                            // Only a prompt sent while idle is compared (its baseline is taken
                            // here). One sent behind a turn or another prompt gets none, and
                            // the turn it was sent during adds no rows either: what changed
                            // while chela was idle would show up as that turn's.
                            let before = match (&mut open, sent.is_empty()) {
                                (None, true) => Some(watch.before()),
                                (Some(turn_open), _) => {
                                    turn_open.tainted = true;
                                    None
                                }
                                (None, false) => None,
                            };
                            remember(&mut sent, Sent { id: id.clone(), before });
                        }
                        let mut body = prompt_body(text, skill, state.skill_prompts);
                        if !files.is_empty() {
                            body["files"] = json!(files);
                        }
                        let result = input.send_claimed(claim, "prompt", Some(&id), body).await;
                        if result.is_ok() && in_flight.len() < MAX_SENT {
                            let shown = if file_count == 0 {
                                None
                            } else {
                                journaled.as_ref().map(|(text, shown)| shown.clone().unwrap_or_else(|| crate::journal::Shown {
                                    text: text.clone(), note: None,
                                }))
                            };
                            in_flight.push(PendingPrompt { frame: id.clone(), ticket, file_count, shown });
                        }
                        if result.is_err() {
                            // No complete line was delivered: do not keep its turn baseline.
                            sent.retain(|s| s.id != id);
                        } else if file_count == 0
                            && let (Some(journal), Some((text, shown))) = (&state.journal, &journaled) {
                            journal.user(text, shown.as_ref(), stable_prompt_id(ticket.as_ref()));
                        }
                        if was_held || ticket.is_some() {
                            tell(ticket, match &result {
                                Ok(()) => PromptFate::Sent,
                                // Over chela's line cap: nothing was written.
                                Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => PromptFate::NotSent,
                                // Part of the line may be in the pipe.
                                Err(_) => PromptFate::Unsure,
                            });
                        }
                        result
                    }
                    UiCommand::Interrupt {} | UiCommand::StopCompact { .. } => {
                        session.stop_reply();
                        input.send_claimed(claim, "interrupt", None, json!({})).await
                    }
                    UiCommand::Steer { request, text, .. } => {
                        let frame = format!("{STEER_FRAME_PREFIX}{n}");
                        let body = json!({"text": &text.0, "only_this_reply": true});
                        let reserved = state.turn.send_if_modified(|view| {
                            if view.steer_settled(&request) || view.steer_request.is_some() {
                                return false;
                            }
                            view.steer_request = Some(request.clone());
                            true
                        });
                        if !reserved {
                            let settled = state.turn.borrow().steer_settled(&request);
                            if !settled {
                                return_steer(request.clone());
                            }
                            continue;
                        }
                        session.steer_sent(frame.clone(), request, text);
                        let written = input.send_claimed(claim, "steer", Some(&frame), body).await;
                        match written {
                            Ok(()) => {
                                state.published.send_modify(|_| {});
                                Ok(())
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {
                                if let Some(result) = session.return_steer() {
                                    emit(result);
                                }
                                Ok(())
                            }
                            Err(e) => Err(e),
                        }
                    }
                    UiCommand::Compact { request, .. } => {
                        let frame = format!("{COMPACT_FRAME_PREFIX}{n}");
                        session.compact_sent(frame.clone(), request);
                        // The driver cannot read events until the write returns. An attach
                        // during the write can still see the request.
                        publish(&session);
                        let written = input.send_claimed(
                            claim, "command", Some(&frame), json!({"name":"compact", "args":""}),
                        ).await;
                        match written {
                            Ok(()) => {
                                // Reuse task_info for live pending state as well as attach and lag.
                                state.published.send_modify(|_| {});
                                Ok(())
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {
                                if let Some(result) = session.finish_compact(CompactCode::Failed) {
                                    emit(result);
                                }
                                Ok(())
                            }
                            Err(e) => Err(e),
                        }
                    }
                    UiCommand::SetGoal { request, text, .. } => {
                        let Some(args) = crate::protocol::goal_args(&text.0) else {
                            goal_refusal(request, GoalResultCode::Refused);
                            continue;
                        };
                        let frame = format!("{GOAL_FRAME_PREFIX}{n}");
                        session.goal_change_sent(frame.clone(), request.clone());
                        // The driver cannot read events until the write returns. An attach
                        // during the write can still see the request.
                        publish(&session);
                        let written = input.send_claimed(
                            claim, "command", Some(&frame), json!({"name":"goal", "args": args}),
                        ).await;
                        match written {
                            Ok(()) => {
                                // Reuse task_info for live pending state as well as attach and lag.
                                state.published.send_modify(|_| {});
                                Ok(())
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {
                                if let Some(result) = session.finish_goal_change(GoalResultCode::Failed) {
                                    emit(result);
                                }
                                Ok(())
                            }
                            Err(e) => Err(e),
                        }
                    }
                    UiCommand::StopBackground { request, target } => {
                        let frame = format!("{BG_STOP_FRAME_PREFIX}{n}");
                        let body = json!({"name":"bg_stop", "args": &target.0});
                        session.bg_stop_sent(frame.clone(), request, target);
                        let written = input
                            .send_claimed(claim, "command", Some(&frame), body)
                            .await;
                        match written {
                            Ok(()) => Ok(()),
                            Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {
                                for event in
                                    session.finish_bg_stop(&frame, BackgroundStopCode::Unknown)
                                {
                                    emit(event);
                                    bg_due = true;
                                }
                                Ok(())
                            }
                            Err(e) => Err(e),
                        }
                    }
                    // Checked by the controller (catalog and task rule) before it got here.
                    UiCommand::SetModel { model, request } => {
                        // The id carries the page's request back in chela's answer.
                        let id = format!("{MODEL_FRAME_PREFIX}{n}-{request}");
                        let result = input.send_claimed(claim, "set_model", Some(&id), json!({"model": model})).await;
                        if result.is_ok() {
                            session.switch_sent(request, model);
                        }
                        result
                    }
                    UiCommand::SetSafety { sandbox, ask, confirm_allow_all, tighten, id } => {
                        let mut to = SafetyLevel { sandbox, ask };
                        if let Some(c) = changer.as_ref().filter(|_| tighten) {
                            to = to.strictest(c.safety.heading());
                        }
                        let SafetyLevel { sandbox, ask } = to;
                        match changer.as_mut() {
                            Some(c) => match c.safety.pick(sandbox, ask, confirm_allow_all) {
                                Ok(()) => {
                                    // The level in use, asked for without asking: the person
                                    // turned asking off for this chat, and it is no longer owed.
                                    if !tighten && !ask && sandbox == c.safety.level.sandbox && c.unmet {
                                        c.unmet = false;
                                        c.info.ask = crate::folder::AskCommands::Off;
                                        c.safety.remember_asking(false);
                                        state.published.send_modify(|facts| {
                                            let generation = facts.compact_generation;
                                            *facts = published(&c.info, c.approval_channel, c.counts, &c.lists);
                                            facts.compact_generation = generation;
                                        });
                                    }
                                    // A held prompt keeps its limit, made stricter by a stricter pick.
                                    // Nothing here raises one: the page does, by sending it again.
                                    let picked = SafetyLevel { sandbox, ask: ask && sandbox != SandboxPreset::AllowAll };
                                    for command in &mut held {
                                        if let UiCommand::Prompt { limit: Some(limit), .. } = command {
                                            *limit = limit.strictest(picked);
                                        }
                                    }
                                    c.safety.heard = id.or(c.safety.heard);
                                    state.safety.send_replace(Some(c.safety.event(None)));
                                    if c.safety.pending().is_some() {
                                        state.published.send_if_modified(|facts| {
                                            facts.compact_generation += 1;
                                            false // an admission fence, not a new task_info
                                        });
                                    }
                                }
                                Err(code) => fail(code),
                            },
                            None => fail("safety_unavailable"),
                        }
                        Ok(())
                    }
                    UiCommand::CancelSafety { id } => {
                        if let Some(c) = changer.as_mut() {
                            c.safety.cancel();
                            c.safety.heard = id.or(c.safety.heard);
                            state.safety.send_replace(Some(c.safety.event(None)));
                        }
                        Ok(())
                    }
                    UiCommand::DismissSafety {} => {
                        if let Some(c) = changer.as_mut() {
                            c.safety.dismiss();
                            state.safety.send_replace(Some(c.safety.event(None)));
                        }
                        Ok(())
                    }
                    UiCommand::SafetyNow {} => {
                        // Ending the turn closes an open approval card as not approved.
                        let hurried = changer.as_mut().is_some_and(|c| c.safety.hurry());
                        if hurried && (session.is_active() || session.compacting()) {
                            session.stop_reply();
                            input.send_claimed(claim, "interrupt", None, json!({})).await
                        } else {
                            Ok(())
                        }
                    }
                    // Answered above, before any claim: nothing is written to chela for it.
                    UiCommand::Preview { .. } | UiCommand::SkillInfo { .. } => Ok(()),
                    UiCommand::ApprovalReply { id, nonce, decision } => match session.reply(&id, &nonce, &decision) {
                        Ok(body) => {
                            let frame = format!("bridge-answer-{n}");
                            session.correlate(&frame, &id, &decision);
                            let sent = input.send_claimed(claim, "approval_answer", Some(&frame), body.clone()).await;
                            if sent.is_err() {
                                // chela is still waiting on this approval: keep it answerable.
                                session.restore(&frame, &id, &nonce, &body);
                            }
                            sent
                        }
                        Err(e) => {
                            let code = match e {
                                ReplyError::UnknownApproval => "unknown_approval",
                                ReplyError::BadDecision => "bad_decision",
                                ReplyError::DuplicateApproval => "duplicate_approval",
                                ReplyError::StaleApproval => "stale_approval",
                            };
                            fail(code);
                            Ok(())
                        }
                    },
                };
                if let Err(e) = sent {
                    if e.kind() == std::io::ErrorKind::InvalidInput {
                        // Over chela's line cap: nothing was written, so the agent goes on (#507).
                        fail("bad_command");
                    } else {
                        tracing::warn!("write to chela failed: {e}");
                        write_failed = true;
                    }
                }
                publish(&session);
            }
        }
        if write_failed {
            // A failed or timed-out write is terminal: `Input` is poisoned (a partial line
            // may be in the pipe), so the agent stops instead of failing every later command.
            fail("write_failed");
            seal_prompts();
            give_back(&mut held, &mut commands, &mut backlog);
            let pending_compact = session.compact_request().map(str::to_owned);
            refuse_queued(&mut session, &mut backlog, pending_compact.as_deref());
            for ui in session.stop(StopReason::WriteFailed) {
                emit(ui); // resolves pending approvals, then exactly one agent_stopped
            }
            stopped = true;
            publish(&session);
            stop(StopRequest::DriverEnded);
            write_failed = false;
        }
        // A waiting Safety change is made as soon as nothing would be cut off (#559). "Stop and
        // change now" waits only for the turn to end.
        // Between replies, what is alive decides, so it is looked at afresh.
        // Asked of the Safety state as it is now: `waiting_change` is from before the command
        // that may have just asked for this change.
        if changer
            .as_ref()
            .is_some_and(|c| c.safety.pending().is_some())
            && !stopped
            && !session.is_active()
        {
            background.look();
        }
        // The background command remains a separate reason to wait even during a summary.
        if let Some(c) = changer.as_mut() {
            let on_command = !stopped
                && c.safety.pending().is_some()
                && !c.safety.now()
                && !session.is_active()
                && !session.waiting()
                && !session.switching()
                && in_flight.is_empty()
                && background.only_commands(tokio::time::Instant::now());
            if c.safety
                .set_on_command(on_command, background.may_outlive_chela())
            {
                state.safety.send_replace(Some(c.safety.event(None)));
            }
        }
        let Some(c) = changer
            .as_mut()
            .filter(|c| !stopped && c.safety.pending().is_some())
        else {
            continue;
        };
        let idle = !session.is_active()
            && !session.compacting()
            && (c.safety.now()
                || (!session.goal_changing()
                    && !session.waiting()
                    && !session.switching()
                    && in_flight.is_empty()
                    && !background.busy(tokio::time::Instant::now())));
        if !idle {
            continue;
        }
        let (Some(session_id), Some(to)) = (c.session.clone(), c.safety.take()) else {
            continue;
        };
        let Some(replacing) = owner.upgrade().and_then(|slot| slot.replace()) else {
            continue; // the task is closing
        };
        if let Some(event) = session.return_steer() {
            emit(event);
        }
        if let Some(event) = session.finish_goal_change(GoalResultCode::Unknown) {
            emit(event);
        }
        for event in session.finish_background(BackgroundStopCode::Unknown) {
            emit(event);
        }
        state.safety.send_replace(Some(c.safety.event(Some(to))));
        // The model in use now: a chat may have switched since it started.
        let model = session.switched_model().unwrap_or(&c.model).to_owned();
        let replaced = tokio::select! {
            biased;
            () = crate::wire::closing(Some(owner.clone())) => {
                // A replacement's blocking spawn owns its guard and still stops any child it
                // installs after close. Do not hold prompt fates behind its startup handshake.
                if input.stdin.is_none() {
                    // The old input was retired. As with a completed replacement, a prompt
                    // written without seeing its turn start may or may not have run.
                    unsure(&mut in_flight);
                }
                if let Some(slot) = owner.upgrade() {
                    exit = slot.current();
                }
                break;
            }
            replacement = replace_chela(
                &owner,
                &replacing,
                &mut input,
                &mut lines,
                &state.usage,
                c,
                &model,
                &session_id,
                to,
            ) => replacement,
        };
        // Written to the old chela with no turn started: it may or may not have run, so it is
        // neither sent again nor called sent.
        unsure(&mut in_flight);
        let from = c.safety.level;
        // Whatever the level becomes, what ran under this one may have changed files.
        c.lists.was_writable |= from.sandbox != SandboxPreset::ReadOnly;
        let (fresh, level, failed) = match replaced {
            Replaced::Changed(fresh) => (fresh, to, None),
            Replaced::Kept(fresh, why) => (fresh, c.safety.level, Some(why)),
            Replaced::Lost => {
                c.safety.fail(to, SafetyOutcome::Lost, false);
                let event = c.safety.event(None);
                state.safety.send_replace(Some(event.clone()));
                // On the broadcast too, so it is ahead of the stop for every socket.
                emit(event);
                seal_prompts();
                give_back(&mut held, &mut commands, &mut backlog);
                let pending_compact = session.compact_request().map(str::to_owned);
                refuse_queued(&mut session, &mut backlog, pending_compact.as_deref());
                for ui in session.stop(StopReason::ChelaEnded) {
                    emit(ui);
                }
                stopped = true;
                publish(&session);
                stop(StopRequest::DriverEnded);
                drop(replacing);
                continue;
            }
        };
        let fresh = *fresh;
        let probe = fresh.events.probe;
        let (prompt_files, pictures) = (fresh.events.prompt_files, fresh.events.pictures);
        (lines, reader) = read_events(fresh.events, state.usage.clone());
        reader_done = false;
        input = fresh.input;
        input.slot = Some(owner.clone());
        if let Some(slot) = owner.upgrade() {
            exit = slot.current();
        }
        for dropped in session.take_switches() {
            emit(UiEvent::ModelSwitchResult {
                code: ModelSwitchCode::Refused,
                request: dropped.request,
                pictures: None,
            });
        }
        // A request still open was the old process's: its card closes, unanswered.
        for ui in session.retire_approvals() {
            emit(ui);
        }
        // A message waiting is never sent by itself at a level looser than the one asked for: the
        // old level kept after a failed change to a stricter one, or asking that is not in force.
        let changed = failed.is_none();
        let unmet = changed
            && crate::safety::ask_of(fresh.channel, level.ask) == crate::folder::AskCommands::Unmet;
        if unmet || (!changed && from.allows_more_than(to)) {
            give_back(&mut held, &mut commands, &mut backlog);
        }
        let allow_all = level.sandbox == SandboxPreset::AllowAll;
        session.new_process(allow_all);
        session.set_pictures(prompt_files, pictures);
        // Started on the chat's first model and switched back: the switch is not news.
        if fresh.base != model {
            session.restored_model(&model);
        }
        state.allow_all = allow_all;
        sent.clear();
        open = None;
        publish(&session);
        background.start(probe);
        // The folder is compared, and previewed, under the rules of the level now in force. A
        // preview already possible stays: what was changed before can still be read.
        let counters = state.watch.take();
        state.watch = FolderWatch::of(&c.relaunch.folder, Some(level.sandbox)).map(|mut watch| {
            if let Some(old) = counters {
                watch.resolved = old.resolved;
                watch.compared = old.compared;
                watch.dropped = old.dropped;
                watch.skipped = old.skipped;
            }
            watch
        });
        if state.preview.is_none() && level.sandbox != SandboxPreset::ReadOnly {
            state.preview = state.skill_root.clone();
        }
        c.model = fresh.base;
        c.session = fresh.session.or(Some(session_id));
        if let (Some(journal), Some(session)) = (&state.journal, &c.session) {
            journal.engine(session.as_str(), c.relaunch.folder.path());
        }
        c.info.sandbox = Some(level.sandbox);
        // A change the person made without asking ends what an unmet wish still owed.
        if failed.is_none() && !level.ask && level.sandbox != SandboxPreset::AllowAll {
            c.unmet = false;
        }
        c.info.ask = c.asking(fresh.channel, level);
        c.info.model = crate::models::shown(&model);
        c.info.provider = crate::models::Provider::for_id(&model);
        c.approval_channel = fresh.channel != crate::wire::Channel::Off;
        c.counts = counts_from_start(&fresh.start);
        c.lists.switch_from = (fresh.set_model == Some(true))
            .then(|| crate::models::shown(&c.model))
            .filter(|model| !model.is_empty());
        c.lists.switch_unmet = fresh.set_model == Some(false);
        c.lists.switch_unchecked = fresh.set_model.is_none();
        c.lists.can_compact = can_compact(&fresh.start);
        c.lists.can_goal = can_goal(&fresh.start);
        c.lists.can_bg = can_bg(&fresh.start);
        c.lists.can_bg_stop = can_bg_stop(&fresh.start);
        c.lists.can_steer = can_steer(&fresh.start);
        state.published.send_modify(|facts| {
            let generation = facts.compact_generation + 1;
            *facts = published(&c.info, c.approval_channel, c.counts, &c.lists);
            facts.compact_generation = generation;
        });
        // The replacement child starts knowing nothing: ask it only if it lists `goal` / `bg`.
        goal_advertised = c.lists.can_goal;
        goal_show_due = goal_advertised;
        bg_advertised = c.lists.can_bg;
        bg_due = bg_advertised;
        next_bg = None;
        session.set_bg_stop_supported(c.lists.can_bg_stop);
        if let Some(why) = failed {
            c.safety.fail(to, why, true);
            c.safety.remember_asking(c.unmet);
        } else {
            c.safety.changed(level, true);
            c.safety.remember_asking(c.unmet);
            let left_allow_all = from.sandbox == SandboxPreset::AllowAll && !allow_all;
            emit(UiEvent::SafetyChanged {
                level,
                left_allow_all,
                may_run: background.may_run(),
            });
        }
        state.safety.send_replace(Some(c.safety.event(None)));
        publish(&session);
        drop(replacing);
    }
    if closing() {
        seal_prompts();
        give_back(&mut held, &mut commands, &mut backlog);
        let pending_compact = session.compact_request().map(str::to_owned);
        refuse_queued(&mut session, &mut backlog, pending_compact.as_deref());
        if let Some(event) = session.finish_compact(CompactCode::Unknown) {
            publish(&session);
            emit(event);
        }
        if let Some(event) = session.return_steer() {
            emit(event);
        }
        if let Some(event) = session.finish_goal_change(GoalResultCode::Unknown) {
            publish(&session);
            emit(event);
        }
        for event in session.finish_background(BackgroundStopCode::Unknown) {
            emit(event);
        }
        // The journal ends here: what chela says while closing is not part of the chat.
        drop(_journal_closed);
        let _ = out.send(UiEvent::ManagedPromptTail);
        end_chela(&owner, !stopped, &mut input, &mut lines, &exit).await;
        if !stopped {
            let reason = StopReason::ChelaEnded;
            state.stopped.send_replace(Some(reason));
            let _ = out.send(UiEvent::AgentStopped { reason });
        }
        return;
    }
    stop(StopRequest::DriverEnded);
}

/// Waits for the task's chela to be asked to close, or replaced.
async fn moved(moves: &mut Option<tokio::sync::watch::Receiver<u64>>) {
    if let Some(moves) = moves
        && moves.changed().await.is_ok()
    {
        return;
    }
    std::future::pending().await
}

/// Ends chela so that it releases its session, which a killed one does not.
///
/// The order is what chela 1.64.0 was seen to do. Closing its input alone is not enough and not
/// safe: it lets the running reply and its command run to their end, and then runs a prompt queued
/// behind them. So first `end`, after which a queued prompt is answered as not delivered; then
/// `interrupt`, which stops the reply and the command (harmless when idle); then the end of
/// input. A background command ends with chela. SIGTERM does no better than this, so what is left
/// for a chela that does not exit is the owner's kill (`Slot::close_within`, already armed).
///
/// If Safety replacement already gave the old child EOF, keep draining under the owner's deadline.
/// Otherwise, a chela that cannot be told (`live` is false, a write fails, or it does not finish
/// in [`crate::wire::CLOSING_WRITE_LIMIT`]) could go on working, so it is killed at once.
async fn end_chela(
    slot: &Weak<Slot>,
    live: bool,
    input: &mut Input,
    lines: &mut mpsc::Receiver<(serde_json::Value, bool)>,
    exit: &Observer,
) {
    if input.stdin.is_some() {
        // Written without a claim: these are the close itself.
        let told = live
            && input.send("end", None, json!({})).await.is_ok()
            && input.send("interrupt", None, json!({})).await.is_ok();
        if !told && let Some(slot) = slot.upgrade() {
            slot.stop();
        }
    }
    close_input(input, lines).await;
    exit.terminal().await;
}

/// Closes chela's input, then reads and drops its last lines, so it never blocks on a full
/// pipe while it ends.
async fn close_input(input: &mut Input, lines: &mut mpsc::Receiver<(serde_json::Value, bool)>) {
    input.close();
    drain(lines).await;
}

async fn drain(lines: &mut mpsc::Receiver<(serde_json::Value, bool)>) {
    while lines.recv().await.is_some() {}
}

/// The next command, and whether it is a prompt that was held: first what arrived while chela was
/// being started again, then one held back once nothing holds it, else the next to arrive. What
/// has arrived goes before a held prompt: a pick made while chela was starting is heard first.
async fn next_command(
    commands: &mut mpsc::Receiver<UiCommand>,
    backlog: &mut VecDeque<UiCommand>,
    held: &mut VecDeque<UiCommand>,
    holding: bool,
) -> Option<(UiCommand, bool)> {
    if let Some(command) = backlog.pop_front() {
        return Some((command, false));
    }
    if !holding && !held.is_empty() {
        if let Ok(command) = commands.try_recv() {
            return Some((command, false));
        }
        return held.pop_front().map(|command| (command, true));
    }
    commands.recv().await.map(|command| (command, false))
}

/// Test-only: the WARN events the calling thread emits while a closure runs, captured by
/// a subscriber scoped to that thread (no global subscriber, no panic hook), as messages.
#[cfg(test)]
pub(crate) mod warnings {
    use std::sync::{Arc, Mutex};
    use tracing::{
        Event, Level, Subscriber,
        field::{Field, Visit},
    };
    use tracing_subscriber::{
        layer::{Context, Layer, SubscriberExt},
        registry,
    };

    #[derive(Clone, Default)]
    struct Seen(Arc<Mutex<Vec<String>>>);

    struct Message(String);

    impl Visit for Message {
        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            if field.name() == "message" {
                self.0 = format!("{value:?}");
            }
        }
    }

    impl<S: Subscriber> Layer<S> for Seen {
        fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
            if *event.metadata().level() == Level::WARN {
                let mut message = Message(String::new());
                event.record(&mut message);
                self.0.lock().unwrap().push(message.0);
            }
        }
    }

    pub(crate) fn during<T>(f: impl FnOnce() -> T) -> (T, Vec<String>) {
        let seen = Seen::default();
        let out = tracing::subscriber::with_default(registry().with(seen.clone()), f);
        let warned = seen.0.lock().unwrap().clone();
        (out, warned)
    }
}

#[cfg(test)]
mod count_tests {
    use super::*;

    /// T1 (AC1): only a non-negative JSON integer counts, clamped; anything else is `None`.
    #[test]
    fn counts_from_start_reads_only_integers() {
        let cases = [
            (json!(3), Some(3)),
            (json!(0), Some(0)),
            (json!(9999), Some(9999)),
            (json!(10000), Some(9999)),
            (json!(70000), Some(9999)),
            (json!(u64::MAX), Some(9999)),
            (json!(-1), None),
            (json!(1.5), None),
            (json!(3.0), None),
            (json!("3"), None),
            (json!(null), None),
            (json!(true), None),
            (json!([3]), None),
            (json!({"n":3}), None),
        ];
        for (value, want) in cases {
            let start =
                json!({"type":"process_start","skill_count":value,"mcp_server_count":value});
            let counts = counts_from_start(&start);
            assert_eq!((counts.skills, counts.connectors), (want, want), "{value}");
        }
        let missing = json!({"type":"process_start","seq":0,"version":"1.50.0"});
        assert_eq!(counts_from_start(&missing), Counts::default());
        let split = json!({"skill_count":2,"mcp_server_count":"x"});
        let want = Counts {
            skills: Some(2),
            connectors: None,
        };
        assert_eq!(counts_from_start(&split), want);
        assert_eq!(counts_from_start(&json!([1, 2])), Counts::default());
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::child_owner::{Failure, Policy, State, StopCause, pair};
    use std::{collections::VecDeque, os::unix::process::ExitStatusExt, process::Stdio};
    use tokio::{
        io::BufReader,
        process::{Child, Command},
        time::timeout,
    };

    fn pipe_fixture(buffered: VecDeque<serde_json::Value>) -> (Child, Events, Input) {
        pipe_fixture_with_output(buffered, false)
    }

    fn pipe_fixture_with_output(
        buffered: VecDeque<serde_json::Value>,
        progress: bool,
    ) -> (Child, Events, Input) {
        let mut pipe = Command::new("/bin/sh")
                .args(["-c", r#"while IFS= read -r line; do
                    printf '%s\n' 'pipe read' >&2
                if [ "$1" = echo ]; then
                    printf '%s\n' '{"type":"turn_start"}'
                    if [ "$2" = progress ]; then
                        printf '%s\n' '{"type":"tool_call","id":"b","name":"bash","input":"{\"command\":\"echo hello\"}"}' '{"type":"tool_progress","id":"b","chunk":"journal-private-marker\n"}' '{"type":"tool_result","id":"b","output":"{\"returnCodeInterpretation\":\"exit_code:0\"}","is_error":false}'
                    fi
                    printf '%s\n' '{"type":"message","text":"pipe read"}' '{"type":"turn_end","stop_reason":"end_turn"}'
                fi
            done"#, "fixture", if buffered.is_empty() { "echo" } else { "silent" }, if progress { "progress" } else { "plain" }])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
        let input = Input::new(
            pipe.stdin.take().unwrap(),
            crate::wire::frame::Signer::new([0; 32]),
            Duration::from_secs(2),
        );
        let chela = Events {
            lines: BufReader::new(pipe.stdout.take().unwrap()),
            buffered,
            ended: false,
            probe: None,
            prompt_files: false,
            pictures: None,
        };
        (pipe, chela, input)
    }

    async fn finish_pipe(pipe: Child) -> Vec<u8> {
        let output = timeout(Duration::from_secs(3), pipe.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        assert!(
            output.status.success(),
            "fixture pipe exited with {}",
            output.status
        );
        output.stderr
    }

    /// The buffered startup downgrade frame sets the late-joiner flag before its broadcast.
    #[tokio::test]
    async fn startup_sandbox_downgrade_sets_the_flag_before_broadcasting() {
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        let (pipe, chela, input) = pipe_fixture(VecDeque::from([json!({"type":"error",
            "code":"sandbox_confinement_downgraded","fatal":false,
            "message":"secret path inside workspace: /Users/someone/.codex/auth.json"})]));
        let (send, commands) = mpsc::channel(1);
        let (out, mut events) = broadcast::channel(8);
        let flag = watch::channel(false).0;
        let state = Shared {
            files: None,
            journal: None,
            allow_all: false,
            stopped: watch::channel(None).0,
            approval: watch::channel(false).0,
            sandbox_unavailable: flag.clone(),
            changes: watch::channel(ChangedFiles::default()).0,
            usage: watch::channel(Usage::default()).0,
            turn: watch::channel(crate::turn_view::TurnView::default()).0,
            prompt_admission: Arc::default(),
            closing: Arc::default(),
            root: None,
            watch: None,
            preview: None,
            skills: None,
            skill_root: None,
            skill_launch: Arc::default(),
            agents: Vec::new(),
            skill_prompts: false,
            published: watch::channel(Published::default()).0,
            safety: watch::channel(None).0,
            bg_poll: BackgroundPoll::default(),
        };
        let driver = AbortOnDrop(tokio::spawn(drive(
            Arc::downgrade(&owner),
            owner.current(),
            chela,
            input,
            commands,
            out,
            state,
            None,
        )));
        let event = timeout(Duration::from_secs(3), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event, SANDBOX_NOTICE);
        assert!(*flag.borrow());
        drop((send, driver, pipe));
    }

    /// The state a preview request reads: a listed set of files and a pin on `root`.
    fn preview_state(root: &std::path::Path, files: &[&str], pinned: bool) -> Shared {
        Shared {
            files: None,
            journal: None,
            allow_all: false,
            stopped: watch::channel(None).0,
            approval: watch::channel(false).0,
            sandbox_unavailable: watch::channel(false).0,
            usage: watch::channel(Usage::default()).0,
            changes: watch::channel(ChangedFiles {
                files: files.iter().map(|f| (*f).to_owned()).collect(),
                ..ChangedFiles::default()
            })
            .0,
            turn: watch::channel(crate::turn_view::TurnView::default()).0,
            prompt_admission: Arc::default(),
            closing: Arc::default(),
            root: None,
            watch: None,
            preview: pinned.then(|| crate::preview::Source {
                pin: Arc::new(crate::snapshot::Pin::at(root).unwrap()),
                // Its own counter: tests running side by side never take each other's slots.
                slots: Box::leak(Box::new(std::sync::atomic::AtomicUsize::new(0))),
                wait: crate::preview::READ_WAIT,
                root: root.to_string_lossy().into(),
            }),
            skills: None,
            skill_root: pinned.then(|| crate::preview::Source {
                pin: Arc::new(crate::snapshot::Pin::at(root).unwrap()),
                slots: Box::leak(Box::new(std::sync::atomic::AtomicUsize::new(0))),
                wait: crate::preview::READ_WAIT,
                root: root.to_string_lossy().into(),
            }),
            skill_launch: Arc::default(),
            agents: Vec::new(),
            skill_prompts: false,
            published: watch::channel(Published::default()).0,
            safety: watch::channel(None).0,
            bg_poll: BackgroundPoll::default(),
        }
    }

    /// The state a task started with `list` would hold: the skills, and the launch snapshot of the folder as it is now.
    fn with_skills(mut state: Shared, list: crate::protocol::SkillList) -> Shared {
        let source = state.skill_root.as_ref().expect("a pinned folder");
        state.skill_launch = Arc::new(crate::skill_info::snapshot_launch(&source.pin, &list.items));
        state.skills = Some(list);
        state
    }

    async fn reply_of(events: &mut broadcast::Receiver<UiEvent>) -> UiEvent {
        timeout(Duration::from_secs(30), events.recv())
            .await
            .expect("no preview reply")
            .unwrap()
    }

    fn preview_event(path: &str, text: Option<&str>, refused: Option<&'static str>) -> UiEvent {
        UiEvent::Preview {
            id: "q1".into(),
            path: path.into(),
            text: text.map(Into::into),
            refused,
        }
    }

    /// #214: the driver answers from its own list, in a fixed order of checks, and a read in
    /// flight makes the next one `busy` until its thread ends.
    #[tokio::test]
    async fn preview_requests_are_answered_from_the_list_and_bounded() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "alpha").unwrap();
        std::fs::write(dir.path().join(".env"), "TOKEN=1").unwrap();
        std::fs::write(dir.path().join("unlisted.txt"), "x").unwrap();
        let listed = ["a.txt", ".env", "gone.txt", "driver-slow.txt"];
        let state = preview_state(dir.path(), &listed, true);
        let (out, mut events) = broadcast::channel(16);
        let busy = Arc::new(AtomicBool::new(false));
        let ask = |path: &str| preview_request(&state, &busy, &out, "q1".into(), path.to_owned());
        ask("a.txt");
        assert_eq!(
            reply_of(&mut events).await,
            preview_event("a.txt", Some("alpha"), None)
        );
        // Hidden before any read; listed but never read.
        ask(".env");
        assert_eq!(
            reply_of(&mut events).await,
            preview_event(".env", None, Some("secret"))
        );
        // Not in the list: refused whatever is on disk, and the request is not echoed.
        for path in ["unlisted.txt", "../a.txt", "/etc/passwd", "a.txt/"] {
            ask(path);
            assert_eq!(
                reply_of(&mut events).await,
                preview_event("", None, Some("not_listed")),
                "{path}"
            );
        }
        ask("gone.txt");
        assert_eq!(
            reply_of(&mut events).await,
            preview_event("gone.txt", None, Some("not_found"))
        );
        // A read in flight: the next request is busy at once; the first one then still answers.
        std::fs::write(dir.path().join("driver-slow.txt"), "slow").unwrap();
        let hold = crate::preview::stall_reads_of("driver-slow.txt");
        ask("driver-slow.txt");
        ask("a.txt");
        assert_eq!(
            reply_of(&mut events).await,
            preview_event("a.txt", None, Some("busy"))
        );
        drop(hold);
        assert_eq!(
            reply_of(&mut events).await,
            preview_event("driver-slow.txt", Some("slow"), None)
        );
        // The row is evicted while its read is in flight: the text never arrives.
        std::fs::write(dir.path().join("evict.txt"), "evict").unwrap();
        state
            .changes
            .send_modify(|c| c.files.push("evict.txt".into()));
        let hold = crate::preview::stall_reads_of("evict.txt");
        ask("evict.txt");
        state
            .changes
            .send_modify(|c| c.files.retain(|f| f != "evict.txt"));
        drop(hold);
        assert_eq!(
            reply_of(&mut events).await,
            preview_event("", None, Some("not_listed"))
        );
        // The thread freed its mark before it answered: the task can read again.
        ask("a.txt");
        assert_eq!(
            reply_of(&mut events).await,
            preview_event("a.txt", Some("alpha"), None)
        );
        // No pin (read-only, or no handles): unavailable, and nothing echoed.
        let none = preview_state(dir.path(), &listed, false);
        preview_request(&none, &busy, &out, "q1".into(), "a.txt".into());
        assert_eq!(
            reply_of(&mut events).await,
            preview_event("", None, Some("unavailable"))
        );
    }

    /// A task started inside `.git`, `.ssh`, `.gnupg` or `.docker` (or below one) lists `config`,
    /// `id_rsa` and the like as plain names: the folder's own path counts for the denylist.
    /// Option A: every reply to a request, whatever its kind, echoes that request's own id and
    /// never the path of an unlisted one.
    fn skill_event(id: &str, status: &'static str, description: Option<&str>) -> UiEvent {
        UiEvent::SkillInfo {
            id: id.into(),
            status,
            description: description.map(Into::into),
        }
    }

    /// D2: a `skill_info` is answered from the reported list and the skill's own file; every other
    /// case is a fixed status that carries neither name, path nor file text.
    #[cfg(unix)]
    #[tokio::test]
    async fn skill_requests_answer_ok_none_and_unavailable() {
        use crate::protocol::{SkillItem, SkillList, SkillSource};
        let dir = tempfile::tempdir().unwrap();
        let put = |rel: &str, body: &str| {
            let path = dir.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, body).unwrap();
        };
        put(
            ".claude/skills/format/SKILL.md",
            "---\ndescription: Formats it\n---\nBODY-TEXT",
        );
        put(".claude/skills/bare/SKILL.md", "no frontmatter");
        let item = |name: &str, source| SkillItem {
            name: name.into(),
            source,
        };
        let state = with_skills(
            preview_state(dir.path(), &[], true),
            SkillList {
                items: vec![
                    item("format", SkillSource::ProjectSkills),
                    item("bare", SkillSource::ProjectSkills),
                    item("gone", SkillSource::ProjectSkills),
                    item("elsewhere", SkillSource::Other),
                ],
                hidden: 0,
            },
        );
        let busy = Arc::new(AtomicBool::new(false));
        let (out, mut events) = broadcast::channel(16);
        let ask = |name: &str| skill_request(&state, &busy, &out, "s1".into(), name.into());
        ask("format");
        assert_eq!(
            reply_of(&mut events).await,
            skill_event("s1", "ok", Some("Formats it"))
        );
        for name in ["bare", "gone", "elsewhere", "not-listed"] {
            ask(name);
            assert_eq!(
                reply_of(&mut events).await,
                skill_event("s1", "none", None),
                "{name}"
            );
        }
        // A read in flight: the next request is unavailable at once, the first still answers.
        let hold = crate::preview::stall_reads_of(".claude/skills/format/SKILL.md");
        ask("format");
        ask("format");
        assert_eq!(
            reply_of(&mut events).await,
            skill_event("s1", "unavailable", None)
        );
        drop(hold);
        assert_eq!(
            reply_of(&mut events).await,
            skill_event("s1", "ok", Some("Formats it"))
        );
        // No pin (a read-only task): unavailable.
        let mut none = preview_state(dir.path(), &[], false);
        none.skills = state.skills.clone();
        skill_request(&none, &busy, &out, "s2".into(), "format".into());
        assert_eq!(
            reply_of(&mut events).await,
            skill_event("s2", "unavailable", None)
        );
    }

    /// A Read only task has no Changed files preview, but its skills still have descriptions: the
    /// skill read uses the launch pin on its own.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_read_only_task_still_reads_its_skill_description() {
        use crate::protocol::{SkillItem, SkillList, SkillSource};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".claude/skills/format/SKILL.md");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "---\ndescription: Read only works\n---\n").unwrap();
        let mut state = with_skills(
            preview_state(dir.path(), &[], true),
            SkillList {
                items: vec![SkillItem {
                    name: "format".into(),
                    source: SkillSource::ProjectSkills,
                }],
                hidden: 0,
            },
        );
        state.preview = None; // what `preview_pin` gives the Read only preset
        let busy = Arc::new(AtomicBool::new(false));
        let (out, mut events) = broadcast::channel(16);
        skill_request(&state, &busy, &out, "s1".into(), "format".into());
        assert_eq!(
            reply_of(&mut events).await,
            skill_event("s1", "ok", Some("Read only works"))
        );
    }

    /// The task's close withholds a description whose read finished too late.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_skill_read_finishing_after_close_is_not_delivered() {
        use crate::protocol::{SkillItem, SkillList, SkillSource};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".claude/skills/format/SKILL.md");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "---\ndescription: LATE-TEXT\n---\n").unwrap();
        let state = with_skills(
            preview_state(dir.path(), &[], true),
            SkillList {
                items: vec![SkillItem {
                    name: "format".into(),
                    source: SkillSource::ProjectSkills,
                }],
                hidden: 0,
            },
        );
        let busy = Arc::new(AtomicBool::new(false));
        let (out, mut events) = broadcast::channel(16);
        let hold = crate::preview::stall_reads_of(".claude/skills/format/SKILL.md");
        skill_request(&state, &busy, &out, "s1".into(), "format".into());
        state.closing.store(true, Ordering::Relaxed);
        drop(hold);
        assert_eq!(
            reply_of(&mut events).await,
            skill_event("s1", "unavailable", None)
        );
    }

    #[tokio::test]
    async fn every_preview_reply_echoes_its_request_id() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "alpha").unwrap();
        std::fs::write(dir.path().join(".env"), "TOKEN=1").unwrap();
        let listed = ["a.txt", ".env", "gone.txt"];
        let state = preview_state(dir.path(), &listed, true);
        let (out, mut events) = broadcast::channel(16);
        let busy = Arc::new(AtomicBool::new(false));
        let ask =
            |id: &str, path: &str| preview_request(&state, &busy, &out, id.into(), path.into());
        let id_of = |event: UiEvent| match event {
            UiEvent::Preview { id, path, .. } => (id, path),
            other => panic!("not a preview reply: {other:?}"),
        };
        ask("r-text", "a.txt");
        assert_eq!(
            id_of(reply_of(&mut events).await),
            ("r-text".into(), "a.txt".into())
        );
        ask("r_secret", ".env");
        assert_eq!(
            id_of(reply_of(&mut events).await),
            ("r_secret".into(), ".env".into())
        );
        ask("r-unlisted", "../etc/passwd");
        assert_eq!(
            id_of(reply_of(&mut events).await),
            ("r-unlisted".into(), String::new())
        );
        ask("r-gone", "gone.txt");
        assert_eq!(
            id_of(reply_of(&mut events).await),
            ("r-gone".into(), "gone.txt".into())
        );
        let none = preview_state(dir.path(), &listed, false);
        preview_request(&none, &busy, &out, "r-none".into(), "a.txt".into());
        assert_eq!(
            id_of(reply_of(&mut events).await),
            ("r-none".into(), String::new())
        );
        // busy: a second request while a read is in flight
        let hold = crate::preview::stall_reads_of("a.txt");
        ask("r-slow", "a.txt");
        ask("r-busy", "a.txt");
        assert_eq!(
            id_of(reply_of(&mut events).await),
            ("r-busy".into(), "a.txt".into())
        );
        drop(hold);
        assert_eq!(id_of(reply_of(&mut events).await).0, "r-slow");
    }

    #[tokio::test]
    async fn preview_in_a_secret_launch_folder_is_hidden() {
        let base = tempfile::tempdir().unwrap();
        let cases = [
            (".git", "config", "secret"),
            ("repo/.GIT", "config", "secret"),
            (".git/hooks", "pre-commit", "secret"),
            (".ssh", "known_hosts", "secret"),
            ("home/.gnupg", "notes.txt", "secret"),
            (".docker", "config.json", "secret"),
            // Plain folders (a look-alike name, a folder that merely holds a secret-named one).
            (".github", "config", "ok"),
            ("repo", "config", "ok"),
            (".docker", "compose.yml", "ok"),
        ];
        for (n, (folder, file, want)) in cases.into_iter().enumerate() {
            let root = base.path().join(n.to_string()).join(folder);
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(root.join(file), "content").unwrap();
            let state = preview_state(&root, &[file], true);
            let (out, mut events) = broadcast::channel(8);
            preview_request(
                &state,
                &Arc::new(AtomicBool::new(false)),
                &out,
                "q1".into(),
                file.into(),
            );
            let event = reply_of(&mut events).await;
            let want = if want == "ok" {
                preview_event(file, Some("content"), None)
            } else {
                preview_event(file, None, Some("secret"))
            };
            assert_eq!(event, want, "{folder}/{file}");
        }
    }

    /// #214 / rule #21: whatever a request names and whatever a file holds, only fixed codes
    /// are logged, at any level.
    #[test]
    fn preview_logs_fixed_text_only() {
        use std::sync::Mutex;
        use tracing::{
            Event, Subscriber,
            field::{Field, Visit},
        };
        use tracing_subscriber::{
            layer::{Context, Layer, SubscriberExt},
            registry,
        };

        #[derive(Clone, Default)]
        struct All(Arc<Mutex<Vec<String>>>);
        struct Fields(String);
        impl Visit for Fields {
            fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
                self.0 += &format!("{}={value:?};", field.name());
            }
        }
        impl<S: Subscriber> Layer<S> for All {
            fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
                let mut fields = Fields(event.metadata().name().to_owned());
                event.record(&mut fields);
                self.0.lock().unwrap().push(fields.0);
            }
        }

        const NAME: &str = "marker_name_9f3a";
        const BODY: &str = "marker_body_9f3a";
        let dir = tempfile::tempdir().unwrap();
        for file in [
            format!("{NAME}.txt"),
            format!("{NAME}.key"),
            format!("{NAME}_big.txt"),
        ] {
            std::fs::write(dir.path().join(file), BODY).unwrap();
        }
        std::fs::write(
            dir.path().join(format!("{NAME}_big.txt")),
            vec![b'x'; 70_000],
        )
        .unwrap();
        std::fs::write(dir.path().join(format!("{NAME}_bin.txt")), [0u8; 4]).unwrap();
        let listed = [
            format!("{NAME}.txt"),
            format!("{NAME}.key"),
            format!("{NAME}_big.txt"),
            format!("{NAME}_bin.txt"),
            format!("{NAME}_gone.txt"),
        ];
        let state = preview_state(
            dir.path(),
            &listed.iter().map(String::as_str).collect::<Vec<_>>(),
            true,
        );
        // A subscriber for the whole test binary, set once: a scoped one races with call sites
        // other tests met first. It sees every thread's events, which can only add to what must
        // not hold a name or a byte of content.
        static SEEN: std::sync::OnceLock<All> = std::sync::OnceLock::new();
        let seen = SEEN.get_or_init(|| {
            let seen = All::default();
            tracing::subscriber::set_global_default(registry().with(seen.clone()))
                .expect("no other test sets a global subscriber");
            seen
        });
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let got = runtime.block_on(async {
            let (out, mut events) = broadcast::channel(16);
            let busy = Arc::new(AtomicBool::new(false));
            let mut codes = Vec::new();
            let asks = listed.iter().cloned().chain([format!("{NAME}_nope.txt")]);
            for path in asks {
                preview_request(&state, &busy, &out, "q1".into(), path);
                let UiEvent::Preview { text, refused, .. } = reply_of(&mut events).await else {
                    panic!("a preview reply")
                };
                codes.push(refused.or(text.as_deref().map(|_| "ok")).unwrap());
            }
            codes
        });
        assert_eq!(
            got,
            [
                "ok",
                "secret",
                "too_large",
                "binary",
                "not_found",
                "not_listed"
            ]
        );
        let logged = seen.0.lock().unwrap().join("\n");
        // Positive controls: this test's own refusals (no other test reads a file that large).
        for code in ["too_large", "binary", "not_found", "secret"] {
            assert!(
                logged.contains(&format!("code=\"{code}\"")),
                "{code} was never logged: {logged}"
            );
        }
        assert!(
            !logged.contains("marker_"),
            "a name or content was logged: {logged}"
        );
    }

    /// #215: a stalled before-walk never holds up the prompt or chela's events.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stalled_baseline_walk_does_not_delay_chelas_events() {
        let dir = tempfile::tempdir().unwrap();
        let pin = Arc::new(crate::snapshot::Pin::at(dir.path()).unwrap());
        let _held = crate::snapshot::stall_walks_of(&pin);
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        let (pipe, chela, input) = pipe_fixture(VecDeque::new());
        let (send, commands) = mpsc::channel(1);
        let (out, mut events) = broadcast::channel(8);
        let (changes, _keep) = (watch::channel(ChangedFiles::default()).0, ());
        let skipped = watch::channel(0).0;
        let state = Shared {
            files: None,
            journal: None,
            allow_all: false,
            stopped: watch::channel(None).0,
            approval: watch::channel(false).0,
            sandbox_unavailable: watch::channel(false).0,
            changes: changes.clone(),
            usage: watch::channel(Usage::default()).0,
            turn: watch::channel(crate::turn_view::TurnView::default()).0,
            prompt_admission: Arc::default(),
            closing: Arc::default(),
            root: None,
            watch: Some(FolderWatch {
                pin,
                resolved: watch::channel(0).0,
                compared: watch::channel(0).0,
                dropped: watch::channel(0).0,
                skipped: skipped.clone(),
            }),
            preview: None,
            skills: None,
            skill_root: None,
            skill_launch: Arc::default(),
            agents: Vec::new(),
            skill_prompts: false,
            published: watch::channel(Published::default()).0,
            safety: watch::channel(None).0,
            bg_poll: BackgroundPoll::default(),
        };
        let driver = AbortOnDrop(tokio::spawn(drive(
            Arc::downgrade(&owner),
            owner.current(),
            chela,
            input,
            commands,
            out,
            state,
            None,
        )));
        send.send(UiCommand::Prompt {
            ticket: None,
            shown: None,
            text: "go".into(),
            skill: None,
            file_ids: vec![],
            limit: None,
        })
        .await
        .unwrap();
        // The walk is stalled far past any wait here (`WALK_WAIT` is 600 s in tests), so these
        // arrive only if the driver does not wait for it: no clock bound is needed.
        for expect in ["started", "text", "ended"] {
            let event = timeout(Duration::from_secs(30), events.recv())
                .await
                .unwrap_or_else(|_| panic!("{expect} was held behind the walk"))
                .unwrap();
            match (expect, &event) {
                ("started", UiEvent::TurnStarted)
                | ("text", UiEvent::Text { .. })
                | ("ended", UiEvent::TurnEnded { .. }) => {}
                _ => panic!("unexpected {event:?} for {expect}"),
            }
        }
        // The baseline never finished: the driver decides the turn has no rows.
        timeout(
            Duration::from_secs(30),
            skipped.subscribe().wait_for(|n| *n >= 1),
        )
        .await
        .expect("the turn was never decided")
        .unwrap();
        assert_eq!(*changes.borrow(), ChangedFiles::default());
        drop((send, driver, pipe));
    }

    /// #488: the journal is fed at the producer. The prompt is journaled as the person sees it (`shown`), never the
    /// text chela was sent; the reply text and the turn's end follow; the stream is the one the sockets get.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_driver_journals_the_shown_prompt_the_reply_text_and_the_turn_end() {
        use crate::journal::{Journal, Note, Shown, Sink, Task, TurnEnd};
        use std::sync::Mutex;
        const PROMPT: [u8; 32] = *b"00000000000000000000000000000001";
        struct Spy(Arc<Mutex<Vec<String>>>);
        impl Task for Spy {
            fn user(&self, text: &str, note: Option<Note>, prompt_id: Option<&str>) {
                assert!(prompt_id.is_some_and(|id| id.as_bytes() == PROMPT.as_slice()));
                self.0.lock().unwrap().push(format!("user:{text}:{note:?}"));
            }
            fn reply(&self, text: &str) {
                self.0.lock().unwrap().push(format!("reply:{text}"));
            }
            fn turn(&self, end: TurnEnd) {
                self.0.lock().unwrap().push(format!("turn:{end:?}"));
            }
            fn close(&self) {
                self.0.lock().unwrap().push("close".into());
            }
        }
        struct Host(Arc<Mutex<Vec<String>>>);
        impl Sink for Host {
            fn open(&self, _folder: &str) -> Option<(String, Box<dyn Task>)> {
                Some(("b".repeat(32), Box::new(Spy(self.0.clone()))))
            }
        }
        let log = Arc::new(Mutex::new(Vec::new()));
        let dir = tempfile::tempdir().unwrap();
        let mut state = preview_state(dir.path(), &[], false);
        state.journal = Journal::with(&Host(log.clone()), "~/w");
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        let (pipe, chela, input) = pipe_fixture_with_output(VecDeque::new(), true);
        let (send, commands) = mpsc::channel(1);
        let (out, mut events) = broadcast::channel(8);
        let driver = AbortOnDrop(tokio::spawn(drive(
            Arc::downgrade(&owner),
            owner.current(),
            chela,
            input,
            commands,
            out,
            state,
            None,
        )));
        send.send(UiCommand::Prompt {
            ticket: Some(Ticket {
                socket: 1,
                id: 1,
                prompt_id: Some(PROMPT),
            }),
            text: "ATTACHED EARLIER CHAT then typed".into(),
            skill: None,
            shown: Some(Shown {
                text: "typed".into(),
                note: Some(Note::ClaudeCode),
            }),
            file_ids: vec![],
            limit: None,
        })
        .await
        .unwrap();
        // The turn end is the last event the sockets get and the journal's `turn` is written before it is broadcast.
        let mut saw_output = false;
        loop {
            let event = timeout(Duration::from_secs(30), events.recv())
                .await
                .expect("no turn end")
                .unwrap();
            if matches!(event, UiEvent::ToolOutput { .. }) {
                saw_output = true;
            }
            if matches!(event, UiEvent::TurnEnded { .. }) {
                break;
            }
        }
        assert!(
            saw_output,
            "the private marker reached the socket broadcast, not the journal"
        );
        assert_eq!(
            *log.lock().unwrap(),
            [
                "user:typed:Some(ClaudeCode)",
                "reply:pipe read",
                "turn:Clean"
            ]
        );
        // The driver ending closes the journal, however it ends (here: aborted); nothing is written after it.
        let mut driver = driver;
        driver.0.abort();
        let _ = (&mut driver.0).await;
        assert_eq!(
            log.lock().unwrap().last().map(String::as_str),
            Some("close")
        );
        drop((send, driver, pipe));
    }

    fn managed_fixture_prompt(id: u32) -> UiCommand {
        UiCommand::Prompt {
            ticket: Some(Ticket {
                socket: 7,
                id,
                prompt_id: None,
            }),
            text: "fixture".into(),
            skill: None,
            shown: None,
            file_ids: vec![],
            limit: None,
        }
    }

    #[tokio::test]
    async fn close_seals_a_prompt_permit_that_outlives_the_drain() {
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        let (pipe, chela, input) = pipe_fixture(VecDeque::new());
        let (send, commands) = mpsc::channel(1);
        let permit = send.reserve().await.unwrap();
        let (out, mut events) = broadcast::channel(8);
        let dir = tempfile::tempdir().unwrap();
        let state = preview_state(dir.path(), &[], false);
        let admission = state.prompt_admission.clone();
        owner.close_within(CLOSE_GRACE);
        let driver = AbortOnDrop(tokio::spawn(drive(
            Arc::downgrade(&owner),
            owner.current(),
            chela,
            input,
            commands,
            out,
            state,
            None,
        )));
        assert!(matches!(
            timeout(Duration::from_secs(3), events.recv())
                .await
                .unwrap()
                .unwrap(),
            UiEvent::ManagedPromptTail
        ));
        // As on the managed socket, a reserved permit still has to pass the admission lock.
        let sealed = admission.lock().unwrap();
        if !*sealed {
            permit.send(managed_fixture_prompt(1));
            panic!("a reserved prompt was admitted after the terminal drain");
        }
        drop(sealed);
        drop((permit, driver, pipe));
    }

    #[tokio::test]
    async fn natural_stop_answers_what_is_queued_before_agent_stopped() {
        use tracing::instrument::WithSubscriber;
        use tracing_subscriber::{Layer, layer::SubscriberExt};

        // Admit a prompt at the existing exit-observation event, after the driver has selected
        // process_end and before it handles AgentStopped. No select ordering or sleep is needed.
        struct OnExit(mpsc::Sender<UiCommand>);
        impl<S: tracing::Subscriber> Layer<S> for OnExit {
            fn on_event(
                &self,
                event: &tracing::Event<'_>,
                _: tracing_subscriber::layer::Context<'_, S>,
            ) {
                if *event.metadata().level() == tracing::Level::INFO
                    && event.metadata().module_path()
                        == Some(module_path!().trim_end_matches("::tests"))
                    && event.metadata().fields().field("status").is_some()
                {
                    self.0.try_send(managed_fixture_prompt(1)).unwrap();
                    self.0
                        .try_send(UiCommand::SetGoal {
                            request: "g1".into(),
                            text: crate::protocol::GoalText("Sort photos".into()),
                            generation: 0,
                        })
                        .unwrap();
                }
            }
        }

        let (owner, supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        let mut pipe = Command::new("/bin/sh")
            .args([
                "-c",
                r#"printf '%s\n' '{"type":"process_end","exit_code":0}'"#,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let input = Input::new(
            pipe.stdin.take().unwrap(),
            crate::wire::frame::Signer::new([0; 32]),
            Duration::from_secs(2),
        );
        let chela = Events {
            lines: BufReader::new(pipe.stdout.take().unwrap()),
            buffered: VecDeque::new(),
            ended: false,
            probe: None,
            prompt_files: false,
            pictures: None,
        };
        let status = timeout(Duration::from_secs(3), pipe.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(status.success());
        assert!(supervisor.publish(State::Terminal(Terminal::Exited {
            status,
            stop: None,
            recovered: false,
        })));
        let (send, commands) = mpsc::channel(2);
        let (out, mut events) = broadcast::channel(8);
        let dir = tempfile::tempdir().unwrap();
        let state = preview_state(dir.path(), &[], false);
        let driver = AbortOnDrop(tokio::spawn(
            drive(
                Arc::downgrade(&owner),
                owner.current(),
                chela,
                input,
                commands,
                out,
                state,
                None,
            )
            .with_subscriber(tracing_subscriber::registry().with(OnExit(send))),
        ));
        let mut returned = false;
        let mut refused = false;
        timeout(Duration::from_secs(3), async {
            loop {
                match events.recv().await.unwrap() {
                    UiEvent::ManagedPromptState {
                        id: 1,
                        state: PromptFate::NotSent,
                        ..
                    } => returned = true,
                    UiEvent::GoalResult { request, code } => {
                        assert_eq!((&*request, code), ("g1", GoalResultCode::Unavailable));
                        refused = true;
                    }
                    UiEvent::AgentStopped { reason } => {
                        assert_eq!(reason, StopReason::ChelaEnded);
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert!(
            returned,
            "the queued prompt must be returned before the stop"
        );
        assert!(refused, "the queued goal change must be answered too");
        drop(driver);
    }

    /// #488: a prompt that never reached chela is not the person's chat: it is journaled only once written.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_prompt_that_could_not_be_written_is_not_journaled() {
        use crate::journal::{Journal, Note, Shown, Sink, Task, TurnEnd};
        use std::sync::Mutex;
        struct Spy(Arc<Mutex<Vec<String>>>);
        impl Task for Spy {
            fn user(&self, text: &str, _: Option<Note>, _prompt_id: Option<&str>) {
                self.0.lock().unwrap().push(format!("user:{text}"));
            }
            fn reply(&self, text: &str) {
                self.0.lock().unwrap().push(format!("reply:{text}"));
            }
            fn turn(&self, end: TurnEnd) {
                self.0.lock().unwrap().push(format!("turn:{end:?}"));
            }
            fn close(&self) {
                self.0.lock().unwrap().push("close".into());
            }
        }
        struct Host(Arc<Mutex<Vec<String>>>);
        impl Sink for Host {
            fn open(&self, _folder: &str) -> Option<(String, Box<dyn Task>)> {
                Some(("c".repeat(32), Box::new(Spy(self.0.clone()))))
            }
        }
        let log = Arc::new(Mutex::new(Vec::new()));
        let dir = tempfile::tempdir().unwrap();
        let mut state = preview_state(dir.path(), &[], false);
        state.journal = Journal::with(&Host(log.clone()), "~/w");
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        // chela closes its input at once but stays up, so the write fails and the output is still open.
        let (gate, fixture) = std::os::unix::net::UnixStream::pair().unwrap();
        let mut pipe = Command::new("/bin/sh")
            .args([
                "-c",
                r#"exec 0<&-; printf 'ready\n' >&2; IFS= read -r release <&2"#,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(std::os::fd::OwnedFd::from(fixture)))
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let input = Input::new(
            pipe.stdin.take().unwrap(),
            crate::wire::frame::Signer::new([0; 32]),
            Duration::from_secs(2),
        );
        let chela = Events {
            lines: BufReader::new(pipe.stdout.take().unwrap()),
            buffered: VecDeque::new(),
            ended: false,
            probe: None,
            prompt_files: false,
            pictures: None,
        };
        gate.set_nonblocking(true).unwrap();
        let mut ready = BufReader::new(tokio::net::UnixStream::from_std(gate).unwrap());
        let mut line = String::new();
        use tokio::io::AsyncBufReadExt;
        timeout(Duration::from_secs(3), ready.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(line, "ready\n");

        let (send, commands) = mpsc::channel(2);
        let (out, mut events) = broadcast::channel(8);
        // Both commands are in the channel before the first one attempts the broken write.
        send.try_send(UiCommand::Prompt {
            ticket: Some(Ticket {
                socket: 7,
                id: 1,
                prompt_id: None,
            }),
            text: "never delivered".into(),
            skill: None,
            shown: Some(Shown {
                text: "never delivered".into(),
                note: None,
            }),
            file_ids: vec![],
            limit: None,
        })
        .unwrap();
        send.try_send(managed_fixture_prompt(2)).unwrap();
        let driver = AbortOnDrop(tokio::spawn(drive(
            Arc::downgrade(&owner),
            owner.current(),
            chela,
            input,
            commands,
            out,
            state,
            None,
        )));
        let mut uncertain = false;
        let mut returned = false;
        loop {
            let event = timeout(Duration::from_secs(30), events.recv())
                .await
                .expect("the stop never came")
                .unwrap();
            match event {
                UiEvent::ManagedPromptState { id: 1, state, .. } => {
                    assert_eq!(state, PromptFate::Unsure);
                    assert!(!uncertain);
                    uncertain = true;
                }
                UiEvent::ManagedPromptState { id: 2, state, .. } => {
                    assert_eq!(state, PromptFate::NotSent);
                    assert!(uncertain && !returned);
                    returned = true;
                }
                UiEvent::AgentStopped { reason } => {
                    assert_eq!(reason, StopReason::WriteFailed);
                    break;
                }
                _ => {}
            }
        }
        assert!(
            uncertain && returned,
            "both prompt fates must precede the stop"
        );
        // The commands closing ends the driver, and that closes the journal.
        drop(send);
        let mut driver = driver;
        let _ = timeout(Duration::from_secs(30), &mut driver.0)
            .await
            .expect("the driver never ended");
        assert_eq!(*log.lock().unwrap(), ["close"]);
        drop(pipe);
    }

    #[tokio::test]
    async fn a_refused_skill_drops_the_baseline_of_the_prompt_it_belonged_to() {
        // The turn never starts, so the prompt's baseline would sit waiting for one; the refusal removes it (the
        // `dropped` hook counts it like a rejecting ack does) and the next prompt gets a baseline of its own.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "x").unwrap();
        let mut state = preview_state(dir.path(), &[], true);
        let dropped = watch::channel(0u64).0;
        state.watch = Some(FolderWatch {
            pin: Arc::new(crate::snapshot::Pin::at(dir.path()).unwrap()),
            resolved: watch::channel(0).0,
            compared: watch::channel(0).0,
            dropped: dropped.clone(),
            skipped: watch::channel(0).0,
        });
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        let exit = owner.current();
        let pipe_script = r#"while IFS= read -r line; do
            case "$line" in
              *'"skill":"nope"'*) printf '%s\n' '{"type":"error","fatal":false,"code":"unknown_skill","message":"unknown skill"}' ;;
              *) printf '%s\n' '{"type":"turn_start"}' '{"type":"turn_end","stop_reason":"end_turn"}' ;;
            esac
          done"#;
        let mut pipe = Command::new("/bin/sh")
            .args(["-c", pipe_script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let input = Input::new(
            pipe.stdin.take().unwrap(),
            crate::wire::frame::Signer::new([0; 32]),
            Duration::from_secs(2),
        );
        let chela = Events {
            lines: BufReader::new(pipe.stdout.take().unwrap()),
            buffered: VecDeque::new(),
            ended: false,
            probe: None,
            prompt_files: false,
            pictures: None,
        };
        let (send, commands) = mpsc::channel(4);
        let (out, mut events) = broadcast::channel(16);
        state.skill_prompts = true;
        let _driver = AbortOnDrop(tokio::spawn(drive(
            Arc::downgrade(&owner),
            exit,
            chela,
            input,
            commands,
            out,
            state,
            None,
        )));
        send.send(UiCommand::Prompt {
            ticket: None,
            shown: None,
            text: "x".into(),
            skill: Some("nope".into()),
            file_ids: vec![],
            limit: None,
        })
        .await
        .unwrap();
        let first = timeout(Duration::from_secs(5), async {
            loop {
                if let UiEvent::Error { code, .. } = events.recv().await.unwrap() {
                    break code;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(first, "unknown_skill");
        timeout(
            Duration::from_secs(5),
            dropped.subscribe().wait_for(|n| *n >= 1),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(*dropped.borrow(), 1);
        // A turn that follows starts clean: the next prompt runs and the count does not move again.
        send.send(UiCommand::Prompt {
            ticket: None,
            shown: None,
            text: "again".into(),
            skill: None,
            file_ids: vec![],
            limit: None,
        })
        .await
        .unwrap();
        timeout(Duration::from_secs(5), async {
            loop {
                if matches!(events.recv().await.unwrap(), UiEvent::TurnEnded { .. }) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(*dropped.borrow(), 1);
    }

    #[tokio::test]
    async fn retired_owner_refuses_queued_command_before_touching_live_pipe() {
        for explicit in [true, false] {
            let (owner, supervisor) = pair(Policy::default()).unwrap();
            let owner = Slot::new(owner);
            let exit = owner.current();
            let (pipe, chela, input) = pipe_fixture(VecDeque::new());
            let (send, commands) = mpsc::channel(1);
            let (out, mut events) = broadcast::channel(8);
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join("a.txt"), "x").unwrap();
            let state = preview_state(dir.path(), &[], true);
            let changes = state.changes.clone();
            let mut driver = AbortOnDrop(tokio::spawn(drive(
                Arc::downgrade(&owner),
                exit.clone(),
                chela,
                input,
                commands,
                out,
                state,
                None,
            )));
            let prompt = || UiCommand::Prompt {
                ticket: None,
                shown: None,
                text: "fixture".into(),
                skill: None,
                file_ids: vec![],
                limit: None,
            };
            send.send(prompt()).await.unwrap();
            let receive = |mut events: broadcast::Receiver<UiEvent>| async move {
                let event = timeout(Duration::from_secs(3), events.recv())
                    .await
                    .unwrap()
                    .unwrap();
                (events, event)
            };
            let (next, started) = receive(events).await;
            assert!(matches!(started, UiEvent::TurnStarted));
            let (next, text) = receive(next).await;
            assert!(matches!(text, UiEvent::Text { text } if text == "pipe read"));
            let (pending, ended) = receive(next).await;
            assert!(matches!(ended, UiEvent::TurnEnded { .. }), "{ended:?}");
            events = pending;

            let permit = send.reserve().await.unwrap();
            if explicit {
                owner.stop();
            } else {
                assert!(supervisor.publish(State::Terminal(Terminal::Exited {
                    status: ExitStatus::from_raw(0),
                    stop: None,
                    recovered: false,
                })));
            }
            permit.send(prompt());
            let (events, event) = receive(events).await;
            assert!(
                matches!(&event, UiEvent::Error { code, .. } if code == "agent_stopped"),
                "unexpected event after retirement (explicit={explicit}): {event:?}"
            );
            // The turn is over, so no later event moves the list: list the file now.
            changes.send_modify(|c| c.files.push("a.txt".into()));
            // A preview queued behind the stop is read-only: it is served (#268).
            send.send(UiCommand::Preview {
                id: "q9".into(),
                path: "a.txt".into(),
            })
            .await
            .unwrap();
            let (mut events, event) = receive(events).await;
            assert_eq!(
                event,
                UiEvent::Preview {
                    id: "q9".into(),
                    path: "a.txt".into(),
                    text: Some("x".into()),
                    refused: None,
                },
                "a preview after retirement (explicit={explicit})"
            );
            // Every write is still refused, with no id, and reaches nothing.
            for command in [
                prompt(),
                UiCommand::Interrupt {},
                UiCommand::ApprovalReply {
                    id: "i".into(),
                    nonce: "n".into(),
                    decision: "approve".into(),
                },
            ] {
                send.send(command).await.unwrap();
                let (next, event) = receive(events).await;
                events = next;
                assert!(
                    matches!(&event, UiEvent::Error { code, id } if code == "agent_stopped" && id.is_none()),
                    "a write after retirement (explicit={explicit}): {event:?}"
                );
            }
            drop(send);
            timeout(Duration::from_secs(3), &mut driver.0)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                finish_pipe(pipe).await,
                b"pipe read\n",
                "only the control reached the pipe"
            );
        }
    }

    /// #268: a preview admitted before chela's stop and dispatched after it is served.
    #[tokio::test]
    async fn preview_queued_before_stop_is_served_after_it() {
        let (owner, supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        let (pipe, chela, input) = pipe_fixture(VecDeque::new());
        let (send, commands) = mpsc::channel(1);
        let (out, mut events) = broadcast::channel(8);
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "x").unwrap();
        let state = preview_state(dir.path(), &["a.txt"], true);
        let mut driver = AbortOnDrop(tokio::spawn(drive(
            Arc::downgrade(&owner),
            owner.current(),
            chela,
            input,
            commands,
            out,
            state,
            None,
        )));
        let permit = send.reserve().await.unwrap();
        assert!(supervisor.publish(State::Terminal(Terminal::Exited {
            status: ExitStatus::from_raw(0),
            stop: None,
            recovered: false,
        })));
        permit.send(UiCommand::Preview {
            id: "q1".into(),
            path: "a.txt".into(),
        });
        let served = timeout(Duration::from_secs(30), async {
            loop {
                // Anything else (a stop notice) is not the reply.
                if let UiEvent::Preview { text, refused, .. } = events.recv().await.unwrap() {
                    break (text, refused);
                }
            }
        })
        .await
        .expect("no preview reply");
        assert_eq!(served, (Some("x".to_owned()), None));
        drop(send);
        timeout(Duration::from_secs(3), &mut driver.0)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(finish_pipe(pipe).await, b"", "nothing reached the pipe");
    }

    /// #268: the task's close refuses a preview with its own id, and the launch pin is
    /// released exactly once, after the read that still held it has ended.
    #[tokio::test]
    async fn preview_after_close_is_refused_and_pin_released_once() {
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        let (pipe, chela, input) = pipe_fixture(VecDeque::new());
        let (send, commands) = mpsc::channel(4);
        let (out, mut events) = broadcast::channel(8);
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("close-slow.txt"), "x").unwrap();
        let state = preview_state(dir.path(), &["close-slow.txt"], true);
        let pin = Arc::downgrade(&state.preview.as_ref().unwrap().pin);
        let closing = state.closing.clone();
        let mut driver = AbortOnDrop(tokio::spawn(drive(
            Arc::downgrade(&owner),
            owner.current(),
            chela,
            input,
            commands,
            out,
            state,
            None,
        )));
        let hold = crate::preview::stall_reads_of("close-slow.txt");
        send.send(UiCommand::Preview {
            id: "p1".into(),
            path: "close-slow.txt".into(),
        })
        .await
        .unwrap();
        // The command is handled in order: the read is in flight once the next one is busy.
        send.send(UiCommand::Preview {
            id: "p0".into(),
            path: "close-slow.txt".into(),
        })
        .await
        .unwrap();
        let busy = timeout(Duration::from_secs(30), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(&busy, UiEvent::Preview { id, refused: Some("busy"), .. } if id == "p0"));
        closing.store(true, Ordering::Relaxed);
        send.send(UiCommand::Preview {
            id: "p2".into(),
            path: "close-slow.txt".into(),
        })
        .await
        .unwrap();
        let refused = timeout(Duration::from_secs(30), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(&refused, UiEvent::Error { code, id } if code == "agent_stopped" && id.as_deref() == Some("p2")),
            "{refused:?}"
        );
        // The driver ends with the supervisor on a close; the stalled read still holds the pin.
        drop(send);
        timeout(Duration::from_secs(3), &mut driver.0)
            .await
            .unwrap()
            .unwrap();
        assert!(pin.upgrade().is_some(), "the in-flight read holds the pin");
        drop(hold);
        timeout(Duration::from_secs(30), async {
            while pin.upgrade().is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the pin was released after the read ended");
        drop(pipe);
    }

    /// #268: the FIRST request, already in flight when the task starts closing, never delivers text.
    #[tokio::test]
    async fn preview_in_flight_at_close_is_never_delivered_as_text() {
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let owner = Slot::new(owner);
        let (_pipe, chela, input) = pipe_fixture(VecDeque::new());
        let (send, commands) = mpsc::channel(4);
        let (out, mut events) = broadcast::channel(8);
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("inflight-close.txt"), "BODY").unwrap();
        let state = preview_state(dir.path(), &["inflight-close.txt"], true);
        let closing = state.closing.clone();
        let _driver = AbortOnDrop(tokio::spawn(drive(
            Arc::downgrade(&owner),
            owner.current(),
            chela,
            input,
            commands,
            out,
            state,
            None,
        )));
        let hold = crate::preview::stall_reads_of("inflight-close.txt");
        for id in ["first", "probe"] {
            send.send(UiCommand::Preview {
                id: id.into(),
                path: "inflight-close.txt".into(),
            })
            .await
            .unwrap();
        }
        // `busy` for the probe proves the first read is in flight (in order, no clock).
        let busy = timeout(Duration::from_secs(30), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(&busy, UiEvent::Preview { id, refused: Some("busy"), .. } if id == "probe")
        );
        closing.store(true, Ordering::Relaxed);
        drop(hold);
        let reply = timeout(Duration::from_secs(30), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            reply,
            UiEvent::Preview {
                id: "first".into(),
                path: "inflight-close.txt".into(),
                text: None,
                refused: Some("unavailable"),
            }
        );
    }

    #[tokio::test]
    async fn buffered_auto_denial_claims_the_live_owner_before_writing() {
        for retired in [false, true] {
            let (owner, _supervisor) = pair(Policy::default()).unwrap();
            let owner = Slot::new(owner);
            let exit = owner.current();
            let (pipe, chela, input) = pipe_fixture(VecDeque::from([
                json!({"type":"approval_request","id":"fixture","action_hash":"fixture-hash"}),
                json!({"type":"thinking","text":"after-approval"}),
            ]));
            if retired {
                owner.stop();
            }
            let (send, commands) = mpsc::channel(1);
            let (out, mut events) = broadcast::channel(8);
            let state = Shared {
                files: None,
                journal: None,
                allow_all: false,
                stopped: watch::channel(None).0,
                approval: watch::channel(false).0,
                sandbox_unavailable: watch::channel(false).0,
                changes: watch::channel(ChangedFiles::default()).0,
                usage: watch::channel(Usage::default()).0,
                turn: watch::channel(crate::turn_view::TurnView::default()).0,
                prompt_admission: Arc::default(),
                closing: Arc::default(),
                root: None,
                watch: None,
                preview: None,
                skills: None,
                skill_root: None,
                skill_launch: Arc::default(),
                agents: Vec::new(),
                skill_prompts: false,
                published: watch::channel(Published::default()).0,
                safety: watch::channel(None).0,
                bg_poll: BackgroundPoll::default(),
            };
            let mut driver = AbortOnDrop(tokio::spawn(drive(
                Arc::downgrade(&owner),
                exit,
                chela,
                input,
                commands,
                out,
                state,
                None,
            )));
            timeout(Duration::from_secs(3), async {
                let first = events.recv().await.unwrap();
                if retired {
                    assert!(
                        matches!(&first, UiEvent::Error { code, .. } if code == "agent_stopped"),
                        "{first:?}"
                    );
                } else {
                    assert!(
                        matches!(&first, UiEvent::ApprovalAutoDenied { id, .. } if id == "fixture"),
                        "{first:?}"
                    );
                }
                let barrier = events.recv().await.unwrap();
                assert!(
                    matches!(&barrier, UiEvent::Thinking { text } if text == "after-approval"),
                    "{barrier:?}"
                );
            })
            .await
            .unwrap();
            drop(send);
            timeout(Duration::from_secs(3), &mut driver.0)
                .await
                .unwrap()
                .unwrap();
            let trace = finish_pipe(pipe).await;
            assert_eq!(
                trace.as_slice(),
                if retired { &b""[..] } else { b"pipe read\n" }
            );
        }
    }

    #[tokio::test]
    async fn one_previously_claimed_write_can_reach_the_pipe_after_retirement() {
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let observer = owner.observer();
        let claim = observer.claim_command().unwrap();
        let (pipe, _events, mut input) = pipe_fixture(VecDeque::new());
        let pending = input.send_claimed(claim, "prompt", None, json!({"text":"fixture"}));
        owner.stop();
        assert!(observer.claim_command().is_none());
        pending.await.unwrap();
        drop(input);
        assert_eq!(finish_pipe(pipe).await, b"pipe read\n");
    }

    #[test]
    fn expired_absolute_wait_requires_publication_by_its_cutoff() {
        let (owner, supervisor) = pair(Policy::default()).unwrap();
        let stop = Some(StopCause::Requested);
        assert!(supervisor.publish(State::Running { stop }));
        let observer = owner.observer();
        let expired = std::time::Instant::now();
        assert_eq!(observe_until(&observer, expired), Teardown::TimedOut);
        assert_eq!(observer.state(), State::Running { stop });
        let status = ExitStatus::from_raw(9);
        assert!(supervisor.publish(State::Terminal(Terminal::Exited {
            status,
            stop,
            recovered: false,
        })));
        assert_eq!(observe_until(&observer, expired), Teardown::TimedOut);
        assert_eq!(
            observe_until(&observer, Instant::now()),
            Teardown::Exited(status)
        );
    }

    #[tokio::test]
    async fn finished_reads_a_completed_failure_after_cooperative_budget_is_exhausted() {
        let mut completed =
            tokio::spawn(async { Err::<(), _>(std::io::Error::other("fixture server failure")) });
        let mut pending = tokio::spawn(std::future::pending::<()>());
        while !completed.is_finished() {
            tokio::task::yield_now().await;
        }
        while tokio::task::coop::has_budget_remaining() {
            tokio::task::coop::consume_budget().await;
        }

        let error = finished(&mut completed)
            .expect("a completed task has an outcome even without cooperative budget")
            .unwrap()
            .unwrap_err();
        assert_eq!(error.to_string(), "fixture server failure");
        assert!(finished(&mut pending).is_none());
        pending.abort();
    }

    #[test]
    fn expired_wait_leaves_live_child_termination_with_its_owner() {
        use crate::child_process::{self, Handoff, Owned};
        use std::{io, process, sync::mpsc};

        struct HeldChild {
            child: process::Child,
            before_kill: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
        }

        impl Owned for HeldChild {
            fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
                self.child.try_wait()
            }

            fn kill(&mut self) -> io::Result<()> {
                if let Some((entered, release)) = self.before_kill.take() {
                    let _ = entered.send(());
                    let _ = release.recv_timeout(Duration::from_secs(2));
                }
                self.child.kill()
            }
        }

        impl Drop for HeldChild {
            fn drop(&mut self) {
                if matches!(self.child.try_wait(), Ok(Some(_))) {
                    return;
                }
                let kill = self.child.kill();
                let deadline = Instant::now() + Duration::from_secs(10);
                loop {
                    match self.child.try_wait() {
                        Ok(Some(_)) => return,
                        Ok(None) if Instant::now() < deadline => {
                            std::thread::sleep(Duration::from_millis(5))
                        }
                        last => {
                            eprintln!(
                                "private child {} cleanup did not confirm exit; kill={kill:?}, wait={last:?}",
                                self.child.id()
                            );
                            return;
                        }
                    }
                }
            }
        }

        let (entered, waiting) = mpsc::channel();
        let (release, hold) = mpsc::channel();
        let pending = child_process::start_with(Policy::default(), move || {
            let child = process::Command::new("sleep").arg("20").spawn()?;
            let handoff = Handoff {
                pid: child.id(),
                stdin: None,
                stdout: None,
                stderr: None,
            };
            Ok((
                HeldChild {
                    child,
                    before_kill: Some((entered, hold)),
                },
                handoff,
            ))
        })
        .unwrap();
        let _handoff = pending
            .handoff
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .unwrap();
        let observer = pending.owner.observer();
        pending.owner.stop();
        waiting.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(observe_until(&observer, Instant::now()), Teardown::TimedOut);
        assert!(matches!(observer.state(), State::Running { .. }));
        release.send(()).unwrap();
        assert!(matches!(
            observe_blocking(&observer, Duration::from_secs(2)),
            Teardown::Exited(_)
        ));
    }

    /// A caller deadline is `TimedOut`, changes no state, and the owner's later record
    /// (here a bounded reap that saw no exit) still reaches the caller as `Unconfirmed`.
    #[tokio::test]
    async fn caller_timeout_and_unconfirmed_stay_distinct_failures() {
        let (owner, sup) = pair(Policy::default()).unwrap();
        let running = State::Running {
            stop: Some(StopCause::Requested),
        };
        assert!(sup.publish(running));
        let exit = owner.observer();
        let waited = observe(&exit, Duration::from_millis(20)).await;
        assert_eq!(waited, Teardown::TimedOut);
        assert_eq!(exit.state(), running, "a caller timeout touches no state");
        assert!(waited.into_result().is_err());
        let last = Failure::NoExitAfterKill;
        let stop = Some(StopCause::Requested);
        let unconfirmed = Terminal::Unconfirmed {
            stop,
            last,
            recovered: false,
        };
        assert!(sup.publish(State::Terminal(unconfirmed)));
        let ended = observe(&exit, STOP_DEADLINE).await;
        assert!(matches!(&ended, Teardown::Unconfirmed(why) if why.contains("NoExitAfterKill")));
        let err = ended.into_result().unwrap_err().to_string();
        assert!(err.contains("may still be running"), "{err}");
    }

    /// The blocking wait keeps the same three outcomes apart without any runtime: a caller
    /// timeout touches no state, and a bounded reap without an exit stays `Unconfirmed`.
    #[test]
    fn blocking_observation_keeps_timeout_unconfirmed_and_exit_distinct() {
        let (owner, sup) = pair(Policy::default()).unwrap();
        let stop = Some(StopCause::Requested);
        assert!(sup.publish(State::Running { stop }));
        let exit = owner.observer();
        let waited = observe_blocking(&exit, Duration::from_millis(20));
        assert_eq!(waited, Teardown::TimedOut);
        assert_eq!(exit.state(), State::Running { stop });
        let last = Failure::NoExitAfterKill;
        let unconfirmed = Terminal::Unconfirmed {
            stop,
            last,
            recovered: false,
        };
        assert!(sup.publish(State::Terminal(unconfirmed)));
        let ended = observe_blocking(&exit, STOP_DEADLINE);
        assert!(matches!(&ended, Teardown::Unconfirmed(why) if why.contains("NoExitAfterKill")));
        let (owner, sup) = pair(Policy::default()).unwrap();
        let status = ExitStatus::from_raw(9);
        assert!(sup.publish(State::Running { stop }));
        let exited = Terminal::Exited {
            status,
            stop,
            recovered: false,
        };
        assert!(sup.publish(State::Terminal(exited)));
        let observed = observe_blocking(&owner.observer(), STOP_DEADLINE);
        assert_eq!(observed, Teardown::Exited(status));
    }

    /// The actual blocking stop warns for a supervisor task that already panicked and stays
    /// silent for one still running (only cancelled); either way the owner's terminal record
    /// alone decides the outcome.
    #[test]
    fn blocking_stop_warns_for_an_ended_supervisor_panic_only() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let panicked = rt.spawn(async { panic!("synthetic supervisor panic") });
        let idle = rt.spawn(std::future::pending::<()>());
        rt.block_on(async {
            for _ in 0..1000 {
                if panicked.is_finished() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        });
        assert!(panicked.is_finished(), "the synthetic panic ended its task");
        let status = ExitStatus::from_raw(9);
        let stop = |task: JoinHandle<()>| {
            let (owner, sup) = pair(Policy::default()).unwrap();
            assert!(sup.publish(State::Running { stop: None }));
            let exited = Terminal::Exited {
                status,
                stop: Some(StopCause::Requested),
                recovered: false,
            };
            assert!(sup.publish(State::Terminal(exited)));
            let handle = Handle {
                published: watch::channel(Published::default()).0,
                safety: watch::channel(None).0,
                commands: mpsc::channel(1).0,
                events: broadcast::channel(1).0,
                stopped: watch::channel(None).0,
                approval: watch::channel(false).0,
                sandbox_unavailable: watch::channel(false).0,
                changes: watch::channel(ChangedFiles::default()).0,
                usage: watch::channel(Usage::default()).0,
                turn: watch::channel(crate::turn_view::TurnView::default()).0,
                baselines: None,
                compared: None,
                dropped: None,
                skipped: None,
                prompt_admission: Arc::default(),
                closing: Arc::new(AtomicBool::new(false)),
                task,
                owner: Slot::new(owner),
            };
            warnings::during(|| handle.stop_blocking(Duration::from_secs(1)))
        };
        let (teardown, warned) = stop(panicked);
        assert_eq!(teardown, Teardown::Exited(status));
        assert_eq!(warned.len(), 1, "{warned:?}");
        assert!(
            warned[0].starts_with("the chela supervisor task panicked: ")
                && warned[0].contains("synthetic supervisor panic"),
            "{warned:?}"
        );
        let (teardown, warned) = stop(idle);
        assert_eq!(teardown, Teardown::Exited(status));
        assert!(
            warned.is_empty(),
            "a running supervisor is only cancelled: {warned:?}"
        );
    }

    #[tokio::test]
    async fn only_an_observed_exit_is_confirmed() {
        let (owner, sup) = pair(Policy::default()).unwrap();
        let status = ExitStatus::from_raw(9);
        assert!(sup.publish(State::Running { stop: None }));
        let stop = Some(StopCause::Requested);
        let exited = Terminal::Exited {
            status,
            stop,
            recovered: false,
        };
        assert!(sup.publish(State::Terminal(exited)));
        let teardown = observe(&owner.observer(), STOP_DEADLINE).await;
        assert_eq!(teardown, Teardown::Exited(status));
        assert!(teardown.into_result().is_ok());
    }
}

#[cfg(all(test, unix))]
mod watch_tests {
    use super::*;
    use crate::wire::SandboxPreset;

    #[test]
    fn a_folder_is_compared_only_when_the_task_is_confined_to_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let pinned = crate::folder::pin(&root).unwrap();
        let watch = |p: &crate::folder::Pinned, sandbox| FolderWatch::of(p, sandbox);
        // Compared exactly where the task's commands cannot leave the folder (macOS).
        assert_eq!(
            watch(&pinned, Some(SandboxPreset::WorkspaceWrite)).is_some(),
            crate::wire::confines(Some(SandboxPreset::WorkspaceWrite)),
        );
        assert!(watch(&pinned, None).is_none(), "unknown sandbox");
        assert!(watch(&pinned, Some(SandboxPreset::ReadOnly)).is_none());
        assert!(watch(&pinned, Some(SandboxPreset::DangerFullAccess)).is_none());
        let other = pinned.clone().with_other_identity();
        // Activation makes no filesystem call, so it cannot refuse a wrong identity; the walk
        // does, and gives no rows.
        if let Some(w) = watch(&other, Some(SandboxPreset::WorkspaceWrite)) {
            let snap = crate::snapshot::take(&w.pin, Duration::from_secs(5));
            assert!(!snap.is_complete(), "not the directory chela entered");
        }
    }

    fn sent(id: &str, walked: bool) -> Sent {
        Sent {
            id: id.into(),
            before: walked.then(|| {
                let (tx, rx) = oneshot::channel();
                let _ = tx.send(Some(Arc::new(crate::snapshot::Snapshot::default())));
                rx
            }),
        }
    }

    #[test]
    fn the_prompts_waiting_are_bounded_and_the_oldest_is_forgotten() {
        let mut waiting = Vec::new();
        for n in 0..MAX_SENT * 3 {
            remember(&mut waiting, sent(&n.to_string(), n == 0));
            assert!(waiting.len() <= MAX_SENT);
        }
        assert_eq!(waiting.len(), MAX_SENT);
        assert_eq!(waiting[0].id, (MAX_SENT * 2).to_string());
        // The forgotten one's baseline is gone with it: a turn takes no rows.
        assert!(claim_before(&mut waiting).is_none());
    }

    #[test]
    fn a_turn_takes_the_baseline_of_a_lone_idle_prompt_only() {
        let mut one = vec![sent("a", true)];
        assert!(claim_before(&mut one).is_some());
        assert!(one.is_empty());
        // A prompt sent behind a turn has no baseline.
        assert!(claim_before(&mut vec![sent("a", false)]).is_none());
        // Another prompt was sent before the turn started: the turn cannot be told from a
        // dropped prompt, so it is not compared; the later prompt stays for its own turn.
        let mut two = vec![sent("a", true), sent("b", false)];
        assert!(claim_before(&mut two).is_none());
        assert_eq!(two.len(), 1);
        assert!(claim_before(&mut Vec::new()).is_none());
    }

    #[test]
    fn a_skill_goes_as_the_skill_member_only_to_a_chela_that_takes_it() {
        let body = |text: &str, skill: Option<&str>, yes: bool| {
            prompt_body(text.into(), skill.map(Into::into), yes)
        };
        // chela >= 1.62.0: the member, with the arguments (possibly empty) as the text.
        assert_eq!(
            body("src/app", Some("format"), true),
            json!({"text":"src/app","skill":"format"})
        );
        assert_eq!(
            body("", Some("format"), true),
            json!({"text":"","skill":"format"})
        );
        // 1.56 to 1.61 would ignore the member: it gets the text the message box held, exactly as before.
        assert_eq!(
            body("src/app", Some("format"), false),
            json!({"text":"/format src/app"})
        );
        assert_eq!(body("", Some("format"), false), json!({"text":"/format"}));
        assert_eq!(
            body("a\nb", Some("pr:x"), false),
            json!({"text":"/pr:x a\nb"})
        );
        // A plain prompt is the same for both.
        for yes in [true, false] {
            assert_eq!(body("hi", None, yes), json!({"text":"hi"}));
        }
    }

    #[test]
    fn task_info_says_skill_prompts_only_for_a_chela_that_takes_them() {
        let info = TaskInfo {
            folder: "~/w".into(),
            sandbox: None,
            model: "m1".into(),
            provider: crate::models::Provider::Anthropic,
            ask: Default::default(),
        };
        let flag = |yes: bool| {
            let lists = Lists {
                skill_prompts: yes,
                ..Lists::default()
            };
            serde_json::to_value(info.event(Counts::default(), &lists))
                .unwrap()
                .get("skill_prompts")
                .cloned()
        };
        assert_eq!(flag(true), Some(json!(true)));
        assert_eq!(flag(false), None);
    }

    #[test]
    fn task_info_carries_the_history_id_only_when_the_host_keeps_a_copy() {
        let info = TaskInfo {
            folder: "~/w".into(),
            sandbox: None,
            model: "m1".into(),
            provider: crate::models::Provider::Anthropic,
            ask: Default::default(),
        };
        let id = |history_id: Option<String>| {
            let lists = Lists {
                history_id,
                ..Lists::default()
            };
            serde_json::to_value(info.event(Counts::default(), &lists))
                .unwrap()
                .get("history_id")
                .cloned()
        };
        assert_eq!(id(Some("c".repeat(32))), Some(json!("c".repeat(32))));
        assert_eq!(id(None), None);
    }

    #[test]
    fn task_info_says_skills_on_claude_code_only_for_a_chela_that_takes_them() {
        let info = TaskInfo {
            folder: "~/w".into(),
            sandbox: None,
            model: "m1".into(),
            provider: crate::models::Provider::Anthropic,
            ask: Default::default(),
        };
        let flag = |yes: bool| {
            let lists = Lists {
                skills_on_claude_code: yes,
                ..Lists::default()
            };
            serde_json::to_value(info.event(Counts::default(), &lists))
                .unwrap()
                .get("skills_on_claude_code")
                .cloned()
        };
        assert_eq!(flag(true), Some(json!(true)));
        assert_eq!(flag(false), None);
    }

    #[test]
    fn only_the_two_non_fatal_skill_errors_refuse_a_skill() {
        assert!(refuses_skill(
            &json!({"type":"error","fatal":false,"code":"unknown_skill"})
        ));
        assert!(refuses_skill(
            &json!({"type":"error","fatal":false,"code":"skill_unreadable"})
        ));
        assert!(!refuses_skill(
            &json!({"type":"error","fatal":true,"code":"unknown_skill"})
        ));
        assert!(!refuses_skill(
            &json!({"type":"error","code":"unknown_skill"})
        ));
        assert!(!refuses_skill(
            &json!({"type":"error","fatal":false,"code":"usage"})
        ));
        assert!(!refuses_skill(
            &json!({"type":"skill_loaded","name":"deploy"})
        ));
    }

    #[test]
    fn only_a_turn_end_or_a_fatal_error_ends_a_turn() {
        assert!(ends_turn(&json!({"type":"turn_end"})));
        assert!(ends_turn(&json!({"type":"error","fatal":true})));
        assert!(ends_turn(&json!({"type":"error"})));
        assert!(!ends_turn(&json!({"type":"error","fatal":false})));
        assert!(!ends_turn(&json!({"type":"process_end"})));
        assert!(!ends_turn(&json!({"type":"turn_start"})));
    }
}
