//! BC5: the remote bridge page (`chat` window) has no IPC. Every capability file names only
//! the local `setup` window and has no `remote` scope.
use serde_json::Value;

#[test]
fn remote_has_no_ipc() {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
    let mut seen = 0;
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        seen += 1;
        let cap: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(
            cap.get("remote").is_none(),
            "{path:?} grants IPC to a remote origin"
        );
        for w in cap["windows"].as_array().expect("windows array") {
            assert_eq!(w, "setup", "{path:?} grants IPC to window {w}");
        }
        assert_eq!(
            cap["permissions"],
            serde_json::json!([
                "dialog:allow-open",
                "allow-settings-form",
                "allow-save-settings",
                "allow-start",
                "allow-smoke-rendered"
            ])
        );
        assert!(
            cap.get("webviews").is_none(),
            "{path:?} must not scope by webview"
        );
    }
    assert!(seen > 0, "no capability files found");
}
