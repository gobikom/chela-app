//! Parsing, request checks, error codes, the work folder and the old-chela fallback. No test reads the real chela or its
//! settings: `chela` here is a script in a temp folder that records its arguments and working folder and prints canned output.
use super::*;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

const LIST: &str = r#"{"builtins":[{"enabled":true,"name":"plan"},{"enabled":true,"name":"review-agents"}],"disabled_unknown":["gone-one"],"hidden":2,"scope":"global","skills":[{"description":"d","enabled":true,"location":"cwd","name":"weekly-report","source":"project_skills"},{"description":"d","enabled":false,"location":"parent","name":"ship","source":"project_commands"},{"description":"d","enabled":true,"location":"cwd","name":"odd","source":"somewhere_else"}],"truncated":false}"#;

struct Fake {
    dir: tempfile::TempDir,
    exe: PathBuf,
    work: PathBuf,
}

impl Fake {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let exe = root.join("chela");
        let work = root.join("work");
        fs::create_dir(&work).unwrap();
        // One record per run: the arguments, then the working folder, then `--`. Canned answers come from `<sub>.out` / `<sub>.code`.
        let script = format!(
            "#!/bin/sh\n{{ for a in \"$@\"; do printf '%s\\n' \"$a\"; done; pwd -P; printf -- '--\\n'; }} >> '{root}/log'\n\
             echo 'SENTINEL_STDERR_/Users/someone/.chela' >&2\n\
             sub=\"$2\"\n\
             [ -f '{root}/'\"$sub\".out ] && cat '{root}/'\"$sub\".out\n\
             if [ -f '{root}/'\"$sub\".code ]; then exit \"$(cat '{root}/'\"$sub\".code)\"; fi\n\
             exit 0\n",
            root = root.display()
        );
        fs::write(&exe, script).unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
        Fake { dir, exe, work }
    }

    fn root(&self) -> PathBuf {
        fs::canonicalize(self.dir.path()).unwrap()
    }

    fn answer(&self, sub: &str, code: i32, out: &str) {
        fs::write(self.root().join(format!("{sub}.code")), code.to_string()).unwrap();
        fs::write(self.root().join(format!("{sub}.out")), out).unwrap();
    }

    /// Every recorded run: its arguments and, last, its working folder.
    fn runs(&self) -> Vec<Vec<String>> {
        let log = fs::read_to_string(self.root().join("log")).unwrap_or_default();
        log.split("--\n")
            .filter(|run| !run.is_empty())
            .map(|run| run.lines().map(str::to_owned).collect())
            .collect()
    }

    fn run(&self, request: &Request) -> Reply {
        execute(&self.exe, &self.work, request, &Cancel::default())
    }
}

fn list_request() -> Request {
    Request::List {
        folder: "~/x".into(),
    }
}

fn set(name: &str, enabled: bool) -> Request {
    Request::Set {
        folder: "~/x".into(),
        name: name.into(),
        enabled,
    }
}

#[test]
fn names_follow_the_one_skill_name_rule() {
    for ok in ["a", "weekly-report", "a:b_c-1", "0day", &"a".repeat(64)] {
        assert!(valid_name(ok), "{ok}");
    }
    for bad in [
        "",
        "-a",
        ":a",
        "_a",
        "A",
        "a b",
        "a/b",
        "a.b",
        "é",
        "a\n",
        &"a".repeat(65),
    ] {
        assert!(!valid_name(bad), "{bad:?}");
    }
}

#[test]
fn the_list_is_parsed_into_closed_rows() {
    let listing = parse_list(LIST.as_bytes()).unwrap();
    assert_eq!(listing.skills.len(), 3);
    assert_eq!(
        listing.skills[0],
        Skill {
            name: "weekly-report".into(),
            source: Source::ProjectSkills,
            enabled: true
        }
    );
    assert_eq!(
        listing.skills[1],
        Skill {
            name: "ship".into(),
            source: Source::ProjectCommands,
            enabled: false
        }
    );
    // A source this app does not know is "other", not dropped and not guessed.
    assert_eq!(listing.skills[2].source, Source::Other);
    assert_eq!(
        listing
            .builtins
            .iter()
            .map(|b| b.name.as_str())
            .collect::<Vec<_>>(),
        ["plan", "review-agents"]
    );
    assert_eq!(listing.unknown, ["gone-one"]);
    assert_eq!((listing.hidden, listing.truncated), (2, false));
}

#[test]
fn a_name_that_cannot_be_used_is_counted_as_hidden_never_listed() {
    let text = r#"{"builtins":[],"disabled_unknown":["Bad Name"],"hidden":1,"skills":[{"enabled":true,"name":"../x","source":"project_skills"}],"truncated":true}"#;
    let listing = parse_list(text.as_bytes()).unwrap();
    assert!(listing.skills.is_empty() && listing.unknown.is_empty());
    assert_eq!((listing.hidden, listing.truncated), (3, true));
}

#[test]
fn a_list_of_another_shape_is_not_a_list() {
    for text in [
        "",
        "chela skills: usage",
        "[]",
        r#"{"ok":false,"error":"invalid_config"}"#,
        r#"{"skills":[],"builtins":[]}"#,
        r#"{"skills":[{"name":"a"}],"builtins":[],"disabled_unknown":[]}"#,
        r#"{"skills":[{"name":"a","enabled":"yes"}],"builtins":[],"disabled_unknown":[]}"#,
        r#"{"skills":[],"builtins":[],"disabled_unknown":[3]}"#,
        r#"{"seq":0,"type":"error","code":"usage","fatal":true}"#,
    ] {
        assert!(parse_list(text.as_bytes()).is_none(), "{text}");
    }
}

#[test]
fn a_change_answer_is_parsed_and_every_error_code_maps() {
    assert_eq!(
        parse_change(br#"{"name":"a","enabled":false,"changed":true}"#),
        Some(Ok((false, true)))
    );
    assert_eq!(
        parse_change(br#"{"name":"a","enabled":true,"changed":false}"#),
        Some(Ok((true, false)))
    );
    let codes = [
        ("usage", Code::Usage),
        ("invalid_name", Code::InvalidName),
        ("not_found", Code::NotFound),
        ("not_toggleable", Code::NotToggleable),
        ("too_many", Code::TooMany),
        ("invalid_config", Code::InvalidConfig),
        ("config_locked", Code::ConfigLocked),
        ("config_changed", Code::ConfigChanged),
        ("io_error", Code::IoError),
        ("home_unresolved", Code::HomeUnresolved),
        ("cwd_unresolved", Code::CwdUnresolved),
    ];
    for (text, code) in codes {
        let out = format!(r#"{{"ok":false,"error":"{text}"}}"#);
        assert_eq!(parse_change(out.as_bytes()), Some(Err(code)), "{text}");
    }
    // A code this app does not know, and any other shape, is not a change.
    for text in [
        r#"{"ok":false,"error":"surprise"}"#,
        r#"{"ok":false}"#,
        "",
        "usage",
        r#"{"name":"a"}"#,
    ] {
        assert_eq!(parse_change(text.as_bytes()), None, "{text}");
    }
}

#[test]
fn the_codes_cross_to_the_page_as_fixed_words() {
    let reply = serde_json::to_value(Reply::Refused {
        code: Code::TooMany,
    })
    .unwrap();
    assert_eq!(
        reply,
        serde_json::json!({"outcome":"refused","code":"too_many"})
    );
    let reply = serde_json::to_value(Reply::Done {
        enabled: false,
        changed: true,
    })
    .unwrap();
    assert_eq!(
        reply,
        serde_json::json!({"outcome":"done","enabled":false,"changed":true})
    );
    let listed = serde_json::to_value(Reply::Listed(parse_list(LIST.as_bytes()).unwrap())).unwrap();
    assert_eq!(listed["outcome"], "listed");
    assert_eq!(
        listed["skills"][1],
        serde_json::json!({"name":"ship","source":"project_commands","enabled":false})
    );
    assert_eq!(listed["unknown"], serde_json::json!(["gone-one"]));
    // Descriptions are not carried.
    assert!(!listed.to_string().contains("\"d\""));
}

#[test]
fn the_request_is_closed() {
    let ok: Request =
        serde_json::from_str(r#"{"action":"set","folder":"~/x","name":"a","enabled":false}"#)
            .unwrap();
    assert_eq!(ok, set("a", false));
    for text in [
        r#"{"action":"set","folder":"~/x","name":"a","enabled":false,"extra":1}"#,
        r#"{"action":"remove","folder":"~/x"}"#,
        r#"{"action":"set","folder":"~/x","name":"a"}"#,
        r#"{"action":"list"}"#,
    ] {
        assert!(serde_json::from_str::<Request>(text).is_err(), "{text}");
    }
}

#[test]
fn list_runs_in_the_work_folder_with_a_fixed_argument_list() {
    let fake = Fake::new();
    fake.answer("list", 0, LIST);
    let Reply::Listed(listing) = fake.run(&list_request()) else {
        panic!("not listed")
    };
    assert_eq!(listing.skills.len(), 3);
    let runs = fake.runs();
    assert_eq!(runs.len(), 1);
    assert_eq!(
        runs[0],
        ["skills", "list", "--json", &fake.work.to_string_lossy()]
    );
}

#[test]
fn a_change_runs_only_after_the_list_names_the_skill_and_in_the_same_folder() {
    let fake = Fake::new();
    fake.answer("list", 0, LIST);
    fake.answer(
        "disable",
        0,
        r#"{"name":"weekly-report","enabled":false,"changed":true}"#,
    );
    assert_eq!(
        fake.run(&set("weekly-report", false)),
        Reply::Done {
            enabled: false,
            changed: true
        }
    );
    let runs = fake.runs();
    assert_eq!(runs.len(), 2);
    let work = fake.work.to_string_lossy().into_owned();
    assert_eq!(runs[0], ["skills", "list", "--json", &work]);
    assert_eq!(
        runs[1],
        ["skills", "disable", "weekly-report", "--json", &work]
    );
}

#[test]
fn turning_on_uses_enable_and_reports_when_nothing_changed() {
    let fake = Fake::new();
    fake.answer("list", 0, LIST);
    fake.answer(
        "enable",
        0,
        r#"{"name":"ship","enabled":true,"changed":false}"#,
    );
    assert_eq!(
        fake.run(&set("ship", true)),
        Reply::Done {
            enabled: true,
            changed: false
        }
    );
    assert_eq!(fake.runs()[1][..2], ["skills", "enable"]);
}

#[test]
fn a_not_installed_name_is_removed_by_enable_and_only_by_enable() {
    let fake = Fake::new();
    fake.answer("list", 0, LIST);
    fake.answer(
        "enable",
        0,
        r#"{"name":"gone-one","enabled":true,"changed":true}"#,
    );
    assert_eq!(
        fake.run(&set("gone-one", true)),
        Reply::Done {
            enabled: true,
            changed: true
        }
    );
    // Turning an already-off, not-installed name "off" is not a change this side asks chela for.
    let before = fake.runs().len();
    assert_eq!(
        fake.run(&set("gone-one", false)),
        Reply::Refused {
            code: Code::NotFound
        }
    );
    assert_eq!(fake.runs().len(), before + 1, "only the list ran");
}

#[test]
fn a_builtin_an_unlisted_and_a_malformed_name_never_reach_a_change_command() {
    let fake = Fake::new();
    fake.answer("list", 0, LIST);
    assert_eq!(
        fake.run(&set("plan", false)),
        Reply::Refused {
            code: Code::NotToggleable
        }
    );
    assert_eq!(
        fake.run(&set("not-listed", false)),
        Reply::Refused {
            code: Code::NotFound
        }
    );
    assert_eq!(
        fake.run(&set("Bad Name", false)),
        Reply::Refused {
            code: Code::InvalidName
        }
    );
    assert!(
        fake.runs().iter().all(|run| run[1] == "list"),
        "{:?}",
        fake.runs()
    );
}

#[test]
fn every_chela_failure_code_reaches_the_page_as_its_own_code() {
    // The exit codes of the engine's table: 2 usage, 1 not found / not toggleable / too many, 3 the config and folder family.
    let cases = [
        ("usage", 2, Code::Usage),
        ("invalid_name", 2, Code::InvalidName),
        ("not_found", 1, Code::NotFound),
        ("not_toggleable", 1, Code::NotToggleable),
        ("too_many", 1, Code::TooMany),
        ("invalid_config", 3, Code::InvalidConfig),
        ("config_locked", 3, Code::ConfigLocked),
        ("config_changed", 3, Code::ConfigChanged),
        ("io_error", 3, Code::IoError),
        ("home_unresolved", 3, Code::HomeUnresolved),
        ("cwd_unresolved", 3, Code::CwdUnresolved),
    ];
    for (text, exit, code) in cases {
        let fake = Fake::new();
        fake.answer("list", 0, LIST);
        fake.answer(
            "disable",
            exit,
            &format!(r#"{{"ok":false,"error":"{text}"}}"#),
        );
        assert_eq!(
            fake.run(&set("weekly-report", false)),
            Reply::Refused { code },
            "{text}"
        );
    }
}

#[test]
fn an_answer_that_is_not_the_one_asked_for_is_a_failure() {
    for out in [
        r#"{"name":"weekly-report","enabled":true,"changed":true}"#, // asked off, says on
        "not json",
        "",
        r#"{"ok":false,"error":"surprise"}"#,
    ] {
        let fake = Fake::new();
        fake.answer("list", 0, LIST);
        fake.answer("disable", 0, out);
        assert_eq!(
            fake.run(&set("weekly-report", false)),
            Reply::Failed,
            "{out}"
        );
    }
}

#[test]
fn an_older_chela_without_skills_list_keeps_the_screen_read_only() {
    // Usage text, an event line and an empty answer are all "no switches", never an error the person must act on.
    for (exit, out) in [
        (
            10,
            r#"{"seq":0,"agent":"chela","type":"error","code":"usage","fatal":true,"message":"unrecognised argument: skills"}"#,
        ),
        (2, "Usage: chela -p <task>"),
        (0, "plain text"),
        (0, ""),
        (0, "{}"),
    ] {
        let fake = Fake::new();
        fake.answer("list", exit, out);
        assert_eq!(
            fake.run(&list_request()),
            Reply::Unsupported,
            "{exit} {out}"
        );
        assert_eq!(
            fake.run(&set("weekly-report", false)),
            Reply::Unsupported,
            "{exit} {out}"
        );
        assert!(fake.runs().iter().all(|run| run[1] == "list"));
    }
}

#[test]
fn a_list_that_chela_refuses_carries_its_code_to_the_page() {
    for (text, code) in [
        ("invalid_config", Code::InvalidConfig),
        ("home_unresolved", Code::HomeUnresolved),
        ("cwd_unresolved", Code::CwdUnresolved),
    ] {
        let fake = Fake::new();
        fake.answer("list", 3, &format!(r#"{{"ok":false,"error":"{text}"}}"#));
        assert_eq!(fake.run(&list_request()), Reply::Refused { code }, "{text}");
        // A change that needs the list says the same.
        assert_eq!(
            fake.run(&set("weekly-report", false)),
            Reply::Refused { code },
            "{text}"
        );
        assert!(fake.runs().iter().all(|run| run[1] == "list"));
    }
    // A JSON failure with a code this app does not know is not a code to show: the read-only screen stays.
    let fake = Fake::new();
    fake.answer("list", 3, r#"{"ok":false,"error":"surprise"}"#);
    assert_eq!(fake.run(&list_request()), Reply::Unsupported);
}

#[test]
fn a_list_that_does_not_run_is_a_failure_not_a_list() {
    let fake = Fake::new();
    fake.answer("list", 0, LIST);
    let missing = execute(
        &fake.root().join("nope"),
        &fake.work,
        &list_request(),
        &Cancel::default(),
    );
    assert_eq!(missing, Reply::Failed);
}

#[test]
fn the_log_lines_carry_no_name_folder_or_text() {
    let ran = Ran::Exited {
        code: Some(3),
        stdout: br#"{"ok":false,"error":"io_error","name":"secret-skill"}"#.to_vec(),
    };
    let line = log_line("disable", &ran).unwrap();
    assert_eq!(line, "chela-app: skills disable exit=3\n");
    assert!(
        log_line(
            "list",
            &Ran::Exited {
                code: Some(0),
                stdout: vec![]
            }
        )
        .is_none()
    );
    assert_eq!(
        log_line("list", &Ran::TimedOut).unwrap(),
        "chela-app: skills list timeout\n"
    );
    for reply in [
        Reply::Failed,
        Reply::Unsupported,
        Reply::Busy,
        Reply::Unavailable,
        Reply::Refused {
            code: Code::TooMany,
        },
    ] {
        assert!(reply.word().chars().all(|c| c.is_ascii_lowercase()));
    }
}

#[test]
fn only_a_change_takes_the_one_at_a_time_lock_so_a_list_is_never_busy() {
    assert!(!one_at_a_time(&list_request()));
    assert!(one_at_a_time(&set("a", true)));
    // While a change holds the lock a list is still not refused.
    let held = Running::take();
    assert!(held.is_some());
    assert!(Running::take().is_none());
    drop(held);
}

#[test]
fn the_import_requests_are_closed_and_the_page_never_sends_a_path() {
    let parse = serde_json::from_str::<Request>;
    assert_eq!(
        parse(r#"{"action":"import_support"}"#).unwrap(),
        Request::ImportSupport
    );
    assert!(parse(r#"{"action":"pick","kind":"folder"}"#).is_ok());
    assert!(parse(r#"{"action":"pick","kind":"file"}"#).is_ok());
    let import =
        parse(r#"{"action":"import","folder":"~/x","pick":1,"name":"a","replace":false}"#).unwrap();
    assert!(one_at_a_time(&import));
    assert_eq!(folder_of(&import), Some("~/x"));
    for bad in [
        r#"{"action":"pick","kind":"any"}"#,
        r#"{"action":"pick","kind":"file","path":"/etc/passwd"}"#,
        r#"{"action":"import","folder":"~/x","path":"/a","name":"a","replace":false}"#,
        r#"{"action":"import","folder":"~/x","pick":1,"path":"/a","name":"a","replace":false}"#,
        r#"{"action":"import","folder":"~/x","pick":1,"name":"a"}"#,
    ] {
        assert!(parse(bad).is_err(), "{bad}");
    }
}

#[test]
fn an_import_into_a_folder_that_is_gone_says_so_and_runs_nothing() {
    let gone = tempfile::tempdir().unwrap();
    let raw = gone.path().join("moved").display().to_string();
    let import = Request::Import {
        folder: raw.clone(),
        pick: 1,
        name: "demo".to_owned(),
        replace: false,
    };
    let none = Path::new("/nonexistent-chela");
    assert_eq!(
        in_folder(none, &raw, &import, &Cancel::default()),
        Reply::ImportRefused {
            code: import::ImportCode::CwdUnresolved
        }
    );
    let list = Request::List {
        folder: raw.clone(),
    };
    assert_eq!(
        in_folder(none, &raw, &list, &Cancel::default()),
        Reply::Failed
    );
}
