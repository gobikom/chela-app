//! Remembered choices in the managed session (plan item 3, D2/D3): restoring a record against the
//! catalog, the snapshot `preferences`, the `apply` path and the launch task's argv. Platform-aware:
//! Safety is remembered only where `SANDBOX_CHOICE` (macOS).
use super::model_tests::{LIMIT, Socket, config, life, manage, receive};
use super::*;
use crate::preferences::FILE_NAME;
use futures_util::SinkExt;
use serde_json::{Value, json};
use std::{fs, os::unix::fs::PermissionsExt, path::Path};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;

const DEFAULT: &str = "agent/claude-sonnet-5";
const OTHER: &str = "glm-5.2";

fn catalog() -> Catalog {
    Catalog::new(DEFAULT, &[OTHER.to_owned()]).unwrap()
}

fn extras() -> Vec<String> {
    vec![OTHER.to_owned()]
}

/// A fake chela that appends its whole argv as one line, then idles.
fn fixture(dir: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let record = dir.join("argv.rec");
    let exe = dir.join("fixture");
    fs::write(
        &exe,
        format!(
            r#"#!/bin/sh
printf '%s\n' "$*" >> '{}'
read -r _init && read -r _probe || exit 1
printf '%s\n' '{{"type":"process_start","seq":0,"version":"1.50.0"}}'
printf '%s\n' '{{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}}'
while read -r _; do :; done
"#,
            record.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
    (exe, record)
}

fn saved(dir: &Path) -> Value {
    serde_json::from_slice(&fs::read(dir.join(FILE_NAME)).unwrap()).unwrap()
}

fn write(dir: &Path, value: Value) {
    fs::create_dir_all(dir).unwrap();
    fs::write(dir.join(FILE_NAME), value.to_string()).unwrap();
}

fn record(model: Option<&str>) -> Record {
    Record {
        language: Some(Language::Th),
        sandbox: Some(SafetyPreference::ReadOnly),
        model: model.map(Into::into),
        theme: Some(Theme::System),
        text_size: Some(TextSize::S),
        notifications: None,
        recent_folders: vec!["~/gone".into(), "~/shop".into()],
        bots: vec![],
    }
}

#[test]
fn restore_checks_the_model_against_the_catalog() {
    let catalog = catalog();
    // An offered, non-default model is kept.
    let (prefs, _, rewrite) = restore(record(Some(OTHER)), &catalog, true, None);
    assert_eq!(prefs.model.as_ref().map(ModelId::as_str), Some(OTHER));
    assert!(!prefs.model_reset && !rewrite);
    // Equal to the default reads as the default, so a later default change still applies.
    let (prefs, _, rewrite) = restore(record(Some(DEFAULT)), &catalog, true, None);
    assert_eq!(prefs.model, None);
    assert!(!prefs.model_reset && !rewrite);
    // Stale: dropped, noted, and written once.
    let (prefs, _, rewrite) = restore(record(Some("gpt-0")), &catalog, true, None);
    assert_eq!(prefs.model, None);
    assert!(prefs.model_reset && rewrite);
    // A legacy single model offers no choice: any saved model is stale.
    let (prefs, _, rewrite) = restore(record(Some(OTHER)), &Catalog::default(), true, None);
    assert_eq!(
        (prefs.model, prefs.model_reset, rewrite),
        (None, true, true)
    );
    // Nothing saved: nothing to reset.
    let (prefs, _, rewrite) = restore(record(None), &catalog, true, None);
    assert_eq!(
        (prefs.model, prefs.model_reset, rewrite),
        (None, false, false)
    );
}

#[test]
fn restore_drops_safety_where_there_is_no_choice_and_keeps_the_language() {
    let (prefs, _, _) = restore(record(None), &catalog(), true, None);
    assert_eq!(prefs.sandbox, Some(SafetyPreference::ReadOnly));
    assert_eq!(prefs.language, Some(Language::Th));
    assert_eq!(
        (prefs.theme, prefs.text_size),
        (Some(Theme::System), Some(TextSize::S))
    );
    let (prefs, _, _) = restore(record(None), &catalog(), false, None);
    assert_eq!(prefs.sandbox, None);
    assert_eq!(prefs.language, Some(Language::Th));
}

#[test]
fn restore_puts_the_launch_folder_first_and_keeps_saved_recents_unprobed() {
    let mut saved = record(None);
    saved.recent_folders = ["~/a", "~/launch", "~/b", "~/c", "~/d", "~/e"]
        .map(String::from)
        .to_vec();
    let (_, recent, _) = restore(saved.clone(), &catalog(), true, Some("~/launch".into()));
    assert_eq!(Vec::from(recent), ["~/launch", "~/a", "~/b", "~/c", "~/d"]);
    let (_, recent, _) = restore(saved, &catalog(), true, None);
    assert_eq!(Vec::from(recent), ["~/a", "~/launch", "~/b", "~/c", "~/d"]);
}

/// D2: a stale model is dropped and the file rewritten once (other fields kept); recents of
/// folders that no longer exist survive (never probed); the snapshot shows what memory holds.
#[tokio::test(flavor = "current_thread")]
async fn a_stale_model_is_reset_and_written_once_and_recents_are_merged() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    write(
        &prefs,
        json!({"version":1,"language":"th","sandbox":"read-only","model":"gpt-0",
            "recent_folders":["/no/such/folder/anywhere","~/shop"],"extra":true}),
    );
    let (exe, _) = fixture(dir.path());
    let config = config(dir.path(), &exe, DEFAULT);
    let launch = chela_bridge::folder::resolve(config.cwd.to_str().unwrap())
        .unwrap()
        .display()
        .to_owned();
    let managed = Managed::default();
    managed
        .start(config, &extras(), Some(PreferencesStore::in_dir(&prefs)))
        .unwrap();
    let sandbox = SANDBOX_CHOICE.then_some("read-only");
    assert_eq!(
        saved(&prefs),
        json!({"version":1,"language":"th","sandbox":sandbox,"model":null,"theme":null,"text_size":null,"notifications":null,
            "recent_folders":[launch, "/no/such/folder/anywhere", "~/shop"],"bots":[]})
    );
    let life = life();
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("preferences").is_some()
    })
    .await;
    assert_eq!(
        snapshot["preferences"],
        json!({"language":"th","sandbox":sandbox,"model":null,"theme":null,"text_size":null,"notifications":null,"model_reset":true,"first_run":false})
    );
    assert_eq!(
        snapshot["recent_folders"],
        json!([launch, "/no/such/folder/anywhere", "~/shop"])
    );
    assert_eq!(snapshot["sandbox_choice"], SANDBOX_CHOICE);
    // A save that leaves the model at the default keeps the note; picking a model clears it (D4).
    let catalog = catalog();
    assert_eq!(
        managed.apply_preferences(&life, Some(Language::En), None, None, None, None, None),
        Disposition::Accepted
    );
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["language"] == "en"
    })
    .await;
    assert_eq!(snapshot["preferences"]["model_reset"], true);
    assert_eq!(
        managed.apply_preferences(
            &life,
            Some(Language::En),
            None,
            catalog.get(OTHER),
            None,
            None,
            None
        ),
        Disposition::Accepted
    );
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["model"] == OTHER
    })
    .await;
    assert_eq!(snapshot["preferences"]["model_reset"], false);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn without_a_store_the_snapshot_has_no_preferences_and_nothing_is_written() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(config(dir.path(), &exe, DEFAULT), &extras(), None)
        .unwrap();
    let life = life();
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["default_model"].is_string()
    })
    .await;
    assert!(snapshot.get("preferences").is_none(), "{snapshot}");
    assert!(snapshot.get("bots").is_none(), "{snapshot}");
    assert_eq!(
        managed.set_preferences(Some(Language::Th), None, None, None, None, None),
        Save::Refused
    );
    let command = json!({"type":"preferences","request":"0000000000000001",
        "language":"th","sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null});
    socket
        .send(Message::text(command.to_string()))
        .await
        .unwrap();
    let rejected = receive(&mut socket, |v| v["type"] == "rejected").await;
    assert_eq!(rejected["reason"], "invalid");
    managed.close_listener();
}

/// D3: the carrier's command reaches `apply`, which saves and publishes; the result is accepted.
#[tokio::test(flavor = "current_thread")]
async fn a_thai_preferences_command_is_saved_and_published() {
    assert_preferences_command_saved_and_published("th").await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_simplified_chinese_preferences_command_is_saved_and_published() {
    assert_preferences_command_saved_and_published("zh-Hans").await;
}

async fn assert_preferences_command_saved_and_published(tag: &str) {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&prefs)),
        )
        .unwrap();
    // No file yet, and none written by a start with nothing to fix: a first run (item 7, AC3).
    assert!(!prefs.join(FILE_NAME).exists());
    let life = life();
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let first = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("preferences").is_some()
    })
    .await;
    assert_eq!(
        first["preferences"],
        json!({"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"model_reset":false,"first_run":true})
    );
    let sandbox = SANDBOX_CHOICE.then_some("read-only");
    let command = json!({"type":"preferences","request":"0000000000000009",
        "language":tag,"sandbox":sandbox,"model":OTHER,"theme":"light","text_size":"l","notifications":true});
    socket
        .send(Message::text(command.to_string()))
        .await
        .unwrap();
    // A busy reply proves that the earlier command reached the owner before we take it.
    socket
        .send(Message::text(command.to_string()))
        .await
        .unwrap();
    let busy = receive(&mut socket, |v| v["type"] == "rejected").await;
    assert_eq!(busy["reason"], "busy");
    let dispatch = managed.take_command().unwrap();
    let TaskCommand::Preferences {
        language,
        sandbox: chosen,
        model,
        theme,
        text_size,
        notifications,
        ..
    } = dispatch.command()
    else {
        panic!("preferences expected")
    };
    let disposition = managed.apply_preferences(
        &life,
        *language,
        *chosen,
        model.as_ref(),
        *theme,
        *text_size,
        *notifications,
    );
    assert_eq!(disposition, Disposition::Accepted);
    assert!(dispatch.complete(disposition));
    let result = receive(&mut socket, |v| v["type"] == "result").await;
    assert_eq!(
        result,
        json!({"type":"result","operation":"preferences","id":"0000000000000009",
            "disposition":"accepted"})
    );
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["first_run"] == false
    })
    .await;
    assert_eq!(
        snapshot["preferences"],
        json!({"language":tag,"sandbox":sandbox,"model":OTHER,"theme":"light","text_size":"l","notifications":true,"model_reset":false,"first_run":false})
    );
    let launch = chela_bridge::folder::resolve(dir.path().join("work").to_str().unwrap())
        .unwrap()
        .display()
        .to_owned();
    assert_eq!(
        saved(&prefs),
        json!({"version":1,"language":tag,"sandbox":sandbox,"model":OTHER,"theme":"light","text_size":"l","notifications":true,
            "recent_folders":[launch],"bots":[]})
    );
    assert!(managed.notifications_on());
    managed.close_listener();
    let (restarted, _, restored) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(restored["language"], tag);
    assert_eq!(restored["notifications"], true);
    assert!(restarted.notifications_on());
    restarted.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn apply_rechecks_and_a_failed_write_keeps_memory_but_is_denied() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, _) = fixture(dir.path());
    // The config folder's place is taken by a file: every save fails.
    // Missing at start (a clean load); a file takes its place after, so every save fails (#358:
    // a file that fails to load is never saved over, so the block must come after the start).
    let blocked = dir.path().join("blocked");
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&blocked)),
        )
        .unwrap();
    fs::write(&blocked, b"x").unwrap();
    let life = life();
    let catalog = catalog();
    let other = catalog.get(OTHER).unwrap();
    // A model from another catalog fails the re-check: nothing changes.
    let foreign = Catalog::new("glm-6", &[]).unwrap();
    assert_eq!(
        managed.apply_preferences(&life, None, None, foreign.default_model(), None, None, None),
        Disposition::Denied
    );
    assert_eq!(managed.launch_start(), TaskStart::default());
    // Safety where there is no choice fails the re-check too.
    if !SANDBOX_CHOICE {
        assert_eq!(
            managed.set_preferences(
                None,
                Some(SafetyPreference::ReadOnly),
                None,
                None,
                None,
                None
            ),
            Save::Refused
        );
    }
    // A valid change whose write fails: denied, but memory (and the launch options) keep it.
    let sandbox = SANDBOX_CHOICE.then_some(SafetyPreference::ReadOnly);
    assert_eq!(
        managed.set_preferences(
            Some(Language::Th),
            sandbox,
            Some(other),
            Some(Theme::Light),
            Some(TextSize::L),
            Some(false)
        ),
        Save::MemoryOnly
    );
    assert_eq!(
        managed.apply_preferences(
            &life,
            Some(Language::Th),
            sandbox,
            Some(other),
            Some(Theme::Light),
            Some(TextSize::L),
            Some(false)
        ),
        Disposition::Denied
    );
    let start = managed.launch_start();
    assert_eq!(start.model.as_ref().map(ModelId::as_str), Some(OTHER));
    assert_eq!(start.sandbox, sandbox.map(Into::into));
    assert_eq!(start.folder, None);
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("preferences").is_some()
    })
    .await;
    assert_eq!(snapshot["preferences"]["language"], "th");
    assert_eq!(snapshot["preferences"]["model"], OTHER);
    assert_eq!(snapshot["preferences"]["theme"], "light");
    assert_eq!(snapshot["preferences"]["text_size"], "l");
    assert_eq!(snapshot["preferences"]["notifications"], false);
    assert!(!managed.notifications_on());
    assert_eq!(
        managed.appearance(),
        (Some(Theme::Light), Some(TextSize::L))
    );
    // The default model is stored as null.
    assert_eq!(
        managed.set_preferences(None, None, catalog.default_model(), None, None, None),
        Save::MemoryOnly
    );
    assert_eq!(managed.launch_start(), TaskStart::default());
    assert!(blocked.is_file());
    managed.close_listener();
}

#[test]
fn an_unreadable_file_gives_the_defaults_and_the_app_still_starts() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let _ctx = rt.enter();
    for bad in [
        &b"[]"[..],
        b"{not json",
        &vec![b' '; crate::preferences::MAX_BYTES + 1],
    ] {
        let dir = tempfile::tempdir().unwrap();
        let prefs = dir.path().join("config");
        fs::create_dir_all(&prefs).unwrap();
        fs::write(prefs.join(FILE_NAME), bad).unwrap();
        let (exe, _) = fixture(dir.path());
        let managed = Managed::default();
        managed
            .start(
                config(dir.path(), &exe, DEFAULT),
                &extras(),
                Some(PreferencesStore::in_dir(&prefs)),
            )
            .unwrap();
        assert_eq!(managed.launch_start(), TaskStart::default());
        // The bad file is left as it was until the next real save.
        assert_eq!(fs::read(prefs.join(FILE_NAME)).unwrap(), bad);
        managed.close_listener();
    }
}

async fn launch_argv(dir: &Path, store: Option<PreferencesStore>) -> String {
    let (exe, record) = fixture(dir);
    let _ = fs::remove_file(&record);
    let managed = Managed::default();
    managed
        .start(config(dir, &exe, DEFAULT), &extras(), store)
        .unwrap();
    let life = life();
    let pending = life
        .prepare(|| managed.prepare(managed.launch_start()))
        .unwrap()
        .unwrap();
    let _ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
    managed.close_listener();
    drop(life);
    fs::read_to_string(&record).unwrap()
}

/// D3/AC8: the launch task uses the remembered Safety (macOS) and model; with no file, or a file
/// of nulls, its argv is byte-identical to a launch without a store.
#[tokio::test(flavor = "current_thread")]
async fn the_launch_task_uses_the_remembered_choices_and_is_unchanged_without_them() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let baseline = launch_argv(dir.path(), None).await;
    assert!(
        baseline.contains(&format!("--model {DEFAULT}")),
        "{baseline}"
    );
    assert_eq!(
        launch_argv(dir.path(), Some(PreferencesStore::in_dir(&prefs))).await,
        baseline
    );
    write(
        &prefs,
        json!({"version":1,"language":"th","sandbox":null,"model":null,"recent_folders":[]}),
    );
    assert_eq!(
        launch_argv(dir.path(), Some(PreferencesStore::in_dir(&prefs))).await,
        baseline
    );
    write(
        &prefs,
        json!({"version":1,"language":null,"sandbox":"read-only","model":OTHER,
            "recent_folders":[]}),
    );
    let chosen = launch_argv(dir.path(), Some(PreferencesStore::in_dir(&prefs))).await;
    assert!(chosen.contains(&format!("--model {OTHER}")), "{chosen}");
    assert!(!chosen.contains(DEFAULT), "{chosen}");
    if SANDBOX_CHOICE {
        assert!(chosen.contains("--sandbox read-only"), "{chosen}");
    } else {
        assert!(!chosen.contains("--sandbox"), "{chosen}");
        // Apart from the model, the argv is the baseline's.
        assert_eq!(chosen.replace(OTHER, DEFAULT), baseline);
    }
    // Full access in the file never reaches the launch.
    write(&prefs, json!({"sandbox":"danger-full-access"}));
    let full = launch_argv(dir.path(), Some(PreferencesStore::in_dir(&prefs))).await;
    assert!(!full.contains("danger-full-access"), "{full}");
    assert_eq!(full, baseline);
}

/// AC9: an accepted folder is saved, most recent first, in display form.
#[tokio::test(flavor = "current_thread")]
async fn accepted_folders_are_saved() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&prefs)),
        )
        .unwrap();
    let chosen = dir.path().join("chosen");
    fs::create_dir(&chosen).unwrap();
    let folder = chela_bridge::folder::resolve(chosen.to_str().unwrap()).unwrap();
    managed.note_accepted(&folder);
    let launch = chela_bridge::folder::resolve(dir.path().join("work").to_str().unwrap())
        .unwrap()
        .display()
        .to_owned();
    assert_eq!(
        saved(&prefs)["recent_folders"],
        json!([folder.display(), launch])
    );
    managed.close_listener();
    // The next launch shows them after its own launch folder, without probing.
    fs::remove_dir(&chosen).unwrap();
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&prefs)),
        )
        .unwrap();
    let life = life();
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot"
            && v["recent_folders"]
                .as_array()
                .is_some_and(|r| !r.is_empty())
    })
    .await;
    assert_eq!(
        snapshot["recent_folders"],
        json!([launch, folder.display()])
    );
    managed.close_listener();
}

/// A fresh session on `prefs`, its management socket, and the snapshot `preferences` after one
/// publish. The socket is kept: the tests use one management connection per session.
async fn first_preferences(dir: &Path, prefs: &Path) -> (Managed, Socket, Value) {
    let (exe, _) = fixture(dir);
    let managed = Managed::default();
    managed
        .start(
            config(dir, &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(prefs)),
        )
        .unwrap();
    let mut socket = manage(&managed).await;
    managed.publish(&life());
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("preferences").is_some()
    })
    .await;
    (managed, socket, snapshot["preferences"].clone())
}

/// Item 7 AC3/T5: only a missing file is a first run. A present file, valid, corrupt, too large
/// or not a regular file, is not (the app never nags a user whose file exists).
#[tokio::test(flavor = "current_thread")]
async fn first_run_only_when_the_file_is_missing() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("missing");
    let (managed, _, prefs) = first_preferences(dir.path(), &missing).await;
    assert_eq!(prefs["first_run"], true);
    managed.close_listener();
    assert!(
        !missing.join(FILE_NAME).exists(),
        "reading never creates it"
    );

    let valid = json!({"version":1,"language":"th","sandbox":null,"model":null,
        "recent_folders":[]})
    .to_string()
    .into_bytes();
    let large = vec![b' '; crate::preferences::MAX_BYTES + 1];
    for (name, bytes) in [
        ("valid", &valid[..]),
        ("empty", &b""[..]),
        ("array", b"[]"),
        ("broken", b"{not json"),
        ("large", &large[..]),
    ] {
        let prefs = dir.path().join(name);
        fs::create_dir_all(&prefs).unwrap();
        fs::write(prefs.join(FILE_NAME), bytes).unwrap();
        let (managed, _, shown) = first_preferences(dir.path(), &prefs).await;
        assert_eq!(shown["first_run"], false, "{name}");
        managed.close_listener();
        // Left as it was: only a real save replaces it.
        assert_eq!(fs::read(prefs.join(FILE_NAME)).unwrap(), bytes, "{name}");
    }
}

/// #358: a folder where the file should be is unreadable and cannot be backed up, so the session
/// has no store: nothing is written, the folder stays, and the snapshot has no `preferences` and no
/// `bots` (no capability is faked).
#[tokio::test(flavor = "current_thread")]
async fn an_unreadable_file_that_cannot_be_kept_means_no_store_and_no_write() {
    let dir = tempfile::tempdir().unwrap();
    let taken = dir.path().join("taken");
    fs::create_dir_all(taken.join(FILE_NAME)).unwrap();
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&taken)),
        )
        .unwrap();
    let mut socket = manage(&managed).await;
    managed.publish(&life());
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["default_model"].is_string()
    })
    .await;
    assert!(snapshot.get("preferences").is_none(), "{snapshot}");
    assert!(snapshot.get("bots").is_none(), "{snapshot}");
    assert_eq!(
        managed.set_preferences(Some(Language::Th), None, None, None, None, None),
        Save::Refused
    );
    assert_eq!(managed.set_bots(&[sample_bot("one")]), Save::Refused);
    assert!(taken.join(FILE_NAME).is_dir());
    assert!(!taken.join(crate::preferences::BAD_FILE_NAME).exists());
    managed.close_listener();
}

/// #358 K3/K5 invariant: after an unreadable file, a save replaces `preferences.json` only with a
/// byte-identical copy kept at `preferences.json.bad`.
#[tokio::test(flavor = "current_thread")]
async fn a_save_after_an_unreadable_file_keeps_the_old_bytes_in_the_backup() {
    let oversized = vec![b' '; crate::preferences::MAX_BYTES + 1];
    let cases: [(&str, &[u8]); 3] = [
        ("corrupt", b"not json"),
        ("array", b"[]"),
        ("large", &oversized),
    ];
    for (name, original) in cases {
        let dir = tempfile::tempdir().unwrap();
        let prefs = dir.path().join(name);
        fs::create_dir_all(&prefs).unwrap();
        fs::write(prefs.join(FILE_NAME), original).unwrap();
        let (managed, mut socket, shown) = first_preferences(dir.path(), &prefs).await;
        assert_eq!(shown["first_run"], false, "{name}");
        // The copy exists before any save.
        let bad = prefs.join(crate::preferences::BAD_FILE_NAME);
        assert_eq!(fs::read(&bad).unwrap(), original, "{name}");
        assert_eq!(
            managed.set_preferences(Some(Language::Th), None, None, None, None, None),
            Save::Written,
            "{name}"
        );
        assert_eq!(
            managed.set_bots(&[sample_bot("one")]),
            Save::Written,
            "{name}"
        );
        managed.publish(&life());
        let snapshot = receive(&mut socket, |v| {
            v["type"] == "snapshot" && v.get("bots").is_some()
        })
        .await;
        assert_eq!(snapshot["bots"].as_array().map(Vec::len), Some(1), "{name}");
        assert_eq!(fs::read(&bad).unwrap(), original, "{name}");
        let now = saved(&prefs);
        assert_eq!(now["language"], "th", "{name}");
        assert_eq!(now["bots"].as_array().map(Vec::len), Some(1), "{name}");
        managed.close_listener();
    }
}

/// Item 7 AC3/T5: "Get started" / "Skip" send the current values. A save with unchanged values
/// still writes (creating the file), and the republished snapshot ends the first run.
#[tokio::test(flavor = "current_thread")]
async fn an_unchanged_save_still_writes_and_ends_the_first_run() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["first_run"], true);
    assert_eq!(shown["notifications"], Value::Null);
    assert!(!managed.notifications_on());
    let life = life();
    // The defaults, exactly what the snapshot shows.
    assert_eq!(
        managed.apply_preferences(&life, None, None, None, None, None, None),
        Disposition::Accepted
    );
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["first_run"] == false
    })
    .await;
    assert_eq!(
        snapshot["preferences"],
        json!({"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"model_reset":false,"first_run":false})
    );
    let launch = chela_bridge::folder::resolve(dir.path().join("work").to_str().unwrap())
        .unwrap()
        .display()
        .to_owned();
    assert_eq!(
        saved(&prefs),
        json!({"version":1,"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,
            "recent_folders":[launch],"bots":[]})
    );
    managed.close_listener();

    // With a file present, the same values are written again (the unknown key is dropped by the
    // rewrite, which shows the write happened), and the first run stays over.
    write(
        &prefs,
        json!({"version":1,"language":"th","sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,
            "recent_folders":[launch],"extra":true}),
    );
    let (managed, _, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["first_run"], false);
    assert_eq!(
        managed.set_preferences(Some(Language::Th), None, None, None, None, None),
        Save::Written
    );
    assert_eq!(
        saved(&prefs),
        json!({"version":1,"language":"th","sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,
            "recent_folders":[launch],"bots":[]})
    );
    managed.close_listener();

    // The next launch finds the file: not a first run.
    let (managed, _, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["first_run"], false);
    managed.close_listener();
}

/// Item 7 AC3: a refused save changes nothing, so the first run stays.
#[tokio::test(flavor = "current_thread")]
async fn a_refused_save_keeps_the_first_run() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, _) = first_preferences(dir.path(), &prefs).await;
    let life = life();
    let foreign = Catalog::new("glm-6", &[]).unwrap();
    assert_eq!(
        managed.apply_preferences(&life, None, None, foreign.default_model(), None, None, None),
        Disposition::Denied
    );
    assert!(!prefs.join(FILE_NAME).exists());
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("preferences").is_some()
    })
    .await;
    assert_eq!(snapshot["preferences"]["first_run"], true);
    managed.close_listener();
}

/// Item 7 D3: a save whose write fails is denied but kept in memory (plan item 3, Q6), and the
/// first run ends for this session; the file is still missing, so the next launch asks again.
#[tokio::test(flavor = "current_thread")]
async fn a_failed_write_ends_the_first_run_for_this_session_only() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["first_run"], true);
    // A file in place of the config folder: every save fails, even as root.
    fs::write(&prefs, b"").unwrap();
    let life = life();
    assert_eq!(
        managed.apply_preferences(&life, Some(Language::Th), None, None, None, None, None),
        Disposition::Denied
    );
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["language"] == "th"
    })
    .await;
    assert_eq!(snapshot["preferences"]["first_run"], false);
    managed.close_listener();
    assert!(prefs.is_file());
    fs::remove_file(&prefs).unwrap();
    let (managed, _, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["first_run"], true);
    managed.close_listener();
}

/// Item 7 D3: a recent-folder save whose write fails keeps the first run (the file is still
/// missing). Root-safe: a file in place of the config folder fails every save.
#[tokio::test(flavor = "current_thread")]
async fn a_failed_recent_folder_write_keeps_the_first_run() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["first_run"], true);
    fs::write(&prefs, b"").unwrap();
    let chosen = dir.path().join("chosen");
    fs::create_dir(&chosen).unwrap();
    let folder = chela_bridge::folder::resolve(chosen.to_str().unwrap()).unwrap();
    managed.note_accepted(&folder);
    managed.publish(&life());
    // The folder is remembered in memory, so this snapshot is the one after `note_accepted`.
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot"
            && v["recent_folders"]
                .as_array()
                .is_some_and(|r| r.first() == Some(&json!(folder.display())))
    })
    .await;
    assert_eq!(snapshot["preferences"]["first_run"], true);
    assert!(prefs.is_file(), "the blocker is untouched");
    assert!(!prefs.join(FILE_NAME).exists());
    managed.close_listener();
}

/// Item 7 D3: a recent-folder save that creates the file also ends the first run, and the next
/// publish says so. Accepting the launch folder again changes nothing, so nothing is written and
/// the first run stays.
#[tokio::test(flavor = "current_thread")]
async fn a_recent_folder_save_ends_the_first_run() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["first_run"], true);
    let life = life();
    let launch = chela_bridge::folder::resolve(dir.path().join("work").to_str().unwrap()).unwrap();
    managed.note_accepted(&launch);
    assert!(!prefs.join(FILE_NAME).exists());
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("preferences").is_some()
    })
    .await;
    assert_eq!(snapshot["preferences"]["first_run"], true);

    let chosen = dir.path().join("chosen");
    fs::create_dir(&chosen).unwrap();
    let folder = chela_bridge::folder::resolve(chosen.to_str().unwrap()).unwrap();
    managed.note_accepted(&folder);
    assert!(prefs.join(FILE_NAME).is_file());
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["first_run"] == false
    })
    .await;
    assert_eq!(
        snapshot["recent_folders"],
        json!([folder.display(), launch.display()])
    );
    managed.close_listener();
}

fn sample_bot(id: &str) -> Bot {
    Bot {
        id: id.into(),
        name: "Accounting bot".into(),
        emoji: "🧾".into(),
        folder: "~/Accounts".into(),
        model: None,
    }
}

/// R1 + B3 end to end: a `bots` command reaches `apply_bots`, which saves, publishes `bots` in the
/// snapshot and answers `operation:"bots"`; a restart restores the list.
#[tokio::test(flavor = "current_thread")]
async fn a_bots_command_is_saved_published_and_restored() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&prefs)),
        )
        .unwrap();
    let life = life();
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let first = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("preferences").is_some()
    })
    .await;
    assert_eq!(first["bots"], json!([]));
    let bot =
        json!({"id":"one","name":"Accounting bot","emoji":"🧾","folder":"~/Accounts","model":null});
    let command = json!({"type":"bots","request":"000000000000000b","bots":[bot]});
    socket
        .send(Message::text(command.to_string()))
        .await
        .unwrap();
    // A busy reply proves that the earlier command reached the owner before we take it.
    socket
        .send(Message::text(command.to_string()))
        .await
        .unwrap();
    let busy = receive(&mut socket, |v| v["type"] == "rejected").await;
    assert_eq!(busy["reason"], "busy");
    let dispatch = managed.take_command().unwrap();
    let TaskCommand::Bots { bots, .. } = dispatch.command() else {
        panic!("bots expected")
    };
    let disposition = managed.apply_bots(&life, bots);
    assert_eq!(disposition, Disposition::Accepted);
    assert!(dispatch.complete(disposition));
    let result = receive(&mut socket, |v| v["type"] == "result").await;
    assert_eq!(
        result,
        json!({"type":"result","operation":"bots","id":"000000000000000b","disposition":"accepted"})
    );
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["bots"].as_array().is_some_and(|b| !b.is_empty())
    })
    .await;
    assert_eq!(snapshot["bots"], json!([bot]));
    assert_eq!(saved(&prefs)["bots"], json!([bot]));
    managed.close_listener();
    let (restarted, _, restored) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(restored["language"], Value::Null);
    assert_eq!(
        restarted.session().as_ref().unwrap().bots,
        [sample_bot("one")]
    );
    restarted.close_listener();
}

/// R5: a preferences save keeps the bots, and a bots save keeps the preferences.
#[tokio::test(flavor = "current_thread")]
async fn preferences_save_keeps_bots_and_bots_save_keeps_preferences() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&prefs)),
        )
        .unwrap();
    assert_eq!(managed.set_bots(&[sample_bot("one")]), Save::Written);
    assert_eq!(
        managed.set_preferences(
            Some(Language::Th),
            None,
            None,
            Some(Theme::Light),
            None,
            None
        ),
        Save::Written
    );
    assert_eq!(saved(&prefs)["bots"][0]["id"], "one");
    assert_eq!(saved(&prefs)["theme"], "light");
    assert_eq!(
        managed.set_bots(&[sample_bot("one"), sample_bot("two")]),
        Save::Written
    );
    assert_eq!(saved(&prefs)["language"], "th");
    assert_eq!(saved(&prefs)["theme"], "light");
    assert_eq!(saved(&prefs)["bots"].as_array().unwrap().len(), 2);
    managed.close_listener();
}

/// B1 (desktop side): the session re-checks the list; one bad entry, a repeated id, too many bots
/// or no store refuses the whole list and the stored one is unchanged. A failed write keeps memory.
#[tokio::test(flavor = "current_thread")]
async fn set_bots_refuses_a_bad_list_whole_and_a_failed_write_keeps_memory() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&prefs)),
        )
        .unwrap();
    assert_eq!(managed.set_bots(&[sample_bot("one")]), Save::Written);
    let mut bad = sample_bot("two");
    bad.emoji = "😀".into();
    let seven: Vec<Bot> = (0..7).map(|i| sample_bot(&format!("b{i}"))).collect();
    for list in [
        vec![sample_bot("one"), bad],
        vec![sample_bot("x"), sample_bot("x")],
        seven,
    ] {
        assert_eq!(managed.set_bots(&list), Save::Refused);
    }
    assert_eq!(
        managed.session().as_ref().unwrap().bots,
        [sample_bot("one")]
    );
    assert_eq!(saved(&prefs)["bots"].as_array().unwrap().len(), 1);
    managed.close_listener();

    // Missing at start (a clean load); a file takes its place after, so every save fails (#358:
    // a file that fails to load is never saved over, so the block must come after the start).
    let blocked = dir.path().join("blocked");
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&blocked)),
        )
        .unwrap();
    fs::write(&blocked, b"x").unwrap();
    assert_eq!(managed.set_bots(&[sample_bot("one")]), Save::MemoryOnly);
    assert_eq!(
        managed.session().as_ref().unwrap().bots,
        [sample_bot("one")]
    );
    // `apply_bots` on a failed write: Denied, yet memory and the snapshot carry the list.
    let life = life();
    assert_eq!(
        managed.apply_bots(&life, &[sample_bot("one"), sample_bot("two")]),
        Disposition::Denied
    );
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["bots"].as_array().is_some_and(|b| b.len() == 2)
    })
    .await;
    assert_eq!(snapshot["bots"][1]["id"], "two");
    // A refused list is Denied and changes nothing.
    assert_eq!(
        managed.apply_bots(&life, &[sample_bot("x"), sample_bot("x")]),
        Disposition::Denied
    );
    assert_eq!(managed.session().as_ref().unwrap().bots.len(), 2);
    managed.close_listener();

    // No store: refused, and the snapshot carries no bots.
    let managed = Managed::default();
    managed
        .start(config(dir.path(), &exe, DEFAULT), &extras(), None)
        .unwrap();
    assert_eq!(managed.set_bots(&[sample_bot("one")]), Save::Refused);
    managed.close_listener();
}

// ---- #366 item 1: the reset notice, the last-good copy and Restore ----

const LAST_GOOD: &str = crate::preferences::LAST_GOOD_FILE_NAME;

fn thai_record() -> Record {
    Record {
        language: Some(Language::Th),
        text_size: Some(TextSize::L),
        bots: vec![sample_bot("one")],
        ..Record::default()
    }
}

/// An unreadable `preferences.json` next to a decodable last-good copy.
fn unreadable_with_last_good(prefs: &Path) {
    fs::create_dir_all(prefs).unwrap();
    fs::write(prefs.join(FILE_NAME), b"not json").unwrap();
    PreferencesStore::in_dir(prefs)
        .save_last_good(&thai_record())
        .unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn a_clean_start_writes_the_last_good_copy_and_has_no_notice() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    fs::create_dir_all(&prefs).unwrap();
    PreferencesStore::in_dir(&prefs)
        .save(&thai_record())
        .unwrap();
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(managed.reset_notice(), None);
    let copy = PreferencesStore::in_dir(&prefs).load_last_good();
    assert_eq!(copy, Ok(Some(thai_record())));
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn an_unreadable_file_with_a_last_good_copy_is_restorable_and_keeps_the_bad_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(managed.reset_notice(), Some(ResetNotice::Restorable));
    assert_eq!(shown["language"], Value::Null);
    assert_eq!(
        fs::read(prefs.join(crate::preferences::BAD_FILE_NAME)).unwrap(),
        b"not json"
    );
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_missing_or_corrupt_last_good_copy_means_no_copy() {
    for corrupt in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let prefs = dir.path().join("config");
        fs::create_dir_all(&prefs).unwrap();
        fs::write(prefs.join(FILE_NAME), b"not json").unwrap();
        if corrupt {
            fs::write(prefs.join(LAST_GOOD), b"also not json").unwrap();
        }
        let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
        assert_eq!(
            managed.reset_notice(),
            Some(ResetNotice::NoCopy),
            "{corrupt}"
        );
        assert_eq!(managed.restore_last_good(), Restore::Failed, "{corrupt}");
        managed.close_listener();
    }
}

#[tokio::test(flavor = "current_thread")]
async fn saves_leave_the_last_good_copy_alone_until_the_notice_is_resolved() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    let before = fs::read(prefs.join(LAST_GOOD)).unwrap();
    assert_eq!(
        managed.set_preferences(Some(Language::Ja), None, None, None, None, None),
        Save::Written
    );
    assert_eq!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    // Dismiss unfreezes: the next save refreshes the copy.
    managed.dismiss_reset_notice();
    assert_eq!(managed.reset_notice(), None);
    assert_eq!(
        managed.set_preferences(Some(Language::Ja), None, None, None, None, None),
        Save::Written
    );
    assert_ne!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    assert_eq!(managed.restore_last_good(), Restore::Failed);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn restore_brings_back_the_settings_and_bots_and_writes_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, mut socket, _) = first_preferences(dir.path(), &prefs).await;
    let (outcome, view) = managed.restore_with_view();
    assert_eq!(outcome, Restore::Done);
    // The reply carries exactly what the snapshot will: the closed fields and the bots.
    let view = serde_json::to_value(view.unwrap()).unwrap();
    assert_eq!(view["preferences"]["language"], "th");
    assert_eq!(view["preferences"]["text_size"], "l");
    assert!(view["preferences"]["theme"].is_null());
    assert_eq!(view["bots"].as_array().map(Vec::len), Some(1));
    assert_eq!(managed.reset_notice(), None);
    managed.publish(&life());
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["language"] == "th"
    })
    .await;
    assert_eq!(snapshot["preferences"]["text_size"], "l");
    assert_eq!(snapshot["bots"].as_array().map(Vec::len), Some(1));
    let now = saved(&prefs);
    assert_eq!(now["language"], "th");
    assert_eq!(now["bots"].as_array().map(Vec::len), Some(1));
    assert_eq!(
        fs::read(prefs.join(crate::preferences::BAD_FILE_NAME)).unwrap(),
        b"not json"
    );
    // A second Restore has nothing to do.
    assert_eq!(managed.restore_last_good(), Restore::Failed);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_last_good_copy_that_breaks_after_launch_turns_the_notice_into_no_copy() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    fs::write(prefs.join(LAST_GOOD), b"broken").unwrap();
    assert_eq!(managed.restore_last_good(), Restore::Failed);
    assert_eq!(managed.reset_notice(), Some(ResetNotice::NoCopy));
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn an_unreadable_file_that_cannot_be_kept_gives_the_not_saved_notice() {
    let dir = tempfile::tempdir().unwrap();
    let taken = dir.path().join("taken");
    fs::create_dir_all(taken.join(FILE_NAME)).unwrap();
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&taken)),
        )
        .unwrap();
    assert_eq!(managed.reset_notice(), Some(ResetNotice::NotSaved));
    assert_eq!(managed.restore_last_good(), Restore::Failed);
    managed.close_listener();
}

// ---- #366 fix round: recovery survives a restart, Dismiss resolves, Restore vs setters ----

const RECOVERY: &str = crate::preferences::RECOVERY_FILE_NAME;

#[tokio::test(flavor = "current_thread")]
async fn a_clean_launch_after_a_reset_still_restores_the_pre_reset_record() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    assert!(prefs.join(RECOVERY).is_file());
    let before = fs::read(prefs.join(LAST_GOOD)).unwrap();
    // The person changes a setting in the reset session, then quits.
    assert_eq!(
        managed.set_preferences(Some(Language::Ja), None, None, None, None, None),
        Save::Written
    );
    managed.close_listener();
    // A relaunch reads a clean file, yet the notice is still pending and the copy is untouched.
    let (again, _, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["language"], "ja");
    assert_eq!(again.reset_notice(), Some(ResetNotice::Restorable));
    assert_eq!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    assert_eq!(
        again.set_preferences(Some(Language::Ja), None, None, None, None, None),
        Save::Written
    );
    assert_eq!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    assert_eq!(again.restore_last_good(), Restore::Done);
    assert_eq!(saved(&prefs)["language"], "th");
    assert!(!prefs.join(RECOVERY).exists());
    again.close_listener();
    // Resolved: the next launch has no notice.
    let (third, _, _) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(third.reset_notice(), None);
    third.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn dismiss_saves_the_defaults_and_clears_the_marker_so_the_notice_stays_gone() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    managed.dismiss_reset_notice();
    assert_eq!(managed.reset_notice(), None);
    assert!(!prefs.join(RECOVERY).exists());
    assert_eq!(saved(&prefs)["language"], Value::Null);
    assert_eq!(
        fs::read(prefs.join(crate::preferences::BAD_FILE_NAME)).unwrap(),
        b"not json"
    );
    managed.close_listener();
    let (again, _, _) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(again.reset_notice(), None);
    again.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_restore_that_cannot_write_keeps_the_copy_protected_until_a_save_lands() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    let before = fs::read(prefs.join(LAST_GOOD)).unwrap();
    // No staging file can be created: the write fails, memory still takes the restored values.
    fs::set_permissions(&prefs, fs::Permissions::from_mode(0o500)).unwrap();
    let outcome = managed.restore_last_good();
    fs::set_permissions(&prefs, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(outcome, Restore::MemoryOnly);
    assert_eq!(managed.reset_notice(), None);
    assert!(prefs.join(RECOVERY).is_file());
    assert_eq!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    // The next successful save puts the restored record on disk and resolves the recovery.
    assert_eq!(
        managed.set_preferences(Some(Language::Th), None, None, None, None, None),
        Save::Written
    );
    assert!(!prefs.join(RECOVERY).exists());
    assert_eq!(saved(&prefs)["language"], "th");
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_full_write_that_overlaps_a_restore_is_ignored_and_the_restored_values_stay() {
    use std::sync::{Arc, mpsc};
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    let managed = Arc::new(managed);
    let (done_tx, done_rx) = mpsc::channel::<(Save, Save)>();
    let inside = managed.clone();
    // Restore has read the copy and holds the lock: a stale full write (and a bots write) arrives now.
    *managed.restore_pause.lock().unwrap() = Some(Box::new(move || {
        let stale = inside.set_preferences(Some(Language::Ja), None, None, None, None, None);
        let bots = inside.set_bots(&[]);
        done_tx.send((stale, bots)).unwrap();
    }));
    assert_eq!(managed.restore_last_good(), Restore::Done);
    assert_eq!(done_rx.recv().unwrap(), (Save::Refused, Save::Refused));
    let now = saved(&prefs);
    assert_eq!(now["language"], "th");
    assert_eq!(now["bots"].as_array().map(Vec::len), Some(1));
    // Once the Restore has ended, a write built from the restored state lands as usual.
    assert_eq!(
        managed.set_preferences(Some(Language::Ja), None, None, None, None, None),
        Save::Written
    );
    assert_eq!(saved(&prefs)["language"], "ja");
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_write_that_waited_behind_a_restore_is_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    // A setter that passed the entry check, then found the lock held by a Restore that started after.
    let seen = managed.restore_clear();
    assert!(seen.is_some());
    assert_eq!(managed.restore_last_good(), Restore::Done);
    assert!(managed.stale_write(seen));
    assert_eq!(saved(&prefs)["language"], "th");
    managed.close_listener();
}

// ---- #366 fix round 2: primary writes while pending, durable marker, thaw and Dismiss failures ----

/// Puts a directory where the marker file was: it cannot be removed as a file, nor replaced by a rename.
fn block_marker(prefs: &Path) {
    let _ = fs::remove_file(prefs.join(RECOVERY));
    fs::create_dir_all(prefs.join(RECOVERY)).unwrap();
}

fn unblock_marker(prefs: &Path) {
    fs::remove_dir(prefs.join(RECOVERY)).unwrap();
}

#[tokio::test(flavor = "current_thread")]
async fn edits_while_the_notice_shows_reach_the_file_and_leave_the_copy_restorable() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    let before = fs::read(prefs.join(LAST_GOOD)).unwrap();
    assert_eq!(
        managed.set_preferences(None, None, None, Some(Theme::Light), None, None),
        Save::Written
    );
    // The primary file is valid JSON with the new choice; the pre-reset copy is untouched.
    assert_eq!(saved(&prefs)["theme"], "light");
    assert_eq!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    assert_eq!(managed.reset_notice(), Some(ResetNotice::Restorable));
    assert_eq!(managed.restore_last_good(), Restore::Done);
    assert_eq!(saved(&prefs)["language"], "th");
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn without_a_durable_marker_restore_is_not_offered_and_the_copy_stays_frozen_all_session() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let before = fs::read(prefs.join(LAST_GOOD)).unwrap();
    block_marker(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    // The copy exists but cannot be protected: the notice says so (not "no copy"), Restore is not offered.
    assert_eq!(managed.reset_notice(), Some(ResetNotice::Unprotected));
    assert_eq!(managed.restore_last_good(), Restore::Failed);
    // Saves reach the primary file, never the copy.
    assert_eq!(
        managed.set_preferences(Some(Language::Ja), None, None, None, None, None),
        Save::Written
    );
    assert_eq!(saved(&prefs)["language"], "ja");
    assert_eq!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    // Dismiss ends the notice, and the copy is still not overwritten in this session.
    assert_eq!(managed.dismiss_reset_notice(), Dismiss::Done);
    assert_eq!(managed.reset_notice(), None);
    assert_eq!(
        managed.set_preferences(Some(Language::En), None, None, None, None, None),
        Save::Written
    );
    assert_eq!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn dismiss_fails_visibly_when_the_marker_cannot_be_removed_and_works_when_retried() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    let before = fs::read(prefs.join(LAST_GOOD)).unwrap();
    block_marker(&prefs);
    assert_eq!(managed.dismiss_reset_notice(), Dismiss::Failed);
    assert_eq!(managed.reset_notice(), Some(ResetNotice::Restorable));
    // Still frozen, and a later ordinary save does not resolve it behind the person's back.
    assert_eq!(
        managed.set_preferences(Some(Language::Ja), None, None, None, None, None),
        Save::Written
    );
    assert_eq!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    assert_eq!(managed.reset_notice(), Some(ResetNotice::Restorable));
    unblock_marker(&prefs);
    fs::write(prefs.join(RECOVERY), b"pending\n").unwrap();
    assert_eq!(managed.dismiss_reset_notice(), Dismiss::Done);
    assert_eq!(managed.reset_notice(), None);
    assert!(!prefs.join(RECOVERY).exists());
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn dismiss_fails_visibly_when_the_write_fails() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    fs::set_permissions(&prefs, fs::Permissions::from_mode(0o500)).unwrap();
    let outcome = managed.dismiss_reset_notice();
    fs::set_permissions(&prefs, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(outcome, Dismiss::Failed);
    assert_eq!(managed.reset_notice(), Some(ResetNotice::Restorable));
    assert!(prefs.join(RECOVERY).is_file());
    assert_eq!(managed.dismiss_reset_notice(), Dismiss::Done);
    assert!(!prefs.join(RECOVERY).exists());
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_restore_whose_marker_cannot_be_removed_stays_frozen_until_a_later_save_removes_it() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    unreadable_with_last_good(&prefs);
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    let before = fs::read(prefs.join(LAST_GOOD)).unwrap();
    block_marker(&prefs);
    assert_eq!(managed.restore_last_good(), Restore::Done);
    assert_eq!(saved(&prefs)["language"], "th");
    assert_eq!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    unblock_marker(&prefs);
    fs::write(prefs.join(RECOVERY), b"pending\n").unwrap();
    assert_eq!(
        managed.set_preferences(Some(Language::Ja), None, None, None, None, None),
        Save::Written
    );
    assert!(!prefs.join(RECOVERY).exists());
    assert_ne!(fs::read(prefs.join(LAST_GOOD)).unwrap(), before);
    managed.close_listener();
}
