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

/// The current revisions, read as a caller that just received a snapshot would hold them.
fn pbase(managed: &Managed) -> Revision {
    managed.revisions().0
}

fn bbase(managed: &Managed) -> Revision {
    managed.revisions().1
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
        sidebar_collapsed: None,
        recent_folders: vec!["~/gone".into(), "~/shop".into()],
        bots: vec![],
        added_models: vec![],
        ask_commands: None,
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
        json!({"version":1,"language":"th","sandbox":sandbox,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,
            "recent_folders":[launch, "/no/such/folder/anywhere", "~/shop"],"bots":[],"added_models":[]})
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
        json!({"language":"th","sandbox":sandbox,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"model_reset":true,"first_run":false})
    );
    assert_eq!(
        snapshot["recent_folders"],
        json!([launch, "/no/such/folder/anywhere", "~/shop"])
    );
    assert_eq!(snapshot["sandbox_choice"], SANDBOX_CHOICE);
    // A save that leaves the model at the default keeps the note; picking a model clears it (D4).
    let catalog = catalog();
    assert_eq!(
        managed.apply_preferences(
            &life,
            pbase(&managed),
            Some(Language::En),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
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
            pbase(&managed),
            Some(Language::En),
            None,
            catalog.get(OTHER),
            None,
            None,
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
        managed.set_preferences(
            pbase(&managed),
            Some(Language::Th),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Save::Refused
    );
    let command = json!({"type":"preferences","request":"0000000000000001",
        "base":"0000000000000001","language":"th","sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null});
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
        json!({"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"model_reset":false,"first_run":true})
    );
    let sandbox = SANDBOX_CHOICE.then_some("read-only");
    let command = json!({"type":"preferences","request":"0000000000000009",
        "base":first["preferences_revision"],"language":tag,"sandbox":sandbox,"model":OTHER,"theme":"light","text_size":"l","notifications":true,"sidebar_collapsed":true});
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
        base,
        language,
        sandbox: chosen,
        model,
        theme,
        text_size,
        notifications,
        sidebar_collapsed,
        ..
    } = dispatch.command()
    else {
        panic!("preferences expected")
    };
    let disposition = managed.apply_preferences(
        &life,
        *base,
        *language,
        *chosen,
        model.as_ref(),
        *theme,
        *text_size,
        *notifications,
        *sidebar_collapsed,
        None,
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
        json!({"language":tag,"sandbox":sandbox,"model":OTHER,"theme":"light","text_size":"l","notifications":true,"sidebar_collapsed":true,"model_reset":false,"first_run":false})
    );
    let launch = chela_bridge::folder::resolve(dir.path().join("work").to_str().unwrap())
        .unwrap()
        .display()
        .to_owned();
    assert_eq!(
        saved(&prefs),
        json!({"version":1,"language":tag,"sandbox":sandbox,"model":OTHER,"theme":"light","text_size":"l","notifications":true,"sidebar_collapsed":true,
            "recent_folders":[launch],"bots":[],"added_models":[]})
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
async fn apply_rechecks_and_a_failed_write_changes_nothing_and_is_denied() {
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
        managed.apply_preferences(
            &life,
            pbase(&managed),
            None,
            None,
            foreign.default_model(),
            None,
            None,
            None,
            None,
            None
        ),
        Disposition::Denied
    );
    assert_eq!(managed.launch_start(), TaskStart::default());
    // Safety where there is no choice fails the re-check too.
    if !SANDBOX_CHOICE {
        assert_eq!(
            managed.set_preferences(
                pbase(&managed),
                None,
                Some(SafetyPreference::ReadOnly),
                None,
                None,
                None,
                None,
                None,
                None
            ),
            Save::Refused
        );
    }
    // A valid change whose write fails: denied, and nothing changes: memory, revision, launch
    // options and snapshot all keep the saved values (#395).
    let sandbox = SANDBOX_CHOICE.then_some(SafetyPreference::ReadOnly);
    let before = managed.session().as_ref().unwrap().preferences.clone();
    let revisions = managed.revisions();
    assert_eq!(
        managed.set_preferences(
            pbase(&managed),
            Some(Language::Th),
            sandbox,
            Some(other),
            Some(Theme::Light),
            Some(TextSize::L),
            Some(false),
            None,
            None
        ),
        Save::Refused
    );
    assert_eq!(managed.session().as_ref().unwrap().preferences, before);
    assert_eq!(managed.revisions(), revisions);
    assert_eq!(
        managed.apply_preferences(
            &life,
            pbase(&managed),
            Some(Language::Th),
            sandbox,
            Some(other),
            Some(Theme::Light),
            Some(TextSize::L),
            Some(false),
            None,
            None
        ),
        Disposition::Denied
    );
    assert_eq!(managed.revisions(), revisions);
    assert_eq!(managed.launch_start(), TaskStart::default());
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("preferences").is_some()
    })
    .await;
    assert_eq!(snapshot["preferences"]["language"], Value::Null);
    assert_eq!(snapshot["preferences"]["model"], Value::Null);
    assert_eq!(snapshot["preferences"]["theme"], Value::Null);
    assert_eq!(snapshot["preferences"]["text_size"], Value::Null);
    assert_eq!(snapshot["preferences"]["notifications"], Value::Null);
    assert!(!managed.notifications_on());
    assert_eq!(managed.appearance(), (None, None));
    // The default model is refused the same way.
    assert_eq!(
        managed.set_preferences(
            pbase(&managed),
            None,
            None,
            catalog.default_model(),
            None,
            None,
            None,
            None,
            None
        ),
        Save::Refused
    );
    assert_eq!(managed.revisions(), revisions);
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
    let (managed, socket, snapshot) = first_frame(dir, prefs).await;
    (managed, socket, snapshot["preferences"].clone())
}

/// [`first_preferences`] with the whole snapshot frame (revisions included).
async fn first_frame(dir: &Path, prefs: &Path) -> (Managed, Socket, Value) {
    first_frame_seeded(dir, prefs, None).await
}

/// [`first_frame`] after the Setup window carried `seed` in memory (#430 D).
async fn first_frame_seeded(
    dir: &Path,
    prefs: &Path,
    seed: Option<Language>,
) -> (Managed, Socket, Value) {
    let (exe, _) = fixture(dir);
    let managed = Managed::default();
    managed.carry_language(seed);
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
    (managed, socket, snapshot)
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
        managed.set_preferences(
            pbase(&managed),
            Some(Language::Th),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Save::Refused
    );
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("one")]),
        Save::Refused
    );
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
            managed.set_preferences(
                pbase(&managed),
                Some(Language::Th),
                None,
                None,
                None,
                None,
                None,
                None,
                None
            ),
            Save::Written,
            "{name}"
        );
        assert_eq!(
            managed.set_bots(bbase(&managed), &[sample_bot("one")]),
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
        managed.apply_preferences(
            &life,
            pbase(&managed),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Disposition::Accepted
    );
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["first_run"] == false
    })
    .await;
    assert_eq!(
        snapshot["preferences"],
        json!({"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,"model_reset":false,"first_run":false})
    );
    let launch = chela_bridge::folder::resolve(dir.path().join("work").to_str().unwrap())
        .unwrap()
        .display()
        .to_owned();
    assert_eq!(
        saved(&prefs),
        json!({"version":1,"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,
            "recent_folders":[launch],"bots":[],"added_models":[]})
    );
    managed.close_listener();

    // With a file present, the same values are written again (the unknown key is dropped by the
    // rewrite, which shows the write happened), and the first run stays over.
    write(
        &prefs,
        json!({"version":1,"language":"th","sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,
            "recent_folders":[launch],"extra":true}),
    );
    let (managed, _, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["first_run"], false);
    assert_eq!(
        managed.set_preferences(
            pbase(&managed),
            Some(Language::Th),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Save::Written
    );
    assert_eq!(
        saved(&prefs),
        json!({"version":1,"language":"th","sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null,
            "recent_folders":[launch],"bots":[],"added_models":[]})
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
        managed.apply_preferences(
            &life,
            pbase(&managed),
            None,
            None,
            foreign.default_model(),
            None,
            None,
            None,
            None,
            None
        ),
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

/// A save whose write fails is denied and changes nothing (#395): the first run is still on in
/// the snapshot (the file is still missing), and the next launch asks again.
#[tokio::test(flavor = "current_thread")]
async fn a_failed_write_changes_nothing_and_keeps_the_first_run() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(shown["first_run"], true);
    // A file in place of the config folder: every save fails, even as root.
    fs::write(&prefs, b"").unwrap();
    let life = life();
    let revisions = managed.revisions();
    assert_eq!(
        managed.apply_preferences(
            &life,
            pbase(&managed),
            Some(Language::Th),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Disposition::Denied
    );
    assert_eq!(managed.revisions(), revisions);
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("preferences").is_some()
    })
    .await;
    assert_eq!(snapshot["preferences"]["language"], Value::Null);
    assert_eq!(snapshot["preferences"]["first_run"], true);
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
    let command = json!({"type":"bots","request":"000000000000000b",
        "base":first["bots_revision"],"bots":[bot]});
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
    let TaskCommand::Bots { base, bots, .. } = dispatch.command() else {
        panic!("bots expected")
    };
    let disposition = managed.apply_bots(&life, *base, bots);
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
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("one")]),
        Save::Written
    );
    assert_eq!(
        managed.set_preferences(
            pbase(&managed),
            Some(Language::Th),
            None,
            None,
            Some(Theme::Light),
            None,
            None,
            None,
            None
        ),
        Save::Written
    );
    assert_eq!(saved(&prefs)["bots"][0]["id"], "one");
    assert_eq!(saved(&prefs)["theme"], "light");
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("one"), sample_bot("two")]),
        Save::Written
    );
    assert_eq!(saved(&prefs)["language"], "th");
    assert_eq!(saved(&prefs)["theme"], "light");
    assert_eq!(saved(&prefs)["bots"].as_array().unwrap().len(), 2);
    managed.close_listener();
}

/// B1 (desktop side): the session re-checks the list; one bad entry, a repeated id, too many bots
/// or no store refuses the whole list and the stored one is unchanged. A failed write changes nothing (#392).
#[tokio::test(flavor = "current_thread")]
async fn set_bots_refuses_a_bad_list_whole_and_a_failed_write_changes_nothing() {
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
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("one")]),
        Save::Written
    );
    let mut bad = sample_bot("two");
    bad.emoji = "😀".into();
    let seven: Vec<Bot> = (0..7).map(|i| sample_bot(&format!("b{i}"))).collect();
    for list in [
        vec![sample_bot("one"), bad],
        vec![sample_bot("x"), sample_bot("x")],
        seven,
    ] {
        assert_eq!(managed.set_bots(bbase(&managed), &list), Save::Refused);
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
    let before = managed.revisions();
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("one")]),
        Save::Refused
    );
    // A failed write changes nothing (#392): memory and the revision are what they were.
    assert!(managed.session().as_ref().unwrap().bots.is_empty());
    assert_eq!(managed.revisions(), before);
    // `apply_bots` on a failed write: Denied, and the snapshot carries no bots.
    let life = life();
    assert_eq!(
        managed.apply_bots(
            &life,
            bbase(&managed),
            &[sample_bot("one"), sample_bot("two")]
        ),
        Disposition::Denied
    );
    assert_eq!(managed.revisions(), before);
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| v["type"] == "snapshot").await;
    assert!(snapshot["bots"].as_array().is_none_or(|b| b.is_empty()));
    assert!(blocked.is_file());
    // A refused list is Denied and changes nothing.
    assert_eq!(
        managed.apply_bots(&life, bbase(&managed), &[sample_bot("x"), sample_bot("x")]),
        Disposition::Denied
    );
    assert!(managed.session().as_ref().unwrap().bots.is_empty());
    assert_eq!(managed.revisions(), before);
    managed.close_listener();

    // No store: refused, and the snapshot carries no bots.
    let managed = Managed::default();
    managed
        .start(config(dir.path(), &exe, DEFAULT), &extras(), None)
        .unwrap();
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("one")]),
        Save::Refused
    );
    managed.close_listener();
}

/// #392 / #390: a failed bots write after a good one keeps the saved list, leaves preferences and
/// recents alone, and the same call (same base) lands once the disk is back.
#[tokio::test(flavor = "current_thread")]
async fn a_failed_bots_write_after_a_good_one_keeps_the_saved_list_and_a_retry_lands() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    write(
        &prefs,
        json!({"version": 1, "language": "th", "theme": "light"}),
    );
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&prefs)),
        )
        .unwrap();
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("one")]),
        Save::Written
    );
    let file_before = fs::read(prefs.join(FILE_NAME)).unwrap();
    let revisions = managed.revisions();
    let (preferences, recent) = {
        let session = managed.session();
        let session = session.as_ref().unwrap();
        (session.preferences.clone(), session.recent.clone())
    };
    // Block: move the saved file's directory away and put a file in its place.
    let parked = dir.path().join("parked");
    fs::rename(&prefs, &parked).unwrap();
    fs::write(&prefs, b"x").unwrap();
    let base = bbase(&managed);
    let both = [sample_bot("one"), sample_bot("two")];
    assert_eq!(managed.set_bots(base, &both), Save::Refused);
    {
        let session = managed.session();
        let session = session.as_ref().unwrap();
        assert_eq!(session.bots, [sample_bot("one")]);
        assert_eq!(session.preferences, preferences);
        assert_eq!(session.recent, recent);
    }
    assert_eq!(managed.revisions(), revisions);
    // Unblock: the same call with the same base lands.
    fs::remove_file(&prefs).unwrap();
    fs::rename(&parked, &prefs).unwrap();
    assert_eq!(fs::read(prefs.join(FILE_NAME)).unwrap(), file_before);
    assert_eq!(managed.set_bots(base, &both), Save::Written);
    assert_eq!(managed.revisions().1.value(), revisions.1.value() + 1);
    assert_eq!(saved(&prefs)["bots"].as_array().unwrap().len(), 2);
    assert_eq!(saved(&prefs)["language"], "th");
    managed.close_listener();
}

/// #392 (review S1): a failed `apply_bots` publishes nothing. Memory is moved ahead of the last published
/// snapshot on purpose (a good `set_bots` with no publish), so a publish by the failed call would show.
#[tokio::test(flavor = "current_thread")]
async fn a_failed_apply_bots_leaves_the_published_snapshot_unchanged() {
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
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("one")]),
        Save::Written
    );
    managed.publish(&life); // published: one bot
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("one"), sample_bot("two")]),
        Save::Written
    ); // memory: two bots, not published
    let parked = dir.path().join("parked");
    fs::rename(&prefs, &parked).unwrap();
    fs::write(&prefs, b"x").unwrap();
    let revisions = managed.revisions();
    assert_eq!(
        managed.apply_bots(
            &life,
            bbase(&managed),
            &[sample_bot("one"), sample_bot("two"), sample_bot("three")]
        ),
        Disposition::Denied
    );
    assert_eq!(managed.revisions(), revisions);
    // A new connection reads what is published now, with no explicit publish after the failed call.
    let mut socket = manage(&managed).await;
    let snapshot = receive(&mut socket, |v| v["type"] == "snapshot").await;
    assert_eq!(snapshot["bots"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["bots"][0]["id"], "one");
    managed.close_listener();
}

// ---- #366 item 1: the reset notice (notice only, no Restore) ----

fn names(dir: &Path) -> Vec<String> {
    let mut found: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    found.sort();
    found
}

#[tokio::test(flavor = "current_thread")]
async fn a_readable_or_missing_file_has_no_notice_and_adds_no_files() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    write(&prefs, json!({"version": 1, "language": "th"}));
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(managed.reset_notice(), None);
    assert_eq!(names(&prefs), [FILE_NAME]);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn an_unreadable_file_gives_the_reset_notice_and_keeps_only_the_bad_copy() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    fs::create_dir_all(&prefs).unwrap();
    fs::write(prefs.join(FILE_NAME), b"not json").unwrap();
    let (managed, _, shown) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(managed.reset_notice(), Some(ResetNotice::Reset));
    assert_eq!(shown["language"], Value::Null);
    assert_eq!(
        fs::read(prefs.join(crate::preferences::BAD_FILE_NAME)).unwrap(),
        b"not json"
    );
    // A save or a Dismiss adds nothing but the record itself.
    assert_eq!(managed.dismiss_reset_notice(), Dismiss::Done);
    assert_eq!(managed.reset_notice(), None);
    assert_eq!(
        names(&prefs),
        [FILE_NAME, crate::preferences::BAD_FILE_NAME]
    );
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn dismiss_saves_the_defaults_so_the_notice_stays_gone_next_launch() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    fs::create_dir_all(&prefs).unwrap();
    fs::write(prefs.join(FILE_NAME), b"not json").unwrap();
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(managed.dismiss_reset_notice(), Dismiss::Done);
    managed.close_listener();
    let (again, _, _) = first_preferences(dir.path(), &prefs).await;
    assert_eq!(again.reset_notice(), None);
    again.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn dismiss_keeps_the_notice_when_the_write_fails() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    fs::create_dir_all(&prefs).unwrap();
    fs::write(prefs.join(FILE_NAME), b"not json").unwrap();
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    // A directory where the file belongs: the rename cannot replace it.
    fs::remove_file(prefs.join(FILE_NAME)).unwrap();
    fs::create_dir(prefs.join(FILE_NAME)).unwrap();
    fs::write(prefs.join(FILE_NAME).join("x"), b"x").unwrap();
    assert_eq!(managed.dismiss_reset_notice(), Dismiss::Failed);
    assert_eq!(managed.reset_notice(), Some(ResetNotice::Reset));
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
    // No store: nothing can be saved, so Dismiss fails and the notice stays (it would return next launch).
    assert_eq!(managed.dismiss_reset_notice(), Dismiss::Failed);
    assert_eq!(managed.reset_notice(), Some(ResetNotice::NotSaved));
    managed.close_listener();
}

// ---- #369 PR 1: the revision fence ----

fn preferences_command(request: &str, base: &Value, language: &str) -> Value {
    json!({"type":"preferences","request":request,"base":base,"language":language,"sandbox":null,
        "model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null})
}

fn bots_command(request: &str, base: &Value, ids: &[&str]) -> Value {
    let bots: Vec<Value> = ids
        .iter()
        .map(|id| json!({"id":id,"name":"Accounting bot","emoji":"🧾","folder":"~/Accounts","model":null}))
        .collect();
    json!({"type":"bots","request":request,"base":base,"bots":bots})
}

/// Sends `command` twice over the real `/manage` socket: the `busy` reply proves the first one
/// reached the bridge's mailbox and is queued there (no sleep as a barrier).
async fn queue(socket: &mut Socket, command: &Value) {
    for _ in 0..2 {
        socket
            .send(Message::text(command.to_string()))
            .await
            .unwrap();
    }
    let busy = receive(socket, |v| v["type"] == "rejected").await;
    assert_eq!(busy["reason"], "busy");
}

/// Claims the queued command on the acting thread's path and applies it exactly as `run.rs` does
/// (its own `base`), completing the receipt. Returns what the host answered.
fn dispatch(managed: &Managed, life: &Life<Startup, TaskDriver, ChildObservation>) -> Disposition {
    let work = managed.take_command().expect("a queued command");
    let disposition = match work.command() {
        command @ TaskCommand::Preferences { .. } => {
            managed.apply_preferences_command(life, command)
        }
        TaskCommand::Bots { base, bots, .. } => managed.apply_bots(life, *base, bots),
        _ => panic!("a preferences or bots command expected"),
    };
    assert!(work.complete(disposition));
    disposition
}

fn language(managed: &Managed) -> Option<Language> {
    managed.session().as_ref().unwrap().preferences.language
}

/// T-H1 (A1, A5): a full `preferences` write queued in the real bridge mailbox before another
/// change of the same values, and dispatched after it, is refused `stale` and changes nothing:
/// memory, the file and the snapshot keep what the other change wrote. (The Restore of PR 3 is
/// one more such change; the fence does not care which.)
#[tokio::test(flavor = "current_thread")]
async fn a_preferences_write_queued_in_the_bridge_before_a_change_and_dispatched_after_is_stale() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, first) = first_frame(dir.path(), &prefs).await;
    let life = life();
    let old = first["preferences_revision"].clone();
    queue(
        &mut socket,
        &preferences_command("0000000000000001", &old, "th"),
    )
    .await;
    // Another change lands while the write waits in the mailbox.
    assert_eq!(
        managed.set_preferences(
            pbase(&managed),
            Some(Language::En),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Save::Written
    );
    managed.publish(&life);
    let changed = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["language"] == "en"
    })
    .await;
    let current = changed["preferences_revision"].clone();
    assert_ne!(current, old, "the change moved the revision");
    assert_eq!(dispatch(&managed, &life), Disposition::Stale);
    let result = receive(&mut socket, |v| v["type"] == "result").await;
    assert_eq!(
        result,
        json!({"type":"result","operation":"preferences","id":"0000000000000001","disposition":"stale"})
    );
    // The snapshot after the result shows the other change, with its unmoved revision.
    let after = receive(&mut socket, |v| v["type"] == "snapshot").await;
    assert_eq!(after["preferences"]["language"], "en");
    assert_eq!(after["preferences_revision"], current);
    assert_eq!(language(&managed), Some(Language::En));
    assert_eq!(saved(&prefs)["language"], "en");
    managed.close_listener();
}

/// T-H2 (A2): the same for a `bots` write.
#[tokio::test(flavor = "current_thread")]
async fn a_bots_write_queued_in_the_bridge_before_a_change_and_dispatched_after_is_stale() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, first) = first_frame(dir.path(), &prefs).await;
    let life = life();
    let old = first["bots_revision"].clone();
    queue(
        &mut socket,
        &bots_command("000000000000000b", &old, &["late"]),
    )
    .await;
    assert_eq!(
        managed.set_bots(bbase(&managed), &[sample_bot("kept")]),
        Save::Written
    );
    managed.publish(&life);
    let changed = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["bots"].as_array().is_some_and(|b| !b.is_empty())
    })
    .await;
    let current = changed["bots_revision"].clone();
    assert_ne!(current, old);
    assert_eq!(dispatch(&managed, &life), Disposition::Stale);
    let result = receive(&mut socket, |v| v["type"] == "result").await;
    assert_eq!(
        result,
        json!({"type":"result","operation":"bots","id":"000000000000000b","disposition":"stale"})
    );
    let after = receive(&mut socket, |v| v["type"] == "snapshot").await;
    assert_eq!(after["bots"][0]["id"], "kept");
    assert_eq!(after["bots_revision"], current);
    assert_eq!(saved(&prefs)["bots"][0]["id"], "kept");
    managed.close_listener();
}

/// T-H4' (A6, B19): a write built from an older revision is `stale` and changes nothing; a write
/// whose dispatch came late (after a newer one landed) is the same case. The result frame is
/// followed by a snapshot frame, so the sender can rebuild from the current state.
#[tokio::test(flavor = "current_thread")]
async fn a_write_built_from_an_older_revision_is_stale_and_changes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, first) = first_frame(dir.path(), &prefs).await;
    let life = life();
    let old = first["preferences_revision"].clone();
    queue(
        &mut socket,
        &preferences_command("0000000000000001", &old, "th"),
    )
    .await;
    assert_eq!(dispatch(&managed, &life), Disposition::Accepted);
    receive(&mut socket, |v| v["type"] == "result").await;
    let after = receive(&mut socket, |v| v["type"] == "snapshot").await;
    let current = after["preferences_revision"].clone();
    assert_ne!(current, old);
    let file = saved(&prefs);
    // A second write built from the same (older) snapshot.
    queue(
        &mut socket,
        &preferences_command("0000000000000002", &old, "ja"),
    )
    .await;
    assert_eq!(dispatch(&managed, &life), Disposition::Stale);
    let result = receive(&mut socket, |v| v["type"] == "result").await;
    assert_eq!(result["disposition"], "stale");
    let next = receive(&mut socket, |v| v["type"] == "snapshot").await;
    assert_eq!(next["preferences_revision"], current);
    assert_eq!(next["preferences"]["language"], "th");
    assert_eq!(saved(&prefs), file);
    assert_eq!(language(&managed), Some(Language::Th));
    managed.close_listener();
}

/// T-H4 (A4): a setter that waits for the saving lock compares only after it holds it, so a
/// change that landed meanwhile makes it `stale` (no check-then-lock gap).
#[tokio::test(flavor = "current_thread")]
async fn a_setter_waiting_for_the_saving_lock_compares_after_it_has_the_lock() {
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
    let (signal, contended) = std::sync::mpsc::channel();
    *managed.contended.lock().unwrap() = Some(signal);
    let base = pbase(&managed);
    let holding = managed.lock_saving();
    let outcome = std::thread::scope(|scope| {
        let setter = scope.spawn(|| {
            managed.set_preferences(
                base,
                Some(Language::Th),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
        });
        // The event, not a delay: the setter found the lock held and is about to wait.
        contended
            .recv_timeout(LIMIT)
            .expect("the setter reached the saving lock");
        // Another change lands under the lock the setter is waiting for.
        managed.session().as_mut().unwrap().preferences_revision += 1;
        drop(holding);
        setter.join().unwrap()
    });
    assert_eq!(outcome, Save::Stale);
    assert_eq!(language(&managed), None);
    assert!(!prefs.join(FILE_NAME).exists());
    managed.close_listener();
}

/// T-H5 (A6): a refused write (bad list, model not offered, no store) and a stale one leave both
/// revisions where they were; only a change moves one.
#[tokio::test(flavor = "current_thread")]
async fn refused_and_stale_writes_do_not_bump_the_revision() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    let before = managed.revisions();
    let foreign = Catalog::new("glm-6", &[]).unwrap();
    let bad: Vec<Bot> = vec![sample_bot("x"), sample_bot("x")];
    assert_eq!(
        managed.set_preferences(
            before.0,
            None,
            None,
            foreign.default_model(),
            None,
            None,
            None,
            None,
            None
        ),
        Save::Refused
    );
    assert_eq!(managed.set_bots(before.1, &bad), Save::Refused);
    assert_eq!(managed.revisions(), before);
    // Stale: a revision that is not the current one.
    let wrong = Revision::from(before.0.value() + 7);
    assert_eq!(
        managed.set_preferences(
            wrong,
            Some(Language::Th),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Save::Stale
    );
    assert_eq!(managed.set_bots(wrong, &[sample_bot("one")]), Save::Stale);
    assert_eq!(managed.revisions(), before);
    assert!(!prefs.join(FILE_NAME).exists(), "nothing was written");
    // A refused or stale write checks nothing it should not: the current revision still works.
    assert_eq!(
        managed.set_preferences(
            before.0,
            Some(Language::Th),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Save::Written
    );
    assert_eq!(managed.revisions().0.value(), before.0.value() + 1);
    assert_eq!(managed.revisions().1, before.1);
    managed.close_listener();
}

/// T-H6 (A7, B21): the two kinds are independent: a bots change never makes a preferences write
/// built before it stale, and the reverse.
#[tokio::test(flavor = "current_thread")]
async fn a_bots_change_does_not_make_a_preferences_write_stale() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, _, _) = first_preferences(dir.path(), &prefs).await;
    let (preferences, bots) = managed.revisions();
    assert_eq!(managed.set_bots(bots, &[sample_bot("one")]), Save::Written);
    assert_eq!(
        managed.set_preferences(
            preferences,
            Some(Language::Th),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Save::Written,
        "built before the bots change"
    );
    let (preferences, bots) = managed.revisions();
    assert_eq!(
        managed.set_preferences(
            preferences,
            Some(Language::En),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Save::Written
    );
    assert_eq!(
        managed.set_bots(bots, &[sample_bot("one"), sample_bot("two")]),
        Save::Written,
        "built before the preferences change"
    );
    managed.close_listener();
}

/// T-H13 (B20): without a store the snapshot carries no revisions (nothing to fence), and both
/// full writes are refused.
#[tokio::test(flavor = "current_thread")]
async fn without_a_store_the_snapshot_has_no_revisions() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(config(dir.path(), &exe, DEFAULT), &extras(), None)
        .unwrap();
    let mut socket = manage(&managed).await;
    managed.publish(&life());
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["default_model"].is_string()
    })
    .await;
    assert!(snapshot.get("preferences_revision").is_none(), "{snapshot}");
    assert!(snapshot.get("bots_revision").is_none(), "{snapshot}");
    let one = Revision::from(1);
    assert_eq!(
        managed.set_preferences(one, None, None, None, None, None, None, None, None),
        Save::Refused
    );
    assert_eq!(managed.set_bots(one, &[]), Save::Refused);
    managed.close_listener();
}

/// #430 D: a first run opens in the Setup window's language, in memory; nothing is written.
#[tokio::test(flavor = "current_thread")]
async fn a_first_run_opens_in_the_setup_language_and_writes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("p");
    let (managed, _, snapshot) = first_frame_seeded(dir.path(), &prefs, Some(Language::Th)).await;
    assert_eq!(snapshot["preferences"]["language"], "th");
    assert_eq!(snapshot["preferences"]["first_run"], true);
    assert!(!prefs.join(FILE_NAME).exists());
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_saved_language_wins_over_the_setup_language() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("p");
    write(
        &prefs,
        json!({"version":1,"language":"ja","sandbox":null,"model":null,"recent_folders":[]}),
    );
    let before = fs::read(prefs.join(FILE_NAME)).unwrap();
    let (managed, _, snapshot) = first_frame_seeded(dir.path(), &prefs, Some(Language::Th)).await;
    assert_eq!(snapshot["preferences"]["language"], "ja");
    assert_eq!(snapshot["preferences"]["first_run"], false);
    assert_eq!(fs::read(prefs.join(FILE_NAME)).unwrap(), before);
    managed.close_listener();
}

/// A present file without a language is not a first run, so it takes no seed.
#[tokio::test(flavor = "current_thread")]
async fn a_present_file_without_a_language_takes_no_setup_language() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("p");
    write(
        &prefs,
        json!({"version":1,"language":null,"sandbox":null,"model":null,"recent_folders":[]}),
    );
    let (managed, _, snapshot) = first_frame_seeded(dir.path(), &prefs, Some(Language::Th)).await;
    assert_eq!(snapshot["preferences"]["language"], Value::Null);
    assert_eq!(snapshot["preferences"]["first_run"], false);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn an_unreadable_file_takes_no_setup_language() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("p");
    fs::create_dir_all(&prefs).unwrap();
    fs::write(prefs.join(FILE_NAME), b"{not json").unwrap();
    let (managed, _, snapshot) = first_frame_seeded(dir.path(), &prefs, Some(Language::Th)).await;
    assert_eq!(snapshot["preferences"]["language"], Value::Null);
    assert_eq!(snapshot["preferences"]["first_run"], false);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn the_welcome_save_after_a_setup_language_writes_it_once_and_ends_the_first_run() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("p");
    let (managed, mut socket, _) = first_frame_seeded(dir.path(), &prefs, Some(Language::Ja)).await;
    assert!(!prefs.join(FILE_NAME).exists());
    assert_eq!(
        managed.apply_preferences(
            &life(),
            pbase(&managed),
            Some(Language::Ja),
            None,
            None,
            None,
            None,
            None,
            None,
            None
        ),
        Disposition::Accepted
    );
    assert_eq!(saved(&prefs)["language"], "ja");
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["preferences"]["first_run"] == false
    })
    .await;
    assert_eq!(snapshot["preferences"]["language"], "ja");
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn without_a_seed_a_first_run_is_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("p");
    let (managed, _, snapshot) = first_frame_seeded(dir.path(), &prefs, None).await;
    assert_eq!(snapshot["preferences"]["language"], Value::Null);
    assert_eq!(snapshot["preferences"]["first_run"], true);
    managed.close_listener();
}

/// "Ask before running commands" survives a restart, and a save that does not mention it keeps it.
#[tokio::test(flavor = "current_thread")]
async fn the_ask_switch_is_saved_reloaded_and_kept_by_saves_without_it() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (exe, _) = fixture(dir.path());
    let start = |managed: &Managed| {
        managed
            .start(
                config(dir.path(), &exe, DEFAULT),
                &extras(),
                Some(PreferencesStore::in_dir(&prefs)),
            )
            .unwrap();
    };
    let save = |managed: &Managed, ask: Option<bool>| {
        let base = pbase(managed);
        let saved = managed.set_preferences(base, None, None, None, None, None, None, None, ask);
        assert_eq!(saved, Save::Written);
    };
    let managed = Managed::default();
    start(&managed);
    save(&managed, None);
    assert_eq!(
        saved(&prefs).get("ask_commands"),
        None,
        "unused: not written"
    );
    for on in [true, false, true] {
        save(&managed, Some(on));
        assert_eq!(saved(&prefs)["ask_commands"], on);
        save(&managed, None);
        assert_eq!(saved(&prefs)["ask_commands"], on);
    }
    managed.close_listener();
    let again = Managed::default();
    start(&again);
    assert!(again.saved_ask());
    again.close_listener();
}

/// The launch task with the switch saved on: asks where chela can, and otherwise says it could
/// not (never a silent "off"). Linux ignores the switch.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn the_launch_task_asks_only_where_chela_can_and_says_when_it_cannot() {
    let answers = [
        ("echo '{\"approval_channel\":{\"available\":true}}'", true),
        ("exit 2", false),
    ];
    for (doctor, can) in answers {
        let dir = tempfile::tempdir().unwrap();
        let prefs = dir.path().join("config");
        write(&prefs, json!({"ask_commands":true}));
        let exe = dir.path().join("fixture");
        fs::write(&exe, format!("#!/bin/sh\n{doctor}\n")).unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
        let managed = Managed::default();
        managed
            .start(
                config(dir.path(), &exe, DEFAULT),
                &extras(),
                Some(PreferencesStore::in_dir(&prefs)),
            )
            .unwrap();
        let want = if !cfg!(target_os = "macos") {
            AskCommands::Off
        } else if can {
            AskCommands::On
        } else {
            AskCommands::Unmet
        };
        assert_eq!(managed.launch_start().ask, want, "{doctor}");
        managed.close_listener();
    }
}

/// The launch path asks chela once. When that gives no answer (it hangs, or prints something
/// else), a saved wish to be asked is unmet and said, never dropped.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn a_launch_check_without_an_answer_leaves_the_ask_wish_unmet() {
    let want = if cfg!(target_os = "macos") {
        AskCommands::Unmet
    } else {
        AskCommands::Off
    };
    for (doctor, saved, want) in [
        ("exec sleep 30", true, want),
        ("echo garbage", true, want),
        ("echo garbage", false, AskCommands::Off),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let prefs = dir.path().join("config");
        write(&prefs, json!({"ask_commands":saved}));
        let exe = dir.path().join("fixture");
        fs::write(&exe, format!("#!/bin/sh\n{doctor}\n")).unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
        let managed = Managed::default();
        managed
            .start(
                config(dir.path(), &exe, DEFAULT),
                &extras(),
                Some(PreferencesStore::in_dir(&prefs)),
            )
            .unwrap();
        let checked = managed.check_chela(std::time::Duration::from_millis(500));
        assert!(
            checked.as_ref().is_some_and(|check| !check.answered()),
            "{doctor}"
        );
        assert_eq!(managed.launch_start_checked(checked).ask, want, "{doctor}");
        managed.close_listener();
    }
}

/// The switch reaches the disk through the whole path: a `preferences` command on the real
/// `/manage` socket, applied by the same call `run.rs` makes.
#[tokio::test(flavor = "current_thread")]
async fn a_preferences_command_saves_the_ask_switch() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let (managed, mut socket, first) = first_frame(dir.path(), &prefs).await;
    let life = life();
    let mut command = preferences_command("0000000000000001", &first["preferences_revision"], "th");
    command["ask_commands"] = json!(true);
    queue(&mut socket, &command).await;
    assert_eq!(dispatch(&managed, &life), Disposition::Accepted);
    assert_eq!(saved(&prefs)["ask_commands"], true);
    assert!(managed.saved_ask());
    managed.close_listener();
}

/// A chela replaced while the app is open: the start that asks is declined, and the check the
/// host schedules then turns "can ask" off, once.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "current_thread")]
async fn a_start_that_cannot_be_prepared_asks_chela_again_once() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, _) = fixture(dir.path());
    let can = fs::read_to_string(&exe).unwrap().replacen(
        "#!/bin/sh\n",
        "#!/bin/sh\nif [ \"$1\" = doctor ]; then echo '{\"approval_channel\":{\"available\":true}}'; exit 0; fi\n",
        1,
    );
    fs::write(&exe, can).unwrap();
    let managed = Managed::default();
    managed
        .start(config(dir.path(), &exe, DEFAULT), &extras(), None)
        .unwrap();
    let life = life();
    let launch = life
        .prepare(|| managed.prepare(TaskStart::default()))
        .unwrap()
        .unwrap();
    let ready = timeout(LIMIT, launch.ready()).await.unwrap().unwrap();
    let id = life.initial_id().unwrap();
    // Only a shown window admits another task.
    assert!(matches!(
        life.activate(|startup| managed.attach(id, startup, ready)),
        crate::life::Activated::Published
    ));
    assert!(life.revealed());
    assert!(managed.refresh_ask_availability(LAUNCH_CHECK_WAIT));
    assert_eq!(managed.ask_available(), Some(true));

    let asking = TaskStart {
        ask: AskCommands::On,
        ..TaskStart::default()
    };
    let rechecks = std::cell::Cell::new(0);
    let recheck = || {
        rechecks.set(rechecks.get() + 1);
        assert!(
            managed.refresh_ask_availability(LAUNCH_CHECK_WAIT),
            "the answer changed"
        );
    };
    // The same path, now a chela without the channel.
    fs::write(&exe, "#!/bin/sh\nexit 2\n").unwrap();
    let answer = managed.create_task(&life, 1, &asking, recheck);
    assert_eq!(answer.err(), Some(Disposition::Denied));
    assert_eq!(rechecks.get(), 1);
    assert_eq!(managed.ask_available(), Some(false));
    // Nothing changed since: a further check publishes nothing, so there is nothing to repeat.
    assert!(!managed.refresh_ask_availability(LAUNCH_CHECK_WAIT));
    managed.close_listener();
}

/// Allow all lives only in the one task started with it: a saved file cannot hold it, and after
/// such a task the file, the next launch's options and a relaunch are what they were before.
#[tokio::test(flavor = "current_thread")]
async fn allow_all_is_never_remembered_or_restored() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    // A file that claims it (hand-edited) reads as the default Safety.
    write(&prefs, json!({"version":1,"sandbox":"allow-all"}));
    let argv = launch_argv(dir.path(), Some(PreferencesStore::in_dir(&prefs))).await;
    assert!(!argv.contains("allow-all"), "{argv}");
    assert_eq!(argv.contains("--sandbox workspace-write"), SANDBOX_CHOICE);

    write(&prefs, json!({"version":1,"sandbox":"read-only"}));
    let (exe, record) = fixture(dir.path());
    // As the real chela answers an Allow all start.
    let answering = fs::read_to_string(&exe).unwrap().replace(
        r#""version":"1.50.0""#,
        r#""version":"1.64.0","policy":"allow-all","confinement_active":false"#,
    );
    fs::write(&exe, answering).unwrap();
    let _ = fs::remove_file(&record);
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, DEFAULT),
            &extras(),
            Some(PreferencesStore::in_dir(&prefs)),
        )
        .unwrap();
    let life = life();
    let launch = life
        .prepare(|| managed.prepare(managed.launch_start()))
        .unwrap()
        .unwrap();
    let ready = timeout(LIMIT, launch.ready()).await.unwrap().unwrap();
    let id = life.initial_id().unwrap();
    assert!(matches!(
        life.activate(|startup| managed.attach(id, startup, ready)),
        crate::life::Activated::Published
    ));
    assert!(life.revealed());
    let before = fs::read(prefs.join(FILE_NAME)).unwrap();
    let remembered = managed.launch_start();
    let start = TaskStart {
        sandbox: Some(chela_bridge::wire::SandboxPreset::AllowAll),
        ..TaskStart::default()
    };
    let (_, pending) = managed
        .create_task(&life, 1, &start, || panic!("the start was refused"))
        .unwrap();
    let _ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
    let ran = fs::read_to_string(&record).unwrap();
    assert!(
        ran.lines().last().unwrap().contains("--policy allow-all"),
        "{ran}"
    );
    assert_eq!(fs::read(prefs.join(FILE_NAME)).unwrap(), before);
    assert_eq!(managed.launch_start(), remembered);
    managed.close_listener();
    drop(life);
    // A relaunch over the same folder.
    let again = launch_argv(dir.path(), Some(PreferencesStore::in_dir(&prefs))).await;
    assert!(!again.contains("allow-all"), "{again}");
    assert_eq!(again.contains("--sandbox read-only"), SANDBOX_CHOICE);
}

/// The snapshot says why an Allow all start failed as a fixed code, and nothing of the error.
#[tokio::test(flavor = "current_thread")]
async fn a_failed_allow_all_start_publishes_its_reason_code() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(config(dir.path(), &exe, DEFAULT), &extras(), None)
        .unwrap();
    let life = life();
    let mut socket = manage(&managed).await;
    let launch = life
        .prepare(|| managed.prepare(managed.launch_start()))
        .unwrap()
        .unwrap();
    // The launch task reports no facts either, and needs none.
    let ready = timeout(LIMIT, launch.ready()).await.unwrap().unwrap();
    let initial = life.initial_id().unwrap();
    assert!(matches!(
        life.activate(|startup| managed.attach(initial, startup, ready)),
        crate::life::Activated::Published
    ));
    assert!(life.revealed());
    let start = TaskStart {
        sandbox: Some(chela_bridge::wire::SandboxPreset::AllowAll),
        ..TaskStart::default()
    };
    // The fixture reports neither the policy nor the confinement, as releases before 1.64.0.
    let (id, pending) = managed
        .create_task(&life, 1, &start, || panic!("the start was refused"))
        .unwrap();
    let error = timeout(LIMIT, pending.ready())
        .await
        .unwrap()
        .err()
        .expect("refused")
        .to_string();
    let stop = life.fail_task(id).expect("starting");
    managed.note_start_failure(id, &error);
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v.get("allow_all_failed").is_some()
    })
    .await;
    let task = snapshot["failed"].clone();
    assert_eq!(
        snapshot["allow_all_failed"],
        json!([{"task": task, "reason": "too_old"}])
    );
    drop(stop);
    managed.close_listener();
}
