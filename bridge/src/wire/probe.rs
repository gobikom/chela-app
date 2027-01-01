//! What the chela a task runs says it can do: `chela doctor --json` reports
//! `approval_channel.available` (the approval channel with `--approval-commands`),
//! `allow_set_model` (the model can be changed during a task) and its `version` (live command
//! output). Only a literal `true`, or a version that has it, in a report (a JSON object on
//! stdout, whatever the exit code) is "yes".
//!
//! A chela without `doctor` answers "no" to all: an older chela takes it for an unknown
//! argument (a `usage` error event on stdout, exit 10), and exit 2 with nothing on stdout means
//! the same. Everything else is no answer, to be asked again: a crash or a signal, other text,
//! too much text, nothing in time, a failed spawn. Nothing chela wrote is logged or kept.

use std::{
    io::Read as _,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, mpsc},
    time::{Duration, Instant, SystemTime},
};

/// How long one `chela doctor --json` may take.
pub(crate) const PROBE_WAIT: Duration = Duration::from_secs(3);
/// More than this on stdout is not the report.
const OUTPUT_MAX: u64 = 64 * 1024;
/// Binaries remembered at once; a launch uses one.
const CACHE_MAX: usize = 8;

/// One executable as it is on disk now: a replaced or rewritten file gets another key.
#[derive(Clone, PartialEq, Eq, Debug)]
struct Key {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    file: (u64, u64),
    changed: (i64, i64),
}

fn key(path: &Path) -> Option<Key> {
    let meta = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    let (file, changed) = {
        use std::os::unix::fs::MetadataExt as _;
        ((meta.dev(), meta.ino()), (meta.ctime(), meta.ctime_nsec()))
    };
    #[cfg(not(unix))]
    let (file, changed) = ((0, 0), (0, 0));
    Some(Key {
        path: path.to_owned(),
        len: meta.len(),
        modified: meta.modified().ok(),
        file,
        changed,
    })
}

/// Only `true` answers and refusals at a start are remembered; every other answer is asked again.
static KNOWN: Mutex<Vec<(Key, bool)>> = Mutex::new(Vec::new());

fn known() -> MutexGuard<'static, Vec<(Key, bool)>> {
    KNOWN
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// What a report says about the program itself.
#[derive(Clone, Copy)]
struct Facts {
    set_model: bool,
    chat_commands: bool,
    tool_progress: bool,
    prompt_files: bool,
}

/// [`Facts`] per file. They do not change while the file does not, so a "no" in a report is
/// remembered too; a probe that got no report is asked again.
static FACTS: Mutex<Vec<(Key, Facts)>> = Mutex::new(Vec::new());

fn facts_known() -> MutexGuard<'static, Vec<(Key, Facts)>> {
    FACTS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn remember(key: Key, available: bool) {
    put(&mut known(), key, available);
}

fn put<T>(known: &mut Vec<(Key, T)>, key: Key, answer: T) {
    known.retain(|(k, _)| k.path != key.path);
    if known.len() >= CACHE_MAX {
        known.remove(0);
    }
    known.push((key, answer));
}

/// `program` is the resolved path the task launch executes.
#[cfg(test)]
pub(crate) fn available(program: &Path, wait: Duration) -> bool {
    let Some(before) = key(program) else {
        return false;
    };
    if let Some((_, answer)) = known().iter().find(|(k, _)| *k == before) {
        return *answer;
    }
    ask(program, wait, before).is_some_and(|out| says_available(&out))
}

/// What one task start needs to know about its chela, from at most one `doctor` run. The
/// default is no answer about no file.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct ChelaCheck {
    /// The approval channel. `None`: no answer.
    pub(crate) available: Option<bool>,
    /// `--allow-set-model` and the `set_model` frame. `None`: the check did not work (no run, no
    /// end in time, a crash, or output that is not a report). A chela with no `doctor` is a "no".
    pub(crate) set_model: Option<bool>,
    /// Whether `doctor` explicitly supports `--allow-chat-commands`.
    pub(crate) chat_commands: bool,
    /// Whether it accepts `--include-tool-progress`. Without an answer it is not given the flag.
    pub(crate) tool_progress: bool,
    /// Whether the binary explicitly advertises native prompt pictures in `doctor`.
    pub(crate) prompt_files: bool,
    /// The file that was asked, as it was before it was asked.
    of: Option<Key>,
}

/// Without the file: its path goes into no log.
impl std::fmt::Debug for ChelaCheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChelaCheck")
            .field("available", &self.available)
            .field("set_model", &self.set_model)
            .finish_non_exhaustive()
    }
}

impl ChelaCheck {
    /// Whether this binary advertised native pictures in its prompt protocol.
    pub fn supports_prompt_files(&self) -> bool {
        self.prompt_files
    }

    /// Whether `doctor` gave a report (or showed there is none).
    pub fn answered(&self) -> bool {
        self.set_model.is_some()
    }

    /// Whether a new task here may be told to ask before commands. `None`: there is no such
    /// choice (Linux, where every task has the channel).
    pub fn ask_support(&self) -> Option<bool> {
        match std::env::consts::OS {
            "linux" => None,
            "macos" => Some(self.available == Some(true)),
            _ => Some(false),
        }
    }

    /// A "cannot ask" that is only the lack of an answer: chela is to be asked again. A
    /// remembered `set_model` answer says nothing about the channel.
    pub fn ask_unanswered(&self) -> bool {
        cfg!(target_os = "macos") && self.available.is_none()
    }

    /// This answer if `program` is still the file that gave it, else no answer.
    pub(crate) fn of_program(self, program: &Path) -> Self {
        if self.of.is_some() && self.of == key(program) {
            self
        } else {
            Self::default()
        }
    }
}

/// `program` is the resolved path the task launch executes.
pub(crate) fn look(program: &Path, wait: Duration) -> ChelaCheck {
    let Some(before) = key(program) else {
        return ChelaCheck::default();
    };
    let available = known().iter().find(|(k, _)| *k == before).map(|(_, a)| *a);
    let facts = facts_known()
        .iter()
        .find(|(k, _)| *k == before)
        .map(|(_, f)| *f);
    let of = Some(before.clone());
    let (available, facts) = if available.is_some() && facts.is_some() {
        (available, facts)
    } else if let Some(out) = ask(program, wait, before) {
        (
            available.or_else(|| Some(says_available(&out))),
            facts.or_else(|| read_facts(&out)),
        )
    } else {
        (available, facts)
    };
    ChelaCheck {
        available,
        set_model: facts.map(|f| f.set_model),
        chat_commands: facts.is_some_and(|f| f.chat_commands),
        tool_progress: facts.is_some_and(|f| f.tool_progress),
        prompt_files: facts.is_some_and(|f| f.prompt_files),
        of,
    }
}

/// [`look`]'s answer about `set_model` alone.
#[cfg(test)]
pub(crate) fn allows_set_model(program: &Path, wait: Duration) -> Option<bool> {
    look(program, wait).set_model
}

/// What [`report`] gave: nothing is a chela without `doctor`, a JSON object is its report.
fn read_facts(stdout: &[u8]) -> Option<Facts> {
    if stdout.iter().all(u8::is_ascii_whitespace) {
        return Some(Facts {
            set_model: false,
            chat_commands: false,
            tool_progress: false,
            prompt_files: false,
        });
    }
    serde_json::from_slice::<serde_json::Value>(stdout)
        .ok()
        .filter(serde_json::Value::is_object)
        .map(|v| Facts {
            set_model: v["allow_set_model"] == serde_json::Value::Bool(true),
            chat_commands: v["allow_chat_commands"] == serde_json::Value::Bool(true),
            tool_progress: v["version"]
                .as_str()
                .is_some_and(super::start::supports_tool_progress),
            prompt_files: v["prompt_files"] == true,
        })
}

/// One `doctor` run, remembering what it answered. Nothing is remembered when the file changed
/// while it answered.
fn ask(program: &Path, wait: Duration, before: Key) -> Option<Vec<u8>> {
    let out = shared_report(program, wait, &before)?;
    if key(program).as_ref() == Some(&before) {
        if says_available(&out) {
            remember(before.clone(), true);
        }
        // Only a report is remembered; a chela that printed nothing is asked again.
        if let Some(facts) = read_facts(&out).filter(|_| !out.is_empty()) {
            put(&mut facts_known(), before, facts);
        }
    }
    Some(out)
}

/// A `doctor` run that others can wait for: its output, once it has ended.
#[derive(Default)]
struct Flight {
    out: Mutex<Option<Option<Vec<u8>>>>,
    ended: Condvar,
}

/// The runs under way, at most one per file.
static FLIGHTS: Mutex<Vec<(Key, Arc<Flight>)>> = Mutex::new(Vec::new());

fn flights() -> MutexGuard<'static, Vec<(Key, Arc<Flight>)>> {
    FLIGHTS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// [`report`], run once for callers that ask about the same file at the same time. A caller that
/// joins waits no longer than its own `wait`; when the run it joined gives nothing, it asks
/// again (or joins a newer run) in the time it has left.
fn shared_report(program: &Path, wait: Duration, key: &Key) -> Option<Vec<u8>> {
    let deadline = Instant::now() + wait;
    let mut left = wait;
    loop {
        let (flight, leads) = {
            let mut flights = flights();
            match flights.iter().find(|(k, _)| k == key) {
                Some((_, flight)) => (flight.clone(), false),
                None => {
                    let flight = Arc::new(Flight::default());
                    flights.push((key.clone(), flight.clone()));
                    (flight, true)
                }
            }
        };
        if leads {
            let out = report(program, left);
            flights().retain(|(_, other)| !Arc::ptr_eq(other, &flight));
            *flight.out.lock().unwrap_or_else(PoisonError::into_inner) = Some(out.clone());
            flight.ended.notify_all();
            return out;
        }
        let out = flight.out.lock().unwrap_or_else(PoisonError::into_inner);
        let (out, _) = flight
            .ended
            .wait_timeout_while(out, left, |out| out.is_none())
            .unwrap_or_else(PoisonError::into_inner);
        match &*out {
            Some(Some(out)) => return Some(out.clone()),
            // Still running: our own time is up.
            None => return None,
            Some(None) => {}
        }
        left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
    }
}

/// How many callers hold the run now under way for `program`.
#[cfg(test)]
fn callers(program: &Path) -> usize {
    let key = key(program);
    flights()
        .iter()
        .find(|(k, _)| Some(k) == key.as_ref())
        .map_or(0, |(_, flight)| Arc::strong_count(flight) - 1)
}

/// chela refused the flags at a start although it said it had them: "no" for this file.
pub(crate) fn refused(program: &Path) {
    if let Some(key) = key(program) {
        remember(key, false);
    }
}

/// `true` only for a JSON object whose `approval_channel.available` is the boolean `true`.
fn says_available(stdout: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(stdout)
        .is_ok_and(|v| v["approval_channel"]["available"] == serde_json::Value::Bool(true))
}

/// The `doctor` runs under way, so an app that is quitting can end them.
struct Runs(Mutex<Live>);

struct Live {
    stopped: bool,
    /// The process group of each run. Its leader is not reaped while it is listed, so the number
    /// is still its.
    groups: Vec<u32>,
}

static RUNS: Runs = Runs::new();

impl Runs {
    const fn new() -> Self {
        Self(Mutex::new(Live {
            stopped: false,
            groups: Vec::new(),
        }))
    }

    fn live(&self) -> MutexGuard<'_, Live> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Spawns and lists under one lock: a stop sees this run, or this run sees the stop.
    fn spawn(&self, cmd: &mut Command) -> Option<Child> {
        let mut live = self.live();
        if live.stopped {
            return None;
        }
        let child = cmd.spawn().ok()?;
        live.groups.push(child.id());
        Some(child)
    }

    /// Takes `child`, not yet reaped, off the list and ends its group.
    fn end(&self, child: &Child) {
        let mut live = self.live();
        live.groups.retain(|group| *group != child.id());
        kill_group(child.id());
    }

    fn stop(&self) {
        let mut live = self.live();
        live.stopped = true;
        live.groups.iter().copied().for_each(kill_group);
    }
}

/// Ends every `doctor` run and starts no more: the app is quitting.
pub(crate) fn shutdown() {
    RUNS.stop();
}

/// Only for a group whose leader is our child and not yet reaped.
fn kill_group(group: u32) {
    #[cfg(unix)]
    if let Ok(group) = libc::pid_t::try_from(group) {
        // SAFETY: a signal to a group of our own; see the callers.
        unsafe { libc::kill(-group, libc::SIGKILL) };
    }
    #[cfg(not(unix))]
    let _ = group;
}

/// Whether `child` has ended. It is not reaped.
#[cfg(unix)]
fn ended(child: &mut Child) -> bool {
    // SAFETY: an all-zero `siginfo_t` is valid; `waitid` only writes into it, for our own child,
    // and WNOWAIT leaves the child to be reaped later.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::waitid(
            libc::P_PID,
            child.id(),
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    if rc != 0 {
        return std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR);
    }
    // SAFETY: reads a field of the siginfo we hold.
    unsafe { info.si_pid() != 0 }
}

#[cfg(not(unix))]
fn ended(child: &mut Child) -> bool {
    !matches!(child.try_wait(), Ok(None))
}

/// The answer in one finished run: the report, or nothing for a chela without `doctor`. `code`
/// is `None` for a child ended by a signal.
fn answer(stdout: Vec<u8>, code: Option<i32>) -> Option<Vec<u8>> {
    let blank = stdout.iter().all(u8::is_ascii_whitespace);
    let usage = || {
        let first = stdout.split(|b| *b == b'\n').next().unwrap_or_default();
        serde_json::from_slice::<serde_json::Value>(first)
            .is_ok_and(|v| v["type"] == "error" && v["code"] == "usage")
    };
    if (code == Some(2) && blank) || (code == Some(10) && usage()) {
        return Some(Vec::new());
    }
    serde_json::from_slice::<serde_json::Value>(&stdout)
        .is_ok_and(|v| v.is_object())
        .then_some(stdout)
}

/// [`answer`] of one `program doctor --json`; `None` also if it cannot start, does not end its
/// output within `wait`, or writes more than [`OUTPUT_MAX`]. The child (on unix its whole
/// process group) is killed and reaped before this returns.
fn report(program: &Path, wait: Duration) -> Option<Vec<u8>> {
    report_in(&RUNS, program, wait)
}

fn report_in(runs: &Runs, program: &Path, wait: Duration) -> Option<Vec<u8>> {
    let (out, code) = query(runs, program, "doctor", &[], wait)?;
    answer(out, code)
}

/// Read-only hints for offered models, not authority for deciding what a running child can take.
pub fn model_pictures(
    program: &Path,
    names: &[String],
    wait: Duration,
) -> crate::models::PictureModels {
    if !(1..=600).contains(&names.len()) || names.iter().any(|id| crate::models::check(id).is_err())
    {
        return Default::default();
    }
    let Some(program) = super::start::resolve_chela(program) else {
        return Default::default();
    };
    let args: Vec<_> = std::iter::once("--pictures")
        .chain(names.iter().map(String::as_str))
        .collect();
    let Some((out, Some(0))) = query(&RUNS, &program, "models", &args, wait) else {
        return Default::default();
    };
    crate::models::PictureModels::read(&out)
}

fn query(
    runs: &Runs,
    program: &Path,
    command: &str,
    args: &[&str],
    wait: Duration,
) -> Option<(Vec<u8>, Option<i32>)> {
    let mut cmd = Command::new(program);
    cmd.arg(command)
        .args(args)
        .arg("--json")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(home) = super::start::chela_home_absolute() {
        cmd.env("CHELA_HOME", home);
    }
    #[cfg(unix)]
    super::start::isolate_probe(&mut cmd);
    let deadline = Instant::now() + wait;
    let mut child = runs.spawn(&mut cmd)?;
    let out = child.stdout.take();
    let (tx, rx) = mpsc::channel();
    let reader = std::thread::Builder::new()
        .name(format!("chela-{command}"))
        .spawn(move || {
            let mut bytes = Vec::new();
            let read = out.map(|out| out.take(OUTPUT_MAX + 1).read_to_end(&mut bytes));
            if matches!(read, Some(Ok(_))) {
                let _ = tx.send(bytes);
            }
        });
    let out = reader
        .ok()
        .and_then(|_| rx.recv_timeout(wait).ok())
        .filter(|bytes| bytes.len() as u64 <= OUTPUT_MAX);
    // The output can end before the process does; its exit code is its own only if it is left
    // to end by itself.
    while out.is_some() && !ended(&mut child) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(2));
    }
    runs.end(&child);
    let _ = child.kill();
    let code = child.wait().ok().and_then(|status| status.code());
    out.map(|out| (out, code))
}

#[cfg(test)]
#[test]
fn prompt_files_must_be_literal_true() {
    for report in [
        b"".as_slice(),
        br#"{}"#,
        br#"{"prompt_files":false}"#,
        br#"{"prompt_files":"true"}"#,
    ] {
        assert!(!read_facts(report).unwrap().prompt_files);
    }
    assert!(
        read_facts(br#"{"prompt_files":true}"#)
            .unwrap()
            .prompt_files
    );
}

#[cfg(all(test, unix))]
mod tests;
