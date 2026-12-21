//! In-app setup (#227): the bundled `setup` window can write `config.json` when the launch found
//! no usable settings, and shows a plain message when chela did not start.
//!
//! Trust boundary: five commands, granted to the `setup` window only (`capabilities/setup.json`,
//! local pages only), and each command checks the window label and the bundled origin again
//! (`authorize`). Only `setup_status` answers at any time; the others work only while the page
//! offers the form (`Gate`), so a running app cannot rewrite its settings. The page sends three
//! strings; everything is checked again here. The only file written is `config.json` in the app
//! config folder (owner-only folder, `0600` file, atomic replace through `SettingsStore::save`).
//!
//! Rule #21: the page gets fixed keys, paths and model ids, never chela's output or an OS
//! message. chela is found only at fixed places (no `PATH`, no login shell) and checked with
//! `chela --version` against the bridge's own version rule.
use crate::{
    nav,
    picker::{self, Dialog, Picker},
    preferences::PreferencesStore,
    run,
    settings::{Settings, SettingsStore},
    stop_log,
};
use chela_bridge::{
    app::{Language, Theme},
    folder, models, wire,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use url::Url;

/// The only window these commands serve.
const SETUP: &str = "setup";
/// The models the form offers: subscription routes that chela documents. Nothing here claims the
/// person is signed in; the page says so (`model.honest`).
pub(crate) const MODELS: [&str; 4] = [
    "chatgpt-codex/gpt-6.2-sol",
    "chatgpt-codex/gpt-6.2",
    "agent/claude-sonnet-5",
    "grok-sub/grok-4.7",
];
/// How long `chela --version` may take before it counts as not runnable.
pub(crate) const VERSION_WAIT: Duration = Duration::from_secs(3);
/// The most of `chela --version` output that is read (one short line is expected).
const VERSION_BYTES: u64 = 256;

/// Why the form is shown.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Need {
    /// No `config.json` yet.
    Missing,
    /// `config.json` exists but cannot be used.
    Invalid,
}

/// Why chela did not start, as a fixed key for the page.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Failure {
    NotReady,
    Version,
    CannotStart,
    /// The bridge refused the configured work folder (`folder::LAUNCH_FOLDER_REFUSED`).
    Folder,
    /// Another account could change the configured work folder or a folder above it
    /// (`folder::LAUNCH_FOLDER_SHARED`, #196).
    FolderShared,
    /// chela refused its sandbox setting (`wire::SANDBOX_REFUSED`): an older chela. Choosing an
    /// updated chela in the settings fixes it.
    Sandbox,
    /// chela refused its approval channel (`wire::APPROVAL_CHANNEL_REFUSED`): a setting of this
    /// computer, which the settings form cannot change.
    Approval,
    /// chela could not sign in to its AI service (`run::reason_code` `sign_in_required`). The
    /// app does not guess which service: the page lists the sign-ins chela offers
    /// ([`SignInHelp`]), then the API-key / settings option, so the settings can help.
    SignIn,
    /// The chela in the settings is older than the supported range (`inspect_chela`), found after
    /// the launch failed with no more specific reason. Check settings can choose a newer one.
    TooOld,
    Other,
}

impl Failure {
    /// Whether changing chela-app's settings can fix it (the page offers "Check settings").
    pub(crate) const fn settings_can_fix(self) -> bool {
        !matches!(self, Self::Approval)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    /// Launching, or a problem the form cannot fix: the page shows `#status` as before.
    Idle,
    /// The launch stopped before anything started: saving starts the app.
    Needed(Need),
    /// chela did not start: saving writes the file, the person reopens the app. `bool`: the
    /// launch read `config.json` (a dev build's environment override cannot be fixed here).
    Failed(Failure, bool),
    /// A save is in progress; `prev` comes back if it fails.
    Saving(Prev),
    /// Saved after chela had failed this run: the person reopens the app.
    Saved(Failure),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Prev {
    Needed(Need),
    Failed(Failure),
}

impl Prev {
    fn mode(self) -> Mode {
        match self {
            Prev::Needed(need) => Mode::Needed(need),
            Prev::Failed(failure) => Mode::Failed(failure, true),
        }
    }
}

/// Paths the backend itself handed to this form session (AC2.6): discovery results, native
/// picker results, the saved `config.json` values and the suggested `~/chela`. A save may use only
/// these; a path the page made up is refused. Bounded, oldest dropped first.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Offered {
    executables: Vec<PathBuf>,
    folders: Vec<PathBuf>,
}

const MAX_OFFERED: usize = 16;

impl Offered {
    fn push(list: &mut Vec<PathBuf>, path: PathBuf) {
        if !list.contains(&path) {
            if list.len() >= MAX_OFFERED {
                list.remove(0);
            }
            list.push(path);
        }
    }

    fn has_executable(&self, path: &Path) -> bool {
        self.executables.iter().any(|p| p == path)
    }

    fn has_folder(&self, path: &Path) -> bool {
        self.folders.iter().any(|p| p == path)
    }
}

struct State {
    mode: Mode,
    /// The sign-in options of a sign-in failure ([`sign_in_help`]), else `None`.
    sign_in: Option<SignInHelp>,
    offered: Offered,
    /// Bumped by every new form session ([`Gate::open`]): a save that began in an older one
    /// never overwrites the newer state ([`Gate::finish`]).
    session: u64,
    /// The one ordering the page trusts: bumped on every change of this state (a problem
    /// opened, an offer, a save begun or settled, a code delivered). Every status, save reply
    /// and push carries it; the page applies only what is newer than what it has.
    version: u64,
    /// The last fixed code delivered to the page (`failed:<reason>[+stop_unconfirmed]`), until
    /// a saved start replaces the launch it described.
    code: Option<String>,
    /// The version at the last accepted save. A notice stamped before it describes a launch or
    /// settings the save replaced: it is dropped, never delivered ([`Gate::deliver`]).
    cleared: u64,
}

/// The suffix of a code whose chela may still be running (`run::page_code`).
pub(crate) const STOP_UNCONFIRMED: &str = "+stop_unconfirmed";

/// When a launch notice happened: the setup version and session at that moment. A delayed or
/// retried delivery carries this stamp, never a new one.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Stamp {
    version: u64,
    session: u64,
}

impl State {
    fn touch(&mut self) {
        self.version = self.version.wrapping_add(1);
    }
}

/// One consistent reading of the page-visible state.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Snapshot {
    mode: Mode,
    sign_in: Option<SignInHelp>,
    session: u64,
    version: u64,
    code: Option<String>,
}

/// What the setup page may do now, and which paths it was offered. Managed app state.
pub(crate) struct Gate(Mutex<State>);

impl Default for Gate {
    fn default() -> Self {
        Self(Mutex::new(State {
            mode: Mode::Idle,
            sign_in: None,
            offered: Offered::default(),
            session: 0,
            version: 0,
            code: None,
            cleared: 0,
        }))
    }
}

impl Gate {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    #[cfg(test)]
    fn mode(&self) -> Mode {
        self.lock().mode
    }

    fn snapshot(&self) -> Snapshot {
        let state = self.lock();
        Snapshot {
            mode: state.mode,
            sign_in: state.sign_in.clone(),
            session: state.session,
            version: state.version,
            code: state.code.clone(),
        }
    }

    /// Same form session, no new session (tests).
    #[cfg(test)]
    fn set(&self, mode: Mode) {
        let mut state = self.lock();
        state.mode = mode;
        state.touch();
    }

    /// A new form session (the app found a new problem): nothing is offered yet.
    fn open(&self, mode: Mode) -> u64 {
        self.open_with(mode, None)
    }

    /// [`Gate::open`] with the sign-in options the page shows for this problem.
    fn open_with(&self, mode: Mode, sign_in: Option<SignInHelp>) -> u64 {
        let mut state = self.lock();
        state.mode = mode;
        state.sign_in = sign_in;
        state.offered = Offered::default();
        state.session = state.session.wrapping_add(1);
        state.touch();
        state.version
    }

    /// The stamp of an event happening now.
    fn stamp(&self) -> Stamp {
        let state = self.lock();
        Stamp {
            version: state.version,
            session: state.session,
        }
    }

    /// The fixed code of a notice stamped `stamp`, delivered now: recorded with a new version,
    /// or `None` (nothing changes, no version) when a save accepted after the stamp superseded it.
    /// A notice that chela may still be running is never superseded by a save: it is about a
    /// process, not the settings.
    fn deliver(&self, code: &str, stamp: Stamp) -> Option<u64> {
        let mut state = self.lock();
        if stamp.version < state.cleared && !code.ends_with(STOP_UNCONFIRMED) {
            return None;
        }
        state.code = Some(code.to_owned());
        state.touch();
        Some(state.version)
    }

    /// Ends a save begun in `session`: sets `mode` only if no newer session opened since (a
    /// newer failure, its "Check settings" and its warning stay). `false`: superseded. A saved
    /// start (`Idle`) also drops the old launch's code: it no longer describes anything.
    fn finish(&self, session: u64, mode: Mode) -> bool {
        let mut state = self.lock();
        let current = state.session == session && matches!(state.mode, Mode::Saving(_));
        if current {
            state.mode = mode;
            if mode == Mode::Idle {
                state.code = None;
            }
            state.touch();
            // An accepted save (a start, or saved for a reopen): older notices are superseded.
            if matches!(mode, Mode::Idle | Mode::Saved(_)) {
                state.cleared = state.version;
            }
        }
        current
    }

    /// The form may be on screen (a save may be in progress).
    fn form_open(&self) -> bool {
        matches!(
            self.lock().mode,
            Mode::Needed(_) | Mode::Failed(_, true) | Mode::Saving(_)
        )
    }

    /// Records a chela path the backend produced, while the form is offered.
    fn offer_executable(&self, path: &Path) {
        let mut state = self.lock();
        if !matches!(
            state.mode,
            Mode::Idle | Mode::Failed(_, false) | Mode::Saved(_)
        ) {
            Offered::push(&mut state.offered.executables, path.to_path_buf());
            state.touch();
        }
    }

    /// Whether the backend itself handed `path` to this form (the same rule a save applies).
    fn has_offered_executable(&self, path: &Path) -> bool {
        self.lock().offered.has_executable(path)
    }

    /// Records a folder path the backend produced, while the form is offered.
    fn offer_folder(&self, path: &Path) {
        let mut state = self.lock();
        if !matches!(
            state.mode,
            Mode::Idle | Mode::Failed(_, false) | Mode::Saved(_)
        ) {
            Offered::push(&mut state.offered.folders, path.to_path_buf());
            state.touch();
        }
    }

    /// Needed/Failed -> Saving, with what was offered. Anything else is `busy` (one save at a
    /// time, none while running).
    fn begin_save(&self) -> Result<(Prev, Offered, u64), &'static str> {
        let mut state = self.lock();
        let prev = match state.mode {
            Mode::Needed(need) => Prev::Needed(need),
            Mode::Failed(failure, true) => Prev::Failed(failure),
            Mode::Idle | Mode::Failed(_, false) | Mode::Saving(_) | Mode::Saved(_) => {
                return Err("busy");
            }
        };
        state.mode = Mode::Saving(prev);
        state.touch();
        Ok((prev, state.offered.clone(), state.session))
    }
}

/// The launch error the form can fix, if any. Only the `config.json` source is fixable: a
/// complete or partial environment override (dev builds) wins over the file, and an unresolved
/// config folder has nowhere to write.
pub(crate) fn need_for(msg: &str) -> Option<Need> {
    if msg == run::NO_FILE || msg == run::NO_FILE_INSTALLED {
        Some(Need::Missing)
    } else if msg.starts_with("config.json") {
        Some(Need::Invalid)
    } else {
        None
    }
}

/// A readiness failure as a fixed key: the same exact fixed texts and fixed prefixes as the
/// page's code ([`run::reason_code`]), never a fragment of a detail.
pub(crate) fn failure_for(why: &str) -> Failure {
    match run::reason_code(why) {
        "readiness_timeout" => Failure::NotReady,
        "chela_version" => Failure::Version,
        "chela_cannot_start" => Failure::CannotStart,
        "folder_refused" => Failure::Folder,
        "folder_shared" => Failure::FolderShared,
        "sandbox_refused" => Failure::Sandbox,
        "approval_refused" => Failure::Approval,
        "sign_in_required" => Failure::SignIn,
        _ => Failure::Other,
    }
}

/// A generic failure becomes `TooOld` when the configured chela is too old; any specific one stays.
pub(crate) fn failure_for_chela(failure: Failure, too_old: bool) -> Failure {
    if too_old && failure == Failure::Other {
        Failure::TooOld
    } else {
        failure
    }
}

/// Launch failures that name no cause: chela ended or answered without a reason, which is what an
/// older chela may do. Only failures before (or without) the version handshake: "closed stdout
/// before readiness" comes after a verified `process_start`, so the version is known to be
/// supported, and the bridge drops a recorded cause (a fatal `provider_init`) before it. An explicit set (whole text, ignoring the bridge's `"; "` teardown note);
/// every other failure, including `provider_init` and a cancelled or panicked readiness worker,
/// keeps its own message.
fn cause_free_failure(why: &str) -> bool {
    let text = why.split("; ").next().unwrap_or(why);
    matches!(
        text,
        "chela stdout closed before process_start"
            | "chela ended before readiness: no cause reported"
            | "chela startup failed: usage"
    ) || text.starts_with("invalid chela startup JSON: ")
}

/// Whether a failed launch is a too-old chela. Only a cause-free failure of a launch that used the
/// SAVED settings (`config.json`) is looked at; a developer environment override chose that
/// executable, not the person. Then the same Setup inspection as Check ([`inspect_chela`], called
/// by `inspect`) decides: one authority. Without both, `inspect` is never called. A yes/no only
/// (the version is never logged, #21).
pub(crate) fn launch_failure_is_too_old(
    why: &str,
    saved_settings: bool,
    inspect: impl FnOnce() -> ChelaStatus,
) -> bool {
    saved_settings && cause_free_failure(why) && inspect() == ChelaStatus::TooOld
}

/// A launch `prepare` error the form can fix: only the bridge's fixed folder refusals.
pub(crate) fn refused_launch(msg: &str) -> Option<Failure> {
    if msg == folder::LAUNCH_FOLDER_REFUSED {
        Some(Failure::Folder)
    } else if msg == folder::LAUNCH_FOLDER_SHARED {
        Some(Failure::FolderShared)
    } else {
        None
    }
}

/// The folder policy setup applies before it saves: the bridge's own [`folder::permit`] for the
/// launch's default preset. A remembered Safety can only loosen the location part (read-only
/// skips it; the other presets apply the same one) and never the ownership part, so a folder
/// setup accepts is never refused at launch. The form itself uses [`folder_error`] (tests).
#[cfg(test)]
pub(crate) fn permitted(canonical: &Path) -> bool {
    folder_error(canonical, false).is_none()
}

/// The form's error for the canonical work folder, or `None`. `create`: the folder does not
/// exist yet (the suggested one), so the ownership rule applies to the folder that will hold it.
fn folder_error(canonical: &Path, create: bool) -> Option<&'static str> {
    if folder::policy(canonical, wire::DEFAULT_SANDBOX).is_err() {
        return Some("folder_not_project");
    }
    let owner = if create {
        canonical.parent()
    } else {
        Some(canonical)
    };
    match owner.map(folder::exclusive) {
        Some(Ok(())) => None,
        Some(Err(folder::FolderError::Shared)) => Some("folder_shared"),
        _ => Some("folder_invalid"),
    }
}

/// The launch stopped on a settings problem the form can fix (main thread).
pub(crate) fn needed(handle: &AppHandle, need: Need) {
    let version = handle.state::<Gate>().open(Mode::Needed(need));
    refresh(handle, version);
}

/// chela did not start (main thread). Set before the stop wait, so the page is already plain.
/// `editable`: the launch read `config.json`, so changing it can help.
/// `sign_in`: the options [`sign_in_help`] found, shown only with [`Failure::SignIn`].
/// `too_old`: the configured chela is older than the supported range ([`configured_chela_too_old`]);
/// it names an otherwise generic failure and never overrides a specific one.
pub(crate) fn failed(
    handle: &AppHandle,
    why: &str,
    editable: bool,
    sign_in: Option<SignInHelp>,
    too_old: bool,
) {
    let failure = failure_for_chela(failure_for(why), too_old);
    let sign_in = sign_in.filter(|_| failure == Failure::SignIn);
    open_failed(handle, failure, editable, sign_in);
}

/// Like [`failed`], with the failure already known (main thread).
/// `editable` is also false when the settings cannot fix this failure.
pub(crate) fn failed_with(handle: &AppHandle, failure: Failure, editable: bool) {
    open_failed(handle, failure, editable, None);
}

fn open_failed(handle: &AppHandle, failure: Failure, editable: bool, sign_in: Option<SignInHelp>) {
    let editable = editable && failure.settings_can_fix();
    let version = handle
        .state::<Gate>()
        .open_with(Mode::Failed(failure, editable), sign_in);
    refresh(handle, version);
}

/// The sign-in options the page lists when chela could not sign in. The app does not know which
/// AI service failed, so it offers every Terminal sign-in chela has, each under a fixed label.
/// Commands exist only for a chela configured by an absolute path (`None` otherwise: the page
/// then points to the settings). Paths and fixed words only (rule #21).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct SignInHelp {
    /// `'<chela>' login codex`.
    pub(crate) codex_command: Option<String>,
    /// `'<chela>' login grok`, only when the app confirmed this chela takes it.
    pub(crate) grok_command: Option<String>,
    /// The chela path is usable, but the app could not confirm `login grok`
    /// ([`wire::LOGIN_GROK`], an older or unreadable version). Never "it cannot".
    pub(crate) grok_unconfirmed: bool,
}

/// The sign-in options for the chela that ran. Blocking: it runs `chela --version` (bounded by
/// [`VERSION_WAIT`]) for the Grok row, only for an absolute path.
pub(crate) fn sign_in_help(chela: &Path) -> SignInHelp {
    let Some(codex) = login_command(chela, "codex") else {
        return SignInHelp::default();
    };
    let grok = grok_login(chela)
        .then(|| login_command(chela, "grok"))
        .flatten();
    SignInHelp {
        codex_command: Some(codex),
        grok_unconfirmed: grok.is_none(),
        grok_command: grok,
    }
}

/// This chela has `chela login grok` (its `--version`, [`wire::supports_login_grok`]).
fn grok_login(chela: &Path) -> bool {
    version_output(chela, VERSION_WAIT)
        .as_deref()
        .and_then(parse_version)
        .is_some_and(wire::supports_login_grok)
}

/// `'<configured chela>' login <target>` as typed in Terminal: the configured absolute path,
/// single-quoted, never a PATH lookup (Terminal's PATH, an alias or a shell function could pick
/// another `chela` than the one the app ran and checked). `None`: the path is not absolute (a
/// bare name or a relative dev override would resolve somewhere else in Terminal) or not text.
fn login_command(chela: &Path, target: &str) -> Option<String> {
    if !chela.is_absolute() {
        return None;
    }
    Some(format!("{} login {target}", shell_quote(chela.to_str()?)))
}

/// One POSIX shell word, always single-quoted (a `'` inside becomes `'\''`).
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Stamps a launch notice when it happens (`run::publish_notice`'s callers).
pub(crate) fn stamp(handle: &AppHandle) -> Stamp {
    handle.state::<Gate>().stamp()
}

/// The fixed code of a notice stamped `stamp` that `run` delivers now: recorded (so a status
/// read returns it) and versioned like every other change, the version going to the page with
/// the code. `None`: a later accepted save superseded it; it is not delivered.
pub(crate) fn delivered(handle: &AppHandle, code: &str, stamp: Stamp) -> Option<u64> {
    handle.state::<Gate>().deliver(code, stamp)
}

/// Asks a loaded page to read the status again. A page that is not loaded yet reads it on load.
fn refresh(handle: &AppHandle, version: u64) {
    if let Some(window) = handle.get_webview_window(SETUP)
        && window
            .eval(format!(
                "window.chelaSetupRefresh&&window.chelaSetupRefresh({version})"
            ))
            .is_err()
    {
        stop_log::warning("chela-app: could not update the setup page\n".into());
    }
}

/// The command's own check, mirroring the capability: the `setup` window on the bundled origin.
fn authorize(label: &str, url: Option<&Url>) -> Result<(), &'static str> {
    if label == SETUP && url.is_some_and(nav::is_setup) {
        Ok(())
    } else {
        Err("not_allowed")
    }
}

fn authorized(window: &WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().ok();
    authorize(window.label(), url.as_ref()).inspect_err(|_| {
        stop_log::warning("chela-app: a setup command was refused\n".into());
    })
}

/// What `chela --version` (and the file itself) said, as a fixed key.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ChelaStatus {
    Ok,
    /// chela, but below the bridge's supported range (#431).
    TooOld,
    /// chela, but above the bridge's supported range (a future major).
    Unsupported,
    /// Runs, but does not answer like chela.
    NotChela,
    /// Missing, not a runnable file, failed or too slow.
    NotRunnable,
    /// No candidate place had a chela.
    NotFound,
}

/// The version in `chela --version` output (`chela 1.49.4+55ccc4a`), first line only.
fn parse_version(out: &str) -> Option<&str> {
    let version = out.lines().next()?.trim().strip_prefix("chela ")?;
    (!version.is_empty() && !version.contains(char::is_whitespace)).then_some(version)
}

/// How long, after a SIGKILL, the final reap may take before it is handed to a detached thread.
const REAP_GRACE: Duration = Duration::from_millis(500);

/// Runs `<path> --version` with no environment, no input and stderr discarded. The whole check,
/// the exit, the read of its output and the final reap alike, is bounded by `wait` (plus
/// [`REAP_GRACE`] after a kill): stdout is read on its own thread, so a child that leaves a
/// background process holding the pipe open cannot hang the caller. On Unix the child leads its
/// own process group, and on timeout that group (only processes this check started) is killed.
/// `None`: it could not run, failed, or took too long.
///
/// The child's exit is observed without reaping it (`waitid` with `WNOWAIT`, see [`peek_exit`]):
/// until this function reaps, an exited leader stays a zombie, so its pid (the group id) cannot be
/// reused and [`kill_group`] can never signal an unrelated group. The child is reaped only on the
/// success path (exit seen and output read) or after the kill on the timeout path; if the kill's
/// reap does not finish within the grace, a detached thread finishes it so nothing leaks.
///
/// This relies on this function being the only reaper of its child, and on SIGCHLD not being
/// `SIG_IGN` / `SA_NOCLDWAIT` (either would auto-reap). When `waitid` can no longer see the child
/// (`ECHILD` or any other error) the pid is no longer provably ours, so the result is `None` and
/// nothing is signalled: neither the group nor the child. Signals go out only after our own
/// `waitid` saw the child running or exited-but-unreaped.
fn version_output(path: &Path, wait: Duration) -> Option<String> {
    version_output_with(path, wait, |_| {})
}

/// [`version_output`] with a seam: `before_cleanup` gets the child's pid right before the timeout
/// path signals the group (tests use it to prove the leader is still unreaped there).
fn version_output_with(
    path: &Path,
    wait: Duration,
    before_cleanup: impl FnOnce(u32),
) -> Option<String> {
    cli_output_with(
        path,
        &["--version"],
        CliEnv::Clear,
        VERSION_BYTES,
        wait,
        before_cleanup,
    )
    .and_then(|out| String::from_utf8(out).ok())
}

/// Whether a chela child sees this app's environment. `--version` needs none; a command that
/// reads chela's own settings (`mcp list`) needs `HOME` / `CHELA_HOME`, as the task's chela does.
#[derive(Clone, Copy)]
pub(crate) enum CliEnv {
    Clear,
    Inherit,
}

/// Runs `path args...` (no stdin, stderr dropped, own process group, killed past `wait`) and
/// returns its stdout, at most `limit` bytes, only for a clean exit. The one place chela's CLI is
/// run for the app; a caller that handles secret-bearing output must drop the buffer at once.
pub(crate) fn cli_output(
    path: &Path,
    args: &[&str],
    env: CliEnv,
    limit: u64,
    wait: Duration,
) -> Option<Vec<u8>> {
    cli_output_with(path, args, env, limit, wait, |_| {})
}

fn cli_output_with(
    path: &Path,
    args: &[&str],
    env: CliEnv,
    limit: u64,
    wait: Duration,
    before_cleanup: impl FnOnce(u32),
) -> Option<Vec<u8>> {
    let mut command = Command::new(path);
    command.args(args);
    if matches!(env, CliEnv::Clear) {
        command.env_clear();
    }
    command
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut tries = 0;
    let mut child = loop {
        match command.spawn() {
            Ok(child) => break child,
            // ETXTBSY: the file is still open for writing somewhere (an update in progress).
            Err(e) if e.raw_os_error() == Some(26) && cfg!(unix) && tries < 5 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return None,
        }
    };
    let deadline = Instant::now() + wait;
    let (tx, rx) = std::sync::mpsc::channel();
    if let Some(stdout) = child.stdout.take() {
        // Ends when the pipe closes or after `VERSION_BYTES`; never waited on past the deadline.
        std::thread::spawn(move || {
            let mut out = Vec::new();
            let read = stdout.take(limit).read_to_end(&mut out);
            let _ = tx.send(read.ok().map(|_| out));
        });
    } else {
        drop(tx);
    }
    let mut exited: Option<bool> = None;
    let mut output: Option<Option<Vec<u8>>> = None;
    loop {
        // Re-checked every pass, even once exited: if the zombie is reaped behind our back the
        // pid is no longer ours (`Lost`).
        match peek_exit(&mut child) {
            Peek::Exited(success) => exited = Some(success),
            Peek::Running => {}
            Peek::Lost => {
                // Not provably ours any more: signal nothing, block on nothing.
                let _ = child.try_wait();
                return None;
            }
        }
        if output.is_none() {
            match rx.try_recv() {
                Ok(read) => output = Some(read),
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
                Err(std::sync::mpsc::TryRecvError::Disconnected) => output = Some(None),
            }
        }
        if let (Some(success), true) = (exited, output.is_some()) {
            // Exit seen and output in: reap now (the zombie is already waiting, so this is instant).
            let _ = child.wait();
            // Moved out, not copied: the caller owns the only buffer.
            let out = output.take().flatten()?;
            return success.then_some(out);
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    // Timed out (or could not be observed). The child has not been reaped by us, so even if it
    // already exited it is a zombie and its pid is still the id of its group: the group id cannot
    // have been reused, and a member still holding the pipe keeps the group alive besides.
    before_cleanup(child.id());
    kill_group(&child);
    let _ = child.kill();
    reap_bounded(child);
    None
}

/// Reaps `child` after a kill without blocking the caller past [`REAP_GRACE`]: polls briefly, and
/// if it is still not reaped hands it to a detached thread whose `wait` ends the zombie.
fn reap_bounded(mut child: std::process::Child) {
    let until = Instant::now() + REAP_GRACE;
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => {}
        }
        if Instant::now() >= until {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    std::thread::spawn(move || {
        let _ = child.wait();
    });
}

/// What [`peek_exit`] saw.
enum Peek {
    Running,
    /// Exited; `true` for a clean exit with status 0.
    Exited(bool),
    /// `waitid` cannot see the child (`ECHILD`, or any error but `EINTR`): someone else reaped it,
    /// so its pid may be recycled and must not be signalled.
    Lost,
}

/// Whether the child has exited, WITHOUT reaping it (`waitid(P_PID, .., WEXITED | WNOHANG |
/// WNOWAIT)`): an exited child stays a zombie, which keeps its pid (our process group id) from
/// being reused until the caller reaps it.
#[cfg(unix)]
#[allow(clippy::needless_pass_by_ref_mut)] // same signature as the fallback below
fn peek_exit(child: &mut std::process::Child) -> Peek {
    let pid: libc::id_t = child.id();
    // SAFETY: an all-zero siginfo_t is a valid value; waitid only writes into it, for our own
    // child, and does not reap it (WNOWAIT).
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::waitid(
            libc::P_PID,
            pid,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    if rc != 0 {
        return match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::EINTR) => Peek::Running,
            _ => Peek::Lost,
        };
    }
    // SAFETY: the accessors only read fields of the siginfo we hold.
    let (si_pid, si_status) = unsafe { (info.si_pid(), info.si_status()) };
    if si_pid == 0 {
        return Peek::Running; // WNOHANG and nothing to report yet
    }
    Peek::Exited(info.si_code == libc::CLD_EXITED && si_status == 0)
}

/// Non-Unix: no non-reaping probe here; `try_wait` reaps, which is the old behaviour (there is no
/// process group to kill on those targets anyway).
#[cfg(not(unix))]
fn peek_exit(child: &mut std::process::Child) -> Peek {
    match child.try_wait() {
        Ok(Some(status)) => Peek::Exited(status.success()),
        Ok(None) => Peek::Running,
        Err(_) => Peek::Lost,
    }
}

/// SIGKILL to the process group the child leads (`process_group(0)`): the child and anything it
/// left running. Never a pattern; only the group this check created. Callers must not have reaped
/// the child (see [`version_output`]), so the id is still ours.
#[cfg(unix)]
fn kill_group(child: &std::process::Child) {
    let Ok(pgid) = libc::pid_t::try_from(child.id()) else {
        return;
    };
    if pgid > 1 {
        // SAFETY: plain syscall with a negative pid naming our own child's process group.
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    }
}

#[cfg(not(unix))]
fn kill_group(_child: &std::process::Child) {}

fn runnable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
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

/// Checks a chela path: an absolute UTF-8 path to a runnable file whose `--version` is inside
/// the bridge's supported range.
pub(crate) fn check_chela(path: &Path, wait: Duration) -> ChelaStatus {
    inspect_chela(path, wait).0
}

/// [`check_chela`], plus the version for the page when it is a short semver of a chela that runs
/// (`Ok`, `TooOld`, `Unsupported`). The version is for the screen only: it is never logged (#21).
pub(crate) fn inspect_chela(path: &Path, wait: Duration) -> (ChelaStatus, Option<String>) {
    if !path.is_absolute() || path.to_str().is_none() || !runnable_file(path) {
        return (ChelaStatus::NotRunnable, None);
    }
    let Some(out) = version_output(path, wait) else {
        return (ChelaStatus::NotRunnable, None);
    };
    let Some(version) = parse_version(&out) else {
        return (ChelaStatus::NotChela, None);
    };
    let status = if wire::supported_version(version) {
        ChelaStatus::Ok
    } else if wire::older_than_supported(version) {
        ChelaStatus::TooOld
    } else {
        ChelaStatus::Unsupported
    };
    (status, wire::display_version(version).map(str::to_owned))
}

/// The fixed places chela is looked for, in order. No `PATH` search, no login shell (it would run
/// the person's dotfiles).
pub(crate) fn candidates(home: Option<&Path>) -> Vec<PathBuf> {
    if !cfg!(unix) {
        return Vec::new();
    }
    let mut out = Vec::new();
    if let Some(home) = home.filter(|h| h.is_absolute()) {
        out.push(home.join(".local/bin/chela"));
        // Where `cargo install` puts it (the install guide, #431).
        out.push(home.join(".cargo/bin/chela"));
    }
    out.push(PathBuf::from("/opt/homebrew/bin/chela"));
    out.push(PathBuf::from("/usr/local/bin/chela"));
    out
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Found {
    path: Option<String>,
    status: ChelaStatus,
    /// The version `chela --version` printed, when it is a short semver (for the screen only).
    version: Option<String>,
}

/// The first place whose chela checks out; else the first existing file with its problem; else
/// `NotFound`. `known` (the saved path, if any) is tried first.
fn find(known: Option<PathBuf>, places: Vec<PathBuf>, wait: Duration) -> Found {
    let mut first_bad = None;
    for place in known.into_iter().chain(places) {
        if fs::metadata(&place).is_err() {
            continue;
        }
        let (status, version) = inspect_chela(&place, wait);
        let path = place.to_str().map(str::to_owned);
        if status == ChelaStatus::Ok && path.is_some() {
            return Found {
                path,
                status,
                version,
            };
        }
        if first_bad.is_none() && path.is_some() {
            first_bad = Some(Found {
                path,
                status,
                version,
            });
        }
    }
    first_bad.unwrap_or(Found {
        path: None,
        status: ChelaStatus::NotFound,
        version: None,
    })
}

fn config_dir(handle: &AppHandle) -> Option<PathBuf> {
    handle
        .path()
        .app_config_dir()
        .ok()
        .filter(|d| d.is_absolute())
}

/// The saved app Theme, read like `setup_status` reads it (nothing saved or unreadable: `None`).
pub(crate) fn saved_theme(handle: &AppHandle) -> Option<Theme> {
    config_dir(handle)
        .and_then(|d| PreferencesStore::in_dir(&d).load().ok().flatten())
        .and_then(|r| r.theme)
}

/// The saved record, when it still loads (its paths are not probed here).
fn saved(dir: Option<&Path>) -> Option<Settings> {
    let store = SettingsStore::new(dir?.join("config.json")).ok()?;
    store.load().ok().flatten()
}

#[derive(Debug, Serialize)]
pub(crate) struct Status {
    /// The backend version of this state: the page applies only a newer one.
    version: u64,
    /// The form session: a new problem is a new session.
    session: u64,
    /// The last fixed code delivered (`failed:<reason>[+stop_unconfirmed]`), if any.
    code: Option<String>,
    /// `starting`, `setup` (the form), `failed` or `saved` (saved after a failure: reopen).
    mode: &'static str,
    need: Option<Need>,
    failure: Option<Failure>,
    /// `failed` only: the settings form may be opened (the launch read `config.json`).
    editable: bool,
    /// The saved UI language (`en`/`th`/`ja`/`zh-Hans`). The page applies any offered language.
    language: Option<&'static str>,
    /// The saved app Theme (`dark`/`light`/`system`); `None` (nothing saved) = follow the OS (#387).
    theme: Option<&'static str>,
    /// A sign-in failure's options (the configured chela path and fixed words only).
    sign_in: Option<SignInHelp>,
    /// Offered model ids: the fixed list, plus the saved one first when it is not in it.
    models: Vec<String>,
    /// Saved values to start from (paths and a checked model id only).
    model: Option<String>,
    working_directory: Option<String>,
    /// The planned default, `~/chela`: offered as a choice, created only if saved with it.
    suggested_folder: Option<String>,
    /// Whether that folder already exists (else saving with it creates it).
    suggested_folder_exists: bool,
    /// chela is kept to the work folder on this platform (`folder_confined`), so the page may
    /// say it writes only there.
    folder_confined: bool,
}

/// Whether tasks started by this build run under a filesystem sandbox: the same decision the
/// bridge makes when it starts chela (`wire::DEFAULT_SANDBOX`, macOS only today; Linux and Windows
/// pass none). The setup page promises folder-only writes only when this is true.
pub(crate) const fn folder_confined() -> bool {
    wire::folder_confined()
}

/// The suggested work folder: `chela` in the home folder.
pub(crate) fn suggested_folder(home: Option<&Path>) -> Option<PathBuf> {
    home.filter(|h| h.is_absolute()).map(|h| h.join("chela"))
}

fn status_from(
    mode: Mode,
    record: Option<&Settings>,
    language: Option<Language>,
    suggested: Option<&Path>,
) -> Status {
    let (mode, need, failure, editable) = match mode {
        Mode::Needed(need) | Mode::Saving(Prev::Needed(need)) => ("setup", Some(need), None, true),
        Mode::Failed(failure, editable) => ("failed", None, Some(failure), editable),
        Mode::Saving(Prev::Failed(failure)) => ("failed", None, Some(failure), true),
        Mode::Idle => ("starting", None, None, false),
        Mode::Saved(failure) => ("saved", None, Some(failure), false),
    };
    let saved_model = record
        .map(|r| r.model.clone())
        .filter(|m| models::check(m).is_ok());
    let mut offered: Vec<String> = MODELS.iter().map(|m| (*m).to_owned()).collect();
    if let Some(m) = &saved_model
        && !offered.contains(m)
    {
        offered.insert(0, m.clone());
    }
    let working_directory = record
        .and_then(|r| r.working_directory.to_str().map(str::to_owned))
        .filter(|_| record.is_some_and(|r| r.working_directory.is_dir()));
    Status {
        version: 0,
        session: 0,
        code: None,
        mode,
        need,
        failure,
        editable,
        sign_in: None,
        language: language.map(|l| match l {
            Language::En => "en",
            Language::Th => "th",
            Language::Ja => "ja",
            Language::ZhHans => "zh-Hans",
        }),
        theme: None,
        models: offered,
        model: saved_model,
        working_directory,
        suggested_folder: suggested.and_then(|p| p.to_str()).map(str::to_owned),
        suggested_folder_exists: suggested.is_some_and(Path::is_dir),
        folder_confined: folder_confined(),
    }
}

/// What the page may do now, plus the saved values to start from. Always answers.
#[tauri::command]
pub(crate) fn setup_status(window: WebviewWindow) -> Result<Status, &'static str> {
    authorized(&window)?;
    Ok(current_status(window.app_handle()))
}

/// The page-visible state now, with its version. The offers it makes come first, so the
/// version read last covers them.
fn current_status(handle: &AppHandle) -> Status {
    let gate = handle.state::<Gate>();
    let mode = gate.snapshot().mode;
    let dir = config_dir(handle);
    let record = if matches!(mode, Mode::Idle) {
        None
    } else {
        saved(dir.as_deref())
    };
    let suggested = suggested_folder(home(handle).as_deref());
    // The saved values and the suggestion are paths the backend produced (AC2.6).
    if let Some(record) = &record {
        gate.offer_executable(&record.executable);
        gate.offer_folder(&record.working_directory);
    }
    if let Some(folder) = &suggested {
        gate.offer_folder(folder);
    }
    let prefs = dir.and_then(|d| PreferencesStore::in_dir(&d).load().ok().flatten());
    let language = prefs.as_ref().and_then(|r| r.language);
    Status {
        theme: theme_tag(prefs.as_ref().and_then(|r| r.theme)),
        ..status_at(
            &gate.snapshot(),
            record.as_ref(),
            language,
            suggested.as_deref(),
        )
    }
}

/// The page's tag for a saved Theme. Nothing saved stays `None` (the page follows the OS), which is
/// also what Chat does with nothing saved (it follows the OS, like System), so the first run does
/// not change palette at the handoff (#387).
fn theme_tag(theme: Option<Theme>) -> Option<&'static str> {
    theme.map(|t| match t {
        Theme::Dark => "dark",
        Theme::Light => "light",
        Theme::System => "system",
    })
}

/// [`status_from`] for a snapshot: its mode, version, session and code.
fn status_at(
    snapshot: &Snapshot,
    record: Option<&Settings>,
    language: Option<Language>,
    suggested: Option<&Path>,
) -> Status {
    Status {
        version: snapshot.version,
        session: snapshot.session,
        code: snapshot.code.clone(),
        sign_in: match snapshot.mode {
            Mode::Failed(..) | Mode::Saving(Prev::Failed(_)) => snapshot.sign_in.clone(),
            _ => None,
        },
        ..status_from(snapshot.mode, record, language, suggested)
    }
}

/// What a save answers: what happens next, and the state it left (with its version).
#[derive(Debug, Serialize)]
pub(crate) struct SaveReply {
    /// `starting` (the app starts now), `reopen` (saved after a failure) or `superseded` (a
    /// newer problem replaced the form; `status` shows it).
    next: &'static str,
    status: Status,
}

/// A refused save: a fixed key, and the state it left (absent when not authorized).
#[derive(Debug, Serialize)]
pub(crate) struct SaveError {
    error: &'static str,
    status: Option<Box<Status>>,
}

fn form_window(window: &WebviewWindow) -> Result<(), &'static str> {
    authorized(window)?;
    if window.app_handle().state::<Gate>().form_open() {
        Ok(())
    } else {
        Err("busy")
    }
}

fn home(handle: &AppHandle) -> Option<PathBuf> {
    handle.path().home_dir().ok().filter(|h| h.is_absolute())
}

/// The order a re-check looks in: the path the form shows now (only when the backend offered it:
/// a path the page made up is not tried), then the saved one, then the fixed places. A chela the
/// person chose that was updated in place is therefore found again, not swapped for another install.
fn search_order(
    current: Option<PathBuf>,
    saved: Option<PathBuf>,
    places: Vec<PathBuf>,
) -> (Option<PathBuf>, Vec<PathBuf>) {
    match current {
        Some(current) => (Some(current), saved.into_iter().chain(places).collect()),
        None => (saved, places),
    }
}

/// Looks for chela: the path now shown (if the backend offered it), then the saved path, then the
/// fixed places.
#[tauri::command]
pub(crate) async fn setup_find_chela(
    window: WebviewWindow,
    current: Option<String>,
) -> Result<Found, &'static str> {
    form_window(&window)?;
    let handle = window.app_handle().clone();
    let current = current
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && handle.state::<Gate>().has_offered_executable(p));
    let (known, places) = search_order(
        current,
        saved(config_dir(&handle).as_deref()).map(|r| r.executable),
        candidates(home(&handle).as_deref()),
    );
    let found = tauri::async_runtime::spawn_blocking(move || find(known, places, VERSION_WAIT))
        .await
        .map_err(|_| "failed")?;
    if let Some(path) = &found.path {
        handle.state::<Gate>().offer_executable(Path::new(path));
    }
    Ok(found)
}

/// The person chooses chela themselves; the choice is checked like a found one. `None`: cancelled.
/// `Err(picker::COOLING / BUSY)`: not opened (#242); the page keeps the button disabled meanwhile.
#[tauri::command]
pub(crate) async fn setup_pick_chela(window: WebviewWindow) -> Result<Option<Found>, &'static str> {
    form_window(&window)?;
    let handle = window.app_handle().clone();
    let start = home(&handle)
        .map(|h| h.join(".local/bin"))
        .filter(|d| d.is_dir());
    let Some(path) = picker::open(window, Picker::SetupChela, Dialog::File(start)).await? else {
        return Ok(None);
    };
    handle.state::<Gate>().offer_executable(Path::new(&path));
    let found = tauri::async_runtime::spawn_blocking(move || {
        let (status, version) = inspect_chela(Path::new(&path), VERSION_WAIT);
        Found {
            path: Some(path),
            status,
            version,
        }
    })
    .await
    .map_err(|_| "failed")?;
    Ok(Some(found))
}

/// Where chela's install steps are. A compile-time literal: nothing from the page reaches `open`.
/// chela has no release binaries yet (gobikom/chela#272); replace with a download or the bundled
/// chela (#432) when it exists. The setup page shows the same address (a test pins both).
pub(crate) const INSTALL_GUIDE_URL: &str = "https://github.com/gobikom/chela#install";

/// The program that opens a link in the default browser, where there is one.
fn opener() -> Option<&'static str> {
    if cfg!(target_os = "macos") {
        Some("/usr/bin/open")
    } else if cfg!(target_os = "linux") {
        Some("/usr/bin/xdg-open")
    } else {
        None
    }
}

/// Opens [`INSTALL_GUIDE_URL`] in the default browser. The page sends nothing.
#[tauri::command]
pub(crate) async fn setup_open_install_guide(window: WebviewWindow) -> Result<(), &'static str> {
    form_window(&window)?;
    let Some(program) = opener() else {
        return Err("unsupported");
    };
    let opened = tauri::async_runtime::spawn_blocking(move || {
        std::process::Command::new(program)
            .arg(INSTALL_GUIDE_URL)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    })
    .await
    .unwrap_or(false);
    if opened {
        Ok(())
    } else {
        stop_log::warning("chela-app: the install guide could not be opened\n".into());
        Err("open_failed")
    }
}

/// The work folder picker. `None`: cancelled.
#[tauri::command]
pub(crate) async fn setup_pick_folder(
    window: WebviewWindow,
) -> Result<Option<String>, &'static str> {
    form_window(&window)?;
    let handle = window.app_handle().clone();
    let picked = picker::open(window, Picker::SetupFolder, Dialog::Folder(None)).await?;
    if let Some(path) = &picked {
        handle.state::<Gate>().offer_folder(Path::new(path));
    }
    Ok(picked)
}

/// The three strings and an optional language the page sends. Unknown fields are refused. The
/// language is only the person's pick in the Setup menu: it is never written to `config.json`
/// (`build` ignores it) and goes to Chat in memory only (#430 D).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SaveRequest {
    executable: String,
    working_directory: String,
    model: String,
    #[serde(default, deserialize_with = "closed_language")]
    language: Option<Language>,
}

/// The offered languages only. Every failure, a non-string included, is the same fixed text:
/// serde's own type errors would carry the supplied value (rule #21). `null` is "no pick".
fn closed_language<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<Option<Language>, D::Error> {
    use serde_json::Value;
    match Value::deserialize(input).map_err(|_| serde::de::Error::custom("invalid language"))? {
        Value::Null => Ok(None),
        Value::String(tag) => match tag.as_str() {
            "en" => Ok(Some(Language::En)),
            "th" => Ok(Some(Language::Th)),
            "ja" => Ok(Some(Language::Ja)),
            "zh-Hans" => Ok(Some(Language::ZhHans)),
            _ => Err(serde::de::Error::custom("invalid language")),
        },
        _ => Err(serde::de::Error::custom("invalid language")),
    }
}

/// What the checks may use: the home folder (refused as a work folder), the saved record, the
/// paths offered in this form session and the suggested folder (which a save may create).
struct Context<'a> {
    home: Option<&'a Path>,
    saved: Option<&'a Settings>,
    offered: &'a Offered,
    suggested: Option<&'a Path>,
    wait: Duration,
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// Checks the request like `Settings::validate` and more: both paths were offered by the
/// backend in this session (AC2.6), an offered model (or the saved one), a work folder that is
/// neither the home folder nor the root and that the bridge's folder policy allows, and a chela that passes the version rule. Only then is
/// the suggested `~/chela` created, if it was chosen and is missing. Extra `models` of a saved
/// record that still loads are kept.
fn build(req: SaveRequest, ctx: &Context) -> Result<Settings, &'static str> {
    let saved_model = ctx.saved.map(|s| s.model.as_str());
    if !(MODELS.contains(&req.model.as_str()) || saved_model == Some(req.model.as_str()))
        || models::check(&req.model).is_err()
    {
        return Err("model_invalid");
    }
    let executable = PathBuf::from(req.executable);
    let working_directory = PathBuf::from(req.working_directory);
    if !ctx.offered.has_executable(&executable) || !ctx.offered.has_folder(&working_directory) {
        return Err("not_offered");
    }
    if !working_directory.is_absolute() {
        return Err("folder_invalid");
    }
    let create = ctx.suggested == Some(working_directory.as_path())
        && fs::symlink_metadata(&working_directory)
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
    if !create && !working_directory.is_dir() {
        return Err("folder_invalid");
    }
    // The root as written, or anything that resolves to it (a symlink to `/`, `/..`, ...).
    let root = working_directory.parent().is_none()
        || working_directory
            .canonicalize()
            .is_ok_and(|c| c.parent().is_none());
    if root {
        return Err("folder_root");
    }
    if ctx.home.is_some_and(|h| same_dir(&working_directory, h)) {
        return Err("folder_home");
    }
    // The bridge's own policy on the canonical folder (a missing suggestion: its parent's).
    let canonical = if create {
        working_directory
            .parent()
            .and_then(|p| p.canonicalize().ok())
            .zip(working_directory.file_name())
            .map(|(p, name)| p.join(name))
    } else {
        working_directory.canonicalize().ok()
    };
    match canonical.map(|c| folder_error(&c, create)) {
        Some(None) => {}
        Some(Some(error)) => return Err(error),
        None => return Err("folder_invalid"),
    }
    match check_chela(&executable, ctx.wait) {
        ChelaStatus::Ok => {}
        ChelaStatus::TooOld => return Err("chela_too_old"),
        ChelaStatus::Unsupported => return Err("chela_unsupported"),
        ChelaStatus::NotChela => return Err("chela_not_chela"),
        ChelaStatus::NotRunnable | ChelaStatus::NotFound => return Err("chela_not_runnable"),
    }
    if create {
        // Not recursive: only the one suggested folder inside the existing home folder. Closed
        // to group and other writes whatever the umask, so the launch's ownership rule accepts
        // it (#196).
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o755);
        builder
            .create(&working_directory)
            .map_err(|_| "folder_invalid")?;
    }
    let settings = Settings {
        executable,
        working_directory,
        model: req.model,
        models: ctx.saved.map(|s| s.models.clone()).unwrap_or_default(),
    };
    settings.validate().map_err(|e| {
        use crate::settings::SettingsError as E;
        match e {
            E::InvalidWorkingDirectory => "folder_invalid",
            E::InvalidModel | E::InvalidModels => "model_invalid",
            _ => "chela_not_runnable",
        }
    })?;
    Ok(settings)
}

/// Creates the app config folder owner-only (and narrows an existing one), then saves
/// `config.json` in it through `SettingsStore::save` (staged `0600`, synced, renamed).
fn write_config(dir: &Path, settings: &Settings) -> Result<(), &'static str> {
    if !dir.is_absolute() {
        return Err("save_failed");
    }
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir).map_err(|_| "save_failed")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|_| "save_failed")?;
    }
    let store = SettingsStore::new(dir.join("config.json")).map_err(|_| "save_failed")?;
    store.save(settings).map_err(|e| {
        stop_log::warning(format!(
            "chela-app: setup could not save the settings ({e:?})\n"
        ));
        "save_failed"
    })
}

/// A failed save (refused, timed out, panicked) returns the gate from `Saving` to where it was,
/// so the form can try again; a success leaves it to the caller's next state.
/// A failed save goes back to the form it began in, unless a newer session replaced it
/// (`superseded`: the page keeps what it shows now).
fn settle(
    gate: &Gate,
    session: u64,
    prev: Prev,
    written: Result<(), &'static str>,
) -> Result<(), &'static str> {
    match written {
        Ok(()) => Ok(()),
        Err(e) if gate.finish(session, prev.mode()) => Err(e),
        Err(_) => Err(SUPERSEDED),
    }
}

/// A save reply from an older form session: the page ignores it.
const SUPERSEDED: &str = "superseded";

/// Checks and writes `config.json`. `starting`: the launch had stopped on its settings, so the
/// app starts now. `reopen`: chela had already failed this run, so the person reopens the app.
#[tauri::command]
pub(crate) async fn setup_save(
    window: WebviewWindow,
    request: SaveRequest,
) -> Result<SaveReply, SaveError> {
    authorized(&window).map_err(|error| SaveError {
        error,
        status: None,
    })?;
    let language = request.language;
    let handle = window.app_handle().clone();
    let refused = |error: &'static str| SaveError {
        error,
        status: Some(Box::new(current_status(&handle))),
    };
    let (prev, offered, session) = handle.state::<Gate>().begin_save().map_err(refused)?;
    let target = handle.clone();
    let written = tauri::async_runtime::spawn_blocking(move || {
        let dir = config_dir(&target).ok_or("save_failed")?;
        let saved = saved(Some(&dir));
        let home = home(&target);
        let suggested = suggested_folder(home.as_deref());
        let ctx = Context {
            home: home.as_deref(),
            saved: saved.as_ref(),
            offered: &offered,
            suggested: suggested.as_deref(),
            wait: VERSION_WAIT,
        };
        let settings = build(request, &ctx)?;
        write_config(&dir, &settings)
    })
    .await
    .unwrap_or(Err("save_failed"));
    let gate = handle.state::<Gate>();
    settle(&gate, session, prev, written).map_err(refused)?;
    let next = match prev {
        Prev::Needed(_) => Mode::Idle,
        Prev::Failed(failure) => Mode::Saved(failure),
    };
    if !gate.finish(session, next) {
        return Ok(SaveReply {
            next: SUPERSEDED,
            status: current_status(&handle),
        });
    }
    // The reply's state is read before the start is queued: everything the start changes
    // later carries a newer version.
    let status = current_status(&handle);
    match prev {
        Prev::Needed(_) => {
            // In memory only, before the start is queued: a first run seeds Chat's language.
            run::managed(&handle).carry_language(language);
            let target = handle.clone();
            if handle
                .run_on_main_thread(move || run::start_bridge(target))
                .is_err()
            {
                stop_log::warning("chela-app: the app loop ended before the saved start\n".into());
            }
            Ok(SaveReply {
                next: "starting",
                status,
            })
        }
        Prev::Failed(_) => Ok(SaveReply {
            next: "reopen",
            status,
        }),
    }
}

#[cfg(test)]
#[path = "setup_cmd/tests.rs"]
mod tests;
