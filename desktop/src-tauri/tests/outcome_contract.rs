//! #41: a caller that discards a meaningful native transition outcome of `life.rs` is diagnosed
//! by `unused_must_use`. Each case compiles a tiny crate around the real `src/life.rs` with
//! `rustc`; std only, so the probe needs no native toolkit. The control handles every outcome
//! and must compile, so a failing case is the lint, not a broken harness.
use std::path::Path;
use std::process::{Command, Output};
use std::{ffi::OsStr, io};
use tempfile::TempDir;

const LIFE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/life.rs");

/// Only the private directory allocated by this fixture is registered for cleanup.
struct Scratch(Option<TempDir>);

impl Scratch {
    fn create(name: &str) -> Self {
        let mut builder = tempfile::Builder::new();
        let prefix = format!("chela-outcome-{name}-");
        builder.prefix(&prefix);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let dir = builder
            .tempdir()
            .unwrap_or_else(|e| panic!("{name}: cannot create private scratch dir: {e}"));
        Self(Some(dir))
    }

    fn path(&self) -> &Path {
        self.0.as_ref().expect("owned scratch directory").path()
    }

    fn close(self) -> io::Result<()> {
        self.close_with(TempDir::close)
    }

    fn close_with(mut self, remove: impl FnOnce(TempDir) -> io::Result<()>) -> io::Result<()> {
        // Disarm before removing: an explicit error must not cause a second removal from Drop.
        remove(self.0.take().expect("owned scratch directory"))
    }
}

#[cfg(unix)]
#[test]
fn scratch_never_grants_group_or_other_access() {
    use std::os::unix::fs::PermissionsExt;
    let scratch = Scratch::create("owner-only");
    let mode = scratch.path().metadata().unwrap().permissions().mode();
    assert_eq!(mode & 0o077, 0, "private scratch mode: {mode:o}");
    scratch.close().unwrap();
}

/// Compiles `body` as `main` next to `mod life;` under `deny(unused_must_use)`: (success, stderr).
fn compile(name: &str, body: &str) -> io::Result<(bool, String)> {
    let scratch = Scratch::create(name);
    let dir = scratch.path();
    let src = dir.join("main.rs");
    let text = format!(
        "#![deny(unused_must_use)]\n#![allow(dead_code)]\n#[path = {LIFE:?}]\nmod life;\nuse life::{{Activated, Life, Stop}};\n\
         fn main() {{\n    let l = Life::<u8, u8>::default();\n    let _ = l.prepare(|| Ok::<_, ()>((7, ())));\n{body}\n}}\n"
    );
    let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
    let compiled = run_compiler(name, &rustc, dir, &src, &text);
    let out = cleaned_compile(name, compiled, scratch.close())?;
    Ok((
        out.status.success(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

fn run_compiler(
    name: &str,
    rustc: &OsStr,
    dir: &Path,
    src: &Path,
    text: &str,
) -> io::Result<Output> {
    std::fs::write(src, text).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!("{name}: write compiler input: {error}"),
        )
    })?;
    let tool = if rustc == "rustc" {
        "rustc on PATH"
    } else {
        "configured rustc"
    };
    Command::new(rustc)
        .args([
            "--edition=2024",
            "--crate-type=bin",
            "--emit=metadata",
            "--out-dir",
        ])
        .arg(dir)
        .arg(src)
        .output()
        .map_err(|error| io::Error::new(error.kind(), format!("{name}: start {tool}: {error}")))
}

#[test]
fn compiler_setup_errors_preserve_step_and_kind_after_owned_cleanup() {
    for (file, expected) in [
        ("absent/main.rs", "write compiler input"),
        ("main.rs", "start configured rustc"),
    ] {
        let scratch = Scratch::create("setup-error");
        let dir = scratch.path().to_owned();
        let program = dir.join("missing-rustc");
        let result = run_compiler(
            "probe",
            program.as_os_str(),
            &dir,
            &dir.join(file),
            "fn main() {}",
        );
        let error = cleaned_compile("probe", result, scratch.close()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert!(
            error
                .to_string()
                .starts_with(&format!("probe: {expected}:"))
        );
        assert!(!dir.exists());
    }
}

fn cleaned_compile(
    name: &str,
    compiled: io::Result<Output>,
    cleanup: io::Result<()>,
) -> io::Result<Output> {
    match (compiled, cleanup) {
        (result, Ok(())) => result,
        (Ok(out), Err(cleanup)) => Err(io::Error::new(
            cleanup.kind(),
            format!(
                "{name}: compiler status: {}; scratch cleanup failed: {cleanup}; compiler stderr: {}",
                out.status,
                String::from_utf8_lossy(&out.stderr)
            ),
        )),
        (Err(compile), Err(cleanup)) => Err(io::Error::new(
            cleanup.kind(),
            format!(
                "{name}: compile operation failed: {compile}; scratch cleanup failed: {cleanup}"
            ),
        )),
    }
}

#[test]
fn compile_and_cleanup_errors_are_both_reported() {
    let error = cleaned_compile(
        "dual failure",
        Err(io::Error::other("rustc launch failed")),
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "removal denied",
        )),
    )
    .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert_eq!(
        error.to_string(),
        "dual failure: compile operation failed: rustc launch failed; scratch cleanup failed: removal denied"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn nonzero_compiler_status_is_reported_with_cleanup_failure() {
    use std::os::unix::process::ExitStatusExt;
    let out = Output {
        status: std::process::ExitStatus::from_raw(7 << 8),
        stdout: Vec::new(),
        stderr: b"distinctive rustc diagnostic".to_vec(),
    };
    let error =
        cleaned_compile("probe", Ok(out), Err(io::Error::other("removal denied"))).unwrap_err();
    assert!(error.to_string().contains("exit status: 7"));
    assert!(error.to_string().contains("distinctive rustc diagnostic"));
    assert!(
        error
            .to_string()
            .contains("scratch cleanup failed: removal denied")
    );
}

#[test]
fn owned_scratch_cleanup_removes_only_the_owned_directory() -> io::Result<()> {
    let neighbor = Scratch::create("neighbor");
    let scratch = Scratch::create("owned");
    let path = scratch.path().to_owned();
    std::fs::write(path.join("fixture"), b"owned")?;
    scratch.close()?;
    assert!(!path.exists());
    assert!(neighbor.path().is_dir());
    neighbor.close()
}

#[test]
fn a_scratch_removal_error_is_returned_without_retry() -> io::Result<()> {
    let scratch = Scratch::create("failed-removal");
    let path = scratch.path().to_owned();
    let mut retained = None;
    let err = scratch
        .close_with(|dir| {
            retained = Some(dir);
            Err(io::Error::from(io::ErrorKind::PermissionDenied))
        })
        .expect_err("must report the removal failure");
    assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
    assert!(path.is_dir(), "Drop must not retry an explicit close");
    retained.expect("test retains the original owner").close()
}

#[test]
fn unwind_removes_the_owned_scratch() {
    let scratch = Scratch::create("unwind");
    let path = scratch.path().to_owned();
    let result = std::panic::catch_unwind(move || {
        let _scratch = scratch;
        panic!("fixture unwind");
    });
    assert!(result.is_err());
    assert!(!path.exists());
}

/// Fails with exactly one error, the unused-result lint naming `what` (no E-coded error such as
/// an unresolved import or a private item).
fn rejects(name: &str, body: &str, what: &str) -> io::Result<()> {
    let (ok, err) = compile(name, body)?;
    assert!(!ok, "{name}: an ignored outcome compiled\n{err}");
    assert!(err.contains(what), "{name}: expected `{what}`\n{err}");
    assert!(
        err.contains("aborting due to 1 previous error"),
        "{name}: more than the lint\n{err}"
    );
    assert!(
        !err.contains("error[E"),
        "{name}: a coded error, not the lint\n{err}"
    );
    Ok(())
}

#[test]
fn every_outcome_handled_compiles() -> io::Result<()> {
    let (ok, err) = compile(
        "control",
        "    match l.activate(|s| Err((s, String::from(\"refused\")))) {\n\
         \x20       Activated::Refused(s, _) => drop(Stop::<u8, u8>::Startup(s)),\n\
         \x20       Activated::Published | Activated::Late => {}\n    }\n\
         \x20   if !l.revealed() {}\n\
         \x20   if let Some(stop) = l.setup_closed() { let _ = stop; }\n\
         \x20   let _ = l.end();",
    )?;
    assert!(ok, "the explicit-handling control must compile\n{err}");
    Ok(())
}

#[test]
fn an_ignored_end_is_rejected() -> io::Result<()> {
    rejects("end", "    l.end();", "unused `Stop` that must be used")
}

#[test]
fn an_ignored_activation_is_rejected() -> io::Result<()> {
    rejects(
        "activate",
        "    l.activate(|s| Err((s, String::from(\"refused\"))));",
        "unused `Activated` that must be used",
    )
}

#[test]
fn an_ignored_setup_close_is_rejected() -> io::Result<()> {
    rejects(
        "setup_closed",
        "    l.setup_closed();",
        "setup_closed` that must be used",
    )
}

#[test]
fn an_ignored_reveal_is_rejected() -> io::Result<()> {
    rejects(
        "revealed",
        "    l.revealed();",
        "revealed` that must be used",
    )
}
