use std::process::Command;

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
