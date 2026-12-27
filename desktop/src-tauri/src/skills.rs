//! The Skills screen's on/off switches and "Import skill…" (#225): list, turn on or off and import skills by running
//! `chela skills ...` (import: [`import`]). One chat-window app command, `skills`, gated like `connectors` (`picker::authorize`: window `chat`, the granted bridge origin).
//!
//! Trust boundary and invariants (rule #21):
//! - The page sends a closed [`Request`] (unknown fields and actions fail to decode). A skill name is checked against chela's
//!   name rule ([`valid_name`]) AND against a fresh `skills list --json` run in the same folder before any change is made:
//!   a built-in, an unlisted or a hidden name never reaches `enable` / `disable`.
//! - chela runs with an argument vector, no shell, a bounded wait, the same executable and environment as a task, and the
//!   task's work folder as its working directory (`skills list` finds project skills relative to it). The folder is the
//!   display form the task already reported; it is resolved again here ([`chela_bridge::folder::resolve`]).
//! - The page gets a closed [`Reply`]. chela's stderr is never read; its stdout is parsed into the rows below and discarded.
//!   Failures are fixed codes from a closed list. Logs carry only the subcommand and the exit code: never a skill name, a
//!   folder, a path or a value.
//! - No fake capability: a chela that cannot list (an older one, non-JSON output, a failure) answers `unsupported` /
//!   `failed` and the page keeps its read-only screen.
mod import;

use crate::connectors::run::{self, Cancel, Ran};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::OsString;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{Manager, WebviewWindow};

/// The fixed error when the request was refused (never a path or a system message).
pub(crate) const FAILED: &str = "skills_failed";
const NAME_MAX: usize = 64;
/// How many skill rows are read from one list (chela caps its own list well below this).
const LIST_MAX: usize = 1024;
const WAIT: Duration = Duration::from_secs(15);

/// The skill name rule the page and the bridge already use: `^[a-z0-9][a-z0-9:_-]{0,63}$`.
pub(crate) fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=NAME_MAX).contains(&bytes.len())
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b':' | b'_' | b'-')
        })
}

#[derive(Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    /// The skills of this task's work folder, on or off.
    List { folder: String },
    /// Turn one skill on or off (`enable` on a name that is off but no longer installed removes it from the list).
    Set {
        folder: String,
        name: String,
        enabled: bool,
    },
    /// Whether this chela can import a skill at all (no task needed).
    ImportSupport,
    /// Open the native dialog. The page sends only what kind of item to choose.
    Pick { kind: import::Kind },
    /// Import what was picked into this task's folder.
    Import {
        folder: String,
        pick: u32,
        name: String,
        replace: bool,
    },
}

/// Where chela found a skill. Anything but the two project sources is `other`.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Source {
    ProjectSkills,
    ProjectCommands,
    Other,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub(crate) struct Skill {
    pub name: String,
    pub source: Source,
    pub enabled: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub(crate) struct Builtin {
    pub name: String,
    pub enabled: bool,
}

/// chela's `skills list --json`, as far as the page needs it. Descriptions are not carried (the details view reads them).
#[derive(Serialize, Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct Listing {
    pub skills: Vec<Skill>,
    pub builtins: Vec<Builtin>,
    /// Names that are off but no longer installed.
    pub unknown: Vec<String>,
    /// Entries chela or this side left out because their names cannot be used.
    pub hidden: u32,
    pub truncated: bool,
}

/// Why a change was not made. A closed list: each has its own plain message in the page.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Code {
    Usage,
    InvalidName,
    NotFound,
    NotToggleable,
    TooMany,
    InvalidConfig,
    ConfigLocked,
    ConfigChanged,
    IoError,
    HomeUnresolved,
    CwdUnresolved,
}

impl Code {
    fn from_chela(code: &str) -> Option<Self> {
        Some(match code {
            "usage" => Self::Usage,
            "invalid_name" => Self::InvalidName,
            "not_found" => Self::NotFound,
            "not_toggleable" => Self::NotToggleable,
            "too_many" => Self::TooMany,
            "invalid_config" => Self::InvalidConfig,
            "config_locked" => Self::ConfigLocked,
            "config_changed" => Self::ConfigChanged,
            "io_error" => Self::IoError,
            "home_unresolved" => Self::HomeUnresolved,
            "cwd_unresolved" => Self::CwdUnresolved,
            _ => return None,
        })
    }
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub(crate) enum Reply {
    Listed(Listing),
    /// The change is saved. `changed: false`: it was already so.
    Done {
        enabled: bool,
        changed: bool,
    },
    ImportSupport {
        supported: bool,
    },
    /// The chosen item: a number for [`Request::Import`] and its last segment. Never a path.
    Picked {
        pick: u32,
        label: String,
        /// Only when the chosen file is `SKILL.md`: the last segment of the folder it is in, for the name to suggest.
        #[serde(skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
    },
    /// The dialog was closed without a choice.
    Cancelled,
    Imported {
        files: u32,
        replaced: bool,
        enabled: bool,
    },
    /// Nothing was imported (or chela could not finish), with chela's reason.
    ImportRefused {
        code: import::ImportCode,
    },
    /// chela refused the change, or this side did before asking it.
    Refused {
        code: Code,
    },
    /// This chela has no `skills list --json` (older, or it does not answer in JSON): the page stays read-only.
    Unsupported,
    Failed,
    /// Another skills command is running.
    Busy,
    /// No chela to run yet.
    Unavailable,
}

impl Reply {
    /// The fixed word for the log (never a name).
    fn word(&self) -> &'static str {
        match self {
            Self::Listed(_) => "listed",
            Self::Done { .. } => "done",
            Self::ImportSupport { .. } => "import-support",
            Self::Picked { .. } => "picked",
            Self::Cancelled => "cancelled",
            Self::Imported { .. } => "imported",
            Self::ImportRefused { .. } => "import-refused",
            Self::Refused { .. } => "refused",
            Self::Unsupported => "unsupported",
            Self::Failed => "failed",
            Self::Busy => "busy",
            Self::Unavailable => "unavailable",
        }
    }
}

/// chela's `skills list --json`. `None`: not the expected shape (an older chela prints its usage text or an event line).
pub(crate) fn parse_list(stdout: &[u8]) -> Option<Listing> {
    let value: Value = serde_json::from_slice(stdout).ok()?;
    if value.get("ok") == Some(&Value::Bool(false)) {
        return None;
    }
    let skills = value.get("skills")?.as_array()?;
    let builtins = value.get("builtins")?.as_array()?;
    let unknown = value.get("disabled_unknown")?.as_array()?;
    if skills.len() > LIST_MAX || builtins.len() > LIST_MAX || unknown.len() > LIST_MAX {
        return None;
    }
    let mut out = Listing {
        truncated: value
            .get("truncated")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        hidden: value
            .get("hidden")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n.min(9999)).ok())
            .unwrap_or(0),
        ..Listing::default()
    };
    for row in skills {
        let name = row.get("name")?.as_str()?;
        let enabled = row.get("enabled")?.as_bool()?;
        if !valid_name(name) {
            out.hidden += 1;
            continue;
        }
        let source = match row.get("source").and_then(Value::as_str) {
            Some("project_skills") => Source::ProjectSkills,
            Some("project_commands") => Source::ProjectCommands,
            _ => Source::Other,
        };
        out.skills.push(Skill {
            name: name.to_owned(),
            source,
            enabled,
        });
    }
    for row in builtins {
        let name = row.get("name")?.as_str()?;
        let enabled = row.get("enabled")?.as_bool()?;
        if valid_name(name) {
            out.builtins.push(Builtin {
                name: name.to_owned(),
                enabled,
            });
        }
    }
    for row in unknown {
        let name = row.as_str()?;
        if valid_name(name) {
            out.unknown.push(name.to_owned());
        } else {
            out.hidden += 1;
        }
    }
    Some(out)
}

/// What `skills enable|disable NAME --json` printed. `Ok((enabled, changed))` on success; `Err(code)` for a failure chela
/// named; `None`: neither shape.
pub(crate) fn parse_change(stdout: &[u8]) -> Option<Result<(bool, bool), Code>> {
    let value: Value = serde_json::from_slice(stdout).ok()?;
    if value.get("ok") == Some(&Value::Bool(false)) {
        return Some(Err(Code::from_chela(value.get("error")?.as_str()?)?));
    }
    Some(Ok((
        value.get("enabled")?.as_bool()?,
        value.get("changed")?.as_bool()?,
    )))
}

fn argv(parts: &[&str]) -> Vec<OsString> {
    parts.iter().map(OsString::from).collect()
}

/// The fixed log line for one run: the subcommand and how it ended, never an argument, name or path (rule #21).
fn log_line(sub: &'static str, ran: &Ran) -> Option<String> {
    let ending = match ran {
        Ran::Exited { code: Some(0), .. } => return None,
        Ran::Exited {
            code: Some(code), ..
        } => format!("exit={code}"),
        Ran::Exited { code: None, .. } => "exit=signal".to_owned(),
        Ran::TimedOut => "timeout".to_owned(),
        Ran::NotRun => "not-run".to_owned(),
    };
    Some(format!("chela-app: skills {sub} {ending}\n"))
}

fn exec(exe: &Path, sub: &'static str, args: &[OsString], cwd: &Path, cancel: &Cancel) -> Ran {
    let ran = run::run_in(exe, args, WAIT, cancel, Some(cwd));
    if let Some(line) = log_line(sub, &ran) {
        crate::stop_log::warning(line);
    }
    ran
}

/// Runs `skills list --json` in `cwd`: the rows, or the reply that says why not.
fn list(exe: &Path, cwd: &Path, cancel: &Cancel) -> Result<Listing, Reply> {
    match exec(
        exe,
        "list",
        &argv(&["skills", "list", "--json"]),
        cwd,
        cancel,
    ) {
        Ran::Exited {
            code: Some(0),
            stdout,
        } => parse_list(&stdout).ok_or(Reply::Unsupported),
        // A chela with no `skills` command prints usage text or an event line, not a JSON failure of its own.
        Ran::Exited { stdout, .. } => Err(match parse_change(&stdout) {
            // chela answered in JSON and named why: the page shows that reason (a settings file that cannot be read, no home folder).
            Some(Err(code)) => Reply::Refused { code },
            _ => Reply::Unsupported,
        }),
        _ => Err(Reply::Failed),
    }
}

/// Runs one request that needs chela. Blocking.
fn execute(exe: &Path, cwd: &Path, request: &Request, cancel: &Cancel) -> Reply {
    let listing = match list(exe, cwd, cancel) {
        Ok(listing) => listing,
        Err(reply) => return reply,
    };
    let Request::Set { name, enabled, .. } = request else {
        return Reply::Listed(listing);
    };
    if !valid_name(name) {
        return Reply::Refused {
            code: Code::InvalidName,
        };
    }
    // The name must be one chela just listed. A built-in is never changed; a name that is off and no longer installed can
    // only be turned "on" (that removes it from the list).
    let sub = if *enabled { "enable" } else { "disable" };
    if listing.builtins.iter().any(|b| &b.name == name) {
        return Reply::Refused {
            code: Code::NotToggleable,
        };
    }
    let known = listing.skills.iter().any(|s| &s.name == name)
        || (*enabled && listing.unknown.iter().any(|n| n == name));
    if !known {
        return Reply::Refused {
            code: Code::NotFound,
        };
    }
    let ran = exec(
        exe,
        sub,
        &argv(&["skills", sub, name, "--json"]),
        cwd,
        cancel,
    );
    match ran {
        Ran::Exited { stdout, .. } => match parse_change(&stdout) {
            Some(Ok((now, changed))) if now == *enabled => Reply::Done {
                enabled: now,
                changed,
            },
            Some(Err(code)) => Reply::Refused { code },
            _ => Reply::Failed,
        },
        _ => Reply::Failed,
    }
}

/// One skills command at a time.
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

fn gate(window: &WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().ok();
    if let Err(why) =
        crate::picker::authorize(window.label(), url.as_ref(), crate::picker::granted())
    {
        crate::stop_log::warning(format!("chela-app: skills refused ({why:?})\n"));
        return Err(FAILED);
    }
    Ok(())
}

/// Only a change takes the one-at-a-time lock.
fn one_at_a_time(request: &Request) -> bool {
    matches!(request, Request::Set { .. } | Request::Import { .. })
}

/// The work folder of a request that runs in one.
fn folder_of(request: &Request) -> Option<&str> {
    match request {
        Request::List { folder } | Request::Set { folder, .. } | Request::Import { folder, .. } => {
            Some(folder)
        }
        Request::ImportSupport | Request::Pick { .. } => None,
    }
}

/// Runs a request in the task's work folder. Blocking.
fn in_folder(exe: &Path, raw: &str, request: &Request, cancel: &Cancel) -> Reply {
    let Ok(folder) = chela_bridge::folder::resolve(raw) else {
        // Deleted or moved: trying the same import again cannot work, so say which.
        return match request {
            Request::Import { .. } => Reply::ImportRefused {
                code: import::ImportCode::CwdUnresolved,
            },
            _ => Reply::Failed,
        };
    };
    match request {
        Request::Import {
            pick,
            name,
            replace,
            ..
        } => import::import(
            exe,
            folder.path(),
            import::picked(*pick),
            name,
            *replace,
            cancel,
        ),
        _ => execute(exe, folder.path(), request, cancel),
    }
}

/// The Skills screen's command. The page sends a closed request and gets a closed reply.
#[tauri::command]
pub(crate) async fn skills(window: WebviewWindow, request: Request) -> Result<Reply, &'static str> {
    gate(&window)?;
    if let Request::Pick { kind } = request {
        return import::pick(window, kind).await;
    }
    let handle = window.app_handle().clone();
    let Some(exe) = crate::run::managed(&handle)
        .chela_path()
        .and_then(|p| chela_bridge::wire::resolve_chela(&p))
    else {
        return Ok(Reply::Unavailable);
    };
    if request == Request::ImportSupport {
        let done = tauri::async_runtime::spawn_blocking(move || Reply::ImportSupport {
            supported: import::supported(&exe, &Cancel::default()),
        })
        .await;
        return Ok(done.unwrap_or(Reply::Failed));
    }
    // Only a change is one at a time. A list only reads, so it never answers "busy" (a second page, or a dev build's double mount,
    // would otherwise lose its switches to a list that happened to overlap another).
    let running = if one_at_a_time(&request) {
        match Running::take() {
            Some(running) => Some(running),
            None => return Ok(Reply::Busy),
        }
    } else {
        None
    };
    let Some(raw) = folder_of(&request).map(str::to_owned) else {
        return Ok(Reply::Failed);
    };
    let done = tauri::async_runtime::spawn_blocking(move || {
        let _running = running;
        in_folder(&exe, &raw, &request, &Cancel::default())
    })
    .await;
    let reply = done.unwrap_or(Reply::Failed);
    if !matches!(
        reply,
        Reply::Listed(_) | Reply::Done { .. } | Reply::Imported { .. }
    ) {
        crate::stop_log::warning(format!("chela-app: skills {}\n", reply.word()));
    }
    Ok(reply)
}

#[cfg(test)]
mod tests;
