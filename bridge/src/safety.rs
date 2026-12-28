//! Changing a task's Safety level while its chat is open (#559).
//!
//! chela takes its Safety flags only at start, so a change closes the chat's chela and starts the
//! same command line again with the new flags and `--continue <session id>`. This module holds
//! what that needs: the pending change, what still keeps the old process busy, the session id
//! file and the second start. The lifecycle driver does the replacing.

use crate::{
    child_owner::{Owner, Replacing, Slot},
    folder::{AskCommands, Pinned},
    protocol::{SafetyFailure, SafetyLevel, SafetyOutcome, UiEvent},
    wire::{self, SandboxPreset},
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    path::PathBuf,
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::time::Instant;

/// The longest session id the bridge passes back to chela.
const MAX_SESSION_ID: usize = 128;

/// chela's own id of one conversation. Never logged and never sent to the UI.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SessionId(String);

impl SessionId {
    /// `None` for anything that is not a short token, or that chela could read as a flag.
    fn parse(text: &str) -> Option<Self> {
        let text = text.trim_end_matches(['\r', '\n']);
        let ok = (1..=MAX_SESSION_ID).contains(&text.len())
            && !text.starts_with('-')
            && text
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        ok.then(|| Self(text.to_owned()))
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for SessionId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SessionId(<hidden>)")
    }
}

/// The private directory chela writes its session id into (`CHELA_SESSION_ID_FILE`). The file
/// must not exist before chela starts. Both are removed once read, and on drop.
pub(crate) struct IdFile(tempfile::TempDir);

impl IdFile {
    /// `None` when no private directory could be made: the task then cannot change its Safety.
    pub(crate) fn new() -> Option<Self> {
        // Made for this user only: the umask must not decide who can read the id.
        let mut builder = tempfile::Builder::new();
        builder.prefix("chela-app-session-");
        #[cfg(unix)]
        builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
        match builder.tempdir() {
            Ok(dir) => Some(Self(dir)),
            Err(_) => {
                tracing::warn!("no private directory for the session id");
                None
            }
        }
    }

    pub(crate) fn path(&self) -> PathBuf {
        self.0.path().join("id")
    }

    /// Reads the id and removes the file and its directory. `None`: an older chela wrote none,
    /// or what is there is not an id.
    pub(crate) fn read(self) -> Option<SessionId> {
        use std::io::Read;
        let path = self.path();
        let meta = std::fs::symlink_metadata(&path).ok()?;
        if !meta.is_file() {
            return None;
        }
        let mut text = String::new();
        std::fs::File::open(&path)
            .ok()?
            .take(MAX_SESSION_ID as u64 + 3)
            .read_to_string(&mut text)
            .ok()?;
        SessionId::parse(&text)
    }
}

/// What a second start of the same chat needs, fixed for the whole task.
#[derive(Clone)]
pub(crate) struct Relaunch {
    pub(crate) executable: PathBuf,
    /// The pinned work folder: a change never picks another one.
    pub(crate) folder: Pinned,
    /// The host's key environment for a model, asked at each start; the bridge keeps no key.
    pub(crate) launch_env: Option<crate::app::LaunchEnv>,
    pub(crate) write_timeout: Duration,
}

/// A chela that was started again and is ready.
pub(crate) struct Fresh {
    pub(crate) events: wire::Events,
    pub(crate) input: wire::Input,
    pub(crate) start: Value,
    pub(crate) channel: wire::Channel,
    pub(crate) set_model: Option<bool>,
    pub(crate) session: Option<SessionId>,
    /// The model it was started with, which is not the chat's model after a restore.
    pub(crate) base: String,
}

/// The frame id of the switch back to the chat's model. Its answer is read here and never
/// reaches the chat.
const RESTORE_ID: &str = "bridge-model-restore";
/// How long chela gets to answer that switch.
const RESTORE_WAIT: Duration = Duration::from_secs(20);
/// The most other events kept while waiting for the answer.
const RESTORE_HELD: usize = 64;

/// Switches a chela that is ready, and has been sent no message, to `model`. `true` only when
/// chela said it is now on it. The switch is not news to the chat: nothing changed for it.
async fn switch_back(fresh: &mut Fresh, model: &str) -> bool {
    if fresh.set_model != Some(true) {
        return false;
    }
    let body = serde_json::json!({ "model": model });
    if fresh
        .input
        .send("set_model", Some(RESTORE_ID), body)
        .await
        .is_err()
    {
        return false;
    }
    let mut others = VecDeque::new();
    let answered = tokio::time::timeout(RESTORE_WAIT, async {
        while let Some(event) = fresh.events.next_event().await {
            match event["type"].as_str() {
                Some("model_switch") => {}
                Some("model_switch_result") if event["id"] == RESTORE_ID => {
                    return matches!(event["code"].as_str(), Some("switched" | "already_active"));
                }
                Some("input_ack") if event["input_id"] == RESTORE_ID => {
                    if event["status"] != "accepted" {
                        return false;
                    }
                }
                Some("process_end") => return false,
                _ if others.len() < RESTORE_HELD => others.push_back(event),
                _ => return false,
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    others.append(&mut fresh.events.buffered);
    fresh.events.buffered = others;
    answered
}

/// Whether a start failed only because chela cannot ask before running commands.
fn cannot_ask(error: &str) -> bool {
    error == wire::ASK_UNAVAILABLE || error == wire::ASK_REFUSED
}

/// What `process_start` must say for a start that asked for `preset`: the level shown is the one
/// the process reported, never the one asked for. Allow all is checked in the handshake itself.
fn borne_out(preset: Option<SandboxPreset>, start: &Value) -> bool {
    match preset {
        Some(SandboxPreset::AllowAll) | None => true,
        Some(preset) => {
            start["sandbox"].as_str() == Some(preset.as_arg())
                && start["policy"].as_str() != Some("allow-all")
                && start["confinement_active"] != Value::Bool(false)
        }
    }
}

/// Ends and waits for a chela that is not going to be used. `false`: its exit was not observed.
async fn retire(slot: &Weak<Slot>) -> bool {
    let Some(observer) = slot.upgrade().map(|slot| {
        slot.stop_current();
        slot.current()
    }) else {
        return false;
    };
    matches!(
        crate::lifecycle::observe(&observer, crate::lifecycle::STOP_DEADLINE).await,
        crate::lifecycle::Teardown::Exited(_) | crate::lifecycle::Teardown::NotSpawned
    )
}

/// Why a second start did not give a usable chela.
#[derive(Debug)]
pub(crate) enum LaunchFailed {
    /// Nothing is running: another start may be tried.
    Gone,
    /// Nothing is running: the level asks before commands and this chela cannot.
    CannotAsk,
    /// Nothing is running: the level asks before commands and chela did not say whether it can.
    AskUnanswered,
    /// The child could not be confirmed gone, or the task is closing: start nothing else.
    Stuck,
}

impl Relaunch {
    /// Starts chela at `level` for a chat that started on `base` and is on `model` now. chela
    /// only switches back to some models (`agent/` ones) when it was started with them, so it is
    /// started with `base` again and switched to `model` before anything else is sent. When that
    /// does not work, it is started with `model` itself: the chat can then switch to fewer
    /// models, but it never runs on another one.
    pub(crate) async fn launch_for(
        &self,
        slot: &Weak<Slot>,
        replacing: &Arc<Replacing>,
        base: &str,
        model: &str,
        level: SafetyLevel,
        session: &SessionId,
    ) -> Result<Fresh, LaunchFailed> {
        if base != model {
            match self.launch(slot, replacing, base, level, session).await {
                Ok(mut fresh) => {
                    if switch_back(&mut fresh, model).await {
                        return Ok(fresh);
                    }
                    tracing::warn!("chela did not switch back to the chat's model");
                    drop(fresh); // its streams first, so it can end by itself
                    if !retire(slot).await {
                        return Err(LaunchFailed::Stuck);
                    }
                }
                // No model changes that.
                Err(
                    failed @ (LaunchFailed::Stuck
                    | LaunchFailed::CannotAsk
                    | LaunchFailed::AskUnanswered),
                ) => {
                    return Err(failed);
                }
                Err(LaunchFailed::Gone) => {}
            }
        }
        self.launch(slot, replacing, model, level, session).await
    }

    /// Starts chela at `level` on the same conversation. The caller has seen the old process
    /// exit; the new one is put in `slot` before anything is awaited, so a task close stops it.
    pub(crate) async fn launch(
        &self,
        slot: &Weak<Slot>,
        replacing: &Arc<Replacing>,
        model: &str,
        level: SafetyLevel,
        session: &SessionId,
    ) -> Result<Fresh, LaunchFailed> {
        if crate::folder::permit(self.folder.path(), Some(level.sandbox)).is_err() {
            return Err(LaunchFailed::Gone);
        }
        if slot.upgrade().is_none_or(|slot| slot.closed()) {
            return Err(LaunchFailed::Stuck);
        }
        let id_file = IdFile::new();
        let relaunch = self.clone();
        // A task closed while this thread spawns still waits for what it spawns.
        let replacing = replacing.clone();
        let base = model.to_owned();
        let (model, session, target) = (model.to_owned(), session.clone(), slot.clone());
        let path = id_file.as_ref().map(IdFile::path);
        let spawned = tokio::task::spawn_blocking(move || {
            let extra_env = relaunch
                .launch_env
                .as_ref()
                .map(|env| env(&model))
                .unwrap_or_default();
            // Asked here, so that a refusal can tell "cannot" from "did not say".
            let check = level
                .ask
                .then(|| wire::look(&relaunch.executable, wire::PROBE_WAIT));
            let (owner, handshake): (Owner, wire::Handshake) = wire::prepare_resumable(
                &relaunch.executable,
                &relaunch.folder,
                &model,
                Some(level.sandbox),
                level.ask,
                &extra_env,
                relaunch.write_timeout,
                check.clone(),
                wire::Resume {
                    id_file: path.as_deref(),
                    session: Some(session.as_str()),
                },
            )
            .map_err(|error| {
                if !cannot_ask(&error.to_string()) {
                    return LaunchFailed::Gone;
                }
                let unanswered =
                    check.is_some_and(|c| c.of_program(&relaunch.executable).ask_unanswered());
                if unanswered {
                    LaunchFailed::AskUnanswered
                } else {
                    LaunchFailed::CannotAsk
                }
            })?;
            // Stored here, not by the caller: a task closed meanwhile still stops this child.
            let stored = target.upgrade().is_some_and(|slot| slot.install(owner));
            drop(replacing);
            Ok((handshake, stored))
        })
        .await;
        let (handshake, stored) = match spawned {
            Ok(Ok(spawned)) => spawned,
            Ok(Err(failed)) => return Err(failed),
            _ => return Err(LaunchFailed::Gone),
        };
        if !stored {
            return Err(LaunchFailed::Stuck);
        }
        let (channel, set_model) = (handshake.channel, handshake.set_model);
        let ready = handshake.run().await;
        let failed = |retired: bool| {
            if retired {
                LaunchFailed::Gone
            } else {
                LaunchFailed::Stuck
            }
        };
        match ready {
            Ok((events, start, input)) if borne_out(Some(level.sandbox), &start) => Ok(Fresh {
                events,
                input,
                start,
                channel,
                set_model,
                session: id_file.and_then(IdFile::read),
                base,
            }),
            // Its streams drop first, so it can end by itself.
            Err(error) if cannot_ask(&error.to_string()) => Err(match failed(retire(slot).await) {
                LaunchFailed::Gone => LaunchFailed::CannotAsk,
                other => other,
            }),
            _ => Err(failed(retire(slot).await)),
        }
    }
}

impl SafetyLevel {
    /// Whether this level lets chela do anything `other` would not: a looser sandbox, or running
    /// commands without the asking `other` has.
    pub(crate) fn allows_more_than(self, other: Self) -> bool {
        let rank = |preset| match preset {
            SandboxPreset::ReadOnly => 0,
            SandboxPreset::WorkspaceWrite => 1,
            SandboxPreset::AllowAll | SandboxPreset::DangerFullAccess => 2,
        };
        rank(self.sandbox) > rank(other.sandbox) || (other.ask && !self.ask)
    }
}

/// The level a task runs at, and the change that waits or failed.
#[derive(Debug)]
pub(crate) struct Safety {
    /// From what the running process was started with and reported.
    pub(crate) level: SafetyLevel,
    /// Whether this chat can change its level at all.
    changeable: bool,
    pending: Option<SafetyLevel>,
    /// "Stop and change now": do not wait for background work.
    now: bool,
    /// The waiting change is held by a background command and not by a reply.
    on_command: bool,
    /// Such a command may go on after the change: closing chela may not stop it.
    command_left: bool,
    /// Whether this chat was asking, or was to ask, when it last had a level that can. `None`:
    /// it started at Allow all and never had one.
    ask_before: Option<bool>,
    /// What a waiting change said about asking when Allow all was picked in its place.
    replaced_ask: Option<bool>,
    failed: Option<SafetyFailure>,
}

impl Safety {
    pub(crate) fn new(level: SafetyLevel, changeable: bool) -> Self {
        Self {
            level,
            changeable,
            pending: None,
            now: false,
            on_command: false,
            command_left: false,
            ask_before: (level.sandbox != SandboxPreset::AllowAll).then_some(level.ask),
            replaced_ask: None,
            failed: None,
        }
    }

    pub(crate) fn pending(&self) -> Option<SafetyLevel> {
        self.pending
    }

    pub(crate) fn now(&self) -> bool {
        self.now
    }

    /// A pick. The level in use cancels a waiting change; another one replaces it. Allow all is
    /// refused without its confirmation, at every pick.
    pub(crate) fn pick(
        &mut self,
        sandbox: SandboxPreset,
        ask: bool,
        confirmed: bool,
    ) -> Result<(), &'static str> {
        if !self.changeable {
            return Err("safety_unavailable");
        }
        if sandbox == SandboxPreset::DangerFullAccess {
            return Err("safety_unavailable");
        }
        // Allow all never asks.
        let level = SafetyLevel {
            sandbox,
            ask: ask && sandbox != SandboxPreset::AllowAll,
        };
        if level == self.level {
            self.cancel();
            self.failed = None;
            return Ok(());
        }
        if sandbox == SandboxPreset::AllowAll && !confirmed {
            return Err("confirm_required");
        }
        // Allow all says nothing about asking: what was chosen and still waits is not lost.
        self.replaced_ask = match self.pending {
            Some(waits) if sandbox == SandboxPreset::AllowAll => match waits.sandbox {
                SandboxPreset::AllowAll => self.replaced_ask,
                _ => Some(waits.ask),
            },
            _ => None,
        };
        self.pending = Some(level);
        self.failed = None;
        Ok(())
    }

    pub(crate) fn cancel(&mut self) {
        self.pending = None;
        self.now = false;
        self.on_command = false;
        self.command_left = false;
        self.replaced_ask = None;
    }

    /// Whether there is a change to hurry.
    pub(crate) fn hurry(&mut self) -> bool {
        self.now = self.pending.is_some();
        self.now
    }

    /// `true` when this is news. `command_left` counts only while a command is what is waited for.
    pub(crate) fn set_on_command(&mut self, on_command: bool, command_left: bool) -> bool {
        let command_left = on_command && command_left;
        let was = (self.on_command, self.command_left);
        (self.on_command, self.command_left) = (on_command, command_left);
        was != (on_command, command_left)
    }

    /// What the chat says about asking changed, or its level did: `unmet` is a wish to ask that
    /// chela could not meet.
    pub(crate) fn remember_asking(&mut self, unmet: bool) {
        if self.level.sandbox != SandboxPreset::AllowAll {
            self.ask_before = Some(self.level.ask || unmet);
        }
    }

    pub(crate) fn dismiss(&mut self) {
        self.failed = None;
    }

    /// Takes the change to make now.
    pub(crate) fn take(&mut self) -> Option<SafetyLevel> {
        self.now = false;
        self.on_command = false;
        self.command_left = false;
        self.pending.take()
    }

    pub(crate) fn changed(&mut self, level: SafetyLevel, session_kept: bool) {
        if level.sandbox == SandboxPreset::AllowAll
            && let Some(chosen) = self.replaced_ask.take()
        {
            self.ask_before = Some(chosen);
        }
        self.level = level;
        self.changeable = session_kept;
    }

    pub(crate) fn fail(&mut self, level: SafetyLevel, outcome: SafetyOutcome, session_kept: bool) {
        self.failed = Some(SafetyFailure { level, outcome });
        self.changeable = session_kept && outcome != SafetyOutcome::Lost;
    }

    /// The whole state, sent to every window on attach and on every change.
    pub(crate) fn event(&self, changing: Option<SafetyLevel>) -> UiEvent {
        UiEvent::Safety {
            changeable: self.changeable,
            level: self.level,
            pending: self.pending,
            changing,
            failed: self.failed,
            on_command: self.on_command,
            command_left: self.command_left,
            ask_before: self.ask_before,
        }
    }
}

/// How long chela lets a monitor run (`timeoutSecs`): its default and its bounds.
const MONITOR_DEFAULT: u64 = 600;
const MONITOR_MAX: u64 = 3600;
/// The most calls remembered; past it the oldest is forgotten.
const MAX_TRACKED: usize = 256;

/// A `monitor_start` call's time limit, as chela applies it.
fn monitor_limit(input: Option<&str>) -> Duration {
    let secs = input
        .and_then(|input| serde_json::from_str::<Value>(input).ok())
        .and_then(|input| input["timeoutSecs"].as_u64())
        .unwrap_or(MONITOR_DEFAULT)
        .clamp(1, MONITOR_MAX);
    Duration::from_secs(secs)
}

/// A `monitor_start` call's command, as chela gives it to the shell.
fn monitor_command(input: Option<&str>) -> String {
    input
        .and_then(|input| serde_json::from_str::<Value>(input).ok())
        .and_then(|input| input["command"].as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// How long after its call a command's leader is looked for often: it may end at once.
const EAGER: Duration = Duration::from_secs(3);
/// How long a command's process group must have been empty: more than the 2 s chela takes to
/// read what an ended command still wrote.
const GONE_FOR: Duration = Duration::from_millis(2500);

/// One command `monitor_start` started.
#[derive(Debug)]
struct Monitor {
    end: Instant,
    command: String,
    called: Instant,
    /// Its session leader, once found.
    leader: Option<i32>,
    /// Whether the leader ran at the last look: closing chela then stops the command.
    leads: bool,
    /// Since when its group has been empty.
    empty: Option<Instant>,
}

impl Monitor {
    fn new(now: Instant, limit: Duration, command: String) -> Self {
        Self {
            end: now + limit,
            command,
            called: now,
            leader: None,
            leads: false,
            empty: None,
        }
    }

    /// A command whose leader was found counts while its group has a process, however long;
    /// one never found, until its time limit.
    fn counts(&self, now: Instant) -> bool {
        self.leader.is_some() || self.end > now
    }
}

/// Work chela runs that can outlive a turn and that closing the process would cut off: helpers
/// (their start and end events) and monitors (their tool calls; chela reports no end for one, so
/// each counts until its processes are seen to be gone, or, when they were never seen, until it
/// is stopped or its time limit passes).
#[derive(Default)]
pub(crate) struct Background {
    helpers: BTreeSet<String>,
    /// `monitor_start` calls waiting for their result: call id -> time limit.
    starting: BTreeMap<String, (Duration, String)>,
    stopping: BTreeSet<String>,
    monitors: Vec<Monitor>,
}

impl Background {
    pub(crate) fn observe(&mut self, event: &Value, now: Instant) {
        let text = |key: &str| event[key].as_str().filter(|s| !s.is_empty());
        match event["type"].as_str() {
            Some("subagent_start") => {
                if let Some(call) = text("call_id")
                    && self.helpers.len() < MAX_TRACKED
                {
                    self.helpers.insert(call.to_owned());
                }
            }
            Some("subagent_end") => {
                if let Some(call) = text("call_id") {
                    self.helpers.remove(call);
                }
            }
            Some("tool_call") => {
                let Some(id) = text("id") else { return };
                match event["name"].as_str() {
                    Some("monitor_start") if self.starting.len() < MAX_TRACKED => {
                        let call = (monitor_limit(text("input")), monitor_command(text("input")));
                        self.starting.insert(id.to_owned(), call);
                    }
                    Some("monitor_stop") if self.stopping.len() < MAX_TRACKED => {
                        self.stopping.insert(id.to_owned());
                    }
                    // An `agent/` model calls chela's tools over MCP: the call is reported
                    // under a shared id and no result follows, so it counts from the call.
                    Some("mcp__chela__monitor_start") if self.monitors.len() < MAX_TRACKED => {
                        let input = text("input");
                        let monitor =
                            Monitor::new(now, monitor_limit(input), monitor_command(input));
                        self.monitors.push(monitor);
                    }
                    Some("mcp__chela__monitor_stop") => self.drop_one_monitor(),
                    _ => {}
                }
            }
            Some("tool_result") => {
                let Some(id) = text("id") else { return };
                let ok = event["is_error"] != true;
                if let Some((limit, command)) = self.starting.remove(id)
                    && ok
                    && self.monitors.len() < MAX_TRACKED
                {
                    self.monitors.push(Monitor::new(now, limit, command));
                }
                if self.stopping.remove(id) && ok {
                    self.drop_one_monitor();
                }
            }
            _ => {}
        }
    }

    /// Which one stopped is not said. While none has been found, drop the one that would end
    /// first, so the others are still waited for in full. Otherwise drop none: looking at the
    /// processes tells for those found, and an extra one only waits out its time.
    fn drop_one_monitor(&mut self) {
        if self.monitors.iter().any(|m| m.leader.is_some()) {
            return;
        }
        self.monitors.sort_by_key(|m| m.end);
        if !self.monitors.is_empty() {
            self.monitors.remove(0);
        }
    }

    pub(crate) fn busy(&mut self, now: Instant) -> bool {
        self.monitors.retain(|m| m.counts(now));
        !self.helpers.is_empty() || !self.monitors.is_empty()
    }

    /// Whether a monitor may still be running. chela's processes are looked at then.
    pub(crate) fn has_commands(&self) -> bool {
        !self.monitors.is_empty()
    }

    /// Whether monitors, and no helper, are what still runs.
    pub(crate) fn only_commands(&mut self, now: Instant) -> bool {
        self.busy(now) && self.helpers.is_empty()
    }

    /// Whether some command may go on after chela is closed: its leader is not running now, or
    /// was never found, so closing chela may not stop it.
    pub(crate) fn may_outlive_chela(&self) -> bool {
        self.monitors.iter().any(|m| !m.leads)
    }

    /// Whether a command just started has not been found yet: look again soon.
    pub(crate) fn looking(&self, now: Instant) -> bool {
        self.monitors
            .iter()
            .any(|m| m.leader.is_none() && now < m.called + EAGER)
    }

    /// Looks at chela's processes: finds each command's leader, and forgets a command whose
    /// process group has stayed empty.
    pub(crate) fn look(&mut self, chela: u32, now: Instant) {
        if self.monitors.iter().any(|m| m.leader.is_none()) {
            let found = crate::descendants::leaders(chela);
            for at in 0..self.monitors.len() {
                if self.monitors[at].leader.is_some() {
                    continue;
                }
                let leader = found.iter().find(|leader| {
                    leader.runs(&self.monitors[at].command)
                        && self.monitors.iter().all(|m| m.leader != Some(leader.pid))
                });
                self.monitors[at].leader = leader.map(|leader| leader.pid);
            }
        }
        self.monitors.retain_mut(|monitor| {
            let Some(leader) = monitor.leader else {
                return true;
            };
            monitor.leads = crate::descendants::leads(leader);
            if monitor.leads || !crate::descendants::group_empty(leader) {
                monitor.empty = None;
                return true;
            }
            now < *monitor.empty.get_or_insert(now) + GONE_FOR
        });
    }

    /// When the next monitor's time runs out, to look again then.
    pub(crate) fn next_end(&self, now: Instant) -> Option<Instant> {
        self.monitors
            .iter()
            .map(|m| m.end)
            .filter(|end| *end > now)
            .min()
    }

    pub(crate) fn clear(&mut self) {
        *self = Self::default();
    }
}

/// What the header says about asking, from the channel chela was actually started with.
pub(crate) fn ask_of(channel: wire::Channel, wanted: bool) -> AskCommands {
    match channel {
        wire::Channel::Ask => AskCommands::On,
        wire::Channel::Host => AskCommands::Off,
        wire::Channel::Off if !wanted => AskCommands::Off,
        wire::Channel::Off => AskCommands::Unmet,
    }
}

/// What the lifecycle needs to replace a task's chela.
pub(crate) struct Replaceable {
    pub(crate) relaunch: Arc<Relaunch>,
    /// The model chela was started with, as given to it.
    pub(crate) model: String,
    /// `None`: chela wrote no id, so the chat cannot be continued.
    pub(crate) session: Option<SessionId>,
    /// A bot's task never changes its level.
    pub(crate) bot: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looser_is_judged_on_the_sandbox_and_on_asking() {
        let level = |sandbox, ask| SafetyLevel { sandbox, ask };
        use SandboxPreset::{AllowAll, ReadOnly, WorkspaceWrite};
        assert!(level(WorkspaceWrite, false).allows_more_than(level(ReadOnly, false)));
        assert!(level(AllowAll, false).allows_more_than(level(WorkspaceWrite, false)));
        assert!(!level(ReadOnly, false).allows_more_than(level(WorkspaceWrite, false)));
        // The same sandbox without the asking that was wanted.
        assert!(level(WorkspaceWrite, false).allows_more_than(level(WorkspaceWrite, true)));
        assert!(!level(WorkspaceWrite, true).allows_more_than(level(WorkspaceWrite, false)));
        assert!(!level(ReadOnly, true).allows_more_than(level(ReadOnly, true)));
        // A stricter sandbox that asks no more is still looser in that one way.
        assert!(level(ReadOnly, false).allows_more_than(level(WorkspaceWrite, true)));
    }
    use serde_json::json;

    const ASK_NOT: bool = false;

    fn level(sandbox: SandboxPreset) -> SafetyLevel {
        SafetyLevel {
            sandbox,
            ask: ASK_NOT,
        }
    }

    fn safety() -> Safety {
        Safety::new(level(SandboxPreset::WorkspaceWrite), true)
    }

    #[test]
    fn a_pick_waits_is_replaced_and_is_cancelled_by_the_level_in_use() {
        let mut s = safety();
        s.pick(SandboxPreset::ReadOnly, false, false).unwrap();
        assert_eq!(s.pending(), Some(level(SandboxPreset::ReadOnly)));
        s.pick(SandboxPreset::AllowAll, false, true).unwrap();
        assert_eq!(s.pending(), Some(level(SandboxPreset::AllowAll)));
        s.pick(SandboxPreset::WorkspaceWrite, false, false).unwrap();
        assert_eq!(s.pending(), None);
    }

    #[test]
    fn allow_all_needs_its_confirmation_at_every_pick() {
        let mut s = safety();
        assert_eq!(
            s.pick(SandboxPreset::AllowAll, false, false),
            Err("confirm_required")
        );
        assert_eq!(s.pending(), None);
        s.pick(SandboxPreset::AllowAll, false, true).unwrap();
        // Picking it again is a new pick: the earlier confirmation does not carry over.
        assert_eq!(
            s.pick(SandboxPreset::AllowAll, true, false),
            Err("confirm_required")
        );
    }

    #[test]
    fn a_task_that_cannot_change_refuses_every_pick() {
        let mut s = Safety::new(level(SandboxPreset::WorkspaceWrite), false);
        assert_eq!(
            s.pick(SandboxPreset::ReadOnly, false, false),
            Err("safety_unavailable")
        );
        assert_eq!(
            safety().pick(SandboxPreset::DangerFullAccess, false, true),
            Err("safety_unavailable")
        );
    }

    #[test]
    fn allow_all_never_asks() {
        let mut s = safety();
        s.pick(SandboxPreset::AllowAll, true, true).unwrap();
        assert_eq!(s.pending(), Some(level(SandboxPreset::AllowAll)));
    }

    #[test]
    fn a_lost_chat_cannot_be_changed_again() {
        let mut s = safety();
        s.fail(level(SandboxPreset::AllowAll), SafetyOutcome::Lost, true);
        assert_eq!(
            s.pick(SandboxPreset::ReadOnly, false, false),
            Err("safety_unavailable")
        );
    }

    #[test]
    fn a_session_id_is_a_short_token_and_its_file_is_removed() {
        for bad in ["", "-x", "a b", "a/b", "a\nb", &"a".repeat(129)] {
            assert!(SessionId::parse(bad).is_none(), "{bad:?}");
        }
        assert_eq!(SessionId::parse("Ab_1-2\n").unwrap().as_str(), "Ab_1-2");
        assert!(!format!("{:?}", SessionId::parse("secret").unwrap()).contains("secret"));

        let file = IdFile::new().unwrap();
        let (path, dir) = (file.path(), file.0.path().to_owned());
        assert!(!path.exists(), "chela must be the one to create it");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&dir).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        std::fs::write(&path, "session-1").unwrap();
        assert_eq!(file.read().unwrap().as_str(), "session-1");
        assert!(!dir.exists());
    }

    #[test]
    fn a_missing_or_odd_id_file_gives_no_session() {
        assert!(IdFile::new().unwrap().read().is_none());
        let file = IdFile::new().unwrap();
        std::fs::create_dir(file.path()).unwrap();
        assert!(file.read().is_none());
    }

    #[test]
    fn a_monitor_an_agent_model_starts_counts_from_its_call() {
        let mut work = Background::default();
        let now = Instant::now();
        let call = |name: &str, input: &str| json!({"type":"tool_call","id":"subprocess","name":name,"input":input});
        work.observe(
            &call("mcp__chela__monitor_start", r#"{"timeoutSecs":45}"#),
            now,
        );
        assert!(work.busy(now + Duration::from_secs(44)));
        assert!(!work.busy(now + Duration::from_secs(45)));
        work.observe(&call("mcp__chela__monitor_start", "{}"), now);
        work.observe(&call("mcp__chela__monitor_stop", "{}"), now);
        assert!(!work.busy(now));
    }

    #[test]
    fn helpers_and_monitors_count_until_they_end() {
        let mut bg = Background::default();
        let now = Instant::now();
        bg.observe(&json!({"type":"subagent_start","call_id":"a"}), now);
        assert!(bg.busy(now));
        // A turn's end does not end a background helper.
        bg.observe(&json!({"type":"turn_end"}), now);
        assert!(bg.busy(now));
        bg.observe(&json!({"type":"subagent_end","call_id":"a"}), now);
        assert!(!bg.busy(now));

        let start = |id: &str, input: &str| json!({"type":"tool_call","id":id,"name":"monitor_start","input":input});
        let result = |id: &str, error: bool| json!({"type":"tool_result","id":id,"is_error":error});
        bg.observe(&start("m", r#"{"timeoutSecs":5}"#), now);
        assert!(!bg.busy(now), "not started yet");
        bg.observe(&result("m", false), now);
        assert!(bg.busy(now));
        assert_eq!(bg.next_end(now), Some(now + Duration::from_secs(5)));
        assert!(!bg.busy(now + Duration::from_secs(5)), "its time ran out");

        bg.observe(&start("f", "{}"), now);
        bg.observe(&result("f", true), now);
        assert!(!bg.busy(now), "a start that failed runs nothing");

        bg.observe(&start("n", "{}"), now);
        bg.observe(&result("n", false), now);
        bg.observe(
            &json!({"type":"tool_call","id":"s","name":"monitor_stop","input":"{}"}),
            now,
        );
        bg.observe(&result("s", false), now);
        assert!(!bg.busy(now));
    }

    #[test]
    fn a_command_never_seen_counts_only_until_its_time_limit() {
        let mut bg = Background::default();
        let now = Instant::now();
        bg.observe(
            &json!({"type":"tool_call","id":"subprocess","name":"mcp__chela__monitor_start",
                "input":r#"{"command":"sleep 60","timeoutSecs":45}"#}),
            now,
        );
        // A number that is not our child's: nothing is found under it.
        bg.look(1, now);
        assert!(bg.may_outlive_chela());
        assert!(bg.busy(now + Duration::from_secs(44)));
        assert!(!bg.busy(now + Duration::from_secs(45)));
    }

    /// A real "chela": a perl whose child leads a session and runs `command`, which leaves a
    /// server behind once its input ends.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_command_once_seen_counts_until_its_process_group_is_empty() {
        use std::{
            io::{BufRead, BufReader},
            os::unix::process::CommandExt,
            process::{Command, Stdio},
        };
        let command = "sleep 60 >/dev/null 2>&1 & echo $$ $!; read go";
        let mut chela = Command::new("/usr/bin/perl")
            .args([
                "-e",
                "use POSIX; if (fork() == 0) { POSIX::setsid(); exec '/bin/sh', '-c', $ARGV[0] } wait; sleep 60",
                command,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(chela.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let mut pids = line.split_whitespace().map(|p| p.parse::<i32>().unwrap());
        let (leader, server) = (pids.next().unwrap(), pids.next().unwrap());

        let mut bg = Background::default();
        let now = Instant::now();
        let later = now + Duration::from_secs(24 * 3600);
        let input = json!({"command":command,"timeoutSecs":1}).to_string();
        bg.observe(
            &json!({"type":"tool_call","id":"subprocess","name":"mcp__chela__monitor_start","input":input}),
            now,
        );
        bg.look(chela.id(), now);
        assert!(!bg.may_outlive_chela(), "its leader runs");
        assert!(bg.busy(later), "seen: its time limit no longer ends it");

        drop(chela.stdin.take());
        // The shell ends and is reaped; there is no event for that.
        while crate::descendants::leads(leader) {
            std::thread::yield_now();
        }
        bg.look(chela.id(), later);
        assert!(bg.may_outlive_chela());
        assert!(bg.busy(later), "what it left is still in its group");
        bg.look(chela.id(), later + GONE_FOR);
        assert!(bg.busy(later + GONE_FOR));

        // SAFETY: a process this test's own shell started.
        unsafe { libc::kill(server, libc::SIGKILL) };
        while !crate::descendants::group_empty(leader) {
            std::thread::yield_now();
        }
        bg.look(chela.id(), later);
        assert!(bg.busy(later), "not yet empty for long enough");
        bg.look(chela.id(), later + GONE_FOR);
        assert!(!bg.busy(later + GONE_FOR));
        chela.kill().unwrap();
        chela.wait().unwrap();
    }

    #[test]
    fn allow_all_keeps_what_was_said_about_asking() {
        let asking = |ask| SafetyLevel {
            sandbox: SandboxPreset::WorkspaceWrite,
            ask,
        };
        let allow_all = level(SandboxPreset::AllowAll);
        assert_eq!(Safety::new(allow_all, true).ask_before, None);
        assert_eq!(Safety::new(asking(true), true).ask_before, Some(true));

        let mut s = Safety::new(asking(false), true);
        s.remember_asking(true);
        assert_eq!(s.ask_before, Some(true), "an unmet wish");
        s.level = allow_all;
        s.remember_asking(false);
        assert_eq!(s.ask_before, Some(true), "Allow all says nothing of it");
    }

    #[test]
    fn process_start_must_bear_the_level_out() {
        let ws = Some(SandboxPreset::WorkspaceWrite);
        let good =
            json!({"sandbox":"workspace-write","policy":"headless","confinement_active":true});
        assert!(borne_out(ws, &good));
        for bad in [
            json!({"sandbox":"read-only","policy":"headless","confinement_active":true}),
            json!({"sandbox":"workspace-write","policy":"allow-all","confinement_active":true}),
            json!({"sandbox":"workspace-write","policy":"headless","confinement_active":false}),
            json!({}),
        ] {
            assert!(!borne_out(ws, &bad), "{bad}");
        }
    }
}
