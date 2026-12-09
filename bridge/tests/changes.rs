//! Item 5 (T3): the changed-files tracker against the shared `contract/fixtures/changes`.
use chela_bridge::session::Session;
use std::{fs, path::PathBuf};

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../contract/fixtures/changes")
}

#[test]
fn fixtures_replay_to_expected_snapshots() {
    let mut names = Vec::new();
    for entry in fs::read_dir(dir()).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|e| e != "jsonl") {
            continue;
        }
        let mut tracked = Session::with_root("/work".into());
        let mut plain = Session::default();
        for line in fs::read_to_string(&path).unwrap().lines() {
            let event = serde_json::from_str(line).unwrap();
            // Tracking never changes what the UI is sent for the event itself.
            assert_eq!(tracked.on_event(&event), plain.on_event(&event), "{line}");
        }
        let got = serde_json::to_string(&tracked.changes().event()).unwrap() + "\n";
        let expected = path.with_extension("expected.json");
        if std::env::var_os("UPDATE_EXPECTED").is_some() {
            fs::write(&expected, &got).unwrap();
        }
        assert_eq!(
            got,
            fs::read_to_string(&expected).unwrap(),
            "{}",
            path.display()
        );
        names.push(path.file_name().unwrap().to_string_lossy().into_owned());
    }
    names.sort();
    assert_eq!(
        names,
        ["file_tools.jsonl", "interleaved.jsonl", "unlisted.jsonl"],
        "fixture set changed: update this test deliberately"
    );
}
