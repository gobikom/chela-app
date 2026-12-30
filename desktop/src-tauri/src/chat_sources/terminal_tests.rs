//! Host regression tests using the same argument-recording chela as the connector tests.
use super::*;
use crate::chat_history::{State, Store, commit_terminal, import_origins};
use crate::connectors::tests::fake::{Fake, STDERR_SENTINEL};
use crate::import_chat::Kept;
use serde_json::json;
use std::fs;

const SESSION: &str = "private-terminal-session";
const OPEN_SESSION: &str = "private-open-session";
const FILE_ID: &str = "649b28cc-0000-4000-8000-000000000001";
const LIST_ARGS: [&str; 4] = ["sessions", "list", "--all-cwd", "--json"];
const SHOW_ARGS: [&str; 5] = ["sessions", "show", SESSION, "--all-cwd", "--json"];

fn deadline() -> Instant {
    Instant::now() + TOTAL_BUDGET
}

fn listed(id: &str, cwd: &Path, dir_missing: bool) -> Value {
    json!({
        "id": id,
        "cwd": cwd,
        "updated_at": "2026-12-28T10:00:00Z",
        "first_prompt": "Terminal question",
        "dir_missing": dir_missing,
    })
}

fn shown(cwd: &Path, messages: Value) -> Value {
    json!({
        "id": SESSION,
        "cwd": cwd,
        "compacted": false,
        "omitted_messages": 0,
        "messages": messages,
    })
}

fn answer_show(fake: &Fake, cwd: &Path) {
    let messages = json!([
        {"role": "user", "text": "Terminal question", "truncated": false},
        {"role": "assistant", "text": "Terminal answer", "truncated": false}
    ]);
    fake.answer("show", 0, &shown(cwd, messages).to_string());
}

fn terminal_fixture(fake: &Fake) -> PathBuf {
    let cwd = fake.root().join("workspace");
    fs::create_dir(&cwd).unwrap();
    fake.answer(
        "list",
        0,
        &json!([listed(SESSION, &cwd, false)]).to_string(),
    );
    answer_show(fake, &cwd);
    cwd
}

fn file_fixture(path: &Path, text: &str) -> PathBuf {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
    path.to_owned()
}

fn claude_fixture(home: &Path) -> PathBuf {
    let path = home.join(format!(".claude/projects/project/{FILE_ID}.jsonl"));
    let prompt = r#"{"type":"user","message":{"role":"user","content":"File question"}}"#;
    file_fixture(&path, prompt)
}

fn codex_fixture(home: &Path) -> PathBuf {
    let dir = home.join(".codex/sessions/2026/12/28");
    let path = dir.join(format!("rollout-2026-12-28T10-00-00-{FILE_ID}.jsonl"));
    file_fixture(
        &path,
        r#"{"type":"session_meta","payload":{"id":"fixture"}}"#,
    )
}

fn scan_with(
    fake: &Fake,
    registry: &Registry,
    wanted: &[Source],
    end: Instant,
    imported: impl FnOnce() -> BTreeSet<(Source, String)>,
) -> Reply {
    let home = fake.root();
    prepare_with_terminal(
        &home,
        wanted,
        Limits::DEFAULT,
        &|| false,
        &|| false,
        imported,
        || terminal::list(Some(&fake.exe), &home, end),
    )
    .unwrap()
    .commit(registry)
}

fn terminal_read(fake: &Fake) -> Vec<Fetched> {
    let registry = Registry::new();
    let Reply::Sources { scan, rows, .. } = scan_with(
        fake,
        &registry,
        &[Source::Terminal],
        deadline(),
        BTreeSet::new,
    ) else {
        panic!("expected Terminal scan");
    };
    assert_eq!(rows.len(), 1);
    import_read(&registry, scan, &[rows[0].id])
}

fn commit_reads(store: &Store, state: &mut State, generation: u64, reads: Vec<Fetched>) -> Reply {
    let mut kept = Kept::new();
    import_commit_with(
        reads,
        |path, identity, tail| kept.remember_found(path, identity, tail),
        |index, chat| commit_terminal(store, state, Some(generation), chat, 100 - index as i64),
    )
}

fn assert_empty_history(data: &Path) {
    match fs::read_dir(data.join("chat-history")) {
        Ok(mut names) => assert!(names.next().is_none(), "a history artifact was left behind"),
        Err(error) => assert_eq!(error.kind(), std::io::ErrorKind::NotFound),
    }
}

#[test]
fn list_and_show_use_exact_argv_and_never_forward_a_flag_like_id() {
    let fake = Fake::new();
    let cwd = terminal_fixture(&fake);
    fake.answer(
        "list",
        0,
        &json!([
            listed("--private-flag", &cwd, false),
            listed(SESSION, &cwd, false),
        ])
        .to_string(),
    );
    let (status, rows, partial) = terminal::list(Some(&fake.exe), &fake.root(), deadline());
    assert_eq!(status, Status::Found);
    assert!(partial);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].origin, SESSION);
    let Location::Terminal(session) = &rows[0].location else {
        panic!("expected a Terminal session");
    };
    let chat = session.read(None, deadline()).ok().unwrap();
    assert_eq!(chat.messages.len(), 2);
    assert_eq!(fake.runs(), [LIST_ARGS.to_vec(), SHOW_ARGS.to_vec()]);
}

#[test]
fn old_or_unconfigured_chela_is_missing_without_a_partial_scan() {
    let fake = Fake::new();
    let home = fake.root();
    let usage = r#"{"seq":0,"agent":"chela","type":"error","code":"usage","fatal":true}"#;
    fake.answer("list", 10, usage);
    let missing_name = Path::new(home.file_name().unwrap());
    for exe in [Some(fake.exe.as_path()), None, Some(missing_name)] {
        let (status, rows, partial) = terminal::list(exe, &home, deadline());
        assert_eq!(status, Status::Missing);
        assert!(!partial);
        assert!(rows.is_empty());
    }
    assert_eq!(fake.runs(), [LIST_ARGS]);
}

#[test]
fn garbage_from_a_successful_list_is_missing_and_partial() {
    let fake = Fake::new();
    fake.answer("list", 0, "not JSON");
    let (status, rows, partial) = terminal::list(Some(&fake.exe), &fake.root(), deadline());
    assert_eq!(status, Status::Missing);
    assert!(partial);
    assert!(rows.is_empty());
}

#[test]
fn hung_list_kills_the_stand_in_and_leaves_both_file_sources_listed() {
    let fake = Fake::new();
    let home = fake.root();
    claude_fixture(&home);
    codex_fixture(&home);
    fake.answer("list", 0, "[]");
    fake.block("list");
    let end = Instant::now() + Duration::from_secs(2);
    let Reply::Sources {
        partial,
        sources,
        rows,
        ..
    } = scan_with(&fake, &Registry::new(), &SOURCES, end, BTreeSet::new)
    else {
        panic!("expected a scan reply");
    };
    let pid = fake.pid("list");
    assert!(pid > 1);
    // SAFETY: signal zero only probes the stand-in PID recorded before it blocked.
    let probe = unsafe { libc::kill(pid, 0) };
    let error = std::io::Error::last_os_error().raw_os_error();
    assert_eq!(probe, -1, "the stand-in is still present");
    assert_eq!(error, Some(libc::ESRCH));
    assert!(partial);
    assert_eq!(
        sources
            .iter()
            .map(|s| (s.source, s.status, s.count))
            .collect::<Vec<_>>(),
        [
            (Source::Terminal, Status::Missing, 0),
            (Source::ClaudeCode, Status::Found, 1),
            (Source::Codex, Status::Found, 1),
        ]
    );
    assert_eq!(rows.len(), 2);
}

#[test]
fn scan_marks_kept_and_open_terminal_chats_without_exporting_their_identity() {
    let fake = Fake::new();
    let cwd = terminal_fixture(&fake);
    let store = Store::new(fake.root().join("data"));
    let mut state = State::new();
    let generation = state.generation();
    let saved = commit_reads(&store, &mut state, generation, terminal_read(&fake));
    assert_eq!(
        serde_json::to_value(saved).unwrap()["items"][0]["outcome"],
        "saved"
    );
    crate::chat_history::tests::open_terminal_chat(&store, OPEN_SESSION, cwd.to_str().unwrap());
    let mut kept = listed(SESSION, &cwd, false);
    kept["first_prompt"] = json!("Kept chat");
    let mut open = listed(OPEN_SESSION, &cwd, false);
    open["first_prompt"] = json!("Open chat");
    let mut new = listed("private-new-session", &cwd, false);
    new["first_prompt"] = json!("New chat");
    fake.answer("list", 0, &json!([kept, open, new]).to_string());
    let reply = scan_with(
        &fake,
        &Registry::new(),
        &[Source::Terminal],
        deadline(),
        || import_origins(&state, Some(&store)),
    );
    let wire = serde_json::to_string(&reply).unwrap();
    for private in [
        SESSION,
        OPEN_SESSION,
        "private-new-session",
        cwd.to_str().unwrap(),
        STDERR_SENTINEL,
    ] {
        assert!(!wire.contains(private));
    }
    let value: Value = serde_json::from_str(&wire).unwrap();
    assert_eq!(value["partial"], false);
    let rows = value["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    for (title, imported) in [
        ("Kept chat", true),
        ("Open chat", true),
        ("New chat", false),
    ] {
        let row = rows.iter().find(|row| row["title"] == title).unwrap();
        assert_eq!(row["imported"], imported);
        assert_eq!(row["source"], "terminal");
        assert_eq!(row["folder"], "workspace");
        assert!(row.get("bytes").is_none());
    }
}

#[test]
fn show_rejects_unknown_oversized_and_tool_only_chats() {
    let fake = Fake::new();
    let cwd = terminal_fixture(&fake);
    let large = json!([{"role": "user", "text": "x".repeat(64 * 1024 + 1), "truncated": false}]);
    let tools = json!([
        {"role": "assistant", "text": "", "truncated": false, "tools": ["test-tool"]}
    ]);
    for (exit, out, expected) in [
        (1, "unknown session".to_owned(), "failed"),
        (0, shown(&cwd, large).to_string(), "too_large"),
        (0, shown(&cwd, tools).to_string(), "failed"),
    ] {
        fake.answer("show", exit, &out);
        let reply = import_commit_with(
            terminal_read(&fake),
            |_, _, _| panic!("Terminal cannot get a Refresh handle"),
            |_, _| panic!("rejected transcript must not be saved"),
        );
        assert_eq!(
            serde_json::to_value(reply).unwrap()["items"][0]["outcome"],
            expected
        );
        assert_eq!(fake.runs().last().unwrap(), &SHOW_ARGS);
    }
}

#[test]
fn mixed_import_preserves_request_order_without_exporting_private_paths() {
    let fake = Fake::new();
    let cwd = terminal_fixture(&fake);
    let home = fake.root();
    let file = claude_fixture(&home);
    let registry = Registry::new();
    let Reply::Sources { scan, rows, .. } = scan_with(
        &fake,
        &registry,
        &[Source::ClaudeCode, Source::Terminal],
        deadline(),
        BTreeSet::new,
    ) else {
        panic!("expected a scan reply");
    };
    assert_eq!(rows.len(), 2);
    let id = |source| rows.iter().find(|row| row.source == source).unwrap().id;
    // Deliberately reverse scan order to exercise request order, not date order.
    let ids = [rows[1].id, rows[0].id];
    let store = Store::new(home.join("data"));
    let mut state = State::new();
    let generation = state.generation();
    let reply = commit_reads(
        &store,
        &mut state,
        generation,
        import_read(&registry, scan, &ids),
    );
    let wire = serde_json::to_string(&reply).unwrap();
    for private in [SESSION, cwd.to_str().unwrap(), file.to_str().unwrap()] {
        assert!(!wire.contains(private));
    }
    let value: Value = serde_json::from_str(&wire).unwrap();
    let items = value["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["id"], ids[0]);
    assert_eq!(items[1]["id"], ids[1]);
    let item = |source| items.iter().find(|item| item["id"] == id(source)).unwrap();
    let picked = item(Source::ClaudeCode);
    assert_eq!(picked["outcome"], "picked");
    assert!(picked["import_id"].as_u64().unwrap() > 0);
    assert!(picked["text"].as_str().unwrap().contains("File question"));
    let saved = item(Source::Terminal);
    assert_eq!(saved["outcome"], "saved");
    assert!(saved.get("import_id").is_none());
    let entry = store.get(saved["entry"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        serde_json::to_value(entry).unwrap()["messages"][1]["text"],
        "Terminal answer"
    );
}

#[test]
fn either_write_failure_returns_failed_and_leaves_no_history_artifacts() {
    use crate::chat_history::tests::fail_terminal_write;

    for engine_fails in [true, false] {
        let fake = Fake::new();
        terminal_fixture(&fake);
        let data = fake.root().join("data");
        let store = Store::new(data.clone());
        let mut state = State::new();
        let reads = terminal_read(&fake);
        assert!(reads[0].terminal.is_some());
        let reply = import_commit_with(
            reads,
            |_, _, _| panic!("Terminal cannot get a Refresh handle"),
            |_, chat| fail_terminal_write(&store, &mut state, chat, engine_fails),
        );
        let value = serde_json::to_value(reply).unwrap();
        assert_eq!(value["items"][0]["outcome"], "failed");
        assert!(value["items"][0].get("entry").is_none());
        assert_empty_history(&data);
    }
}

#[test]
fn a_missing_directory_has_no_folder_name_but_the_chat_can_still_be_imported() {
    let fake = Fake::new();
    let cwd = fake.root().join("gone-workspace");
    fake.answer("list", 0, &json!([listed(SESSION, &cwd, true)]).to_string());
    answer_show(&fake, &cwd);
    let registry = Registry::new();
    let store = Store::new(fake.root().join("data"));
    let mut state = State::new();
    let generation = state.generation();
    let reply = scan_with(
        &fake,
        &registry,
        &[Source::Terminal],
        deadline(),
        BTreeSet::new,
    );
    let Reply::Sources { scan, ref rows, .. } = reply else {
        panic!("expected a scan reply");
    };
    assert_eq!(rows.len(), 1);
    let id = rows[0].id;
    let listed = serde_json::to_value(reply).unwrap();
    assert!(listed["rows"][0].get("folder").is_none());
    assert_eq!(listed["rows"][0]["imported"], false);
    let reads = import_read(&registry, scan, &[id]);
    let reply = commit_reads(&store, &mut state, generation, reads);
    assert_eq!(
        serde_json::to_value(reply).unwrap()["items"][0]["outcome"],
        "saved"
    );
    let listed = scan_with(&fake, &registry, &[Source::Terminal], deadline(), || {
        import_origins(&state, Some(&store))
    });
    let listed = serde_json::to_value(listed).unwrap();
    assert_eq!(listed["rows"][0]["imported"], true);
    assert!(listed["rows"][0].get("folder").is_none());
}

#[test]
fn clear_after_the_read_refuses_to_save_an_old_generation() {
    let fake = Fake::new();
    terminal_fixture(&fake);
    let data = fake.root().join("data");
    let store = Store::new(data.clone());
    let mut state = State::new();
    let generation = state.generation();
    let reads = terminal_read(&fake);
    assert!(reads[0].terminal.is_some());
    store.clear(&mut state).unwrap();
    assert_ne!(state.generation(), generation);
    let reply = commit_reads(&store, &mut state, generation, reads);
    assert_eq!(
        serde_json::to_value(reply).unwrap()["items"][0]["outcome"],
        "gone"
    );
    assert_empty_history(&data);
}
