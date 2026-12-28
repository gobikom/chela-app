//! The `chela` runs behind job lists: the batch driver's command, and the short `report`,
//! `tasks show`, `tasks cancel` and `tasks deny` calls. No shell: the program and every argument go
//! to the OS as they are. Each child runs in the list's work folder; a short one has a deadline, an
//! output cap and its own process group. Output is parsed into closed values and then dropped:
//! nothing here logs.
use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::Shortened;

use crate::setup_cmd::{Peek, kill_group, peek_exit, reap_bounded};

/// A short call's whole allowance.
const DEADLINE: Duration = Duration::from_secs(20);
/// A report of 500 jobs is well under this; output past it is refused, never cut and parsed.
const CAP: usize = 4 * 1024 * 1024;
const NO_BATCH: &str = "no such batch";
/// How `chela orchestrate --batch` says it will not run in the work folder because of where its
/// settings are: this exit, which it uses for nothing else, and a line starting with this.
pub(super) const FOLDER_REFUSED_EXIT: i32 = 12;
pub(super) const FOLDER_REFUSED: &str = "chela orchestrate: protected_work_folder: ";

/// Whether a run ended because chela refused the folder. The one place that knows how it says so.
/// Both halves are needed: exit 12 with other words is an ordinary failure.
pub(super) fn refused_folder(code: Option<i32>, stderr: &str) -> bool {
    code == Some(FOLDER_REFUSED_EXIT) && stderr.lines().any(|l| l.starts_with(FOLDER_REFUSED))
}

/// The oldest chela with `orchestrate --batch/--report`, forced `tasks cancel` and
/// `CHELA_REQUIRE_CONFINEMENT` that the app's behaviour was checked against.
pub(super) const MIN_VERSION: (u64, u64, u64) = (1, 64, 0);

/// What every job-list child starts from. The provider key names are all removed, then only
/// `env` (the key of the list's model, when the app holds one) is added back over what is left.
/// `CHELA_REQUIRE_CONFINEMENT` makes chela refuse a command it cannot confine: without it,
/// `orchestrate` runs commands unconfined on a Mac that has no chela credential file.
pub(super) fn command(exe: &Path, cwd: &Path) -> Command {
    let mut cmd = Command::new(exe);
    if let Some(home) = chela_bridge::wire::chela_home_absolute() {
        cmd.env("CHELA_HOME", home);
    }
    cmd.env("CHELA_REQUIRE_CONFINEMENT", "1");
    cmd.current_dir(cwd).stdin(Stdio::null());
    // Its own process group and no descriptor of the app's, as a chat's chela.
    chela_bridge::wire::isolate_chela(&mut cmd);
    cmd
}

/// Which provider key names a child keeps, as a chat does: a key the person set outside the app
/// stays for its own provider only; the app's saved key (in `saved`) wins over it.
pub(super) fn key_env(
    cmd: &mut Command,
    keep: Option<&'static str>,
    saved: Option<(&'static str, String)>,
) {
    // A test never depends on, or hands on, a key from the developer's own environment.
    for name in removed(if cfg!(test) { None } else { keep }) {
        cmd.env_remove(name);
    }
    if let Some((name, value)) = saved
        && Some(name) == keep
    {
        cmd.env(name, value);
    }
}

/// The inherited provider key names a child does not get.
pub(super) fn removed(keep: Option<&'static str>) -> impl Iterator<Item = &'static str> {
    chela_bridge::wire::LAUNCH_ENV_NAMES
        .into_iter()
        .filter(move |name| Some(*name) != keep)
}

struct Output {
    ok: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// Reads to the end, keeping at most `CAP + 1` bytes, so a child never blocks on a full pipe.
fn drain(mut from: impl Read + Send + 'static) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let mut chunk = [0u8; 8192];
        while let Ok(n @ 1..) = from.read(&mut chunk) {
            let room = (CAP + 1).saturating_sub(kept.len());
            kept.extend_from_slice(&chunk[..n.min(room)]);
        }
        let _ = tx.send(kept);
    });
    rx
}

/// Runs a short call. `None`: it could not start, took too long or said too much.
fn run(mut cmd: Command, deadline: Duration) -> Option<Output> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let until = Instant::now() + deadline;
    let mut child = cmd.spawn().ok()?;
    let stdout = drain(child.stdout.take()?);
    let stderr = drain(child.stderr.take()?);
    let left = || until.saturating_duration_since(Instant::now());
    let out = stdout.recv_timeout(left()).ok();
    let err = stderr.recv_timeout(left()).ok();
    loop {
        match peek_exit(&mut child) {
            Peek::Running if Instant::now() < until && out.is_some() => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Peek::Running => {
                kill_group(&child);
                reap_bounded(child);
                return None;
            }
            Peek::Exited(ok) => {
                // Anything the call left running in its group goes too.
                kill_group(&child);
                reap_bounded(child);
                let (stdout, stderr) = (out?, err?);
                if stdout.len() > CAP {
                    return None;
                }
                return Some(Output { ok, stdout, stderr });
            }
            Peek::Lost => return None,
        }
    }
}

/// Whether `exe` is a chela new enough for job lists. `None`: it did not answer.
pub(super) fn new_enough(exe: &Path) -> Option<bool> {
    let mut cmd = Command::new(exe);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .current_dir(std::env::temp_dir());
    chela_bridge::wire::isolate_chela(&mut cmd);
    let out = run(cmd, DEADLINE)?;
    let text = String::from_utf8(out.stdout).ok()?;
    let version = crate::setup_cmd::parse_version(&text)?;
    Some(
        chela_bridge::wire::supported_version(version)
            && numbers(version).is_some_and(|found| found >= MIN_VERSION),
    )
}

/// Whether `exe` says it can run a list with every command tool denied
/// (`orchestrate --no-commands`). Only a literal `true` counts: without it no list is started.
pub(super) fn denies_commands(exe: &Path) -> bool {
    let mut cmd = command(exe, &std::env::temp_dir());
    key_env(&mut cmd, None, None);
    cmd.args(["doctor", "--json"]);
    // The exit code is not read: doctor fails for reasons that have nothing to do with this.
    run(cmd, DEADLINE)
        .and_then(|out| serde_json::from_slice::<Value>(&out.stdout).ok())
        .is_some_and(|v| v["orchestrate_no_commands"] == Value::Bool(true))
}

fn numbers(version: &str) -> Option<(u64, u64, u64)> {
    let core = version.split(['+', '-']).next()?;
    let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
    Some((parts.next()??, parts.next()??, parts.next()??))
}

/// Why a job ended, as a closed word the page has text for. chela's own reason may carry a
/// detail after `:`, which is never passed on.
pub(super) fn reason_code(raw: &str) -> &'static str {
    const KNOWN: [&str; 10] = [
        "stopped",
        "cancelled",
        "refused",
        "gate_denied",
        "model_unavailable",
        "provider_auth",
        "token_expired",
        "credits_exhausted",
        "context_exhausted",
        "policy_capability_denied",
    ];
    let head = raw.split(':').next().unwrap_or_default();
    KNOWN
        .into_iter()
        .find(|known| *known == head)
        .unwrap_or("other")
}

pub(super) struct Row {
    /// chela's task number, for `tasks show / cancel / deny`.
    pub id: i64,
    pub status: Status,
    pub attempt: u64,
    pub reason: Option<&'static str>,
    pub tokens: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Status {
    Queued,
    Active,
    Done,
    Failed,
    Cancelled,
    Waiting,
    Stuck,
}

impl Status {
    /// Nothing will run it any more, as the run sees it.
    pub(super) fn ended(self) -> bool {
        self.is_final() || self == Self::Stuck
    }

    /// Closed for good. A stuck job is not: it can still be cancelled.
    pub(super) fn is_final(self) -> bool {
        matches!(self, Self::Done | Self::Failed | Self::Cancelled)
    }
}

pub(super) struct Report {
    /// By batch key (`j1`, ...).
    pub rows: HashMap<String, Row>,
    pub usd: Option<f64>,
    /// `usd` covers only some of the work.
    pub usd_partial: bool,
}

pub(super) enum Reported {
    Report(Report),
    /// chela has not taken the list in.
    NoBatch,
    Failed,
}

pub(super) fn parse_report(bytes: &[u8]) -> Option<Report> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    let mut rows = HashMap::new();
    for task in value.get("tasks")?.as_array()? {
        let status = match task.get("status")?.as_str()? {
            "queued" => Status::Queued,
            "active" => Status::Active,
            "done" => Status::Done,
            "failed" => Status::Failed,
            "cancelled" => Status::Cancelled,
            "waiting" => Status::Waiting,
            "stuck" => Status::Stuck,
            _ => return None,
        };
        // A job that is done keeps the reason of an earlier wait: it is not news.
        let reason = (status != Status::Done)
            .then(|| task.get("latest_reason").and_then(Value::as_str))
            .flatten()
            .map(reason_code);
        let cost = task.get("latest_reported_cost");
        let count = |name: &str| {
            cost.and_then(|c| c.get(name))
                .and_then(Value::as_u64)
                .unwrap_or(0)
        };
        rows.insert(
            task.get("key")?.as_str()?.to_owned(),
            Row {
                id: task.get("id")?.as_i64()?,
                status,
                attempt: task.get("attempt").and_then(Value::as_u64).unwrap_or(0),
                reason,
                tokens: count("input_tokens").saturating_add(count("output_tokens")),
            },
        );
    }
    let totals = value.get("totals");
    let partial = totals
        .and_then(|t| t.get("cost_partial"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let usd = totals
        .and_then(|t| t.get("reported_usd"))
        .and_then(Value::as_f64)
        .filter(|usd| usd.is_finite() && *usd > 0.0);
    // A job's cost is its last attempt's: what earlier ones cost is not in the total.
    let retried = rows.values().any(|r| r.attempt > 1);
    let usd_partial = usd.is_some() && (partial || retried);
    Some(Report {
        rows,
        usd,
        usd_partial,
    })
}

pub(super) fn report(exe: &Path, cwd: &Path, id: &str) -> Reported {
    let mut cmd = command(exe, cwd);
    key_env(&mut cmd, None, None);
    cmd.args(["orchestrate", "--report", id, "--json"]);
    let Some(out) = run(cmd, DEADLINE) else {
        return Reported::Failed;
    };
    if out.ok {
        return parse_report(&out.stdout).map_or(Reported::Failed, Reported::Report);
    }
    let said = String::from_utf8_lossy(&out.stderr);
    if said.contains(NO_BATCH) || said.contains("no session store") {
        Reported::NoBatch
    } else {
        Reported::Failed
    }
}

/// chela's record of one task (`tasks show`).
fn show(exe: &Path, cwd: &Path, task: i64) -> Option<Value> {
    let mut cmd = command(exe, cwd);
    key_env(&mut cmd, None, None);
    cmd.args(["tasks", "show", &task.to_string(), "--json"]);
    let out = run(cmd, DEADLINE).filter(|o| o.ok)?;
    let mut value: Value = serde_json::from_slice(&out.stdout).ok()?;
    Some(value.get_mut("task")?.take())
}

/// How many characters of an answer chela keeps as its summary.
const SUMMARY_MAX: usize = 500;

/// The helper's answer of one task, and whether it is only the start of it. chela cuts the
/// summary at [`SUMMARY_MAX`] characters and may keep the whole text as the first artifact.
pub(super) fn answer(exe: &Path, cwd: &Path, task: i64) -> Option<(String, Option<Shortened>)> {
    let task = show(exe, cwd, task)?;
    let result: Value = serde_json::from_str(task.get("result_json")?.as_str()?).ok()?;
    let summary = result.get("summary")?.as_str()?.to_owned();
    let length = summary.chars().count();
    let kept = result
        .get("artifacts")
        .and_then(|a| a.get(0))
        .and_then(Value::as_str)
        .is_some_and(|full| full.chars().count() > length);
    // chela sets `truncated` for other cuts too (its lists, its git field).
    let cut = result.get("truncated") == Some(&Value::Bool(true));
    let shortened = match (cut, kept) {
        (true, true) => Some(Shortened::Kept),
        (true, false) if length >= SUMMARY_MAX => Some(Shortened::Lost),
        _ => None,
    };
    Some((summary, shortened))
}

/// Whether a worker holds one task now.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Lease {
    /// The process the lease names, when it names one.
    Held(Option<libc::pid_t>),
    Free,
    /// chela did not answer.
    Unknown,
}

/// Held: the lease has not run out, and the process it names still exists. A lease outlives a
/// dead worker for a while, so it is not enough alone.
pub(super) fn lease(exe: &Path, cwd: &Path, task: i64) -> Lease {
    let Some(task) = show(exe, cwd, task) else {
        return Lease::Unknown;
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    let held = task
        .get("lease_expires_ms")
        .and_then(Value::as_i64)
        .is_some_and(|until| until > now);
    let pid = task
        .get("lease_owner")
        .and_then(Value::as_str)
        .and_then(owner_pid);
    if held && pid.is_none_or(alive) {
        Lease::Held(pid)
    } else {
        Lease::Free
    }
}

/// The process of a `chela-supervisor:<host>:<pid>[:s<slot>]` lease owner.
fn owner_pid(owner: &str) -> Option<libc::pid_t> {
    let mut parts = owner.strip_prefix("chela-supervisor:")?.rsplit(':');
    let mut last = parts.next()?;
    if last
        .strip_prefix('s')
        .is_some_and(|slot| slot.parse::<u32>().is_ok())
    {
        last = parts.next()?;
    }
    last.parse().ok().filter(|pid| *pid > 1)
}

pub(super) fn alive(pid: libc::pid_t) -> bool {
    // SAFETY: signal 0 sends nothing; it only asks whether the process exists.
    let rc = unsafe { libc::kill(pid, 0) };
    rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// `tasks cancel` (`force` for a job that reads as being worked on).
pub(super) fn cancel(exe: &Path, cwd: &Path, task: i64, force: bool) -> bool {
    let mut cmd = command(exe, cwd);
    key_env(&mut cmd, None, None);
    cmd.args(["tasks", "cancel", &task.to_string()]);
    if force {
        cmd.arg("--force");
    }
    run(cmd, DEADLINE).is_some_and(|o| o.ok)
}

pub(super) fn deny(exe: &Path, cwd: &Path, task: i64) -> bool {
    let mut cmd = command(exe, cwd);
    key_env(&mut cmd, None, None);
    cmd.args(["tasks", "deny", &task.to_string()]);
    run(cmd, DEADLINE).is_some_and(|o| o.ok)
}
