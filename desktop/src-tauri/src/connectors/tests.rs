//! Argument building, validation, parsing and the fake-chela runs. No test reads the real `~/.chela`:
//! `chela` here is a script in a temp folder that records its arguments and prints canned output.
use super::*;
use std::fs;

fn add_req(name: &str, transport: Transport) -> AddRequest {
    AddRequest {
        name: name.into(),
        transport,
        url: None,
        command: None,
        args: vec![],
        token_file: None,
        env_file: None,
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
    assert!(!file_ok(Path::new("relative.txt")));
    assert!(!file_ok(&dir.path().join("missing.txt")));
    assert!(!file_ok(&fs::canonicalize(dir.path()).unwrap()), "a folder");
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
    assert!(ok(r#"{"action":"pick_file","purpose":"token"}"#));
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
fn a_picked_file_stays_here_one_per_purpose_and_a_wrong_id_finds_nothing() {
    let mut table = Kept {
        next: 1,
        items: vec![],
    };
    let a = table.remember(FilePurpose::Token, "/a".into());
    let b = table.remember(FilePurpose::Env, "/b".into());
    assert_eq!(table.get(a, FilePurpose::Token), Some("/a".into()));
    assert_eq!(
        table.get(a, FilePurpose::Env),
        None,
        "an id is for its purpose only"
    );
    assert_eq!(table.get(b, FilePurpose::Env), Some("/b".into()));
    let c = table.remember(FilePurpose::Token, "/c".into());
    assert_eq!(
        table.get(a, FilePurpose::Token),
        None,
        "a new pick replaces the old one"
    );
    assert_eq!(table.get(c, FilePurpose::Token), Some("/c".into()));
    assert_eq!(table.get(999, FilePurpose::Token), None);
    assert!(table.items.len() <= KEPT_MAX);
}

#[cfg(unix)]
mod fake {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A `chela` that records each run's arguments (one per line, `--` between runs) and answers from
    /// `<sub>.out` / `<sub>.code` files; stderr always carries a sentinel that must never come back.
    pub(super) struct Fake {
        pub dir: tempfile::TempDir,
        pub exe: PathBuf,
    }

    pub(super) const STDERR_SENTINEL: &str = "SENTINEL_STDERR_/Users/someone/.chela";

    impl Fake {
        pub(super) fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let root = fs::canonicalize(dir.path()).unwrap();
            let exe = root.join("chela");
            let script = format!(
                "#!/bin/sh\n{{ for a in \"$@\"; do printf '%s\\n' \"$a\"; done; printf -- '--\\n'; }} >> '{root}/log'\n\
                 echo '{STDERR_SENTINEL}' >&2\n\
                 sub=\"$2\"\n\
                 [ -f '{root}/'\"$sub\".out ] && cat '{root}/'\"$sub\".out\n\
                 if [ -f '{root}/'\"$sub\".code ]; then exit \"$(cat '{root}/'\"$sub\".code)\"; fi\n\
                 exit 0\n",
                root = root.display()
            );
            fs::write(&exe, script).unwrap();
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
            Fake { dir, exe }
        }

        pub(super) fn root(&self) -> PathBuf {
            fs::canonicalize(self.dir.path()).unwrap()
        }

        pub(super) fn answer(&self, sub: &str, code: i32, out: &str) {
            fs::write(self.root().join(format!("{sub}.code")), code.to_string()).unwrap();
            fs::write(self.root().join(format!("{sub}.out")), out).unwrap();
        }

        /// Every recorded run, as its argument list.
        pub(super) fn runs(&self) -> Vec<Vec<String>> {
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
            (3, Reply::NotSaved),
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
    fn a_picked_file_goes_to_chela_as_a_path_and_is_never_opened_here() {
        let fake = Fake::new();
        fake.answer("list", 0, r#"{"servers":[]}"#);
        // A path whose content cannot be read: if this side opened it, the read would fail or block.
        let dir = tempfile::tempdir().unwrap();
        let token = regular(dir.path(), "token.txt");
        fs::set_permissions(&token, std::os::unix::fs::PermissionsExt::from_mode(0o000)).unwrap();
        let id = kept().remember(FilePurpose::Token, token.clone());
        let req = AddRequest {
            token_file: Some(id),
            ..web("gh", "https://a.example")
        };
        assert_eq!(execute(&fake.exe, Request::Add(req)), Reply::Added);
        let runs = fake.runs();
        assert_eq!(runs[1][5], "--auth-token-file");
        assert_eq!(runs[1][6], token.to_str().unwrap());
        assert!(
            kept().get(id, FilePurpose::Token).is_none(),
            "the picked path is forgotten after an add"
        );
    }

    #[test]
    fn enable_disable_remove_and_their_fixed_outcomes() {
        let fake = Fake::new();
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
                vec!["mcp", "enable", "gh", "--json"],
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
        fake.answer("remove", 3, "");
        assert_eq!(
            execute(&fake.exe, Request::Remove { name: "gh".into() }),
            Reply::Failed
        );
    }

    #[test]
    fn check_connection_reads_chelas_status_even_when_it_exits_1() {
        let fake = Fake::new();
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

    #[test]
    fn a_run_that_will_not_finish_is_stopped_and_a_missing_chela_is_not_run() {
        let dir = tempfile::tempdir().unwrap();
        let sleeper = fs::canonicalize(dir.path()).unwrap().join("chela");
        fs::write(&sleeper, "#!/bin/sh\nsleep 30\n").unwrap();
        fs::set_permissions(
            &sleeper,
            std::os::unix::fs::PermissionsExt::from_mode(0o755),
        )
        .unwrap();
        // A wait of zero is the deadline already passed: the group is killed at once.
        assert_eq!(run::run(&sleeper, &[], Duration::ZERO), run::Ran::TimedOut);
        let missing = dir.path().join("nope");
        assert_eq!(
            run::run(&missing, &[], Duration::from_secs(1)),
            run::Ran::NotRun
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
