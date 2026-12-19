//! `support::write_script` hands back a script `execve` cannot find busy (ETXTBSY, #370).
#![cfg(unix)]
mod support;
use std::process::Command;

/// Linux: exec of a file open for writing is `ExecutableFileBusy`; the helper waits for the
/// writer to close (the event), not for a time.
#[cfg(target_os = "linux")]
#[test]
fn busy_script_becomes_ready_once_the_writer_closes() {
    use std::{fs::OpenOptions, os::unix::fs::PermissionsExt};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("script");
    std::fs::write(&path, "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut writer = Some(OpenOptions::new().write(true).open(&path).unwrap());
    let premise = Command::new(&path).spawn().unwrap_err();
    assert_eq!(premise.kind(), std::io::ErrorKind::ExecutableFileBusy);
    let mut busy = 0;
    support::wait_exec_ready_with(&path, || {
        busy += 1;
        drop(writer.take());
    });
    // At least once: it was busy. Not exactly once: the other test's forkers in this binary can
    // hold a copy of the writer fd for a moment after it is closed (the very race being fixed).
    assert!(busy >= 1, "the script was busy while the writer was open");
    assert!(writer.is_none(), "the writer was closed by the wait");
    Command::new(&path).status().unwrap();
}

/// Writers next to threads that keep forking: no spawn after `write_script` may be busy.
/// Only discriminating on Linux; elsewhere it passes without the race.
#[test]
fn writers_never_hit_etxtbsy_next_to_forkers() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let stop = AtomicBool::new(false);
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                while !stop.load(Ordering::Relaxed) {
                    let _ = Command::new("true")
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status();
                }
            });
        }
        let writers: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    for _ in 0..25 {
                        let dir = tempfile::tempdir().unwrap();
                        let path = dir.path().join("fake-chela");
                        support::write_script(&path, "#!/bin/sh\nexit 0\n");
                        Command::new(&path)
                            .status()
                            .expect("spawn after write_script must not be busy");
                    }
                })
            })
            .collect();
        // A failing writer must still stop the forkers, or the scope never ends.
        let results: Vec<_> = writers.into_iter().map(|w| w.join()).collect();
        stop.store(true, Ordering::Relaxed);
        for r in results {
            r.unwrap();
        }
    });
}
