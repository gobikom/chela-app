//! Argument building, validation, parsing and the fake-chela runs. No test reads the real `~/.chela`:
//! `chela` here is a script in a temp folder that records its arguments and prints canned output.
use super::*;
use std::fs;
use std::sync::Mutex;

/// A fake native dialog: answers as told and records what it was shown.
struct Dialog {
    allow: bool,
    shown: Mutex<Vec<String>>,
}

impl Dialog {
    fn new(allow: bool) -> Self {
        Dialog {
            allow,
            shown: Mutex::new(vec![]),
        }
    }

    fn shown(&self) -> Vec<String> {
        self.shown.lock().unwrap().clone()
    }
}

impl Approver for Dialog {
    fn approve(&self, prompt: &Prompt<'_>) -> bool {
        // The real approver refuses (false) when the text cannot be shown whole.
        let Some((_, body)) = dialog_text(crate::notify::Lang::En, prompt) else {
            return false;
        };
        self.shown.lock().unwrap().push(body);
        self.allow
    }
}

/// `execute` with a dialog that allows everything.
fn execute(exe: &Path, request: Request) -> Reply {
    super::execute(exe, request, &Dialog::new(true), &run::Cancel::default())
}

fn execute_with(exe: &Path, request: Request, dialog: &Dialog) -> Reply {
    super::execute(exe, request, dialog, &run::Cancel::default())
}

fn add_req(name: &str, transport: Transport) -> AddRequest {
    AddRequest {
        name: name.into(),
        transport,
        url: None,
        command: None,
        args: vec![],
        token_file: None,
        env_file: None,
        session: 0,
        autoload: None,
        timeout_secs: None,
        replace: false,
    }
}

fn web(name: &str, url: &str) -> AddRequest {
    AddRequest {
        url: Some(url.into()),
        ..add_req(name, Transport::Web)
    }
}

fn program(name: &str, command: &str) -> AddRequest {
    AddRequest {
        command: Some(command.into()),
        ..add_req(name, Transport::Program)
    }
}

fn strs(argv: &[OsString]) -> Vec<String> {
    argv.iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect()
}

fn regular(dir: &Path, name: &str) -> PathBuf {
    let path = fs::canonicalize(dir).unwrap().join(name);
    fs::write(&path, "x").unwrap();
    path
}

#[test]
fn the_name_rule_is_chelas() {
    for ok in ["a", "github", "my_server-2", &"a".repeat(64), "-lead", "9"] {
        assert!(valid_name(ok), "{ok}");
    }
    for bad in [
        "",
        "my connector",
        "a/b",
        "a.b",
        "naïve",
        "tab\t",
        &"a".repeat(65),
        "a\0b",
        "ก",
    ] {
        assert!(!valid_name(bad), "{bad:?}");
    }
}

#[test]
fn a_web_connector_builds_the_exact_argument_vector() {
    let dir = tempfile::tempdir().unwrap();
    let token = regular(dir.path(), "token.txt");
    let req = AddRequest {
        autoload: Some(false),
        timeout_secs: Some(60),
        replace: true,
        ..web("github", "https://mcp.example.com/sse")
    };
    let argv = build_add(&req, Some(&token), None).unwrap();
    assert_eq!(
        strs(&argv),
        [
            "mcp",
            "add",
            "github",
            "--url",
            "https://mcp.example.com/sse",
            "--auth-token-file",
            token.to_str().unwrap(),
            "--autoload",
            "false",
            "--timeout-secs",
            "60",
            "--replace"
        ]
    );
}

#[test]
fn a_program_connector_builds_one_arg_flag_per_line() {
    let dir = tempfile::tempdir().unwrap();
    let env = regular(dir.path(), "env.txt");
    let req = AddRequest {
        args: vec!["-y".into(), "@x/server".into(), "--flag=a b".into()],
        ..program("memory", "npx")
    };
    let argv = build_add(&req, None, Some(&env)).unwrap();
    assert_eq!(
        strs(&argv),
        [
            "mcp",
            "add",
            "memory",
            "--command",
            "npx",
            "--arg",
            "-y",
            "--arg",
            "@x/server",
            "--arg",
            "--flag=a b",
            "--env-file",
            env.to_str().unwrap()
        ]
    );
}

#[test]
fn every_value_is_checked_before_a_process_could_start() {
    let dir = tempfile::tempdir().unwrap();
    let file = regular(dir.path(), "f.txt");
    let long = "x".repeat(2049);
    let cases: Vec<(AddRequest, Option<&Path>, Option<&Path>, Invalid)> = vec![
        (
            web("bad name", "https://a.example"),
            None,
            None,
            Invalid::Name,
        ),
        (web("a", "ftp://a.example"), None, None, Invalid::Url),
        (web("a", "https://"), None, None, Invalid::Url),
        (web("a", "-https://a.example"), None, None, Invalid::Url),
        (web("a", "https://a.example/ x"), None, None, Invalid::Url),
        (
            web("a", &format!("https://a.example/{long}")),
            None,
            None,
            Invalid::Url,
        ),
        (add_req("a", Transport::Web), None, None, Invalid::Url),
        (
            add_req("a", Transport::Program),
            None,
            None,
            Invalid::Command,
        ),
        (program("a", ""), None, None, Invalid::Command),
        (program("a", "--evil"), None, None, Invalid::Command),
        (
            program("a", &"c".repeat(1025)),
            None,
            None,
            Invalid::Command,
        ),
        (program("a", "n\0px"), None, None, Invalid::Command),
        (
            AddRequest {
                args: vec![String::new()],
                ..program("a", "npx")
            },
            None,
            None,
            Invalid::Args,
        ),
        (
            AddRequest {
                args: vec!["x".repeat(1025)],
                ..program("a", "npx")
            },
            None,
            None,
            Invalid::Args,
        ),
        (
            AddRequest {
                args: vec!["x".into(); 33],
                ..program("a", "npx")
            },
            None,
            None,
            Invalid::Args,
        ),
        (
            AddRequest {
                timeout_secs: Some(0),
                ..web("a", "https://a.example")
            },
            None,
            None,
            Invalid::Timeout,
        ),
        (
            AddRequest {
                timeout_secs: Some(86_401),
                ..web("a", "https://a.example")
            },
            None,
            None,
            Invalid::Timeout,
        ),
        // A token file is for a web address only; an environment file for a program only.
        (program("a", "npx"), Some(&file), None, Invalid::Combination),
        (
            web("a", "https://a.example"),
            None,
            Some(&file),
            Invalid::Combination,
        ),
        (
            AddRequest {
                command: Some("npx".into()),
                ..web("a", "https://a.example")
            },
            None,
            None,
            Invalid::Combination,
        ),
        (
            AddRequest {
                url: Some("https://a.example".into()),
                ..program("a", "npx")
            },
            None,
            None,
            Invalid::Combination,
        ),
    ];
    for (req, token, env, why) in cases {
        assert_eq!(build_add(&req, token, env), Err(why), "{req:?}");
    }
}

#[test]
fn a_file_must_be_an_absolute_existing_regular_file() {
    let dir = tempfile::tempdir().unwrap();
    let file = regular(dir.path(), "f.txt");
    assert!(file_ok(&file));
    // Cargo runs tests in the crate's folder, so this file exists and only the relative path is wrong.
    assert!(Path::new("Cargo.toml").is_file());
    assert!(!file_ok(Path::new("Cargo.toml")));
    assert!(!file_ok(&dir.path().join("missing.txt")));
    let folder = fs::canonicalize(dir.path()).unwrap();
    assert!(!file_ok(&folder), "a folder");
    assert!(CheckedPick::new(folder).is_none(), "a picked folder");
    #[cfg(unix)]
    {
        let link = fs::canonicalize(dir.path()).unwrap().join("link.txt");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert!(!file_ok(&link), "chela does not follow a link");
    }
    let req = web("a", "https://a.example");
    for bad in [Path::new("relative.txt"), &dir.path().join("missing.txt")] {
        assert_eq!(build_add(&req, Some(bad), None), Err(Invalid::File));
    }
}

#[test]
fn usable_refuses_a_picked_folder() {
    let dir = tempfile::tempdir().unwrap();
    let file = regular(dir.path(), "file.txt");
    let folder = file.parent().unwrap().to_str().unwrap();
    assert!(usable(file.to_str().unwrap()).is_some());
    assert!(usable(folder).is_none());
}

#[cfg(unix)]
#[test]
fn usable_keeps_the_resolved_target_of_a_picked_symlink() {
    let dir = tempfile::tempdir().unwrap();
    let target = regular(dir.path(), "target.txt");
    let link = target.with_file_name("link.txt");
    std::os::unix::fs::symlink(&target, &link).unwrap();

    let pick = usable(link.to_str().unwrap()).unwrap();
    assert_eq!(pick.path, target);
}

#[test]
fn named_commands_check_the_name_and_ask_for_json_where_chela_has_it() {
    assert_eq!(
        strs(&build_named("test", "gh").unwrap()),
        ["mcp", "test", "gh", "--json"]
    );
    assert_eq!(
        strs(&build_named("enable", "gh").unwrap()),
        ["mcp", "enable", "gh", "--json"]
    );
    assert_eq!(
        strs(&build_named("disable", "gh").unwrap()),
        ["mcp", "disable", "gh", "--json"]
    );
    assert_eq!(
        strs(&build_named("remove", "gh").unwrap()),
        ["mcp", "remove", "gh"]
    );
    assert_eq!(build_named("remove", "a b"), Err(Invalid::Name));
    assert_eq!(build_named("test", ""), Err(Invalid::Name));
}

const LIST_GH: &str = r#"{"servers":[{"name":"gh","valid":true,"transport":"http","target":"https://mcp.example.com","enabled":true,"auth_token":false,"env_keys":[],"invalid_env_keys":0,"timeout_secs":null}]}"#;

const LIST: &str = r#"{"servers":[
 {"name":"github","valid":true,"transport":"http","target":"https://mcp.example.com","enabled":true,"auth_token":true,"env_keys":[],"invalid_env_keys":0,"timeout_secs":null},
 {"name":"memory","valid":true,"transport":"stdio","target":"npx","enabled":false,"auth_token":false,"env_keys":["SECRET_KEY_NAME","B"],"invalid_env_keys":1,"timeout_secs":60},
 {"name":null,"valid":false,"transport":"stdio","target":null,"enabled":true,"auth_token":false,"env_keys":[],"invalid_env_keys":0,"timeout_secs":null}
]}"#;

#[test]
fn a_list_becomes_closed_rows_with_no_secret_key_or_argument() {
    let rows = parse_list(LIST.as_bytes()).unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].name.as_deref(), Some("github"));
    assert_eq!(rows[0].transport, "web");
    assert_eq!(rows[0].target.as_deref(), Some("https://mcp.example.com"));
    assert!(rows[0].enabled && rows[0].token);
    assert_eq!(rows[1].transport, "program");
    assert_eq!(
        (rows[1].enabled, rows[1].env_count, rows[1].timeout_secs),
        (false, 3, Some(60))
    );
    assert_eq!(rows[2].name, None);
    let sent = serde_json::to_string(&rows).unwrap();
    assert!(
        !sent.contains("SECRET_KEY_NAME"),
        "env key names are user-written: only a count goes to the page"
    );
}

#[test]
fn an_unexpected_list_shape_is_refused_whole() {
    for bad in [
        "",
        "[]",
        "{}",
        r#"{"servers":"x"}"#,
        r#"{"servers":[{"transport":"ssh","enabled":true,"auth_token":false}]}"#,
        r#"{"servers":[{"transport":"http","enabled":"yes","auth_token":false}]}"#,
    ] {
        assert!(parse_list(bad.as_bytes()).is_none(), "{bad}");
    }
    let many = format!(
        r#"{{"servers":[{}]}}"#,
        vec![r#"{"name":"a","valid":true,"transport":"http","target":null,"enabled":true,"auth_token":false}"#; 201].join(",")
    );
    assert!(parse_list(many.as_bytes()).is_none());
}

#[test]
fn a_name_chela_would_not_accept_is_not_shown() {
    let list = r#"{"servers":[{"name":"bad name!","valid":true,"transport":"http","target":"https://a.example","enabled":true,"auth_token":false,"env_keys":[],"invalid_env_keys":0}]}"#;
    assert_eq!(parse_list(list.as_bytes()).unwrap()[0].name, None);
}

#[test]
fn a_test_result_is_a_closed_status() {
    assert_eq!(
        parse_test(br#"{"name":"x","status":"ok","tool_count":12,"elapsed_ms":5}"#),
        Some((TestStatus::Ok, Some(12)))
    );
    assert_eq!(
        parse_test(br#"{"status":"timeout","tool_count":null}"#),
        Some((TestStatus::Timeout, None))
    );
    for bad in [r#"{"status":"exploded"}"#, r#"{"status":7}"#, "{}", "nope"] {
        assert_eq!(parse_test(bad.as_bytes()), None, "{bad}");
    }
}

#[test]
fn the_page_cannot_widen_a_request() {
    let ok = |json: &str| serde_json::from_str::<Request>(json).is_ok();
    assert!(ok(r#"{"action":"list"}"#));
    assert!(ok(
        r#"{"action":"pick_file","purpose":"token","session":1}"#
    ));
    assert!(ok(r#"{"action":"remove","name":"gh"}"#));
    assert!(ok(
        r#"{"action":"add","name":"gh","transport":"web","url":"https://a.example","token_file":3}"#
    ));
    for bad in [
        r#"{"action":"run","name":"gh"}"#,
        r#"{"action":"list","extra":1}"#,
        r#"{"action":"remove","name":"gh","path":"/x"}"#,
        r#"{"action":"pick_file","purpose":"anything"}"#,
        r#"{"action":"add","name":"gh","transport":"web","shell":"rm -rf /"}"#,
        // A path where an id belongs does not decode: the page can never name a file.
        r#"{"action":"add","name":"gh","transport":"web","url":"https://a.example","token_file":"/etc/passwd"}"#,
        r#"{"action":"add","name":"gh","transport":"carrier-pigeon"}"#,
    ] {
        assert!(!ok(bad), "{bad}");
    }
}

#[test]
fn a_picked_file_belongs_to_one_session_one_purpose_and_the_same_file() {
    let dir = tempfile::tempdir().unwrap();
    let a_path = regular(dir.path(), "a");
    let b_path = regular(dir.path(), "b");
    let c_path = regular(dir.path(), "c");
    let mut table = Kept {
        next: 1,
        items: vec![],
    };
    let a = table.remember(
        7,
        FilePurpose::Token,
        CheckedPick::new(a_path.clone()).unwrap(),
    );
    let b = table.remember(
        7,
        FilePurpose::Env,
        CheckedPick::new(b_path.clone()).unwrap(),
    );
    assert_eq!(table.get(a, 7, FilePurpose::Token), Some(a_path.clone()));
    assert_eq!(
        table.get(a, 7, FilePurpose::Env),
        None,
        "an id is for its purpose only"
    );
    assert_eq!(
        table.get(a, 8, FilePurpose::Token),
        None,
        "a pick is for its Add session only"
    );
    assert_eq!(table.get(b, 7, FilePurpose::Env), Some(b_path));
    let c = table.remember(7, FilePurpose::Token, CheckedPick::new(c_path).unwrap());
    assert_eq!(
        table.get(a, 7, FilePurpose::Token),
        None,
        "a new pick replaces the old one"
    );
    assert!(table.get(c, 7, FilePurpose::Token).is_some());
    assert_eq!(table.get(999, 7, FilePurpose::Token), None);
    assert!(table.items.len() <= KEPT_MAX);
    // The file at the picked path was swapped for another one: its identity no longer matches.
    let swapped = regular(dir.path(), "d");
    let replacement = regular(dir.path(), "replacement");
    let again = table.remember(
        7,
        FilePurpose::Token,
        CheckedPick::new(swapped.clone()).unwrap(),
    );
    fs::remove_file(&swapped).unwrap();
    assert!(table.get(again, 7, FilePurpose::Token).is_none());
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        let pick = table.items.iter().find(|p| p.id == again).unwrap();
        let original = pick._pin.metadata().unwrap();
        assert_eq!(
            original.nlink(),
            0,
            "the pick still pins the unlinked inode"
        );
    }
    fs::rename(replacement, &swapped).unwrap();
    assert_eq!(
        table.get(again, 7, FilePurpose::Token),
        None,
        "a different file at the same path is refused"
    );
}

#[cfg(target_os = "linux")]
#[test]
fn a_pick_cannot_pin_a_replacement_between_stat_and_open() {
    let dir = tempfile::tempdir().unwrap();
    let path = regular(dir.path(), "chosen");
    let original = dir.path().join("original");
    let checked = identity_of(&path).unwrap();
    fs::rename(&path, &original).unwrap();
    regular(dir.path(), "chosen");
    assert!(pin_file(&path, checked).is_none());

    // A symlink to the original would match its identity if the open followed it.
    fs::remove_file(&path).unwrap();
    std::os::unix::fs::symlink(original, &path).unwrap();
    assert!(pin_file(&path, checked).is_none());
}

#[test]
fn a_new_add_session_forgets_every_earlier_pick() {
    let dir = tempfile::tempdir().unwrap();
    let checked = CheckedPick::new(regular(dir.path(), "t")).unwrap();
    let id = kept().remember(4_000_001, FilePurpose::Token, checked);
    let first = begin_session();
    let second = begin_session();
    assert_ne!(first, second);
    assert_eq!(kept().get(id, 4_000_001, FilePurpose::Token), None);
}

#[test]
fn forget_ends_only_its_own_session_and_a_stale_one_is_a_no_op() {
    let dir = tempfile::tempdir().unwrap();
    let old = begin_session();
    let newer = begin_session();
    let checked = CheckedPick::new(regular(dir.path(), "e")).unwrap();
    let id = kept().remember(newer, FilePurpose::Env, checked);
    end_session(old);
    assert!(
        kept().get(id, newer, FilePurpose::Env).is_some(),
        "a late cleanup of an older session changed nothing"
    );
    assert_eq!(SESSION.load(Ordering::Acquire), newer);
    end_session(newer);
    assert_eq!(kept().get(id, newer, FilePurpose::Env), None);
    assert_ne!(SESSION.load(Ordering::Acquire), newer);
}

#[test]
fn a_document_load_voids_the_session_and_its_picks() {
    let dir = tempfile::tempdir().unwrap();
    let session = begin_session();
    let checked = CheckedPick::new(regular(dir.path(), "t")).unwrap();
    let id = kept().remember(session, FilePurpose::Token, checked);
    document_loaded();
    assert_eq!(kept().get(id, session, FilePurpose::Token), None);
    assert_ne!(SESSION.load(Ordering::Acquire), session);
}

#[test]
fn the_identity_flag_is_not_passed_to_the_current_chela() {
    assert_eq!(
        CHELA_IDENTITY_FLAG, None,
        "TODO: wire the flag when chela's parallel change lands"
    );
}

/// The table shared with the form (ui/src/bridge/connector-url-cases.json).
#[test]
fn the_address_rule_matches_the_shared_table() {
    let table: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../ui/src/bridge/connector-url-cases.json"
    ))
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let token = regular(dir.path(), "token.txt");
    for case in table["cases"].as_array().unwrap() {
        let url = case["url"].as_str().unwrap();
        let with_token = case["token"].as_bool().unwrap();
        let expect = case["ok"].as_bool().unwrap();
        let built = build_add(&web("gh", url), with_token.then_some(token.as_path()), None);
        assert_eq!(built.is_ok(), expect, "{url:?} token={with_token}");
    }
}

#[test]
fn the_address_length_cap_counts_utf8_bytes() {
    let at = |n: usize| format!("https://a.example/{}", "\u{e9}".repeat(n));
    // 18 ASCII bytes + 2 bytes per letter: 1015 letters is exactly 2048 bytes (only 1033 UTF-16 units).
    assert!(url_ok(&at(1015)));
    assert!(!url_ok(&at(1016)), "2050 bytes");
}

#[test]
fn a_web_address_may_not_carry_a_secret() {
    for bad in [
        "https://user:pw-SENTINEL@a.example/mcp",
        "https://user@a.example/mcp",
        "https://a.example/mcp?token=SENTINEL",
        "https://a.example/mcp?",
        "https://a.example/mcp#SENTINEL",
    ] {
        let req = web("gh", bad);
        assert_eq!(build_add(&req, None, None), Err(Invalid::Url), "{bad}");
    }
    assert!(build_add(&web("gh", "https://a.example/mcp/v1"), None, None).is_ok());
}

#[test]
fn a_token_file_needs_https() {
    let dir = tempfile::tempdir().unwrap();
    let token = regular(dir.path(), "token.txt");
    assert_eq!(
        build_add(&web("gh", "http://a.example"), Some(&token), None),
        Err(Invalid::Combination)
    );
    assert!(build_add(&web("gh", "https://a.example"), Some(&token), None).is_ok());
    // Without a token file, plain http is still allowed (a local server).
    assert!(build_add(&web("gh", "http://127.0.0.1:8080"), None, None).is_ok());
}

#[test]
fn the_log_line_names_the_subcommand_and_the_exit_only() {
    let ran = run::Ran::Exited {
        code: Some(2),
        stdout: b"SENTINEL-ARG SENTINEL-URL".to_vec(),
    };
    assert_eq!(
        log_line("add", &ran).as_deref(),
        Some("chela-app: mcp add exit=2\n")
    );
    assert_eq!(
        log_line(
            "list",
            &run::Ran::Exited {
                code: Some(0),
                stdout: vec![]
            }
        ),
        None
    );
    assert_eq!(
        log_line("test", &run::Ran::TimedOut).as_deref(),
        Some("chela-app: mcp test timeout\n")
    );
}

#[test]
fn what_chela_lists_never_carries_an_argument_a_url_or_an_env_name_to_the_page() {
    let list = r#"{"servers":[{"name":"p","valid":true,"transport":"stdio","target":"npx","enabled":true,"auth_token":false,
      "env_keys":["ENV-KEY-SENTINEL"],"invalid_env_keys":0,"args":["ARG-SENTINEL"],"url":"https://u:URL-SENTINEL@a.example/?k=Q-SENTINEL","command":"/x/CMD-SENTINEL"}]}"#;
    let rows = parse_list(list.as_bytes()).unwrap();
    let sent = serde_json::to_string(&rows).unwrap();
    for sentinel in [
        "ENV-KEY-SENTINEL",
        "ARG-SENTINEL",
        "URL-SENTINEL",
        "Q-SENTINEL",
        "CMD-SENTINEL",
    ] {
        assert!(!sent.contains(sentinel), "{sentinel}");
    }
}

#[test]
fn the_dialog_shows_the_full_path_and_every_option_untruncated_or_refuses() {
    let dir = tempfile::tempdir().unwrap();
    let program = regular(dir.path(), "npx");
    let long = "x".repeat(900);
    let args = vec![
        "-y".to_owned(),
        "@x/server".to_owned(),
        long.clone(),
        "a\nb".to_owned(),
    ];
    let prompt = Prompt::AddProgram {
        program: &program,
        args: &args,
    };
    for lang in [
        crate::notify::Lang::En,
        crate::notify::Lang::Th,
        crate::notify::Lang::Ja,
        crate::notify::Lang::ZhHans,
    ] {
        let (title, body) = dialog_text(lang, &prompt).unwrap();
        assert!(!title.is_empty());
        assert!(body.contains(program.to_str().unwrap()), "the full path");
        assert!(body.contains("-y") && body.contains("@x/server"));
        assert!(body.contains(&long), "an option is never cut");
        assert!(
            !body.contains("a\nb") && body.contains("a\\u{a}b"),
            "a control character is spelled out"
        );
    }
    let too_long = vec!["y".repeat(1000); 4];
    let big = Prompt::AddProgram {
        program: &program,
        args: &too_long,
    };
    assert!(
        dialog_text(crate::notify::Lang::En, &big).is_none(),
        "refused, not cut"
    );
}

#[test]
fn only_the_execution_capable_requests_are_exec() {
    let exec = |json: &str| serde_json::from_str::<Request>(json).unwrap().needs_exec();
    assert!(exec(
        r#"{"action":"add","name":"a","transport":"program","command":"npx"}"#
    ));
    for json in [
        r#"{"action":"test","name":"a"}"#,
        r#"{"action":"enable","name":"a"}"#,
    ] {
        assert!(!exec(json), "the app no longer starts a program: {json}");
    }
    assert!(!exec(
        r#"{"action":"add","name":"a","transport":"web","url":"https://a.example"}"#
    ));
    for json in [
        r#"{"action":"list"}"#,
        r#"{"action":"begin"}"#,
        r#"{"action":"forget","session":1}"#,
        r#"{"action":"release","id":1}"#,
        r#"{"action":"pick_file","purpose":"env","session":1}"#,
        r#"{"action":"disable","name":"a"}"#,
        r#"{"action":"remove","name":"a"}"#,
    ] {
        assert!(!exec(json), "{json}");
    }
}

#[cfg(unix)]
pub(crate) mod fake {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A `chela` that records each run's arguments (one per line, `--` between runs) and answers from
    /// `<sub>.out` / `<sub>.code` files; stderr always carries a sentinel that must never come back.
    pub(crate) struct Fake {
        pub dir: tempfile::TempDir,
        pub exe: PathBuf,
    }

    pub(crate) const STDERR_SENTINEL: &str = "SENTINEL_STDERR_/Users/someone/.chela";

    impl Fake {
        pub(crate) fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let root = fs::canonicalize(dir.path()).unwrap();
            let exe = root.join("chela");
            let script = format!(
                "#!/bin/sh\n{{ for a in \"$@\"; do printf '%s\\n' \"$a\"; done; printf -- '--\\n'; }} >> '{root}/log'\n\
                 echo '{STDERR_SENTINEL}' >&2\n\
                 sub=\"$2\"\n\
                 if [ -p '{root}/'\"$sub\".block ]; then\n\
                     printf '%s\\n' \"$$\" > '{root}/'\"$sub\".pid\n\
                     read -r unused < '{root}/'\"$sub\".block\n\
                 fi\n\
                 [ -f '{root}/'\"$sub\".out ] && cat '{root}/'\"$sub\".out\n\
                 if [ -f '{root}/'\"$sub\".code ]; then exit \"$(cat '{root}/'\"$sub\".code)\"; fi\n\
                 exit 0\n",
                root = root.display()
            );
            fs::write(&exe, script).unwrap();
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
            Fake { dir, exe }
        }

        pub(crate) fn root(&self) -> PathBuf {
            fs::canonicalize(self.dir.path()).unwrap()
        }

        pub(crate) fn answer(&self, sub: &str, code: i32, out: &str) {
            fs::write(self.root().join(format!("{sub}.code")), code.to_string()).unwrap();
            fs::write(self.root().join(format!("{sub}.out")), out).unwrap();
        }

        /// Block the stand-in without a timer or a descendant, recording its PID before it waits.
        pub(crate) fn block(&self, sub: &str) {
            let path = self.root().join(format!("{sub}.block"));
            let path = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
            // SAFETY: the path is NUL-terminated and belongs to this test's temp directory.
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        }

        pub(crate) fn pid(&self, sub: &str) -> libc::pid_t {
            fs::read_to_string(self.root().join(format!("{sub}.pid")))
                .unwrap()
                .trim()
                .parse()
                .unwrap()
        }

        /// Every recorded run, as its argument list.
        pub(crate) fn runs(&self) -> Vec<Vec<String>> {
            let log = fs::read_to_string(self.root().join("log")).unwrap_or_default();
            log.split("--\n")
                .filter(|run| !run.is_empty())
                .map(|run| run.lines().map(str::to_owned).collect())
                .collect()
        }
    }
}

#[cfg(unix)]
mod runs {
    use super::fake::{Fake, STDERR_SENTINEL};
    use super::*;

    fn json(reply: &Reply) -> String {
        serde_json::to_string(reply).unwrap()
    }

    #[test]
    fn list_runs_mcp_list_json_and_returns_rows() {
        let fake = Fake::new();
        fake.answer("list", 0, super::LIST);
        let reply = execute(&fake.exe, Request::List {});
        let Reply::Listed { connectors } = &reply else {
            panic!("{reply:?}")
        };
        assert_eq!(connectors.len(), 3);
        assert_eq!(fake.runs(), [["mcp", "list", "--json"]]);
        assert!(!json(&reply).contains(STDERR_SENTINEL));
    }

    #[test]
    fn a_failed_or_garbled_list_is_failed() {
        let fake = Fake::new();
        fake.answer("list", 3, "");
        assert_eq!(execute(&fake.exe, Request::List {}), Reply::Failed);
        fake.answer("list", 0, "not json");
        assert_eq!(execute(&fake.exe, Request::List {}), Reply::Failed);
    }

    #[test]
    fn add_checks_the_list_first_then_adds_with_the_exact_arguments() {
        let fake = Fake::new();
        fake.answer("list", 0, r#"{"servers":[]}"#);
        let req = web("github", "https://mcp.example.com");
        assert_eq!(execute(&fake.exe, Request::Add(req)), Reply::Added);
        assert_eq!(
            fake.runs(),
            [
                vec!["mcp", "list", "--json"],
                vec!["mcp", "add", "github", "--url", "https://mcp.example.com"]
            ]
        );
    }

    #[test]
    fn an_existing_name_is_reported_and_nothing_is_added_until_replace_is_asked() {
        let fake = Fake::new();
        fake.answer("list", 0, super::LIST);
        let req = web("github", "https://mcp.example.com");
        assert_eq!(execute(&fake.exe, Request::Add(req.clone())), Reply::Exists);
        assert_eq!(fake.runs(), [["mcp", "list", "--json"]], "no add ran");
        let replace = AddRequest {
            replace: true,
            ..req
        };
        assert_eq!(execute(&fake.exe, Request::Add(replace)), Reply::Added);
        let runs = fake.runs();
        assert_eq!(
            runs.last().unwrap(),
            &[
                "mcp",
                "add",
                "github",
                "--url",
                "https://mcp.example.com",
                "--replace"
            ]
        );
    }

    #[test]
    fn a_chela_error_is_a_fixed_outcome_by_exit_code_and_its_stderr_never_comes_back() {
        for (code, want) in [
            (2, Reply::Rejected),
            (1, Reply::FileProblem),
            (3, Reply::Unconfirmed),
            (4, Reply::Failed),
            (127, Reply::Failed),
        ] {
            let fake = Fake::new();
            fake.answer("list", 0, r#"{"servers":[]}"#);
            fake.answer("add", code, "");
            let reply = execute(&fake.exe, Request::Add(web("a", "https://a.example")));
            assert_eq!(reply, want, "exit {code}");
            assert!(!json(&reply).contains(STDERR_SENTINEL));
        }
    }

    #[test]
    fn nothing_runs_when_a_value_fails_the_check() {
        let fake = Fake::new();
        let bad = web("bad name", "https://a.example");
        assert_eq!(execute(&fake.exe, Request::Add(bad)), Reply::Invalid);
        assert_eq!(
            execute(&fake.exe, Request::Remove { name: "a b".into() }),
            Reply::Invalid
        );
        assert_eq!(
            execute(
                &fake.exe,
                Request::Test {
                    name: String::new()
                }
            ),
            Reply::Invalid
        );
        // A file id this side never handed out.
        let stranger = AddRequest {
            token_file: Some(4_000_000),
            ..web("a", "https://a.example")
        };
        assert_eq!(execute(&fake.exe, Request::Add(stranger)), Reply::Invalid);
        assert!(fake.runs().is_empty(), "no process was started");
    }

    #[test]
    fn a_picked_file_goes_to_chela_as_a_path_without_a_content_read_here() {
        let fake = Fake::new();
        fake.answer("list", 0, r#"{"servers":[]}"#);
        // The desktop must not need read permission, even if it pins an inode for metadata.
        let dir = tempfile::tempdir().unwrap();
        let token = regular(dir.path(), "token.txt");
        fs::set_permissions(&token, std::os::unix::fs::PermissionsExt::from_mode(0o000)).unwrap();
        let checked = CheckedPick::new(token.clone()).unwrap();
        let id = kept().remember(77, FilePurpose::Token, checked);
        let req = AddRequest {
            token_file: Some(id),
            session: 77,
            ..web("gh", "https://a.example")
        };
        assert_eq!(execute(&fake.exe, Request::Add(req)), Reply::Added);
        let runs = fake.runs();
        assert_eq!(runs[1][5], "--auth-token-file");
        assert_eq!(runs[1][6], token.to_str().unwrap());
        assert!(
            kept().get(id, 77, FilePurpose::Token).is_none(),
            "the picked path is forgotten after an add"
        );
    }

    #[test]
    fn enable_disable_remove_and_their_fixed_outcomes() {
        let fake = Fake::new();
        fake.answer("list", 0, super::LIST_GH);
        assert_eq!(
            execute(&fake.exe, Request::Enable { name: "gh".into() }),
            Reply::Done
        );
        assert_eq!(
            execute(&fake.exe, Request::Disable { name: "gh".into() }),
            Reply::Done
        );
        assert_eq!(
            execute(&fake.exe, Request::Remove { name: "gh".into() }),
            Reply::Done
        );
        assert_eq!(
            fake.runs(),
            [
                vec!["mcp", "list", "--json"],
                vec!["mcp", "enable", "gh", "--json"],
                vec!["mcp", "list", "--json"],
                vec!["mcp", "disable", "gh", "--json"],
                vec!["mcp", "remove", "gh"]
            ]
        );
        fake.answer("enable", 1, "");
        assert_eq!(
            execute(&fake.exe, Request::Enable { name: "gh".into() }),
            Reply::NotFound
        );
        fake.answer("remove", 2, "");
        assert_eq!(
            execute(&fake.exe, Request::Remove { name: "gh".into() }),
            Reply::NotFound
        );
        fake.answer("remove", 1, "");
        assert_eq!(
            execute(&fake.exe, Request::Remove { name: "gh".into() }),
            Reply::Failed
        );
    }

    #[test]
    fn check_connection_reads_chelas_status_even_when_it_exits_1() {
        let fake = Fake::new();
        fake.answer("list", 0, super::LIST_GH);
        fake.answer(
            "test",
            0,
            r#"{"name":"gh","status":"ok","tool_count":12,"elapsed_ms":3}"#,
        );
        assert_eq!(
            execute(&fake.exe, Request::Test { name: "gh".into() }),
            Reply::Tested {
                status: TestStatus::Ok,
                tool_count: Some(12)
            }
        );
        fake.answer(
            "test",
            1,
            r#"{"name":"gh","status":"timeout","tool_count":null,"elapsed_ms":9}"#,
        );
        assert_eq!(
            execute(&fake.exe, Request::Test { name: "gh".into() }),
            Reply::Tested {
                status: TestStatus::Timeout,
                tool_count: None
            }
        );
        fake.answer("test", 1, "garbage");
        assert_eq!(
            execute(&fake.exe, Request::Test { name: "gh".into() }),
            Reply::Failed
        );
        fake.answer("test", 9, r#"{"status":"ok","tool_count":1}"#);
        assert_eq!(
            execute(&fake.exe, Request::Test { name: "gh".into() }),
            Reply::Failed
        );
    }

    /// A `chela` that starts a descendant in the same group, tells the test its pid through a FIFO (the readiness
    /// handshake: the write blocks until the test reads), then waits.
    fn sleeper(dir: &Path) -> (PathBuf, PathBuf) {
        let root = fs::canonicalize(dir).unwrap();
        let fifo = root.join("ready");
        let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        // SAFETY: a plain mkfifo on a path in the test's own temp folder.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let exe = root.join("chela");
        fs::write(
            &exe,
            format!(
                "#!/bin/sh\nsleep 60 &\necho $! > '{}'\nwait\n",
                fifo.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&exe, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        (exe, fifo)
    }

    fn alive(pid: i32) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// Reads the descendant's pid (blocks until the script is up), then waits until that process is gone.
    fn pid_from(fifo: &Path) -> i32 {
        fs::read_to_string(fifo).unwrap().trim().parse().unwrap()
    }

    fn assert_gone(pid: i32) {
        // The kill is already delivered when `run` returns; the parent that reaps the orphan runs in another process, so
        // give it scheduler turns (no sleeping on a clock: the loop ends as soon as the process is gone).
        for _ in 0..2_000_000 {
            if !alive(pid) {
                return;
            }
            std::thread::yield_now();
        }
        panic!("the descendant {pid} is still running");
    }

    #[test]
    fn cancelling_stops_the_whole_group_and_the_run_returns() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, fifo) = sleeper(dir.path());
        let cancel = run::Cancel::default();
        let worker = {
            let cancel = cancel.clone();
            std::thread::spawn(move || run::run(&exe, &[], Duration::from_secs(120), &cancel))
        };
        let pid = pid_from(&fifo);
        assert!(alive(pid));
        cancel.cancel();
        assert_eq!(
            worker.join().unwrap(),
            run::Ran::TimedOut,
            "the run ended: there is no reader left to wait for"
        );
        assert_gone(pid);
    }

    #[test]
    fn shutdown_waits_for_a_running_group_to_be_signalled_and_reaped() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, fifo) = sleeper(dir.path());
        let cancel = run::Cancel::default();
        let worker = {
            let cancel = cancel.clone();
            std::thread::spawn(move || run::run(&exe, &[], Duration::from_secs(120), &cancel))
        };
        let pid = pid_from(&fifo);
        assert!(
            !run::wait_idle(Duration::from_millis(50)),
            "a run is in flight"
        );
        cancel.cancel();
        // Once idle, this run's group is gone: no descendant is left behind the exit.
        assert!(run::wait_idle(Duration::from_secs(10)));
        assert_gone(pid);
        assert_eq!(worker.join().unwrap(), run::Ran::TimedOut);
    }

    #[test]
    fn a_timeout_stops_the_whole_group_too() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, fifo) = sleeper(dir.path());
        // The deadline is far enough that the script is up first (the handshake read is what proves it).
        let worker = std::thread::spawn(move || {
            run::run(&exe, &[], Duration::from_secs(2), &run::Cancel::default())
        });
        let pid = pid_from(&fifo);
        assert_eq!(worker.join().unwrap(), run::Ran::TimedOut);
        assert_gone(pid);
    }

    #[test]
    fn a_missing_chela_is_not_run() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            run::run(
                &dir.path().join("nope"),
                &[],
                Duration::from_secs(1),
                &run::Cancel::default()
            ),
            run::Ran::NotRun
        );
    }

    fn program_request(dir: &Path, args: Vec<String>) -> AddRequest {
        let exe = regular(dir, "npx");
        AddRequest {
            args,
            ..program("files", exe.to_str().unwrap())
        }
    }

    #[test]
    fn a_program_is_added_only_after_the_native_dialog_allows_it() {
        let fake = Fake::new();
        fake.answer("list", 0, r#"{"servers":[]}"#);
        let req = program_request(fake.dir.path(), vec!["-y".into(), "@x/server".into()]);
        let deny = Dialog::new(false);
        assert_eq!(
            execute_with(&fake.exe, Request::Add(req.clone()), &deny),
            Reply::Denied
        );
        assert_eq!(fake.runs(), [["mcp", "list", "--json"]], "no add ran");
        assert_eq!(deny.shown().len(), 1);
        let shown = &deny.shown()[0];
        assert!(shown.contains(req.command.as_deref().unwrap()) && shown.contains("@x/server"));
        let allow = Dialog::new(true);
        assert_eq!(
            execute_with(&fake.exe, Request::Add(req), &allow),
            Reply::Added
        );
        let last = fake.runs().last().unwrap().clone();
        assert_eq!(last[..3], ["mcp", "add", "files"]);
        // What was shown is what is saved: the same absolute path, in the dialog and after `--command`.
        let at = last.iter().position(|a| a == "--command").unwrap();
        assert!(Path::new(&last[at + 1]).is_absolute());
        assert!(shown.contains(&last[at + 1]));
    }

    #[test]
    fn a_program_that_cannot_be_shown_whole_is_refused_and_a_missing_one_is_invalid() {
        let fake = Fake::new();
        fake.answer("list", 0, r#"{"servers":[]}"#);
        let dialog = Dialog::new(true);
        let too_long = program_request(fake.dir.path(), vec!["y".repeat(1000); 4]);
        assert_eq!(
            execute_with(&fake.exe, Request::Add(too_long), &dialog),
            Reply::TooLong
        );
        let missing = program("files", "no-such-program-xyz");
        assert_eq!(
            execute_with(&fake.exe, Request::Add(missing), &dialog),
            Reply::Invalid
        );
        assert!(dialog.shown().is_empty());
        assert!(fake.runs().iter().all(|run| run[1] == "list"), "no add ran");
    }

    #[test]
    fn a_web_connector_needs_no_dialog() {
        let fake = Fake::new();
        fake.answer("list", 0, r#"{"servers":[]}"#);
        let dialog = Dialog::new(false);
        let reply = execute_with(
            &fake.exe,
            Request::Add(web("gh", "https://a.example")),
            &dialog,
        );
        assert_eq!(reply, Reply::Added);
        assert!(dialog.shown().is_empty());
    }

    #[test]
    fn check_enable_and_disable_are_for_web_connectors_only_and_fail_closed() {
        let fake = Fake::new();
        fake.answer("list", 0, super::LIST);
        for request in [
            Request::Test {
                name: "memory".into(),
            },
            Request::Enable {
                name: "memory".into(),
            },
            Request::Disable {
                name: "memory".into(),
            },
        ] {
            assert_eq!(
                execute(&fake.exe, request),
                Reply::Failed,
                "a program entry"
            );
        }
        for request in [
            Request::Test {
                name: "nobody".into(),
            },
            Request::Enable {
                name: "nobody".into(),
            },
        ] {
            assert_eq!(
                execute(&fake.exe, request),
                Reply::NotFound,
                "no matching row"
            );
        }
        // The list cannot be read, or is over its cap: still no chela call for the connector.
        fake.answer("list", 1, "");
        assert_eq!(
            execute(
                &fake.exe,
                Request::Test {
                    name: "github".into()
                }
            ),
            Reply::Failed
        );
        let rows: Vec<String> = (0..201)
            .map(|n| format!(r#"{{"name":"n{n}","valid":true,"transport":"http","target":"https://a.example","enabled":true,"auth_token":false,"env_keys":[],"invalid_env_keys":0,"timeout_secs":null}}"#))
            .collect();
        fake.answer("list", 0, &format!(r#"{{"servers":[{}]}}"#, rows.join(",")));
        assert_eq!(
            execute(&fake.exe, Request::Enable { name: "n1".into() }),
            Reply::Failed
        );
        assert!(
            fake.runs().iter().all(|run| run[1] == "list"),
            "neither test, enable nor disable ran"
        );
        fake.answer("list", 0, super::LIST);
        fake.answer("test", 0, r#"{"status":"ok","tool_count":1}"#);
        assert!(matches!(
            execute(
                &fake.exe,
                Request::Test {
                    name: "github".into()
                }
            ),
            Reply::Tested { .. }
        ));
    }

    #[test]
    fn exit_3_is_unconfirmed_never_nothing_was_changed() {
        let fake = Fake::new();
        fake.answer("list", 0, super::LIST);
        fake.answer("add", 3, "");
        fake.answer("disable", 3, "");
        fake.answer("remove", 3, "");
        assert_eq!(
            execute(&fake.exe, Request::Add(web("a", "https://a.example"))),
            Reply::Unconfirmed
        );
        assert_eq!(
            execute(
                &fake.exe,
                Request::Disable {
                    name: "github".into()
                }
            ),
            Reply::Unconfirmed
        );
        assert_eq!(
            execute(&fake.exe, Request::Remove { name: "a".into() }),
            Reply::Unconfirmed
        );
    }

    #[test]
    fn credential_sentinels_never_reach_chelas_argv_or_the_reply() {
        let fake = Fake::new();
        fake.answer("list", 0, r#"{"servers":[]}"#);
        for url in [
            "https://user:SENTINEL-PW@a.example/",
            "https://a.example/?key=SENTINEL-Q",
            "https://a.example/#SENTINEL-F",
        ] {
            assert_eq!(
                execute(&fake.exe, Request::Add(web("gh", url))),
                Reply::Invalid
            );
        }
        assert!(
            fake.runs().is_empty(),
            "a refused address never starts chela"
        );
        let argv: String = fake.runs().concat().concat();
        assert!(!argv.contains("SENTINEL"));
    }

    /// #473: a child reaped elsewhere (`Peek::Lost`) may have a recycled pid, so `stop` signals nothing.
    /// The leader exits at once but leaves a member in its group; the group id stays valid after the
    /// leader is reaped behind the standard library's back, so a stray `kill(-pgid)` would reach it.
    /// The member leaves only when this test tells it to, and writes `.left` when it does: any SIGTERM or
    /// SIGKILL to its group before that kills it first, so the file never appears.
    #[test]
    fn stopping_a_child_we_no_longer_own_sends_no_signal() {
        use std::os::unix::process::CommandExt;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("member");
        let member_script = dir.path().join("member.sh");
        fs::write(
            &member_script,
            "echo > \"$1.ready\"\nwhile [ ! -e \"$1.go\" ]; do sleep 0.01; done\necho > \"$1.left\"\n",
        )
        .unwrap();
        let mut command = std::process::Command::new("sh");
        command
            .arg("-c")
            .arg("sh \"$0\" \"$1\" >/dev/null 2>&1 </dev/null & echo $! > \"$1.pid\"")
            .arg(&member_script)
            .arg(&base)
            .process_group(0);
        let mut child = command.spawn().unwrap();
        let pid = libc::pid_t::try_from(child.id()).unwrap();
        // Reaped behind the standard library's back: waitid can no longer see it.
        let mut status = 0;
        // SAFETY: waits for our own child by pid.
        assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
        assert!(matches!(
            crate::setup_cmd::peek_exit(&mut child),
            crate::setup_cmd::Peek::Lost
        ));
        let member: libc::pid_t = fs::read_to_string(dir.path().join("member.pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        // It is running before anything is signalled.
        let ready = dir.path().join("member.ready");
        let end = std::time::Instant::now() + Duration::from_secs(10);
        while !ready.exists() {
            assert!(std::time::Instant::now() < end, "member never started");
            std::thread::yield_now();
        }
        run::stop(child);
        // The member may now leave. Wait for what it does on leaving (an event, capped), or for its death.
        fs::write(dir.path().join("member.go"), "").unwrap();
        let left = dir.path().join("member.left");
        let end = std::time::Instant::now() + Duration::from_secs(10);
        // SAFETY: signal 0 only probes the pid of the member this test started.
        while !left.exists()
            && unsafe { libc::kill(member, 0) } == 0
            && std::time::Instant::now() < end
        {
            std::thread::yield_now();
        }
        // SAFETY: names only the member this test started (a no-op once it is gone).
        unsafe {
            libc::kill(member, libc::SIGKILL);
        }
        assert!(
            left.exists(),
            "stop signalled a group it no longer owned: the member was killed before it could leave"
        );
    }

    #[test]
    fn a_runaway_stdout_is_refused_not_buffered_without_limit() {
        let fake = Fake::new();
        let big = "x".repeat(usize::try_from(run::STDOUT_MAX).unwrap() + 10);
        fake.answer("list", 0, &big);
        assert_eq!(execute(&fake.exe, Request::List {}), Reply::Failed);
    }
}
