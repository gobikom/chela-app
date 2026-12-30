//! The running `chela orchestrate` processes, one per list, each started by this app in its own
//! process group. A child is reaped only while the registry is locked, so a signal sent under the
//! lock can never reach a recycled process id.
//!
//! - **Stop**: SIGTERM to the group; chela ends the job it is on (as failed, for good) and exits,
//!   leaving the jobs not started. After [`STOP_WAIT`] the group is killed.
//! - **Quit**: SIGKILL, to the group and to every process started under it, so the job being done
//!   stays resumable and nothing is left running.
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// How long a stopped chela may take to end before it is killed.
pub(super) const STOP_WAIT: Duration = Duration::from_secs(20);
/// What chela says when another process is driving the same batch.
const BUSY: &str = "is driving batch";
const STDERR_CAP: usize = 16 * 1024;

/// How a run that is over ended.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Exit {
    /// Another chela is driving this list; this one did nothing.
    Busy,
    /// It ended with jobs done, failed or waiting: the report has the rest.
    Ran,
    /// It ended with an error of its own.
    Failed,
    /// chela refused the work folder; it did nothing.
    Refused,
}

struct Driver {
    generation: u64,
    child: Child,
    stopping: bool,
    /// Jobs that read as being worked on when this run started (job number to attempt): until
    /// their attempt moves, chela is waiting to take them over.
    resumed: HashMap<u32, u64>,
    cancelling: HashSet<u32>,
    lang: crate::notify::Lang,
}

#[derive(Default)]
struct Inner {
    running: HashMap<String, Driver>,
    /// How each list's last run ended, and which run that was.
    ended: HashMap<String, (Exit, u64)>,
    watched: HashMap<String, Watched>,
    generation: u64,
    closed: bool,
}

#[derive(Default)]
pub(super) struct Drivers {
    inner: Mutex<Inner>,
    changed: Condvar,
    /// One per list, see [`Drivers::list_lock`].
    lists: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Called when a request finds its list held by another.
    #[cfg(all(test, target_os = "macos"))]
    pub(super) waiting: Mutex<Option<Box<dyn Fn() + Send>>>,
}

#[derive(Default, Clone)]
pub(super) struct View {
    pub running: bool,
    pub stopping: bool,
    pub resumed: HashMap<u32, u64>,
    pub cancelling: HashSet<u32>,
    pub exit: Option<Exit>,
    /// Which run `exit` is of; 0 with none.
    pub ran: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum StartError {
    Running,
    Closed,
    Spawn,
}

/// Called once, off the registry lock's thread, when a run is over and the app is not quitting.
pub(super) type OnEnd = Box<dyn FnOnce(Exit) + Send>;

/// Whether chela's record shows every job of the list closed. Asked off the registry lock.
pub(super) type Settled = Box<dyn FnOnce() -> bool + Send>;

/// What one read shows of a run this app is not running.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Sight {
    /// A live worker holds a job; the process its lease names, when it names one.
    Working(Option<libc::pid_t>),
    /// Jobs are left and no worker holds one: it is gone, or it is between two jobs.
    Quiet,
    /// chela could not be asked. Never read as gone.
    Unknown,
    /// No run can be going on: nothing is left that one would do, or its end was seen.
    Over,
}

/// What the reads so far come to.
#[derive(Clone, Copy, Default)]
pub(super) struct Follow {
    /// A worker was seen, and not enough quiet reads since to say it is gone.
    pub elsewhere: bool,
    /// Another read may still change what is said.
    pub checking: bool,
    /// chela could not be asked and no worker was seen before.
    pub unsure: bool,
}

/// Quiet reads in a row before a run counts as gone.
pub(super) const QUIET_READS: u32 = 4;
/// The same while the process last seen holding a job still exists: a long gap between jobs.
/// Bounded, since its number can pass to another process. Reads that could not ask end here too.
pub(super) const QUIET_READS_ALIVE: u32 = 60;

#[derive(Default)]
struct Watched {
    seen: bool,
    pid: Option<libc::pid_t>,
    quiet: u32,
    /// Reads in a row that could not ask.
    unknown: u32,
}

/// chela's exit for "some job did not finish well", which it also uses for errors of its own.
const UNFINISHED_EXIT: i32 = 1;

impl Drivers {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Held by whatever starts, drops or removes one list, from its first check to its last
    /// write, so none of them acts on what another is changing.
    pub(super) fn list_lock(&self, id: &str) -> Arc<Mutex<()>> {
        let mut lists = self.lists.lock().unwrap_or_else(PoisonError::into_inner);
        lists.entry(id.to_owned()).or_default().clone()
    }

    pub(super) fn hold<'a>(&self, lock: &'a Mutex<()>) -> MutexGuard<'a, ()> {
        #[cfg(all(test, target_os = "macos"))]
        if lock.try_lock().is_err()
            && let Some(waiting) = self
                .waiting
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .as_ref()
        {
            waiting();
        }
        lock.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn view(&self, id: &str) -> View {
        let inner = self.lock();
        match inner.running.get(id) {
            Some(d) => View {
                running: true,
                stopping: d.stopping,
                resumed: d.resumed.clone(),
                cancelling: d.cancelling.clone(),
                exit: None,
                ran: 0,
            },
            None => {
                let ended = inner.ended.get(id);
                View {
                    exit: ended.map(|e| e.0),
                    ran: ended.map_or(0, |e| e.1),
                    ..View::default()
                }
            }
        }
    }

    /// The page language of a running list, for the Quit warning; `None`: nothing runs.
    pub(super) fn running_lang(&self) -> Option<crate::notify::Lang> {
        self.lock().running.values().next().map(|d| d.lang)
    }

    #[allow(clippy::too_many_arguments)] // one start: what to run and what to tell about it
    pub(super) fn start(
        self: &Arc<Self>,
        id: &str,
        mut command: Command,
        resumed: HashMap<u32, u64>,
        lang: crate::notify::Lang,
        before_spawn: impl FnOnce() -> bool,
        settled: Settled,
        on_end: OnEnd,
    ) -> Result<(), StartError> {
        let mut inner = self.lock();
        if inner.closed {
            return Err(StartError::Closed);
        }
        if inner.running.contains_key(id) {
            return Err(StartError::Running);
        }
        if !before_spawn() {
            return Err(StartError::Spawn);
        }
        command.stdout(Stdio::null()).stderr(Stdio::piped());
        let mut child = command.spawn().map_err(|_| StartError::Spawn)?;
        let said = Arc::new(Mutex::new(Vec::new()));
        let (drained, at_end) = std::sync::mpsc::channel::<()>();
        if let Some(mut from) = child.stderr.take() {
            let said = said.clone();
            std::thread::spawn(move || {
                let mut chunk = [0u8; 4096];
                while let Ok(n @ 1..) = from.read(&mut chunk) {
                    let mut said = said.lock().unwrap_or_else(PoisonError::into_inner);
                    let room = STDERR_CAP.saturating_sub(said.len());
                    said.extend_from_slice(&chunk[..n.min(room)]);
                }
                let _ = drained.send(());
            });
        }
        inner.generation += 1;
        let generation = inner.generation;
        let pid = child.id();
        inner.ended.remove(id);
        inner.watched.remove(id);
        inner.running.insert(
            id.to_owned(),
            Driver {
                generation,
                child,
                stopping: false,
                resumed,
                cancelling: HashSet::new(),
                lang,
            },
        );
        drop(inner);
        let drivers = self.clone();
        let id = id.to_owned();
        std::thread::spawn(move || {
            // Exit 1 alone does not say whether the run failed: the record does.
            let ran_out = wait_exited(pid) == Some(UNFINISHED_EXIT) && settled();
            // A process chela started may still hold the pipe: what was said by now is enough.
            let _ = at_end.recv_timeout(Duration::from_millis(500));
            let said =
                String::from_utf8_lossy(&said.lock().unwrap_or_else(PoisonError::into_inner))
                    .into_owned();
            let mut inner = drivers.lock();
            if inner.running.get(&id).map(|d| d.generation) != Some(generation) {
                return; // killed at Quit, which already took it
            }
            let Some(mut driver) = inner.running.remove(&id) else {
                return;
            };
            // Anything it left in its group goes with it, before the group id is free.
            kill_tree(driver.child.id());
            let code = driver.child.wait().ok().and_then(|s| s.code());
            let exit = match code {
                _ if super::engine::refused_folder(code, &said) => Exit::Refused,
                Some(2) if said.contains(BUSY) => Exit::Busy,
                Some(0 | 7 | 10 | 130) => Exit::Ran,
                Some(UNFINISHED_EXIT) if ran_out => Exit::Ran,
                _ if driver.stopping => Exit::Ran,
                _ => Exit::Failed,
            };
            inner.ended.insert(id, (exit, generation));
            // Under the lock: a new start of this list waits until this run's end is recorded.
            on_end(exit);
            drivers.changed.notify_all();
        });
        Ok(())
    }

    /// Asks the run to end (SIGTERM). `false`: nothing runs.
    pub(super) fn stop(self: &Arc<Self>, id: &str, wait: Duration) -> bool {
        let mut inner = self.lock();
        let Some(driver) = inner.running.get_mut(id) else {
            return false;
        };
        driver.stopping = true;
        signal_group(driver.child.id(), libc::SIGTERM);
        let generation = driver.generation;
        drop(inner);
        let drivers = self.clone();
        let id = id.to_owned();
        std::thread::spawn(move || {
            let inner = drivers.lock();
            let (inner, waited) = drivers
                .changed
                .wait_timeout_while(inner, wait, |i| {
                    i.running
                        .get(&id)
                        .is_some_and(|d| d.generation == generation)
                })
                .unwrap_or_else(PoisonError::into_inner);
            if waited.timed_out()
                && let Some(driver) = inner.running.get(&id)
                && driver.generation == generation
            {
                kill_tree(driver.child.id()); // the waiter thread reaps it
            }
        });
        true
    }

    /// Takes in one read of a list this app is not running. Reads are counted, not time.
    pub(super) fn follow(
        &self,
        id: &str,
        sight: Sight,
        alive: impl Fn(libc::pid_t) -> bool,
    ) -> Follow {
        let mut inner = self.lock();
        if sight == Sight::Over {
            inner.watched.remove(id);
            return Follow::default();
        }
        let watched = inner.watched.entry(id.to_owned()).or_default();
        match sight {
            Sight::Working(pid) => {
                *watched = Watched {
                    seen: true,
                    pid,
                    quiet: 0,
                    unknown: 0,
                };
            }
            Sight::Quiet => {
                watched.quiet = watched.quiet.saturating_add(1);
                watched.unknown = 0;
            }
            Sight::Unknown => watched.unknown = watched.unknown.saturating_add(1),
            Sight::Over => {}
        }
        let there = watched.pid.is_some_and(alive);
        let limit = if there {
            QUIET_READS_ALIVE
        } else {
            QUIET_READS
        };
        if watched.quiet >= limit {
            watched.seen = false;
            watched.pid = None;
        }
        // After so many failed reads in a row the page stops reading by itself.
        let given_up = watched.unknown >= QUIET_READS_ALIVE;
        let elsewhere = watched.seen && (there || !given_up);
        let checking = watched.quiet < limit && !given_up;
        Follow {
            elsewhere,
            checking,
            unsure: sight == Sight::Unknown && !elsewhere && checking,
        }
    }

    /// Only the run the read saw: one that ended since then has not been said yet.
    pub(super) fn forget_busy(&self, id: &str, ran: u64) {
        let mut inner = self.lock();
        if inner.ended.get(id) == Some(&(Exit::Busy, ran)) {
            inner.ended.remove(id);
        }
    }

    pub(super) fn set_cancelling(&self, id: &str, job: u32, on: bool) {
        if let Some(driver) = self.lock().running.get_mut(id) {
            if on {
                driver.cancelling.insert(job);
            } else {
                driver.cancelling.remove(&job);
            }
        }
    }

    /// Quit: every run is killed and reaped now, and no new one starts. No `on_end` runs, so each
    /// list stays marked as running, which is how the next launch knows the app closed on it.
    pub(super) fn kill_all(&self) {
        let mut inner = self.lock();
        inner.closed = true;
        for (_, driver) in inner.running.drain() {
            kill_tree(driver.child.id());
            crate::setup_cmd::reap_bounded(driver.child);
        }
        self.changed.notify_all();
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(super) fn wait_idle(&self, id: &str) {
        let inner = self.lock();
        let _inner = self
            .changed
            .wait_while(inner, |i| i.running.contains_key(id))
            .unwrap_or_else(PoisonError::into_inner);
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(super) fn pid(&self, id: &str) -> Option<u32> {
        self.lock().running.get(id).map(|d| d.child.id())
    }
}

/// Blocks until the child has exited, without reaping it (or until it is no longer ours).
/// The exit code of a child that ended by itself.
fn wait_exited(pid: u32) -> Option<i32> {
    // SAFETY: an all-zero siginfo_t is valid; waitid only writes into it and, with WNOWAIT, does
    // not reap.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        let rc =
            unsafe { libc::waitid(libc::P_PID, pid, &mut info, libc::WEXITED | libc::WNOWAIT) };
        if rc == 0 {
            // SAFETY: waitid filled it for a child that ended, which is what has a status.
            return (info.si_code == libc::CLD_EXITED).then(|| unsafe { info.si_status() });
        }
        if std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            return None;
        }
    }
}

fn signal(pid: libc::pid_t, sig: libc::c_int) {
    // SAFETY: a plain syscall; callers pass only their own unreaped child, its group, or a
    // process found under it.
    unsafe {
        libc::kill(pid, sig);
    }
}

fn signal_group(leader: u32, sig: libc::c_int) {
    if let Ok(pgid) = libc::pid_t::try_from(leader)
        && pgid > 1
    {
        signal(-pgid, sig);
    }
}

/// SIGKILL to the leader's group and to every process started under it, including one that made
/// its own group. The group is frozen first so nothing new appears while the tree is read.
fn kill_tree(leader: u32) {
    signal_group(leader, libc::SIGSTOP);
    let mut found: Vec<libc::pid_t> = Vec::new();
    if let Ok(pid) = libc::pid_t::try_from(leader) {
        let mut queue = vec![pid];
        while let Some(parent) = queue.pop() {
            for child in children(parent) {
                if child > 1 && !found.contains(&child) && found.len() < 4096 {
                    signal(child, libc::SIGSTOP);
                    found.push(child);
                    queue.push(child);
                }
            }
        }
    }
    for pid in found {
        signal(pid, libc::SIGKILL);
    }
    signal_group(leader, libc::SIGKILL);
}

#[cfg(target_os = "macos")]
fn children(parent: libc::pid_t) -> Vec<libc::pid_t> {
    let mut pids = [0 as libc::pid_t; 1024];
    let size = std::mem::size_of_val(&pids) as libc::c_int;
    // SAFETY: the buffer is ours and its true size is passed.
    let n = unsafe { libc::proc_listchildpids(parent, pids.as_mut_ptr().cast(), size) };
    if n <= 0 {
        return Vec::new();
    }
    // The unused part of the buffer stays zero, whatever unit the count is in.
    pids.into_iter().filter(|p| *p > 0).collect()
}

/// Job lists are offered on macOS only; elsewhere the group signal is all there is.
#[cfg(not(target_os = "macos"))]
fn children(_: libc::pid_t) -> Vec<libc::pid_t> {
    Vec::new()
}
