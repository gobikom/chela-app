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

/// The frame without its `command` field. Owner decision (#476): the full text of a shell command
/// crosses to the UI, in that one field of `tool_started` and nowhere else (it is for the person to
/// open on demand); rule #21 stays absolute for everything else, so these checks look at the frame
/// with it removed and assert separately that it sits only on `tool_started`.
fn without_command(frame: &str) -> String {
    let mut v: serde_json::Value = serde_json::from_str(frame).unwrap();
    if let Some(map) = v.as_object_mut()
        && map.remove("command").is_some()
    {
        assert_eq!(map["type"], "tool_started", "{frame}");
    }
    v.to_string()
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
    // #467: no exemption: neither a tool's input nor its output reaches any frame (only a basename,
    // a basename, a host and a connector name do).
    for frame in &frames {
        assert!(
            !without_command(frame).to_lowercase().contains(MARKER),
            "{frame}"
        );
    }
    // The marker in a shell command's env value rides only the `command` field of `tool_started`,
    // never `detail.subject` (the program token is `curl`).
    assert!(
        frames.iter().any(|f| f
            .contains(r#""detail":{"kind":"command","subject":"curl"},"command":"#)
            && f.contains(MARKER)),
        "{frames:?}"
    );
    assert!(
        frames
            .iter()
            .any(|f| f.contains(r#""detail":{"kind":"read","subject":"a.txt"}"#)),
        "{frames:?}"
    );
    assert!(
        frames
            .iter()
            .any(|f| f.contains(r#""subject":"example.com""#)),
        "{frames:?}"
    );
    for entry in fs::read_dir(dir()).unwrap() {
        let path = entry.unwrap().path();
        if path.to_string_lossy().ends_with(".expected.jsonl") {
            let text = fs::read_to_string(&path).unwrap();
            for line in text.lines() {
                assert!(
                    !without_command(line).contains(MARKER),
                    "{}",
                    path.display()
                );
            }
        }
    }
}

/// #467 / rule #21: secrets in a tool's input, a file's body in its output, and a command's
/// arguments never appear in any serialized frame, in the replay a late socket gets, (the log side is in session.rs).
#[test]
fn tool_input_and_output_never_reach_a_frame_or_a_log() {
    const SECRETS: [&str; 6] = [
        "sk-test-SECRET",
        "hunter2",
        "file-body-line",
        "arg-secret",
        "opaque-value",
        "APP_CONTEXT",
    ];
    let events = [
        serde_json::json!({"type":"turn_start"}),
        serde_json::json!({"type":"tool_call","id":"a","name":"bash","input":"{\"command\":\"APP_CONTEXT=prefix/opaque-value tool --token=arg-secret password=hunter2\"}"}),
        serde_json::json!({"type":"tool_result","id":"a","output":"sk-test-SECRET","is_error":false}),
        serde_json::json!({"type":"tool_call","id":"b","name":"read_file","input":"{\"path\":\"/x/notes.md\"}"}),
        serde_json::json!({"type":"tool_result","id":"b","output":"file-body-line\nsk-test-SECRET","is_error":false}),
        serde_json::json!({"type":"tool_call","id":"c","name":"grep_search","input":"{\"pattern\":\"hunter2\"}"}),
        serde_json::json!({"type":"tool_result","id":"c","output":"file-body-line: hunter2\nsk-test-SECRET: x","is_error":false}),
        serde_json::json!({"type":"tool_call","id":"d","name":"http_fetch","input":"{\"url\":\"https://u:sk-test-SECRET@h.example/p?k=hunter2\"}"}),
        serde_json::json!({"type":"policy_block","id":"d","reason":"sk-test-SECRET"}),
    ];
    let mut session = Session::default();
    let mut frames = Vec::new();
    for e in &events {
        for ev in session.on_event(e) {
            frames.push(serde_json::to_string(&ev).unwrap());
        }
    }
    for ev in session.view().replay() {
        frames.push(serde_json::to_string(&ev).unwrap());
    }
    assert!(frames.len() >= 8, "{frames:?}");
    let shown: Vec<String> = frames.iter().map(|f| without_command(f)).collect();
    for secret in SECRETS {
        assert!(
            shown.iter().all(|f| !f.contains(secret)),
            "{secret}: {shown:?}"
        );
    }
    // What does cross: the basename, the host and the shell program name (the full command text
    // only in `command`, live and in the replay).
    let all = shown.join("\n");
    for want in [
        r#""subject":"notes.md""#,
        r#""subject":"h.example""#,
        r#""subject":"tool""#,
    ] {
        assert!(all.contains(want), "{want}: {all}");
    }
    let with_command = frames
        .iter()
        .filter(|f| f.contains(r#""command":"#))
        .count();
    assert_eq!(with_command, 2, "live + replay: {frames:?}");
}
