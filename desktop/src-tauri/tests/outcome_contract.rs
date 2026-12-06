//! #41: a caller that discards a meaningful native transition outcome of `life.rs` is diagnosed
//! by `unused_must_use`. Each case compiles a tiny crate around the real `src/life.rs` with
//! `rustc`; std only, so the probe needs no native toolkit. The control handles every outcome
//! and must compile, so a failing case is the lint, not a broken harness.
use std::path::PathBuf;
use std::process::Command;

const LIFE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/life.rs");

/// A scratch directory this invocation created: removed on drop, never one it did not create.
struct Scratch(PathBuf);

impl Scratch {
    /// `create_dir` (not `create_dir_all`) fails if the path already exists, so a leftover or
    /// foreign directory is reported, never reused or deleted.
    fn create(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("chela-outcome-{}-{name}", std::process::id()));
        std::fs::create_dir(&dir)
            .unwrap_or_else(|e| panic!("{name}: cannot create scratch dir {dir:?}: {e}"));
        Self(dir)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Compiles `body` as `main` next to `mod life;` under `deny(unused_must_use)`: (success, stderr).
fn compile(name: &str, body: &str) -> (bool, String) {
    let scratch = Scratch::create(name);
    let dir = &scratch.0;
    let src = dir.join("main.rs");
    let text = format!(
        "#![deny(unused_must_use)]\n#![allow(dead_code)]\n#[path = {LIFE:?}]\nmod life;\nuse life::{{Activated, Life, Stop}};\n\
         fn main() {{\n    let l = Life::<u8, u8>::default();\n    let _ = l.prepare(|| Ok::<_, ()>((7, ())));\n{body}\n}}\n"
    );
    std::fs::write(&src, text).unwrap();
    let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
    let out = Command::new(rustc)
        .args([
            "--edition=2024",
            "--crate-type=bin",
            "--emit=metadata",
            "--out-dir",
        ])
        .arg(dir)
        .arg(&src)
        .output()
        .expect("rustc runs");
    (
        out.status.success(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

/// Fails with exactly one error, the unused-result lint naming `what` (no E-coded error such as
/// an unresolved import or a private item).
fn rejects(name: &str, body: &str, what: &str) {
    let (ok, err) = compile(name, body);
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
}

#[test]
fn every_outcome_handled_compiles() {
    let (ok, err) = compile(
        "control",
        "    match l.activate(|s| Err((s, String::from(\"refused\")))) {\n\
         \x20       Activated::Refused(s, _) => drop(Stop::<u8, u8>::Startup(s)),\n\
         \x20       Activated::Published | Activated::Late => {}\n    }\n\
         \x20   if !l.revealed() {}\n\
         \x20   if let Some(stop) = l.setup_closed() { let _ = stop; }\n\
         \x20   let _ = l.end();",
    );
    assert!(ok, "the explicit-handling control must compile\n{err}");
}

#[test]
fn an_ignored_end_is_rejected() {
    rejects("end", "    l.end();", "unused `Stop` that must be used");
}

#[test]
fn an_ignored_activation_is_rejected() {
    rejects(
        "activate",
        "    l.activate(|s| Err((s, String::from(\"refused\"))));",
        "unused `Activated` that must be used",
    );
}

#[test]
fn an_ignored_setup_close_is_rejected() {
    rejects(
        "setup_closed",
        "    l.setup_closed();",
        "setup_closed` that must be used",
    );
}

#[test]
fn an_ignored_reveal_is_rejected() {
    rejects(
        "revealed",
        "    l.revealed();",
        "revealed` that must be used",
    );
}
