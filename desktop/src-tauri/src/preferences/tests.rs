//! D1 (plan item 3): fail-soft load, per-field drops, atomic save, the exact record keys.
use super::*;
use serde_json::json;

fn store() -> (tempfile::TempDir, PreferencesStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = PreferencesStore::in_dir(dir.path());
    (dir, store)
}

fn full() -> Record {
    Record {
        language: Some(Language::Th),
        sandbox: Some(SafetyPreference::ReadOnly),
        model: Some("chatgpt-codex/gpt-6.2".into()),
        theme: Some(Theme::Light),
        text_size: Some(TextSize::L),
        notifications: Some(true),
        recent_folders: vec!["~/shop".into(), "/srv/data".into()],
    }
}

#[test]
fn a_missing_file_is_the_defaults_and_not_a_failure() {
    let (_dir, store) = store();
    assert_eq!(store.load(), Ok(None));
}

#[test]
fn an_unusable_file_is_an_error_the_caller_turns_into_defaults() {
    let (dir, store) = store();
    let path = dir.path().join(FILE_NAME);
    for (bytes, expected) in [
        (b"[]".to_vec(), LoadError::Invalid),
        (b"null".to_vec(), LoadError::Invalid),
        (b"\"th\"".to_vec(), LoadError::Invalid),
        (b"{\"language\":".to_vec(), LoadError::Invalid),
        (b"".to_vec(), LoadError::Invalid),
        (vec![0xff, 0xfe], LoadError::Invalid),
    ] {
        fs::write(&path, &bytes).unwrap();
        assert_eq!(store.load(), Err(expected), "{bytes:?}");
    }
    // 16 KiB is accepted, one byte more is not.
    let pad = |n: usize| {
        let mut bytes = b"{\"x\":\"".to_vec();
        bytes.resize(n - 2, b'a');
        bytes.extend_from_slice(b"\"}");
        bytes
    };
    fs::write(&path, pad(MAX_BYTES)).unwrap();
    assert_eq!(store.load(), Ok(Some(Record::default())));
    fs::write(&path, pad(MAX_BYTES + 1)).unwrap();
    assert_eq!(store.load(), Err(LoadError::TooLarge));
    // A folder where the file should be.
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert_eq!(store.load(), Err(LoadError::Read));
}

#[test]
fn each_field_is_checked_on_its_own_and_unknown_keys_are_ignored() {
    let ok = json!({"version":1,"language":"th","sandbox":"read-only",
        "model":"glm-5.2","recent_folders":["~/shop"],"future_key":{"a":1}});
    assert_eq!(
        decode(ok.to_string().as_bytes()),
        Ok(Record {
            language: Some(Language::Th),
            sandbox: Some(SafetyPreference::ReadOnly),
            model: Some("glm-5.2".into()),
            theme: None,
            text_size: None,
            notifications: None,
            recent_folders: vec!["~/shop".into()],
        })
    );
    // A future version is read the same way, field by field.
    let later = json!({"version":7,"language":"en","sandbox":"workspace-write"});
    let later = decode(later.to_string().as_bytes()).unwrap();
    assert_eq!(later.language, Some(Language::En));
    assert_eq!(later.sandbox, Some(SafetyPreference::WorkspaceWrite));
    // Every bad value drops alone; the good ones stay.
    for (key, bad) in [
        ("language", json!("fr")),
        ("language", json!(1)),
        ("sandbox", json!("danger-full-access")),
        ("sandbox", json!("DangerFullAccess")),
        ("sandbox", json!(true)),
        ("model", json!("-rf")),
        ("model", json!("/etc/passwd")),
        ("model", json!("a".repeat(129))),
        ("model", json!(7)),
        ("recent_folders", json!("~/shop")),
    ] {
        let mut value = json!({"language":"th","sandbox":"read-only","model":"glm-5.2",
            "recent_folders":["~/shop"]});
        value[key] = bad.clone();
        let record = decode(value.to_string().as_bytes()).unwrap();
        let mut expected = Record {
            language: Some(Language::Th),
            sandbox: Some(SafetyPreference::ReadOnly),
            model: Some("glm-5.2".into()),
            theme: None,
            text_size: None,
            notifications: None,
            recent_folders: vec!["~/shop".into()],
        };
        match key {
            "language" => expected.language = None,
            "sandbox" => expected.sandbox = None,
            "model" => expected.model = None,
            _ => expected.recent_folders.clear(),
        }
        assert_eq!(record, expected, "{key}: {bad}");
    }
}

#[test]
fn version_one_english_and_thai_records_decode_unchanged() {
    for (tag, language) in [("en", Language::En), ("th", Language::Th)] {
        let bytes = format!(
            r#"{{"version":1,"language":"{tag}","sandbox":"read-only","model":"chatgpt-codex/gpt-6.2","theme":"light","text_size":"l","notifications":true,"recent_folders":["~/shop","/srv/data"]}}"#
        );
        assert_eq!(
            decode(bytes.as_bytes()),
            Ok(Record {
                language: Some(language),
                ..full()
            })
        );
    }
}

#[test]
fn new_languages_save_and_load_with_the_exact_tags() {
    let (dir, store) = store();
    for (language, tag) in [(Language::Ja, "ja"), (Language::ZhHans, "zh-Hans")] {
        let record = Record {
            language: Some(language),
            ..full()
        };
        store.save(&record).unwrap();
        assert_eq!(store.load(), Ok(Some(record)));
        let saved: Value =
            serde_json::from_slice(&fs::read(dir.path().join(FILE_NAME)).unwrap()).unwrap();
        assert_eq!(saved["language"], tag);
    }
}

#[test]
fn invalid_language_drops_without_affecting_the_other_fields() {
    let mut value: Value = serde_json::from_slice(&encode(&full()).unwrap()).unwrap();
    let expected = Record {
        language: None,
        ..full()
    };
    for bad in [
        json!("zh_hans"),
        json!("zh-hans"),
        json!("ZH-HANS"),
        json!("zh"),
        json!("zh-CN"),
        json!("zh-Hant"),
        json!("jp"),
        json!("JA"),
        json!(""),
        json!(1),
        json!(true),
        json!(["ja"]),
    ] {
        value["language"] = bad;
        assert_eq!(decode(value.to_string().as_bytes()).as_ref(), Ok(&expected));
    }
}

#[test]
fn notifications_are_an_optional_boolean_and_drop_independently() {
    let mut old: Value = serde_json::from_slice(&encode(&full()).unwrap()).unwrap();
    old.as_object_mut().unwrap().remove("notifications");
    let mut expected = full();
    expected.notifications = None;
    assert_eq!(decode(old.to_string().as_bytes()), Ok(expected.clone()));
    for (value, notifications) in [
        (json!("true"), None),
        (json!(1), None),
        (json!({}), None),
        (Value::Null, None),
        (json!(false), Some(false)),
        (json!(true), Some(true)),
    ] {
        old["notifications"] = value;
        expected.notifications = notifications;
        assert_eq!(decode(old.to_string().as_bytes()), Ok(expected.clone()));
    }
}

#[test]
fn invalid_appearance_fields_drop_independently() {
    for (theme, text_size, expected) in [
        (json!("neon"), json!(7), (None, None)),
        (json!("neon"), json!("s"), (None, Some(TextSize::S))),
        (json!("system"), json!(7), (Some(Theme::System), None)),
        (
            json!({"light": null}),
            json!("s"),
            (None, Some(TextSize::S)),
        ),
        (
            json!("system"),
            json!({"l": null}),
            (Some(Theme::System), None),
        ),
    ] {
        let bytes =
            json!({"version":1,"language":"th","theme":theme,"text_size":text_size}).to_string();
        let record = decode(bytes.as_bytes()).unwrap();
        assert_eq!(record.language, Some(Language::Th));
        assert_eq!((record.theme, record.text_size), expected);
    }
}

#[test]
fn full_access_is_never_loaded() {
    for sandbox in ["danger-full-access", "full-access", "full"] {
        let bytes = json!({"sandbox": sandbox}).to_string();
        assert_eq!(decode(bytes.as_bytes()).unwrap().sandbox, None, "{sandbox}");
    }
}

#[test]
fn recents_keep_at_most_five_valid_distinct_display_strings() {
    let long = "~/".to_owned() + &"a".repeat(MAX_FOLDER - 1);
    let bytes = json!({"recent_folders": [
        "~/a", "", "~/b\nx", "~/r\u{202E}tl", "~/z\u{200B}w", 3, "~/a", long, "~/b", "~/c", "~/d", "~/e", "~/f", "~/g"
    ]})
    .to_string();
    assert_eq!(
        decode(bytes.as_bytes()).unwrap().recent_folders,
        ["~/a", "~/b", "~/c", "~/d", "~/e"]
    );
    let fits = "~/".to_owned() + &"a".repeat(MAX_FOLDER - 2);
    let bytes = json!({"recent_folders": [fits.clone()]}).to_string();
    assert_eq!(decode(bytes.as_bytes()).unwrap().recent_folders, [fits]);
}

#[test]
fn a_saved_record_loads_back_and_has_exactly_the_documented_keys() {
    let (dir, store) = store();
    store.save(&full()).unwrap();
    assert_eq!(store.load(), Ok(Some(full())));
    let value: Value =
        serde_json::from_slice(&fs::read(dir.path().join(FILE_NAME)).unwrap()).unwrap();
    let mut keys: Vec<_> = value.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "language",
            "model",
            "notifications",
            "recent_folders",
            "sandbox",
            "text_size",
            "theme",
            "version"
        ]
    );
    assert_eq!(
        value,
        json!({"version":1,"language":"th","sandbox":"read-only",
            "model":"chatgpt-codex/gpt-6.2","theme":"light","text_size":"l","notifications":true,"recent_folders":["~/shop","/srv/data"]})
    );
    // Defaults are written as nulls and an empty list.
    store.save(&Record::default()).unwrap();
    let value: Value =
        serde_json::from_slice(&fs::read(dir.path().join(FILE_NAME)).unwrap()).unwrap();
    assert_eq!(
        value,
        json!({"version":1,"language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"recent_folders":[]})
    );
}

#[cfg(unix)]
#[test]
fn the_file_is_owner_only_and_a_missing_folder_is_created_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("app").join("config");
    let store = PreferencesStore::in_dir(&nested);
    store.save(&full()).unwrap();
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&nested.join(FILE_NAME)), 0o600);
    assert_eq!(mode(&nested), 0o700);
    // Replacing a file that had wider permissions still leaves an owner-only file.
    fs::set_permissions(nested.join(FILE_NAME), fs::Permissions::from_mode(0o644)).unwrap();
    store.save(&Record::default()).unwrap();
    assert_eq!(mode(&nested.join(FILE_NAME)), 0o600);
}

#[test]
fn a_failed_staged_write_leaves_the_old_file_whole_and_no_stage_behind() {
    let (dir, store) = store();
    store.save(&full()).unwrap();
    let before = fs::read(dir.path().join(FILE_NAME)).unwrap();
    let fail = || io::Error::other("injected");
    let changed = Record::default();
    for (phase, result) in [
        (
            SaveError::Write,
            store.save_with(
                &changed,
                |_, _| Err(fail()),
                File::sync_all,
                |_, _| unreachable!(),
            ),
        ),
        (
            SaveError::Sync,
            store.save_with(
                &changed,
                File::write_all,
                |_| Err(fail()),
                |_, _| unreachable!(),
            ),
        ),
        (
            SaveError::Persist,
            store.save_with(&changed, File::write_all, File::sync_all, |staged, _| {
                Err(staged)
            }),
        ),
    ] {
        assert_eq!(result, Err(phase));
        assert_eq!(fs::read(dir.path().join(FILE_NAME)).unwrap(), before);
        let entries: Vec<_> = fs::read_dir(dir.path()).unwrap().collect();
        assert_eq!(entries.len(), 1, "{phase:?}: the staged file was removed");
    }
}

#[test]
fn a_folder_that_cannot_be_created_fails_the_save() {
    let dir = tempfile::tempdir().unwrap();
    let blocker = dir.path().join("file");
    fs::write(&blocker, b"x").unwrap();
    let store = PreferencesStore::in_dir(&blocker);
    assert_eq!(store.save(&full()), Err(SaveError::Folder));
}

#[test]
fn the_worst_case_record_fits_the_size_limit() {
    // Five recents of the longest accepted length, all escaped characters.
    let worst = "\"".repeat(MAX_FOLDER);
    let record = Record {
        language: Some(Language::Th),
        sandbox: Some(SafetyPreference::WorkspaceWrite),
        model: Some("m".repeat(models::MAX_MODEL_BYTES)),
        theme: Some(Theme::System),
        text_size: Some(TextSize::L),
        notifications: Some(true),
        recent_folders: vec![worst; MAX_RECENT_FOLDERS],
    };
    let bytes = encode(&record).unwrap();
    assert!(bytes.len() <= MAX_BYTES, "{}", bytes.len());
    assert_eq!(decode(&bytes).unwrap().recent_folders.len(), 1); // deduplicated on load
}

#[test]
fn log_lines_are_fixed_text() {
    let reads = [LoadError::Read, LoadError::TooLarge, LoadError::Invalid].map(read_failed);
    let saves = [
        SaveError::TooLarge,
        SaveError::Encode,
        SaveError::Folder,
        SaveError::Stage,
        SaveError::Write,
        SaveError::Sync,
        SaveError::Persist,
    ]
    .map(save_failed);
    for line in reads.into_iter().chain(saves) {
        assert!(line.starts_with("chela-app: preferences "));
        assert!(line.ends_with('\n'));
        assert!(!line.contains('{') && !line.contains('/'));
    }
}
