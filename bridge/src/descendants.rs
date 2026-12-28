//! Whether a chela process still runs a background command.
//!
//! chela reports no end for a command its `monitor_start` started. From 1.56.0 it starts each
//! one as the leader of a new session, and nothing else it keeps running between replies is one.
//! So when no process under chela leads a session, no such command is left. Every doubt (a list
//! or a lookup that fails, a process that is ending) reads as "still running"; the caller then
//! falls back to the command's time limit.

/// `true` only when it is certain that no process under `chela` leads a session.
#[cfg(target_os = "macos")]
pub(crate) fn no_command(chela: u32) -> bool {
    /// More processes than this under one parent, or in the whole tree, is "not certain".
    const MOST: usize = 1024;
    fn children(parent: libc::pid_t) -> Option<Vec<libc::pid_t>> {
        let mut pids = vec![0 as libc::pid_t; MOST];
        let bytes = libc::c_int::try_from(std::mem::size_of_val(pids.as_slice())).ok()?;
        // SAFETY: the buffer is valid for `bytes` bytes, and `errno` is this thread's own.
        let listed = unsafe {
            *libc::__error() = 0;
            libc::proc_listchildpids(parent, pids.as_mut_ptr().cast(), bytes)
        };
        if listed < 0 || (listed == 0 && std::io::Error::last_os_error().raw_os_error() != Some(0))
        {
            return None;
        }
        // The buffer started as zeros, so what was written is what is not zero.
        pids.retain(|pid| *pid > 0);
        (pids.len() < MOST).then_some(pids)
    }
    let (Ok(chela), Ok(own)) = (
        libc::pid_t::try_from(chela),
        libc::pid_t::try_from(std::process::id()),
    ) else {
        return false;
    };
    // Proof that listing works here: chela is this process's own child.
    if !children(own).is_some_and(|own| own.contains(&chela)) {
        return false;
    }
    let mut left = vec![chela];
    let mut seen = 0;
    while let Some(parent) = left.pop() {
        let Some(found) = children(parent) else {
            return false;
        };
        seen += found.len();
        if seen >= MOST {
            return false;
        }
        for pid in found {
            // SAFETY: `getsid` only reads; a pid that is gone gives -1, which counts as running.
            let session = unsafe { libc::getsid(pid) };
            if session == -1 || session == pid {
                return false;
            }
            left.push(pid);
        }
    }
    true
}

/// Where processes cannot be listed this way, nothing is ever certain.
#[cfg(not(target_os = "macos"))]
pub(crate) fn no_command(_chela: u32) -> bool {
    false
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader},
        os::unix::process::CommandExt,
        process::{Child, Command, Stdio},
    };

    /// A "chela": a shell with one child of its own, started with or without a new session.
    fn parent(new_session: bool) -> (Child, i32) {
        let start = if new_session {
            "use POSIX; if (fork() == 0) { POSIX::setsid(); $| = 1; print \"$$\\n\"; sleep 60 } wait"
        } else {
            "if (fork() == 0) { $| = 1; print \"$$\\n\"; sleep 60 } wait"
        };
        let mut cmd = Command::new("/usr/bin/perl");
        cmd.args(["-e", start])
            .stdout(Stdio::piped())
            .process_group(0);
        let mut child = cmd.spawn().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        (child, line.trim().parse().unwrap())
    }

    fn end(mut parent: Child, child: i32) {
        // SAFETY: the pid this test's own process started.
        unsafe { libc::kill(child, libc::SIGKILL) };
        parent.wait().unwrap();
    }

    #[test]
    fn a_child_leading_its_own_session_is_a_running_command() {
        let (chela, command) = parent(true);
        assert!(!no_command(chela.id()));
        end(chela, command);
    }

    #[test]
    fn a_child_in_a_group_of_its_own_is_not_one() {
        // As the Claude Code CLI and MCP servers are started.
        let (chela, other) = parent(false);
        assert!(no_command(chela.id()));
        end(chela, other);
    }

    #[test]
    fn a_process_that_is_not_our_child_is_never_certain() {
        assert!(!no_command(1));
    }
}
