use chela_bridge::session::Session;
use std::{fs, path::PathBuf};

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../contract/fixtures/synthetic")
}

#[test]
fn fixtures_replay_to_expected_ui_events() {
    let mut names = 0;
    for entry in fs::read_dir(dir()).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|e| e != "jsonl")
            || path.to_string_lossy().ends_with(".expected.jsonl")
        {
            continue;
        }
        let mut session = Session::default();
        let mut got = String::new();
        for line in fs::read_to_string(&path).unwrap().lines() {
            for event in session.on_event(&serde_json::from_str(line).unwrap()) {
                got += &(serde_json::to_string(&event).unwrap() + "\n");
            }
        }
        let expected = path.with_extension("expected.jsonl");
        if std::env::var_os("UPDATE_EXPECTED").is_some() {
            fs::write(&expected, &got).unwrap();
        }
        assert_eq!(
            got,
            fs::read_to_string(&expected).unwrap(),
            "{}",
            path.display()
        );
        names += 1;
    }
    assert_eq!(
        names, 10,
        "fixture count changed: update this test deliberately"
    );
}
