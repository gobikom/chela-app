//! Models turned on from an AI services card (#486): the runtime catalog, key gating, the fallback
//! of a remembered model, the menu limit and the saved file. No test reads a key file or the
//! environment: the key check is a closure. Tests wait on snapshot events, never on time.
use super::model_tests::{config, life, manage, receive};
use super::*;
use crate::preferences::FILE_NAME;
use serde_json::{Value, json};
use std::{fs, path::Path};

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
    // Click order is not menu order: the closed list's order is.
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GPT, true, &keys),
        ModelSave::Saved(vec![GPT.into()])
    );
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, true, &keys),
        ModelSave::Saved(vec![GLM.into(), GPT.into()])
    );
    menu(&managed, &mut socket, &[DEFAULT, "glm-5.2", GLM, GPT]).await;
    assert_eq!(saved(&prefs)["added_models"], json!([GLM, GPT]));
    // A repeat is the same write.
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, true, &keys),
        ModelSave::Saved(vec![GLM.into(), GPT.into()])
    );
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
        managed.set_preferences(before, None, None, None, None, None, None, None),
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
    // An id outside the closed list, or for another provider, is refused before anything.
    for (provider, id) in [
        (Provider::Opencode, "opencode/not-listed"),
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
async fn an_added_id_that_is_also_a_config_model_appears_once() {
    let dir = tempfile::tempdir().unwrap();
    let (managed, _) = start(dir.path(), &[GLM], None, &keys);
    let mut socket = manage(&managed).await;
    assert_eq!(
        managed.set_added_model(Provider::Opencode, GLM, true, &keys),
        ModelSave::Saved(vec![GLM.into()])
    );
    menu(&managed, &mut socket, &[DEFAULT, GLM]).await;
    assert_eq!(managed.config_models(), [DEFAULT, GLM]);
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
