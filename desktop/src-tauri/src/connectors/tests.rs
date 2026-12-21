use super::*;
use serde_json::json;

fn rows(rows: serde_json::Value) -> Vec<u8> {
    json!({ "servers": rows }).to_string().into_bytes()
}

#[test]
fn only_safe_names_and_flags_come_through() {
    let out = rows(json!([
        {"name":"files","valid":true,"transport":"stdio","target":"secret-bin","enabled":true,
         "auth_token":true,"env_keys":["API_KEY"],"invalid_env_keys":0,"timeout_secs":5},
        {"name":"web_1","valid":true,"transport":"http","target":"https://example.test","enabled":false,"auth_token":false},
        {"name":"odd","valid":true,"transport":"pipe","enabled":true},
        {"name":null,"valid":false,"transport":"stdio","enabled":true},
        {"name":"has space","valid":true,"transport":"stdio","enabled":true},
        {"name":"files","valid":true,"transport":"stdio","enabled":true},
        {"name":"toolong_toolong_toolong_toolong_toolong_toolong_toolong_toolong_x","valid":true},
        {"name":"flagged","valid":false,"transport":"stdio","enabled":true},
    ]));
    let list = parse(&out).unwrap();
    let got: Vec<_> = list
        .items
        .iter()
        .map(|c| (c.name.as_str(), c.enabled, c.kind))
        .collect();
    assert_eq!(
        got,
        [
            ("files", true, Kind::Stdio),
            ("web_1", false, Kind::Http),
            ("odd", true, Kind::Other)
        ]
    );
    assert_eq!(list.hidden, 5);
    // What crosses to the page holds none of the fields that were left out.
    let sent = serde_json::to_string(&list).unwrap();
    for leaked in [
        "secret-bin",
        "example.test",
        "API_KEY",
        "auth_token",
        "target",
        "env",
    ] {
        assert!(!sent.contains(leaked), "{leaked}: {sent}");
    }
}

#[test]
fn a_shape_this_app_does_not_know_is_unavailable() {
    assert!(parse(b"").is_none());
    assert!(parse(b"not json").is_none());
    assert!(parse(br#"{"other":[]}"#).is_none());
    assert!(parse(br#"[{"name":"a"}]"#).is_none());
    assert!(parse(br#"{"servers":{"a":1}}"#).is_none());
    assert!(parse(br#"{"servers":[{"name":7}]}"#).is_none());
    // An empty list is a real answer: nothing configured.
    let none = parse(&rows(json!([]))).unwrap();
    assert_eq!((none.items.len(), none.hidden), (0, 0));
}

#[test]
fn the_list_is_capped() {
    let many: Vec<_> = (0..MAX_SHOWN + 3)
        .map(|i| json!({"name": format!("s{i}"), "valid": true, "transport": "stdio", "enabled": true}))
        .collect();
    let list = parse(&rows(json!(many))).unwrap();
    assert_eq!((list.items.len(), list.hidden), (MAX_SHOWN, 3));
}

#[cfg(unix)]
mod run {
    use super::super::*;
    use std::os::unix::fs::PermissionsExt;

    fn script(dir: &std::path::Path, body: &str) -> std::path::PathBuf {
        let path = dir.join("fake-chela");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn runs_the_list_command_and_reads_its_names() {
        let dir = tempfile::tempdir().unwrap();
        let chela = script(
            dir.path(),
            r#"[ "$1 $2 $3" = "mcp list --json" ] || exit 2
echo '{"servers":[{"name":"files","valid":true,"transport":"stdio","target":"x","enabled":true,"auth_token":true}]}'"#,
        );
        let list = list_with(&chela, Duration::from_secs(5)).unwrap();
        assert_eq!(list.items.len(), 1);
        assert_eq!(list.items[0].name, "files");
    }

    #[test]
    fn an_older_chela_that_refuses_the_flag_is_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let chela = script(dir.path(), "echo 'unknown flag' >&2; exit 2");
        assert!(list_with(&chela, Duration::from_secs(5)).is_none());
        let chela = script(dir.path(), "echo 'name  target'; exit 0");
        assert!(list_with(&chela, Duration::from_secs(5)).is_none());
    }

    #[test]
    fn output_past_the_limit_is_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let chela = script(dir.path(), "head -c 300000 /dev/zero | tr '\\0' ' '");
        assert!(list_with(&chela, Duration::from_secs(5)).is_none());
    }

    #[test]
    fn a_hung_chela_is_killed_at_the_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let chela = script(dir.path(), "exec sleep 30");
        let started = std::time::Instant::now();
        assert!(list_with(&chela, Duration::from_millis(300)).is_none());
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
