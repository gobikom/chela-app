//! The Connectors page (Customize > Connectors): list, add, replace, enable, disable, check and remove
//! connectors by running `chela mcp ...`. One chat-window app command, `connectors`, with the same gate as
//! `save_chat` (`picker::authorize`: window `chat`, the granted bridge origin).
//!
//! Trust boundary and invariants (rule #21):
//! - The page sends a closed [`Request`] (unknown fields and unknown actions fail to decode). Every value is
//!   checked again here ([`build_add`], [`valid_name`]) before any process starts.
//! - chela runs with an argument vector, no shell, a bounded wait and the same executable and environment
//!   (so the same `CHELA_HOME`) as a task ([`run`]).
//! - A token or settings file is chosen with the native dialog. Its PATH stays in this process (a session-only
//!   table of at most [`KEPT_MAX`] entries) and is passed to chela as one argv item. The app canonicalizes
//!   the selection (following links) and checks the resolved path. On Linux, it opens that path once on
//!   the blocking pool before recording the pick, with `O_PATH | O_NOFOLLOW` (`O_NOFOLLOW` covers only
//!   the last component), and keeps the validated metadata handle to pin the inode. The app never
//!   opens the file for content access and does not read, store or log its contents.
//!   The page gets an id and the file name, for display inside `<bdi>` only.
//! - Scope cap (owner decision 2026-12-22, option A): the app only ADDS Program connectors. It never makes chela start a
//!   program afterwards: check (`mcp test`), enable and disable are refused here for any entry whose list row is a Program, and
//!   fail closed (no chela call) when the list cannot be read, is over its cap, or has no matching row ([`named`]). The person
//!   runs `chela mcp test|enable <name>` in a terminal for those.
//! - Two commands, two permissions: `connectors` never registers a program; `connectors_exec` is the only way to add a
//!   Program connector. It needs a NATIVE approval ([`Approver`], a system dialog from Rust, never the WebView) that shows the
//!   full absolute executable path and every option untruncated; text too long to show is refused ([`Reply::TooLong`]),
//!   never cut, and any dialog failure counts as "no".
//! - Secrets: a web address may not hold a user name, password, query or fragment, and a token file needs https
//!   ([`url_ok`], [`build_add`]). Program options are a user-typed program contract: the form tells the person to keep
//!   passwords and keys in an environment file (`--env-file`); options are held only in form state until submit, are
//!   never stored, echoed back, listed or logged here (the list gives no arguments and the log lines carry no text).
//! - The page gets a closed [`Reply`]. chela's stderr is never read; its stdout is parsed into the closed
//!   rows below and discarded. Errors are fixed outcomes chosen by exit code only. Logs carry only the
//!   subcommand and the exit code.
use crate::picker::{self, Dialog, Picker};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

pub(crate) mod run;

/// The fixed error when the request was refused (never a path or a system message).
pub(crate) const FAILED: &str = "connectors_failed";
const NAME_MAX: usize = 64;
const URL_MAX: usize = 2048;
const COMMAND_MAX: usize = 1024;
const ARG_MAX: usize = 1024;
const ARGS_MAX: usize = 32;
const LIST_MAX: usize = 200;
const TIMEOUT_MAX: u32 = 86_400;
const TEXT_MAX: usize = 256;
/// How many picked files are remembered; the oldest is dropped first.
pub(crate) const KEPT_MAX: usize = 8;
/// The longest file name sent to the page.
const SHOWN_MAX: usize = 120;

const LIST_WAIT: Duration = Duration::from_secs(10);
const EDIT_WAIT: Duration = Duration::from_secs(15);
/// chela's own probe is capped at 30 s; this leaves room for its start and stop.
const TEST_WAIT: Duration = Duration::from_secs(45);

/// chela's name rule: 1 to 64 ASCII letters, digits, `_` or `-`.
pub(crate) fn valid_name(name: &str) -> bool {
    (1..=NAME_MAX).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Which file the dialog is for.
#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FilePurpose {
    Token,
    Env,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Transport {
    Web,
    Program,
}

/// What the Add form sends. File fields are ids from [`Reply::Picked`], never paths.
#[derive(Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct AddRequest {
    pub name: String,
    pub transport: Transport,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    /// The Add session (from `Begin`) the file ids belong to.
    #[serde(default)]
    pub session: u32,
    #[serde(default)]
    pub token_file: Option<u32>,
    #[serde(default)]
    pub env_file: Option<u32>,
    #[serde(default)]
    pub autoload: Option<bool>,
    #[serde(default)]
    pub timeout_secs: Option<u32>,
    #[serde(default)]
    pub replace: bool,
}

#[derive(Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    List {},
    /// Starts an Add session: older picks stop working. Answered with [`Reply::Session`].
    Begin {},
    PickFile {
        purpose: FilePurpose,
        session: u32,
    },
    /// Forgets one picked file (Clear).
    Release {
        id: u32,
    },
    /// Ends THIS Add session and forgets its picks. A stale one (an older session) does nothing.
    Forget {
        session: u32,
    },
    Add(AddRequest),
    Enable {
        name: String,
    },
    Disable {
        name: String,
    },
    Test {
        name: String,
    },
    Remove {
        name: String,
    },
}

impl Request {
    /// The one request that registers a user program: add of a Program connector. Only `connectors_exec` takes it, and only
    /// `connectors` takes the rest.
    pub(crate) fn needs_exec(&self) -> bool {
        matches!(self, Request::Add(req) if req.transport == Transport::Program)
    }
}

/// chela's `mcp test` statuses.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TestStatus {
    Ok,
    Timeout,
    SpawnFailed,
    IoError,
    ProtocolError,
    NotFound,
    InvalidConfig,
}

impl TestStatus {
    fn from_chela(text: &str) -> Option<Self> {
        Some(match text {
            "ok" => Self::Ok,
            "timeout" => Self::Timeout,
            "spawn_failed" => Self::SpawnFailed,
            "io_error" => Self::IoError,
            "protocol_error" => Self::ProtocolError,
            "not_found" => Self::NotFound,
            "invalid_config" => Self::InvalidConfig,
            _ => return None,
        })
    }
}

/// One connector as the page may see it: no secret, no argument, no environment key, no full address or
/// command line. `name` is `None` for an entry chela could not name (shown without actions).
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub(crate) struct Row {
    pub name: Option<String>,
    /// `web` or `program`.
    pub transport: &'static str,
    /// The address's scheme, host and port (web) or the program's file name; never more.
    pub target: Option<String>,
    pub enabled: bool,
    /// A sign-in token is stored.
    pub token: bool,
    /// How many extra settings (environment values) are stored; only the count.
    pub env_count: usize,
    pub timeout_secs: Option<u32>,
}

/// The closed answer. Fixed words only.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub(crate) enum Reply {
    Listed {
        connectors: Vec<Row>,
    },
    /// A file was chosen: an id and its name (display only).
    Picked {
        id: u32,
        name: String,
    },
    Cancelled,
    /// An Add session was started.
    Session {
        id: u32,
    },
    Added,
    /// The name is taken and `replace` was not asked for.
    Exists,
    /// A value failed this side's check; nothing ran.
    Invalid,
    /// chela exit 2: it did not accept the details or a file's contents.
    Rejected,
    /// chela exit 1: it could not read a file it was given.
    FileProblem,
    /// chela exit 3: its settings may or may not have been written (the failure can come after the rename). The page
    /// refreshes the list before it offers a retry.
    Unconfirmed,
    /// The person did not allow the program in the native dialog; nothing ran.
    Denied,
    /// The program or its options are too long to show whole in the dialog; nothing ran.
    TooLong,
    Done,
    NotFound,
    Tested {
        status: TestStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_count: Option<u32>,
    },
    /// Another connector command is still running.
    Busy,
    /// No chela to run (the launch has not reached a chela yet).
    Unavailable,
    Failed,
}

/// Why a request value was refused by this side.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Invalid {
    Name,
    Url,
    Command,
    Args,
    Timeout,
    File,
    Combination,
}

fn text_ok(text: &str, max: usize) -> bool {
    !text.is_empty() && text.len() <= max && !text.contains('\0')
}

/// An absolute UTF-8 path to an existing regular file (the last component cannot be a link).
/// This check only stats the path; it does not open a handle.
pub(crate) fn file_ok(path: &Path) -> bool {
    file_metadata(path).is_some()
}

fn file_metadata(path: &Path) -> Option<std::fs::Metadata> {
    let text = path.to_str()?;
    if !path.is_absolute() || !text_ok(text, 4096) || text.starts_with('-') {
        return None;
    }
    std::fs::symlink_metadata(path)
        .ok()
        .filter(std::fs::Metadata::is_file)
}

/// The one address rule, mirrored by `urlIssue` in ui/src/layout/ConnectorAdd.tsx and checked against the same table
/// (ui/src/bridge/connector-url-cases.json) on both sides. Raw text first: at most [`URL_MAX`] UTF-8 BYTES, no control
/// character or space, not starting with `-`, no `?` or `#` anywhere (a query or fragment carries secrets), and no `@` in the
/// authority (user name or password); an `@` in the path is fine. Then it must parse (WHATWG) as `http` or `https` with a host.
/// A token file also needs `https` ([`is_https`]).
fn url_ok(url: &str) -> bool {
    if !text_ok(url, URL_MAX)
        || url.starts_with('-')
        || url
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\u{feff}')
        || url.contains(['?', '#'])
    {
        return false;
    }
    let after = url.split_once("://").map_or("", |(_, rest)| rest);
    let authority = after.split(['/', '\\']).next().unwrap_or("");
    if authority.contains('@') {
        return false;
    }
    url::Url::parse(url).is_ok_and(|u| {
        matches!(u.scheme(), "http" | "https")
            && u.host_str().is_some_and(|h| !h.is_empty())
            && u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none()
    })
}

/// A token is sent as a Bearer header, so a token file needs an https address.
fn is_https(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| u.scheme() == "https")
}

/// TODO(chela identity flag): a parallel chela change adds a flag that makes chela verify the picked file's identity
/// (device and inode, taken at pick time in [`Kept`]) on the descriptor it reads. Its name is not final, so no flag is passed
/// to the current chela. When it lands, set this to `Some("--...")`, add the identity to the argument vector in
/// [`build_add`], and gate on `chela --version` (`wire::supports_*`). Until then [`add`] re-checks the identity here, right
/// before the run, which narrows the window but does not close it.
#[allow(dead_code)]
const CHELA_IDENTITY_FLAG: Option<&str> = None;

/// The argument vector of `chela mcp add`, built only from checked values. `token` and `env` are the
/// resolved paths of the picked files.
pub(crate) fn build_add(
    req: &AddRequest,
    token: Option<&Path>,
    env: Option<&Path>,
) -> Result<Vec<OsString>, Invalid> {
    if !valid_name(&req.name) {
        return Err(Invalid::Name);
    }
    if req
        .timeout_secs
        .is_some_and(|n| !(1..=TIMEOUT_MAX).contains(&n))
    {
        return Err(Invalid::Timeout);
    }
    let mut argv: Vec<OsString> = vec!["mcp".into(), "add".into(), req.name.clone().into()];
    match req.transport {
        Transport::Web => {
            let url = req.url.as_deref().ok_or(Invalid::Url)?;
            if !url_ok(url) {
                return Err(Invalid::Url);
            }
            if req.command.is_some() || !req.args.is_empty() || env.is_some() {
                return Err(Invalid::Combination);
            }
            argv.extend(["--url".into(), url.into()]);
            if let Some(path) = token {
                if !is_https(url) {
                    return Err(Invalid::Combination);
                }
                if !file_ok(path) {
                    return Err(Invalid::File);
                }
                argv.extend(["--auth-token-file".into(), path.into()]);
            }
        }
        Transport::Program => {
            let command = req.command.as_deref().ok_or(Invalid::Command)?;
            if !text_ok(command, COMMAND_MAX) || command.starts_with('-') {
                return Err(Invalid::Command);
            }
            if req.url.is_some() || token.is_some() {
                return Err(Invalid::Combination);
            }
            if req.args.len() > ARGS_MAX || !req.args.iter().all(|a| text_ok(a, ARG_MAX)) {
                return Err(Invalid::Args);
            }
            argv.extend(["--command".into(), command.into()]);
            for arg in &req.args {
                argv.extend(["--arg".into(), arg.into()]);
            }
            if let Some(path) = env {
                if !file_ok(path) {
                    return Err(Invalid::File);
                }
                argv.extend(["--env-file".into(), path.into()]);
            }
        }
    }
    if let Some(on) = req.autoload {
        argv.extend([
            "--autoload".into(),
            if on { "true" } else { "false" }.into(),
        ]);
    }
    if let Some(n) = req.timeout_secs {
        argv.extend(["--timeout-secs".into(), n.to_string().into()]);
    }
    if req.replace {
        argv.push("--replace".into());
    }
    Ok(argv)
}

/// `["mcp", sub, name, "--json"]` for enable, disable and test; `["mcp", "remove", name]` for remove.
pub(crate) fn build_named(sub: &'static str, name: &str) -> Result<Vec<OsString>, Invalid> {
    if !valid_name(name) {
        return Err(Invalid::Name);
    }
    let mut argv: Vec<OsString> = vec!["mcp".into(), sub.into(), name.into()];
    if sub != "remove" {
        argv.push("--json".into());
    }
    Ok(argv)
}

fn shown(text: Option<&str>) -> Option<String> {
    let text = text?;
    (text_ok(text, TEXT_MAX) && !text.chars().any(|c| c.is_control() || c.is_whitespace()))
        .then(|| text.to_owned())
}

/// chela's `mcp list --json` into closed rows. `None`: not the expected shape.
pub(crate) fn parse_list(stdout: &[u8]) -> Option<Vec<Row>> {
    let value: Value = serde_json::from_slice(stdout).ok()?;
    let servers = value.get("servers")?.as_array()?;
    if servers.len() > LIST_MAX {
        return None;
    }
    servers
        .iter()
        .map(|row| {
            let transport = match row.get("transport")?.as_str()? {
                "http" => "web",
                "stdio" => "program",
                _ => return None,
            };
            let name = row
                .get("name")
                .and_then(Value::as_str)
                .filter(|n| valid_name(n))
                .map(str::to_owned);
            let valid = row.get("valid").and_then(Value::as_bool) == Some(true);
            let env_keys = row
                .get("env_keys")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let invalid_env = row
                .get("invalid_env_keys")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            Some(Row {
                name: if valid { name } else { None },
                transport,
                target: shown(row.get("target").and_then(Value::as_str)),
                enabled: row.get("enabled")?.as_bool()?,
                token: row.get("auth_token")?.as_bool()?,
                env_count: env_keys + usize::try_from(invalid_env.min(9999)).unwrap_or(0),
                timeout_secs: row
                    .get("timeout_secs")
                    .and_then(Value::as_u64)
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|n| (1..=TIMEOUT_MAX).contains(n)),
            })
        })
        .collect()
}

/// chela's `mcp test --json` into a status and a tool count. `None`: not the expected shape.
pub(crate) fn parse_test(stdout: &[u8]) -> Option<(TestStatus, Option<u32>)> {
    let value: Value = serde_json::from_slice(stdout).ok()?;
    let status = TestStatus::from_chela(value.get("status")?.as_str()?)?;
    let count = value
        .get("tool_count")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n.min(9999)).ok());
    Some((status, count))
}

/// The fixed log line for one run: the subcommand and the exit code only, never an argument, name, address or path (rule #21).
fn log_line(sub: &'static str, ran: &run::Ran) -> Option<String> {
    let ending = match ran {
        run::Ran::Exited { code: Some(0), .. } => return None,
        run::Ran::Exited {
            code: Some(code), ..
        } => format!("exit={code}"),
        run::Ran::Exited { code: None, .. } => "exit=signal".to_owned(),
        run::Ran::TimedOut => "timeout".to_owned(),
        run::Ran::NotRun => "not-run".to_owned(),
    };
    Some(format!("chela-app: mcp {sub} {ending}\n"))
}

fn exec(
    exe: &Path,
    sub: &'static str,
    argv: &[OsString],
    wait: Duration,
    cancel: &run::Cancel,
) -> run::Ran {
    let ran = run::run(exe, argv, wait, cancel);
    if let Some(line) = log_line(sub, &ran) {
        crate::stop_log::warning(line);
    }
    ran
}

fn list_rows(exe: &Path, cancel: &run::Cancel) -> Option<Vec<Row>> {
    let argv: Vec<OsString> = vec!["mcp".into(), "list".into(), "--json".into()];
    match exec(exe, "list", &argv, LIST_WAIT, cancel) {
        run::Ran::Exited {
            code: Some(0),
            stdout,
        } => parse_list(&stdout),
        _ => None,
    }
}

/// The device and inode, with the final path component not followed.
#[cfg(unix)]
fn identity_of(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::symlink_metadata(path)
        .ok()
        .map(|m| (m.dev(), m.ino()))
}

#[cfg(not(unix))]
fn identity_of(_: &Path) -> Option<(u64, u64)> {
    None
}

#[cfg(target_os = "linux")]
fn pin_file(path: &Path, checked: (u64, u64)) -> Option<(std::fs::File, (u64, u64))> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    // O_PATH needs no read permission and does not open FIFO data or invoke a device's normal open.
    // O_NOFOLLOW covers only the last component: if it is a link, the handle describes the link itself.
    let pin = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(path)
        .ok()?;
    let meta = pin.metadata().ok()?;
    let identity = (meta.dev(), meta.ino());
    (meta.is_file() && identity == checked).then_some((pin, identity))
}

/// The resolved path after checking it, with its validated inode pin on Linux.
struct CheckedPick {
    path: PathBuf,
    #[cfg(target_os = "linux")]
    pin: std::fs::File,
    #[cfg(target_os = "linux")]
    identity: (u64, u64),
}

impl CheckedPick {
    fn new(path: PathBuf) -> Option<Self> {
        #[cfg(target_os = "linux")]
        let (pin, identity) = {
            use std::os::unix::fs::MetadataExt;
            let meta = file_metadata(&path)?;
            pin_file(&path, (meta.dev(), meta.ino()))?
        };
        #[cfg(not(target_os = "linux"))]
        file_metadata(&path)?;
        Some(Self {
            path,
            #[cfg(target_os = "linux")]
            pin,
            #[cfg(target_os = "linux")]
            identity,
        })
    }
}

/// The session-only table of picked files.
struct Kept {
    next: u32,
    items: Vec<Picked>,
}

struct Picked {
    id: u32,
    session: u32,
    purpose: FilePurpose,
    path: PathBuf,
    // Held for its lifetime, not for further I/O: the identity was checked before recording the pick.
    #[cfg(target_os = "linux")]
    _pin: std::fs::File,
    identity: Option<(u64, u64)>,
}

static KEPT: Mutex<Kept> = Mutex::new(Kept {
    next: 1,
    items: Vec::new(),
});
/// The current Add session. A pick or an add from an older one is refused, and a dialog that returns after the session
/// changed is dropped.
static SESSION: AtomicU32 = AtomicU32::new(1);

fn kept() -> MutexGuard<'static, Kept> {
    KEPT.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Starts a new Add session: every earlier pick is forgotten.
pub(crate) fn begin_session() -> u32 {
    kept().items.clear();
    SESSION
        .fetch_add(1, Ordering::AcqRel)
        .wrapping_add(1)
        .max(1)
}

/// Ends session `session` and forgets its picks. Any other number is a stale cleanup and does nothing (it must not
/// invalidate a newer session that began since).
pub(crate) fn end_session(session: u32) {
    let mut table = kept();
    if SESSION.load(Ordering::Acquire) == session {
        table.items.clear();
        SESSION.store(session.wrapping_add(1).max(1), Ordering::Release);
    }
}

/// The chat document was (re)loaded: every session and pick of the old document is void.
pub(crate) fn document_loaded() {
    begin_session();
}

impl Kept {
    fn remember(&mut self, session: u32, purpose: FilePurpose, checked: CheckedPick) -> u32 {
        let id = self.next;
        self.next = self.next.wrapping_add(1).max(1);
        // One file per purpose is in use at a time: a new pick replaces the older one of its purpose.
        self.items.retain(|p| p.purpose != purpose);
        self.items.push(Picked {
            id,
            session,
            purpose,
            #[cfg(target_os = "linux")]
            _pin: checked.pin,
            #[cfg(target_os = "linux")]
            identity: Some(checked.identity),
            #[cfg(not(target_os = "linux"))]
            identity: identity_of(&checked.path),
            path: checked.path,
        });
        while self.items.len() > KEPT_MAX {
            self.items.remove(0);
        }
        id
    }

    /// The path of a pick of this session and purpose whose file is still the same file.
    fn get(&self, id: u32, session: u32, purpose: FilePurpose) -> Option<PathBuf> {
        let picked = self
            .items
            .iter()
            .find(|p| p.id == id && p.session == session && p.purpose == purpose)?;
        let identity = picked.identity?;
        (identity_of(&picked.path) == Some(identity)).then(|| picked.path.clone())
    }
}

/// What the native dialog shows: the full executable path and every option, as typed.
pub(crate) enum Prompt<'a> {
    /// Registering a Program connector.
    AddProgram {
        /// The absolute path the program resolves to.
        program: &'a Path,
        args: &'a [String],
    },
}

/// The native approval. The real one is a system dialog (not the WebView); tests use a fake. `false` on any doubt.
pub(crate) trait Approver {
    fn approve(&self, prompt: &Prompt<'_>) -> bool;
}

/// The most text the native dialog is asked to show. A longer program or option list is refused, never cut.
const DIALOG_MAX: usize = 3000;

/// One line of user text with control characters spelled out, so nothing hides in it. Nothing is cut.
fn visible(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_control() {
                c.escape_unicode().to_string()
            } else {
                c.to_string()
            }
        })
        .collect()
}

/// The dialog text in `lang`: fixed words, the full executable path and every option. `None`: too long to show whole.
pub(crate) fn dialog_text(
    lang: crate::notify::Lang,
    prompt: &Prompt<'_>,
) -> Option<(String, String)> {
    use crate::i18n::{Key, text};
    let Prompt::AddProgram { program, args } = prompt;
    let mut body = format!(
        "{}\n\n{}:\n{}\n\n{}: {}",
        text(lang, Key::ConnectorIntro),
        text(lang, Key::ConnectorProgram),
        visible(&program.to_string_lossy()),
        text(lang, Key::ConnectorOptions),
        args.len()
    );
    for (index, arg) in args.iter().enumerate() {
        body.push_str(&format!("\n{}. {}", index + 1, visible(arg)));
    }
    (body.chars().count() <= DIALOG_MAX).then(|| (text(lang, Key::ConnectorTitle).to_owned(), body))
}

struct NativeApprover {
    window: WebviewWindow,
    lang: crate::notify::Lang,
}

impl Approver for NativeApprover {
    fn approve(&self, prompt: &Prompt<'_>) -> bool {
        use crate::i18n::{Key, text};
        let Some((title, body)) = dialog_text(self.lang, prompt) else {
            return false;
        };
        // Any failure of the dialog is "no".
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.window
                .app_handle()
                .dialog()
                .message(body)
                .title(title)
                .kind(MessageDialogKind::Warning)
                .parent(&self.window)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    text(self.lang, Key::ConnectorAllow).to_owned(),
                    text(self.lang, Key::ConnectorDeny).to_owned(),
                ))
                .blocking_show()
        }))
        .unwrap_or(false)
    }
}

/// Add or replace: checks the values, then the name, asks for approval of a program, then runs `chela mcp add`.
fn add(exe: &Path, req: &AddRequest, approver: &dyn Approver, cancel: &run::Cancel) -> Reply {
    // The command is resolved ONCE. The dialog shows this absolute path and `chela mcp add --command` gets this same path, so
    // what the person approved is what is saved. An unresolvable command is refused.
    let resolved;
    let req = if req.transport == Transport::Program {
        let command = req.command.as_deref().unwrap_or_default().trim();
        let Some(program) = chela_bridge::wire::resolve_chela(Path::new(command))
            .filter(|p| p.is_absolute())
            .and_then(|p| p.to_str().map(str::to_owned))
        else {
            return Reply::Invalid;
        };
        resolved = AddRequest {
            command: Some(program),
            ..req.clone()
        };
        &resolved
    } else {
        req
    };
    let (token, env) = {
        let table = kept();
        let find = |id: Option<u32>, purpose| match id {
            None => Ok(None),
            Some(id) => table.get(id, req.session, purpose).map(Some).ok_or(()),
        };
        match (
            find(req.token_file, FilePurpose::Token),
            find(req.env_file, FilePurpose::Env),
        ) {
            (Ok(token), Ok(env)) => (token, env),
            _ => return Reply::Invalid,
        }
    };
    let Ok(argv) = build_add(req, token.as_deref(), env.as_deref()) else {
        return Reply::Invalid;
    };
    let Some(rows) = list_rows(exe, cancel) else {
        return Reply::Failed;
    };
    let taken = rows
        .iter()
        .any(|row| row.name.as_deref() == Some(req.name.as_str()));
    if taken && !req.replace {
        return Reply::Exists;
    }
    if req.transport == Transport::Program {
        let program = Path::new(req.command.as_deref().unwrap_or_default());
        let prompt = Prompt::AddProgram {
            program,
            args: &req.args,
        };
        if dialog_text(crate::notify::Lang::En, &prompt).is_none() {
            return Reply::TooLong;
        }
        if !approver.approve(&prompt) {
            return Reply::Denied;
        }
    }
    // Last look at the picked files, as close to the run as this side can get.
    let same = |id: Option<u32>, purpose| {
        id.is_none_or(|id| kept().get(id, req.session, purpose).is_some())
    };
    if !same(req.token_file, FilePurpose::Token) || !same(req.env_file, FilePurpose::Env) {
        return Reply::Invalid;
    }
    match exec(exe, "add", &argv, EDIT_WAIT, cancel) {
        run::Ran::Exited { code: Some(0), .. } => {
            // Only the files this add used: a second add (another page) keeps its own picks.
            kept()
                .items
                .retain(|p| Some(p.id) != req.token_file && Some(p.id) != req.env_file);
            Reply::Added
        }
        run::Ran::Exited { code: Some(2), .. } => Reply::Rejected,
        run::Ran::Exited { code: Some(1), .. } => Reply::FileProblem,
        run::Ran::Exited { code: Some(3), .. } => Reply::Unconfirmed,
        _ => Reply::Failed,
    }
}

fn named(exe: &Path, sub: &'static str, name: &str, cancel: &run::Cancel) -> Reply {
    let Ok(argv) = build_named(sub, name) else {
        return Reply::Invalid;
    };
    if matches!(sub, "test" | "enable" | "disable") {
        // Scope cap: these can make chela start the connector's program, so only a web connector gets them. Fail closed, with
        // no chela call: the list unreadable, over its cap, or without this name is a refusal.
        let Some(rows) = list_rows(exe, cancel) else {
            return Reply::Failed;
        };
        match rows.iter().find(|r| r.name.as_deref() == Some(name)) {
            None => return Reply::NotFound,
            Some(row) if row.transport != "web" => return Reply::Failed,
            Some(_) => {}
        }
    }
    let wait = if sub == "test" { TEST_WAIT } else { EDIT_WAIT };
    match exec(exe, sub, &argv, wait, cancel) {
        run::Ran::Exited { code: Some(0), .. } if sub != "test" => Reply::Done,
        // `test` exits 1 for a failed check but still prints its status.
        run::Ran::Exited {
            code: Some(0 | 1),
            stdout,
        } if sub == "test" => {
            parse_test(&stdout).map_or(Reply::Failed, |(status, tool_count)| Reply::Tested {
                status,
                tool_count: if status == TestStatus::Ok {
                    tool_count
                } else {
                    None
                },
            })
        }
        // enable / disable: exit 1 is "unknown server"; remove: exit 2 is "server does not exist".
        run::Ran::Exited { code: Some(1), .. } if sub != "test" && sub != "remove" => {
            Reply::NotFound
        }
        run::Ran::Exited { code: Some(2), .. } if sub == "remove" => Reply::NotFound,
        run::Ran::Exited { code: Some(3), .. } if sub != "test" => Reply::Unconfirmed,
        _ => Reply::Failed,
    }
}

/// Runs one request that needs chela. Blocking.
fn execute(exe: &Path, request: Request, approver: &dyn Approver, cancel: &run::Cancel) -> Reply {
    match request {
        Request::List {} => {
            list_rows(exe, cancel).map_or(Reply::Failed, |connectors| Reply::Listed { connectors })
        }
        Request::Add(req) => add(exe, &req, approver, cancel),
        Request::Enable { name } => named(exe, "enable", &name, cancel),
        Request::Disable { name } => named(exe, "disable", &name, cancel),
        Request::Test { name } => named(exe, "test", &name, cancel),
        Request::Remove { name } => named(exe, "remove", &name, cancel),
        Request::Begin {}
        | Request::PickFile { .. }
        | Request::Release { .. }
        | Request::Forget { .. } => Reply::Failed,
    }
}

/// One connector command at a time.
static RUNNING: AtomicBool = AtomicBool::new(false);

struct Running;

impl Running {
    fn take() -> Option<Self> {
        RUNNING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Running)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::Release);
    }
}

/// Resolve the selection and validate it before taking the kept-pick lock.
fn usable(picked: &str) -> Option<CheckedPick> {
    CheckedPick::new(std::fs::canonicalize(picked).ok()?)
}

/// The name shown for a chosen file: its last component, capped. Display only.
fn display_name(path: &Path) -> String {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    name.chars()
        .filter(|c| !c.is_control())
        .take(SHOWN_MAX)
        .collect()
}

async fn pick(
    window: WebviewWindow,
    purpose: FilePurpose,
    session: u32,
) -> Result<Reply, &'static str> {
    if session != SESSION.load(Ordering::Acquire) {
        return Ok(Reply::Invalid);
    }
    let picked = picker::open(window, Picker::ChatConnector, Dialog::File(None)).await?;
    let Some(picked) = picked else {
        return Ok(Reply::Cancelled);
    };
    let checked = tauri::async_runtime::spawn_blocking(move || usable(&picked))
        .await
        .ok()
        .flatten();
    let Some(checked) = checked else {
        crate::stop_log::warning("chela-app: the chosen connector file is not usable\n".into());
        return Ok(Reply::Failed);
    };
    let name = display_name(&checked.path);
    let mut table = kept();
    // A dialog that returns after the session ended (Clear, Back, a new Add page) is dropped, not remembered.
    if session != SESSION.load(Ordering::Acquire) {
        return Ok(Reply::Cancelled);
    }
    let id = table.remember(session, purpose, checked);
    Ok(Reply::Picked { id, name })
}

fn gate(window: &WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().ok();
    if let Err(why) = picker::authorize(window.label(), url.as_ref(), picker::granted()) {
        crate::stop_log::warning(format!("chela-app: connectors refused ({why:?})\n"));
        return Err(FAILED);
    }
    Ok(())
}

async fn run_request(
    window: WebviewWindow,
    request: Request,
    lang: Option<crate::notify::Lang>,
) -> Result<Reply, &'static str> {
    match request {
        Request::Begin {} => {
            return Ok(Reply::Session {
                id: begin_session(),
            });
        }
        Request::PickFile { purpose, session } => return pick(window, purpose, session).await,
        Request::Release { id } => {
            kept().items.retain(|p| p.id != id);
            return Ok(Reply::Done);
        }
        Request::Forget { session } => {
            end_session(session);
            return Ok(Reply::Done);
        }
        _ => {}
    }
    let handle = window.app_handle().clone();
    let Some(exe) = crate::run::managed(&handle)
        .chela_path()
        .and_then(|p| chela_bridge::wire::resolve_chela(&p))
    else {
        return Ok(Reply::Unavailable);
    };
    let Some(running) = Running::take() else {
        return Ok(Reply::Busy);
    };
    let approver = NativeApprover {
        window,
        lang: lang.unwrap_or(crate::notify::Lang::En),
    };
    let done = tauri::async_runtime::spawn_blocking(move || {
        let _running = running;
        execute(&exe, request, &approver, &run::Cancel::default())
    })
    .await;
    Ok(done.unwrap_or(Reply::Failed))
}

/// The Connectors page's command for everything that never starts a user program. The page sends a closed request and gets
/// a closed reply. An execution-capable request is refused here: it has its own command and permission.
#[tauri::command]
pub(crate) async fn connectors(
    window: WebviewWindow,
    request: Request,
) -> Result<Reply, &'static str> {
    gate(&window)?;
    if request.needs_exec() {
        crate::stop_log::warning("chela-app: connectors refused (needs exec)\n".into());
        return Err(FAILED);
    }
    run_request(window, request, None).await
}

/// Add a Program connector: asks the person in a native dialog before chela runs (see [`Approver`]).
#[tauri::command]
pub(crate) async fn connectors_exec(
    window: WebviewWindow,
    request: Request,
    lang: Option<crate::notify::Lang>,
) -> Result<Reply, &'static str> {
    gate(&window)?;
    if !request.needs_exec() {
        crate::stop_log::warning("chela-app: connectors_exec refused (not exec)\n".into());
        return Err(FAILED);
    }
    run_request(window, request, lang).await
}

/// App shutdown: stops any run in flight and every later one, and waits (bounded) until each has signalled and reaped its
/// child group, so the app does not exit first.
pub(crate) fn shutdown() {
    run::shutdown();
    run::wait_idle(Duration::from_secs(3));
}

#[cfg(test)]
pub(crate) mod tests;
