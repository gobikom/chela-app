use std::{fs, os::unix::fs::PermissionsExt, process::Command};

#[test]
fn default_filter_logs_child_exit_without_raw_output() {
    let runtime = tempfile::tempdir().unwrap();
    fs::set_permissions(runtime.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let fake = runtime.path().join("chela");
    fs::write(&fake, r#"#!/bin/sh
read -r init
read -r probe
printf '%s\n' '{"type":"process_start","seq":0}' '{"type":"input_ack","input_id":"probe-0","status":"accepted"}' 'RAW_SENTINEL' '{"type":"process_end","reason":"test"}'
exit 3
"#).unwrap();
    fs::set_permissions(&fake, fs::Permissions::from_mode(0o700)).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_opencode-adapter"))
        .env_remove("RUST_LOG")
        .env("XDG_RUNTIME_DIR", runtime.path())
        .args(["--port", "0", "--cwd"])
        .arg(runtime.path())
        .arg("--chela")
        .arg(fake)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success());
    for marker in ["readiness confirmed", "sha256=", "exit status: 3"] {
        assert!(stderr.contains(marker), "{stderr}");
    }
    assert!(!stderr.contains("RAW_SENTINEL"));
    assert!(!runtime.path().join("chela-s0/ui-password").exists());
}

#[test]
fn refuses_non_loopback() {
    for host in ["0.0.0.0", "::", "::1", "192.0.2.1"] {
        let out = Command::new(env!("CARGO_BIN_EXE_opencode-adapter"))
            .args(["--host", host, "--cwd", "/tmp", "--chela", "/nonexistent"])
            .output()
            .unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains("--host must be 127.0.0.1"));
    }
}
