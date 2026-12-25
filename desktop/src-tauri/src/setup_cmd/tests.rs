use super::*;
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(3);

fn u(s: &str) -> Url {
    Url::parse(s).unwrap()
}

/// A runnable script standing in for chela. Written, closed and made executable before use.
#[cfg(unix)]
fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[cfg(unix)]
fn good_chela(dir: &Path) -> PathBuf {
    script(dir, "chela", "echo 'chela 1.50.0+55ccc4a'")
}

fn begin(gate: &Gate) -> Result<Prev, &'static str> {
    gate.begin_save().map(|(prev, _, _)| prev)
}

fn offer(exes: &[&Path], folders: &[&Path]) -> Offered {
    let mut offered = Offered::default();
    for e in exes {
        Offered::push(&mut offered.executables, e.to_path_buf());
    }
    for f in folders {
        Offered::push(&mut offered.folders, f.to_path_buf());
    }
    offered
}

fn req(exe: &Path, cwd: &Path, model: &str) -> SaveRequest {
    SaveRequest {
        executable: exe.to_str().unwrap().into(),
        working_directory: cwd.to_str().unwrap().into(),
        model: model.into(),
        language: None,
    }
}

fn save_json(extra: serde_json::Value) -> serde_json::Value {
    let mut base = serde_json::json!({"executable":"/x","working_directory":"/y","model":""});
    base.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    base
}

#[test]
fn a_save_request_takes_only_an_offered_language() {
    for (tag, language) in [
        ("en", Language::En),
        ("th", Language::Th),
        ("ja", Language::Ja),
        ("zh-Hans", Language::ZhHans),
    ] {
        let request: SaveRequest =
            serde_json::from_value(save_json(serde_json::json!({ "language": tag }))).unwrap();
        assert_eq!(request.language, Some(language));
    }
    let missing: SaveRequest = serde_json::from_value(save_json(serde_json::json!({}))).unwrap();
    assert_eq!(missing.language, None);
    let null: SaveRequest =
        serde_json::from_value(save_json(serde_json::json!({"language": null}))).unwrap();
    assert_eq!(null.language, None);
}

#[test]
fn a_save_request_refuses_any_other_language_with_fixed_text() {
    let long = "x".repeat(4096);
    for bad in [
        "EN",
        "zh-hans",
        "zh_Hans",
        "zh_hans",
        "fr",
        "",
        "en ",
        long.as_str(),
        "th\u{202e}",
    ] {
        let error =
            serde_json::from_value::<SaveRequest>(save_json(serde_json::json!({"language": bad})))
                .unwrap_err()
                .to_string();
        assert!(error.contains("invalid language"));
        assert!(
            bad.is_empty() || !error.contains(bad),
            "never echoes the value"
        );
    }
    for (bad, shown) in [
        (serde_json::json!(7), "7"),
        (serde_json::json!(true), "true"),
        (serde_json::json!(31337.5), "31337"),
        (serde_json::json!({"secret_key": "hunter2"}), "hunter2"),
        (serde_json::json!(["hunter2"]), "hunter2"),
    ] {
        let error =
            serde_json::from_value::<SaveRequest>(save_json(serde_json::json!({"language": bad})))
                .unwrap_err()
                .to_string();
        assert!(error.starts_with("invalid language"), "{error}");
        assert!(!error.contains(shown), "never echoes the value");
    }
    for empty in [serde_json::json!({}), serde_json::json!([])] {
        let error = serde_json::from_value::<SaveRequest>(save_json(
            serde_json::json!({"language": empty}),
        ))
        .unwrap_err()
        .to_string();
        assert!(error.starts_with("invalid language"), "{error}");
    }
}

#[test]
fn a_save_request_still_refuses_unknown_fields() {
    assert!(
        serde_json::from_value::<SaveRequest>(save_json(serde_json::json!({"lang": "th"})))
            .is_err()
    );
}

#[test]
fn only_file_source_errors_open_the_form() {
    assert_eq!(need_for(run::NO_FILE), Some(Need::Missing));
    assert_eq!(need_for(run::NO_FILE_INSTALLED), Some(Need::Missing));
    for invalid in [
        "config.json: executable is not a runnable file",
        "config.json: working_directory is not a directory",
        "config.json is not a valid settings record",
        "config.json could not be read",
    ] {
        assert_eq!(need_for(invalid), Some(Need::Invalid), "{invalid}");
    }
    for other in [
        "set CHELA_APP_CHELA, CHELA_APP_CWD and CHELA_APP_MODEL together, or none of them",
        "the app config directory could not be resolved",
        "the desktop app needs the built UI: reinstall the app, then reopen it",
        "cannot start: x",
        "",
    ] {
        assert_eq!(need_for(other), None, "{other}");
    }
}

#[test]
fn readiness_failures_become_fixed_keys() {
    assert_eq!(
        failure_for("chela readiness timed out: no cause reported"),
        Failure::NotReady
    );
    assert_eq!(
        failure_for("unsupported chela version (found 1.0.0; need >=1.50.0, <2.0.0)"),
        Failure::Version
    );
    assert_eq!(
        failure_for("unsupported chela version (found unreadable; need >=1.50.0, <2.0.0)"),
        Failure::Version
    );
    assert_eq!(
        failure_for("cannot start chela /x/chela: No such file"),
        Failure::CannotStart
    );
    assert_eq!(failure_for("chela ended before readiness"), Failure::Other);
    // chela could not sign in: the fixed cause codes only, ended or failed at startup.
    for sign_in in [
        "chela ended before readiness: provider_auth",
        "chela ended before readiness: token_expired",
        "chela startup failed: provider_auth",
        "chela startup failed: token_expired",
    ] {
        assert_eq!(failure_for(sign_in), Failure::SignIn, "{sign_in}");
    }
    // #200's other fixed tails (a cause code, a JSON error class) keep the generic failure.
    for other in [
        "chela ended before readiness: provider_init",
        "chela ended before readiness: provider_auth_x",
        "chela ended before readiness: provider_auth; chela may still be running",
        "chela ended before readiness: no cause reported",
        "invalid chela startup JSON: syntax",
        "readiness probe rejected: queue_full",
        "chela startup failed: usage",
        "chela stdin, stdout or stderr is not piped",
    ] {
        assert_eq!(failure_for(other), Failure::Other, "{other}");
    }
}

/// The bridge's fixed refusals keep their own failure (and copy), matched on the exact fixed
/// text (or it followed by the bridge's own `"; "` teardown note), never on a fragment.
#[test]
fn fixed_sandbox_and_approval_refusals_keep_their_own_failure() {
    use chela_bridge::wire::{APPROVAL_CHANNEL_REFUSED, SANDBOX_REFUSED};
    assert_eq!(failure_for(SANDBOX_REFUSED), Failure::Sandbox);
    assert_eq!(
        failure_for(&format!("{SANDBOX_REFUSED}; chela may still be running")),
        Failure::Sandbox
    );
    assert_eq!(failure_for(APPROVAL_CHANNEL_REFUSED), Failure::Approval);
    assert_eq!(
        failure_for(chela_bridge::folder::LAUNCH_FOLDER_REFUSED),
        Failure::Folder
    );
    for detail in [
        format!("x {SANDBOX_REFUSED}"),
        format!("{SANDBOX_REFUSED}x"),
        format!("chela ended before readiness: 1 ({APPROVAL_CHANNEL_REFUSED})"),
        format!("chela ended before readiness: {SANDBOX_REFUSED}"),
        "refused its sandbox setting".to_owned(),
    ] {
        assert!(
            matches!(failure_for(&detail), Failure::Other | Failure::NotReady),
            "{detail}"
        );
        assert_ne!(failure_for(&detail), Failure::Sandbox, "{detail}");
        assert_ne!(failure_for(&detail), Failure::Approval, "{detail}");
    }
    // Settings can fix a sandbox refusal (choose an updated chela), not an approval refusal.
    assert!(Failure::Sandbox.settings_can_fix());
    assert!(!Failure::Approval.settings_can_fix());
    // A sign-in failure keeps Check settings: its last option is the API key or another model.
    assert!(Failure::SignIn.settings_can_fix());
    for (failure, key) in [
        (Failure::Sandbox, "sandbox"),
        (Failure::Approval, "approval"),
        (Failure::SignIn, "sign_in"),
    ] {
        let s = status_from(
            Mode::Failed(failure, failure.settings_can_fix()),
            None,
            None,
            None,
        );
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["failure"], key);
        assert_eq!(json["editable"], failure.settings_can_fix());
    }
}

#[test]
fn a_too_old_chela_names_only_a_generic_failure() {
    assert_eq!(failure_for_chela(Failure::Other, true), Failure::TooOld);
    assert_eq!(failure_for_chela(Failure::Other, false), Failure::Other);
    // A specific failure keeps its own text.
    for specific in [
        Failure::NotReady,
        Failure::Sandbox,
        Failure::SignIn,
        Failure::Approval,
    ] {
        assert_eq!(failure_for_chela(specific, true), specific);
    }
    assert!(Failure::TooOld.settings_can_fix());
    let s = status_from(Mode::Failed(Failure::TooOld, true), None, None, None);
    assert_eq!(serde_json::to_value(&s).unwrap()["failure"], "too_old");
}

#[test]
fn only_cause_free_failures_of_a_saved_launch_are_probed_for_a_too_old_chela() {
    use std::cell::Cell;
    let probe = |why: &str, saved: bool, status: ChelaStatus| {
        let called = Cell::new(false);
        let too_old = launch_failure_is_too_old(why, saved, || {
            called.set(true);
            status
        });
        (too_old, called.get())
    };
    for why in [
        "chela ended before readiness: no cause reported",
        "chela startup failed: usage",
        "invalid chela startup JSON: eof",
        "chela stdout closed before process_start; chela may still be running",
    ] {
        // Saved settings, too-old chela: reclassified.
        assert_eq!(probe(why, true, ChelaStatus::TooOld), (true, true), "{why}");
        // A chela that is fine (or not too old) keeps the generic failure.
        assert_eq!(probe(why, true, ChelaStatus::Ok), (false, true), "{why}");
        // A developer override launch is never probed.
        assert_eq!(
            probe(why, false, ChelaStatus::TooOld),
            (false, false),
            "{why}"
        );
    }
    // Known causes keep their own message and are never probed.
    for why in [
        // process_start (version verified), a fatal provider_init frame, then EOF: the bridge
        // reports only this text. A too-old chela cannot be the cause, so it is never probed.
        "chela closed stdout before readiness",
        "chela closed stdout before readiness; chela may still be running",
        "chela ended before readiness: provider_init",
        "chela ended before readiness: other",
        "the readiness task failed before chela was ready",
        "chela startup failed: provider_auth",
        "readiness probe rejected: queue_full",
        "chela readiness timed out: x",
        "could not show the chat window",
    ] {
        assert_eq!(
            probe(why, true, ChelaStatus::TooOld),
            (false, false),
            "{why}"
        );
    }
}

#[test]
fn only_the_setup_window_on_the_bundled_origin_is_served() {
    let bundled = if cfg!(windows) {
        "http://tauri.localhost/index.html"
    } else {
        "tauri://localhost/index.html"
    };
    assert_eq!(authorize("setup", Some(&u(bundled))), Ok(()));
    for label in ["chat", "Setup", "setup2", ""] {
        assert_eq!(authorize(label, Some(&u(bundled))), Err("not_allowed"));
    }
    assert_eq!(authorize("setup", None), Err("not_allowed"));
    for bad in [
        "http://127.0.0.1:4321/",
        "tauri://evil/index.html",
        "tauri://localhost:9/index.html",
        "https://tauri.localhost/",
        "file:///tmp/index.html",
        "about:blank",
    ] {
        assert_eq!(
            authorize("setup", Some(&u(bad))),
            Err("not_allowed"),
            "{bad}"
        );
    }
}

#[test]
fn the_gate_allows_one_save_and_only_while_the_form_is_offered() {
    let gate = Gate::default();
    assert!(!gate.form_open());
    assert_eq!(begin(&gate), Err("busy"));
    gate.set(Mode::Needed(Need::Missing));
    assert!(gate.form_open());
    assert_eq!(begin(&gate), Ok(Prev::Needed(Need::Missing)));
    assert_eq!(begin(&gate), Err("busy"), "a second save waits");
    gate.set(Prev::Needed(Need::Missing).mode());
    assert_eq!(begin(&gate), Ok(Prev::Needed(Need::Missing)));
    // A failure under a dev-build environment override cannot be fixed by the file.
    gate.set(Mode::Failed(Failure::NotReady, false));
    assert!(!gate.form_open());
    assert_eq!(begin(&gate), Err("busy"));
    gate.set(Mode::Failed(Failure::NotReady, true));
    assert!(gate.form_open());
    assert_eq!(begin(&gate), Ok(Prev::Failed(Failure::NotReady)));
}

#[test]
fn version_lines_are_parsed_strictly() {
    assert_eq!(
        parse_version("chela 1.49.4+55ccc4a\n"),
        Some("1.49.4+55ccc4a")
    );
    assert_eq!(parse_version("chela 1.49.1"), Some("1.49.1"));
    assert_eq!(parse_version("chela 1.49.1 extra"), None);
    assert_eq!(parse_version("chela "), None);
    assert_eq!(parse_version("python 3.12"), None);
    assert_eq!(parse_version(""), None);
    assert_eq!(parse_version("\nchela 1.49.1"), None, "first line only");
}

#[test]
fn candidates_are_the_fixed_places_only() {
    let places = candidates(Some(Path::new("/home/u")));
    if cfg!(unix) {
        assert_eq!(
            places,
            vec![
                PathBuf::from("/home/u/.local/bin/chela"),
                PathBuf::from("/home/u/.cargo/bin/chela"),
                PathBuf::from("/opt/homebrew/bin/chela"),
                PathBuf::from("/usr/local/bin/chela"),
            ]
        );
        assert_eq!(candidates(None).len(), 2);
        assert_eq!(candidates(Some(Path::new("relative"))).len(), 2);
    } else {
        assert!(places.is_empty());
    }
}

#[cfg(unix)]
#[test]
fn chela_is_checked_with_the_bridge_version_rule() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    assert_eq!(check_chela(&good_chela(d), WAIT), ChelaStatus::Ok);
    let old = script(d, "old", "echo 'chela 1.0.0'");
    assert_eq!(check_chela(&old, WAIT), ChelaStatus::TooOld);
    let below = script(d, "below", "echo 'chela 1.49.9'");
    assert_eq!(check_chela(&below, WAIT), ChelaStatus::TooOld);
    let future = script(d, "future", "echo 'chela 2.0.0'");
    assert_eq!(check_chela(&future, WAIT), ChelaStatus::Unsupported);
    let other = script(d, "other", "echo 'Python 3.12.1'");
    assert_eq!(check_chela(&other, WAIT), ChelaStatus::NotChela);
    // The version goes to the page only when it is a short semver of a chela that runs.
    assert_eq!(
        inspect_chela(&good_chela(d), WAIT).1.as_deref(),
        Some("1.50.0+55ccc4a")
    );
    let newer = script(d, "newer", "echo 'chela 1.55.0'");
    assert_eq!(
        inspect_chela(&newer, WAIT),
        (ChelaStatus::Ok, Some("1.55.0".to_owned()))
    );
    let build_tag = script(d, "build_tag", "echo 'chela 1.49.4+55ccc4a'");
    assert_eq!(
        inspect_chela(&build_tag, WAIT),
        (ChelaStatus::TooOld, Some("1.49.4+55ccc4a".to_owned()))
    );
    assert_eq!(
        inspect_chela(&future, WAIT),
        (ChelaStatus::Unsupported, Some("2.0.0".to_owned()))
    );
    assert_eq!(inspect_chela(&other, WAIT), (ChelaStatus::NotChela, None));
    let two_part = script(d, "two_part", "echo 'chela 1.2'");
    assert_eq!(
        inspect_chela(&two_part, WAIT),
        (ChelaStatus::Unsupported, None)
    );
    let long = script(d, "long", &format!("echo 'chela 1.0.0+{}'", "a".repeat(70)));
    assert_eq!(inspect_chela(&long, WAIT), (ChelaStatus::TooOld, None));
    let failing = script(d, "failing", "echo 'chela 1.50.0'; exit 3");
    assert_eq!(check_chela(&failing, WAIT), ChelaStatus::NotRunnable);
    // No environment reaches it (nothing of the app's is leaked to a candidate). `sh` may set a
    // default `PATH` itself, so `HOME` (set for the test runner) is the witness.
    assert!(std::env::var_os("HOME").is_some(), "the witness needs HOME");
    let env = script(
        d,
        "env",
        "if [ -z \"$HOME\" ]; then echo 'chela 1.50.0'; else echo leaked; fi",
    );
    assert_eq!(check_chela(&env, WAIT), ChelaStatus::Ok);
    // Not executable, a folder, missing, relative.
    let plain = d.join("plain");
    fs::write(&plain, "#!/bin/sh\necho 'chela 1.50.0'\n").unwrap();
    assert_eq!(check_chela(&plain, WAIT), ChelaStatus::NotRunnable);
    assert_eq!(check_chela(d, WAIT), ChelaStatus::NotRunnable);
    assert_eq!(
        check_chela(&d.join("missing"), WAIT),
        ChelaStatus::NotRunnable
    );
    assert_eq!(
        check_chela(Path::new("chela"), WAIT),
        ChelaStatus::NotRunnable
    );
}

#[cfg(unix)]
#[test]
fn a_slow_candidate_is_stopped_at_the_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let slow = script(dir.path(), "slow", "while :; do :; done");
    let started = Instant::now();
    assert_eq!(
        check_chela(&slow, Duration::from_millis(300)),
        ChelaStatus::NotRunnable
    );
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[cfg(unix)]
#[test]
fn find_prefers_the_saved_path_then_the_first_working_place() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let a = d.join("a");
    let b = d.join("b");
    fs::create_dir_all(&a).unwrap();
    fs::create_dir_all(&b).unwrap();
    let old = script(&a, "chela", "echo 'chela 1.0.0'");
    let good = good_chela(&b);
    let missing = d.join("missing/chela");
    // Missing places are skipped; a bad one is passed over for a working one.
    let found = find(None, vec![missing.clone(), old.clone(), good.clone()], WAIT);
    assert_eq!(found.status, ChelaStatus::Ok);
    assert_eq!(found.path.as_deref(), good.to_str());
    // The saved path comes first.
    let saved = script(d, "saved", "echo 'chela 1.50.0'");
    let found = find(Some(saved.clone()), vec![good.clone()], WAIT);
    assert_eq!(found.path.as_deref(), saved.to_str());
    // Only a bad one: its path and its problem.
    let found = find(None, vec![missing.clone(), old.clone()], WAIT);
    assert_eq!(found.status, ChelaStatus::TooOld);
    assert_eq!(found.version.as_deref(), Some("1.0.0"));
    assert_eq!(found.path.as_deref(), old.to_str());
    // Nothing anywhere.
    assert_eq!(
        find(None, vec![missing], WAIT),
        Found {
            path: None,
            status: ChelaStatus::NotFound,
            version: None
        }
    );
}

#[cfg(unix)]
#[test]
fn build_checks_like_settings_and_refuses_home_root_and_other_models() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let home = d.join("home");
    let work = home.join("work");
    fs::create_dir_all(&work).unwrap();
    let chela = good_chela(d);
    let (old, other, missing) = (d.join("old"), d.join("other"), d.join("missing"));
    let future = d.join("future");
    let (dot, nope) = (home.join("."), d.join("nope"));
    let offered = offer(
        &[&chela, &old, &other, &missing, &future, Path::new("chela")],
        &[
            &work,
            &home,
            &dot,
            Path::new("/"),
            &nope,
            &chela,
            Path::new("work"),
        ],
    );
    let ctx = Context {
        home: Some(&home),
        saved: None,
        offered: &offered,
        suggested: None,
        wait: WAIT,
    };
    let ok = build(req(&chela, &work, MODELS[0]), &ctx).unwrap();
    assert_eq!(ok.executable, chela);
    assert_eq!(ok.working_directory, work);
    assert_eq!(ok.model, MODELS[0]);
    assert!(ok.models.is_empty());
    for model in MODELS {
        assert!(build(req(&chela, &work, model), &ctx).is_ok(), "{model}");
    }
    assert_eq!(
        build(req(&chela, &work, "glm-5.2"), &ctx).err(),
        Some("model_invalid"),
        "not offered and not saved"
    );
    assert_eq!(
        build(req(&chela, &work, "--evil"), &ctx).err(),
        Some("model_invalid")
    );
    assert_eq!(
        build(req(&chela, &home, MODELS[0]), &ctx).err(),
        Some("folder_home")
    );
    // The same home folder through a trailing `.` component.
    assert_eq!(
        build(req(&chela, &home.join("."), MODELS[0]), &ctx).err(),
        Some("folder_home")
    );
    assert_eq!(
        build(req(&chela, Path::new("/"), MODELS[0]), &ctx).err(),
        Some("folder_root")
    );
    assert_eq!(
        build(req(&chela, &d.join("nope"), MODELS[0]), &ctx).err(),
        Some("folder_invalid")
    );
    assert_eq!(
        build(req(&chela, &chela, MODELS[0]), &ctx).err(),
        Some("folder_invalid"),
        "a file is not a folder"
    );
    let relative = SaveRequest {
        executable: chela.to_str().unwrap().into(),
        working_directory: "work".into(),
        model: MODELS[0].into(),
        language: None,
    };
    assert_eq!(build(relative, &ctx).err(), Some("folder_invalid"));
    let old = script(d, "old", "echo 'chela 1.0.0'");
    assert_eq!(
        build(req(&old, &work, MODELS[0]), &ctx).err(),
        Some("chela_too_old")
    );
    script(d, "future", "echo 'chela 2.0.0'");
    assert_eq!(
        build(req(&future, &work, MODELS[0]), &ctx).err(),
        Some("chela_unsupported")
    );
    let other = script(d, "other", "echo hello");
    assert_eq!(
        build(req(&other, &work, MODELS[0]), &ctx).err(),
        Some("chela_not_chela")
    );
    assert_eq!(
        build(req(&d.join("missing"), &work, MODELS[0]), &ctx).err(),
        Some("chela_not_runnable")
    );
    let relative_exe = SaveRequest {
        executable: "chela".into(),
        working_directory: work.to_str().unwrap().into(),
        model: MODELS[0].into(),
        language: None,
    };
    assert_eq!(build(relative_exe, &ctx).err(), Some("chela_not_runnable"));
}

#[cfg(unix)]
#[test]
fn a_saved_model_and_its_extras_are_kept() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let chela = good_chela(d);
    let saved = Settings {
        executable: chela.clone(),
        working_directory: d.to_path_buf(),
        model: "glm-5.2".into(),
        models: vec!["chatgpt-codex/gpt-6.2".into()],
    };
    let offered = offer(&[&chela], &[d]);
    let ctx = Context {
        home: None,
        saved: Some(&saved),
        offered: &offered,
        suggested: None,
        wait: WAIT,
    };
    let built = build(req(&chela, d, "glm-5.2"), &ctx).unwrap();
    assert_eq!(built.model, "glm-5.2");
    assert_eq!(built.models, vec!["chatgpt-codex/gpt-6.2".to_owned()]);
    let built = build(req(&chela, d, MODELS[2]), &ctx).unwrap();
    assert_eq!(built.models, vec!["chatgpt-codex/gpt-6.2".to_owned()]);
}

#[cfg(unix)]
#[test]
fn config_is_written_owner_only_in_the_shape_the_helper_wrote() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let work = root.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let chela = good_chela(root.path());
    let dir = root
        .path()
        .join("Application Support/digital.goko.chela-app");
    let settings = Settings {
        executable: chela.clone(),
        working_directory: work.clone(),
        model: MODELS[0].into(),
        models: Vec::new(),
    };
    write_config(&dir, &settings).unwrap();
    let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&dir), 0o700);
    let file = dir.join("config.json");
    assert_eq!(mode(&file), 0o600);
    // Exactly the helper's keys; no `models` when there are none.
    let json: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let keys: Vec<&str> = json
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys, ["executable", "model", "working_directory"]);
    assert_eq!(json["executable"], chela.to_str().unwrap());
    assert_eq!(json["working_directory"], work.to_str().unwrap());
    assert_eq!(json["model"], MODELS[0]);
    // The launch reads it back as valid settings.
    let loaded = SettingsStore::new(file.clone())
        .unwrap()
        .load()
        .unwrap()
        .unwrap();
    assert!(loaded == settings);
    loaded.validate().unwrap();
    // Nothing else was left in the folder (no staged file).
    let names: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names, ["config.json"]);
    // An existing, wider folder is narrowed; a second save replaces the file atomically.
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    let with_models = Settings {
        models: vec![MODELS[1].into()],
        ..settings
    };
    write_config(&dir, &with_models).unwrap();
    assert_eq!(mode(&dir), 0o700);
    assert_eq!(mode(&file), 0o600);
    let json: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(json["models"], serde_json::json!([MODELS[1]]));
    assert!(write_config(Path::new("relative"), &with_models).is_err());
}

#[test]
fn status_offers_fixed_models_and_only_checked_saved_values() {
    let s = status_from(Mode::Idle, None, None, None);
    assert_eq!(s.mode, "starting");
    assert!(!s.editable);
    assert_eq!(s.models, MODELS.map(str::to_owned).to_vec());
    let s = status_from(Mode::Needed(Need::Missing), None, Some(Language::Th), None);
    assert_eq!(
        (s.mode, s.need, s.language),
        ("setup", Some(Need::Missing), Some("th"))
    );
    for (language, tag) in [(Language::Ja, "ja"), (Language::ZhHans, "zh-Hans")] {
        let s = status_from(Mode::Needed(Need::Missing), None, Some(language), None);
        assert_eq!(s.language, Some(tag));
    }
    let dir = tempfile::tempdir().unwrap();
    let saved = Settings {
        executable: PathBuf::from("/x/chela"),
        working_directory: dir.path().to_path_buf(),
        model: "glm-5.2".into(),
        models: Vec::new(),
    };
    let s = status_from(
        Mode::Failed(Failure::NotReady, true),
        Some(&saved),
        None,
        None,
    );
    assert_eq!(
        (s.mode, s.failure, s.editable),
        ("failed", Some(Failure::NotReady), true)
    );
    assert_eq!(s.models[0], "glm-5.2", "the saved model is offered first");
    assert_eq!(s.models.len(), MODELS.len() + 1);
    assert_eq!(s.model.as_deref(), Some("glm-5.2"));
    assert_eq!(s.working_directory.as_deref(), dir.path().to_str());
    // A saved model id that fails the id rule is not echoed; a gone folder is not offered.
    let odd = Settings {
        model: "bad model\u{7}".into(),
        working_directory: dir.path().join("gone"),
        ..saved
    };
    let s = status_from(Mode::Needed(Need::Invalid), Some(&odd), None, None);
    assert_eq!(s.model, None);
    assert_eq!(s.models.len(), MODELS.len());
    assert_eq!(s.working_directory, None);
    // Saving keeps the view it came from.
    let s = status_from(
        Mode::Saving(Prev::Failed(Failure::Version)),
        None,
        None,
        None,
    );
    assert_eq!((s.mode, s.editable), ("failed", true));
}

#[test]
fn every_offered_model_passes_the_catalog_rule() {
    for model in MODELS {
        assert!(models::check(model).is_ok(), "{model}");
    }
    let extras: Vec<String> = MODELS[1..].iter().map(|m| (*m).to_owned()).collect();
    assert!(chela_bridge::models::Catalog::new(MODELS[0], &extras).is_ok());
}

#[test]
fn the_setup_capability_grants_the_setup_commands_and_nothing_wider() {
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/capabilities/setup.json"
    ))
    .unwrap();
    let cap: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(cap["windows"], serde_json::json!(["setup"]));
    assert!(cap.get("remote").is_none());
    assert!(cap.get("webviews").is_none());
    assert_eq!(
        cap["permissions"],
        serde_json::json!([
            "core:default",
            "allow-smoke-rendered",
            "allow-setup-status",
            "allow-setup-find-chela",
            "allow-setup-pick-chela",
            "allow-setup-pick-folder",
            "allow-setup-open-install-guide",
            "allow-setup-save"
        ])
    );
}

/// The real Tauri ACL with the real capability files: the setup commands reach the bundled setup
/// window only, never the chat window (even with its picker grant) nor a remote page in setup.
#[test]
fn the_acl_reaches_setup_commands_only_from_the_setup_window() {
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder};
    use tauri::webview::InvokeRequest;
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    let app = mock_builder()
        .invoke_handler(|invoke| {
            invoke.resolver.resolve("reached");
            true
        })
        .build(tauri::generate_context!(test = true))
        .unwrap();
    app.add_capability(crate::picker::capability(4321)).unwrap();
    let bridge = u("http://127.0.0.1:4321/?tasks=1");
    let chat = WebviewWindowBuilder::new(&app, "chat", WebviewUrl::External(bridge.clone()))
        .build()
        .unwrap();
    let setup = WebviewWindowBuilder::new(&app, "setup", WebviewUrl::default())
        .build()
        .unwrap();
    let call = |window: &tauri::WebviewWindow<tauri::test::MockRuntime>, cmd: &str, url: &str| {
        get_ipc_response(
            window,
            InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: u(url),
                body: InvokeBody::default(),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .is_ok()
    };
    let local = "tauri://localhost/index.html";
    for cmd in [
        "setup_status",
        "setup_find_chela",
        "setup_pick_chela",
        "setup_pick_folder",
        "setup_open_install_guide",
        "setup_save",
    ] {
        assert!(call(&setup, cmd, local), "setup window must reach {cmd}");
        assert!(
            !call(&setup, cmd, "http://127.0.0.1:4321/"),
            "a remote page in setup must not reach {cmd}"
        );
        assert!(!call(&chat, cmd, bridge.as_str()), "chat reached {cmd}");
        assert!(
            !call(&chat, cmd, local),
            "a local page in chat reached {cmd}"
        );
    }
}

/// `kill(pid, 0)` still succeeds for a zombie that no reaper has collected yet (a container whose
/// PID 1 does not reap); a zombie counts as gone.
#[cfg(unix)]
fn gone(pid: libc::pid_t) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    if unsafe { libc::kill(pid, 0) } != 0 {
        return true;
    }
    fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|stat| {
            stat.rsplit_once(')')
                .map(|(_, rest)| rest.trim_start().starts_with('Z'))
        })
        .unwrap_or(false)
}

#[cfg(unix)]
#[test]
fn a_child_that_leaves_stdout_open_is_bounded_its_group_killed_and_the_gate_released() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let pidfile = d.join("bg.pid");
    // Exits at once, but a background process it started keeps the stdout pipe open. The pid
    // file is renamed into place, so a reader sees it whole or not at all.
    let held = script(
        d,
        "held",
        &format!(
            "(exec /bin/sleep 30) &\necho $! > '{pid}.tmp'\n/bin/mv '{pid}.tmp' '{pid}'\necho 'chela 1.50.0'",
            pid = pidfile.display()
        ),
    );
    // The wait must outlast the script's own start-up, however loaded the machine: it is the
    // deadline the product cuts the read at, and a script still starting when it passes has not
    // yet left the process this test looks for. The bounds below are relative to it, and still
    // far under the 30 s the background process would hold the pipe.
    let wait = Duration::from_secs(5);
    let bound = wait + Duration::from_secs(10);
    let started = Instant::now();
    assert_eq!(check_chela(&held, wait), ChelaStatus::NotRunnable);
    assert!(started.elapsed() < bound, "the read is bounded");
    let pid: libc::pid_t = fs::read_to_string(&pidfile)
        .expect("the script wrote its pid before the read was cut")
        .trim()
        .parse()
        .unwrap();
    // Killed with the group: waited for by condition, with a hang guard well past any scheduling delay.
    let hang_guard = Instant::now() + Duration::from_secs(20);
    while !gone(pid) {
        assert!(
            Instant::now() < hang_guard,
            "the background process was killed with the group"
        );
        std::thread::sleep(Duration::from_millis(10));
    }

    // The same chela through a save: refused within the bound, and the form is free again.
    let gate = Gate::default();
    gate.set(Mode::Needed(Need::Missing));
    let (prev, _, session) = gate.begin_save().unwrap();
    assert_eq!(begin(&gate), Err("busy"));
    let work = d.join("work");
    fs::create_dir_all(&work).unwrap();
    let offered = offer(&[&held], &[&work]);
    let ctx = Context {
        home: None,
        saved: None,
        offered: &offered,
        suggested: None,
        wait,
    };
    let started = Instant::now();
    let written = build(req(&held, &work, MODELS[0]), &ctx).map(drop);
    assert!(started.elapsed() < bound);
    assert_eq!(written, Err("chela_not_runnable"));
    assert_eq!(
        settle(&gate, session, prev, written),
        Err("chela_not_runnable")
    );
    assert_eq!(begin(&gate), Ok(Prev::Needed(Need::Missing)), "not busy");
    // A failure from the worker itself (e.g. a panic) releases it the same way.
    let prev = Prev::Needed(Need::Missing);
    assert_eq!(
        settle(&gate, session, prev, Err("save_failed")),
        Err("save_failed")
    );
    assert!(gate.form_open());
    assert_eq!(begin(&gate), Ok(prev));
    // Success is left to the caller.
    assert_eq!(settle(&gate, session, prev, Ok(())), Ok(()));
    assert_eq!(begin(&gate), Err("busy"));
}

#[cfg(unix)]
#[test]
fn a_long_version_output_is_cut_not_waited_on() {
    let dir = tempfile::tempdir().unwrap();
    // Prints the version, then floods stdout until killed or the pipe closes.
    let flood = script(
        dir.path(),
        "flood",
        "echo 'chela 1.50.0'; while :; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; done",
    );
    let started = Instant::now();
    let status = check_chela(&flood, Duration::from_millis(500));
    assert!(started.elapsed() < Duration::from_secs(3));
    // It never exits successfully on its own (SIGPIPE or killed), so it is not accepted.
    assert_eq!(status, ChelaStatus::NotRunnable);
}

/// The pid in `file`, once the grandchild script has written it (event wait with a cap).
#[cfg(unix)]
fn read_pid(file: &Path) -> libc::pid_t {
    for _ in 0..500 {
        if let Some(pid) = fs::read_to_string(file)
            .ok()
            .and_then(|t| t.trim().parse().ok())
        {
            return pid;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("the grandchild never wrote its pid");
}

/// Polls [`gone`] until it holds (a bounded wait on that event, not a fixed sleep).
#[cfg(unix)]
fn gone_soon(pid: libc::pid_t) -> bool {
    for _ in 0..500 {
        if gone(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

/// A fake chela that starts a background pipe holder, records its pid, and only then prints the
/// version and exits with `code` (so the pid file exists before the leader is gone).
#[cfg(unix)]
fn holder(dir: &Path, name: &str, code: i32) -> (PathBuf, PathBuf) {
    let pidfile = dir.join(format!("{name}.pid"));
    let body = format!(
        "sleep 30 & echo $! > '{}'; echo 'chela 1.60.0'; exit {code}",
        pidfile.display()
    );
    (script(dir, name, &body), pidfile)
}

/// The cleanup seam's check: the leader is waitable and unreaped (a `try_wait`-based loop would
/// already have reaped it, giving `ECHILD`). Blocks until the leader has exited (it exits right
/// after printing), so nothing here depends on timing; then the pid file must exist, since the
/// script writes it before it prints.
#[cfg(unix)]
fn assert_leader_unreaped(pidfile: &Path, pid: u32) {
    // SAFETY: zeroed siginfo is valid; WNOWAIT leaves the child for the code under test.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let rc = loop {
        let rc =
            unsafe { libc::waitid(libc::P_PID, pid, &mut info, libc::WEXITED | libc::WNOWAIT) };
        if rc == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            break rc;
        }
    };
    assert_eq!(rc, 0, "the leader is already reaped");
    assert_eq!(unsafe { info.si_pid() }, pid as libc::pid_t);
    assert!(pidfile.exists(), "the holder was not recorded yet");
}

#[cfg(unix)]
fn holder_case(name: &str, code: i32) {
    let dir = tempfile::tempdir().unwrap();
    let (chela, pidfile) = holder(dir.path(), name, code);
    let wait = Duration::from_secs(2);
    let started = Instant::now();
    let seen = pidfile.clone();
    let out = version_output_with(&chela, wait, |pid| assert_leader_unreaped(&seen, pid));
    assert_eq!(out, None);
    assert!(started.elapsed() < wait + Duration::from_secs(5));
    assert!(gone_soon(read_pid(&pidfile)), "the group was not killed");
}

#[cfg(unix)]
#[test]
fn a_zombie_leader_with_a_pipe_holder_times_out_and_the_group_is_killed() {
    holder_case("holder", 0);
}

#[cfg(unix)]
#[test]
fn a_failing_leader_with_a_pipe_holder_is_none_and_the_group_is_killed() {
    holder_case("failing", 3);
}

/// Someone else reaped the child: `waitid` says `ECHILD`, so nothing is signalled and it returns.
#[cfg(unix)]
#[test]
fn a_child_reaped_elsewhere_returns_none_without_signalling() {
    let dir = tempfile::tempdir().unwrap();
    let pidfile = dir.path().join("sleeper.pid");
    // Prints nothing and stays alive; the test reaps it from outside once it is recorded.
    let chela = script(
        dir.path(),
        "sleeper",
        &format!("echo $$ > '{}'; exec /bin/sleep 30", pidfile.display()),
    );
    let (tx, rx) = std::sync::mpsc::channel();
    let t = std::thread::spawn(move || {
        let _ = tx.send(());
        version_output_with(&chela, Duration::from_secs(20), |_| {
            panic!("must not reach the cleanup")
        })
    });
    rx.recv().unwrap();
    let pid = read_pid(&pidfile);
    // Kill and reap it behind the function's back.
    // SAFETY: our own test child, by pid.
    unsafe {
        libc::kill(pid, libc::SIGKILL);
    }
    let mut status = 0;
    // SAFETY: reaping the child we just killed.
    assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
    let started = Instant::now();
    assert_eq!(t.join().unwrap(), None);
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[cfg(unix)]
#[test]
fn a_clean_fast_exit_returns_its_output() {
    let dir = tempfile::tempdir().unwrap();
    let chela = script(dir.path(), "fast", "echo 'chela 1.60.0'");
    assert_eq!(
        version_output(&chela, WAIT).as_deref(),
        Some("chela 1.60.0\n")
    );
    let failing = script(dir.path(), "nonzero", "echo 'chela 1.60.0'; exit 1");
    assert_eq!(version_output(&failing, WAIT), None);
}

/// AC2.6: a save uses only paths the backend produced in this form session.
#[cfg(unix)]
#[test]
fn save_refuses_paths_the_backend_did_not_offer() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let chela = good_chela(d);
    let other = script(d, "other-chela", "echo 'chela 1.50.0'");
    let work = d.join("work");
    let elsewhere = d.join("elsewhere");
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&elsewhere).unwrap();

    let gate = Gate::default();
    // Nothing is recorded while the form is not offered.
    gate.offer_executable(&chela);
    gate.open(Mode::Needed(Need::Missing));
    let (_, offered, _) = gate.begin_save().unwrap();
    assert_eq!(offered, Offered::default(), "a new session starts empty");
    gate.set(Mode::Needed(Need::Missing));
    gate.offer_executable(&chela); // discovery or the chela picker
    gate.offer_folder(&work); // the folder picker or the saved record
    let (_, offered, _) = gate.begin_save().unwrap();
    gate.set(Mode::Needed(Need::Missing));
    let ctx = Context {
        home: None,
        saved: None,
        offered: &offered,
        suggested: None,
        wait: WAIT,
    };
    assert!(build(req(&chela, &work, MODELS[0]), &ctx).is_ok());
    // A working chela and a real folder, but typed in by the page: refused.
    assert_eq!(
        build(req(&other, &work, MODELS[0]), &ctx).err(),
        Some("not_offered")
    );
    assert_eq!(
        build(req(&chela, &elsewhere, MODELS[0]), &ctx).err(),
        Some("not_offered")
    );
    // A new problem opens a new session: earlier offers are gone.
    gate.open(Mode::Failed(Failure::NotReady, true));
    let (_, offered, _) = gate.begin_save().unwrap();
    assert!(!offered.has_executable(&chela) && !offered.has_folder(&work));
    // Not recorded where the form cannot be used.
    gate.open(Mode::Failed(Failure::NotReady, false));
    gate.offer_folder(&work);
    gate.open(Mode::Idle);
    gate.offer_folder(&work);
    gate.set(Mode::Needed(Need::Missing));
    let (_, offered, _) = gate.begin_save().unwrap();
    assert!(!offered.has_folder(&work));
    // Bounded: the oldest offer is dropped first.
    let mut many = Offered::default();
    for n in 0..(MAX_OFFERED + 2) {
        Offered::push(&mut many.folders, d.join(n.to_string()));
    }
    assert_eq!(many.folders.len(), MAX_OFFERED);
    assert!(
        !many.has_folder(&d.join("0")) && many.has_folder(&d.join((MAX_OFFERED + 1).to_string()))
    );
}

/// The planned `~/chela`: offered, created only by a save that chose it and passed every check.
#[cfg(unix)]
#[test]
fn the_suggested_folder_is_created_only_when_saved_with_it() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let suggested = suggested_folder(Some(&home)).unwrap();
    assert_eq!(suggested, home.join("chela"));
    assert_eq!(suggested_folder(None), None);
    assert_eq!(suggested_folder(Some(Path::new("rel"))), None);
    let chela = good_chela(dir.path());
    let old = script(dir.path(), "old", "echo 'chela 1.0.0'");
    let picked = home.join("picked");
    fs::create_dir_all(&picked).unwrap();
    let offered = offer(&[&chela, &old], &[&suggested, &picked, &home.join("nope")]);
    let ctx = Context {
        home: Some(&home),
        saved: None,
        offered: &offered,
        suggested: Some(&suggested),
        wait: WAIT,
    };
    // Another folder chosen: the suggestion is not created.
    assert!(build(req(&chela, &picked, MODELS[0]), &ctx).is_ok());
    assert!(!suggested.exists());
    // Chosen, but chela fails: still not created.
    assert_eq!(
        build(req(&old, &suggested, MODELS[0]), &ctx).err(),
        Some("chela_too_old")
    );
    assert!(!suggested.exists());
    // Only the suggestion may be missing; any other missing folder is refused.
    assert_eq!(
        build(req(&chela, &home.join("nope"), MODELS[0]), &ctx).err(),
        Some("folder_invalid")
    );
    assert!(!home.join("nope").exists());
    // Chosen and everything passes: created, then saved as the work folder.
    let built = build(req(&chela, &suggested, MODELS[0]), &ctx).unwrap();
    assert!(suggested.is_dir());
    assert_eq!(built.working_directory, suggested);
    // Already there: used as is.
    assert!(build(req(&chela, &suggested, MODELS[0]), &ctx).is_ok());
    // A file in its place is not a folder.
    fs::remove_dir(&suggested).unwrap();
    fs::write(&suggested, "x").unwrap();
    assert_eq!(
        build(req(&chela, &suggested, MODELS[0]), &ctx).err(),
        Some("folder_invalid")
    );
    // The page learns the suggestion and whether it exists.
    fs::remove_file(&suggested).unwrap();
    let s = status_from(Mode::Needed(Need::Missing), None, None, Some(&suggested));
    assert_eq!(s.suggested_folder.as_deref(), suggested.to_str());
    assert!(!s.suggested_folder_exists);
    fs::create_dir(&suggested).unwrap();
    let s = status_from(Mode::Needed(Need::Missing), None, None, Some(&suggested));
    assert!(s.suggested_folder_exists);
}

#[test]
fn the_folder_promise_follows_the_bridge_sandbox_decision() {
    assert_eq!(
        folder_confined(),
        chela_bridge::wire::DEFAULT_SANDBOX.is_some()
    );
    assert_eq!(folder_confined(), cfg!(target_os = "macos"));
    let s = status_from(Mode::Needed(Need::Missing), None, None, None);
    assert_eq!(s.folder_confined, folder_confined());
}

/// A picked or suggested folder that resolves to `/` is the root, however it is written.
#[cfg(unix)]
#[test]
fn a_folder_that_resolves_to_the_root_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let chela = good_chela(d);
    let link = d.join("rootlink");
    std::os::unix::fs::symlink("/", &link).unwrap();
    let dotdot = PathBuf::from("/usr/..");
    let work = d.join("work");
    fs::create_dir_all(&work).unwrap();
    let offered = offer(&[&chela], &[&link, &dotdot, &work, Path::new("/")]);
    let ctx = Context {
        home: None,
        saved: None,
        offered: &offered,
        suggested: Some(&link),
        wait: WAIT,
    };
    for root in [link.as_path(), dotdot.as_path(), Path::new("/")] {
        assert_eq!(
            build(req(&chela, root, MODELS[0]), &ctx).err(),
            Some("folder_root"),
            "{}",
            root.display()
        );
    }
    assert!(build(req(&chela, &work, MODELS[0]), &ctx).is_ok());
}

/// Setup applies the bridge's launch folder policy, so it never saves a folder the launch
/// would refuse with `LAUNCH_FOLDER_REFUSED`.
#[cfg(unix)]
#[test]
fn a_folder_the_bridge_refuses_is_not_saved() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let chela = good_chela(d);
    let work = d.join("work");
    fs::create_dir_all(&work).unwrap();
    let link = d.join("usrlink");
    std::os::unix::fs::symlink("/usr/bin", &link).unwrap();
    let mut refused = vec![PathBuf::from("/usr/bin"), link];
    #[cfg(target_os = "macos")]
    refused.push(PathBuf::from("/Users"));
    #[cfg(not(target_os = "macos"))]
    refused.extend(
        ["/home", "/opt"]
            .map(PathBuf::from)
            .into_iter()
            .filter(|p| p.is_dir()),
    );
    let folders: Vec<&Path> = refused
        .iter()
        .map(PathBuf::as_path)
        .chain([work.as_path()])
        .collect();
    let offered = offer(&[&chela], &folders);
    let ctx = Context {
        home: None,
        saved: None,
        offered: &offered,
        suggested: None,
        wait: WAIT,
    };
    for folder in &refused {
        assert!(
            !permitted(&folder.canonicalize().unwrap()),
            "{}",
            folder.display()
        );
        assert_eq!(
            build(req(&chela, folder, MODELS[0]), &ctx).err(),
            Some("folder_not_project"),
            "{}",
            folder.display()
        );
    }
    assert!(permitted(&work.canonicalize().unwrap()));
    assert!(build(req(&chela, &work, MODELS[0]), &ctx).is_ok());
}

/// Setup applies the bridge's ownership rule too (#196): a folder others could change is not
/// saved (`folder_shared`), and the suggested folder it creates is closed whatever the umask.
#[cfg(unix)]
#[test]
fn a_folder_others_could_change_is_not_saved() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let chela = good_chela(d);
    let shared = d.join("shared");
    let below = d.join("open/inside");
    fs::create_dir_all(&shared).unwrap();
    fs::create_dir_all(&below).unwrap();
    fs::set_permissions(&shared, fs::Permissions::from_mode(0o777)).unwrap();
    fs::set_permissions(d.join("open"), fs::Permissions::from_mode(0o777)).unwrap();
    fs::set_permissions(&below, fs::Permissions::from_mode(0o755)).unwrap();
    let offered = offer(&[&chela], &[&shared, &below]);
    let ctx = Context {
        home: None,
        saved: None,
        offered: &offered,
        suggested: None,
        wait: WAIT,
    };
    for folder in [&shared, &below] {
        assert!(!permitted(&folder.canonicalize().unwrap()));
        assert_eq!(
            build(req(&chela, folder, MODELS[0]), &ctx).err(),
            Some("folder_shared"),
            "{}",
            folder.display()
        );
    }
    fs::set_permissions(&shared, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(permitted(&shared.canonicalize().unwrap()));
    assert!(build(req(&chela, &shared, MODELS[0]), &ctx).is_ok());
    // A suggested folder inside an open parent is refused before it is made.
    let suggested = d.join("open/chela");
    let offered = offer(&[&chela], &[&suggested]);
    let ctx = Context {
        home: None,
        saved: None,
        offered: &offered,
        suggested: Some(&suggested),
        wait: WAIT,
    };
    assert_eq!(
        build(req(&chela, &suggested, MODELS[0]), &ctx).err(),
        Some("folder_shared")
    );
    assert!(!suggested.exists());
    // In a closed parent it is made 0755 or narrower, so the launch accepts it.
    fs::set_permissions(d.join("open"), fs::Permissions::from_mode(0o755)).unwrap();
    assert!(build(req(&chela, &suggested, MODELS[0]), &ctx).is_ok());
    let mode = fs::metadata(&suggested).unwrap().permissions().mode();
    assert_eq!(mode & 0o022, 0, "{mode:o}");
    assert!(permitted(&suggested.canonicalize().unwrap()));
}

/// The strictest launch preset is the default one: no remembered Safety can make the launch
/// refuse a folder that `permitted` accepted.
#[test]
fn the_setup_folder_policy_is_the_strictest_launch_policy() {
    use chela_bridge::wire::SandboxPreset;
    assert_ne!(
        chela_bridge::wire::DEFAULT_SANDBOX,
        Some(SandboxPreset::ReadOnly)
    );
    let usr = Path::new("/usr");
    for preset in [
        None,
        Some(SandboxPreset::WorkspaceWrite),
        Some(SandboxPreset::DangerFullAccess),
    ] {
        assert_eq!(
            chela_bridge::folder::permit(usr, preset).is_ok(),
            permitted(usr),
            "{preset:?}"
        );
    }
}

/// A launch the bridge refused for its folder reopens the form (as a failure the person fixes
/// by saving, then reopening); any other prepare error does not.
#[test]
fn a_refused_launch_folder_routes_to_setup() {
    assert_eq!(
        refused_launch(chela_bridge::folder::LAUNCH_FOLDER_REFUSED),
        Some(Failure::Folder)
    );
    assert_eq!(
        refused_launch(chela_bridge::folder::LAUNCH_FOLDER_SHARED),
        Some(Failure::FolderShared)
    );
    assert_eq!(
        failure_for(chela_bridge::folder::LAUNCH_FOLDER_SHARED),
        Failure::FolderShared
    );
    // The spawn's identity check (a swapped folder) is the same failure.
    assert_eq!(
        failure_for(&format!(
            "{}; chela may still be running",
            chela_bridge::folder::FOLDER_CHANGED
        )),
        Failure::FolderShared
    );
    let s = status_from(Mode::Failed(Failure::FolderShared, true), None, None, None);
    assert_eq!(
        serde_json::to_value(&s).unwrap()["failure"],
        "folder_shared"
    );
    assert!(Failure::FolderShared.settings_can_fix());
    assert_eq!(refused_launch("cannot start chela"), None);
    assert_eq!(refused_launch(""), None);
    let gate = Gate::default();
    gate.open(Mode::Failed(Failure::Folder, true));
    assert_eq!(begin(&gate), Ok(Prev::Failed(Failure::Folder)));
    let s = status_from(Mode::Failed(Failure::Folder, true), None, None, None);
    assert_eq!(serde_json::to_value(&s).unwrap()["failure"], "folder");
}

/// A save that began before a newer failure opened a new form session never overwrites it:
/// neither its success (no start, no "reopen") nor its error (no going back to the old form).
#[test]
fn a_late_save_never_overwrites_a_newer_failure() {
    let gate = Gate::default();
    gate.open(Mode::Needed(Need::Missing));
    let (prev, _, session) = gate.begin_save().unwrap();
    // A newer launch failure arrives while the save is still running.
    gate.open(Mode::Failed(Failure::NotReady, true));
    assert!(
        !gate.finish(session, Mode::Idle),
        "the stale success is refused"
    );
    assert_eq!(gate.mode(), Mode::Failed(Failure::NotReady, true));
    assert_eq!(
        settle(&gate, session, prev, Err("save_failed")),
        Err(SUPERSEDED)
    );
    assert_eq!(gate.mode(), Mode::Failed(Failure::NotReady, true));
    // A save that began in the newer session (same mode shape) is not confused with the old one.
    let (_, _, newer) = gate.begin_save().unwrap();
    assert_ne!(newer, session);
    assert!(!gate.finish(session, Mode::Idle));
    assert!(gate.finish(newer, Mode::Failed(Failure::NotReady, true)));
    // In the same session, a save still settles as before.
    let (prev, _, same) = gate.begin_save().unwrap();
    assert_eq!(settle(&gate, same, prev, Err("busy")), Err("busy"));
    assert_eq!(gate.mode(), Mode::Failed(Failure::NotReady, true));
}

/// The saved executable is exactly the requested one, checked again at save time: never the
/// previous record's chela, and a requested file that fails its check is refused even when the
/// saved one still works.
#[cfg(unix)]
#[test]
fn a_save_stores_exactly_the_requested_chela_after_checking_it() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let old = d.join("old");
    let new = d.join("new");
    fs::create_dir_all(&old).unwrap();
    fs::create_dir_all(&new).unwrap();
    let previous = good_chela(&old);
    let picked = good_chela(&new);
    let broken = script(d, "broken", "echo 'not chela'");
    let work = d.join("work");
    fs::create_dir_all(&work).unwrap();
    let saved = Settings {
        executable: previous.clone(),
        working_directory: work.clone(),
        model: MODELS[0].into(),
        models: Vec::new(),
    };
    let offered = offer(&[&previous, &picked, &broken], &[&work]);
    let ctx = Context {
        home: None,
        saved: Some(&saved),
        offered: &offered,
        suggested: None,
        wait: WAIT,
    };
    let built = build(req(&picked, &work, MODELS[0]), &ctx).unwrap();
    assert_eq!(built.executable, picked);
    assert_ne!(built.executable, previous);
    assert_eq!(
        build(req(&broken, &work, MODELS[0]), &ctx).err(),
        Some("chela_not_chela")
    );
    // The file is checked as it is now, not as it was when it was picked.
    fs::write(&picked, "#!/bin/sh\necho 'chela 0.1.0'\n").unwrap();
    assert_eq!(
        build(req(&picked, &work, MODELS[0]), &ctx).err(),
        Some("chela_too_old")
    );
}

#[test]
fn a_recheck_tries_the_shown_path_first_then_the_saved_one_then_the_places() {
    let (p, q, r) = (
        PathBuf::from("/a/chela"),
        PathBuf::from("/b/chela"),
        PathBuf::from("/c/chela"),
    );
    assert_eq!(
        search_order(Some(p.clone()), Some(q.clone()), vec![r.clone()]),
        (Some(p), vec![q.clone(), r.clone()])
    );
    assert_eq!(
        search_order(None, Some(q.clone()), vec![r.clone()]),
        (Some(q), vec![r.clone()])
    );
    assert_eq!(search_order(None, None, vec![r.clone()]), (None, vec![r]));
}

#[cfg(unix)]
#[test]
fn a_chosen_chela_updated_in_place_is_found_again_before_another_install() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let chosen = script(d, "chosen", "echo 'chela 1.40.2'");
    let other = good_chela(&{
        let o = d.join("other");
        fs::create_dir_all(&o).unwrap();
        o
    });
    let order =
        |current: &Path| search_order(Some(current.to_path_buf()), None, vec![other.clone()]);
    let (known, places) = order(&chosen);
    // Too old: a working install elsewhere still wins (as it does for a first search).
    assert_eq!(find(known, places, WAIT).path.as_deref(), other.to_str());
    // Updated in place: the chosen one is found again, with its new version.
    script(d, "chosen", "echo 'chela 1.60.0'");
    let (known, places) = order(&chosen);
    let found = find(known, places, WAIT);
    assert_eq!(found.path.as_deref(), chosen.to_str());
    assert_eq!(found.version.as_deref(), Some("1.60.0"));
    // Without it, the other install is picked.
    let (known, places) = search_order(None, None, vec![other.clone()]);
    assert_eq!(find(known, places, WAIT).path.as_deref(), other.to_str());
}

#[test]
fn only_a_path_the_backend_offered_counts_for_a_recheck() {
    let gate = Gate::default();
    let p = Path::new("/home/u/picked/chela");
    assert!(!gate.has_offered_executable(p));
    gate.offer_executable(p); // refused: no form is offered yet (Idle)
    assert!(!gate.has_offered_executable(p));
    gate.set(Mode::Needed(Need::Missing));
    gate.offer_executable(p);
    assert!(gate.has_offered_executable(p));
    assert!(!gate.has_offered_executable(Path::new("/home/u/made-up/chela")));
}

#[test]
fn theme_tag_maps_a_saved_theme_and_leaves_nothing_unset() {
    assert_eq!(theme_tag(Some(Theme::Dark)), Some("dark"));
    assert_eq!(theme_tag(Some(Theme::Light)), Some("light"));
    assert_eq!(theme_tag(Some(Theme::System)), Some("system"));
    // No default: nothing saved is the OS's to decide (#387).
    assert_eq!(theme_tag(None), None);
    let s = serde_json::to_value(status_from(Mode::Idle, None, None, None)).unwrap();
    assert_eq!(s.get("theme"), Some(&serde_json::Value::Null));
}

#[test]
fn the_install_guide_is_one_fixed_https_address() {
    let url = Url::parse(INSTALL_GUIDE_URL).unwrap();
    assert_eq!(url.scheme(), "https");
    assert_eq!(url.host_str(), Some("github.com"));
    assert_eq!(url.path(), "/gobikom/chela");
    assert_eq!(url.fragment(), Some("install"));
    assert_eq!(url.query(), None);
    assert!(url.username().is_empty() && url.password().is_none());
    if cfg!(any(target_os = "macos", target_os = "linux")) {
        let program = opener().expect("an opener here");
        assert!(Path::new(program).is_absolute());
    }
}

/// The page orders everything by this one backend version: it goes up on every change of the
/// setup state, and only then.
#[test]
fn the_version_goes_up_on_every_setup_state_change() {
    let gate = Gate::default();
    let last = std::cell::Cell::new(gate.snapshot().version);
    let up = |what: &str, gate: &Gate| {
        let now = gate.snapshot().version;
        assert!(now > last.get(), "{what}: {now} > {}", last.get());
        last.set(now);
    };
    // A problem opened (the form), offers, a save begun and refused.
    let v = gate.open(Mode::Needed(Need::Missing));
    assert_eq!(v, gate.snapshot().version);
    up("problem opened", &gate);
    gate.offer_executable(Path::new("/x/chela"));
    up("chela offered", &gate);
    gate.offer_folder(Path::new("/x/work"));
    up("folder offered", &gate);
    let (prev, _, session) = gate.begin_save().unwrap();
    up("save begun", &gate);
    assert_eq!(
        settle(&gate, session, prev, Err("save_failed")),
        Err("save_failed")
    );
    up("save refused (form back)", &gate);
    // A save accepted: the start drops the old code.
    let v = gate
        .deliver("failed:settings_missing", gate.stamp())
        .unwrap();
    assert_eq!(v, gate.snapshot().version);
    up("code delivered", &gate);
    let (_, _, session) = gate.begin_save().unwrap();
    up("save begun again", &gate);
    assert!(gate.finish(session, Mode::Idle));
    up("save accepted, launch started", &gate);
    assert_eq!(
        gate.snapshot().code,
        None,
        "a saved start drops the old launch's code"
    );
    // The launch failed, its code arrived, a recovery save.
    gate.open(Mode::Failed(Failure::NotReady, true));
    up("launch failed", &gate);
    gate.deliver("failed:readiness_timeout+stop_unconfirmed", gate.stamp())
        .unwrap();
    up("failure code delivered", &gate);
    let (_, _, session) = gate.begin_save().unwrap();
    up("recovery save begun", &gate);
    assert!(gate.finish(session, Mode::Saved(Failure::NotReady)));
    up("recovery saved", &gate);
    let snap = gate.snapshot();
    assert_eq!(snap.mode, Mode::Saved(Failure::NotReady));
    assert_eq!(
        snap.code.as_deref(),
        Some("failed:readiness_timeout+stop_unconfirmed"),
        "a recovery save keeps the warning"
    );
    // Nothing changes: no new version.
    gate.offer_folder(Path::new("/x/other"));
    assert_eq!(gate.snapshot().version, last.get(), "no offers once saved");
    assert_eq!(gate.begin_save().map(|(p, _, _)| p), Err("busy"));
    assert!(
        !gate.finish(session, Mode::Idle),
        "a stale finish changes nothing"
    );
    assert_eq!(gate.snapshot().version, last.get());
    gate.deliver("failed:readiness_timeout+stop_unconfirmed", gate.stamp())
        .unwrap();
    up("a late code (same text) is still a new delivery", &gate);

    // Every status carries the version, session and code it was read from.
    let snap = gate.snapshot();
    let json = serde_json::to_value(status_at(&snap, None, None, None)).unwrap();
    assert_eq!(json["version"], snap.version);
    assert_eq!(json["session"], snap.session);
    assert_eq!(json["mode"], "saved");
    assert_eq!(json["code"], "failed:readiness_timeout+stop_unconfirmed");
}

#[test]
fn save_replies_carry_the_state_they_left() {
    let gate = Gate::default();
    gate.open(Mode::Needed(Need::Missing));
    let snap = gate.snapshot();
    let reply = SaveReply {
        next: "starting",
        status: status_at(&snap, None, None, None),
    };
    let json = serde_json::to_value(&reply).unwrap();
    assert_eq!(json["next"], "starting");
    assert_eq!(json["status"]["version"], snap.version);
    let refused = SaveError {
        error: "folder_home",
        status: Some(Box::new(status_at(&snap, None, None, None))),
    };
    let json = serde_json::to_value(&refused).unwrap();
    assert_eq!(json["error"], "folder_home");
    assert_eq!(json["status"]["mode"], "setup");
    let outside = serde_json::to_value(SaveError {
        error: "not_allowed",
        status: None,
    })
    .unwrap();
    assert!(outside["status"].is_null());
}

/// A notice stamped before an accepted save (delayed, or retried) is dropped when it is
/// delivered: no code, no new version. A retry carries the same stamp and is dropped too; a
/// notice that happened after the save is delivered.
#[test]
fn a_notice_from_before_an_accepted_save_is_dropped_on_delivery() {
    for accepted in [Mode::Idle, Mode::Saved(Failure::NotReady)] {
        let gate = Gate::default();
        gate.open(match accepted {
            Mode::Idle => Mode::Needed(Need::Missing),
            _ => Mode::Failed(Failure::NotReady, true),
        });
        // The launch error happens (stamped now), its delivery is delayed.
        let early = gate.stamp();
        let (_, _, session) = gate.begin_save().unwrap();
        assert!(gate.finish(session, accepted));
        let before = gate.snapshot();
        assert_eq!(
            gate.deliver("failed:settings_missing", early),
            None,
            "{accepted:?}"
        );
        assert_eq!(gate.snapshot(), before, "state unchanged ({accepted:?})");
        // The retry re-sends the same stamp: dropped again.
        assert_eq!(gate.deliver("failed:settings_missing", early), None);
        assert_eq!(gate.snapshot(), before);
        // A notice that happened after the save is delivered with a new version.
        let late = gate.stamp();
        let v = gate.deliver("failed:readiness_timeout", late).unwrap();
        assert!(v > before.version);
        assert_eq!(
            gate.snapshot().code.as_deref(),
            Some("failed:readiness_timeout")
        );
    }
    // A warning that chela may still be running survives the save (it is about a process).
    let gate = Gate::default();
    gate.open(Mode::Failed(Failure::NotReady, true));
    let during_stop = gate.stamp();
    let (_, _, session) = gate.begin_save().unwrap();
    assert!(gate.finish(session, Mode::Saved(Failure::NotReady)));
    assert!(
        gate.deliver("failed:readiness_timeout+stop_unconfirmed", during_stop)
            .is_some()
    );
    assert_eq!(gate.snapshot().mode, Mode::Saved(Failure::NotReady));
    // Without a save in between, a delayed notice is still delivered (a missing config: the
    // code comes before or after the form opens).
    let gate = Gate::default();
    let early = gate.stamp();
    gate.open(Mode::Needed(Need::Missing));
    assert!(gate.deliver("failed:settings_missing", early).is_some());
    // A refused save is not an accepted one.
    let early = gate.stamp();
    let (prev, _, session) = gate.begin_save().unwrap();
    assert_eq!(
        settle(&gate, session, prev, Err("folder_home")),
        Err("folder_home")
    );
    assert!(gate.deliver("failed:settings_missing", early).is_some());
}

/// codex #255 round 4: commands only for a chela configured by an absolute path, always that
/// path single-quoted (never a PATH lookup); a bare name or a relative path gets none.
#[cfg(unix)]
#[test]
fn login_commands_only_for_an_absolute_configured_chela() {
    let dir = tempfile::tempdir().unwrap();
    let ours = good_chela(dir.path());
    assert_eq!(
        login_command(&ours, "codex"),
        Some(format!("'{}' login codex", ours.display()))
    );
    assert_eq!(
        login_command(Path::new("/usr/local/bin/chela"), "grok").as_deref(),
        Some("'/usr/local/bin/chela' login grok")
    );
    assert_eq!(
        login_command(Path::new("/Applications/My Tools/chela"), "codex").as_deref(),
        Some("'/Applications/My Tools/chela' login codex")
    );
    assert_eq!(
        login_command(Path::new("/opt/it's/chela"), "codex").as_deref(),
        Some("'/opt/it'\\''s/chela' login codex")
    );
    for relative in ["chela", "bin/chela", "./chela", "../x/chela", ""] {
        assert_eq!(
            login_command(Path::new(relative), "codex"),
            None,
            "{relative}"
        );
        assert_eq!(
            sign_in_help(Path::new(relative)),
            SignInHelp::default(),
            "{relative}"
        );
    }
    assert_eq!(shell_quote("/a/$(x)/chela"), "'/a/$(x)/chela'");
}

/// codex #255 round 4: the options never depend on a guessed service. ChatGPT's command is
/// always offered for an absolute chela; Grok's only when its `--version` passes the gate,
/// else the row says the app could not confirm it.
#[cfg(unix)]
#[test]
fn sign_in_options_follow_only_the_path_and_the_grok_gate() {
    let old_dir = tempfile::tempdir().unwrap();
    let old = good_chela(old_dir.path()); // 1.50.0
    let new_dir = tempfile::tempdir().unwrap();
    let new = script(new_dir.path(), "chela", "echo 'chela 1.54.0+be86f77'");
    let edge_dir = tempfile::tempdir().unwrap();
    let edge = script(edge_dir.path(), "chela", "echo 'chela 1.51.0'");
    let bad_dir = tempfile::tempdir().unwrap();
    let unreadable = script(bad_dir.path(), "chela", "echo 'not a version'");
    let missing = old_dir.path().join("no-such-chela");
    for confirmed in [&new, &edge] {
        assert_eq!(
            sign_in_help(confirmed),
            SignInHelp {
                codex_command: Some(format!("'{}' login codex", confirmed.display())),
                grok_command: Some(format!("'{}' login grok", confirmed.display())),
                grok_unconfirmed: false,
            }
        );
    }
    for unconfirmed in [&old, &unreadable, &missing] {
        assert_eq!(
            sign_in_help(unconfirmed),
            SignInHelp {
                codex_command: Some(format!("'{}' login codex", unconfirmed.display())),
                grok_command: None,
                grok_unconfirmed: true,
            },
            "{}",
            unconfirmed.display()
        );
    }
}

/// The options reach the page only with their own failure, and a new problem clears them.
#[test]
fn sign_in_options_are_part_of_the_failed_status_only() {
    let gate = Gate::default();
    let help = SignInHelp {
        codex_command: Some("'/c/chela' login codex".into()),
        grok_command: None,
        grok_unconfirmed: true,
    };
    gate.open_with(Mode::Failed(Failure::SignIn, true), Some(help));
    let json = serde_json::to_value(status_at(&gate.snapshot(), None, None, None)).unwrap();
    assert_eq!(json["failure"], "sign_in");
    assert_eq!(json["editable"], true);
    assert_eq!(
        json["sign_in"],
        serde_json::json!({
            "codex_command": "'/c/chela' login codex",
            "grok_command": null,
            "grok_unconfirmed": true
        })
    );
    gate.open(Mode::Failed(Failure::NotReady, true));
    let json = serde_json::to_value(status_at(&gate.snapshot(), None, None, None)).unwrap();
    assert!(json["sign_in"].is_null());
    gate.open_with(Mode::Needed(Need::Missing), Some(SignInHelp::default()));
    let json = serde_json::to_value(status_at(&gate.snapshot(), None, None, None)).unwrap();
    assert!(json["sign_in"].is_null());
}
