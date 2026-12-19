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

/// Sets the flag on drop, so a panic anywhere (even while spawning threads) still stops forkers.
struct StopOnDrop<'a>(&'a std::sync::atomic::AtomicBool);
impl Drop for StopOnDrop<'_> {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

/// Writers next to threads that keep forking: no spawn after `write_script` may be busy.
/// Only discriminating on Linux; elsewhere it passes without the race.
#[test]
fn writers_never_hit_etxtbsy_next_to_forkers() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    let stop = AtomicBool::new(false);
    let forks = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        let _stop_forkers = StopOnDrop(&stop); // unwind-safe: runs before the scope joins
        for _ in 0..4 {
            scope.spawn(|| {
                while !stop.load(Ordering::Relaxed) {
                    // `/bin/sh -c :` exists everywhere the fakes run; a failure is a real error.
                    Command::new("/bin/sh")
                        .args(["-c", ":"])
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status()
                        .expect("forker must be able to spawn /bin/sh");
                    forks.fetch_add(1, Ordering::Relaxed);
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
        let results: Vec<_> = writers.into_iter().map(|w| w.join()).collect();
        stop.store(true, Ordering::Relaxed);
        for r in results {
            r.unwrap();
        }
    });
    assert!(
        forks.load(Ordering::Relaxed) > 0,
        "the forkers never spawned anything"
    );
}
