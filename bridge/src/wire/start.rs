use super::{Events, Input, MAX_LINE, Wire, frame::Signer, read_line};
use crate::{
    Result,
    child_owner::{Owner, Policy},
    child_process::{self, Handoff},
    codes, error,
    folder::Pinned,
    lifecycle,
};
use semver::{Version, VersionReq};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc::{Receiver, TryRecvError},
    time::Duration,
};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{ChildStderr, ChildStdin, ChildStdout},
};

/// Bounds handle acquisition and the readiness handshake together.
const STARTUP: Duration = Duration::from_secs(10);

/// chela#1008: chela offers `--approval-channel` only on Linux (Yama ptrace_scope >= 1 and
/// PR_SET_DUMPABLE). Elsewhere it refuses the flag, so the bridge never passes it there: chela
/// then has no hardening and declines every action that needs approval (#183, accepted trade-off).
/// Every task gets the channel. Elsewhere it is per task: on macOS when the task asks before
/// commands and this chela has the channel ([`super::probe::ChelaCheck::ask_support`]), never on other hosts.
pub const APPROVAL_CHANNEL: bool = cfg!(target_os = "linux");
const APPROVAL_CHANNEL_OFF: &str =
    "approval channel off: chela runs without it and declines actions that need approval";
pub const APPROVAL_CHANNEL_REFUSED: &str = "chela refused its approval channel on this host; it needs Linux with kernel.yama.ptrace_scope set to at least 1";
/// A task that must ask before commands, on a chela or host that cannot: it does not start.
pub const ASK_UNAVAILABLE: &str = "this chela cannot ask before running commands on this computer";
/// chela reported the channel and then refused its flags.
pub const ASK_REFUSED: &str = "chela refused to ask before running commands";

/// The approval flags of one start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Channel {
    /// No approval flags.
    Off,
    /// `--approval-channel`: Linux, chela's own rules decide what asks.
    Host,
    /// `--approval-channel --approval-commands ask` (macOS).
    Ask,
}

impl Channel {
    fn args(self) -> &'static [&'static str] {
        match self {
            Self::Off => &[],
            Self::Host => &["--approval-channel"],
            Self::Ask => &["--approval-channel", "--approval-commands", "ask"],
        }
    }
}

/// `os` is `std::env::consts::OS`. `available` is asked only for a macOS task that must ask,
/// and a "no" refuses the start: such a task never runs without asking.
fn channel_for(
    os: &str,
    ask: bool,
    available: impl FnOnce() -> bool,
) -> std::result::Result<Channel, &'static str> {
    match (os, ask) {
        ("linux", _) => Ok(Channel::Host),
        (_, false) => Ok(Channel::Off),
        ("macos", true) if available() => Ok(Channel::Ask),
        (_, true) => Err(ASK_UNAVAILABLE),
    }
}

/// The approval flags for a task at `sandbox`. An Allow all task never asks, on any OS, so it
/// gets no approval channel whatever the Ask switch or the platform says.
fn channel_of(
    os: &str,
    sandbox: Option<SandboxPreset>,
    ask: bool,
    available: impl FnOnce() -> bool,
) -> std::result::Result<Channel, &'static str> {
    if sandbox == Some(SandboxPreset::AllowAll) {
        return Ok(Channel::Off);
    }
    channel_for(os, ask, available)
}

/// chela's operator sandbox presets (`chela --sandbox <preset>`, chela 1.47+). A new task may
/// choose one (`/manage` create); otherwise [`DEFAULT_SANDBOX`] is used. The wire spelling is
/// chela's own (`as_arg`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxPreset {
    ReadOnly,
    WorkspaceWrite,
    /// No confinement. Never a default, and the bridge refuses it without an explicit
    /// `confirm_full_access`: commands could then write anywhere on the computer.
    DangerFullAccess,
    /// "Allow all": not a `--sandbox` preset but chela's `--policy allow-all` with no sandbox
    /// ([`preset_args`]). Every command runs unasked, unconfined, with the network. Only a task
    /// started with `confirm_allow_all` has it; no preference can hold it
    /// ([`crate::preferences::SafetyPreference`] has no such value).
    AllowAll,
}

impl SandboxPreset {
    /// The exact `--sandbox` value chela parses (chela-kernel `SandboxPreset::from_str`).
    pub const fn as_arg(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::WorkspaceWrite => "workspace-write",
            Self::DangerFullAccess => "danger-full-access",
            Self::AllowAll => "allow-all",
        }
    }
}

/// The environment variable naming the file chela writes its session id to.
const SESSION_ID_FILE: &str = "CHELA_SESSION_ID_FILE";

/// The flags that carry a task's Safety level: `--sandbox <preset>`, except Allow all, which is
/// `--policy allow-all` and never a `--sandbox`.
fn preset_args(preset: SandboxPreset) -> [&'static str; 2] {
    match preset {
        SandboxPreset::AllowAll => ["--policy", preset.as_arg()],
        _ => ["--sandbox", preset.as_arg()],
    }
}

/// An Allow all start that chela refused (a chela without `--policy allow-all`). The start fails;
/// it is never retried at another level.
pub const ALLOW_ALL_REFUSED: &str =
    "chela refused to start with Allow all; update chela and try again";
/// chela started without saying that nothing limits the task: before 1.64.0 it reports too little
/// to rule out a `sandbox.preset` in its own config. The start fails.
pub const ALLOW_ALL_UNCONFIRMED: &str =
    "chela is too old to confirm that nothing limits an Allow all task; update chela";
/// chela started, but its own settings still confine commands or pick another policy, so
/// "Allow all" would be untrue. The start fails.
pub const ALLOW_ALL_NOT_APPLIED: &str = "chela's own settings keep it from running with Allow all";

/// macOS confines bash to the project folder with Seatbelt (chela 1.49.2+), so commands
/// run there and writes outside it are refused. Linux is left as-is: with the approval
/// channel an active preset makes bash ask for approval the passive UI cannot give
/// (chela#1197). Windows has no backend, and chela refuses interactive mode there.
pub const DEFAULT_SANDBOX: Option<SandboxPreset> = if cfg!(target_os = "macos") {
    Some(SandboxPreset::WorkspaceWrite)
} else {
    None
};
/// Whether a task may choose its preset: only where the bridge passes one at all.
pub const SANDBOX_CHOICE: bool = DEFAULT_SANDBOX.is_some();
/// Whether chela is kept to the work folder on this platform: the one fact behind every
/// "only in this folder" line (#239). True exactly where the bridge passes a preset at all.
pub const fn folder_confined() -> bool {
    DEFAULT_SANDBOX.is_some()
}
/// Whether a task started with `preset` is confined to its folder: the platform confines and the
/// preset is not full access (`None` and `DangerFullAccess` never confine).
pub const fn confines(preset: Option<SandboxPreset>) -> bool {
    folder_confined()
        && matches!(
            preset,
            Some(SandboxPreset::ReadOnly | SandboxPreset::WorkspaceWrite)
        )
}
pub const SANDBOX_REFUSED: &str =
    "chela refused its sandbox setting on this computer; update chela to 1.49.2 or later";

/// I-V: outside this range the bridge refuses to serve (fails closed).
/// 1.50.0: chela#1253 denies any approval it cannot show in full, which the approval card
/// relies on to show the actual command (chela-app#260).
pub const SUPPORTED: &str = ">=1.50.0, <2.0.0";

/// The one version rule (I-V): a semver inside [`SUPPORTED`].
pub(crate) fn supports(v: &Version) -> bool {
    VersionReq::parse(SUPPORTED)
        .expect("valid SUPPORTED")
        .matches(v)
}

/// The desktop setup screen applies the same rule to `chela --version` before it saves a path.
pub fn supported_version(found: &str) -> bool {
    Version::parse(found).is_ok_and(|v| supports(&v))
}

/// Whether `found` is a semver below the lower bound of [`SUPPORTED`] (a "too old" chela). A
/// version above the range (a future major) is unsupported but not older. The bound is read from
/// [`SUPPORTED`], so there is one number to change.
pub fn older_than_supported(found: &str) -> bool {
    let Ok(v) = Version::parse(found) else {
        return false;
    };
    if supports(&v) {
        return false;
    }
    VersionReq::parse(SUPPORTED)
        .expect("valid SUPPORTED")
        .comparators
        .iter()
        .find(|c| c.op == semver::Op::GreaterEq)
        .is_some_and(|c| v < Version::new(c.major, c.minor.unwrap_or(0), c.patch.unwrap_or(0)))
}

/// A longest `chela --version` number the setup screen will show (and so carry to the page).
const DISPLAY_VERSION_MAX: usize = 64;

/// `found` when it is a semver of at most 64 characters (so only `[0-9A-Za-z.+-]`), else `None`:
/// the only form of chela's version text that is passed on to the page.
pub fn display_version(found: &str) -> Option<&str> {
    (found.len() <= DISPLAY_VERSION_MAX && Version::parse(found).is_ok()).then_some(found)
}

/// The chela versions chela-app offers `chela login grok` for: from 1.51.0 (chela#1241), the
/// first release whose CLI chela-app has confirmed takes it. Below that (or when the version
/// cannot be read) the app cannot confirm it, which is not the same as the version lacking it.
pub const LOGIN_GROK: &str = ">=1.51.0";

/// Whether a `chela --version` number has `chela login grok` ([`LOGIN_GROK`]).
pub fn supports_login_grok(found: &str) -> bool {
    Version::parse(found).is_ok_and(|v| {
        VersionReq::parse(LOGIN_GROK)
            .expect("valid LOGIN_GROK")
            .matches(&v)
    })
}

/// The chela versions that accept `--include-partial-messages` (streamed `message_delta`, #467);
/// first shipped in chela 1.49.2. The flag is passed unconditionally, so every version in
/// [`SUPPORTED`] must be in this range (see the test).
#[cfg(test)]
pub const PARTIAL_MESSAGES: &str = ">=1.49.2";

/// The chela versions that accept `--include-tool-progress` on interactive chat starts.
const TOOL_PROGRESS: &str = ">=1.65.0";

/// Whether the chela of this version has it.
pub(super) fn supports_tool_progress(found: &str) -> bool {
    Version::parse(found).is_ok_and(|v| {
        supports(&v)
            && VersionReq::parse(TOOL_PROGRESS)
                .expect("valid TOOL_PROGRESS")
                .matches(&v)
    })
}

/// The chela versions that have `chela auth status --json` (first tag v1.56.0) and a
/// `--self-test` that reads `CHELA_MODEL`: what Settings › AI services needs (#469).
pub const AI_SERVICES: &str = ">=1.56.0";

/// Whether a `chela --version` number can report service status and be tested ([`AI_SERVICES`]).
pub fn supports_ai_services(found: &str) -> bool {
    Version::parse(found).is_ok_and(|v| {
        VersionReq::parse(AI_SERVICES)
            .expect("valid AI_SERVICES")
            .matches(&v)
    })
}

/// The chela versions that start each `monitor_start` command in a session of its own (chela
/// commit f35b50b7, first tagged v1.56.0).
const DETACHED_COMMANDS: &str = ">=1.56.0";

fn detaches_commands(found: &str) -> bool {
    Version::parse(found).is_ok_and(|v| {
        VersionReq::parse(DETACHED_COMMANDS)
            .expect("valid DETACHED_COMMANDS")
            .matches(&v)
    })
}

/// The chela versions whose framed `prompt` takes a `skill` member (chela#65 item 6, first tagged v1.62.0). The skill
/// list is older (1.56), so a chela between the two lists skills it cannot load by name: it ignores the member.
pub const SKILL_PROMPTS: &str = ">=1.62.0";

/// Whether a `chela --version` number loads a skill named in a prompt's `skill` ([`SKILL_PROMPTS`]).
pub fn supports_skill_prompts(found: &str) -> bool {
    Version::parse(found).is_ok_and(|v| {
        VersionReq::parse(SKILL_PROMPTS)
            .expect("valid SKILL_PROMPTS")
            .matches(&v)
    })
}

/// The chela versions that load a per-turn skill on a Claude Code model too (gobikom/chela#536, fixed by chela#555 and
/// chela#563, first tagged v1.64.0). Older ones ignore it there, so the app keeps the skill picker hidden for them.
pub const SKILLS_ON_CLAUDE_CODE: &str = ">=1.64.0";

/// Whether a `chela --version` number loads a per-turn skill on a Claude Code model ([`SKILLS_ON_CLAUDE_CODE`]).
pub fn supports_skills_on_claude_code(found: &str) -> bool {
    Version::parse(found).is_ok_and(|v| {
        VersionReq::parse(SKILLS_ON_CLAUDE_CODE)
            .expect("valid SKILLS_ON_CLAUDE_CODE")
            .matches(&v)
    })
}

/// The chela versions the app's own sign-in dialog (#434) drives with `chela login <codex|grok> --json`. The command first shipped in
/// v1.62.0 (chela#50 parts B and C), but only 1.63.0 pins the verification page to the provider's domain, restricts the user code to
/// letters, digits and `-`, and retries a busy store (chela#396, #441), so 1.62.x is not enough. Older ones only print text for a Terminal.
pub const LOGIN_JSON: &str = ">=1.63.0";

/// Whether a `chela --version` number has `chela login --json` ([`LOGIN_JSON`]).
pub fn supports_login_json(found: &str) -> bool {
    Version::parse(found).is_ok_and(|v| {
        VersionReq::parse(LOGIN_JSON)
            .expect("valid LOGIN_JSON")
            .matches(&v)
    })
}

/// Never repeats chela's `version` text (#200): a parsed version is shown as its three numbers
/// only (a pre-release or build tag is dropped), anything else as a fixed word.
fn check_version(start: &Value) -> Result<()> {
    let found = match start["version"].as_str().map(Version::parse) {
        Some(Ok(v)) if supports(&v) => return Ok(()),
        Some(Ok(v)) => format!("{}.{}.{}", v.major, v.minor, v.patch),
        Some(Err(_)) => "unreadable".to_owned(),
        None => "missing".to_owned(),
    };
    Err(error(&format!(
        "unsupported chela version (found {found}; need {SUPPORTED})"
    ))
    .into())
}

/// The serde_json error class only, never its text or the line (#200).
fn startup_json(line: &str) -> std::io::Result<Value> {
    serde_json::from_str(line).map_err(|e| {
        let class = match e.classify() {
            serde_json::error::Category::Io => "io",
            serde_json::error::Category::Syntax => "syntax",
            serde_json::error::Category::Data => "data",
            serde_json::error::Category::Eof => "eof",
        };
        error(&format!("invalid chela startup JSON: {class}"))
    })
}

/// Why chela would not carry a conversation on. Matched as chela's exact code and whole text, with the very id the
/// bridge asked for (chela 1.64.0); anything else is an ordinary startup failure.
pub const CONTINUE_UNKNOWN: &str = "chela does not have this conversation for this folder";
pub const CONTINUE_IN_USE: &str = "this conversation is open in another chela";

fn refuses_continue(v: &Value, session: &str) -> Option<&'static str> {
    if v["type"] != "error" || v["code"] != "session-select-failed" {
        return None;
    }
    let message = v["message"].as_str()?;
    let rest = message
        .strip_prefix("--continue: session ")?
        .strip_prefix(session)?;
    match rest {
        " does not exist for this working directory" => Some(CONTINUE_UNKNOWN),
        " is in use by another live chela process" => Some(CONTINUE_IN_USE),
        _ => None,
    }
}

/// How long, and how many lines, the bridge still reads chela's stdout after a failed write of
/// the auth line or the probe, looking for a sign-in cause ([`codes::sign_in_cause`]).
const AFTER_WRITE_WAIT: Duration = Duration::from_secs(2);
const AFTER_WRITE_LINES: usize = 66;

/// A fatal (or unflagged) chela `error` frame whose fixed code is a sign-in cause.
fn sign_in_error(v: &Value) -> Option<&'static str> {
    if v["type"] != "error" || v["fatal"] == false {
        return None;
    }
    codes::sign_in_cause(codes::error_code(v["code"].as_str()))
}

/// The probe could not be written (chela closed its stdin, or stopped reading). What chela
/// already wrote may still say why: read it, bounded, and keep a sign-in cause. Never ready;
/// without a sign-in cause the write's own error stands.
async fn after_failed_write<R: tokio::io::AsyncBufRead + Unpin>(
    lines: &mut R,
    cause: &mut Option<&'static str>,
    failed: std::io::Error,
    continuing: Option<&str>,
) -> Box<dyn std::error::Error + Send + Sync> {
    let mut refused = None;
    let read = async {
        for _ in 0..AFTER_WRITE_LINES {
            let Ok(Some(line)) = startup_line(lines).await else {
                return;
            };
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(found) = sign_in_error(&event) {
                cause.get_or_insert(found);
            }
            if let Some(why) = continuing.and_then(|session| refuses_continue(&event, session)) {
                refused = Some(why);
            }
            if event["type"] == "process_end" {
                return;
            }
        }
    };
    let _ = tokio::time::timeout(AFTER_WRITE_WAIT, read).await;
    if let Some(why) = refused {
        return error(why).into();
    }
    match cause.and_then(codes::sign_in_cause) {
        Some(found) => error(&format!("chela ended before readiness: {found}")).into(),
        None => failed.into(),
    }
}

async fn startup_line<R: tokio::io::AsyncBufRead + Unpin>(r: &mut R) -> Result<Option<String>> {
    match read_line(r, MAX_LINE).await? {
        None => Ok(None),
        Some(Ok(line)) => Ok(Some(line)),
        Some(Err(())) => Err(error("chela startup line too long").into()),
    }
}

/// Starts chela in `cwd` under the same folder rules as the app's launch folder: checked
/// ([`crate::folder::check_launch`]) and pinned ([`crate::folder::pin`]) on unix (#196).
pub async fn start(executable: &Path, cwd: &Path, model: &str) -> Result<Wire> {
    start_with(executable, cwd, model, super::WRITE_TIMEOUT).await
}

/// Starts chela as a chat start does (the host's `extra_env` included), waits until it is ready and
/// stops it again, so a model the person is not signed in to is found before other work is started
/// with it. Sends no prompt. The error is the fixed start text.
pub async fn preflight(
    executable: &Path,
    cwd: &Path,
    model: &str,
    extra_env: &[(&'static str, String)],
) -> Result<()> {
    let wire = start_env(executable, cwd, model, extra_env, super::WRITE_TIMEOUT).await?;
    wire.owner.stop();
    let teardown = lifecycle::observe(&wire.owner.current(), lifecycle::STOP_DEADLINE).await;
    teardown
        .into_result()
        .map_err(|e| error(&e.to_string()).into())
}

/// `start` with an explicit stdin write timeout (tests shorten it).
pub async fn start_with(
    executable: &Path,
    cwd: &Path,
    model: &str,
    write_timeout: Duration,
) -> Result<Wire> {
    start_env(executable, cwd, model, &[], write_timeout).await
}

async fn start_env(
    executable: &Path,
    cwd: &Path,
    model: &str,
    extra_env: &[(&'static str, String)],
    write_timeout: Duration,
) -> Result<Wire> {
    #[cfg(unix)]
    let cwd = &crate::folder::check_launch(cwd, DEFAULT_SANDBOX).map_err(error)?;
    let folder = crate::folder::pin(cwd).map_err(|_| error(crate::folder::FOLDER_CHANGED))?;
    let (owner, handshake) = prepare(
        executable,
        &folder,
        model,
        DEFAULT_SANDBOX,
        false,
        extra_env,
        write_timeout,
        None,
    )?;
    let approval_channel = handshake.channel != Channel::Off;
    let set_model = handshake.set_model;
    match handshake.run().await {
        Ok((events, start, input)) => Ok(Wire {
            owner: crate::child_owner::Slot::new(owner),
            events,
            start,
            input,
            folder,
            approval_channel,
            set_model,
        }),
        // Every startup failure stops chela and waits for the OS owner to see it exit.
        Err(e) => {
            owner.stop();
            let teardown = lifecycle::observe(&owner.observer(), lifecycle::STOP_DEADLINE).await;
            match teardown.into_result() {
                Ok(()) => Err(e),
                Err(unconfirmed) => Err(error(&format!("{e}; {unconfirmed}")).into()),
            }
        }
    }
}

/// The asynchronous half of a prepared start: the handoff and the readiness handshake.
/// It holds no stop capability; the matching `Owner` stays with the caller of [`prepare`].
pub(crate) struct Handshake {
    handoff: Receiver<std::result::Result<Handoff, io::ErrorKind>>,
    executable: PathBuf,
    signer: Signer,
    write_timeout: Duration,
    pub(crate) channel: Channel,
    prompt_files: bool,
    /// Whether the model can be changed during this task, as this chela's `doctor` said: with
    /// `Some(true)` either the approval channel is on or `--allow-set-model` was passed. `None`:
    /// it did not answer.
    pub(crate) set_model: Option<bool>,
    /// The task was started with `--policy allow-all`: its `process_start` must bear that out.
    allow_all: bool,
    /// The conversation chela was told to carry on (`--continue`), to read its refusal. Never logged.
    continuing: Option<String>,
}

/// What [`prepare`] will need to know about `executable`, asked ahead of it: `doctor` can take
/// up to `wait`, so a host asks before it takes a lock that closing a task needs.
pub(crate) fn check(executable: &Path, wait: Duration) -> super::probe::ChelaCheck {
    let resolved = std::env::current_dir()
        .ok()
        .and_then(|base| program_path(executable, &base, std::env::var_os("PATH").as_deref()));
    super::probe::look(resolved.as_deref().unwrap_or(executable), wait)
}

/// [`super::probe::ChelaCheck::of_program`] for the program a start of `executable` would run.
pub(crate) fn current(
    executable: &Path,
    check: super::probe::ChelaCheck,
) -> super::probe::ChelaCheck {
    resolve_chela(executable).map_or_else(Default::default, |program| check.of_program(&program))
}

/// Synchronous and runtime-free: spawns chela on its owner OS thread and returns the only
/// stop-capable `Owner` before anything is awaited.
/// `sandbox` is passed as given (`None`: no `--sandbox` flag); callers pick
/// [`DEFAULT_SANDBOX`] when the task chose nothing.
/// `ask`: the task must ask before commands; [`ASK_UNAVAILABLE`] when it cannot, after at most
/// one bounded `chela doctor --json` of the very program it is about to run.
#[allow(clippy::too_many_arguments)] // each is one independent fact about the child
pub(crate) fn prepare(
    executable: &Path,
    folder: &Pinned,
    model: &str,
    sandbox: Option<SandboxPreset>,
    ask: bool,
    extra_env: &[(&'static str, String)],
    write_timeout: Duration,
    checked: Option<super::probe::ChelaCheck>,
) -> Result<(Owner, Handshake)> {
    prepare_resumable(
        executable,
        folder,
        model,
        sandbox,
        ask,
        extra_env,
        write_timeout,
        checked,
        Resume::default(),
    )
}

/// What ties a start to chela's own record of the conversation (#559).
#[derive(Default)]
pub(crate) struct Resume<'a> {
    /// Where chela writes the session id; the file must not exist yet.
    pub(crate) id_file: Option<&'a Path>,
    /// Continue this conversation instead of starting one.
    pub(crate) session: Option<&'a str>,
}

/// [`prepare`] that can continue a conversation and learn its id.
#[allow(clippy::too_many_arguments)] // as `prepare`
pub(crate) fn prepare_resumable(
    executable: &Path,
    folder: &Pinned,
    model: &str,
    sandbox: Option<SandboxPreset>,
    ask: bool,
    extra_env: &[(&'static str, String)],
    write_timeout: Duration,
    checked: Option<super::probe::ChelaCheck>,
    resume: Resume<'_>,
) -> Result<(Owner, Handshake)> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(std::io::Error::other)?; // before any child exists
    // A relative program path (`--chela ./chela`) means the bridge's own working directory,
    // not the work folder chela is started in.
    let base = std::env::current_dir()?;
    let path_var = std::env::var_os("PATH");
    let Some(resolved) = program_path(executable, &base, path_var.as_deref()) else {
        return Err(error(&format!(
            "cannot start chela {}: {}",
            executable.display(),
            io::ErrorKind::NotFound
        ))
        .into());
    };
    let executable = &resolved;
    // One `doctor` answers every question. A host that must not wait here (its task list is
    // locked) asked before, with [`check`].
    // An answer from another file, or from this one before it changed, is no answer.
    let check = match checked {
        Some(check) => check.of_program(executable),
        None => super::probe::look(executable, super::probe::PROBE_WAIT),
    };
    let channel = channel_of(std::env::consts::OS, sandbox, ask, || {
        check.available == Some(true)
    })
    .map_err(error)?;
    #[cfg(unix)]
    let pinned = folder.dir().zip(folder.id());
    #[cfg(not(unix))]
    let pinned = None;
    let set_model = check.set_model;
    let mut cmd = chela_command(
        executable,
        folder.path(),
        pinned,
        model,
        sandbox,
        channel,
        set_model == Some(true),
        check.chat_commands,
        check.tool_progress,
        resume.session,
    );
    // Never inherited: only a file this start chose is ever written or read.
    cmd.env_remove(SESSION_ID_FILE);
    if let Some(path) = resume.id_file {
        cmd.env(SESSION_ID_FILE, path);
    }
    apply_launch_env(&mut cmd, extra_env);
    apply_claude_bin(
        &mut cmd,
        std::env::var_os("CLAUDE_BIN").as_deref(),
        home_dir().as_deref(),
    );
    // The child lives on the owner's OS thread; only the stop-capable `Owner` comes back.
    let pending = child_process::start(cmd, Policy::default())?;
    let handshake = Handshake {
        handoff: pending.handoff,
        executable: executable.to_owned(),
        signer: Signer::new(random),
        write_timeout,
        channel,
        set_model,
        prompt_files: check.prompt_files,
        allow_all: sandbox == Some(SandboxPreset::AllowAll),
        continuing: resume.session.map(str::to_owned),
    };
    Ok((pending.owner, handshake))
}

/// The only variable names a host may add to chela's environment (#469): the pay-per-use
/// provider API keys. Anything else is dropped, so a host cannot override `PATH` or the like.
pub const LAUNCH_ENV_NAMES: [&str; 4] = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENCODE_API_KEY",
];

/// Sets the host's allowlisted variables on chela's environment, after the inherited one so
/// they win. Environment only: a value never goes to argv, a log or an error text.
fn apply_launch_env(cmd: &mut Command, extra_env: &[(&'static str, String)]) {
    for (name, value) in extra_env {
        if LAUNCH_ENV_NAMES.contains(name) {
            cmd.env(name, value);
        }
    }
}

/// The fixed places Claude Code is looked for, in order (#498). Like the app's chela lookup: no `PATH`
/// search and no login shell (it would run the person's dotfiles).
fn claude_candidates(home: Option<&Path>) -> Vec<PathBuf> {
    if !cfg!(unix) {
        return Vec::new();
    }
    let home = home.filter(|h| h.is_absolute());
    let mut out = Vec::new();
    if let Some(home) = home {
        out.push(home.join(".local/bin/claude"));
    }
    out.push(PathBuf::from("/opt/homebrew/bin/claude"));
    out.push(PathBuf::from("/usr/local/bin/claude"));
    if let Some(home) = home {
        out.push(home.join(".claude/local/claude"));
    }
    out
}

/// The person's home: `HOME` when absolute, else the account database (the same fallback the app
/// uses for its chela lookup, so a launch without `HOME` still finds `~/.local/bin`).
pub fn home_dir() -> Option<PathBuf> {
    let from_env = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|h| h.is_absolute());
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        if from_env.is_some() {
            return from_env;
        }
        // The record can need more than 4 KiB: grow the buffer on ERANGE, up to 1 MiB.
        let mut size = 4096usize;
        loop {
            let mut buf = vec![0u8; size];
            // SAFETY: an all-zero `passwd` is a valid out-parameter; `getpwuid_r` fills it and
            // `buf` only for the duration of this call, and we copy `pw_dir` out before either
            // goes away.
            unsafe {
                let mut pwd: libc::passwd = std::mem::zeroed();
                let mut out: *mut libc::passwd = std::ptr::null_mut();
                let rc = libc::getpwuid_r(
                    libc::geteuid(),
                    &mut pwd,
                    buf.as_mut_ptr().cast(),
                    buf.len(),
                    &mut out,
                );
                if rc == libc::ERANGE && size < (1 << 20) {
                    size *= 2;
                    continue;
                }
                if rc != 0 || out.is_null() || pwd.pw_dir.is_null() {
                    return None;
                }
                let dir = std::ffi::CStr::from_ptr(pwd.pw_dir).to_bytes().to_vec();
                return Some(PathBuf::from(std::ffi::OsString::from_vec(dir)))
                    .filter(|h| h.is_absolute());
            }
        }
    }
    #[cfg(not(unix))]
    from_env
}

/// A regular file with an execute bit, as the app's chela lookup checks it.
fn runnable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    meta.is_file()
}

/// Trust check on the resolved file (unix): owned by this user or root, not group- or
/// world-writable; its directory owned by this user or root, and not world-writable unless sticky.
#[cfg(unix)]
fn trusted(file: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: `geteuid` has no preconditions.
    let me = unsafe { libc::geteuid() };
    let owned = |m: &std::fs::Metadata| m.uid() == me || m.uid() == 0;
    let (Ok(meta), Some(Ok(dir))) = (
        std::fs::metadata(file),
        file.parent().map(std::fs::metadata),
    ) else {
        return false;
    };
    let dir_mode = dir.mode();
    owned(&meta)
        && meta.mode() & 0o022 == 0
        && dir.is_dir()
        && owned(&dir)
        && (dir_mode & 0o002 == 0 || dir_mode & 0o1000 != 0)
}

/// The first of `places` that resolves (symlinks followed, so installer links work) to a trusted,
/// runnable file; it must be absolute and valid UTF-8. Returns the resolved path.
fn first_runnable(places: &[PathBuf]) -> Option<PathBuf> {
    places.iter().find_map(|p| {
        if !p.is_absolute() || p.to_str().is_none() {
            return None;
        }
        let resolved = std::fs::canonicalize(p).ok()?;
        if resolved.to_str().is_none() || !runnable_file(&resolved) {
            return None;
        }
        #[cfg(unix)]
        if !trusted(&resolved) {
            return None;
        }
        Some(resolved)
    })
}

/// An app opened from Finder has a minimal `PATH`, so chela cannot start `claude` by name. When the
/// app's own environment does not already set `CLAUDE_BIN` (`current`), point it at the first fixed
/// place that holds Claude Code. The path goes to the environment only: never to argv, a log or
/// an error text (rule #21).
pub fn apply_claude_bin(cmd: &mut Command, current: Option<&std::ffi::OsStr>, home: Option<&Path>) {
    if current.is_some() {
        return;
    }
    if let Some(found) = first_runnable(&claude_candidates(home)) {
        cmd.env("CLAUDE_BIN", found);
    }
}

/// The program to execute, decided in the bridge (the parent), never by the child's `execvp`:
/// the child has already entered the work folder (`pre_exec` runs before `execvp`), so a `PATH`
/// lookup there would find a program planted in the workspace through a relative or empty
/// `PATH` entry (#196).
///
/// - absolute: as given;
/// - a relative path with a directory part (`./chela`, `bin/chela`): against `base`, the
///   bridge's working directory;
/// - a bare name (unix): searched in `path_var` like `execvp` would from the bridge's working
///   directory: relative entries against `base`, an empty entry meaning `base`; the first
///   executable file, canonicalized. `None` when nothing matches (the caller's fixed
///   "cannot start chela" error).
///
/// Windows keeps the existing behaviour (a bare name is left to the OS lookup).
fn program_path(
    executable: &Path,
    base: &Path,
    path_var: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    if executable.is_absolute() {
        return Some(executable.to_owned());
    }
    if executable.components().count() > 1 {
        return Some(base.join(executable));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let path_var = path_var?;
        std::env::split_paths(path_var).find_map(|entry| {
            let dir = if entry.as_os_str().is_empty() {
                base.to_owned()
            } else {
                base.join(entry) // an absolute entry replaces `base`
            };
            let candidate = dir.join(executable);
            let meta = std::fs::metadata(&candidate).ok()?;
            (meta.is_file() && meta.permissions().mode() & 0o111 != 0)
                .then(|| std::fs::canonicalize(&candidate).ok())
                .flatten()
        })
    }
    #[cfg(not(unix))]
    {
        let _ = path_var;
        Some(executable.to_owned())
    }
}

/// The chela executable exactly as a task launch resolves it ([`program_path`] against the bridge's own working directory and
/// `PATH`), for any other run of chela (the Connectors page). `None`: nothing matches.
pub fn resolve_chela(executable: &Path) -> Option<PathBuf> {
    let base = std::env::current_dir().ok()?;
    program_path(executable, &base, std::env::var_os("PATH").as_deref())
}

/// `CHELA_HOME` made absolute against the bridge's working directory when it is set and relative, else `None` (chela then reads
/// the environment as it is). A task launch and every other run of chela pass this same value, so they use the same settings
/// folder whatever folder chela is started in.
pub fn chela_home_absolute() -> Option<std::ffi::OsString> {
    let home = std::env::var_os("CHELA_HOME").filter(|h| !h.is_empty())?;
    let path = PathBuf::from(&home);
    if path.is_absolute() {
        return None;
    }
    Some(std::env::current_dir().ok()?.join(path).into_os_string())
}

/// The spawn's step in the child, before chela is executed: enter the held, verified directory
/// (`fchdir`, never its path) and, belt and braces, require that `.` has the pinned identity.
/// Async-signal-safe: `fchdir(2)` and `stat(2)` only, no allocation. The `pre_exec` closure
/// owns the handle (an `Arc<OwnedFd>` moved into it, so it stays open until the spawn) and
/// passes only its raw fd number here. Any failure fails the
/// spawn with `ESTALE`, which [`handoff`] reports as [`crate::folder::FOLDER_CHANGED`]; chela
/// never runs (#196). The handle is close-on-exec, so chela does not inherit it.
#[cfg(unix)]
fn enter_pinned(dir: std::os::fd::RawFd, id: crate::folder::DirId) -> io::Result<()> {
    let changed = || Err(io::Error::from_raw_os_error(libc::ESTALE));
    // SAFETY: `dir` is an open directory fd owned by the `Command`'s closure.
    if unsafe { libc::fchdir(dir) } != 0 {
        return changed();
    }
    let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: a static NUL-terminated path and a properly sized out-buffer.
    if unsafe { libc::stat(c".".as_ptr(), st.as_mut_ptr()) } != 0 {
        return changed();
    }
    // SAFETY: `stat` returned 0, so it filled `st`.
    let st = unsafe { st.assume_init() };
    #[allow(clippy::unnecessary_cast)] // `st_dev`/`st_ino` widths differ between OSes
    let here = crate::folder::DirId {
        dev: st.st_dev as u64,
        ino: st.st_ino as u64,
    };
    if here == id { Ok(()) } else { changed() }
}

/// The highest descriptor bound [`cloexec_inherited_fds`] sweeps, whatever `RLIMIT_NOFILE` says.
#[cfg(unix)]
const FD_SWEEP_MAX: libc::c_int = 65_536;
/// The bound when `getrlimit` fails or reports no limit.
#[cfg(unix)]
const FD_SWEEP_FALLBACK: libc::c_int = 1_024;

/// The exclusive upper bound for [`cloexec_inherited_fds`], computed in the parent before the
/// fork (`getrlimit` is not on the async-signal-safe list): the soft `RLIMIT_NOFILE`, capped at
/// [`FD_SWEEP_MAX`], or [`FD_SWEEP_FALLBACK`] when there is none.
#[cfg(unix)]
fn fd_sweep_limit() -> libc::c_int {
    let mut rl = std::mem::MaybeUninit::<libc::rlimit>::uninit();
    // SAFETY: a properly sized out-buffer; it is read only when `getrlimit` returned 0.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, rl.as_mut_ptr()) } != 0 {
        return FD_SWEEP_FALLBACK;
    }
    // SAFETY: `getrlimit` returned 0, so it filled `rl`.
    let soft = unsafe { rl.assume_init() }.rlim_cur;
    if soft == libc::RLIM_INFINITY {
        return FD_SWEEP_FALLBACK;
    }
    libc::c_int::try_from(soft).map_or(FD_SWEEP_MAX, |n| n.clamp(3, FD_SWEEP_MAX))
}

/// In the forked child, before `exec`: marks every descriptor from 3 up to `limit` close-on-exec,
/// so chela never inherits a bridge descriptor that missed `FD_CLOEXEC` (NEW-K). On macOS mio
/// accepts and creates sockets with `accept`/`socket` and sets `FD_CLOEXEC` in a separate call,
/// so a fork between the two leaked client connections and listeners into chela (late EOF to
/// clients, `AddrInUse` on rebind, #313). Descriptors are only marked, never closed: std reports
/// `pre_exec` and `exec` errors through its own close-on-exec pipe, which must stay open.
///
/// SAFETY (async-signal-safe): only `fcntl` calls on integers; no allocation, lock, logging or
/// panic. A closed descriptor (`EBADF`) and any other failure are ignored.
#[cfg(unix)]
fn cloexec_inherited_fds(limit: libc::c_int) {
    for fd in 3..limit {
        // SAFETY: `fcntl` on any integer is sound; an unused number fails with `EBADF`.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        if flags >= 0 && flags & libc::FD_CLOEXEC == 0 {
            // SAFETY: as above; only the descriptor flags of an open descriptor change.
            unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) };
        }
    }
}

/// For a chela the app starts outside a task (job lists): [`isolate_probe`].
#[cfg(unix)]
pub fn isolate_chela(cmd: &mut std::process::Command) {
    isolate_probe(cmd);
}

/// For [`super::probe`]: its own process group (so a probe that does not answer is killed
/// whole) and no inherited descriptor, as for a task's chela.
#[cfg(unix)]
pub(crate) fn isolate_probe(cmd: &mut std::process::Command) {
    use std::os::unix::process::CommandExt as _;
    let limit = fd_sweep_limit();
    cmd.process_group(0);
    // SAFETY: `cloexec_inherited_fds` is async-signal-safe.
    unsafe {
        cmd.pre_exec(move || {
            cloexec_inherited_fds(limit);
            Ok(())
        });
    }
}

/// The held directory handle and its identity, for the spawn's `pre_exec` (unix).
#[cfg(unix)]
type PinnedDir = (std::sync::Arc<std::os::fd::OwnedFd>, crate::folder::DirId);
#[cfg(not(unix))]
type PinnedDir = ();

/// Argv order is load-bearing for the test fixtures: the model stays at `$7` and `--cwd DIR`
/// stays last on every OS, so the optional flags sit between them: `--include-partial-messages`
/// (#467), live output when supported, Safety, approval, model switching and continuation.
///
/// Unix (#196): chela is started in `cwd` (the pinned canonical folder) and told `--cwd .`, so
/// it never resolves the folder's name itself at startup: its `set_current_dir(".")` stays in
/// the directory the spawn entered, and `id` (when given) makes the spawn refuse unless that
/// directory is the pinned one. Windows keeps the existing behaviour: `--cwd` is the path and
/// the working directory is inherited.
#[allow(clippy::too_many_arguments)] // independent launch options
fn chela_command(
    executable: &Path,
    cwd: &Path,
    pinned: Option<PinnedDir>,
    model: &str,
    sandbox: Option<SandboxPreset>,
    channel: Channel,
    set_model: bool,
    chat_commands: bool,
    tool_progress: bool,
    continuing: Option<&str>,
) -> Command {
    let mut cmd = Command::new(executable);
    if let Some(home) = chela_home_absolute() {
        cmd.env("CHELA_HOME", home);
    }
    cmd.args(["--interactive", "--input-format", "stream-json"])
        .args(["--output-format", "stream-json", "--model", model])
        .arg("--include-partial-messages");
    if tool_progress {
        cmd.arg("--include-tool-progress");
    }
    if let Some(preset) = sandbox {
        cmd.args(preset_args(preset));
    }
    cmd.args(channel.args());
    // With the approval channel chela takes `set_model` through it. Without one this flag
    // opens that frame and no other: no channel, no policy or sandbox change (chela#51).
    if set_model && channel == Channel::Off {
        cmd.arg("--allow-set-model");
    }
    if chat_commands && channel == Channel::Off {
        cmd.arg("--allow-chat-commands");
    }
    if let Some(session) = continuing {
        cmd.args(["--continue", session]);
    }
    // Before `--cwd`, which stays last.
    #[cfg(unix)]
    {
        use std::os::{fd::AsRawFd, unix::process::CommandExt};
        cmd.arg("--cwd").arg(".");
        // Computed before the fork: `getrlimit` is not async-signal-safe.
        let limit = fd_sweep_limit();
        match pinned {
            Some((dir, id)) => {
                // SAFETY: `enter_pinned` and `cloexec_inherited_fds` are async-signal-safe; the
                // closure owns `dir` (an `Arc`, cloned before the fork) and only reads its raw
                // fd in the child, and `limit` is a plain integer.
                unsafe {
                    cmd.pre_exec(move || {
                        enter_pinned(dir.as_raw_fd(), id)?;
                        cloexec_inherited_fds(limit);
                        Ok(())
                    });
                }
            }
            // No pin (unit tests of the argv only): a plain chdir.
            None => {
                cmd.current_dir(cwd);
                // SAFETY: `cloexec_inherited_fds` is async-signal-safe; `limit` is an integer.
                unsafe {
                    cmd.pre_exec(move || {
                        cloexec_inherited_fds(limit);
                        Ok(())
                    });
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pinned;
        cmd.arg("--cwd").arg(cwd);
    }
    // stderr is piped and drained, never inherited: chela's own text must not reach the
    // bridge's stderr or the app's logs (rule #21, #200). See [`drain_stderr`].
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

/// Reads chela's stderr to its end and discards it, so a chatty chela never blocks on a full
/// pipe and never sees EPIPE. Only the byte count is logged, never a byte of the text. The
/// task ends at EOF, or when the returned guard drops: [`Input`] holds it, so the drain ends
/// with the driver (or a failed start) even if a grandchild still holds the pipe's write end.
fn drain_stderr(stderr: ChildStderr) -> super::Drain {
    super::Drain(tokio::spawn(async move {
        let mut stderr = stderr;
        match tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await {
            Ok(0) => {}
            Ok(bytes) => tracing::debug!(bytes, "chela stderr discarded"),
            Err(e) => tracing::debug!(kind = ?e.kind(), "chela stderr drain ended"),
        }
    }))
}

fn note_approval_channel(enabled: bool) {
    if !enabled {
        tracing::warn!("{APPROVAL_CHANNEL_OFF}");
    }
}

/// Picks the message only; the start fails either way (fail closed, never a retry without the flag).
fn refuses_approval_channel(v: &Value) -> bool {
    v["type"] == "error"
        && v["code"] == "usage"
        && v["message"]
            .as_str()
            .is_some_and(|m| m.starts_with("--approval-channel refused"))
}

/// An older chela names the flag it does not know.
fn refuses_ask_flags(v: &Value) -> bool {
    refuses_approval_channel(v)
        || (v["type"] == "error"
            && v["code"] == "usage"
            && v["message"]
                .as_str()
                .is_some_and(|m| m.starts_with("unrecognised argument: --approval-")))
}

/// Fail closed: the start fails and is never retried without `--sandbox`.
fn refuses_sandbox(v: &Value) -> bool {
    v["type"] == "error"
        && v["code"] == "usage"
        && v["message"].as_str().is_some_and(|m| {
            m.starts_with("--sandbox") || m.starts_with("unrecognised argument: --sandbox")
        })
}

/// An older chela that does not take `--policy allow-all`.
fn refuses_allow_all(v: &Value) -> bool {
    v["type"] == "error"
        && v["code"] == "usage"
        && v["message"].as_str().is_some_and(|m| {
            m.starts_with("unsupported --policy")
                || m.starts_with("--policy")
                || m.starts_with("unrecognised argument: --policy")
        })
}

/// Why `process_start` does not bear out an Allow all task, `None` when it does. It must say so:
/// the allow-all policy and no active confinement (`sandbox`, where reported, `danger-full-access`).
/// A `sandbox.preset` in chela's own config still applies when no `--sandbox` is passed, and a chela
/// that does not report these facts (releases before 1.64.0) could be confining the task unsaid.
fn allow_all_problem(start: &Value) -> Option<&'static str> {
    let policy = start["policy"].as_str();
    let confinement = start["confinement_active"].as_bool();
    let sandbox = &start["sandbox"];
    let limited = policy.is_some_and(|p| p != "allow-all")
        || confinement == Some(true)
        || !(sandbox.is_null() || sandbox == SandboxPreset::DangerFullAccess.as_arg());
    if limited {
        Some(ALLOW_ALL_NOT_APPLIED)
    } else if policy.is_none() || confinement.is_none() {
        Some(ALLOW_ALL_UNCONFIRMED)
    } else {
        None
    }
}

/// Names an unexpected first frame with fixed words only (#200): a known chela event name, and
/// for an error frame a known chela `code`; anything else is `other` / `missing`. chela's
/// free-text `message` never reaches the bridge error.
fn first_frame(v: &Value) -> String {
    match codes::event_type(v["type"].as_str()) {
        "error" => format!("error (code={})", codes::error_code(v["code"].as_str())),
        kind => kind.to_owned(),
    }
}

impl Handshake {
    /// Bounded by [`STARTUP`]. Dropping it drops the handoff receiver; the `Owner` holder
    /// still decides when chela is stopped.
    pub(crate) async fn run(self) -> Result<(Events, Value, Input)> {
        let mut cause = None;
        let executable = &self.executable;
        let signer = self.signer;
        let ready = ready(
            self.handoff,
            executable,
            self.channel,
            self.allow_all,
            self.continuing.as_deref(),
            signer,
            self.write_timeout,
            &mut cause,
        );
        let (mut events, start, input) = tokio::time::timeout(STARTUP, ready)
            .await
            .unwrap_or_else(|_| {
                let cause = cause.unwrap_or("no cause reported");
                Err(error(&format!("chela readiness timed out: {cause}")).into())
            })?;
        events.prompt_files = self.prompt_files;
        events.pictures = self
            .prompt_files
            .then(|| start["pictures"].as_bool())
            .flatten();
        Ok((events, start, input))
    }
}

/// The handoff is polled, never blocked on: a Tokio worker stays free, and dropping this
/// future drops the receiver while the caller's `Owner` still stops chela.
async fn handoff(
    rx: Receiver<std::result::Result<Handoff, io::ErrorKind>>,
    executable: &Path,
    channel: Channel,
) -> Result<(ChildStdin, ChildStdout, super::Drain, u32)> {
    let handoff = loop {
        match rx.try_recv() {
            Ok(handoff) => break handoff,
            Err(TryRecvError::Empty) => tokio::time::sleep(Duration::from_millis(5)).await,
            Err(TryRecvError::Disconnected) => {
                return Err(error("chela owner ended before handing off the child").into());
            }
        }
    };
    let handoff = handoff.map_err(|e| match e {
        // The spawn's identity check (`enter_pinned`): the folder's path is gone or names
        // another directory.
        #[cfg(unix)]
        io::ErrorKind::StaleNetworkFileHandle => error(crate::folder::FOLDER_CHANGED),
        e => error(&format!("cannot start chela {}: {e}", executable.display())),
    })?;
    note_approval_channel(channel != Channel::Off); // only once chela actually spawned
    let (Some(stdin), Some(stdout), Some(stderr)) = (handoff.stdin, handoff.stdout, handoff.stderr)
    else {
        return Err(error("chela stdin, stdout or stderr is not piped").into());
    };
    let drain = drain_stderr(ChildStderr::from_std(stderr)?);
    Ok((
        ChildStdin::from_std(stdin)?,
        ChildStdout::from_std(stdout)?,
        drain,
        handoff.pid,
    ))
}

#[allow(clippy::too_many_arguments)] // one start, one call site each
async fn ready(
    rx: Receiver<std::result::Result<Handoff, io::ErrorKind>>,
    executable: &Path,
    channel: Channel,
    allow_all: bool,
    continuing: Option<&str>,
    signer: Signer,
    write_timeout: Duration,
    cause: &mut Option<&'static str>,
) -> Result<(Events, Value, Input)> {
    let (stdin, stdout, drain, pid) = handoff(rx, executable, channel).await?;
    let mut input = Input::new(stdin, signer, write_timeout);
    input.drain = Some(drain); // dropped with the driver, or here if the start fails
    let mut lines = BufReader::new(stdout);
    let mut buffered = VecDeque::new();
    let start: Result<Value> = async {
        let written = async {
            let auth = input.signer.auth_init();
            if let Some(stdin) = input.stdin.as_mut() {
                stdin.write_all(auth.as_bytes()).await?;
            }
            input.send("interrupt", Some("probe-0"), json!({})).await
        }
        .await;
        if let Err(failed) = written {
            return Err(after_failed_write(&mut lines, cause, failed, continuing).await);
        }
        let first = startup_line(&mut lines)
            .await?
            .ok_or_else(|| error("chela stdout closed before process_start"))?;
        let start = startup_json(&first)?;
        if channel == Channel::Ask && refuses_ask_flags(&start) {
            super::probe::refused(executable);
            return Err(error(ASK_REFUSED).into());
        }
        if refuses_approval_channel(&start) {
            return Err(error(APPROVAL_CHANNEL_REFUSED).into());
        }
        if refuses_sandbox(&start) {
            return Err(error(SANDBOX_REFUSED).into());
        }
        if allow_all && refuses_allow_all(&start) {
            return Err(error(ALLOW_ALL_REFUSED).into());
        }
        // chela could not sign in before it even announced itself: keep the fixed cause.
        if let Some(found) = sign_in_error(&start) {
            return Err(error(&format!("chela startup failed: {found}")).into());
        }
        if start["type"] != "process_start" || start["seq"] != 0 {
            return Err(error(&format!(
                "expected process_start at seq 0; got {}",
                first_frame(&start)
            ))
            .into());
        }
        check_version(&start)?;
        if allow_all && let Some(refusal) = allow_all_problem(&start) {
            return Err(error(refusal).into());
        }
        while let Some(line) = startup_line(&mut lines).await? {
            let event = startup_json(&line)?;
            if let Some(why) = continuing.and_then(|session| refuses_continue(&event, session)) {
                return Err(error(why).into());
            }
            match event["type"].as_str().unwrap_or_default() {
                "input_ack" if event["input_id"] == "probe-0" => {
                    // A fixed code, never chela's own reason text (#200).
                    let reason = codes::ack_reason(event["reason"].as_str());
                    if event["status"] != "accepted"
                        && !(event["status"] == "rejected" && reason == "no_turn_running")
                    {
                        return Err(error(&format!("readiness probe rejected: {reason}")).into());
                    }
                    if let Some(cause) = *cause {
                        return Err(error(&format!("chela startup failed: {cause}")).into());
                    }
                    return Ok(start);
                }
                "input_rejected" => {
                    return Err(error("chela rejected the readiness probe").into());
                }
                // chela sends these only when a preset in its own config applies. 1.64.0 can still
                // report no active confinement then, so they refuse an Allow all start too.
                "error"
                    if allow_all
                        && matches!(
                            event["code"].as_str(),
                            Some("sandbox_confinement_downgraded" | "sandbox_unavailable")
                        ) =>
                {
                    return Err(error(ALLOW_ALL_NOT_APPLIED).into());
                }
                // P3: only a fatal error (absent flag counts as fatal) blocks readiness.
                "error" if event["fatal"] != false => {
                    cause.get_or_insert_with(|| codes::error_code(event["code"].as_str()));
                }
                "process_end" => {
                    // chela's `reason` is never repeated (#200): the fixed cause code only.
                    let cause = cause.unwrap_or("no cause reported");
                    return Err(error(&format!("chela ended before readiness: {cause}")).into());
                }
                _ if buffered.len() < 64 => buffered.push_back(event),
                _ => return Err(error("too many chela events before readiness").into()),
            }
        }
        // chela left without a `process_end`: a sign-in cause it reported still stands.
        if let Some(found) = cause.and_then(codes::sign_in_cause) {
            return Err(error(&format!("chela ended before readiness: {found}")).into());
        }
        Err(error("chela closed stdout before readiness").into())
    }
    .await;
    let start = start?;
    let events = Events {
        lines,
        buffered,
        ended: false,
        prompt_files: false,
        pictures: None,
        probe: start["version"]
            .as_str()
            .is_some_and(detaches_commands)
            .then_some(pid),
    };
    Ok((events, start, input))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lifecycle::warnings;
    #[cfg(unix)]
    use crate::test_script::write_script;
    use std::ffi::OsStr;

    #[test]
    fn older_than_supported_is_below_the_range_only() {
        for old in ["1.49.9", "1.0.0", "0.9.0", "1.50.0-rc.1", "1.49.4+55ccc4a"] {
            assert!(older_than_supported(old), "{old}");
        }
        for not_old in ["1.50.0", "1.99.0", "2.0.0", "3.1.0", "1.2", "", "chela"] {
            assert!(!older_than_supported(not_old), "{not_old}");
        }
    }

    #[test]
    fn only_chela_1_62_and_later_takes_a_prompt_skill() {
        // 1.56 gave the skill list; the `skill` member of a prompt came in 1.62.0, so 1.56 to 1.61 cannot load by name.
        for yes in [
            "1.62.0",
            "1.62.1",
            "1.63.0",
            "1.99.0+abc",
            "1.62.0+build.5",
            "1.62.0+unknown",
        ] {
            assert!(supports_skill_prompts(yes), "{yes}");
        }
        for no in [
            "1.50.0",
            "1.55.9",
            "1.56.0",
            "1.61.0",
            "1.61.99",
            "",
            "x",
            "1.62",
            "162",
            "1.62.0-rc.1",
        ] {
            assert!(!supports_skill_prompts(no), "{no}");
        }
        // Every supported version that has the skill list is at or above the first with skills by name, or is below it on purpose.
        assert!(supports_ai_services("1.56.0") && !supports_skill_prompts("1.56.0"));
    }

    #[test]
    fn only_chela_1_64_and_later_takes_a_skill_on_claude_code() {
        for yes in [
            "1.64.0",
            "1.64.1",
            "1.65.0",
            "1.99.0+abc",
            "2.0.0",
            "1.64.0+unknown",
        ] {
            assert!(supports_skills_on_claude_code(yes), "{yes}");
        }
        for no in [
            "1.63.0",
            "1.63.9",
            "1.62.0",
            "1.56.0",
            "",
            "x",
            "1.64",
            "164",
            "1.64.0-rc.1",
        ] {
            assert!(!supports_skills_on_claude_code(no), "{no}");
        }
        // It is never below the version that takes a prompt's `skill` at all.
        assert!(supports_skill_prompts("1.64.0"));
    }

    #[test]
    fn display_version_passes_only_a_short_semver() {
        assert_eq!(display_version("1.49.4+55ccc4a"), Some("1.49.4+55ccc4a"));
        assert_eq!(display_version("1.55.0"), Some("1.55.0"));
        assert_eq!(display_version("1.2"), None);
        assert_eq!(display_version("<b>1</b>"), None);
        let long = format!("1.0.0+{}", "a".repeat(60));
        assert!(long.len() > 64);
        assert_eq!(display_version(&long), None);
    }

    #[test]
    fn confinement_flag_follows_platform_and_preset() {
        assert_eq!(SANDBOX_CHOICE, folder_confined());
        assert!(!confines(None));
        assert!(!confines(Some(SandboxPreset::DangerFullAccess)));
        assert!(!confines(Some(SandboxPreset::AllowAll)));
        assert_eq!(
            confines(Some(SandboxPreset::WorkspaceWrite)),
            folder_confined()
        );
        assert_eq!(confines(Some(SandboxPreset::ReadOnly)), folder_confined());
    }

    #[test]
    fn chela_argv_matrix_keeps_model_seventh_and_cwd_last() {
        let presets = [
            None,
            Some(SandboxPreset::ReadOnly),
            Some(SandboxPreset::WorkspaceWrite),
            Some(SandboxPreset::DangerFullAccess),
        ];
        // The launch model and offered catalog ids (plan item 2, AC4): always one argv value.
        for model in [
            "m",
            "agent/claude-sonnet-5",
            "chatgpt-codex/gpt-6.2",
            "glm-5.2",
        ] {
            let base = [
                "--interactive",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--model",
                model,
                "--include-partial-messages",
            ];
            for sandbox in presets {
                for channel in [Channel::Off, Channel::Host, Channel::Ask] {
                    let cmd = chela_command(
                        Path::new("chela"),
                        Path::new("/w"),
                        None,
                        model,
                        sandbox,
                        channel,
                        false,
                        false,
                        false,
                        None,
                    );
                    let args: Vec<&OsStr> = cmd.get_args().collect();
                    let mut expected: Vec<&str> = base.to_vec();
                    if let Some(p) = sandbox {
                        expected.extend(["--sandbox", p.as_arg()]);
                    }
                    match channel {
                        Channel::Off => {}
                        Channel::Host => expected.push("--approval-channel"),
                        Channel::Ask => {
                            expected.extend(["--approval-channel", "--approval-commands", "ask"]);
                        }
                    }
                    // Unix: chela is started in the folder and told `.` (#196).
                    let cwd = if cfg!(unix) { "." } else { "/w" };
                    expected.extend(["--cwd", cwd]);
                    assert_eq!(
                        args, expected,
                        "model={model} sandbox={sandbox:?} channel={channel:?}"
                    );
                    // The fixture contract: the model is `$7` and the cwd is last.
                    assert_eq!(args[6], model);
                    assert_eq!(args.last().copied(), Some(OsStr::new(cwd)));
                    #[cfg(unix)]
                    assert_eq!(cmd.get_current_dir(), Some(Path::new("/w")));
                }
            }
        }
    }

    #[test]
    fn tool_progress_is_opt_in_by_version_and_keeps_argv_order_on_continue() {
        for (version, supported) in [
            ("1.64.9", false),
            ("1.65.0-rc.1", false),
            ("1.65.0", true),
            ("1.66.1+build", true),
            ("2.0.0", false),
            ("unreadable", false),
        ] {
            assert_eq!(supports_tool_progress(version), supported);
            for continuing in [None, Some("previous-session")] {
                let cmd = chela_command(
                    Path::new("chela"),
                    Path::new("/w"),
                    None,
                    "agent/model",
                    None,
                    Channel::Off,
                    false,
                    false,
                    supports_tool_progress(version),
                    continuing,
                );
                let args: Vec<_> = cmd.get_args().map(|arg| arg.to_str().unwrap()).collect();
                assert_eq!(args[0], "--interactive");
                assert_eq!(args[6], "agent/model");
                assert_eq!(args.contains(&"--include-tool-progress"), supported);
                assert_eq!(
                    &args[args.len() - 2..],
                    ["--cwd", if cfg!(unix) { "." } else { "/w" }]
                );
                if let Some(session) = continuing {
                    assert_eq!(
                        &args[args.len() - 4..args.len() - 2],
                        ["--continue", session]
                    );
                }
            }
        }
    }

    /// Allow all, workspace-write and Read only argv differ from a chela without `set_model` by
    /// this one flag, and a task with the approval channel does not get even that: `set_model`
    /// goes through the channel. The signing key is sent on every start already.
    #[test]
    fn the_set_model_flag_is_the_only_difference_and_only_without_a_channel() {
        let argv = |sandbox, channel, set_model| -> Vec<String> {
            let cmd = chela_command(
                Path::new("/x/chela"),
                Path::new("/x/work"),
                None,
                "m",
                sandbox,
                channel,
                set_model,
                false,
                false,
                None,
            );
            cmd.get_args()
                .map(|a| a.to_str().unwrap().to_owned())
                .collect()
        };
        use SandboxPreset::{AllowAll, ReadOnly, WorkspaceWrite};
        for sandbox in [None, Some(AllowAll), Some(WorkspaceWrite), Some(ReadOnly)] {
            for channel in [Channel::Off, Channel::Host, Channel::Ask] {
                let before = argv(sandbox, channel, false);
                let mut after = argv(sandbox, channel, true);
                assert!(!before.iter().any(|a| a == "--allow-set-model"));
                if channel == Channel::Off {
                    let at = after.iter().position(|a| a == "--allow-set-model");
                    after.remove(at.expect("the flag is passed"));
                }
                assert_eq!(after, before, "{sandbox:?} {channel:?}");
            }
        }
    }

    #[test]
    fn chat_commands_flag_changes_only_the_argv_without_an_approval_channel() {
        let argv = |channel, chat_commands| {
            chela_command(
                Path::new("/x/chela"),
                Path::new("/x/work"),
                None,
                "m",
                Some(SandboxPreset::WorkspaceWrite),
                channel,
                false,
                chat_commands,
                false,
                None,
            )
            .get_args()
            .map(OsStr::to_owned)
            .collect::<Vec<_>>()
        };
        for channel in [Channel::Off, Channel::Host, Channel::Ask] {
            let before = argv(channel, false);
            let mut after = argv(channel, true);
            if channel == Channel::Off {
                let position = after.iter().position(|arg| arg == "--allow-chat-commands");
                after.remove(position.expect("the flag is passed"));
            }
            assert_eq!(after, before);
        }
    }

    /// The flags of every platform and switch state, and that only a macOS task that asks looks
    /// at the chela at all.
    #[test]
    fn approval_flags_follow_the_platform_and_the_switch() {
        let never = || -> bool { panic!("availability asked") };
        for ask in [false, true] {
            assert_eq!(channel_for("linux", ask, never), Ok(Channel::Host));
        }
        for os in ["macos", "windows", "freebsd"] {
            assert_eq!(channel_for(os, false, never), Ok(Channel::Off));
        }
        assert_eq!(channel_for("macos", true, || true), Ok(Channel::Ask));
        assert_eq!(channel_for("macos", true, || false), Err(ASK_UNAVAILABLE));
        for os in ["windows", "freebsd"] {
            assert_eq!(channel_for(os, true, never), Err(ASK_UNAVAILABLE));
        }
        assert_eq!(
            Channel::Ask.args(),
            ["--approval-channel", "--approval-commands", "ask"]
        );
        assert_eq!(Channel::Host.args(), ["--approval-channel"]);
        assert!(Channel::Off.args().is_empty());
    }

    /// Allow all gets no approval channel on any OS, asked for or not, and the other levels keep
    /// theirs.
    #[test]
    fn allow_all_never_has_an_approval_channel() {
        let never = || -> bool { panic!("availability asked") };
        for os in ["macos", "linux", "windows", "freebsd"] {
            for ask in [false, true] {
                assert_eq!(
                    channel_of(os, Some(SandboxPreset::AllowAll), ask, never),
                    Ok(Channel::Off),
                    "{os} {ask}"
                );
            }
        }
        for sandbox in [None, Some(SandboxPreset::WorkspaceWrite)] {
            assert_eq!(
                channel_of("linux", sandbox, false, never),
                Ok(Channel::Host)
            );
            assert_eq!(
                channel_of("macos", sandbox, true, || true),
                Ok(Channel::Ask)
            );
        }
    }

    /// The exact argv of every level with every channel: only Allow all differs from before, and
    /// it has no `--sandbox` and no approval flag.
    #[test]
    fn the_argv_of_each_level_is_exact() {
        let argv = |sandbox, channel| -> Vec<String> {
            let cmd = chela_command(
                Path::new("/x/chela"),
                Path::new("/x/work"),
                None,
                "m",
                sandbox,
                channel,
                false,
                false,
                false,
                None,
            );
            cmd.get_args()
                .map(|a| a.to_str().unwrap().to_owned())
                .collect()
        };
        let base = [
            "--interactive",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--model",
            "m",
            "--include-partial-messages",
        ];
        let cwd = if cfg!(unix) { "." } else { "/x/work" };
        let want = |middle: &[&str]| -> Vec<String> {
            base.iter()
                .chain(middle)
                .chain(&["--cwd", cwd])
                .map(|s| (*s).to_owned())
                .collect()
        };
        use SandboxPreset::{AllowAll, DangerFullAccess, ReadOnly, WorkspaceWrite};
        for channel in [Channel::Off, Channel::Host, Channel::Ask] {
            let flags: &[&str] = match channel {
                Channel::Off => &[],
                Channel::Host => &["--approval-channel"],
                Channel::Ask => &["--approval-channel", "--approval-commands", "ask"],
            };
            for (sandbox, level) in [
                (None, vec![]),
                (Some(ReadOnly), vec!["--sandbox", "read-only"]),
                (Some(WorkspaceWrite), vec!["--sandbox", "workspace-write"]),
                (
                    Some(DangerFullAccess),
                    vec!["--sandbox", "danger-full-access"],
                ),
            ] {
                let middle: Vec<&str> = level.iter().chain(flags).copied().collect();
                assert_eq!(argv(sandbox, channel), want(&middle));
            }
        }
        // What `prepare` builds for Allow all on every OS: the channel is Off (above).
        assert_eq!(
            argv(Some(AllowAll), Channel::Off),
            want(&["--policy", "allow-all"])
        );
    }

    #[test]
    fn an_allow_all_start_is_checked_against_what_chela_says_it_runs() {
        let off = |sandbox: Value| json!({"policy":"allow-all","confinement_active":false,"sandbox":sandbox});
        for ok in [
            json!({"policy":"allow-all","confinement_active":false}),
            off(json!("danger-full-access")),
            off(Value::Null),
        ] {
            assert_eq!(allow_all_problem(&ok), None, "{ok}");
        }
        for unconfirmed in [
            json!({}), // releases before 1.64.0 report neither
            json!({"policy":"allow-all"}),
            json!({"confinement_active":false}),
            json!({"policy":"allow-all","confinement_active":"false"}),
            json!({"policy":"allow-all","confinement_active":null}),
        ] {
            assert_eq!(
                allow_all_problem(&unconfirmed),
                Some(ALLOW_ALL_UNCONFIRMED),
                "{unconfirmed}"
            );
        }
        for limited in [
            json!({"policy":"headless","confinement_active":false}),
            json!({"policy":"headless"}),
            // A 1.63.0 build that reports the policy and the confinement, but no `sandbox`.
            json!({"policy":"allow-all","confinement_active":true}),
            off(json!("workspace-write")),
            off(json!("read-only")),
            off(json!(1)),
            json!({"sandbox":"workspace-write"}),
        ] {
            assert_eq!(
                allow_all_problem(&limited),
                Some(ALLOW_ALL_NOT_APPLIED),
                "{limited}"
            );
        }
        let usage = |m: &str| json!({"type":"error","code":"usage","message":m});
        for message in [
            "unrecognised argument: --policy",
            "unsupported --policy \"allow-all\"; v1 supports headless",
            "--policy requires a value",
        ] {
            assert!(refuses_allow_all(&usage(message)), "{message}");
        }
        for message in [
            "unrecognised argument: --cwd",
            "--sandbox requires a value",
            "x --policy",
        ] {
            assert!(!refuses_allow_all(&usage(message)), "{message}");
        }
    }

    #[test]
    fn an_older_chelas_unknown_approval_flag_is_recognised() {
        let frame =
            |code: &str, message: &str| json!({"type":"error","code":code,"message":message});
        for message in [
            "--approval-channel refused: x",
            "unrecognised argument: --approval-commands",
            "unrecognised argument: --approval-channel",
        ] {
            assert!(refuses_ask_flags(&frame("usage", message)), "{message}");
        }
        assert!(!refuses_ask_flags(&frame(
            "usage",
            "unrecognised argument: --other"
        )));
        assert!(!refuses_ask_flags(&frame(
            "provider_auth",
            "unrecognised argument: --approval-commands"
        )));
    }

    /// A relative program path means the bridge's working directory, not the work folder
    /// chela is started in; absolute paths stay as given.
    #[test]
    fn a_relative_chela_path_resolves_against_the_bridges_working_directory() {
        let base = Path::new("/bridge/cwd");
        for (given, expected) in [
            ("./chela", "/bridge/cwd/./chela"),
            ("bin/chela", "/bridge/cwd/bin/chela"),
            ("../x/chela", "/bridge/cwd/../x/chela"),
            ("/opt/chela", "/opt/chela"),
        ] {
            assert_eq!(
                program_path(Path::new(given), base, None).as_deref(),
                Some(Path::new(expected)),
                "{given}"
            );
        }
    }

    /// A bare name is looked up in `PATH` by the bridge, like `execvp` from the bridge's
    /// working directory: `.`, empty and relative entries mean the bridge's directory, never
    /// the work folder; the first executable file wins, canonicalized; none is `None`.
    #[cfg(unix)]
    #[test]
    fn a_bare_chela_name_is_looked_up_in_path_by_the_bridge() {
        use std::os::unix::fs::PermissionsExt;
        let exe = |dir: &Path| {
            let file = dir.join("chela");
            std::fs::write(&file, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).unwrap();
            std::fs::canonicalize(file).unwrap()
        };
        let base = tempfile::tempdir().unwrap();
        let bin = tempfile::tempdir().unwrap();
        let in_bin = exe(bin.path());
        let name = Path::new("chela");
        let path = |entries: &[&str]| std::env::join_paths(entries).unwrap();
        let bin_str = bin.path().to_str().unwrap();
        // Not in the bridge's directory: `.` and empty entries are skipped over to `bin`.
        for entries in [vec![".", bin_str], vec!["", bin_str], vec!["sub", bin_str]] {
            assert_eq!(
                program_path(name, base.path(), Some(&path(&entries))),
                Some(in_bin.clone()),
                "{entries:?}"
            );
        }
        // Nothing anywhere: `None`.
        assert_eq!(
            program_path(name, base.path(), Some(&path(&[".", ""]))),
            None
        );
        assert_eq!(program_path(name, base.path(), None), None);
        // A non-executable file is not a match.
        let plain = tempfile::tempdir().unwrap();
        std::fs::write(plain.path().join("chela"), "x").unwrap();
        let plain_str = plain.path().to_str().unwrap();
        assert_eq!(
            program_path(name, base.path(), Some(&path(&[plain_str, bin_str]))),
            Some(in_bin.clone())
        );
        // In the bridge's directory: `.` (and empty) find it there, as on main.
        let in_base = exe(base.path());
        for entries in [vec![".", bin_str], vec!["", bin_str]] {
            assert_eq!(
                program_path(name, base.path(), Some(&path(&entries))),
                Some(in_base.clone()),
                "{entries:?}"
            );
        }
    }

    /// End to end (#196): a `chela` planted in the work folder never runs, even with `.` and
    /// an empty entry first in `PATH`; the bridge resolves the bare name first, from its own
    /// directory, and the spawn executes that absolute path.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_chela_planted_in_the_work_folder_never_runs() {
        let work = tempfile::tempdir().unwrap();
        let base = tempfile::tempdir().unwrap();
        let bin = tempfile::tempdir().unwrap();
        write_script(
            &work.path().join("chela"),
            "#!/bin/sh\n[ \"$1\" = doctor ] && exit 2\ntouch planted-ran\n",
        );
        write_script(
            &bin.path().join("chela"),
            "#!/bin/sh\n[ \"$1\" = doctor ] && exit 2\ntouch legit-ran\n",
        );
        let path = std::env::join_paths([".", "", bin.path().to_str().unwrap()]).unwrap();
        let resolved = program_path(Path::new("chela"), base.path(), Some(&path)).unwrap();
        assert_eq!(
            resolved,
            std::fs::canonicalize(bin.path().join("chela")).unwrap()
        );
        let folder = crate::folder::pin(&std::fs::canonicalize(work.path()).unwrap()).unwrap();
        let (owner, _handshake) = prepare(
            &resolved,
            &folder,
            "m",
            None,
            false,
            &[],
            Duration::from_secs(1),
            None,
        )
        .unwrap();
        drop(lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await);
        assert!(
            work.path().join("legit-ran").exists(),
            "the resolved chela ran"
        );
        assert!(
            !work.path().join("planted-ran").exists(),
            "the planted one never runs"
        );
    }

    /// A bare name that `PATH` does not resolve fails `prepare` with the fixed
    /// "cannot start chela" prefix before anything is spawned.
    #[cfg(unix)]
    #[test]
    fn an_unresolvable_bare_chela_name_cannot_start() {
        let work = tempfile::tempdir().unwrap();
        let folder = crate::folder::pin(&std::fs::canonicalize(work.path()).unwrap()).unwrap();
        let name = Path::new("chela-sec196-no-such-program");
        let error = prepare(
            name,
            &folder,
            "m",
            None,
            false,
            &[],
            Duration::from_secs(1),
            None,
        )
        .err()
        .expect("refused");
        assert!(
            error.to_string().starts_with("cannot start chela "),
            "{error}"
        );
    }

    /// End to end: `prepare` with a relative `--chela` runs the program next to the bridge's
    /// working directory although chela starts in the work folder.
    #[cfg(unix)]
    #[tokio::test]
    async fn prepare_runs_a_relative_chela_from_the_bridges_working_directory() {
        let work = tempfile::tempdir().unwrap();
        // The test's working directory is the crate root; put the program under target/.
        let bin = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
        let exe = bin.path().join("fake-chela");
        write_script(
            &exe,
            "#!/bin/sh
[ \"$1\" = doctor ] && exit 2
pwd -P > ran
",
        );
        let base = std::env::current_dir().unwrap();
        let relative = exe.strip_prefix(&base).unwrap();
        assert!(relative.is_relative() && relative.components().count() > 1);
        let folder = crate::folder::pin(&std::fs::canonicalize(work.path()).unwrap()).unwrap();
        let (owner, _handshake) = prepare(
            relative,
            &folder,
            "m",
            None,
            false,
            &[],
            Duration::from_secs(1),
            None,
        )
        .unwrap();
        drop(lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await);
        // It ran, in the work folder.
        let ran = std::fs::read_to_string(work.path().join("ran")).unwrap();
        assert_eq!(Path::new(ran.trim()), folder.path());
    }

    /// The pin holds the checked directory (#196): a folder pinned, then swapped for a symlink
    /// to another directory (or moved away) before the spawn still starts chela in the checked
    /// directory itself, never in the symlink's target. The spawn enters the held handle
    /// (`fchdir`), not the path.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_folder_swapped_between_the_pin_and_the_spawn_starts_chela_in_the_checked_directory()
    {
        let dir = tempfile::tempdir().unwrap();
        let victim = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        write_script(
            &exe,
            "#!/bin/sh\n[ \"$1\" = doctor ] && exit 2\npwd -P >> ran\n",
        );
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let work = base.join("work");
        std::fs::create_dir(&work).unwrap();
        let folder = crate::folder::pin(&work).unwrap();
        // The test hook: the swap lands after the pin, right before the spawn.
        std::fs::rename(&work, base.join("moved")).unwrap();
        std::os::unix::fs::symlink(victim.path(), &work).unwrap();
        let (owner, _handshake) = prepare(
            &exe,
            &folder,
            "m",
            None,
            false,
            &[],
            Duration::from_secs(1),
            None,
        )
        .unwrap();
        drop(lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await);
        assert!(!victim.path().join("ran").exists(), "never in the target");
        let ran = std::fs::read_to_string(base.join("moved/ran")).unwrap();
        assert_eq!(ran.trim(), base.join("moved").to_str().unwrap());
    }

    /// The belt-and-braces identity check after `fchdir`: a directory whose identity is not
    /// the pinned one fails the start with the fixed `FOLDER_CHANGED` text (not "cannot start
    /// chela"), and chela never runs.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_directory_with_another_identity_never_runs_chela() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        write_script(
            &exe,
            "#!/bin/sh\n[ \"$1\" = doctor ] && exit 2\ntouch ran\n",
        );
        let work = std::fs::canonicalize(dir.path()).unwrap().join("work");
        std::fs::create_dir(&work).unwrap();
        let folder = crate::folder::pin(&work).unwrap().with_other_identity();
        let (owner, handshake) = prepare(
            &exe,
            &folder,
            "m",
            None,
            false,
            &[],
            Duration::from_secs(1),
            None,
        )
        .unwrap();
        let error = handshake.run().await.err().expect("refused");
        assert_eq!(error.to_string(), crate::folder::FOLDER_CHANGED);
        drop(lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await);
        assert!(!work.join("ran").exists());
    }

    /// The held directory handle is close-on-exec: chela inherits no directory descriptor
    /// (only its piped stdin, stdout and stderr).
    #[cfg(unix)]
    #[tokio::test]
    async fn chela_does_not_inherit_the_pinned_directory_handle() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        // No glob over /dev/fd: reading that directory would itself open a directory fd.
        write_script(
            &exe,
            "#!/bin/sh\n[ \"$1\" = doctor ] && exit 2\nn=3\nwhile [ $n -lt 256 ]; do\n  if [ -d /dev/fd/$n ]; then echo $n; fi\n  n=$((n+1))\ndone > dirfds\necho done >> dirfds\n",
        );
        let work = std::fs::canonicalize(dir.path()).unwrap().join("work");
        std::fs::create_dir(&work).unwrap();
        let folder = crate::folder::pin(&work).unwrap();
        let (owner, _handshake) = prepare(
            &exe,
            &folder,
            "m",
            None,
            false,
            &[],
            Duration::from_secs(1),
            None,
        )
        .unwrap();
        drop(lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await);
        assert_eq!(
            std::fs::read_to_string(work.join("dirfds")).unwrap(),
            "done\n"
        );
    }

    /// NEW-K: a bridge descriptor that is not close-on-exec at the fork (on macOS, a socket mio
    /// accepted but had not yet marked `FD_CLOEXEC`) never reaches chela.
    #[cfg(unix)]
    #[tokio::test]
    async fn chela_does_not_inherit_a_descriptor_without_close_on_exec() {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        use std::os::unix::fs::PermissionsExt;
        let mut ends = [0; 2];
        // SAFETY: a two-element out-buffer; `pipe` (not `pipe2`) leaves `FD_CLOEXEC` clear.
        assert_eq!(unsafe { libc::pipe(ends.as_mut_ptr()) }, 0);
        // Move both ends to 100 or above, clear of the descriptors the fake shell opens itself
        // (dash: 10-11, bash: 10 and 255), so a reused number cannot look like a leak.
        let high = |fd: libc::c_int| {
            // SAFETY: `F_DUPFD` on a descriptor this test owns; the copy has `FD_CLOEXEC` clear.
            let moved = unsafe { libc::fcntl(fd, libc::F_DUPFD, 100) };
            assert!(moved >= 100, "F_DUPFD failed");
            // SAFETY: closes the original, which nothing else refers to.
            unsafe { libc::close(fd) };
            moved
        };
        let (r0, w0) = (high(ends[0]), high(ends[1]));
        // SAFETY: `F_DUPFD` returned two fresh descriptors this test now owns.
        let (read, write) = unsafe { (OwnedFd::from_raw_fd(r0), OwnedFd::from_raw_fd(w0)) };
        for fd in [&read, &write] {
            // SAFETY: `fcntl(F_GETFD)` on an open descriptor.
            let flags = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFD) };
            assert_eq!(flags & libc::FD_CLOEXEC, 0, "the leak precondition holds");
        }
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        let (r, w) = (read.as_raw_fd(), write.as_raw_fd());
        write_script(
            &exe,
            &format!(
                "#!/bin/sh\n[ \"$1\" = doctor ] && exit 2\nfor n in {r} {w}; do\n  if [ -e /dev/fd/$n ]; then echo $n; fi\ndone > leaked\necho done >> leaked\n"
            ),
        );
        let work = std::fs::canonicalize(dir.path()).unwrap().join("work");
        std::fs::create_dir(&work).unwrap();
        // Owner-only whatever the umask: `pin` refuses a group-writable folder or parent.
        for owned in [dir.path(), work.as_path()] {
            std::fs::set_permissions(owned, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let folder = crate::folder::pin(&work).unwrap();
        let (owner, _handshake) = prepare(
            &exe,
            &folder,
            "m",
            None,
            false,
            &[],
            Duration::from_secs(1),
            None,
        )
        .unwrap();
        drop(lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await);
        assert_eq!(
            std::fs::read_to_string(work.join("leaked")).unwrap(),
            "done\n"
        );
        // The parent's own descriptors are untouched: only the child marks them.
        for fd in [&read, &write] {
            // SAFETY: `fcntl(F_GETFD)` on an open descriptor.
            let flags = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFD) };
            assert_eq!(flags & libc::FD_CLOEXEC, 0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_fd_sweep_limit_is_bounded() {
        let limit = fd_sweep_limit();
        assert!((3..=FD_SWEEP_MAX).contains(&limit));
    }

    #[test]
    fn sandbox_preset_args_are_chelas_spellings() {
        assert_eq!(SandboxPreset::ReadOnly.as_arg(), "read-only");
        assert_eq!(SandboxPreset::WorkspaceWrite.as_arg(), "workspace-write");
        assert_eq!(
            SandboxPreset::DangerFullAccess.as_arg(),
            "danger-full-access"
        );
    }

    #[test]
    fn default_sandbox_follows_the_host_os() {
        assert_eq!(
            DEFAULT_SANDBOX,
            cfg!(target_os = "macos").then_some(SandboxPreset::WorkspaceWrite)
        );
        assert_eq!(SANDBOX_CHOICE, cfg!(target_os = "macos"));
    }

    #[test]
    fn sandbox_preset_serde_spellings_are_the_argv_spellings() {
        for preset in [
            SandboxPreset::ReadOnly,
            SandboxPreset::WorkspaceWrite,
            SandboxPreset::DangerFullAccess,
            SandboxPreset::AllowAll,
        ] {
            let wire = serde_json::to_value(preset).unwrap();
            assert_eq!(wire, json!(preset.as_arg()));
            assert_eq!(
                serde_json::from_value::<SandboxPreset>(wire).unwrap(),
                preset
            );
        }
        for bad in [
            json!("workspace_write"),
            json!("WorkspaceWrite"),
            json!("full"),
            json!(""),
            json!(null),
            json!(1),
        ] {
            assert!(
                serde_json::from_value::<SandboxPreset>(bad.clone()).is_err(),
                "{bad}"
            );
        }
    }

    /// The preset given to `prepare` reaches chela's argv; the cwd stays last (AC5). Uses a
    /// fake chela that records its argv, so no real chela is needed.
    #[cfg(unix)]
    #[tokio::test]
    async fn prepare_passes_the_chosen_preset_and_cwd_to_chela() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        let out = dir.path().join("argv");
        write_script(
            &exe,
            &format!(
                "#!/bin/sh\nfor a do printf '%s\\n' \"$a\"; done > '{}'\n",
                out.display()
            ),
        );
        let work = dir.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let folder = crate::folder::pin(&std::fs::canonicalize(&work).unwrap()).unwrap();
        for sandbox in [
            Some(SandboxPreset::ReadOnly),
            Some(SandboxPreset::DangerFullAccess),
            None,
        ] {
            let _ = std::fs::remove_file(&out);
            let (owner, _handshake) = prepare(
                &exe,
                &folder,
                "m",
                sandbox,
                false,
                &[],
                Duration::from_secs(1),
                None,
            )
            .unwrap();
            let teardown = lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await;
            drop(teardown);
            let argv = std::fs::read_to_string(&out).unwrap();
            let args: Vec<&str> = argv.lines().collect();
            assert_eq!(args[6], "m");
            assert_eq!(args.last().copied(), Some("."));
            let flag = args.iter().position(|a| *a == "--sandbox");
            match sandbox {
                Some(p) => assert_eq!(args[flag.unwrap() + 1], p.as_arg()),
                None => assert_eq!(flag, None),
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn native_pictures_require_both_doctor_and_process_start() {
        for (doctor, model, expected) in [
            (r#"{"prompt_files":true}"#, "true", Some(true)),
            (r#"{"prompt_files":true}"#, "false", Some(false)),
            (r#"{"prompt_files":true}"#, r#""true""#, None),
            ("{}", "true", None),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let exe = dir.path().join("fake-chela");
            write_script(
                &exe,
                &format!(
                    r#"#!/bin/sh
if [ "$1" = doctor ]; then printf '%s\n' '{doctor}'; exit 0; fi
read -r auth
read -r probe
printf '%s\n' '{{"type":"process_start","seq":0,"version":"1.50.0","pictures":{model}}}'
printf '%s\n' '{{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}}'
exec cat >/dev/null
"#
                ),
            );
            let folder = crate::folder::pin(&std::fs::canonicalize(dir.path()).unwrap()).unwrap();
            let (owner, handshake) = prepare(
                &exe,
                &folder,
                "m1",
                None,
                false,
                &[],
                Duration::from_secs(2),
                None,
            )
            .unwrap();
            let (events, _, input) = handshake.run().await.unwrap();
            assert_eq!(events.pictures, expected, "{doctor} / {model}");
            drop((events, input));
            owner.stop();
            drop(lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await);
        }
    }

    /// The version chela itself reports decides about `--include-tool-progress` in a real start:
    /// a new chat and a continued one, with the start's own look and with one taken before.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_passes_the_progress_flag_only_to_a_chela_that_reports_support() {
        for (version, supported) in [("1.64.0", false), ("1.65.0", true)] {
            let dir = tempfile::tempdir().unwrap();
            let exe = dir.path().join("fake-chela");
            let out = dir.path().join("argv");
            write_script(
                &exe,
                &format!(
                    "#!/bin/sh\nif [ \"$1\" = doctor ]; then echo '{{\"version\":\"{version}\"}}'; exit 0; fi\nfor a do printf '%s\\n' \"$a\"; done > '{}'\n",
                    out.display()
                ),
            );
            let work = dir.path().join("work");
            std::fs::create_dir(&work).unwrap();
            let folder = crate::folder::pin(&std::fs::canonicalize(&work).unwrap()).unwrap();
            for session in [None, Some("previous-session")] {
                for before in [false, true] {
                    let _ = std::fs::remove_file(&out);
                    let (owner, _handshake) = prepare_resumable(
                        &exe,
                        &folder,
                        "m",
                        Some(SandboxPreset::WorkspaceWrite),
                        false,
                        &[],
                        Duration::from_secs(1),
                        before.then(|| check(&exe, Duration::from_secs(20))),
                        Resume {
                            id_file: None,
                            session,
                        },
                    )
                    .unwrap();
                    drop(lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await);
                    let argv = std::fs::read_to_string(&out).unwrap();
                    let has = |flag: &str| argv.lines().any(|a| a == flag);
                    assert_eq!(
                        has("--include-tool-progress"),
                        supported,
                        "{version}: {argv}"
                    );
                    assert_eq!(has("--continue"), session.is_some(), "{argv}");
                }
            }
        }
    }

    /// #469 B1/B2: the host's allowlisted variables reach chela's environment (over an
    /// inherited value of the same name) and never its argv; an unlisted name is dropped.
    #[cfg(unix)]
    #[tokio::test]
    async fn launch_env_reaches_child_env_not_argv() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        let env_out = dir.path().join("env");
        let argv_out = dir.path().join("argv");
        write_script(
            &exe,
            &format!(
                // Fixed markers only, from shell builtins: the inherited environment never reaches disk.
                "#!/bin/sh\n{{ case \"$ANTHROPIC_API_KEY\" in sk-test-*) echo \"ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY\";; esac\nif [ \"$PATH\" = /nowhere ]; then echo PATH=/nowhere; fi; }} > '{}'\nfor a do printf '%s\\n' \"$a\"; done > '{}'\n",
                env_out.display(),
                argv_out.display()
            ),
        );
        let work = dir.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let folder = crate::folder::pin(&std::fs::canonicalize(&work).unwrap()).unwrap();
        let key = "sk-test-XYZW1234".to_owned();
        let extra = [
            ("ANTHROPIC_API_KEY", key.clone()),
            ("PATH", "/nowhere".to_owned()),
        ];
        let (owner, _handshake) = prepare(
            &exe,
            &folder,
            "m",
            None,
            false,
            &extra,
            Duration::from_secs(1),
            None,
        )
        .unwrap();
        drop(lifecycle::observe(&owner.observer(), Duration::from_secs(5)).await);
        let env = std::fs::read_to_string(&env_out).unwrap();
        assert!(env.lines().any(|l| l == format!("ANTHROPIC_API_KEY={key}")));
        assert!(!env.lines().any(|l| l == "PATH=/nowhere"), "unlisted name");
        let argv = std::fs::read_to_string(&argv_out).unwrap();
        assert!(!argv.contains("sk-test"), "the key is never in argv");
    }

    /// An inherited value of the same name is overridden by the host's.
    #[cfg(unix)]
    #[test]
    fn launch_env_overrides_an_inherited_value_and_drops_unlisted_names() {
        let mut cmd = Command::new("chela");
        cmd.env("OPENAI_API_KEY", "outer");
        apply_launch_env(
            &mut cmd,
            &[
                ("OPENAI_API_KEY", "inner".into()),
                ("HOME", "/evil".into()),
                ("CHELA_HOME", "/evil".into()),
            ],
        );
        let envs: Vec<_> = cmd.get_envs().collect();
        assert_eq!(
            envs,
            [(OsStr::new("OPENAI_API_KEY"), Some(OsStr::new("inner")))]
        );
    }

    #[cfg(unix)]
    fn write_exe(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[cfg(unix)]
    fn claude_env(cmd: &Command) -> Option<std::ffi::OsString> {
        cmd.get_envs()
            .find(|(k, _)| *k == OsStr::new("CLAUDE_BIN"))
            .and_then(|(_, v)| v.map(ToOwned::to_owned))
    }

    /// The fixed places, in the documented order; a relative home adds none of its own.
    #[cfg(unix)]
    #[test]
    fn claude_is_looked_for_at_fixed_places_in_order() {
        let home = Path::new("/h");
        assert_eq!(
            claude_candidates(Some(home)),
            [
                "/h/.local/bin/claude",
                "/opt/homebrew/bin/claude",
                "/usr/local/bin/claude",
                "/h/.claude/local/claude"
            ]
            .map(PathBuf::from)
        );
        assert_eq!(claude_candidates(Some(Path::new("rel"))).len(), 2);
        assert_eq!(claude_candidates(None).len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn the_first_runnable_place_wins_and_non_runnable_ones_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b, c, d) = (
            dir.path().join("a/claude"),
            dir.path().join("b/claude"),
            dir.path().join("c/claude"),
            dir.path().join("d/claude"),
        );
        write_exe(&a, 0o644); // not executable
        std::fs::create_dir_all(&b).unwrap(); // a directory
        write_exe(&c, 0o755);
        write_exe(&d, 0o755);
        let c = std::fs::canonicalize(&c).unwrap();
        let places = [dir.path().join("missing/claude"), a, b, c.clone(), d];
        assert_eq!(first_runnable(&places), Some(c));
        assert_eq!(first_runnable(&places[..3]), None);
        assert_eq!(first_runnable(&[]), None);
    }

    #[cfg(unix)]
    #[test]
    fn untrusted_files_are_skipped_and_a_link_to_a_good_file_is_accepted() {
        let dir = tempfile::tempdir().unwrap();
        let good = dir.path().join("good/claude");
        write_exe(&good, 0o755);
        let world = dir.path().join("world/claude");
        write_exe(&world, 0o757);
        let group = dir.path().join("group/claude");
        write_exe(&group, 0o775);
        // A good file in a world-writable, non-sticky directory.
        let open = dir.path().join("open/claude");
        write_exe(&open, 0o755);
        {
            use std::os::unix::fs::PermissionsExt;
            let d = open.parent().unwrap();
            std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o777)).unwrap();
        }
        let link = dir.path().join("bin/claude");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&good, &link).unwrap();
        assert_eq!(first_runnable(&[world, group, open]), None);
        let good = std::fs::canonicalize(&good).unwrap();
        assert_eq!(first_runnable(&[link]), Some(good));
    }

    #[cfg(unix)]
    #[test]
    fn claude_bin_is_set_when_found_and_left_alone_when_the_env_has_it() {
        let home = tempfile::tempdir().unwrap();
        let found = home.path().join(".local/bin/claude");
        write_exe(&found, 0o755);
        let mut cmd = Command::new("chela");
        apply_claude_bin(&mut cmd, None, Some(home.path()));
        let found = std::fs::canonicalize(&found).unwrap();
        assert_eq!(claude_env(&cmd).as_deref(), Some(found.as_os_str()));
        // Already set in the app's environment: nothing is added.
        let mut cmd = Command::new("chela");
        apply_claude_bin(
            &mut cmd,
            Some(OsStr::new("/mine/claude")),
            Some(home.path()),
        );
        assert_eq!(claude_env(&cmd), None);
        // Nothing at the home place: no match from it.
        let empty = tempfile::tempdir().unwrap();
        assert_eq!(
            first_runnable(&[empty.path().join(".local/bin/claude")]),
            None
        );
    }

    /// The stderr drain ends with its `Input` even while a grandchild still holds the pipe's
    /// write end (so it would never see EOF on its own).
    #[cfg(unix)]
    #[tokio::test]
    async fn the_stderr_drain_ends_with_the_driver_even_if_a_grandchild_holds_the_pipe() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        let grandchild = dir.path().join("grandchild.pid");
        write_script(
            &exe,
            &format!(
                "#!/bin/sh\nsleep 30 &\necho $! > '{}'\nread -r init\nread -r probe\nprintf '%s\\n' '{{\"type\":\"process_start\",\"seq\":0,\"version\":\"1.50.0\"}}' '{{\"type\":\"input_ack\",\"input_id\":\"probe-0\",\"status\":\"rejected\",\"reason\":\"no_turn_running\"}}'\nexec cat > /dev/null\n",
                grandchild.display()
            ),
        );
        let work = dir.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let wire = start(&exe, &work, "m").await.unwrap();
        let drain = wire.input.drain.as_ref().unwrap().0.abort_handle();
        let observer = wire.owner.current();
        // NEG grace: cannot false-fail; detects a regression that finishes the drain early.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!drain.is_finished(), "the drain must run while chela lives");
        drop(wire); // what the driver's end does: chela is stopped and `Input` drops
        let _ = lifecycle::observe(&observer, Duration::from_secs(5)).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while !drain.is_finished() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let finished = drain.is_finished();
        // Clean up the grandchild this test started (its own pid only, never a pattern).
        if let Ok(pid) = std::fs::read_to_string(&grandchild) {
            let pid = pid.trim();
            let alive = std::process::Command::new("kill")
                .args(["-0", pid])
                .status()
                .is_ok_and(|s| s.success());
            let _ = std::process::Command::new("kill")
                .args(["-KILL", pid])
                .status();
            assert!(alive, "positive control: the grandchild held the pipe");
        }
        assert!(finished, "the drain outlived its Input");
    }

    #[test]
    fn sandbox_refusal_matcher_needs_type_code_and_prefix() {
        let refusal = json!({"seq":0,"type":"error","code":"usage","fatal":true,
            "message":"--sandbox: expected read-only"});
        assert!(refuses_sandbox(&refusal));
        let mut unrecognised = refusal.clone();
        unrecognised["message"] = json!("unrecognised argument: --sandbox");
        assert!(refuses_sandbox(&unrecognised));
        let mut other_flag = refusal.clone();
        other_flag["message"] = json!("unrecognised argument: --x");
        assert!(!refuses_sandbox(&other_flag));
        let mut other_code = refusal.clone();
        other_code["code"] = json!("other");
        assert!(!refuses_sandbox(&other_code));
        let mut mid_string = refusal.clone();
        mid_string["message"] = json!("usage: --sandbox bad");
        assert!(!refuses_sandbox(&mid_string));
        let mut other_type = refusal.clone();
        other_type["type"] = json!("process_start");
        assert!(!refuses_sandbox(&other_type));
        let mut no_message = refusal;
        no_message.as_object_mut().unwrap().remove("message");
        assert!(!refuses_sandbox(&no_message));
    }

    #[test]
    fn sandbox_refusal_matcher_accepts_the_real_chela_frames() {
        // Verbatim seq-0 stdout of chela 1.49.4 on macOS (`--sandbox bogus`, `--sandbox`).
        for real in [
            r#"{"seq":0,"ts":"2026-12-09T10:40:00.000Z","agent":"chela","type":"error","code":"usage","fatal":true,"message":"--sandbox: expected read-only, workspace-write, or danger-full-access"}"#,
            r#"{"seq":0,"ts":"2026-12-09T10:40:00.000Z","agent":"chela","type":"error","code":"usage","fatal":true,"message":"--sandbox requires a value"}"#,
        ] {
            assert!(refuses_sandbox(&startup_json(real).unwrap()), "{real}");
        }
        let approval = r#"{"seq":0,"ts":"2026-12-09T10:32:08.461Z","agent":"chela","type":"error","code":"usage","fatal":true,"message":"--approval-channel refused: it requires Linux (kernel.yama.ptrace_scope >= 1 and prctl(PR_SET_DUMPABLE, 0)); this OS has neither"}"#;
        assert!(!refuses_sandbox(&startup_json(approval).unwrap()));
    }

    /// A "yes" from before the chela file changed never starts a task that must ask.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_yes_from_a_file_that_has_changed_since_starts_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        let ran = dir.path().join("ran");
        let body = format!(
            "#!/bin/sh\nif [ \"$1\" = doctor ]; then\n  echo '{{\"approval_channel\":{{\"available\":true}}}}'\n  exit 0\nfi\n: > '{}'\n",
            ran.display()
        );
        write_script(&exe, &body);
        let work = dir.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let folder = crate::folder::pin(&std::fs::canonicalize(&work).unwrap()).unwrap();
        let checked = check(&exe, Duration::from_secs(20));
        assert_eq!(checked.ask_support(), Some(true));
        write_script(&exe, &format!("{body}# replaced\n"));
        let failed = prepare(
            &exe,
            &folder,
            "m",
            Some(SandboxPreset::WorkspaceWrite),
            true,
            &[],
            Duration::from_secs(5),
            Some(checked),
        )
        .err()
        .expect("refused")
        .to_string();
        assert_eq!(failed, ASK_UNAVAILABLE);
        assert!(!ran.exists());
    }

    /// A fake chela for the "ask before running commands" start: it answers `doctor`, then
    /// records its argv, environment and the auth line, and refuses the flags.
    #[cfg(target_os = "macos")]
    #[test]
    fn asking_passes_the_flags_and_a_refusal_is_fixed_text_without_the_key() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        let at = |name: &str| dir.path().join(name);
        write_script(
            &exe,
            &format!(
                "#!/bin/sh
if [ \"$1\" = doctor ]; then
  printf '%s\\n' '{{\"approval_channel\":{{\"available\":true,\"reason\":null}}}}'
  exit 1
fi
for a do printf '%s\\n' \"$a\"; done > '{argv}'
env > '{env}'
read -r auth
printf '%s\\n' \"$auth\" > '{auth}'
printf '%s\\n' '{{\"seq\":0,\"type\":\"error\",\"code\":\"usage\",\"fatal\":true,\"message\":\"unrecognised argument: --approval-commands\"}}'
exec cat > /dev/null
",
                argv = at("argv").display(),
                env = at("env").display(),
                auth = at("auth").display(),
            ),
        );
        let work = at("work");
        std::fs::create_dir(&work).unwrap();
        let folder = crate::folder::pin(&std::fs::canonicalize(&work).unwrap()).unwrap();
        assert_eq!(
            check(&exe, Duration::from_secs(20)).ask_support(),
            Some(true)
        );
        let (failed, warned) = warnings::during(|| {
            let (owner, handshake) = prepare(
                &exe,
                &folder,
                "m",
                Some(SandboxPreset::WorkspaceWrite),
                true,
                &[],
                Duration::from_secs(5),
                None,
            )
            .unwrap();
            assert!(handshake.channel == Channel::Ask);
            let failed = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(handshake.run())
                .err()
                .expect("refused")
                .to_string();
            drop(owner);
            failed
        });
        assert_eq!(failed, ASK_REFUSED);
        let argv = std::fs::read_to_string(at("argv")).unwrap();
        assert!(
            argv.contains("--approval-channel\n--approval-commands\nask\n"),
            "{argv}"
        );
        let auth: Value =
            serde_json::from_str(&std::fs::read_to_string(at("auth")).unwrap()).unwrap();
        let key = auth["key"].as_str().expect("the key travels on stdin");
        assert_eq!(key.len(), 44);
        let env = std::fs::read_to_string(at("env")).unwrap();
        for seen in [&argv, &env, &failed, &warned.join("\n")] {
            assert!(!seen.contains(key), "the session key left stdin");
        }
        // The refusal is remembered for this very binary: the switch is now off the table.
        assert_eq!(
            check(&exe, Duration::from_secs(20)).ask_support(),
            Some(false)
        );
    }

    #[test]
    fn approval_channel_follows_the_host_os() {
        assert_eq!(APPROVAL_CHANNEL, cfg!(target_os = "linux"));
    }

    #[test]
    fn disabled_channel_logs_one_fixed_warning() {
        let ((), warned) = warnings::during(|| note_approval_channel(false));
        assert_eq!(warned, [APPROVAL_CHANNEL_OFF]);
        let ((), warned) = warnings::during(|| note_approval_channel(true));
        assert!(warned.is_empty(), "{warned:?}");
    }

    #[test]
    fn refusal_matcher_needs_type_code_and_prefix() {
        let refusal = json!({"seq":0,"type":"error","code":"usage","fatal":true,
            "message":"--approval-channel refused: it requires Linux"});
        assert!(refuses_approval_channel(&refusal));
        let mut other_code = refusal.clone();
        other_code["code"] = json!("provider_auth");
        assert!(!refuses_approval_channel(&other_code));
        let mut other_message = refusal.clone();
        other_message["message"] = json!("usage: --approval-channel refused");
        assert!(!refuses_approval_channel(&other_message));
        let mut other_type = refusal.clone();
        other_type["type"] = json!("process_start");
        assert!(!refuses_approval_channel(&other_type));
        let mut no_message = refusal;
        no_message.as_object_mut().unwrap().remove("message");
        assert!(!refuses_approval_channel(&no_message));
    }

    #[test]
    fn refusal_matcher_accepts_the_real_chela_frame() {
        // Verbatim seq-0 stdout of chela 1.49.4 on macOS started with --approval-channel.
        let real = r#"{"seq":0,"ts":"2026-12-09T10:32:08.461Z","agent":"chela","type":"error","code":"usage","fatal":true,"message":"--approval-channel refused: it requires Linux (kernel.yama.ptrace_scope >= 1 and prctl(PR_SET_DUMPABLE, 0)); this OS has neither"}"#;
        assert!(refuses_approval_channel(&startup_json(real).unwrap()));
    }

    #[test]
    fn first_frame_shows_only_known_chela_names() {
        let frame = |code: Value| json!({"type":"error","code":code,"message":"SECRET"});
        assert_eq!(first_frame(&frame(json!("usage"))), "error (code=usage)");
        assert_eq!(
            first_frame(&frame(json!("provider_auth"))),
            "error (code=provider_auth)"
        );
        // Token-shaped but unknown codes are not repeated either (#200).
        for bad in [
            json!("ac21_marker"),
            json!(""),
            json!("Usage"),
            json!("a-b"),
            json!("x".repeat(33)),
        ] {
            assert_eq!(
                first_frame(&frame(bad.clone())),
                "error (code=other)",
                "{bad}"
            );
        }
        assert_eq!(first_frame(&frame(json!(7))), "error (code=missing)");
        assert_eq!(first_frame(&json!({"type":"ac21_marker"})), "other");
        assert_eq!(first_frame(&json!({"type":"turn_end"})), "turn_end");
        assert_eq!(first_frame(&json!({})), "missing");
    }

    #[test]
    fn check_version_never_repeats_the_version_text() {
        let err = |v: Value| {
            check_version(&json!({"version": v}))
                .unwrap_err()
                .to_string()
        };
        assert!(check_version(&json!({"version":"1.50.0"})).is_ok());
        assert_eq!(
            err(json!("ac21_marker")),
            format!("unsupported chela version (found unreadable; need {SUPPORTED})")
        );
        assert_eq!(
            err(json!("1.48.9-acmarker+acmarker")),
            format!("unsupported chela version (found 1.48.9; need {SUPPORTED})")
        );
        assert_eq!(
            err(json!("1.49.9")),
            "unsupported chela version (found 1.49.9; need >=1.50.0, <2.0.0)"
        );
        for missing in [json!(null), json!(149), json!(["1.50.0"])] {
            assert_eq!(
                err(missing),
                format!("unsupported chela version (found missing; need {SUPPORTED})")
            );
        }
    }

    #[test]
    fn startup_json_errors_name_a_class_only() {
        for (line, class) in [("ac21_marker", "syntax"), ("{\"ac21_marker\"", "eof")] {
            let err = startup_json(line).unwrap_err().to_string();
            assert_eq!(err, format!("invalid chela startup JSON: {class}"));
        }
    }

    #[test]
    fn supported_range_implies_partial_messages() {
        let req = VersionReq::parse(PARTIAL_MESSAGES).unwrap();
        for v in ["1.50.0", "1.61.0", "1.99.99"] {
            let v = Version::parse(v).unwrap();
            assert!(supports(&v) && req.matches(&v), "{v}");
        }
        assert!(!req.matches(&Version::parse("1.49.1").unwrap()));
    }

    #[test]
    fn login_json_is_chela_1_63_and_later() {
        for yes in ["1.63.0", "1.64.0+767b01b", "1.99.3"] {
            assert!(supports_login_json(yes), "{yes}");
        }
        for no in ["1.62.0", "1.62.9", "1.61.9", "1.56.0", "garbage", ""] {
            assert!(!supports_login_json(no), "{no}");
        }
    }

    #[test]
    fn ai_services_is_chela_1_56_and_later() {
        for yes in ["1.56.0", "1.56.1+abc", "1.99.3"] {
            assert!(supports_ai_services(yes), "{yes}");
        }
        for no in ["1.55.9", "1.50.0", "garbage", ""] {
            assert!(!supports_ai_services(no), "{no}");
        }
    }

    #[test]
    fn login_grok_is_chela_1_51_and_later() {
        for yes in ["1.51.0", "1.54.0+be86f77", "1.99.3"] {
            assert!(supports_login_grok(yes), "{yes}");
        }
        for no in ["1.49.1", "1.50.9", "garbage", ""] {
            assert!(!supports_login_grok(no), "{no}");
        }
    }

    fn broken_pipe() -> std::io::Error {
        std::io::Error::new(std::io::ErrorKind::BrokenPipe, "Broken pipe (os error 32)")
    }

    /// The probe write failed (chela exited without reading stdin): what chela already wrote is
    /// still read, and a fatal sign-in cause survives; nothing else changes the write's error.
    #[tokio::test]
    async fn a_failed_probe_write_keeps_a_sign_in_cause_chela_already_wrote() {
        let start = r#"{"type":"process_start","seq":0,"version":"1.50.0"}"#;
        let end = r#"{"type":"process_end","reason":"secret_reason"}"#;
        let cases = [
            (
                format!(
                    "{start}\n{{\"type\":\"error\",\"code\":\"provider_auth\",\"message\":\"secret_message\"}}\n{end}\n"
                ),
                Some("chela ended before readiness: provider_auth"),
            ),
            // The fatal error first, no process_start, no process_end (EOF).
            (
                "{\"type\":\"error\",\"fatal\":true,\"code\":\"token_expired\"}\n".to_owned(),
                Some("chela ended before readiness: token_expired"),
            ),
            // Bad lines are skipped, not fatal.
            (
                format!("not json\n{start}\n{{\"type\":\"error\",\"code\":\"provider_auth\"}}\n"),
                Some("chela ended before readiness: provider_auth"),
            ),
            // A non-fatal one, another code, or nothing: the write's own error.
            (
                format!(
                    "{start}\n{{\"type\":\"error\",\"fatal\":false,\"code\":\"provider_auth\"}}\n{end}\n"
                ),
                None,
            ),
            (
                format!("{start}\n{{\"type\":\"error\",\"code\":\"provider_init\"}}\n{end}\n"),
                None,
            ),
            (String::new(), None),
            // A cause after process_end is not read.
            (
                format!("{start}\n{end}\n{{\"type\":\"error\",\"code\":\"provider_auth\"}}\n"),
                None,
            ),
        ];
        for (out, expected) in cases {
            let mut lines = out.as_bytes();
            let mut cause = None;
            let err = after_failed_write(&mut lines, &mut cause, broken_pipe(), None)
                .await
                .to_string();
            match expected {
                Some(text) => assert_eq!(err, text, "{out}"),
                None => assert_eq!(err, broken_pipe().to_string(), "{out}"),
            }
            assert!(!err.contains("secret_"), "{err}");
        }
        // A cause already recorded before the write failed also stands.
        let mut cause = Some("token_expired");
        let err = after_failed_write(&mut &b""[..], &mut cause, broken_pipe(), None).await;
        assert_eq!(
            err.to_string(),
            "chela ended before readiness: token_expired"
        );
        // A recorded cause that is not a sign-in one does not.
        let mut cause = Some("usage");
        let err = after_failed_write(&mut &b""[..], &mut cause, broken_pipe(), None).await;
        assert_eq!(err.to_string(), broken_pipe().to_string());
    }

    /// A chela that never ends its stdout cannot hold the failed start open: the read is bounded.
    #[tokio::test(start_paused = true)]
    async fn the_read_after_a_failed_write_is_bounded() {
        let (_tx, rx) = tokio::io::duplex(64);
        let mut lines = BufReader::new(rx);
        let mut cause = None;
        let started = tokio::time::Instant::now();
        let err = after_failed_write(&mut lines, &mut cause, broken_pipe(), None).await;
        assert_eq!(err.to_string(), broken_pipe().to_string());
        assert!(started.elapsed() >= AFTER_WRITE_WAIT);
        assert!(started.elapsed() < AFTER_WRITE_WAIT + Duration::from_millis(1));
    }
}
