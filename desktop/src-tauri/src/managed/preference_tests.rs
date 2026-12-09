//! Remembered choices in the managed session (plan item 3, D2/D3): restoring a record against the
//! catalog, the snapshot `preferences`, the `apply` path and the launch task's argv. Platform-aware:
//! Safety is remembered only where `SANDBOX_CHOICE` (macOS).
use super::model_tests::{LIMIT, config, life, manage, receive};
use super::*;
use crate::preferences::FILE_NAME;
use futures_util::SinkExt;
use serde_json::{Value, json};
use std::{fs, os::unix::fs::PermissionsExt, path::Path, time::Duration};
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
printf '%s\n' '{{"type":"process_start","seq":0,"version":"1.49.1"}}'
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
        recent_folders: vec!["~/gone".into(), "~/shop".into()],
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
        json!({"version":1,"language":"th","sandbox":sandbox,"model":null,
            "recent_folders":[launch, "/no/such/folder/anywhere", "~/shop"]})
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
        json!({"language":"th","sandbox":sandbox,"model":null,"model_reset":true,"first_run":false})
    );
    assert_eq!(
        snapshot["recent_folders"],
        json!([launch, "/no/such/folder/anywhere", "~/shop"])
    );
    assert_eq!(snapshot["sandbox_choice"], SANDBOX_CHOICE);
    // A save that leaves the model at the default keeps the note; picking a model clears it (D4).
    let catalog = catalog();
    assert_eq!(
        managed.apply_preferences(&life, Some(Language::En), None, None),
        Disposition::Accepted
    );
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["language"] == "en"
    })
    .await;
    assert_eq!(snapshot["preferences"]["model_reset"], true);
    assert_eq!(
        managed.apply_preferences(&life, Some(Language::En), None, catalog.get(OTHER)),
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
    assert_eq!(
        managed.set_preferences(Some(Language::Th), None, None),
        Save::Refused
    );
    let command = json!({"type":"preferences","request":"0000000000000001",
        "language":"th","sandbox":null,"model":null});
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
async fn a_preferences_command_is_saved_and_published() {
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
    // No file yet, and none written by a start with nothing to fix.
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
        json!({"language":null,"sandbox":null,"model":null,"model_reset":false,"first_run":false})
    );
    let sandbox = SANDBOX_CHOICE.then_some("read-only");
    let command = json!({"type":"preferences","request":"0000000000000009",
        "language":"th","sandbox":sandbox,"model":OTHER});
    socket
        .send(Message::text(command.to_string()))
        .await
        .unwrap();
    let dispatch = timeout(LIMIT, async {
        loop {
            if managed.has_queued() == Some(true) {
                break managed.take_command().unwrap();
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let TaskCommand::Preferences {
        language,
        sandbox: chosen,
        model,
        ..
    } = dispatch.command()
    else {
        panic!("preferences expected")
    };
    let disposition = managed.apply_preferences(&life, *language, *chosen, model.as_ref());
    assert_eq!(disposition, Disposition::Accepted);
    assert!(dispatch.complete(disposition));
    let result = receive(&mut socket, |v| v["type"] == "result").await;
    assert_eq!(
        result,
        json!({"type":"result","operation":"preferences","id":"0000000000000009",
            "disposition":"accepted"})
    );
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["language"] == "th"
    })
    .await;
    assert_eq!(
        snapshot["preferences"],
        json!({"language":"th","sandbox":sandbox,"model":OTHER,"model_reset":false,"first_run":false})
    );
    let launch = chela_bridge::folder::resolve(dir.path().join("work").to_str().unwrap())
        .unwrap()
        .display()
        .to_owned();
    assert_eq!(
        saved(&prefs),
        json!({"version":1,"language":"th","sandbox":sandbox,"model":OTHER,
            "recent_folders":[launch]})
    );
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn apply_rechecks_and_a_failed_write_keeps_memory_but_is_denied() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, _) = fixture(dir.path());
    // The config folder's place is taken by a file: every save fails.
    let blocked = dir.path().join("blocked");
    fs::write(&blocked, b"x").unwrap();
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&blocked)),
        )
        .unwrap();
    let life = life();
    let catalog = catalog();
    let other = catalog.get(OTHER).unwrap();
    // A model from another catalog fails the re-check: nothing changes.
    let foreign = Catalog::new("glm-6", &[]).unwrap();
    assert_eq!(
        managed.apply_preferences(&life, None, None, foreign.default_model()),
        Disposition::Denied
    );
    assert_eq!(managed.launch_start(), TaskStart::default());
    // Safety where there is no choice fails the re-check too.
    if !SANDBOX_CHOICE {
        assert_eq!(
            managed.set_preferences(None, Some(SafetyPreference::ReadOnly), None),
            Save::Refused
        );
    }
    // A valid change whose write fails: denied, but memory (and the launch options) keep it.
    let sandbox = SANDBOX_CHOICE.then_some(SafetyPreference::ReadOnly);
    assert_eq!(
        managed.set_preferences(Some(Language::Th), sandbox, Some(other)),
        Save::MemoryOnly
    );
    assert_eq!(
        managed.apply_preferences(&life, Some(Language::Th), sandbox, Some(other)),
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
    // The default model is stored as null.
    assert_eq!(
        managed.set_preferences(None, None, catalog.default_model()),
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
