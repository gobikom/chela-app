//! Models turned on from an AI services card (#486): the runtime catalog, key gating, the fallback
//! of a remembered model, the menu limit and the saved file. No test reads a key file or the
//! environment: the key check is a closure. Tests wait on snapshot events, never on time.
use super::model_tests::{config, fixture, life, manage, receive};
use super::*;
use crate::preferences::FILE_NAME;
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};

const DEFAULT: &str = "agent/claude-sonnet-5";
const GLM: &str = "opencode/glm-5.2";
const GPT: &str = "opencode/gpt-5.5";
const FLASH: &str = "opencode/deepseek-v4.1-flash";

fn keys(_: Provider) -> bool {
    true
}

fn no_keys(_: Provider) -> bool {
    false
}

fn saved(dir: &Path) -> Value {
    serde_json::from_slice(&fs::read(dir.join(FILE_NAME)).unwrap()).unwrap()
}

fn write(dir: &Path, value: Value) {
    fs::create_dir_all(dir).unwrap();
    fs::write(dir.join(FILE_NAME), value.to_string()).unwrap();
}

fn start(
    dir: &Path,
    extras: &[&str],
    file: Option<Value>,
    key_present: &dyn Fn(Provider) -> bool,
) -> (Managed, std::path::PathBuf) {
    let prefs = dir.join("config");
    if let Some(file) = file {
        write(&prefs, file);
    }
    let managed = Managed::default();
    let extras: Vec<String> = extras.iter().map(|id| (*id).to_owned()).collect();
    managed
        .start_with(
            config(dir, Path::new("/unused/chela"), DEFAULT),
            &extras,
            Some(PreferencesStore::in_dir(&prefs)),
            key_present,
        )
        .unwrap();
    (managed, prefs)
}

fn ids(snapshot: &Value) -> Vec<String> {
    snapshot["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap().to_owned())
        .collect()
}

/// Publishes and waits for the snapshot whose menu is `want` (the first frame a socket gets is
/// from before the session was published, so any snapshot would not do).
async fn menu(managed: &Managed, socket: &mut super::model_tests::Socket, want: &[&str]) -> Value {
    managed.publish(&life());
    receive(socket, |v| {
        v["type"] == "snapshot" && v["models"].is_array() && ids(v) == want
    })
    .await
}

/// The same, for a check on the preferences.
async fn snapshot_where(
    managed: &Managed,
    socket: &mut super::model_tests::Socket,
    want: impl Fn(&Value) -> bool,
) -> Value {
    managed.publish(&life());
    receive(socket, |v| {
        v["type"] == "snapshot" && v["models"].is_array() && want(v)
    })
    .await
}

#[tokio::test(flavor = "current_thread")]
async fn an_added_model_joins_the_menu_after_the_config_models_and_is_saved() {
    let dir = tempfile::tempdir().unwrap();
    let (managed, prefs) = start(dir.path(), &["glm-5.2"], None, &keys);
    let mut socket = manage(&managed).await;
    // Menu order is add order (#491).
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GPT, true, &keys),
        ModelSave::Saved(vec![GPT.into()])
    );
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, true, &keys),
        ModelSave::Saved(vec![GPT.into(), GLM.into()])
    );
    menu(&managed, &mut socket, &[DEFAULT, "glm-5.2", GPT, GLM]).await;
    assert_eq!(saved(&prefs)["added_models"], json!([GPT, GLM]));
    // A repeat of the first id changes nothing, not even the order.
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GPT, true, &keys),
        ModelSave::Saved(vec![GPT.into(), GLM.into()])
    );
    assert_eq!(saved(&prefs)["added_models"], json!([GPT, GLM]));
    // Remove one: gone from the menu and the file.
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, false, &keys),
        ModelSave::Saved(vec![GPT.into()])
    );
    menu(&managed, &mut socket, &[DEFAULT, "glm-5.2", GPT]).await;
    assert_eq!(saved(&prefs)["added_models"], json!([GPT]));
    assert_eq!(managed.added_models(), [GPT]);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn an_added_model_without_a_key_is_kept_but_not_offered_until_a_key_is_there() {
    let dir = tempfile::tempdir().unwrap();
    let file = json!({"version":1,"added_models":[GLM]});
    let (managed, prefs) = start(dir.path(), &[], Some(file), &no_keys);
    let mut socket = manage(&managed).await;
    menu(&managed, &mut socket, &[DEFAULT]).await;
    assert!(!managed.catalog_has(GLM));
    // Adding without a key writes the file, but the menu does not offer it.
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GPT, true, &no_keys),
        ModelSave::Saved(vec![GLM.into(), GPT.into()])
    );
    assert_eq!(saved(&prefs)["added_models"], json!([GLM, GPT]));
    menu(&managed, &mut socket, &[DEFAULT]).await;
    // Nothing to rebuild while there is still no key.
    assert!(!managed.refresh_catalog(&no_keys));
    // A key arrives: the kept ids appear.
    assert!(managed.refresh_catalog(&keys));
    assert!(managed.catalog_has(GLM) && managed.catalog_has(GPT));
    menu(&managed, &mut socket, &[DEFAULT, GLM, GPT]).await;
    // The key goes: they are hidden again, still in the file.
    assert!(managed.refresh_catalog(&no_keys));
    menu(&managed, &mut socket, &[DEFAULT]).await;
    assert_eq!(saved(&prefs)["added_models"], json!([GLM, GPT]));
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn removing_the_remembered_model_falls_back_with_the_note_and_an_older_write_is_stale() {
    let dir = tempfile::tempdir().unwrap();
    let file = json!({"version":1,"model":GLM,"added_models":[GLM,GPT]});
    let (managed, prefs) = start(dir.path(), &[], Some(file), &keys);
    let mut socket = manage(&managed).await;
    snapshot_where(&managed, &mut socket, |v| v["preferences"]["model"] == GLM).await;
    let before = managed.revisions().0;
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, false, &keys),
        ModelSave::Saved(vec![GPT.into()])
    );
    snapshot_where(&managed, &mut socket, |v| {
        v["preferences"]["model"].is_null() && v["preferences"]["model_reset"] == true
    })
    .await;
    assert_eq!(saved(&prefs)["model"], Value::Null);
    assert_ne!(managed.revisions().0.value(), before.value());
    // A preferences write built before the change is refused.
    assert_eq!(
        managed.set_preferences(before, None, None, None, None, None, None, None, None),
        Save::Stale
    );
    // Removing a model that was not remembered does not touch the revision.
    let now = managed.revisions().0.value();
    managed.set_added_model(Provider::Opencode, GPT, false, &keys);
    assert_eq!(managed.revisions().0.value(), now);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_key_removed_while_its_model_is_remembered_drops_the_pick_once() {
    let dir = tempfile::tempdir().unwrap();
    let file = json!({"version":1,"model":GLM,"added_models":[GLM]});
    let (managed, prefs) = start(dir.path(), &[], Some(file), &keys);
    let mut socket = manage(&managed).await;
    snapshot_where(&managed, &mut socket, |v| v["preferences"]["model"] == GLM).await;
    assert!(managed.refresh_catalog(&no_keys));
    snapshot_where(&managed, &mut socket, |v| {
        v["preferences"]["model"].is_null() && v["preferences"]["model_reset"] == true
    })
    .await;
    // The pick is gone from the file too, so it does not come back with the key.
    assert_eq!(saved(&prefs)["model"], Value::Null);
    assert_eq!(saved(&prefs)["added_models"], json!([GLM]));
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn the_menu_limit_refuses_an_add_and_changes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    // The default and seven more is the full menu: no room for an added one.
    let seven = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"];
    let (managed, prefs) = start(dir.path(), &seven, None, &keys);
    let before = fs::read(prefs.join(FILE_NAME)).ok();
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, true, &keys),
        ModelSave::Full
    );
    assert_eq!(fs::read(prefs.join(FILE_NAME)).ok(), before);
    assert!(managed.added_models().is_empty());
    // With six, one fits and a second does not; removing is always allowed.
    let dir = tempfile::tempdir().unwrap();
    let (managed, _) = start(dir.path(), &seven[..6], None, &keys);
    assert!(matches!(
        managed.set_added_model(Provider::Opencode, GLM, true, &keys),
        ModelSave::Saved(_)
    ));
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GPT, true, &keys),
        ModelSave::Full
    );
    assert_eq!(managed.added_models(), [GLM]);
    assert!(matches!(
        managed.set_added_model(Provider::Opencode, GLM, false, &keys),
        ModelSave::Saved(_)
    ));
}

#[tokio::test(flavor = "current_thread")]
async fn no_store_or_a_failed_write_is_not_saved_and_an_unknown_id_is_not_offered() {
    let dir = tempfile::tempdir().unwrap();
    let managed = Managed::default();
    managed
        .start_with(
            config(dir.path(), Path::new("/unused/chela"), DEFAULT),
            &[],
            None,
            &keys,
        )
        .unwrap();
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, true, &keys),
        ModelSave::NotSaved
    );
    assert!(managed.added_models().is_empty());
    // A folder where the file's folder should be: the write fails and memory is unchanged.
    let blocked = dir.path().join("blocked");
    fs::write(&blocked, b"x").unwrap();
    let managed = Managed::default();
    managed
        .start_with(
            config(dir.path(), Path::new("/unused/chela"), DEFAULT),
            &[],
            Some(PreferencesStore::in_dir(&blocked.join("sub"))),
            &keys,
        )
        .unwrap();
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, true, &keys),
        ModelSave::NotSaved
    );
    assert!(managed.added_models().is_empty() && !managed.catalog_has(GLM));
    // An id that fails the id rule, or is for another provider, is refused before anything.
    for (provider, id) in [
        (Provider::Opencode, "opencode/-flag"),
        (Provider::Opencode, "opencode/"),
        (Provider::ClaudeCode, "agent/-x"),
        (Provider::Opencode, "glm-5.2"),
        (Provider::Anthropic, GLM),
        (Provider::Anthropic, "claude-sonnet-5"),
    ] {
        assert_eq!(
            managed.set_added_model(provider, id, true, &keys),
            ModelSave::NotOffered,
            "{id}"
        );
    }
}

#[tokio::test(flavor = "current_thread")]
async fn a_remembered_added_model_survives_a_restart_and_reaches_the_launch_task() {
    let dir = tempfile::tempdir().unwrap();
    let file = json!({"version":1,"model":FLASH,"added_models":[FLASH]});
    let (managed, _) = start(dir.path(), &[], Some(file.clone()), &keys);
    let launched = managed.launch_start().model.expect("the remembered model");
    assert_eq!(launched.as_str(), FLASH);
    managed.close_listener();
    // Without the key the same file gives the default and the note, and rewrites once.
    let dir = tempfile::tempdir().unwrap();
    let (managed, prefs) = start(dir.path(), &[], Some(file), &no_keys);
    assert!(managed.launch_start().model.is_none());
    assert_eq!(saved(&prefs)["model"], Value::Null);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn adding_an_id_the_config_already_offers_is_a_no_op_that_writes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (managed, prefs) = start(dir.path(), &[GLM], None, &keys);
    let mut socket = manage(&managed).await;
    let before = fs::read(prefs.join(FILE_NAME)).ok();
    // An `extras` model and the default model are both the config's own.
    for (provider, id) in [(Provider::Opencode, GLM), (Provider::ClaudeCode, DEFAULT)] {
        assert_eq!(
            managed.set_added_model(provider, id, true, &keys),
            ModelSave::Configured(vec![]),
            "{id}"
        );
    }
    assert_eq!(fs::read(prefs.join(FILE_NAME)).ok(), before);
    // Turning it off is still the plain remove, and nothing was ever added.
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, false, &keys),
        ModelSave::Saved(vec![])
    );
    assert_eq!(managed.config_models(), [DEFAULT, GLM]);
    let _ = &mut socket;
    managed.close_listener();
}

#[test]
fn a_changed_config_that_no_longer_fits_the_added_ids_shows_the_config_models() {
    let config = config(Path::new("/tmp"), Path::new("/unused/chela"), DEFAULT);
    let extras: Vec<String> = (1..=7).map(|i| format!("m{i}")).collect();
    let mut warned = Vec::new();
    let shown = catalog(
        &config,
        &extras,
        &[GLM.into()],
        &[Provider::Opencode],
        |line| warned.push(line),
    )
    .unwrap();
    assert_eq!(shown.len(), 8);
    assert!(shown.get(GLM).is_none());
    assert_eq!(
        warned,
        ["chela-app: added models do not fit the model menu; showing the config models\n"]
    );
    // A legacy default offers no added model either.
    let legacy = Config {
        model: "legacy model".into(),
        ..config
    };
    let none = catalog(&legacy, &[], &[GLM.into()], &[Provider::Opencode], |_| {}).unwrap();
    assert!(none.is_empty());
}

/// A toggle that read "no key" must not commit over a key change that rebuilt meanwhile: the key
/// rebuild waits for the toggle (one catalog lock), then sees the key (#486). Every wait is bounded
/// and the toggle is always released before anything is asserted, so a failure cannot hang.
#[tokio::test(flavor = "multi_thread")]
async fn a_toggle_and_a_key_change_serialize_so_a_keyed_model_is_not_hidden() {
    let dir = tempfile::tempdir().unwrap();
    let (managed, _) = start(dir.path(), &[], None, &no_keys);
    let (contended_tx, contended_rx) = mpsc::channel();
    *managed.contended.lock().unwrap() = Some(contended_tx);
    let key = AtomicBool::new(false);
    let (read_tx, read_rx) = mpsc::channel();
    let (go_tx, go_rx) = mpsc::channel::<()>();
    let managed_ref = &managed;
    let (read, waited, saved) = std::thread::scope(|scope| {
        let toggle = scope.spawn(move || {
            managed_ref.set_added_model(Provider::Opencode, GLM, true, &|_| {
                // The toggle has read key presence (none yet) and now waits; a dropped sender frees it.
                let _ = read_tx.send(());
                let _ = go_rx.recv();
                false
            })
        });
        let read = read_rx.recv_timeout(Duration::from_secs(5)).is_ok();
        key.store(true, Ordering::SeqCst); // the key is saved meanwhile
        let refresh = scope.spawn(|| managed_ref.refresh_catalog(&|_| key.load(Ordering::SeqCst)));
        // The rebuild finds the catalog lock held. (Without one it would finish first and the toggle
        // would then commit the stale read.)
        let waited = contended_rx.recv_timeout(Duration::from_secs(5)).is_ok();
        drop(go_tx); // release the toggle whatever happened above
        let saved = matches!(toggle.join().unwrap(), ModelSave::Saved(_));
        refresh.join().unwrap();
        (read, waited, saved)
    });
    assert!(read && saved, "the toggle ran");
    assert!(waited, "the key rebuild waits for the toggle");
    assert!(
        managed.catalog_has(GLM),
        "the model the key now allows is offered"
    );
    managed.close_listener();
}

/// A start that was offered a model, then lost it before it was prepared, is REFUSED: no fallback
/// to the default (a different service might not have its key staged), and no child is spawned
/// (#486). The removal runs between the `offers` check and `prepare`, ordered by channels.
#[tokio::test(flavor = "multi_thread")]
async fn a_start_whose_model_was_removed_before_prepare_is_refused_and_spawns_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, record) = fixture(dir.path());
    let prefs = dir.path().join("config");
    write(&prefs, json!({"version":1,"added_models":[GLM]}));
    let managed = Managed::default();
    managed
        .start_with(
            config(dir.path(), &exe, DEFAULT),
            &[],
            Some(PreferencesStore::in_dir(&prefs)),
            &keys,
        )
        .unwrap();
    let model = Catalog::with_added(DEFAULT, &[], &[GLM.to_owned()])
        .unwrap()
        .get(GLM)
        .cloned()
        .unwrap();
    let start = TaskStart {
        folder: None,
        sandbox: None,
        model: Some(model.clone()),
        ask: Default::default(),
        checked: None,
        bot: false,
        attachment_draft: None,
        continuing: None,
    };
    let (go_tx, go_rx) = mpsc::channel::<()>();
    let (done_tx, done_rx) = mpsc::channel();
    let managed_ref = &managed;
    let (offered_before, removed) = std::thread::scope(|scope| {
        scope.spawn(move || {
            // Waits for the go; a dropped sender ends it without removing anything.
            if go_rx.recv().is_ok() {
                let _ = done_tx.send(managed_ref.set_added_model(
                    Provider::Opencode,
                    GLM,
                    false,
                    &keys,
                ));
            }
        });
        let offered_before = managed_ref.offers(&model); // the carrier's check passes
        let _ = go_tx.send(());
        let removed = done_rx.recv_timeout(Duration::from_secs(5));
        (offered_before, removed)
    });
    assert!(offered_before);
    assert!(
        matches!(removed, Ok(ModelSave::Saved(_))),
        "the removal completed"
    );
    assert!(!managed.offers(&model));
    let life = life();
    let result = life.prepare(|| managed.prepare(start.clone()));
    assert!(result.is_err(), "the start is refused");
    assert!(!record.exists(), "no child was spawned");
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_legacy_default_refuses_a_toggle_with_a_fixed_result() {
    let dir = tempfile::tempdir().unwrap();
    let prefs = dir.path().join("config");
    let managed = Managed::default();
    managed
        .start_with(
            config(dir.path(), Path::new("/unused/chela"), "legacy model"),
            &[],
            Some(PreferencesStore::in_dir(&prefs)),
            &keys,
        )
        .unwrap();
    assert!(!managed.model_choice_on());
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, true, &keys),
        ModelSave::Unavailable
    );
    assert!(!prefs.join(FILE_NAME).exists());
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_model_added_by_id_survives_a_restart_and_reaches_the_launch_task() {
    const BY_ID: &str = "opencode/kimi-k3";
    let dir = tempfile::tempdir().unwrap();
    let (managed, prefs) = start(dir.path(), &[], None, &keys);
    assert_eq!(
        managed.set_added_model(Provider::Opencode, BY_ID, true, &keys),
        ModelSave::Saved(vec![BY_ID.into()])
    );
    assert_eq!(saved(&prefs)["added_models"], json!([BY_ID]));
    // Pick it through the normal preferences path, then reopen the same store.
    let offered = Catalog::with_added(DEFAULT, &[], &[BY_ID.to_owned()]).unwrap();
    let base = managed.revisions().0;
    assert_eq!(
        managed.set_preferences(
            base,
            None,
            None,
            offered.get(BY_ID),
            None,
            None,
            None,
            None,
            None
        ),
        Save::Written
    );
    assert_eq!(saved(&prefs)["model"], BY_ID);
    managed.close_listener();
    let (managed, _) = start(dir.path(), &[], None, &keys);
    assert!(managed.catalog_has(BY_ID));
    let launched = managed.launch_start().model.expect("the remembered model");
    assert_eq!(launched.as_str(), BY_ID);
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_claude_code_model_is_offered_without_any_key() {
    let dir = tempfile::tempdir().unwrap();
    let (managed, prefs) = start(dir.path(), &[], None, &no_keys);
    let mut socket = manage(&managed).await;
    assert_eq!(
        managed.set_added_model(Provider::ClaudeCode, "agent/opus", true, &no_keys),
        ModelSave::Saved(vec!["agent/opus".into()])
    );
    menu(&managed, &mut socket, &[DEFAULT, "agent/opus"]).await;
    assert_eq!(saved(&prefs)["added_models"], json!(["agent/opus"]));
    // An OpenCode id beside it still needs its key.
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, true, &no_keys),
        ModelSave::Saved(vec!["agent/opus".into(), GLM.into()])
    );
    menu(&managed, &mut socket, &[DEFAULT, "agent/opus"]).await;
    managed.close_listener();
}

/// Grok and ChatGPT use the person's own sign-in, so like Claude Code their added models are
/// offered with no key at all (`present_providers`), and a reload through the preferences file
/// (`preferences.rs`, the one id rule) keeps them.
#[tokio::test(flavor = "current_thread")]
async fn grok_and_chatgpt_models_are_offered_without_any_key_and_survive_a_reload() {
    const GROK: &str = "grok-sub/grok-4.7";
    const CHATGPT: &str = "chatgpt-codex/gpt-6.2";
    let dir = tempfile::tempdir().unwrap();
    let (managed, prefs) = start(dir.path(), &[], None, &no_keys);
    assert!(!managed.catalog_has(GROK));
    assert_eq!(
        managed.set_added_model(Provider::Grok, GROK, true, &no_keys),
        ModelSave::Saved(vec![GROK.into()])
    );
    assert!(managed.catalog_has(GROK));
    assert_eq!(
        managed.set_added_model(Provider::Chatgpt, CHATGPT, true, &no_keys),
        ModelSave::Saved(vec![GROK.into(), CHATGPT.into()])
    );
    assert!(managed.catalog_has(CHATGPT));
    // Another service's id is not accepted for the card.
    assert_eq!(
        managed.set_added_model(Provider::Grok, CHATGPT, true, &no_keys),
        ModelSave::NotOffered
    );
    assert_eq!(saved(&prefs)["added_models"], json!([GROK, CHATGPT]));
    managed.close_listener();
    // A new run reads the saved file back: both are still offered, still with no key.
    let dir = tempfile::tempdir().unwrap();
    let file = json!({"version":1,"added_models":[GROK, CHATGPT]});
    let (managed, _) = start(dir.path(), &[], Some(file), &no_keys);
    assert!(managed.catalog_has(GROK));
    assert!(managed.catalog_has(CHATGPT));
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn an_unsafe_id_is_not_offered_and_nothing_is_written() {
    let dir = tempfile::tempdir().unwrap();
    let (managed, prefs) = start(dir.path(), &[], None, &keys);
    let before = fs::read(prefs.join(FILE_NAME)).ok();
    for (provider, id) in [
        (Provider::ClaudeCode, "agent/-x"),
        (Provider::ClaudeCode, "agent/"),
        (Provider::ClaudeCode, "agent/a b"),
        (Provider::Opencode, "opencode/a//b"),
        (Provider::Opencode, "chela/opencode/x"),
    ] {
        assert_eq!(
            managed.set_added_model(provider, id, true, &keys),
            ModelSave::NotOffered,
            "{id}"
        );
    }
    assert_eq!(fs::read(prefs.join(FILE_NAME)).ok(), before);
    assert!(managed.added_models().is_empty());
    managed.close_listener();
}

/// Before any task opens, Read only is restored only where Safety choice is offered.
#[tokio::test]
async fn saved_read_only_before_any_task_depends_on_safety_support() {
    for (sandbox, wanted) in [("read-only", SANDBOX_CHOICE), ("workspace-write", false)] {
        let dir = tempfile::tempdir().unwrap();
        let file = json!({"version": 1, "sandbox": sandbox});
        let (managed, _) = start(dir.path(), &[], Some(file), &no_keys);
        assert_eq!(managed.safety_read_only(), wanted, "{sandbox}");
        managed.close_listener();
    }
}
