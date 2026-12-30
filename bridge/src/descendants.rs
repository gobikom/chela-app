//! Whether a background command of chela's is still running.
//!
//! chela reports no end for a command its `monitor_start` started. From 1.56.0 it starts each
//! command as the leader of a new session (and so of a new process group). The caller looks for
//! those leaders, remembers their pids, and calls a command ended only when its whole process
//! group is empty: what the command left running stays in that group after the leader is gone.
//! The arguments distinguish chela's Claude helper and match announced commands. A command
//! that was over between two looks is never seen.
//!
//! A pid or group number used again by something else only reads as "still running".

/// A session leader under chela, with the arguments it runs with now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Leader {
    pub(crate) pid: i32,
    direct: bool,
    args: Vec<Vec<u8>>,
}

impl Leader {
    /// Matches chela's Claude launch arguments, regardless of the executable name.
    pub(crate) fn is_claude_helper(&self) -> bool {
        let Some((_, args)) = self.args.split_first() else {
            return false;
        };
        let stream_json = [
            b"--output-format".as_slice(),
            b"stream-json",
            b"--input-format",
            b"stream-json",
        ];
        self.direct
            && args
                .windows(4)
                .any(|args| args.iter().map(Vec::as_slice).eq(stream_json))
            && args
                .iter()
                .any(|arg| arg.as_slice() == b"--strict-mcp-config")
            && args.windows(2).any(|args| {
                args[0].as_slice() == b"--mcp-config"
                    && serde_json::from_slice::<serde_json::Value>(&args[1]).is_ok_and(|config| {
                        config["mcpServers"]["chela"]["type"].as_str() == Some("sdk")
                    })
            })
    }

    /// Whether this is the process running `command`: a shell given it as one argument, or the
    /// single program a shell replaced itself with.
    pub(crate) fn runs(&self, command: &str) -> bool {
        !command.is_empty()
            && (self.args.iter().any(|arg| arg == command.as_bytes())
                || self.args.join(&b' ') == command.as_bytes())
    }
}

/// The processes under `chela` that lead a session. Whatever cannot be listed or read is left
/// out, so it is never taken to have been seen.
#[cfg(target_os = "macos")]
pub(crate) fn leaders(chela: u32) -> Vec<Leader> {
    /// The most processes looked at.
    const MOST: usize = 1024;
    fn children(parent: libc::pid_t) -> Vec<libc::pid_t> {
        let mut pids = vec![0 as libc::pid_t; MOST];
        let Ok(bytes) = libc::c_int::try_from(std::mem::size_of_val(pids.as_slice())) else {
            return Vec::new();
        };
        // SAFETY: the buffer is valid for `bytes` bytes.
        unsafe { libc::proc_listchildpids(parent, pids.as_mut_ptr().cast(), bytes) };
        // The buffer started as zeros, so what was written is what is not zero.
        pids.retain(|pid| *pid > 0);
        pids
    }
    let (Ok(chela), Ok(own)) = (
        libc::pid_t::try_from(chela),
        libc::pid_t::try_from(std::process::id()),
    ) else {
        return Vec::new();
    };
    // Only our own child: a number that is no longer chela's is not looked under.
    if !children(own).contains(&chela) {
        return Vec::new();
    }
    let mut left = vec![chela];
    let mut found = Vec::new();
    let mut seen = 0;
    while let Some(parent) = left.pop() {
        for pid in children(parent) {
            seen += 1;
            if seen > MOST {
                return found;
            }
            // SAFETY: `getsid` only reads.
            if unsafe { libc::getsid(pid) } == pid {
                found.push(Leader {
                    pid,
                    direct: parent == chela,
                    args: args(pid).unwrap_or_default(),
                });
            }
            left.push(pid);
        }
    }
    found
}

/// The argument list of a process of this user (`KERN_PROCARGS2`: the count, the program's
/// path, padding, then the arguments, each ended by a zero).
#[cfg(target_os = "macos")]
fn args(pid: libc::pid_t) -> Option<Vec<Vec<u8>>> {
    let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size: libc::size_t = 0;
    // SAFETY: with no buffer, only `size` is written.
    let sized = unsafe {
        libc::sysctl(
            name.as_mut_ptr(),
            3,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if sized != 0 {
        return None;
    }
    let mut buffer = vec![0u8; size];
    // SAFETY: the buffer is valid for `size` bytes.
    let read = unsafe {
        libc::sysctl(
            name.as_mut_ptr(),
            3,
            buffer.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if read != 0 {
        return None;
    }
    buffer.truncate(size);
    let (count, rest) = buffer.split_first_chunk::<4>()?;
    let count = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
    let path_end = rest.iter().position(|b| *b == 0)?;
    let start = path_end + rest[path_end..].iter().position(|b| *b != 0)?;
    Some(
        rest[start..]
            .split(|b| *b == 0)
            .take(count)
            .map(<[u8]>::to_vec)
            .collect(),
    )
}

/// Where processes cannot be listed this way, no command is ever found.
#[cfg(not(target_os = "macos"))]
pub(crate) fn leaders(_chela: u32) -> Vec<Leader> {
    Vec::new()
}

/// Whether no process is left in the group `leader` started. Only "no such process" counts: a
/// group that may not be signalled, or any other answer, is still there.
#[cfg(unix)]
pub(crate) fn group_empty(leader: i32) -> bool {
    // SAFETY: signal 0 sends nothing; it only asks whether the group exists.
    leader > 1
        && unsafe { libc::kill(-leader, 0) } == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(not(unix))]
pub(crate) fn group_empty(_leader: i32) -> bool {
    false
}

/// Whether `leader` still runs and leads its session: closing chela then stops its group.
#[cfg(unix)]
pub(crate) fn leads(leader: i32) -> bool {
    // SAFETY: `getsid` only reads.
    unsafe { libc::getsid(leader) == leader }
}

#[cfg(not(unix))]
pub(crate) fn leads(_leader: i32) -> bool {
    false
}

#[cfg(all(test, target_os = "macos"))]
pub(crate) const CLAUDE_ARGS: [&str; 7] = [
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--strict-mcp-config",
    "--mcp-config",
    r#"{ "mcpServers": { "chela": { "type": "sdk", "name": "chela" } } }"#,
];

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader},
        os::unix::process::CommandExt,
        process::{Child, Command, Stdio},
    };

    /// A stand-in chela with a shell child, direct or nested. Returns once the shell says its pid.
    fn parent(new_session: bool, nested: bool, command: &str, args: &[&str]) -> (Child, i32) {
        let start = r"
            use POSIX;
            my ($session, $nested, @shell) = @ARGV;
            if (fork() == 0) {
                if ($nested && fork() != 0) { wait; exit }
                if ($session) { POSIX::setsid() } else { POSIX::setpgid(0, 0) }
                exec '/bin/sh', '-c', @shell;
            }
            wait; sleep 60;
        ";
        let mut cmd = Command::new("/usr/bin/perl");
        cmd.args([
            "-e",
            start,
            if new_session { "1" } else { "0" },
            if nested { "1" } else { "0" },
            command,
        ])
        .args(args)
        .stdout(Stdio::piped())
        .process_group(0);
        let mut child = cmd.spawn().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        (child, line.trim().parse().unwrap())
    }

    fn kill(pid: i32) {
        // SAFETY: a pid or group this test's own process started.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }

    #[test]
    fn a_session_leader_is_found_by_its_command() {
        let command = "echo $$; sleep 60; true";
        let (mut chela, pid) = parent(true, false, command, &[]);
        let found = leaders(chela.id());
        let leader = found.iter().find(|l| l.pid == pid).unwrap();
        assert!(leader.runs(command));
        assert!(!leader.runs("echo"));
        assert!(!leader.runs(""));
        assert!(leads(pid));
        assert!(!group_empty(pid));
        kill(-pid);
        kill(chela.id() as i32);
        chela.wait().unwrap();
    }

    #[test]
    fn a_child_in_a_group_of_its_own_is_not_a_leader() {
        let (mut chela, pid) = parent(false, false, "echo $$; sleep 60; true", &[]);
        let found = leaders(chela.id());
        kill(-pid);
        kill(chela.id() as i32);
        chela.wait().unwrap();
        assert!(found.is_empty());
    }

    #[test]
    fn only_direct_children_with_the_claude_argument_list_match() {
        let mut args = vec!["wrapper"];
        args.extend(CLAUDE_ARGS);
        for nested in [false, true] {
            let (mut chela, pid) = parent(true, nested, "echo $$; sleep 60; true", &args);
            let found = leaders(chela.id());
            kill(-pid);
            kill(-(chela.id() as i32));
            chela.wait().unwrap();
            let leader = found.iter().find(|l| l.pid == pid).unwrap();
            assert_eq!(leader.is_claude_helper(), !nested);
        }
    }

    #[test]
    fn a_group_outlives_its_leader_until_the_last_member_ends() {
        // The shell says its own pid and its server's, and ends.
        let mut shell = Command::new("/bin/sh");
        shell
            .args(["-c", "sleep 60 >/dev/null 2>&1 & echo $!"])
            .stdout(Stdio::piped())
            .process_group(0);
        let mut shell = shell.spawn().unwrap();
        let leader = shell.id() as i32;
        let mut line = String::new();
        BufReader::new(shell.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let member: i32 = line.trim().parse().unwrap();
        shell.wait().unwrap();
        assert!(!leads(leader));
        assert!(!group_empty(leader), "the server is still in it");
        kill(member);
        // launchd reaps the orphan; there is no event for that.
        while !group_empty(leader) {
            std::thread::yield_now();
        }
    }

    #[test]
    fn a_process_that_is_not_our_child_is_not_looked_under() {
        assert!(leaders(1).is_empty());
    }
}
