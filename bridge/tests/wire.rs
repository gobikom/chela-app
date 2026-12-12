#![cfg(unix)]
use chela_bridge::wire::{self, SUPPORTED};
use serde_json::json;
use std::{os::unix::fs::PermissionsExt, path::Path};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

// Writes a fake chela (a sh script) that insists on the host's exact argv tail from `--model m1`
// to `--cwd .` (`--sandbox P` and `--approval-channel` present exactly when the host constants
// say so, absent otherwise), then plays `output`.
async fn run(output: &str) -> Result<wire::Wire> {
    static SPAWN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = SPAWN.lock().await; // avoids ETXTBSY from parallel exec of fresh scripts
    let dir = tempfile::tempdir()?;
    let child = dir.path().join("fake-chela");
    let mut tail = String::from("--model m1");
    if let Some(p) = wire::DEFAULT_SANDBOX {
        tail.push_str(" --sandbox ");
        tail.push_str(p.as_arg());
    }
    if wire::APPROVAL_CHANNEL {
        tail.push_str(" --approval-channel");
    }
    tail.push_str(" --cwd .");
    let script = format!(
        "#!/bin/sh\ncase \"$*\" in *'{tail}') ;; *) exit 3 ;; esac\nread -r init\nread -r probe\ncase \"$probe\" in *'\"id\":\"probe-0\"'*) ;; *) exit 2 ;; esac\ncat <<'EOT'\n{output}\nEOT\n"
    );
    std::fs::write(&child, script)?;
    std::fs::set_permissions(&child, std::fs::Permissions::from_mode(0o700))?;
    let wire = wire::start(&child, dir.path(), "m1").await;
    drop(dir);
    wire
}

fn start(version: Option<&str>) -> String {
    json!({"type":"process_start","seq":0,"version":version}).to_string()
}
const ACK: &str =
    r#"{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}"#;

/// Also proves the host's exact argv tail: sandbox preset and approval-channel flag (see `run`).
#[tokio::test]
async fn ready_with_a_supported_version_and_the_model_flag() {
    let wire = run(&format!("{}\n{ACK}", start(Some("1.50.0"))))
        .await
        .unwrap();
    assert_eq!(wire.start["version"], "1.50.0");
}

#[tokio::test]
async fn b14_unsupported_or_missing_version_is_refused() {
    for v in [
        Some("1.48.9"),
        Some("1.49.9"),
        Some("2.0.0"),
        Some("garbage"),
        None,
    ] {
        let err = run(&format!("{}\n{ACK}", start(v)))
            .await
            .err()
            .unwrap()
            .to_string();
        assert!(
            err.contains("unsupported chela version") && err.contains(SUPPORTED),
            "{err}"
        );
    }
}

#[tokio::test]
async fn b12_non_fatal_error_does_not_fail_readiness_but_a_fatal_one_does() {
    let soft = r#"{"type":"error","fatal":false,"code":"policy_waived"}"#;
    assert!(
        run(&format!("{}\n{soft}\n{ACK}", start(Some("1.50.0"))))
            .await
            .is_ok()
    );
    let hard = r#"{"type":"error","code":"provider_auth"}"#;
    let err = run(&format!("{}\n{hard}\n{ACK}", start(Some("1.50.0"))))
        .await
        .err()
        .unwrap()
        .to_string();
    assert!(err.contains("provider_auth"), "{err}");
}

#[tokio::test]
async fn b15_bad_json_is_dropped_and_an_oversized_line_ends_the_stream() {
    let mut w = run(&format!(
        "{}\n{ACK}\nnot json\n{}",
        start(Some("1.50.0")),
        "x".repeat(wire::MAX_LINE + 10)
    ))
    .await
    .unwrap();
    assert_eq!(w.events.next_event().await.unwrap()["type"], "invalid_json");
    let end = w.events.next_event().await.unwrap();
    assert_eq!(
        (end["type"].clone(), end["reason"].clone()),
        (json!("process_end"), json!("line_too_long"))
    );
    assert!(w.events.next_event().await.is_none());
}

#[tokio::test]
async fn approval_channel_refusal_is_a_fixed_setup_error() {
    let refusal = r#"{"seq":0,"type":"error","code":"usage","fatal":true,"message":"--approval-channel refused: SYNTHETIC_DETAIL /secret/path"}"#;
    let err = run(refusal).await.err().unwrap().to_string();
    assert!(err.starts_with(wire::APPROVAL_CHANNEL_REFUSED), "{err}");
    assert!(
        !err.contains("SYNTHETIC_DETAIL") && !err.contains("/secret/path"),
        "{err}"
    );
}

#[tokio::test]
async fn approval_channel_unrecognised_refusal_keeps_the_generic_error() {
    let other = r#"{"seq":0,"type":"error","code":"other","fatal":true,"message":"--approval-channel refused: SYNTHETIC_DETAIL"}"#;
    let err = run(other).await.err().unwrap().to_string();
    assert!(
        err.starts_with("expected process_start at seq 0; got error (code=other)"),
        "{err}"
    );
    assert!(
        !err.contains("SYNTHETIC_DETAIL") && !err.contains("refused"),
        "{err}"
    );
}

/// Verbatim seq-0/seq-1 stdout of chela 1.49.4 on macOS started with --approval-channel.
#[tokio::test]
async fn approval_channel_real_chela_refusal_is_the_fixed_setup_error() {
    let real = concat!(
        r#"{"seq":0,"ts":"2026-12-09T10:32:08.461Z","agent":"chela","type":"error","code":"usage","fatal":true,"message":"--approval-channel refused: it requires Linux (kernel.yama.ptrace_scope >= 1 and prctl(PR_SET_DUMPABLE, 0)); this OS has neither"}"#,
        "\n",
        r#"{"seq":1,"ts":"2026-12-09T10:32:08.462Z","agent":"chela","type":"turn_end","stop_reason":"error"}"#
    );
    let err = run(real).await.err().unwrap().to_string();
    assert!(err.starts_with(wire::APPROVAL_CHANNEL_REFUSED), "{err}");
    assert!(!err.contains("PR_SET_DUMPABLE"), "{err}");
}

#[tokio::test]
async fn sandbox_refusal_is_a_fixed_setup_error() {
    let refusal = r#"{"seq":0,"type":"error","code":"usage","fatal":true,"message":"--sandbox: SYNTHETIC_DETAIL /secret/path"}"#;
    let err = run(refusal).await.err().unwrap().to_string();
    assert!(err.starts_with(wire::SANDBOX_REFUSED), "{err}");
    assert!(
        !err.contains("SYNTHETIC_DETAIL") && !err.contains("/secret/path"),
        "{err}"
    );
}

/// Verbatim seq-0/seq-1 stdout of chela 1.49.4 on macOS started with `--sandbox bogus`.
#[tokio::test]
async fn sandbox_real_chela_refusal_is_the_fixed_setup_error() {
    let real = concat!(
        r#"{"seq":0,"ts":"2026-12-09T10:40:00.000Z","agent":"chela","type":"error","code":"usage","fatal":true,"message":"--sandbox: expected read-only, workspace-write, or danger-full-access"}"#,
        "\n",
        r#"{"seq":1,"ts":"2026-12-09T10:40:00.001Z","agent":"chela","type":"turn_end","stop_reason":"error"}"#
    );
    let err = run(real).await.err().unwrap().to_string();
    assert!(err.starts_with(wire::SANDBOX_REFUSED), "{err}");
    assert!(!err.contains("expected read-only"), "{err}");
}

#[tokio::test]
async fn sandbox_unrecognised_refusal_keeps_the_generic_error() {
    let other = r#"{"seq":0,"type":"error","code":"other","fatal":true,"message":"--sandbox: SYNTHETIC_DETAIL"}"#;
    let err = run(other).await.err().unwrap().to_string();
    assert!(
        err.starts_with("expected process_start at seq 0; got error (code=other)"),
        "{err}"
    );
    assert!(!err.contains("SYNTHETIC_DETAIL"), "{err}");
}

/// The chela 1.49.4 downgrade frame (home path replaced) is non-fatal and stays buffered.
#[tokio::test]
async fn sandbox_downgrade_warning_does_not_fail_readiness() {
    let downgrade = r#"{"seq":1,"ts":"2026-12-09T10:41:00.000Z","agent":"chela","type":"error","code":"sandbox_confinement_downgraded","fatal":false,"message":"operator sandbox preset 'workspace-write': secret path inside workspace: /home/someone/.codex/auth.json"}"#;
    let mut w = run(&format!("{}\n{downgrade}\n{ACK}", start(Some("1.50.0"))))
        .await
        .unwrap();
    let event = w.events.next_event().await.unwrap();
    assert_eq!(event["code"], "sandbox_confinement_downgraded");
    assert_eq!(event["fatal"], false);
}

/// #200 step 2/3: chela's text in `process_start.version`, a rejected probe ack's `reason`, a
/// fatal error's `code`, a `process_end` reason or an unexpected first frame never reaches a
/// startup error; the fixed prefixes the desktop app matches (`reason_code`) stay.
#[tokio::test]
async fn startup_errors_never_repeat_chela_text() {
    const MARKER: &str = "ac21_marker";
    let fatal = format!(r#"{{"type":"error","code":"{MARKER}","message":"{MARKER}"}}"#);
    let cases = [
        (
            format!("{}\n{ACK}", start(Some(MARKER))),
            "unsupported chela version (found unreadable; need ",
        ),
        (
            format!("{}\n{ACK}", start(Some("1.0.0-acmarker21"))),
            "unsupported chela version (found 1.0.0; need ",
        ),
        (
            format!("{}\n{ACK}", start(Some("9.0.0+acmarker21"))),
            "unsupported chela version (found 9.0.0; need ",
        ),
        (
            format!(
                "{}\n{}",
                start(Some("1.50.0")),
                json!({"type":"input_ack","input_id":"probe-0","status":"rejected","reason":MARKER})
            ),
            "readiness probe rejected: other",
        ),
        (
            format!("{}\n{fatal}\n{ACK}", start(Some("1.50.0"))),
            "chela startup failed: other",
        ),
        (
            format!(
                "{}\n{fatal}\n{}",
                start(Some("1.50.0")),
                json!({"type":"process_end","reason":MARKER})
            ),
            "chela ended before readiness: other",
        ),
        (
            format!(
                "{}\n{}",
                start(Some("1.50.0")),
                json!({"type":"process_end","reason":MARKER})
            ),
            "chela ended before readiness: no cause reported",
        ),
        (
            json!({"type":MARKER,"seq":0}).to_string(),
            "expected process_start at seq 0; got other",
        ),
        (
            fatal.clone(),
            "expected process_start at seq 0; got error (code=other)",
        ),
        (format!("{{\"{MARKER}\""), "invalid chela startup JSON: eof"),
        (MARKER.to_owned(), "invalid chela startup JSON: syntax"),
    ];
    for (output, expected) in cases {
        let err = run(&output).await.err().unwrap().to_string();
        assert!(err.starts_with(expected), "{output}\n=> {err}");
        let lower = err.to_lowercase();
        // `acmarker21`: semver allows no `_` in a pre-release or build tag.
        assert!(
            !lower.contains(MARKER) && !lower.contains("acmarker21"),
            "{output}\n=> {err}"
        );
    }
}

/// #200 step 1: chela's stderr is piped and drained, never inherited. A chela that writes far
/// more than a pipe holds to stderr is not blocked by it, and its events still arrive.
#[tokio::test]
async fn a_chatty_stderr_is_drained_and_never_blocks_chela() {
    // ~1 MiB of stderr each time, well over any pipe buffer: before readiness (between
    // `process_start` and the probe ack, inside the startup bound) and again after it.
    let flood = "i=0; while [ $i -lt 2048 ]; do printf '%0512d\\n' 0 >&2; i=$((i+1)); done";
    let mut w = run(&format!(
        "{}\nEOT\n{flood}\ncat <<'EOT'\n{ACK}\nEOT\n{flood}\ncat <<'EOT'\n{}",
        start(Some("1.50.0")),
        json!({"type":"message","text":"after the flood"})
    ))
    .await
    .expect("a stderr flood before readiness must not stall the handshake");
    let event = tokio::time::timeout(std::time::Duration::from_secs(10), w.events.next_event())
        .await
        .expect("chela was blocked on its stderr")
        .unwrap();
    assert_eq!(event["text"], "after the flood");
}

/// `wire::start` applies the launch folder rules (#196): a folder others can change, or one
/// that does not exist, is refused with the fixed text and nothing is spawned; the home folder
/// and its ancestors are refused like the app's launch folder.
#[tokio::test]
async fn start_refuses_folders_the_launch_policy_refuses() {
    use chela_bridge::folder;
    let dir = tempfile::tempdir().unwrap();
    let child = dir.path().join("fake-chela");
    std::fs::write(&child, "#!/bin/sh\ntouch \"$0.ran\"\n").unwrap();
    std::fs::set_permissions(&child, std::fs::Permissions::from_mode(0o700)).unwrap();
    let shared = dir.path().join("shared");
    std::fs::create_dir(&shared).unwrap();
    std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o777)).unwrap();
    let mut cases = vec![
        (shared.clone(), folder::LAUNCH_FOLDER_SHARED),
        (dir.path().join("gone"), folder::LAUNCH_FOLDER_UNAVAILABLE),
        (Path::new("/").to_owned(), folder::LAUNCH_FOLDER_REFUSED),
    ];
    if wire::DEFAULT_SANDBOX.is_some_and(|p| p != wire::SandboxPreset::ReadOnly)
        && let Some(home) = std::env::home_dir()
    {
        cases.push((home, folder::LAUNCH_FOLDER_REFUSED));
    }
    // `/tmp` itself is shared (sticky, world-writable).
    cases.push((Path::new("/tmp").to_owned(), folder::LAUNCH_FOLDER_SHARED));
    for (cwd, text) in cases {
        let error = wire::start(&child, &cwd, "m1")
            .await
            .err()
            .expect("refused");
        assert_eq!(error.to_string(), text, "{cwd:?}");
    }
    assert!(
        !dir.path().join("fake-chela.ran").exists(),
        "nothing was spawned"
    );
}

/// A fake chela that plays `output` at once, before reading anything (no argv check): it closes
/// its stdin first, so the bridge's auth line and probe may find no reader at all.
async fn run_unread(output: &str) -> Result<wire::Wire> {
    static SPAWN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = SPAWN.lock().await;
    let dir = tempfile::tempdir()?;
    let child = dir.path().join("fake-chela");
    let script = format!("#!/bin/sh\nexec 0<&-\ncat <<'EOT'\n{output}\nEOT\n");
    std::fs::write(&child, script)?;
    std::fs::set_permissions(&child, std::fs::Permissions::from_mode(0o700))?;
    let wire = wire::start(&child, dir.path(), "m1").await;
    drop(dir);
    wire
}

/// codex #255 M1: chela writes its frames and exits before it reads the probe. Whether the
/// probe write then fails (no reader) or lands in the pipe, the fixed sign-in cause it reported
/// survives: process_end, the fatal error first, or stdout closing after it.
#[tokio::test]
async fn a_sign_in_cause_survives_a_chela_that_never_read_the_probe() {
    let start = start(Some("1.50.0"));
    let fatal =
        |code: &str| json!({"type":"error","code":code,"fatal":true,"message":"SECRET_MSG"});
    let end = json!({"type":"process_end","reason":"SECRET_REASON"});
    // Which of the bridge's two sign-in texts comes back depends on whether the probe write
    // raced chela's exit (it failed: "ended before readiness") or landed in the pipe (the
    // frames were read in order). Both are sign-in texts the desktop matches whole.
    let cases = [
        (
            format!("{start}\n{}\n{end}", fatal("provider_auth")),
            "provider_auth",
        ),
        (
            format!("{start}\n{}", fatal("token_expired")),
            "token_expired",
        ),
        (fatal("provider_auth").to_string(), "provider_auth"),
    ];
    for (output, cause) in cases {
        let ended = format!("chela ended before readiness: {cause}");
        let failed = format!("chela startup failed: {cause}");
        for _ in 0..5 {
            let err = run_unread(&output).await.err().unwrap().to_string();
            assert!(err == ended || err == failed, "{output}\n=> {err}");
            assert!(!err.contains("SECRET"), "{err}");
        }
    }
}

/// Without a recognised sign-in cause the failure stays generic (never readiness).
#[tokio::test]
async fn no_sign_in_cause_keeps_the_generic_failure() {
    let start = start(Some("1.50.0"));
    let cases = [
        format!(
            "{start}\n{}\n{}",
            json!({"type":"error","code":"provider_init"}),
            json!({"type":"process_end"})
        ),
        format!(
            "{start}\n{}",
            json!({"type":"error","fatal":false,"code":"provider_auth"})
        ),
        json!({"type":"error","code":"usage"}).to_string(),
        start.clone(),
    ];
    for output in cases {
        let err = run_unread(&output).await.err().unwrap().to_string();
        assert!(
            !err.contains("provider_auth") && !err.contains("token_expired"),
            "{output}\n=> {err}"
        );
    }
}
