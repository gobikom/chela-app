#![cfg(unix)]
use chela_bridge::wire::{self, SUPPORTED};
use serde_json::json;
use std::{os::unix::fs::PermissionsExt, path::Path};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

// Writes a fake chela (a sh script) that insists on `--model m1` and the host's approval-channel
// argv (required after the model on Linux, absent elsewhere), then plays `output`.
async fn run(output: &str) -> Result<wire::Wire> {
    static SPAWN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = SPAWN.lock().await; // avoids ETXTBSY from parallel exec of fresh scripts
    let dir = tempfile::tempdir()?;
    let child = dir.path().join("fake-chela");
    let flag = if cfg!(target_os = "linux") {
        "*'--model m1'*'--approval-channel'*) ;;"
    } else {
        "*'--approval-channel'*) exit 3 ;; *'--model m1'*) ;;"
    };
    let script = format!(
        "#!/bin/sh\ncase \"$*\" in {flag} *) exit 3 ;; esac\nread -r init\nread -r probe\ncase \"$probe\" in *'\"id\":\"probe-0\"'*) ;; *) exit 2 ;; esac\ncat <<'EOT'\n{output}\nEOT\n"
    );
    std::fs::write(&child, script)?;
    std::fs::set_permissions(&child, std::fs::Permissions::from_mode(0o700))?;
    wire::start(&child, Path::new("/tmp"), "m1").await
}

fn start(version: Option<&str>) -> String {
    json!({"type":"process_start","seq":0,"version":version}).to_string()
}
const ACK: &str =
    r#"{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}"#;

/// Also proves the host's approval-channel flag (see `run`).
#[tokio::test]
async fn ready_with_a_supported_version_and_the_model_flag() {
    let wire = run(&format!("{}\n{ACK}", start(Some("1.49.1"))))
        .await
        .unwrap();
    assert_eq!(wire.start["version"], "1.49.1");
}

#[tokio::test]
async fn b14_unsupported_or_missing_version_is_refused() {
    for v in [Some("1.48.9"), Some("2.0.0"), Some("garbage"), None] {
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
        run(&format!("{}\n{soft}\n{ACK}", start(Some("1.49.1"))))
            .await
            .is_ok()
    );
    let hard = r#"{"type":"error","code":"provider_auth"}"#;
    let err = run(&format!("{}\n{hard}\n{ACK}", start(Some("1.49.1"))))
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
        start(Some("1.49.1")),
        "x".repeat(wire::MAX_LINE + 10)
    ))
    .await
    .unwrap();
    assert_eq!(w.events.next_event().await.unwrap()["type"], "invalid_json");
    let end = w.events.next_event().await.unwrap();
    assert_eq!(
        (end["type"].clone(), end["reason"].clone()),
        (json!("process_end"), json!("chela line too long"))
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
