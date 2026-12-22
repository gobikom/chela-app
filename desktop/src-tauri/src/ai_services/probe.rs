//! One bounded `chela auth status --json` or `chela --self-test` run (#469). Mirrors
//! `connectors::run`: no shell, closed stdin, the child leads its own process group, and a
//! deadline, a cancel or shutdown stops that group only (SIGTERM, a grace, SIGKILL, bounded
//! reap) while its leader is still unreaped, so the pid is ours.
//!
//! The environment is the inherited one plus an absolute `CHELA_HOME` and the caller's pairs
//! (cached API keys, `CHELA_MODEL`). The pairs are never in argv, never logged. Output is read
//! into memory up to a cap, handed back for classification, and dropped by the caller.
use crate::connectors::run::{Cancel, nonblocking, stop};
use crate::setup_cmd::{Peek, kill_group, peek_exit};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// The most stdout read from one run.
pub(super) const STDOUT_MAX: usize = 64 * 1024;
/// The most stderr read from one run.
pub(super) const STDERR_MAX: usize = 8 * 1024;

static SHUTDOWN: AtomicBool = AtomicBool::new(false);
static ACTIVE: AtomicUsize = AtomicUsize::new(0);

struct Active;

impl Active {
    fn enter() -> Self {
        ACTIVE.fetch_add(1, Ordering::SeqCst);
        Active
    }
}

impl Drop for Active {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Waits until no probe is in flight or `limit` passes. `true`: idle.
pub(crate) fn wait_idle(limit: Duration) -> bool {
    let end = Instant::now() + limit;
    while ACTIVE.load(Ordering::SeqCst) > 0 {
        if Instant::now() >= end {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

/// App shutdown: every probe, now and later, stops its group at once.
pub(crate) fn shutdown() {
    SHUTDOWN.store(true, Ordering::SeqCst);
}

/// How a probe ended. Holds the child's output only for the caller to classify; it has no
/// `Debug`, so it cannot be printed by accident.
pub(super) enum Ran {
    /// It exited. `code` is `None` when a signal ended it.
    Exited {
        code: Option<i32>,
        stdout: Vec<u8>,
        stderr: Vec<u8>,
    },
    /// It did not finish in time, or was cancelled; its group was stopped.
    TimedOut,
    /// It could not be started or observed, or wrote past a cap.
    NotRun,
}

#[cfg(not(unix))]
pub(super) fn run(
    _: &Path,
    _: &[&str],
    _: &[(&'static str, String)],
    _: Duration,
    _: &Cancel,
) -> Ran {
    Ran::NotRun
}

/// Reads what is available now. `Ok(true)`: end of stream. `Err`: over the cap or a read error.
#[cfg(unix)]
fn drain(pipe: &mut impl std::io::Read, out: &mut Vec<u8>, cap: usize) -> Result<bool, ()> {
    let mut buf = [0u8; 4096];
    loop {
        match pipe.read(&mut buf) {
            Ok(0) => return Ok(true),
            Ok(n) => {
                out.extend_from_slice(&buf[..n]);
                if out.len() > cap {
                    return Err(());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return Ok(false),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => return Err(()),
        }
    }
}

#[cfg(unix)]
pub(super) fn run(
    exe: &Path,
    args: &[&str],
    env: &[(&'static str, String)],
    wait: Duration,
    cancel: &Cancel,
) -> Ran {
    // Counted before the shutdown check: shutdown either sees this run and waits, or this run sees it.
    let _active = Active::enter();
    if SHUTDOWN.load(Ordering::SeqCst) {
        return Ran::NotRun;
    }
    let mut command = Command::new(exe);
    if let Some(home) = chela_bridge::wire::chela_home_absolute() {
        command.env("CHELA_HOME", home);
    }
    for (name, value) in env {
        command.env(name, value);
    }
    command
        .args(args)
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut tries = 0;
    let mut child = loop {
        match command.spawn() {
            Ok(child) => break child,
            // ETXTBSY: the file is still open for writing somewhere (an update in progress).
            Err(e) if e.raw_os_error() == Some(26) && tries < 5 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return Ran::NotRun,
        }
    };
    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        stop(child);
        return Ran::NotRun;
    };
    if !nonblocking(&stdout) || !nonblocking_err(&stderr) {
        stop(child);
        return Ran::NotRun;
    }
    let deadline = Instant::now() + wait;
    let (mut out, mut err) = (Vec::new(), Vec::new());
    loop {
        let read = drain(&mut stdout, &mut out, STDOUT_MAX)
            .and_then(|_| drain(&mut stderr, &mut err, STDERR_MAX));
        if read.is_err() {
            stop(child);
            return Ran::NotRun;
        }
        match peek_exit(&mut child) {
            Peek::Exited(_) => {
                // Whatever the leader left running in its group goes with it; the zombie keeps
                // the group id ours until `wait`.
                kill_group(&child);
                let tail = drain(&mut stdout, &mut out, STDOUT_MAX)
                    .and_then(|_| drain(&mut stderr, &mut err, STDERR_MAX));
                let code = child.wait().ok().and_then(|status| status.code());
                return if tail.is_err() {
                    Ran::NotRun
                } else {
                    Ran::Exited {
                        code,
                        stdout: out,
                        stderr: err,
                    }
                };
            }
            Peek::Running => {}
            Peek::Lost => {
                let _ = child.try_wait();
                return Ran::NotRun;
            }
        }
        if cancel.stopped() || SHUTDOWN.load(Ordering::SeqCst) || Instant::now() >= deadline {
            stop(child);
            return Ran::TimedOut;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[cfg(unix)]
fn nonblocking_err(stderr: &std::process::ChildStderr) -> bool {
    use std::os::fd::AsRawFd;
    let fd = stderr.as_raw_fd();
    // SAFETY: plain fcntl calls on a descriptor this run owns.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        flags >= 0 && libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) == 0
    }
}
