//! One bounded `chela mcp ...` run. No shell: an argument vector. stdin is closed, stderr is discarded
//! (chela's own text may hold paths or values and is never read, shown or logged, rule #21), stdout is
//! read up to a cap on its own thread. The environment is inherited, so chela resolves `CHELA_HOME`
//! exactly as it does for a task. On Unix the child leads its own process group and a timeout kills that
//! group (only what this run started).
use crate::setup_cmd::{Peek, kill_group, peek_exit, reap_bounded};
use std::ffi::OsString;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The most stdout read from one run (a long list stays far below this).
pub(super) const STDOUT_MAX: u64 = 256 * 1024;

/// How a run ended. Never carries stderr.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Ran {
    /// It exited. `code` is `None` when a signal ended it.
    Exited { code: Option<i32>, stdout: Vec<u8> },
    /// It did not finish within the wait; its process group was killed.
    TimedOut,
    /// It could not be started or observed.
    NotRun,
}

pub(super) fn run(exe: &Path, args: &[OsString], wait: Duration) -> Ran {
    let mut command = Command::new(exe);
    command
        .args(args)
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
            Err(_) => return Ran::NotRun,
        }
    };
    let deadline = Instant::now() + wait;
    let (tx, rx) = std::sync::mpsc::channel();
    if let Some(stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut out = Vec::new();
            let read = stdout.take(STDOUT_MAX + 1).read_to_end(&mut out);
            let _ = tx.send(read.ok().map(|_| out));
        });
    } else {
        drop(tx);
    }
    let mut exited = false;
    let mut output: Option<Option<Vec<u8>>> = None;
    loop {
        match peek_exit(&mut child) {
            Peek::Exited(_) => exited = true,
            Peek::Running => {}
            Peek::Lost => {
                let _ = child.try_wait();
                return Ran::NotRun;
            }
        }
        if output.is_none() {
            match rx.try_recv() {
                Ok(read) => output = Some(read),
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
                Err(std::sync::mpsc::TryRecvError::Disconnected) => output = Some(None),
            }
        }
        if let (true, Some(read)) = (exited, &output) {
            let code = child.wait().ok().and_then(|status| status.code());
            return match read {
                Some(out) if out.len() as u64 <= STDOUT_MAX => Ran::Exited {
                    code,
                    stdout: out.clone(),
                },
                _ => Ran::NotRun,
            };
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    kill_group(&child);
    let _ = child.kill();
    reap_bounded(child);
    Ran::TimedOut
}
