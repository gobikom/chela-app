//! One bounded, cancellable `chela mcp ...` run. No shell: an argument vector. stdin is closed, stderr is discarded
//! (chela's own text may hold paths or values and is never read, shown or logged, rule #21). stdout is read by this
//! same loop from a non-blocking pipe, up to a cap, so there is no reader thread that a descendant holding the pipe
//! could keep alive. The environment is inherited, plus an absolute `CHELA_HOME` when the inherited one is relative
//! (the same value a task launch passes, `chela_bridge::wire::chela_home_absolute`).
//!
//! The child leads its own process group. A timeout, a [`Cancel`] or app shutdown ([`shutdown`]) stops the group:
//! SIGTERM first, so chela can run its own cleanup of the connector it started, then SIGKILL after [`TERM_GRACE`].
//! Only the group this run created is signalled, and only while its leader is still unreaped (the pid is ours).
use crate::setup_cmd::{Peek, kill_group, peek_exit, reap_bounded};
use std::ffi::OsString;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// The most stdout read from one run (a long list stays far below this).
pub(super) const STDOUT_MAX: u64 = 256 * 1024;
/// How long chela gets to clean up after SIGTERM before the group is killed.
pub(super) const TERM_GRACE: Duration = Duration::from_millis(500);

static SHUTDOWN: AtomicBool = AtomicBool::new(false);
/// Runs between spawn and reap. [`wait_idle`] waits for it to reach zero.
static ACTIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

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

/// Waits until no run is in flight (each has signalled and reaped its group) or `limit` passes. `true`: idle.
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

/// App shutdown: every run, now and later, stops its group at once.
pub(crate) fn shutdown() {
    SHUTDOWN.store(true, Ordering::SeqCst);
}

/// A handle that stops one run.
#[derive(Clone, Default)]
pub(crate) struct Cancel(Arc<AtomicBool>);

impl Cancel {
    #[cfg(test)]
    pub(crate) fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }

    pub(crate) fn stopped(&self) -> bool {
        self.0.load(Ordering::Acquire) || SHUTDOWN.load(Ordering::SeqCst)
    }
}

/// How a run ended. Never carries stderr.
#[derive(PartialEq, Eq)]
pub(crate) enum Ran {
    /// It exited. `code` is `None` when a signal ended it.
    Exited { code: Option<i32>, stdout: Vec<u8> },
    /// It did not finish within the wait, or was cancelled; its process group was stopped.
    TimedOut,
    /// It could not be started or observed.
    NotRun,
}

impl std::fmt::Debug for Ran {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Exited { code, .. } => f
                .debug_struct("Exited")
                .field("code", code)
                .finish_non_exhaustive(),
            Self::TimedOut => f.write_str("TimedOut"),
            Self::NotRun => f.write_str("NotRun"),
        }
    }
}

#[cfg(not(unix))]
pub(crate) fn run_in(_: &Path, _: &[OsString], _: Duration, _: &Cancel, _: Option<&Path>) -> Ran {
    Ran::NotRun
}

#[cfg(unix)]
pub(crate) fn run_in(
    exe: &Path,
    args: &[OsString],
    wait: Duration,
    cancel: &Cancel,
    cwd: Option<&Path>,
) -> Ran {
    run_capped(exe, args, wait, cancel, cwd, STDOUT_MAX)
}

#[cfg(not(unix))]
pub(crate) fn run_capped(
    _: &Path,
    _: &[OsString],
    _: Duration,
    _: &Cancel,
    _: Option<&Path>,
    _: u64,
) -> Ran {
    Ran::NotRun
}

/// [`run_in`] from the system temp folder (no work folder matters to `chela mcp`).
pub(super) fn run(exe: &Path, args: &[OsString], wait: Duration, cancel: &Cancel) -> Ran {
    run_in(exe, args, wait, cancel, None)
}

#[cfg(unix)]
pub(crate) fn nonblocking(stdout: &std::process::ChildStdout) -> bool {
    use std::os::fd::AsRawFd;
    let fd = stdout.as_raw_fd();
    // SAFETY: plain fcntl calls on a descriptor this run owns.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        flags >= 0 && libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) == 0
    }
}

/// Reads what is available now. `Ok(true)`: end of stream. `Err`: over the cap or a read error.
#[cfg(unix)]
fn drain(
    stdout: &mut std::process::ChildStdout,
    out: &mut Vec<u8>,
    limit: u64,
) -> Result<bool, ()> {
    use std::io::Read;
    let mut buf = [0u8; 8192];
    loop {
        match stdout.read(&mut buf) {
            Ok(0) => return Ok(true),
            Ok(n) => {
                out.extend_from_slice(&buf[..n]);
                if out.len() as u64 > limit {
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
fn term_group(child: &std::process::Child) {
    if let Ok(pgid) = libc::pid_t::try_from(child.id())
        && pgid > 1
    {
        // SAFETY: plain syscall naming this run's own process group, whose leader is not yet reaped (checked by the caller).
        unsafe {
            libc::kill(-pgid, libc::SIGTERM);
        }
    }
}

/// SIGTERM, a grace for chela's own cleanup, then SIGKILL, then a bounded reap. Ownership is
/// checked immediately before EVERY signal: only while the leader is unreaped (still running, or
/// exited and not yet waited for) does its pid stay ours. When `waitid` cannot see the child
/// (`Lost`) someone else may have reaped it and the pid may be reused, so nothing more is signalled.
#[cfg(unix)]
pub(crate) fn stop(mut child: std::process::Child) {
    let owned = |child: &mut std::process::Child| !matches!(peek_exit(child), Peek::Lost);
    if owned(&mut child) {
        term_group(&child);
        let until = Instant::now() + TERM_GRACE;
        while Instant::now() < until {
            match peek_exit(&mut child) {
                Peek::Running => std::thread::sleep(Duration::from_millis(10)),
                Peek::Exited(_) | Peek::Lost => break,
            }
        }
        if owned(&mut child) {
            kill_group(&child);
            // `Child::kill` knows if this handle already reaped the child.
            let _ = child.kill();
        }
    }
    reap_bounded(child);
}

/// One run with `cwd` as its working folder (the system temp folder when `None`): `chela skills` reads project skills from there.
#[cfg(unix)]
pub(crate) fn run_capped(
    exe: &Path,
    args: &[OsString],
    wait: Duration,
    cancel: &Cancel,
    cwd: Option<&Path>,
    limit: u64,
) -> Ran {
    // Counted before the shutdown check: either shutdown sees this run and waits for it, or this run sees shutdown.
    let _active = Active::enter();
    if SHUTDOWN.load(Ordering::SeqCst) {
        return Ran::NotRun;
    }
    let mut command = Command::new(exe);
    if let Some(home) = chela_bridge::wire::chela_home_absolute() {
        command.env("CHELA_HOME", home);
    }
    command
        .args(args)
        .current_dir(cwd.map_or_else(std::env::temp_dir, Path::to_path_buf))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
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
    let Some(mut stdout) = child.stdout.take() else {
        stop(child);
        return Ran::NotRun;
    };
    if !nonblocking(&stdout) {
        stop(child);
        return Ran::NotRun;
    }
    let deadline = Instant::now() + wait;
    let mut out = Vec::new();
    loop {
        let eof = match drain(&mut stdout, &mut out, limit) {
            Ok(eof) => eof,
            Err(()) => {
                stop(child);
                return Ran::NotRun;
            }
        };
        match peek_exit(&mut child) {
            Peek::Exited(_) => {
                // Whatever the leader left running in its group goes with it; the zombie keeps the group id ours until `wait`.
                kill_group(&child);
                let _ = drain(&mut stdout, &mut out, limit);
                let code = child.wait().ok().and_then(|status| status.code());
                return if out.len() as u64 > limit {
                    Ran::NotRun
                } else {
                    Ran::Exited { code, stdout: out }
                };
            }
            Peek::Running => {}
            Peek::Lost => {
                let _ = child.try_wait();
                return Ran::NotRun;
            }
        }
        if cancel.stopped() || Instant::now() >= deadline {
            stop(child);
            return Ran::TimedOut;
        }
        // Nothing to read and still running: a short pause (the loop, not a thread, owns the pipe).
        if !eof {
            std::thread::sleep(Duration::from_millis(5));
        } else {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}
