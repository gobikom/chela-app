//! Test-only: write a fake chela script that `execve` can never find busy (ETXTBSY, #370/#381).
//!
//! A minimal copy of `tests/support`'s `write_script` (an integration-test crate cannot be
//! shared with the library's unit tests). While a test writes its script, another test thread
//! may `fork()` and inherit the write fd until its `exec`; `execve` of a file open for writing
//! anywhere then fails with ETXTBSY. One successful probe exec proves no process holds a write
//! fd on this inode and none can open a new one (the only writer is closed), so the later real
//! spawn cannot be busy. The probe passes `PROBE_ARG` as the first argument, which makes the
//! script exit at once; an argument (unlike an env var) cannot leak in from the caller's
//! environment, and the product never passes it.
use std::{
    io::ErrorKind,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

/// First argument that makes a fake chela exit at once (an exec probe); real launches never pass it.
const PROBE_ARG: &str = "--chela-fake-probe-7f3a9c1e";

/// Writes an executable fake-chela `script` (must start with `#!/bin/sh\n`) to `path` and returns
/// only once `execve` of it is known to work.
pub(crate) fn write_script(path: &Path, script: &str) {
    let rest = script
        .strip_prefix("#!/bin/sh\n")
        .expect("a fake chela starts with #!/bin/sh");
    let script = format!("#!/bin/sh\n[ \"$1\" != \"{PROBE_ARG}\" ] || exit 0\n{rest}");
    std::fs::write(path, script).unwrap(); // the write fd is closed on return
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
    wait_exec_ready(path);
}

/// Retries a probe exec of `path` while it is busy (ETXTBSY); hang guard 10 s.
fn wait_exec_ready(path: &Path) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match Command::new(path)
            .arg(PROBE_ARG)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
        {
            Ok(_) => return, // the exit status is irrelevant: it ran
            Err(e) if e.kind() == ErrorKind::ExecutableFileBusy => {
                assert!(
                    Instant::now() < deadline,
                    "{} still busy after 10 s",
                    path.display()
                );
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(e) => panic!("cannot exec {}: {e}", path.display()),
        }
    }
}
