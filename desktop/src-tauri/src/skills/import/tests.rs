//! Argument building, chela's answers and codes, the probe and the path check. `chela` is a script in a temp folder.
use super::*;
use std::fs;
use std::os::unix::fs::PermissionsExt;

struct Fake {
    dir: tempfile::TempDir,
    exe: PathBuf,
}

impl Fake {
    /// Answers every run with `out` and exit `code`; records the arguments and working folder.
    fn new(code: i32, out: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let exe = root.join("chela");
        fs::write(root.join("out"), out).unwrap();
        fs::create_dir(root.join("work")).unwrap();
        fs::create_dir(root.join("a skill")).unwrap();
        let script = format!(
            "#!/bin/sh\n{{ for a in \"$@\"; do printf '%s\\n' \"$a\"; done; pwd -P; }} >> '{root}/log'\n\
             echo 'SENTINEL_STDERR' >&2\ncat '{root}/out'\nexit {code}\n",
            root = root.display()
        );
        fs::write(&exe, script).unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
        Fake { dir, exe }
    }
    fn root(&self) -> PathBuf {
        fs::canonicalize(self.dir.path()).unwrap()
    }
    fn log(&self) -> Vec<String> {
        fs::read_to_string(self.root().join("log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }
    fn import(&self, source: Option<PathBuf>, name: &str, replace: bool) -> Reply {
        import(
            &self.exe,
            &self.root().join("work"),
            source,
            name,
            replace,
            &Cancel::default(),
        )
    }
}

const OK: &str = r#"{"enabled":true,"files":3,"location":"cwd","name":"demo","replaced":false}"#;

fn refused(code: ImportCode) -> Reply {
    Reply::ImportRefused { code }
}

#[test]
fn the_arguments_are_fixed_and_the_path_is_one_argument() {
    let path = Path::new("/tmp/a b; rm -rf ~/$(x)");
    assert_eq!(
        import_argv(path, "demo", false),
        [
            "skills",
            "import",
            "/tmp/a b; rm -rf ~/$(x)",
            "--name",
            "demo",
            "--json"
        ]
        .map(OsString::from)
    );
    assert_eq!(
        import_argv(path, "demo", true)[5..],
        ["--replace", "--json"].map(OsString::from)
    );
}

#[test]
fn an_import_runs_in_the_work_folder_and_reports_what_chela_said() {
    let fake = Fake::new(0, OK);
    let source = fake.root().join("a skill");
    assert_eq!(
        fake.import(Some(source.clone()), "demo", false),
        Reply::Imported {
            files: 3,
            replaced: false,
            enabled: true
        }
    );
    assert_eq!(
        fake.log(),
        [
            "skills".to_owned(),
            "import".to_owned(),
            source.display().to_string(),
            "--name".to_owned(),
            "demo".to_owned(),
            "--json".to_owned(),
            fake.root().join("work").display().to_string(),
        ]
    );
}

#[test]
fn every_code_maps_and_an_unknown_one_is_general() {
    for (word, code) in [
        ("usage", ImportCode::Usage),
        ("invalid_name", ImportCode::InvalidName),
        ("not_found", ImportCode::NotFound),
        ("exists", ImportCode::Exists),
        ("reserved", ImportCode::Reserved),
        ("invalid_skill", ImportCode::InvalidSkill),
        ("too_large", ImportCode::TooLarge),
        ("symlink", ImportCode::Symlink),
        ("hardlink", ImportCode::Hardlink),
        ("io_error", ImportCode::IoError),
        ("invalid_config", ImportCode::InvalidConfig),
        ("cwd_unresolved", ImportCode::CwdUnresolved),
        ("home_unresolved", ImportCode::HomeUnresolved),
        ("/Users/x/secret", ImportCode::Unknown),
    ] {
        assert_eq!(ImportCode::from_chela(word), code, "{word}");
        // The page's word is chela's word.
        if code != ImportCode::Unknown {
            assert_eq!(serde_json::to_value(code).unwrap(), word);
        }
        let fake = Fake::new(1, &format!(r#"{{"ok":false,"error":"{word}"}}"#));
        let source = fake.root().join("a skill");
        assert_eq!(fake.import(Some(source), "demo", false), refused(code));
    }
}

#[test]
fn another_shape_another_name_or_a_bad_exit_is_a_failure() {
    for (exit, out) in [
        (0, "usage text"),
        (
            0,
            r#"{"name":"other","files":1,"replaced":false,"enabled":true}"#,
        ),
        (0, r#"{"name":"demo"}"#),
        (1, OK),
    ] {
        let fake = Fake::new(exit, out);
        let source = fake.root().join("a skill");
        assert_eq!(
            fake.import(Some(source), "demo", false),
            Reply::Failed,
            "{out}"
        );
    }
}

#[test]
fn a_bad_name_or_a_path_that_is_not_there_never_reaches_chela() {
    let fake = Fake::new(0, OK);
    let source = fake.root().join("a skill");
    for name in ["", "My Skill", "-x", "a/b", &"a".repeat(65)] {
        assert_eq!(
            fake.import(Some(source.clone()), name, false),
            refused(ImportCode::InvalidName),
            "{name}"
        );
    }
    for bad in [
        None,
        Some(PathBuf::from("a skill")),
        Some(fake.root().join("gone")),
    ] {
        assert_eq!(
            fake.import(bad, "demo", false),
            refused(ImportCode::NotFound)
        );
    }
    assert!(fake.log().is_empty());
}

#[test]
fn a_link_is_passed_on_so_chela_can_refuse_it() {
    let fake = Fake::new(1, r#"{"ok":false,"error":"symlink"}"#);
    let link = fake.root().join("link");
    std::os::unix::fs::symlink(fake.root().join("nowhere"), &link).unwrap();
    assert_eq!(
        fake.import(Some(link.clone()), "demo", false),
        refused(ImportCode::Symlink)
    );
    assert_eq!(fake.log()[2], link.display().to_string());
}

#[test]
fn only_a_chela_that_says_not_found_for_the_probe_can_import() {
    for (exit, out, can) in [
        (1, r#"{"ok":false,"error":"not_found"}"#, true),
        (2, r#"{"ok":false,"error":"usage"}"#, false),
        (3, r#"{"ok":false,"error":"invalid_config"}"#, false),
        (2, "Usage: chela ...", false),
        (0, "", false),
    ] {
        let fake = Fake::new(exit, out);
        assert_eq!(supported(&fake.exe, &Cancel::default()), can, "{out}");
        // A source that cannot exist, run from the temp folder: nothing can be copied.
        let temp = fs::canonicalize(std::env::temp_dir()).unwrap();
        assert_eq!(
            fake.log(),
            [
                "skills".to_owned(),
                "import".to_owned(),
                "/nonexistent-chela-app-probe/skill".to_owned(),
                "--name".to_owned(),
                "probe".to_owned(),
                "--json".to_owned(),
                temp.display().to_string(),
            ]
        );
    }
}

#[test]
fn a_pick_is_kept_by_number_and_only_its_last_segment_is_shown() {
    let mut picks = Picks::default();
    let first = picks.remember("/a/one".into());
    let second = picks.remember("/a/two".into());
    assert_ne!(first, second);
    assert_eq!(picks.get(first), None);
    assert_eq!(picks.get(second), Some("/a/two".into()));
    assert_eq!(
        label(Path::new("/Users/x/My\u{7} Skill")),
        Some("My Skill".to_owned())
    );
    assert_eq!(label(Path::new("/")), None);
}

#[test]
fn a_link_where_the_copy_would_go_is_not_blamed_on_the_chosen_skill() {
    for (link, code) in [
        (".claude", ImportCode::FolderLink),
        (".claude/skills", ImportCode::FolderLink),
        (".claude/skills/demo", ImportCode::NameLink),
        (".claude/skills/other", ImportCode::Symlink),
    ] {
        let fake = Fake::new(1, r#"{"ok":false,"error":"symlink"}"#);
        let at = fake.root().join("work").join(link);
        fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(fake.root().join("a skill"), &at).unwrap();
        let source = fake.root().join("a skill");
        assert_eq!(
            fake.import(Some(source), "demo", true),
            refused(code),
            "{link}"
        );
    }
    // Real folders there: the link is in what was chosen.
    let fake = Fake::new(1, r#"{"ok":false,"error":"symlink"}"#);
    fs::create_dir_all(fake.root().join("work/.claude/skills/demo")).unwrap();
    let source = fake.root().join("a skill");
    assert_eq!(
        fake.import(Some(source), "demo", false),
        refused(ImportCode::Symlink)
    );
    for (code, word) in [
        (ImportCode::FolderLink, "folder_link"),
        (ImportCode::NameLink, "name_link"),
    ] {
        assert_eq!(serde_json::to_value(code).unwrap(), word);
        // Only this side says them.
        assert_eq!(ImportCode::from_chela(word), ImportCode::Unknown);
    }
}

#[test]
fn only_a_chosen_skill_md_also_names_its_folder() {
    for file in ["/a/b/weekly/SKILL.md", "/a/b/weekly/skill.MD"] {
        assert_eq!(parent_label(Path::new(file)), Some("weekly".to_owned()));
    }
    for other in ["/a/b/weekly/notes.md", "/SKILL.md", "/a/weekly"] {
        assert_eq!(parent_label(Path::new(other)), None, "{other}");
    }
}
