//! One test per boundary case of #492 (B1-B9, B11, B14-B17, INV-1). Fake folders in temp dirs only; never a
//! real chat. No sleeps: order comes from explicit modified times, the clock is a closure.
use super::*;
use std::cell::Cell;
use std::io::BufRead;

const UUID_A: &str = "649b28cc-0000-4000-8000-000000000001";
const UUID_B: &str = "649b28cc-0000-4000-8000-000000000002";
const UUID_C: &str = "649b28cc-0000-4000-8000-000000000003";
const UUID_D: &str = "649b28cc-0000-4000-8000-000000000004";
const UUID_E: &str = "649b28cc-0000-4000-8000-000000000005";
const UUID_F: &str = "649b28cc-0000-4000-8000-000000000006";
/// Planted in folder and file names: it must never reach a reply, a `Debug` text or a log line.
const NAMES: &str = "PATHSENTINEL-zq";

fn home() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(tmp.path().join(".claude/projects")).unwrap();
    std::fs::create_dir_all(tmp.path().join(".codex/sessions")).unwrap();
    tmp
}

fn write(path: &Path, lines: &[&str]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, lines.join("\n") + "\n").unwrap();
}

fn user(text: &str) -> String {
    serde_json::json!({"type": "user", "message": {"role": "user", "content": text}}).to_string()
}

fn claude_path(home: &Path, dir: &str, uuid: &str) -> PathBuf {
    home.join(".claude/projects")
        .join(dir)
        .join(format!("{uuid}.jsonl"))
}

fn claude(home: &Path, dir: &str, uuid: &str, text: &str) -> PathBuf {
    let path = claude_path(home, dir, uuid);
    write(&path, &[&user(text)]);
    path
}

fn codex_path(home: &Path, ymd: &str, uuid: &str) -> PathBuf {
    home.join(".codex/sessions")
        .join(ymd)
        .join(format!("rollout-2026-12-22T10-00-00-{uuid}.jsonl"))
}

fn codex(home: &Path, ymd: &str, uuid: &str, text: &str) -> PathBuf {
    let path = codex_path(home, ymd, uuid);
    let line =
        serde_json::json!({"type": "response_item", "payload": {"type": "message", "role": "user",
        "content": [{"type": "input_text", "text": text}]}})
        .to_string();
    write(&path, &[HEADER, &line]);
    path
}

/// A real Codex first line.
const HEADER: &str = r#"{"type":"session_meta","payload":{"id":"x","cwd":"/work"}}"#;

fn title_in<R: BufRead>(reader: R, source: Source) -> Option<String> {
    let titled = title_from(reader, source, NEVER);
    assert!(!titled.expired);
    titled.title
}

fn at(path: &Path, seconds: u64) {
    let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
    file.set_modified(UNIX_EPOCH + Duration::from_secs(seconds))
        .unwrap();
}

const BOTH: [Source; 2] = [Source::ClaudeCode, Source::Codex];
const NEVER: &dyn Fn() -> bool = &|| false;

/// One scan against a registry of its own, without the thread and the wait (see `bounded` for those).
fn run(
    registry: &Registry,
    home: &Path,
    wanted: &[Source],
    limits: Limits,
    walk_over: &dyn Fn() -> bool,
    title_over: &dyn Fn() -> bool,
    imported: impl FnOnce() -> BTreeSet<(Source, String)>,
) -> Reply {
    let Some(_running) = registry.claim() else {
        return Reply::Busy;
    };
    match prepare(home, wanted, limits, walk_over, title_over, imported) {
        Ok(prepared) => prepared.commit(registry),
        Err(reply) => reply,
    }
}

fn limits() -> Limits {
    Limits::DEFAULT
}

fn found_scan(home: &Path, wanted: &[Source], limits: Limits, over: &dyn Fn() -> bool) -> Scan {
    scan(home, wanted, limits, over)
}

fn origins_of(scan: &Scan) -> Vec<String> {
    scan.items.iter().map(|i| i.origin.clone()).collect()
}

fn status(scan: &Scan, source: Source) -> Status {
    scan.statuses.iter().find(|(s, _)| *s == source).unwrap().1
}

fn reply_with(
    registry: &Registry,
    home: &Path,
    wanted: &[Source],
    limits: Limits,
    imported: BTreeSet<(Source, String)>,
) -> Reply {
    run(registry, home, wanted, limits, NEVER, NEVER, || imported)
}

/// The rows of a `Sources` reply, or a failed assertion.
fn rows(reply: Reply) -> Vec<Row> {
    match reply {
        Reply::Sources { rows, .. } => rows,
        _ => panic!("not a sources reply"),
    }
}

// ---- B1, B2: roots ---------------------------------------------------------------------------------------

#[test]
fn a_missing_root_is_missing_and_the_other_source_still_lists() {
    let tmp = tempfile::tempdir().unwrap();
    codex(tmp.path(), "2026/12/22", UUID_A, "Hello from codex");
    let result = found_scan(tmp.path(), &BOTH, limits(), NEVER);
    assert_eq!(status(&result, Source::ClaudeCode), Status::Missing);
    assert_eq!(status(&result, Source::Codex), Status::Found);
    assert_eq!(origins_of(&result), vec![UUID_A.to_owned()]);
}

#[cfg(unix)]
#[test]
fn a_root_that_is_a_link_is_not_followed() {
    let elsewhere = tempfile::tempdir().unwrap();
    claude(elsewhere.path(), "proj", UUID_A, "Outside prompt");
    codex(elsewhere.path(), "2026/12/22", UUID_B, "Outside prompt");
    // `.claude` itself a link; `.codex/sessions` a link.
    let tmp = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(elsewhere.path().join(".claude"), tmp.path().join(".claude"))
        .unwrap();
    std::fs::create_dir_all(tmp.path().join(".codex")).unwrap();
    std::os::unix::fs::symlink(
        elsewhere.path().join(".codex/sessions"),
        tmp.path().join(".codex/sessions"),
    )
    .unwrap();
    let result = found_scan(tmp.path(), &BOTH, limits(), NEVER);
    assert_eq!(status(&result, Source::ClaudeCode), Status::Missing);
    assert_eq!(status(&result, Source::Codex), Status::Missing);
    assert!(result.items.is_empty());
    // `projects` a link with a real `.claude`.
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(tmp.path().join(".claude")).unwrap();
    std::os::unix::fs::symlink(
        elsewhere.path().join(".claude/projects"),
        tmp.path().join(".claude/projects"),
    )
    .unwrap();
    let result = found_scan(tmp.path(), &BOTH, limits(), NEVER);
    assert_eq!(status(&result, Source::ClaudeCode), Status::Missing);
    assert!(result.items.is_empty());
}

// ---- B3, B4, B5: links and non-regular entries ---------------------------------------------------------------

#[cfg(unix)]
#[test]
fn a_project_or_day_folder_that_is_a_link_is_skipped() {
    let elsewhere = tempfile::tempdir().unwrap();
    claude(elsewhere.path(), "real", UUID_A, "Outside prompt");
    codex(elsewhere.path(), "2026/12/22", UUID_B, "Outside prompt");
    let tmp = home();
    std::os::unix::fs::symlink(
        elsewhere.path().join(".claude/projects/real"),
        tmp.path().join(".claude/projects/linked"),
    )
    .unwrap();
    // A day folder, and a year folder, that are links.
    std::fs::create_dir_all(tmp.path().join(".codex/sessions/2026/12")).unwrap();
    std::os::unix::fs::symlink(
        elsewhere.path().join(".codex/sessions/2026/12/22"),
        tmp.path().join(".codex/sessions/2026/12/22"),
    )
    .unwrap();
    std::os::unix::fs::symlink(
        elsewhere.path().join(".codex/sessions/2026"),
        tmp.path().join(".codex/sessions/2025"),
    )
    .unwrap();
    let result = found_scan(tmp.path(), &BOTH, limits(), NEVER);
    assert!(result.items.is_empty());
}

#[cfg(unix)]
#[test]
fn a_session_file_that_is_a_link_is_skipped() {
    let elsewhere = tempfile::tempdir().unwrap();
    let target = claude(elsewhere.path(), "real", UUID_A, "Outside prompt");
    let tmp = home();
    std::fs::create_dir_all(tmp.path().join(".claude/projects/proj")).unwrap();
    std::os::unix::fs::symlink(&target, claude_path(tmp.path(), "proj", UUID_B)).unwrap();
    let codex_target = codex(elsewhere.path(), "2026/12/22", UUID_C, "Outside prompt");
    std::fs::create_dir_all(tmp.path().join(".codex/sessions/2026/12/22")).unwrap();
    std::os::unix::fs::symlink(&codex_target, codex_path(tmp.path(), "2026/12/22", UUID_D))
        .unwrap();
    assert!(
        found_scan(tmp.path(), &BOTH, limits(), NEVER)
            .items
            .is_empty()
    );
}

#[cfg(unix)]
#[test]
fn a_link_swapped_in_after_the_scan_gets_no_title() {
    let elsewhere = tempfile::tempdir().unwrap();
    let target = claude(elsewhere.path(), "real", UUID_B, "Outside prompt");
    let tmp = home();
    let path = claude(tmp.path(), "proj", UUID_A, "Inside prompt");
    let result = found_scan(tmp.path(), &BOTH, limits(), NEVER);
    assert_eq!(result.items.len(), 1);
    assert_eq!(
        title_of(&result.items[0], NEVER).title.as_deref(),
        Some("Inside prompt")
    );
    std::fs::remove_file(&path).unwrap();
    std::os::unix::fs::symlink(&target, &path).unwrap();
    // O_NOFOLLOW refuses the link; the row would still be listed, only without a title.
    assert_eq!(title_of(&result.items[0], NEVER).title, None);
}

#[cfg(unix)]
#[test]
fn a_file_replaced_after_the_scan_gets_no_title() {
    let tmp = home();
    let path = claude(tmp.path(), "proj", UUID_A, "First prompt");
    let result = found_scan(tmp.path(), &BOTH, limits(), NEVER);
    // Same name, a different file (another inode): a copy renamed over it.
    let other = tmp.path().join("other.jsonl");
    write(&other, &[&user("Second prompt")]);
    std::fs::rename(&other, &path).unwrap();
    assert_eq!(title_of(&result.items[0], NEVER).title, None);
}

#[cfg(unix)]
#[test]
fn a_fifo_or_folder_with_a_session_name_is_skipped_without_blocking() {
    use std::os::unix::ffi::OsStrExt;
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "Real prompt");
    let fifo = claude_path(tmp.path(), "proj", UUID_B);
    let name = std::ffi::CString::new(fifo.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    std::fs::create_dir_all(claude_path(tmp.path(), "proj", UUID_C)).unwrap();
    let day = tmp.path().join(".codex/sessions/2026/12/22");
    std::fs::create_dir_all(&day).unwrap();
    std::fs::create_dir_all(codex_path(tmp.path(), "2026/12/22", UUID_D)).unwrap();
    let cfifo = codex_path(tmp.path(), "2026/12/22", UUID_E);
    let name = std::ffi::CString::new(cfifo.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    let rows = rows(reply_with(
        &Registry::new(),
        tmp.path(),
        &BOTH,
        limits(),
        BTreeSet::new(),
    ));
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].title.as_deref(), Some("Real prompt"));
}

// ---- B6, B7: name shape and depth ---------------------------------------------------------------------------

#[test]
fn only_the_exact_name_shape_and_depth_is_listed() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "good claude");
    codex(tmp.path(), "2026/12/22", UUID_B, "good codex");
    // Claude: a bad uuid, an upper-case uuid, a .json, a file at the wrong depth, a deeper file.
    write(
        &tmp.path().join(".claude/projects/proj/not-a-uuid.jsonl"),
        &[&user("x")],
    );
    write(
        &tmp.path()
            .join(".claude/projects/proj")
            .join(format!("{}.jsonl", UUID_C.to_uppercase())),
        &[&user("x")],
    );
    write(
        &tmp.path()
            .join(".claude/projects/proj")
            .join(format!("{UUID_C}.json")),
        &[&user("x")],
    );
    write(
        &tmp.path()
            .join(".claude/projects")
            .join(format!("{UUID_C}.jsonl")),
        &[&user("x")],
    );
    write(
        &tmp.path()
            .join(".claude/projects/proj/deeper")
            .join(format!("{UUID_C}.jsonl")),
        &[&user("x")],
    );
    // Codex: no rollout prefix, no separator, a .json, non-digit folders, a wrong depth.
    write(
        &tmp.path()
            .join(".codex/sessions/2026/12/22")
            .join(format!("{UUID_C}.jsonl")),
        &[&user("x")],
    );
    write(
        &tmp.path()
            .join(".codex/sessions/2026/12/22")
            .join(format!("rollout-{UUID_C}.jsonl")),
        &[&user("x")],
    );
    write(
        &tmp.path()
            .join(".codex/sessions/2026/12/22")
            .join(format!("rollout-x-{UUID_C}.json")),
        &[&user("x")],
    );
    write(&codex_path(tmp.path(), "abcd/12/22", UUID_C), &[&user("x")]);
    write(&codex_path(tmp.path(), "2026/1/22", UUID_C), &[&user("x")]);
    write(&codex_path(tmp.path(), "2026/12/2x", UUID_C), &[&user("x")]);
    write(&codex_path(tmp.path(), "2026/12", UUID_C), &[&user("x")]);
    write(
        &codex_path(tmp.path(), "2026/12/22/extra", UUID_C),
        &[&user("x")],
    );
    let mut got = origins_of(&found_scan(tmp.path(), &BOTH, limits(), NEVER));
    got.sort();
    assert_eq!(got, vec![UUID_A.to_owned(), UUID_B.to_owned()]);
}

#[test]
fn claude_subagent_logs_are_never_listed() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "main chat");
    let sub = tmp
        .path()
        .join(".claude/projects/proj")
        .join(UUID_A)
        .join("subagents")
        .join("agent-1.jsonl");
    write(&sub, &[&user("sub-agent prompt")]);
    // A sub-agent log named like a session, one folder in.
    write(
        &tmp.path()
            .join(".claude/projects/proj")
            .join(UUID_A)
            .join("subagents")
            .join(format!("{UUID_B}.jsonl")),
        &[&user("sub-agent prompt")],
    );
    assert_eq!(
        origins_of(&found_scan(tmp.path(), &BOTH, limits(), NEVER)),
        vec![UUID_A.to_owned()]
    );
}

#[test]
fn an_unticked_source_is_not_walked() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "claude");
    codex(tmp.path(), "2026/12/22", UUID_B, "codex");
    let result = found_scan(tmp.path(), &[Source::Codex], limits(), NEVER);
    assert_eq!(origins_of(&result), vec![UUID_B.to_owned()]);
    // Still reported with its own status.
    assert_eq!(status(&result, Source::ClaudeCode), Status::Found);
}

// ---- B8, B9: caps ----------------------------------------------------------------------------------------------

#[test]
fn over_the_count_caps_the_newest_are_kept_and_partial_is_set() {
    let tmp = home();
    let uuids = [UUID_A, UUID_B, UUID_C, UUID_D, UUID_E, UUID_F];
    for (n, uuid) in uuids.iter().enumerate() {
        let path = claude(tmp.path(), "proj", uuid, "prompt");
        at(&path, 1_000 + n as u64);
    }
    let few = Limits {
        list_max: 3,
        visit_max: 1_000,
    };
    let result = found_scan(tmp.path(), &BOTH, few, NEVER);
    assert!(result.partial);
    // Newest first: F, E, D.
    assert_eq!(
        origins_of(&result),
        vec![UUID_F.to_owned(), UUID_E.to_owned(), UUID_D.to_owned()]
    );
    // Under the cap: whole, not partial.
    let result = found_scan(tmp.path(), &BOTH, limits(), NEVER);
    assert!(!result.partial);
    assert_eq!(result.items.len(), 6);
    // The visit cap: 1 project folder + 6 files is 7 entries; 5 stops the walk.
    let visits = Limits {
        list_max: 1_000,
        visit_max: 5,
    };
    let result = found_scan(tmp.path(), &BOTH, visits, NEVER);
    assert!(result.partial);
    assert!(result.items.len() < 6);
}

#[test]
fn a_spent_time_budget_stops_the_walk_with_partial() {
    let tmp = home();
    for (n, uuid) in [UUID_A, UUID_B, UUID_C, UUID_D].iter().enumerate() {
        claude(tmp.path(), &format!("proj{n}"), uuid, "prompt");
    }
    // The clock answers "not over" twice (open the root, count its first entry) and "over" from then on.
    let calls = Cell::new(0);
    let over = || {
        calls.set(calls.get() + 1);
        calls.get() > 2
    };
    let mut budget = Budget {
        visited: 0,
        visit_max: 1_000,
        over: &over,
        stopped: false,
        incomplete: false,
        opens: 0,
    };
    let items = walk_claude(&tmp.path().join(".claude/projects"), &mut budget);
    assert!(budget.partial());
    assert!(items.is_empty());
    // Only the root was opened: no project folder after the budget ran out.
    assert_eq!(budget.opens, 1);
    // The same through `scan`.
    let calls = Cell::new(0);
    let over = || {
        calls.set(calls.get() + 1);
        calls.get() > 2
    };
    assert!(found_scan(tmp.path(), &BOTH, limits(), &over).partial);
}

#[cfg(unix)]
#[test]
fn an_unreadable_folder_makes_the_scan_partial() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = home();
    claude(tmp.path(), "open", UUID_A, "prompt");
    claude(tmp.path(), "closed", UUID_B, "prompt");
    let closed = tmp.path().join(".claude/projects/closed");
    std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
    let result = found_scan(tmp.path(), &BOTH, limits(), NEVER);
    std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o700)).unwrap();
    if unsafe { libc::geteuid() } != 0 {
        assert!(result.partial);
        assert_eq!(origins_of(&result), vec![UUID_A.to_owned()]);
    }
    // A clean scan is not partial.
    assert!(!found_scan(tmp.path(), &BOTH, limits(), NEVER).partial);
}

#[test]
fn a_codex_file_needs_a_session_meta_first_line() {
    let tmp = home();
    let prompt =
        serde_json::json!({"type": "response_item", "payload": {"type": "message", "role": "user",
        "content": [{"type": "input_text", "text": "hello"}]}})
        .to_string();
    let day = "2026/12/22";
    write(&codex_path(tmp.path(), day, UUID_A), &[HEADER, &prompt]);
    // No header at all.
    write(&codex_path(tmp.path(), day, UUID_B), &[&prompt]);
    // A malformed header.
    write(
        &codex_path(tmp.path(), day, UUID_C),
        &["{\"type\":\"session_meta\"", &prompt],
    );
    // A header on a later line only.
    write(&codex_path(tmp.path(), day, UUID_D), &[&prompt, HEADER]);
    // A header that is not an object, one of another type, and a blank first line.
    write(
        &codex_path(tmp.path(), day, UUID_E),
        &["\"session_meta\"", &prompt],
    );
    write(&codex_path(tmp.path(), day, UUID_F), &["", HEADER]);
    let other = "649b28cc-0000-4000-8000-000000000007";
    write(
        &codex_path(tmp.path(), day, other),
        &[r#"{"type":"turn_context"}"#, HEADER],
    );
    assert_eq!(
        origins_of(&found_scan(tmp.path(), &BOTH, limits(), NEVER)),
        vec![UUID_A.to_owned()]
    );
    // An oversized first line is not a header.
    let huge = format!(
        r#"{{"type":"session_meta","pad":"{}"}}"#,
        "x".repeat(LINE_MAX)
    );
    assert_eq!(
        header_from(std::io::Cursor::new(huge.into_bytes()), NEVER),
        Header::No
    );
    assert_eq!(
        header_from(std::io::Cursor::new(Vec::new()), NEVER),
        Header::No
    );
    // A Claude file never needs one.
    claude(tmp.path(), "proj", UUID_B, "no header here");
    assert_eq!(
        found_scan(tmp.path(), &BOTH, limits(), NEVER).items.len(),
        2
    );
}

#[test]
fn the_clock_is_checked_between_chunks_of_one_line() {
    // One line of 4 KiB, read 16 bytes at a time; the clock runs out after 3 checks.
    let line = user(&"a".repeat(4096));
    let calls = Cell::new(0);
    let over = || {
        calls.set(calls.get() + 1);
        calls.get() > 3
    };
    let reader = BufReader::with_capacity(16, std::io::Cursor::new(line.into_bytes()));
    let titled = title_from(reader, Source::ClaudeCode, &over);
    assert!(titled.expired);
    assert_eq!(titled.title, None);
    // It stopped at once: three chunks were read, not 256.
    assert_eq!(calls.get(), 4);
    // The same for a header read.
    let calls = Cell::new(0);
    let over = || {
        calls.set(calls.get() + 1);
        calls.get() > 1
    };
    let reader = BufReader::with_capacity(16, std::io::Cursor::new(HEADER.as_bytes().to_vec()));
    assert_eq!(header_from(reader, &over), Header::Expired);
}

#[test]
fn an_oversized_line_is_drained_in_chunks_and_never_kept() {
    let mut text = "y".repeat(LINE_MAX * 3);
    text.push('\n');
    text.push_str(&user("after the long one"));
    let mut reader = BufReader::with_capacity(64, std::io::Cursor::new(text.into_bytes()));
    let mut line = Vec::new();
    assert!(matches!(
        read_line(&mut reader, &mut line, LINE_MAX, NEVER),
        Line::Oversized
    ));
    assert!(line.is_empty());
    assert!(matches!(
        read_line(&mut reader, &mut line, LINE_MAX, NEVER),
        Line::Whole
    ));
    assert!(line.len() < LINE_MAX);
}

#[test]
fn a_title_read_cut_by_the_clock_makes_the_reply_partial() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "a title");
    // Not over at the row's first check, over at the first chunk read.
    let calls = Cell::new(0);
    let over = || {
        calls.set(calls.get() + 1);
        calls.get() > 1
    };
    let reply = run(
        &Registry::new(),
        tmp.path(),
        &BOTH,
        limits(),
        NEVER,
        &over,
        BTreeSet::new,
    );
    let Reply::Sources { partial, rows, .. } = reply else {
        panic!("not a sources reply");
    };
    assert!(partial);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].title, None);
    // Not cut: not partial.
    let reply = run(
        &Registry::new(),
        tmp.path(),
        &BOTH,
        limits(),
        NEVER,
        NEVER,
        BTreeSet::new,
    );
    assert!(matches!(reply, Reply::Sources { partial: false, .. }));
}

#[test]
fn a_spent_title_budget_leaves_rows_without_titles() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "a title");
    let reply = run(
        &Registry::new(),
        tmp.path(),
        &BOTH,
        limits(),
        NEVER,
        &|| true,
        BTreeSet::new,
    );
    assert!(matches!(&reply, Reply::Sources { partial: true, .. }));
    let rows = rows(reply);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].title, None);
}

// ---- B11, B14, B15 ---------------------------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn an_unreadable_file_is_listed_without_a_title() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = home();
    let path = claude(tmp.path(), "proj", UUID_A, "secret prompt");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
    let rows = rows(reply_with(
        &Registry::new(),
        tmp.path(),
        &BOTH,
        limits(),
        BTreeSet::new(),
    ));
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(rows.len(), 1);
    // As root the file reads anyway; the row is listed either way.
    if unsafe { libc::geteuid() } != 0 {
        assert_eq!(rows[0].title, None);
    }
}

#[test]
fn a_chat_whose_origin_is_stored_is_marked_imported() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "one");
    codex(tmp.path(), "2026/12/22", UUID_A, "same id, other source");
    claude(tmp.path(), "proj", UUID_B, "two");
    let stored = BTreeSet::from([(Source::ClaudeCode, UUID_A.to_owned())]);
    let rows = rows(reply_with(
        &Registry::new(),
        tmp.path(),
        &BOTH,
        limits(),
        stored,
    ));
    let flags: Vec<(Source, bool)> = rows.iter().map(|r| (r.source, r.imported)).collect();
    assert_eq!(rows.len(), 3);
    assert!(flags.contains(&(Source::ClaudeCode, true)));
    assert!(flags.contains(&(Source::Codex, false)));
    assert_eq!(flags.iter().filter(|(_, imported)| *imported).count(), 1);
    // Nothing stored (PR 1: the store keeps no origin yet): every row is new.
    let rows = self::rows(reply_with(
        &Registry::new(),
        tmp.path(),
        &BOTH,
        limits(),
        BTreeSet::new(),
    ));
    assert!(rows.iter().all(|r| !r.imported));
}

#[test]
fn no_user_text_in_the_head_gives_no_title() {
    let assistant =
        serde_json::json!({"type": "assistant", "message": {"role": "assistant", "content": "hi"}})
            .to_string();
    let cursor = |text: &str| std::io::Cursor::new(text.as_bytes().to_vec());
    assert_eq!(title_in(cursor(&assistant), Source::ClaudeCode), None);
    assert_eq!(title_in(cursor(""), Source::ClaudeCode), None);
    // Invalid UTF-8 ends the search, even before a good line.
    let mut bytes = vec![0xff, 0xfe, b'\n'];
    bytes.extend(user("after").as_bytes());
    assert_eq!(
        title_in(std::io::Cursor::new(bytes), Source::ClaudeCode),
        None
    );
    // The user text is past the head: only what was read counts.
    let mut padded = "x".repeat(HEAD_MAX as usize);
    padded.push('\n');
    padded.push_str(&user("too late"));
    let head = std::io::Cursor::new(padded.into_bytes()).take(HEAD_MAX);
    assert_eq!(title_in(BufReader::new(head), Source::ClaudeCode), None);
}

#[test]
fn a_line_over_the_line_cap_is_skipped() {
    let long = user(&"a".repeat(LINE_MAX + 10));
    let text = format!("{long}\n{}\n", user("short one"));
    assert_eq!(
        title_in(std::io::Cursor::new(text.into_bytes()), Source::ClaudeCode).as_deref(),
        Some("short one")
    );
}

#[test]
fn title_cases_from_the_shared_table() {
    let cases: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../../testdata/chat-title-cases.json")).unwrap();
    assert!(cases.len() >= 14);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let source = match case["source"].as_str().unwrap() {
            "claude_code" => Source::ClaudeCode,
            "codex" => Source::Codex,
            other => panic!("unknown source {other}"),
        };
        let lines: Vec<&str> = case["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| l.as_str().unwrap())
            .collect();
        let text = lines.join("\n") + "\n";
        let expected = case["title"].as_str().map(str::to_owned);
        // Through the parser, and again through a real file in a fake folder.
        assert_eq!(
            title_in(std::io::Cursor::new(text.clone().into_bytes()), source),
            expected,
            "{name}"
        );
        let tmp = home();
        match source {
            Source::Terminal => unreachable!("file fixture"),
            Source::ClaudeCode => write(&claude_path(tmp.path(), "proj", UUID_A), &lines),
            Source::Codex => {
                let mut with_header = vec![HEADER];
                with_header.extend(&lines);
                write(&codex_path(tmp.path(), "2026/12/22", UUID_A), &with_header);
            }
        }
        let rows = rows(reply_with(
            &Registry::new(),
            tmp.path(),
            &BOTH,
            limits(),
            BTreeSet::new(),
        ));
        assert_eq!(rows.len(), 1, "{name}");
        assert_eq!(rows[0].title, expected, "{name}");
    }
}

#[test]
fn a_title_is_at_most_eighty_characters() {
    let title = clean(&"é".repeat(300)).unwrap();
    assert_eq!(title.chars().count(), TITLE_CHARS);
    assert_eq!(clean("  \u{200b}  "), None);
}

// ---- B17, B18, request checks, INV-1 ---------------------------------------------------------------------

#[test]
fn a_second_scan_while_one_runs_is_busy() {
    let tmp = home();
    let registry = Registry::new();
    let running = registry.claim().expect("the first claim succeeds");
    assert!(registry.claim().is_none());
    assert!(matches!(
        reply_with(&registry, tmp.path(), &BOTH, limits(), BTreeSet::new()),
        Reply::Busy
    ));
    drop(running);
    assert!(matches!(
        reply_with(&registry, tmp.path(), &BOTH, limits(), BTreeSet::new()),
        Reply::Sources { .. }
    ));
    // A finished scan releases the flag.
    assert!(registry.claim().is_some());
}

#[test]
fn no_source_or_a_source_twice_is_invalid() {
    let tmp = home();
    let registry = Registry::new();
    for wanted in [vec![], vec![Source::Codex, Source::Codex]] {
        assert!(matches!(
            reply_with(&registry, tmp.path(), &wanted, limits(), BTreeSet::new()),
            Reply::Invalid
        ));
    }
    // The wire words.
    let request: crate::chat_history::command::Request = serde_json::from_value(
        serde_json::json!({"action": "sources", "sources": ["claude_code", "codex"]}),
    )
    .unwrap();
    assert_eq!(request.action(), "sources");
    for bad in [
        serde_json::json!({"action": "sources", "sources": ["cursor"]}),
        serde_json::json!({"action": "sources", "sources": ["codex"], "path": "/x"}),
        serde_json::json!({"action": "sources"}),
    ] {
        assert!(crate::chat_history::command::decode(bad).is_err());
    }
}

#[test]
fn a_scan_replaces_the_table_and_numbers_the_scans() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "one");
    let registry = Registry::new();
    let first = reply_with(&registry, tmp.path(), &BOTH, limits(), BTreeSet::new());
    let second = reply_with(&registry, tmp.path(), &BOTH, limits(), BTreeSet::new());
    let (
        Reply::Sources {
            scan: a, rows: r, ..
        },
        Reply::Sources { scan: b, .. },
    ) = (first, second)
    else {
        panic!("not sources replies");
    };
    assert_eq!((a, b), (1, 2));
    assert_eq!(r[0].id, 1);
    let table = registry.table.lock().unwrap();
    assert_eq!(table.scan, 2);
    assert_eq!(table.items.len(), 1);
    assert_eq!(table.items[0].0, 1);
    drop(table);
    // The number wraps past u32::MAX and never lands on 0.
    registry.table.lock().unwrap().scan = u32::MAX;
    assert_eq!(registry.replace(Vec::new()), 1);
}

#[test]
fn the_scan_reply_has_no_path_or_file_name() {
    let tmp = home();
    let nested = format!("-Users-x-{NAMES}");
    claude(tmp.path(), &nested, UUID_A, "a claude chat");
    claude(tmp.path(), "second-project", UUID_B, "another one");
    let codex_file = tmp.path().join(".codex/sessions/2026/12/22").join(format!(
        "rollout-2026-12-22T10-00-00-{NAMES}-{UUID_C}.jsonl"
    ));
    let line =
        serde_json::json!({"type": "response_item", "payload": {"type": "message", "role": "user",
        "content": [{"type": "input_text", "text": "a codex chat"}]}})
        .to_string();
    write(&codex_file, &[HEADER, &line]);
    let registry = Registry::new();
    let home_text = tmp.path().to_str().unwrap().to_owned();
    let replies = [
        reply_with(&registry, tmp.path(), &BOTH, limits(), BTreeSet::new()),
        reply_with(
            &registry,
            tmp.path(),
            &[Source::Codex],
            limits(),
            BTreeSet::new(),
        ),
        // A walk that stops early, and one with nothing found.
        run(
            &registry,
            tmp.path(),
            &BOTH,
            limits(),
            &|| true,
            NEVER,
            BTreeSet::new,
        ),
        reply_with(
            &registry,
            tempfile::tempdir().unwrap().path(),
            &BOTH,
            limits(),
            BTreeSet::new(),
        ),
    ];
    assert!(matches!(&replies[0], Reply::Sources { rows, .. } if rows.len() == 3));
    let mut every = replies
        .into_iter()
        .chain([
            Reply::Busy,
            Reply::Invalid,
            Reply::NotOffered,
            Reply::Unavailable,
        ])
        .collect::<Vec<_>>();
    every.extend(Reply::all_failures());
    for reply in &every {
        let json = serde_json::to_string(reply).unwrap();
        let debug = format!("{reply:?}");
        let log = crate::chat_history::command::log_line("sources", reply.code());
        for text in [&json, &debug, &log] {
            assert!(!text.contains(NAMES), "{}", reply.code());
            assert!(!text.contains(&home_text), "{}", reply.code());
            assert!(!text.contains("projects"), "{}", reply.code());
            assert!(!text.contains(".jsonl"), "{}", reply.code());
        }
    }
    // Only the fixed row fields are on the wire.
    let json: serde_json::Value = serde_json::to_value(&every[0]).unwrap();
    for row in json["rows"].as_array().unwrap() {
        let mut keys: Vec<&str> = row
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["bytes", "id", "imported", "modified", "source", "title"]
        );
    }
    let mut top: Vec<&str> = json
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    top.sort_unstable();
    assert_eq!(top, ["outcome", "partial", "rows", "scan", "sources"]);
}

// ---- the visit cap keeps what was admitted -----------------------------------------------------------------

#[test]
fn the_visit_cap_keeps_the_rows_admitted_before_it() {
    let tmp = home();
    codex(tmp.path(), "2026/12/22", UUID_A, "first");
    codex(tmp.path(), "2026/12/22", UUID_B, "second");
    // Entries: year, month, day, file 1, file 2. A cap of 4 admits the first file and stops at the second.
    let cap = Limits {
        list_max: 1_000,
        visit_max: 4,
    };
    let result = found_scan(tmp.path(), &BOTH, cap, NEVER);
    assert!(result.partial);
    assert_eq!(result.items.len(), 1);
    // A cap that fits them all keeps both and is not partial.
    let cap = Limits {
        list_max: 1_000,
        visit_max: 5,
    };
    let result = found_scan(tmp.path(), &BOTH, cap, NEVER);
    assert!(!result.partial);
    assert_eq!(result.items.len(), 2);
}

#[test]
fn the_clock_runs_out_on_a_later_file_but_earlier_rows_stay() {
    let tmp = home();
    codex(tmp.path(), "2026/12/22", UUID_A, "first");
    codex(tmp.path(), "2026/12/22", UUID_B, "second");
    // How many times a whole scan asks the clock.
    let asked = Cell::new(0);
    let counting = || {
        asked.set(asked.get() + 1);
        false
    };
    assert_eq!(
        found_scan(tmp.path(), &BOTH, limits(), &counting)
            .items
            .len(),
        2
    );
    // Then run it with the clock running out at every possible call: a scan that was cut keeps what it had
    // admitted, never more than there is, and some cut lands between the two files.
    let mut kept_one_cut = false;
    let mut last = 0;
    for after in 0..=asked.get() {
        let calls = Cell::new(0);
        let over = || {
            calls.set(calls.get() + 1);
            calls.get() > after
        };
        let result = found_scan(tmp.path(), &BOTH, limits(), &over);
        assert!(result.items.len() <= 2 && result.items.len() >= last);
        last = result.items.len();
        assert!(result.partial || result.items.len() == 2);
        kept_one_cut |= result.partial && result.items.len() == 1;
    }
    assert!(kept_one_cut);
}

// ---- I/O errors make the scan partial ------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn a_root_that_cannot_be_checked_makes_the_scan_partial() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "prompt");
    let dot = tmp.path().join(".claude");
    std::fs::set_permissions(&dot, std::fs::Permissions::from_mode(0o000)).unwrap();
    let result = found_scan(tmp.path(), &BOTH, limits(), NEVER);
    std::fs::set_permissions(&dot, std::fs::Permissions::from_mode(0o700)).unwrap();
    if unsafe { libc::geteuid() } != 0 {
        assert!(result.partial);
        assert_eq!(status(&result, Source::ClaudeCode), Status::Missing);
    }
}

/// A reader that fails: a read error is not the end of the file.
struct Failing;

impl std::io::Read for Failing {
    fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
        Err(std::io::ErrorKind::Other.into())
    }
}

impl BufRead for Failing {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        Err(std::io::ErrorKind::Other.into())
    }
    fn consume(&mut self, _: usize) {}
}

#[test]
fn a_read_error_is_not_the_end_of_the_file() {
    let titled = title_from(Failing, Source::ClaudeCode, NEVER);
    assert!(titled.failed && titled.title.is_none() && !titled.expired);
    assert_eq!(header_from(Failing, NEVER), Header::Unreadable);
}

// ---- the command's own bound ---------------------------------------------------------------------------------

/// The most a test waits for a worker's exit signal (an upper bound only: it returns the moment the worker ends).
const WORKER_EXIT: Duration = Duration::from_secs(30);

fn leaked() -> &'static Registry {
    Box::leak(Box::new(Registry::new()))
}

fn nothing() -> Prepared {
    Prepared {
        partial: false,
        sources: Vec::new(),
        rows: Vec::new(),
        items: Vec::new(),
    }
}

#[test]
fn a_stalled_scan_is_given_up_on_and_its_late_result_is_discarded() {
    let registry = leaked();
    let (release, wait_for_it) = std::sync::mpsc::channel::<()>();
    // Paused clock: the wait ends the moment the runtime has nothing else to do, with no sleeping.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .start_paused(true)
        .build()
        .unwrap();
    let wait = Duration::from_secs(4);
    let first = runtime.block_on(bounded(registry, wait, move || {
        // The stalled reader: blocks until the test lets it go.
        let _ = wait_for_it.recv();
        Ok(nothing())
    }));
    assert!(matches!(first, Reply::Unavailable));
    // The worker is alive and holds the slot: a second request is busy, and nothing started.
    let second = runtime.block_on(bounded(registry, wait, || Ok(nothing())));
    assert!(matches!(second, Reply::Busy));
    // Let it finish; the slot frees only when its thread ends.
    release.send(()).unwrap();
    assert!(registry.wait_idle(WORKER_EXIT));
    // Its late result never replaced the table.
    assert_eq!(locked(&registry.table).scan, 0);
    // The next scan runs normally and is number 1.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let third = runtime.block_on(bounded(registry, Duration::from_secs(60), || Ok(nothing())));
    assert!(matches!(third, Reply::Sources { scan: 1, .. }));
}

#[test]
fn a_scan_that_finishes_in_time_commits_and_frees_the_slot() {
    let registry = leaked();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let reply = runtime.block_on(bounded(registry, Duration::from_secs(60), || Ok(nothing())));
    assert!(matches!(reply, Reply::Sources { scan: 1, .. }));
    let invalid = runtime.block_on(bounded(registry, Duration::from_secs(60), || {
        Err(Reply::Invalid)
    }));
    assert!(matches!(invalid, Reply::Invalid));
    assert!(registry.wait_idle(WORKER_EXIT));
    assert_eq!(locked(&registry.table).scan, 1);
}

#[test]
fn the_sources_debug_text_is_counts_only() {
    let reply = Reply::Sources {
        scan: 7,
        partial: true,
        sources: Vec::new(),
        rows: Vec::new(),
    };
    let text = format!("{reply:?}");
    assert!(text.contains("rows: 0") && !text.contains('7'));
}

// ---- import (PR 2) ---------------------------------------------------------------------------------------------

/// Scans `home` into `registry` and returns the scan number and each row's (id, origin-order) ids.
fn scanned(registry: &Registry, home: &Path) -> (u32, Vec<Row>) {
    match reply_with(registry, home, &BOTH, limits(), BTreeSet::new()) {
        Reply::Sources { scan, rows, .. } => (scan, rows),
        _ => panic!("not a sources reply"),
    }
}

fn imported_items(reply: Reply) -> Vec<Item> {
    match reply {
        Reply::Imported { items } => items,
        _ => panic!("not an import reply"),
    }
}

/// One import against a registry of its own, without the thread and the wait (see `import_bounded`).
fn import(
    registry: &Registry,
    scan: u32,
    ids: &[u32],
    remember: impl FnMut(PathBuf, Identity, bool) -> u32,
) -> Reply {
    if let Some(reply) = import_check(ids) {
        return reply;
    }
    let Some(_running) = registry.claim() else {
        return Reply::Busy;
    };
    import_commit(import_read(registry, scan, ids), remember)
}

/// An import with a session table of its own (ids start at 100).
fn import_ids(registry: &Registry, scan: u32, ids: &[u32]) -> Reply {
    let mut next = 100;
    import(registry, scan, ids, |_, _, _| {
        next += 1;
        next
    })
}

#[test]
fn an_import_reads_the_ticked_chats_and_remembers_them() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "hello claude");
    codex(tmp.path(), "2026/12/22", UUID_B, "hello codex");
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    assert_eq!(rows.len(), 2);
    let ids: Vec<u32> = rows.iter().map(|r| r.id).collect();
    let mut remembered = Vec::new();
    let reply = import(&registry, scan, &ids, |path, identity, _| {
        remembered.push((path, identity));
        remembered.len() as u32
    });
    let items = imported_items(reply);
    assert_eq!(items.len(), 2);
    for item in &items {
        assert_eq!(item.outcome, ItemOutcome::Picked);
        assert!(item.text.as_deref().unwrap().contains("hello"));
        assert!(!item.tail);
    }
    let origins: BTreeSet<_> = items.iter().map(|i| i.origin.clone().unwrap()).collect();
    assert_eq!(
        origins,
        BTreeSet::from([UUID_A.to_owned(), UUID_B.to_owned()])
    );
    let sources: BTreeSet<_> = items.iter().map(|i| i.source.unwrap()).collect();
    assert_eq!(sources, BTreeSet::from(BOTH));
    assert_eq!(remembered.len(), 2);
    // The slot is free again.
    assert!(registry.claim().is_some());
}

#[test]
fn more_than_the_import_limit_reads_nothing() {
    let tmp = home();
    let registry = Registry::new();
    let (scan, _) = scanned(&registry, tmp.path());
    let many: Vec<u32> = (1..=IMPORT_MAX as u32 + 1).collect();
    let mut asked = 0;
    let reply = import(&registry, scan, &many, |_, _, _| {
        asked += 1;
        asked
    });
    assert!(matches!(reply, Reply::TooMany));
    assert_eq!(asked, 0);
    assert_eq!(reply.code(), "too_many");
    // Exactly the limit is accepted; empty and repeated ids are invalid.
    let at_limit: Vec<u32> = (1..=IMPORT_MAX as u32).collect();
    assert!(matches!(
        import_ids(&registry, scan, &at_limit),
        Reply::Imported { .. }
    ));
    assert!(matches!(import_ids(&registry, scan, &[]), Reply::Invalid));
    assert!(matches!(
        import_ids(&registry, scan, &[1, 1]),
        Reply::Invalid
    ));
}

#[test]
fn an_unknown_id_or_an_older_scan_is_gone() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "one");
    let registry = Registry::new();
    let (first, rows) = scanned(&registry, tmp.path());
    let id = rows[0].id;
    let items = imported_items(import_ids(&registry, first, &[id, 99]));
    assert_eq!(items[0].outcome, ItemOutcome::Picked);
    assert_eq!(items[1].outcome, ItemOutcome::Gone);
    // A newer scan replaces the table: the old scan number answers gone.
    let (second, _) = scanned(&registry, tmp.path());
    assert_ne!(first, second);
    let items = imported_items(import_ids(&registry, first, &[id]));
    assert_eq!(items[0].outcome, ItemOutcome::Gone);
    assert!(items[0].text.is_none() && items[0].origin.is_none());
    let items = imported_items(import_ids(&registry, second, &[id]));
    assert_eq!(items[0].outcome, ItemOutcome::Picked);
}

#[cfg(unix)]
#[test]
fn the_import_refuses_a_swapped_file() {
    let tmp = home();
    let path = claude(tmp.path(), "proj", UUID_A, "the original");
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    // Same name, another file (another inode), renamed over the first.
    let other = tmp.path().join("other.jsonl");
    write(&other, &[&user("a replacement")]);
    std::fs::rename(&other, &path).unwrap();
    let items = imported_items(import_ids(&registry, scan, &[rows[0].id]));
    assert_eq!(items[0].outcome, ItemOutcome::Gone);
    assert!(items[0].text.is_none());
}

#[cfg(unix)]
#[test]
fn a_link_swapped_in_after_the_scan_is_gone() {
    let elsewhere = tempfile::tempdir().unwrap();
    let target = claude(elsewhere.path(), "real", UUID_B, "outside");
    let tmp = home();
    let path = claude(tmp.path(), "proj", UUID_A, "inside");
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    std::fs::remove_file(&path).unwrap();
    std::os::unix::fs::symlink(&target, &path).unwrap();
    let items = imported_items(import_ids(&registry, scan, &[rows[0].id]));
    // Opened without following a link: a link that took the file's place is gone, exactly.
    assert_eq!(items[0].outcome, ItemOutcome::Gone);
    assert!(items[0].text.is_none());
    // A removed file is gone too.
    std::fs::remove_file(&path).unwrap();
    let items = imported_items(import_ids(&registry, scan, &[rows[0].id]));
    assert_eq!(items[0].outcome, ItemOutcome::Gone);
}

#[cfg(unix)]
#[test]
fn importing_an_unreadable_file_fails() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = home();
    let path = claude(tmp.path(), "proj", UUID_A, "secret");
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
    let items = imported_items(import_ids(&registry, scan, &[rows[0].id]));
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    if unsafe { libc::geteuid() } != 0 {
        assert_eq!(items[0].outcome, ItemOutcome::Failed);
        assert!(items[0].text.is_none());
    }
}

#[test]
fn a_file_that_is_not_utf8_fails() {
    let tmp = home();
    let path = claude_path(tmp.path(), "proj", UUID_A);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, [b'{', 0xff, 0xfe, b'\n']).unwrap();
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    let items = imported_items(import_ids(&registry, scan, &[rows[0].id]));
    assert_eq!(items[0].outcome, ItemOutcome::Failed);
}

#[test]
fn a_file_over_the_cap_is_read_from_its_tail() {
    use std::io::Write;
    let tmp = home();
    let path = claude_path(tmp.path(), "proj", UUID_A);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    // 64 MiB of 1 MiB lines of `a` (the first one starts with a marker), then a short last record: over the cap
    // by a little, so the cut falls inside the first line. Plain text, so it also fits the encoded-size cap.
    let mut file = std::fs::File::create(&path).unwrap();
    let mut line = vec![b'a'; (1 << 20) - 1];
    line.push(b'\n');
    line[..7].copy_from_slice(b"OLDMARK");
    for n in 0..64 {
        file.write_all(&line).unwrap();
        line[..7].copy_from_slice(b"aaaaaaa");
        let _ = n;
    }
    let last = user("the newest message");
    file.write_all(format!("{last}\n").as_bytes()).unwrap();
    drop(file);
    let len = std::fs::metadata(&path).unwrap().len();
    assert!(len > crate::import_chat::MAX_BYTES);
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].bytes, Some(len));
    let items = imported_items(import_ids(&registry, scan, &[rows[0].id]));
    assert_eq!(items[0].outcome, ItemOutcome::Picked);
    assert!(items[0].tail);
    let text = items[0].text.as_deref().unwrap();
    // The partial first line is dropped; the last record is kept.
    assert!(text.ends_with(&format!("{last}\n")));
    assert!(!text.contains("OLDMARK"));
    assert!(text.len() as u64 <= crate::import_chat::MAX_BYTES);
}

#[test]
fn the_text_of_one_request_is_bounded() {
    let tmp = home();
    let found = |bytes: usize| {
        let path = tmp.path().join(format!("x{bytes}.jsonl"));
        std::fs::write(&path, vec![b'a'; bytes]).unwrap();
        let meta = std::fs::symlink_metadata(&path).unwrap();
        found(Source::ClaudeCode, UUID_A.to_owned(), path, &meta)
    };
    let mut left = Room {
        text: 10,
        wire: u64::MAX,
    };
    let ok = import_one(1, &found(6), &mut left);
    assert_eq!(ok.item.outcome, ItemOutcome::Picked);
    assert!(ok.keep.is_some());
    assert_eq!(left.text, 4);
    let over = import_one(2, &found(6), &mut left);
    assert_eq!(over.item.outcome, ItemOutcome::TooLarge);
    assert!(over.keep.is_none());
    assert_eq!(left.text, 4);
}

#[test]
fn a_big_chat_that_does_not_fit_what_is_left_of_the_request_is_too_large_not_an_empty_pick() {
    use std::io::{Seek, SeekFrom, Write};
    let tmp = home();
    // A file over the cap whose last byte is a newline: with only a sliver of the budget left, the old tail
    // read answered `picked` with an empty text and the page counted it as a failure.
    let path = tmp.path().join("big.jsonl");
    let mut file = std::fs::File::create(&path).unwrap();
    file.set_len(crate::import_chat::MAX_BYTES + 100).unwrap();
    file.seek(SeekFrom::Start(crate::import_chat::MAX_BYTES + 99))
        .unwrap();
    file.write_all(b"\n").unwrap();
    let meta = std::fs::symlink_metadata(&path).unwrap();
    let big = found(Source::ClaudeCode, UUID_A.to_owned(), path, &meta);
    // The last two: a window that is allowed, but starts inside a huge last record, so it holds no usable text.
    for left in [
        1,
        18 * 1024,
        crate::import_chat::MIN_TAIL - 1,
        crate::import_chat::MIN_TAIL,
        crate::import_chat::MAX_BYTES,
    ] {
        let mut room = Room {
            text: left,
            wire: u64::MAX,
        };
        let fetched = import_one(1, &big, &mut room);
        assert_eq!(fetched.item.outcome, ItemOutcome::TooLarge, "left {left}");
        assert!(fetched.item.text.is_none() && fetched.keep.is_none());
        assert_eq!(room.text, left);
    }
}

#[test]
fn an_import_while_a_scan_runs_is_busy() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "one");
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    let running = registry.claim().unwrap();
    assert!(matches!(
        import_ids(&registry, scan, &[rows[0].id]),
        Reply::Busy
    ));
    drop(running);
    assert!(matches!(
        import_ids(&registry, scan, &[rows[0].id]),
        Reply::Imported { .. }
    ));
}

#[test]
fn the_import_reply_has_no_path_or_file_name() {
    let tmp = home();
    claude(tmp.path(), &format!("-Users-x-{NAMES}"), UUID_A, "a chat");
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    let home_text = tmp.path().to_str().unwrap().to_owned();
    let replies = [
        import_ids(&registry, scan, &[rows[0].id, 77]),
        import_ids(&registry, scan, &(1..20).collect::<Vec<_>>()),
        import_ids(&registry, 999, &[1]),
    ];
    for reply in &replies {
        let json = serde_json::to_string(reply).unwrap();
        let debug = format!("{reply:?}");
        let log = crate::chat_history::command::log_line("import_sources", reply.code());
        for text in [&json, &debug, &log] {
            assert!(!text.contains(NAMES) && !text.contains(&home_text));
            assert!(!text.contains(".jsonl") && !text.contains("projects"));
        }
    }
    // Only the fixed item fields are on the wire; the chat text only inside the picked one.
    let json = serde_json::to_value(&replies[0]).unwrap();
    let first = json["items"][0].as_object().unwrap();
    let mut keys: Vec<&str> = first.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "id",
            "import_id",
            "origin",
            "outcome",
            "source",
            "text",
            "title"
        ]
    );
    assert_eq!(json["items"][1]["outcome"], "gone");
    assert!(format!("{:?}", replies[0]).contains("items: 2"));
}

// ---- import and Refresh through the same bound ----------------------------------------------------------------

fn paused_runtime() -> tokio::runtime::Runtime {
    // Paused clock: a wait ends the moment the runtime has nothing else to do, with no sleeping.
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .start_paused(true)
        .build()
        .unwrap()
}

#[test]
fn a_stalled_import_is_given_up_on_and_its_late_result_is_never_remembered() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "one");
    let registry = leaked();
    let (scan, rows) = scanned(registry, tmp.path());
    let ids = vec![rows[0].id];
    let remembered = Arc::new(AtomicUsize::new(0));
    let (release, wait_for_it) = std::sync::mpsc::channel::<()>();
    let runtime = paused_runtime();
    let wait = Duration::from_secs(4);
    let count = remembered.clone();
    let first = runtime.block_on(import_bounded(
        registry,
        wait,
        scan,
        ids.clone(),
        // The stalled reader: blocks until the test lets it go.
        move || {
            let _ = wait_for_it.recv();
        },
        move |_, _, _| {
            count.fetch_add(1, Ordering::SeqCst);
            1
        },
    ));
    assert!(matches!(first, Reply::Unavailable));
    // The worker is alive and holds the slot: a second import, a scan and a Refresh read are all busy.
    let second = runtime.block_on(import_bounded(
        registry,
        wait,
        scan,
        ids.clone(),
        || {},
        |_, _, _| 2,
    ));
    assert!(matches!(second, Reply::Busy));
    let scan_again = runtime.block_on(bounded(registry, wait, || Ok(nothing())));
    assert!(matches!(scan_again, Reply::Busy));
    let refresh = runtime.block_on(bounded_with(registry, wait, || 1, |n| n));
    assert!(matches!(refresh, Bound::Busy));
    release.send(()).unwrap();
    assert!(registry.wait_idle(WORKER_EXIT));
    // Its late result never reached the session table.
    assert_eq!(remembered.load(Ordering::SeqCst), 0);
    // The same request now works and remembers.
    let count = remembered.clone();
    let done = runtime_real().block_on(import_bounded(
        registry,
        Duration::from_secs(60),
        scan,
        ids,
        || {},
        move |_, _, _| {
            count.fetch_add(1, Ordering::SeqCst);
            9
        },
    ));
    let items = imported_items(done);
    assert_eq!(items[0].outcome, ItemOutcome::Picked);
    assert_eq!(items[0].import_id, Some(9));
    assert_eq!(remembered.load(Ordering::SeqCst), 1);
}

fn runtime_real() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
}

#[test]
fn a_stalled_refresh_read_answers_unavailable_and_frees_its_slot_when_it_ends() {
    let registry = leaked();
    let (release, wait_for_it) = std::sync::mpsc::channel::<()>();
    let runtime = paused_runtime();
    let stalled = runtime.block_on(bounded_with(
        registry,
        Duration::from_secs(4),
        move || {
            let _ = wait_for_it.recv();
            "late"
        },
        |late| late,
    ));
    assert!(matches!(stalled, Bound::Unavailable));
    release.send(()).unwrap();
    assert!(registry.wait_idle(WORKER_EXIT));
    let ok = runtime_real().block_on(bounded_with(
        registry,
        Duration::from_secs(60),
        || 5,
        |n| n + 1,
    ));
    assert!(matches!(ok, Bound::Done(6)));
}

#[test]
fn the_import_wait_is_sized_from_the_byte_caps() {
    // 20 chats of at most 64 MiB each, read at 64 MiB/s, fit in the budget; the wait adds the margin.
    assert!(
        IMPORT_MAX as u64 * crate::import_chat::MAX_BYTES / (64 * 1024 * 1024)
            <= IMPORT_BUDGET.as_secs()
    );
    assert_eq!(IMPORT_WAIT, IMPORT_BUDGET + WAIT_MARGIN);
    // A Refresh read is one file: it keeps its own, shorter wait.
    assert!(crate::import_chat::MAX_BYTES / (64 * 1024 * 1024) <= REFRESH_BUDGET.as_secs());
    assert_eq!(REFRESH_WAIT, REFRESH_BUDGET + WAIT_MARGIN);
}

// ---- the request commits, never the worker -------------------------------------------------------------------

#[test]
fn a_result_that_arrives_after_the_deadline_is_never_committed() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let registry = leaked();
    let committed = Arc::new(AtomicUsize::new(0));
    let (release, wait_for_it) = std::sync::mpsc::channel::<()>();
    let count = committed.clone();
    let answer = paused_runtime().block_on(bounded_with(
        registry,
        Duration::from_secs(4),
        move || {
            let _ = wait_for_it.recv();
            7
        },
        move |n| {
            count.fetch_add(1, Ordering::SeqCst);
            n
        },
    ));
    assert!(matches!(answer, Bound::Unavailable));
    // Still running: the slot is held.
    assert!(registry.claim().is_none());
    release.send(()).unwrap();
    assert!(registry.wait_idle(WORKER_EXIT));
    assert_eq!(committed.load(Ordering::SeqCst), 0);
    // In time, it is committed exactly once, by the request.
    let count = committed.clone();
    let answer = runtime_real().block_on(bounded_with(
        registry,
        Duration::from_secs(60),
        || 7,
        move |n| {
            count.fetch_add(1, Ordering::SeqCst);
            n + 1
        },
    ));
    assert!(matches!(answer, Bound::Done(8)));
    assert_eq!(committed.load(Ordering::SeqCst), 1);
}

#[test]
fn a_request_that_is_dropped_never_commits_and_the_slot_frees_only_when_the_worker_exits() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let registry = leaked();
    let committed = Arc::new(AtomicUsize::new(0));
    let (release, wait_for_it) = std::sync::mpsc::channel::<()>();
    let count = committed.clone();
    // The outer timeout fires first (paused clock) and drops the request future while its worker stalls.
    let outcome = paused_runtime().block_on(async {
        tokio::time::timeout(
            Duration::from_secs(1),
            bounded_with(
                registry,
                Duration::from_secs(60),
                move || {
                    let _ = wait_for_it.recv();
                },
                move |()| {
                    count.fetch_add(1, Ordering::SeqCst);
                },
            ),
        )
        .await
    });
    assert!(outcome.is_err());
    // The request is gone, the worker is not: the slot is still held.
    assert!(registry.claim().is_none());
    assert!(!registry.wait_idle(Duration::from_millis(1)));
    release.send(()).unwrap();
    assert!(registry.wait_idle(WORKER_EXIT));
    assert_eq!(committed.load(Ordering::SeqCst), 0);
    assert!(registry.claim().is_some());
}

// ---- the handle of Refresh is bound to path, identity and mode --------------------------------------------------

#[cfg(unix)]
#[test]
fn a_file_replaced_at_the_same_path_gets_a_new_handle_and_the_old_one_refuses_it() {
    use crate::import_chat::{Kept, reread_found};
    let tmp = home();
    let path = claude(tmp.path(), "proj", UUID_A, "file A");
    let registry = Registry::new();
    let mut kept = Kept::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    let first = imported_items(import(&registry, scan, &[rows[0].id], |p, i, t| {
        kept.remember_found(p, i, t)
    }));
    let old_handle = first[0].import_id.unwrap();
    // The same file again: the same handle.
    let (scan, rows) = scanned(&registry, tmp.path());
    let again = imported_items(import(&registry, scan, &[rows[0].id], |p, i, t| {
        kept.remember_found(p, i, t)
    }));
    assert_eq!(again[0].import_id, Some(old_handle));
    // File B replaces it at the same path; a new scan and import give a different handle.
    let other = tmp.path().join("b.jsonl");
    write(&other, &[&user("file B")]);
    std::fs::rename(&other, &path).unwrap();
    let (scan, rows) = scanned(&registry, tmp.path());
    let second = imported_items(import(&registry, scan, &[rows[0].id], |p, i, t| {
        kept.remember_found(p, i, t)
    }));
    let new_handle = second[0].import_id.unwrap();
    assert_ne!(new_handle, old_handle);
    assert!(second[0].text.as_deref().unwrap().contains("file B"));
    // The old row's Refresh refuses B; the new row's reads it.
    let (old_path, old_identity) = kept.get(old_handle).unwrap();
    assert_eq!(
        reread_found(&old_path, old_identity),
        Err(crate::import_chat::ReadError::Failed)
    );
    let (new_path, new_identity) = kept.get(new_handle).unwrap();
    assert!(
        reread_found(&new_path, new_identity)
            .unwrap()
            .0
            .contains("file B")
    );
}

// ---- bounds of an import ------------------------------------------------------------------------------------------

#[test]
fn a_long_list_is_too_many_before_it_is_deduplicated() {
    let tmp = home();
    let registry = Registry::new();
    let (scan, _) = scanned(&registry, tmp.path());
    let repeated = vec![1; IMPORT_MAX + 1];
    assert!(matches!(
        import_ids(&registry, scan, &repeated),
        Reply::TooMany
    ));
    assert!(matches!(
        import_ids(&registry, scan, &[1, 1]),
        Reply::Invalid
    ));
}

#[test]
fn control_heavy_text_is_cut_by_the_encoded_size_not_the_raw_size() {
    let tmp = home();
    // 17 MiB of a control character is 17 MiB raw but over 100 MiB as JSON (`\u0001` each).
    let path = claude_path(tmp.path(), "proj", UUID_A);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, vec![1u8; 17 << 20]).unwrap();
    claude(tmp.path(), "other", UUID_B, "an ordinary chat");
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    let heavy = rows.iter().find(|r| r.bytes == Some(17 << 20)).unwrap().id;
    let plain = rows.iter().find(|r| r.bytes != Some(17 << 20)).unwrap().id;
    let items = imported_items(import_ids(&registry, scan, &[heavy, plain]));
    assert_eq!(items[0].outcome, ItemOutcome::TooLarge);
    assert!(items[0].text.is_none() && items[0].import_id.is_none());
    // Room is not spent on what did not fit.
    assert_eq!(items[1].outcome, ItemOutcome::Picked);
    let wire: u64 = items.iter().map(encoded_len).sum();
    assert!(wire < IMPORT_WIRE_MAX);
    // The measure agrees with the serializer.
    assert_eq!(
        encoded_len(&items[1]),
        serde_json::to_vec(&items[1]).unwrap().len() as u64
    );
}

#[test]
fn a_result_ready_together_with_the_timer_is_not_committed_after_the_deadline() {
    // `tokio::time::timeout` polls the inner future first, so a result and an expired timer can be ready at one
    // poll. That cannot be forced from outside deterministically, so the last step is tested on its own: the
    // same function `bounded_with` calls with the clock at the moment the result is received.
    let registry = leaked();
    let start = tokio::time::Instant::now();
    let deadline = start + Duration::from_secs(5);
    let mut commits = 0;
    let running = registry.claim().unwrap();
    let late = settle(1, running, deadline, deadline, |n| {
        commits += 1;
        n
    });
    assert!(matches!(late, Bound::Unavailable));
    assert_eq!(commits, 0);
    // The slot is free again right after, either way.
    let running = registry.claim().unwrap();
    let after = settle(
        1,
        running,
        deadline + Duration::from_millis(1),
        deadline,
        |n| {
            commits += 1;
            n
        },
    );
    assert!(matches!(after, Bound::Unavailable));
    assert_eq!(commits, 0);
    let running = registry.claim().unwrap();
    let early = settle(
        1,
        running,
        deadline - Duration::from_millis(1),
        deadline,
        |n| {
            commits += 1;
            n + 1
        },
    );
    assert!(matches!(early, Bound::Done(2)));
    assert_eq!(commits, 1);
    assert!(registry.claim().is_some());
}

#[test]
fn several_oversized_tails_keep_only_what_survives() {
    let tmp = home();
    // Three files just over the cap, each with one short record at the end: the tail read cuts away
    // nearly everything, and the text held must be the short record, not the buffer it was cut from.
    let ids = [UUID_A, UUID_B, UUID_C];
    for (n, id) in ids.iter().enumerate() {
        let path = claude_path(tmp.path(), &format!("p{n}"), id);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = std::fs::File::create(&path).unwrap();
        file.set_len(crate::import_chat::MAX_BYTES + 100).unwrap();
        use std::io::{Seek, SeekFrom, Write};
        file.seek(SeekFrom::Start(crate::import_chat::MAX_BYTES + 91))
            .unwrap();
        file.write_all(b"x\n{\"a\":1}\n").unwrap();
    }
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    assert_eq!(rows.len(), 3);
    let wanted: Vec<u32> = rows.iter().map(|r| r.id).collect();
    let items = imported_items(import_ids(&registry, scan, &wanted));
    assert!(
        items
            .iter()
            .all(|i| i.outcome == ItemOutcome::Picked && i.tail)
    );
    let held: usize = items
        .iter()
        .map(|i| i.text.as_ref().unwrap().capacity())
        .sum();
    assert!(held < 1024, "held {held} bytes");
}

#[test]
fn the_whole_batch_reply_fits_the_encoded_cap_envelope_included() {
    let tmp = home();
    // Two 8 MiB files of a control character: about 48 MiB each as JSON. The first fits, the second would
    // take the reply over the cap, so it is `too_large` and the whole reply stays within it.
    for (dir, id) in [("a", UUID_A), ("b", UUID_B)] {
        let path = claude_path(tmp.path(), dir, id);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, vec![1u8; 8 << 20]).unwrap();
    }
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    let wanted: Vec<u32> = rows.iter().map(|r| r.id).collect();
    let reply = import_ids(&registry, scan, &wanted);
    let outcomes: Vec<ItemOutcome> = match &reply {
        Reply::Imported { items } => items.iter().map(|i| i.outcome).collect(),
        _ => panic!("not an import reply"),
    };
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| **o == ItemOutcome::Picked)
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| **o == ItemOutcome::TooLarge)
            .count(),
        1
    );
    assert!(encoded_len(&reply) <= IMPORT_WIRE_MAX);
}

// ---- the chat's own work folder (owner decision 2026-12-24) -----------------------------------------------

/// A Claude Code chat whose records carry `cwd`.
fn claude_in(home: &Path, uuid: &str, cwd: &str, text: &str) -> PathBuf {
    let path = claude_path(home, "proj", uuid);
    let snapshot = serde_json::json!({"type": "file-history-snapshot"}).to_string();
    let line = serde_json::json!({"type": "user", "cwd": cwd,
        "message": {"role": "user", "content": text}})
    .to_string();
    write(&path, &[&snapshot, &line]);
    path
}

/// A Codex chat whose `session_meta` names `cwd`.
fn codex_in(home: &Path, uuid: &str, cwd: &str, text: &str) -> PathBuf {
    let path = codex_path(home, "2026/12/22", uuid);
    let meta =
        serde_json::json!({"type": "session_meta", "payload": {"id": "x", "cwd": cwd}}).to_string();
    let line = serde_json::json!({"type": "response_item", "payload": {"type": "message",
        "role": "user", "content": [{"type": "input_text", "text": text}]}})
    .to_string();
    write(&path, &[&meta, &line]);
    path
}

#[cfg(not(windows))]
#[test]
fn clean_folder_checks_the_original_text_and_refuses_what_it_would_have_to_change() {
    assert_eq!(clean_folder("/Users/a/shop"), Some("/Users/a/shop".into()));
    assert_eq!(
        clean_folder("/Users/a/ร้านค้า"),
        Some("/Users/a/ร้านค้า".into())
    );
    // A backslash is an ordinary letter in a macOS folder name; a space at the end is part of the name.
    assert_eq!(
        clean_folder("/Users/a/we\\ird"),
        Some("/Users/a/we\\ird".into())
    );
    for bad in [
        "",
        "/",
        " /Users/a/shop",
        "/Users/a/shop ",
        "/Users/a/shop\u{3000}",
        "\u{FEFF}/Users/a/shop",
        "/Users/a/shop/",
        "/Users//a",
        "/Users/./a",
        "relative/dir",
        "~/shop",
        "//server/share",
        "/a/../b",
        "/a/b\u{202E}c",
        "/a/b\nc",
        "/a/b\u{200B}c",
        "C:\\Work\\shop",
    ] {
        assert_eq!(clean_folder(bad), None, "{bad:?}");
    }
    // Capped, not cut: a path over the folder cap is dropped (half a path is another folder).
    let long = format!("/{}", "a".repeat(folder::MAX_FOLDER));
    assert_eq!(clean_folder(&long), None);
    let fits = format!("/{}", "a".repeat(folder::MAX_FOLDER - 1));
    assert_eq!(clean_folder(&fits).as_deref(), Some(fits.as_str()));
}

/// The items of a full import of every row of a scan.
fn import_all(registry: &Registry, home: &Path) -> (Vec<Row>, Vec<Item>) {
    let (scan, rows) = scanned(registry, home);
    let ids: Vec<u32> = rows.iter().map(|r| r.id).collect();
    (rows, imported_items(import_ids(registry, scan, &ids)))
}

fn item_for<'a>(items: &'a [Item], title: &str) -> &'a Item {
    items
        .iter()
        .find(|i| i.title.as_deref() == Some(title))
        .unwrap()
}

#[test]
fn the_scan_has_only_the_folder_name_and_the_import_returns_the_whole_folder_with_the_title() {
    let tmp = home();
    let shop = tmp.path().join("work/shop");
    let docs = tmp.path().join("work/docs");
    std::fs::create_dir_all(&shop).unwrap();
    std::fs::create_dir_all(&docs).unwrap();
    claude_in(
        tmp.path(),
        UUID_A,
        shop.to_str().unwrap(),
        "Fix the login page",
    );
    codex_in(
        tmp.path(),
        UUID_B,
        docs.to_str().unwrap(),
        "Draft the report",
    );
    let registry = Registry::new();
    let (scan, rows) = scanned(&registry, tmp.path());
    // The scan reply carries only the last part of a work folder; the whole path comes with the import of ticked chats.
    let wire = serde_json::to_string(&rows).unwrap();
    assert!(wire.contains("\"folder\":\"shop\"") && wire.contains("\"folder\":\"docs\""));
    assert!(!wire.contains("work/"));
    let ids: Vec<u32> = rows.iter().map(|r| r.id).collect();
    let items = imported_items(import_ids(&registry, scan, &ids));
    assert_eq!(
        item_for(&items, "Fix the login page").folder.as_deref(),
        shop.to_str()
    );
    assert_eq!(
        item_for(&items, "Draft the report").folder.as_deref(),
        docs.to_str()
    );
}

#[test]
fn a_work_folder_that_is_gone_a_file_or_home_is_not_offered() {
    let tmp = home();
    let a_file = tmp.path().join("afile");
    std::fs::write(&a_file, "x").unwrap();
    for (n, (uuid, cwd)) in [
        (UUID_A, tmp.path().join("gone")),
        (UUID_B, a_file),
        (UUID_C, tmp.path().to_path_buf()),
    ]
    .into_iter()
    .enumerate()
    {
        let path = claude_path(tmp.path(), &format!("p{n}"), uuid);
        let line = serde_json::json!({"type": "user", "cwd": cwd.to_str().unwrap(),
            "message": {"role": "user", "content": "hello"}})
        .to_string();
        write(&path, &[&line]);
    }
    let (rows, items) = import_all(&Registry::new(), tmp.path());
    assert_eq!(rows.len(), 3);
    for item in items {
        assert_eq!(item.title.as_deref(), Some("hello"));
        assert_eq!(item.folder, None);
    }
}

#[test]
fn the_first_valid_cwd_wins_and_an_invalid_one_before_it_is_skipped() {
    let tmp = home();
    let shop = tmp.path().join("shop");
    let other = tmp.path().join("other");
    std::fs::create_dir_all(&shop).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    let path = claude_path(tmp.path(), "proj", UUID_A);
    let rec = |cwd: &str, text: &str| {
        serde_json::json!({"type": "user", "cwd": cwd, "message": {"role": "user", "content": text}})
            .to_string()
    };
    write(
        &path,
        &[
            &rec("relative/dir", "First prompt"),
            &rec(shop.to_str().unwrap(), "Second"),
            &rec(other.to_str().unwrap(), "Third"),
        ],
    );
    let (_, items) = import_all(&Registry::new(), tmp.path());
    assert_eq!(items[0].folder.as_deref(), shop.to_str());
}

#[test]
fn a_chat_without_a_work_folder_still_has_its_title() {
    let tmp = home();
    claude(tmp.path(), "proj", UUID_A, "No cwd here");
    let (_, items) = import_all(&Registry::new(), tmp.path());
    assert_eq!(items[0].title.as_deref(), Some("No cwd here"));
    assert_eq!(items[0].folder, None);
}

#[test]
fn the_work_folder_is_never_in_debug_output() {
    let tmp = home();
    let shop = tmp.path().join("FOLDERSENTINEL-zq");
    std::fs::create_dir_all(&shop).unwrap();
    claude_in(tmp.path(), UUID_A, shop.to_str().unwrap(), "Title sentinel");
    let (rows, items) = import_all(&Registry::new(), tmp.path());
    assert!(items[0].folder.is_some());
    assert!(!format!("{:?}{:?}", rows[0], items[0]).contains("SENTINEL"));
}

#[cfg(not(windows))]
#[test]
fn a_scan_row_carries_only_the_last_part_of_the_work_folder() {
    let tmp = home();
    let shop = tmp.path().join("deep").join("shop-zq");
    std::fs::create_dir_all(&shop).unwrap();
    claude_in(tmp.path(), UUID_A, shop.to_str().unwrap(), "Title");
    claude(tmp.path(), "other", UUID_B, "No cwd");
    let (rows, _) = import_all(&Registry::new(), tmp.path());
    let json = serde_json::to_string(&rows).unwrap();
    assert!(json.contains("\"folder\":\"shop-zq\""));
    assert!(!json.contains("deep"));
    assert!(!json.contains(tmp.path().to_str().unwrap()));
    assert_eq!(json.matches("\"folder\"").count(), 1);
}

#[test]
fn the_folder_name_is_the_last_part_of_a_unix_or_windows_path() {
    assert_eq!(folder_name("/a/b/shop").as_deref(), Some("shop"));
    assert_eq!(folder_name("/a/b\\c").as_deref(), Some("b\\c"));
    assert_eq!(folder_name("C:\\a\\shop").as_deref(), Some("shop"));
    assert_eq!(folder_name("C:/a/shop").as_deref(), Some("shop"));
    assert_eq!(
        folder_name("\\\\host\\share\\shop").as_deref(),
        Some("shop")
    );
}

#[test]
fn a_title_is_cut_at_a_whole_grapheme() {
    // 79 letters then a family (7 code points): the cut would fall inside it, so the whole family is dropped.
    let family = "👨\u{200D}👩\u{200D}👧\u{200D}👦";
    assert_eq!(
        clean(&format!("{}{family}tail", "a".repeat(79))),
        Some("a".repeat(79))
    );
    // It fits exactly: kept whole.
    assert_eq!(
        clean(&format!("{}{family}", "a".repeat(73)))
            .unwrap()
            .chars()
            .count(),
        80
    );
    // A Thai word with tone marks is never cut between a letter and its mark.
    let thai = format!("{}ก็", "ก".repeat(78));
    assert_eq!(clean(&thai).as_deref(), Some(thai.as_str()));
    let cut = clean(&format!("{}ก็ต่อ", "ก".repeat(79))).unwrap();
    assert_eq!(cut, "ก".repeat(79));
    // A flag (two regional indicators) and a variation selector stay whole.
    assert_eq!(
        clean("Trip 🇹🇭 to ✈\u{FE0F} gate").as_deref(),
        Some("Trip 🇹🇭 to ✈\u{FE0F} gate")
    );
    assert_eq!(
        clean(&format!("{}🇹🇭", "a".repeat(79))),
        Some("a".repeat(79))
    );
    // Bidi and format controls still go; the joiner inside an emoji sequence stays.
    assert_eq!(clean("a\u{202E}b\u{200B}c").as_deref(), Some("abc"));
}

// ---- Continue: the folder that may be prefilled -------------------------------------------------------------

fn allow(_: &Path) -> bool {
    true
}

/// A home with the folders a Continue check meets, all canonical.
fn continue_home() -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(tmp.path()).unwrap();
    std::fs::create_dir_all(home.join("Work/shop")).unwrap();
    std::fs::create_dir_all(home.join(".ssh/keys")).unwrap();
    std::fs::create_dir_all(home.join("Work/.hidden")).unwrap();
    (tmp, home)
}

#[test]
fn continue_prefills_an_ordinary_folder_in_display_form() {
    let (_tmp, home) = continue_home();
    let shop = home.join("Work/shop");
    assert_eq!(
        continue_folder_in(shop.to_str().unwrap(), &home, &allow).as_deref(),
        Some("~/Work/shop")
    );
}

#[test]
fn continue_does_not_prefill_a_link_a_dot_folder_a_folder_outside_home_home_itself_or_a_missing_one()
 {
    let (_tmp, home) = continue_home();
    let outside = tempfile::tempdir().unwrap();
    let outside_dir = std::fs::canonicalize(outside.path()).unwrap();
    // A link to an ordinary folder, and a folder reached through a linked parent.
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(home.join("Work/shop"), home.join("Work/link")).unwrap();
        std::os::unix::fs::symlink(home.join("Work"), home.join("parent-link")).unwrap();
        for linked in [home.join("Work/link"), home.join("parent-link/shop")] {
            assert_eq!(
                continue_folder_in(linked.to_str().unwrap(), &home, &allow),
                None
            );
        }
    }
    let a_file = home.join("Work/file.txt");
    std::fs::write(&a_file, "x").unwrap();
    let refused: Vec<PathBuf> = vec![
        home.join(".ssh"),
        home.join(".ssh/keys"),
        home.join("Work/.hidden"),
        outside_dir,
        home.clone(),
        home.join("Work/gone"),
        a_file,
    ];
    for path in refused {
        assert_eq!(
            continue_folder_in(path.to_str().unwrap(), &home, &allow),
            None,
            "{path:?}"
        );
    }
    // A text the folder rule refuses never reaches the disk.
    assert_eq!(continue_folder_in("Work/shop", &home, &allow), None);
    assert_eq!(
        continue_folder_in(
            &format!("{}/", home.join("Work/shop").display()),
            &home,
            &allow
        ),
        None
    );
}

#[test]
fn continue_does_not_prefill_a_folder_the_bridge_policy_refuses() {
    let (_tmp, home) = continue_home();
    let shop = home.join("Work/shop");
    assert_eq!(
        continue_folder_in(shop.to_str().unwrap(), &home, &|_| false),
        None
    );
}

#[test]
fn the_real_bridge_policy_accepts_an_ordinary_folder_and_refuses_the_system() {
    let accept = |folder: &Path| {
        folder::permit(
            folder,
            Some(chela_bridge::wire::SandboxPreset::WorkspaceWrite),
        )
        .is_ok()
    };
    let tmp = tempfile::tempdir().unwrap();
    let dir = std::fs::canonicalize(tmp.path()).unwrap();
    assert!(accept(&dir));
    assert!(!accept(Path::new("/")));
}
