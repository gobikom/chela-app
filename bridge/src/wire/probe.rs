//! What the chela a task runs says it can do: `chela doctor --json` reports
//! `approval_channel.available` (the approval channel with `--approval-commands`) and
//! `allow_set_model` (the model can be changed during a task). Anything but a literal `true`
//! is "no": an older chela (exit 2, nothing on stdout), JSON without the field, other text, too
//! much text, no answer in time, a failed spawn. The exit code is not read. Nothing chela wrote
//! is logged or kept.

use std::{
    io::Read as _,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, mpsc},
    time::{Duration, SystemTime},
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

/// `allow_set_model` per file. It is a fact of the program itself, so a "no" in a report is
/// remembered too; a probe that got no report is asked again.
static SET_MODEL: Mutex<Vec<(Key, bool)>> = Mutex::new(Vec::new());

fn set_model_known() -> MutexGuard<'static, Vec<(Key, bool)>> {
    SET_MODEL
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn remember(key: Key, available: bool) {
    put(&mut known(), key, available);
}

fn put(known: &mut Vec<(Key, bool)>, key: Key, available: bool) {
    known.retain(|(k, _)| k.path != key.path);
    if known.len() >= CACHE_MAX {
        known.remove(0);
    }
    known.push((key, available));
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
    /// end in time, or output that is not a report). A chela with no `doctor` at all ends with
    /// nothing on stdout: that is a "no".
    pub(crate) set_model: Option<bool>,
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

    /// A "cannot ask" that is only the lack of an answer: chela is to be asked again.
    pub fn ask_unanswered(&self) -> bool {
        cfg!(target_os = "macos") && self.available != Some(true) && !self.answered()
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
    let cached = |list: &[(Key, bool)]| list.iter().find(|(k, _)| *k == before).map(|(_, a)| *a);
    let available = cached(&known());
    let set_model = cached(&set_model_known());
    let of = Some(before.clone());
    if available.is_some() && set_model.is_some() {
        return ChelaCheck {
            available,
            set_model,
            of,
        };
    }
    let Some(out) = ask(program, wait, before) else {
        return ChelaCheck {
            available,
            set_model,
            of,
        };
    };
    ChelaCheck {
        available: available.or_else(|| Some(says_available(&out))),
        set_model: set_model.or_else(|| read_set_model(&out)),
        of,
    }
}

/// [`look`]'s answer about `set_model` alone.
#[cfg(test)]
pub(crate) fn allows_set_model(program: &Path, wait: Duration) -> Option<bool> {
    look(program, wait).set_model
}

/// Nothing at all is a chela without `doctor`; a JSON object is its report; anything else is not
/// an answer.
fn read_set_model(stdout: &[u8]) -> Option<bool> {
    if stdout.iter().all(u8::is_ascii_whitespace) {
        return Some(false);
    }
    serde_json::from_slice::<serde_json::Value>(stdout)
        .ok()
        .filter(serde_json::Value::is_object)
        .map(|v| v["allow_set_model"] == serde_json::Value::Bool(true))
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
        if let Some(answer) = read_set_model(&out).filter(|_| !out.is_empty()) {
            put(&mut set_model_known(), before, answer);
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
/// joins waits no longer than its own `wait`.
fn shared_report(program: &Path, wait: Duration, key: &Key) -> Option<Vec<u8>> {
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
        let out = report(program, wait);
        flights().retain(|(_, other)| !Arc::ptr_eq(other, &flight));
        *flight.out.lock().unwrap_or_else(PoisonError::into_inner) = Some(out.clone());
        flight.ended.notify_all();
        return out;
    }
    let out = flight.out.lock().unwrap_or_else(PoisonError::into_inner);
    let (out, _) = flight
        .ended
        .wait_timeout_while(out, wait, |out| out.is_none())
        .unwrap_or_else(PoisonError::into_inner);
    out.clone().flatten()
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

/// The whole stdout of `program doctor --json`; `None` if it cannot start, does not end its
/// output within `wait`, or writes more than [`OUTPUT_MAX`]. The child (on unix its whole
/// process group) is killed and reaped before this returns.
fn report(program: &Path, wait: Duration) -> Option<Vec<u8>> {
    let mut cmd = Command::new(program);
    cmd.args(["doctor", "--json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(home) = super::start::chela_home_absolute() {
        cmd.env("CHELA_HOME", home);
    }
    #[cfg(unix)]
    super::start::isolate_probe(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let out = child.stdout.take();
    let (tx, rx) = mpsc::channel();
    let reader = std::thread::Builder::new()
        .name("chela-doctor".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            let read = out.map(|out| out.take(OUTPUT_MAX + 1).read_to_end(&mut bytes));
            if matches!(read, Some(Ok(_))) {
                let _ = tx.send(bytes);
            }
        });
    let answer = reader
        .ok()
        .and_then(|_| rx.recv_timeout(wait).ok())
        .filter(|bytes| bytes.len() as u64 <= OUTPUT_MAX);
    #[cfg(unix)]
    if let Ok(group) = libc::pid_t::try_from(child.id()) {
        // SAFETY: the child leads its own group and is not yet reaped, so the number is still its.
        unsafe { libc::kill(-group, libc::SIGKILL) };
    }
    let _ = child.kill();
    let _ = child.wait();
    answer
}

#[cfg(all(test, unix))]
mod tests;
