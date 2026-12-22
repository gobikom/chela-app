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
//!   table of at most [`KEPT_MAX`] entries) and is passed to chela as one argv item. This app never opens,
//!   reads, stores or logs the file or what is in it: only a metadata check (absolute, regular, not a link).
//!   The page gets an id and the file name, for display inside `<bdi>` only.
//! - The page gets a closed [`Reply`]. chela's stderr is never read; its stdout is parsed into the closed
//!   rows below and discarded. Errors are fixed outcomes chosen by exit code only. Logs carry only the
//!   subcommand and the exit code.
use crate::picker::{self, Dialog, Picker};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tauri::WebviewWindow;

mod run;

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
    PickFile { purpose: FilePurpose },
    Forget {},
    Add(AddRequest),
    Enable { name: String },
    Disable { name: String },
    Test { name: String },
    Remove { name: String },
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
    Added,
    /// The name is taken and `replace` was not asked for.
    Exists,
    /// A value failed this side's check; nothing ran.
    Invalid,
    /// chela exit 2: it did not accept the details or a file's contents.
    Rejected,
    /// chela exit 1: it could not read a file it was given.
    FileProblem,
    /// chela exit 3: it could not write its settings.
    NotSaved,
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

/// An absolute UTF-8 path to an existing regular file (a link is refused: chela does not follow one).
/// A metadata check only; the file is never opened.
pub(crate) fn file_ok(path: &Path) -> bool {
    let Some(text) = path.to_str() else {
        return false;
    };
    path.is_absolute()
        && text_ok(text, 4096)
        && !text.starts_with('-')
        && std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file())
}

/// The URL rule of chela (`http`/`https` with a host), plus a length cap, no control character or space.
fn url_ok(url: &str) -> bool {
    text_ok(url, URL_MAX)
        && !url.starts_with('-')
        && !url.chars().any(|c| c.is_control() || c.is_whitespace())
        && url::Url::parse(url)
            .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
}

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

/// The fixed log line for one run: the subcommand and the exit code only (rule #21).
fn note(sub: &'static str, ran: &run::Ran) {
    let ending = match ran {
        run::Ran::Exited { code: Some(0), .. } => return,
        run::Ran::Exited {
            code: Some(code), ..
        } => format!("exit={code}"),
        run::Ran::Exited { code: None, .. } => "exit=signal".to_owned(),
        run::Ran::TimedOut => "timeout".to_owned(),
        run::Ran::NotRun => "not-run".to_owned(),
    };
    crate::stop_log::warning(format!("chela-app: mcp {sub} {ending}\n"));
}

fn exec(exe: &Path, sub: &'static str, argv: &[OsString], wait: Duration) -> run::Ran {
    let ran = run::run(exe, argv, wait);
    note(sub, &ran);
    ran
}

fn list_rows(exe: &Path) -> Option<Vec<Row>> {
    let argv: Vec<OsString> = vec!["mcp".into(), "list".into(), "--json".into()];
    match exec(exe, "list", &argv, LIST_WAIT) {
        run::Ran::Exited {
            code: Some(0),
            stdout,
        } => parse_list(&stdout),
        _ => None,
    }
}

/// The session-only table of picked files.
struct Kept {
    next: u32,
    items: Vec<(u32, FilePurpose, PathBuf)>,
}

static KEPT: Mutex<Kept> = Mutex::new(Kept {
    next: 1,
    items: Vec::new(),
});

fn kept() -> MutexGuard<'static, Kept> {
    KEPT.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Kept {
    fn remember(&mut self, purpose: FilePurpose, path: PathBuf) -> u32 {
        let id = self.next;
        self.next = self.next.wrapping_add(1).max(1);
        // One file per purpose is in use at a time: a new pick replaces the older one of its purpose.
        self.items.retain(|(_, p, _)| *p != purpose);
        self.items.push((id, purpose, path));
        while self.items.len() > KEPT_MAX {
            self.items.remove(0);
        }
        id
    }

    fn get(&self, id: u32, purpose: FilePurpose) -> Option<PathBuf> {
        self.items
            .iter()
            .find(|(i, p, _)| *i == id && *p == purpose)
            .map(|(_, _, path)| path.clone())
    }
}

/// Add or replace: checks the values, then the name, then runs `chela mcp add`.
fn add(exe: &Path, req: &AddRequest) -> Reply {
    let (token, env) = {
        let table = kept();
        let find = |id: Option<u32>, purpose| match id {
            None => Ok(None),
            Some(id) => table.get(id, purpose).map(Some).ok_or(()),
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
    let Some(rows) = list_rows(exe) else {
        return Reply::Failed;
    };
    let taken = rows
        .iter()
        .any(|row| row.name.as_deref() == Some(req.name.as_str()));
    if taken && !req.replace {
        return Reply::Exists;
    }
    match exec(exe, "add", &argv, EDIT_WAIT) {
        run::Ran::Exited { code: Some(0), .. } => {
            // Only the files this add used: a second add (another page) keeps its own picks.
            kept()
                .items
                .retain(|(id, _, _)| Some(*id) != req.token_file && Some(*id) != req.env_file);
            Reply::Added
        }
        run::Ran::Exited { code: Some(2), .. } => Reply::Rejected,
        run::Ran::Exited { code: Some(1), .. } => Reply::FileProblem,
        run::Ran::Exited { code: Some(3), .. } => Reply::NotSaved,
        _ => Reply::Failed,
    }
}

fn named(exe: &Path, sub: &'static str, name: &str) -> Reply {
    let Ok(argv) = build_named(sub, name) else {
        return Reply::Invalid;
    };
    let wait = if sub == "test" { TEST_WAIT } else { EDIT_WAIT };
    match exec(exe, sub, &argv, wait) {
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
        _ => Reply::Failed,
    }
}

/// Runs one request that needs chela. Blocking.
pub(crate) fn execute(exe: &Path, request: Request) -> Reply {
    match request {
        Request::List {} => {
            list_rows(exe).map_or(Reply::Failed, |connectors| Reply::Listed { connectors })
        }
        Request::Add(req) => add(exe, &req),
        Request::Enable { name } => named(exe, "enable", &name),
        Request::Disable { name } => named(exe, "disable", &name),
        Request::Test { name } => named(exe, "test", &name),
        Request::Remove { name } => named(exe, "remove", &name),
        Request::PickFile { .. } | Request::Forget {} => Reply::Failed,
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

/// The chosen file's resolved path, or `None` when it is not a usable regular file.
fn usable(picked: &str) -> Option<PathBuf> {
    let path = std::fs::canonicalize(picked).ok()?;
    file_ok(&path).then_some(path)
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

async fn pick(window: WebviewWindow, purpose: FilePurpose) -> Result<Reply, &'static str> {
    let picked = picker::open(window, Picker::ChatConnector, Dialog::File(None)).await?;
    let Some(picked) = picked else {
        return Ok(Reply::Cancelled);
    };
    let resolved = tauri::async_runtime::spawn_blocking(move || usable(&picked))
        .await
        .ok()
        .flatten();
    let Some(path) = resolved else {
        crate::stop_log::warning("chela-app: the chosen connector file is not usable\n".into());
        return Ok(Reply::Failed);
    };
    let name = display_name(&path);
    let id = kept().remember(purpose, path);
    Ok(Reply::Picked { id, name })
}

/// The Connectors page's one command. The page sends a closed request and gets a closed reply.
#[tauri::command]
pub(crate) async fn connectors(
    window: WebviewWindow,
    request: Request,
) -> Result<Reply, &'static str> {
    use tauri::Manager;
    let url = window.url().ok();
    if let Err(why) = picker::authorize(window.label(), url.as_ref(), picker::granted()) {
        crate::stop_log::warning(format!("chela-app: connectors refused ({why:?})\n"));
        return Err(FAILED);
    }
    match request {
        Request::PickFile { purpose } => return pick(window, purpose).await,
        Request::Forget {} => {
            kept().items.clear();
            return Ok(Reply::Done);
        }
        _ => {}
    }
    let handle = window.app_handle().clone();
    let Some(exe) = crate::run::managed(&handle).chela_path() else {
        return Ok(Reply::Unavailable);
    };
    let Some(running) = Running::take() else {
        return Ok(Reply::Busy);
    };
    let done = tauri::async_runtime::spawn_blocking(move || {
        let _running = running;
        execute(&exe, request)
    })
    .await;
    Ok(done.unwrap_or(Reply::Failed))
}

#[cfg(test)]
mod tests;
