use chela_bridge::{protocol::UiEvent, session::Session};
use std::{fs, path::PathBuf};

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../contract/fixtures/synthetic")
}

/// Placeholder for an `approval_asked` card nonce in the expected files: the bridge makes a
/// fresh random one per card (#251), checked here to be 128 bits of hex.
const NONCE: &str = "<card-nonce>";

fn stable(event: &UiEvent) -> String {
    let mut event = event.clone();
    if let UiEvent::ApprovalAsked { nonce, .. } = &mut event {
        assert!(
            nonce.len() == 32 && nonce.bytes().all(|b| b.is_ascii_hexdigit()),
            "{nonce}"
        );
        *nonce = NONCE.into();
    }
    serde_json::to_string(&event).unwrap()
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
                got += &(stable(&event) + "\n");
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
        names, 17,
        "fixture count changed: update this test deliberately"
    );
}

/// #200 / rule #21: chela's marker text, put in every field that used to be repeated, never
/// reaches a UI event. The marker is token-shaped on purpose (lowercase, `_`), so a filter that
/// only rejects odd characters would not hide it.
#[test]
fn no_chela_marker_reaches_the_expected_ui_events() {
    const MARKER: &str = "ac21_marker";
    let input = fs::read_to_string(dir().join("rule21_markers.jsonl")).unwrap();
    assert!(
        input.matches(MARKER).count() >= 6,
        "the fixture must carry the marker"
    );
    let mut session = Session::default();
    let mut frames = Vec::new();
    for line in input.lines() {
        for event in session.on_event(&serde_json::from_str(line).unwrap()) {
            frames.push(serde_json::to_string(&event).unwrap());
        }
    }
    assert!(
        frames.iter().any(|f| f.contains("agent_stopped")),
        "{frames:?}"
    );
    // #467: the tool input is the one place the marker may appear, as `tool_started.detail.subject`.
    for frame in &frames {
        assert!(
            !without_subject(frame).to_lowercase().contains(MARKER),
            "{frame}"
        );
    }
    assert!(
        frames
            .iter()
            .any(|f| f.contains(r#""detail":{"kind":"read","subject":"ac21_marker"}"#)),
        "{frames:?}"
    );
    for entry in fs::read_dir(dir()).unwrap() {
        let path = entry.unwrap().path();
        if path.to_string_lossy().ends_with(".expected.jsonl") {
            let text = fs::read_to_string(&path).unwrap();
            for line in text.lines() {
                assert!(
                    !without_subject(line).contains(MARKER),
                    "{}",
                    path.display()
                );
            }
        }
    }
}

/// The frame with `detail.subject` removed (the one field that may carry tool input, #467).
fn without_subject(frame: &str) -> String {
    let mut v: serde_json::Value = serde_json::from_str(frame).unwrap();
    if let Some(detail) = v.get_mut("detail").and_then(|d| d.as_object_mut()) {
        detail.remove("subject");
    }
    v.to_string()
}
