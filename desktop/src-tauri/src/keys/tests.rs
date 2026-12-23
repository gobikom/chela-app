use super::*;
use std::collections::HashMap;
use std::sync::Mutex;

const KEY: &str = "sk-test-SECRETVALUE-a1F4";

/// The only store any unit test uses: in memory, with an injectable failure.
#[derive(Default)]
pub(crate) struct MemoryStore {
    items: Mutex<HashMap<KeyProvider, String>>,
    fail: Mutex<Option<KeyError>>,
}

impl MemoryStore {
    pub(crate) fn failing(&self, e: Option<KeyError>) {
        *self.fail.lock().unwrap() = e;
    }

    pub(crate) fn holds(&self, p: KeyProvider) -> bool {
        self.items.lock().unwrap().contains_key(&p)
    }

    fn check(&self) -> Result<(), KeyError> {
        self.fail.lock().unwrap().map_or(Ok(()), Err)
    }
}

impl SecretStore for MemoryStore {
    fn get(&self, p: KeyProvider) -> Result<Option<ApiKey>, KeyError> {
        self.check()?;
        let items = self.items.lock().unwrap();
        items.get(&p).map(|v| ApiKey::parse(v)).transpose()
    }
    fn set(&self, p: KeyProvider, key: &ApiKey) -> Result<(), KeyError> {
        self.check()?;
        self.items
            .lock()
            .unwrap()
            .insert(p, key.expose().to_owned());
        Ok(())
    }
    fn delete(&self, p: KeyProvider) -> Result<(), KeyError> {
        self.check()?;
        self.items.lock().unwrap().remove(&p);
        Ok(())
    }
}

/// K1: neither the key nor a request holding it prints any part of the value.
#[test]
fn debug_redacts() {
    let key = ApiKey::parse(KEY).unwrap();
    let shown = format!("{key:?}");
    assert_eq!(shown, "ApiKey(****)");
    assert!(!shown.contains("SECRET") && !shown.contains("a1F4"));
}

/// K7
#[test]
fn parse_rejects_bad_keys() {
    for bad in [
        "",
        "   ",
        "has space",
        "line\nbreak",
        "nul\0byte",
        "tab\there",
        "naïve-key",
        &"k".repeat(513),
    ] {
        assert_eq!(ApiKey::parse(bad).err(), Some(KeyError::Invalid), "{bad:?}");
    }
    assert_eq!(ApiKey::parse("  sk-abc\n").unwrap().expose(), "sk-abc");
    assert!(ApiKey::parse(&"k".repeat(512)).is_ok());
}

#[test]
fn last4_only_for_long_keys() {
    assert_eq!(ApiKey::parse(KEY).unwrap().last4().as_deref(), Some("a1F4"));
    assert_eq!(ApiKey::parse("sk-short").unwrap().last4(), None);
    assert_eq!(ApiKey::parse("abcdefghijk").unwrap().last4(), None);
    assert_eq!(
        ApiKey::parse("abcdefghijkl").unwrap().last4().as_deref(),
        Some("ijkl")
    );
}

#[test]
fn launch_env_names_are_the_bridge_allowlist() {
    for p in KeyProvider::ALL {
        assert!(chela_bridge::wire::LAUNCH_ENV_NAMES.contains(&p.env()));
    }
    // And no name the bridge lets through is missing here: the two lists cannot drift apart.
    assert_eq!(
        KeyProvider::ALL.len(),
        chela_bridge::wire::LAUNCH_ENV_NAMES.len()
    );
    assert_eq!(
        KeyProvider::of_model("claude-sonnet-5"),
        Some(KeyProvider::Anthropic)
    );
    assert_eq!(KeyProvider::of_model("agent/claude-sonnet-5"), None);
}

/// K6: keys are offered on macOS only, and only once the data folder is known (owner decision for #476:
/// Linux and Windows desktop builds are not shipped yet).
#[test]
fn supported_once_initialised_on_macos_only() {
    assert!(!offered(false));
    assert_eq!(offered(true), cfg!(target_os = "macos"));
}

/// K8: the real Keychain, with a throwaway service. Ignored by default; it can show an access
/// prompt on an unsigned build and must never touch the app's own item.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "touches the real login Keychain"]
fn real_keychain_migration_round_trip() {
    struct Cleanup(LegacyKeychain);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = self.0.delete(KeyProvider::Deepseek);
        }
    }
    let service: &'static str =
        Box::leak(format!("digital.goko.chela-app.test.{}", std::process::id()).into_boxed_str());
    let guard = Cleanup(LegacyKeychain::with_service(service));
    // The legacy store reads and deletes only; a key put there by an earlier version is read back.
    assert_eq!(guard.0.get(KeyProvider::Deepseek).unwrap(), None);
    assert_eq!(
        guard
            .0
            .set(KeyProvider::Deepseek, &ApiKey::parse(KEY).unwrap()),
        Err(KeyError::Unsupported)
    );
    guard.0.delete(KeyProvider::Deepseek).unwrap(); // a missing item is success
    assert_eq!(guard.0.get(KeyProvider::Deepseek).unwrap(), None);
}

/// The file is the authority: a snapshot reads every key now, so an item added, replaced or
/// deleted outside the app is what it shows, and one pass gives one consistent answer.
#[test]
fn snapshot_reads_the_store_each_time() {
    let store = MemoryStore::default();
    let key = ApiKey::parse(KEY).unwrap();
    store.set(KeyProvider::Anthropic, &key).unwrap();
    store.set(KeyProvider::Openai, &key).unwrap();
    let first = snapshot(&store);
    assert_eq!(first.saved.len(), 2);
    assert!(first.has(KeyProvider::Openai) && first.problem.is_none());
    store.delete(KeyProvider::Openai).unwrap();
    store
        .set(
            KeyProvider::Anthropic,
            &ApiKey::parse("sk-test-NEWER-c3H6").unwrap(),
        )
        .unwrap();
    let second = snapshot(&store);
    assert_eq!(
        second.saved,
        [(KeyProvider::Anthropic, Some("c3H6".into()))]
    );
    assert!(!second.has(KeyProvider::Openai));
}

/// An unreadable store stops the pass at the first error  and says so.
#[test]
fn snapshot_stops_at_the_first_store_error() {
    let store = MemoryStore::default();
    store
        .set(KeyProvider::Anthropic, &ApiKey::parse(KEY).unwrap())
        .unwrap();
    store.failing(Some(KeyError::StoreFailed));
    let shot = snapshot(&store);
    assert!(shot.saved.is_empty());
    assert_eq!(shot.problem, Some(KeyError::StoreFailed));
}

/// The routing every provider decision shares follows chela v1.56.0: one leading `chela/` is
/// dropped first, so a prefixed OpenAI model uses the OpenAI key, never the Anthropic one.
#[test]
fn prefixed_models_pick_the_same_key_as_chela_routes() {
    for (model, want) in [
        ("gpt-6", Some(KeyProvider::Openai)),
        ("chela/gpt-6", Some(KeyProvider::Openai)),
        ("chela/claude-sonnet-5", Some(KeyProvider::Anthropic)),
        ("chela/deepseek-v4-pro", Some(KeyProvider::Deepseek)),
        ("deepseek-v4-pro", Some(KeyProvider::Deepseek)),
        ("agent/claude-sonnet-5", None),
        ("chela/agent/claude-sonnet-5", None),
        ("chela/grok-sub/grok-4.7", None),
        ("chela/chatgpt-codex/gpt-5.5", None),
        ("chela/opencode/glm-5.2", Some(KeyProvider::Opencode)),
        ("opencode/deepseek-v4.1-flash", Some(KeyProvider::Opencode)),
        ("chela/glm-5.2", None),
    ] {
        assert_eq!(KeyProvider::of_model(model), want, "{model}");
    }
}

/// Review (this PR): a start gets only the key staged for its model's provider, once, and a
/// stage that read nothing (deleted item, unreadable store) supplies no key.
#[test]
fn a_stage_hands_one_key_to_one_start() {
    let store = MemoryStore::default();
    let key = ApiKey::parse(KEY).unwrap();
    for p in KeyProvider::ALL {
        store.set(p, &key).unwrap();
    }
    let stage: &'static Stage = Box::leak(Box::default());
    let env = launch_env_with(stage);
    assert!(
        env("claude-sonnet-5").is_empty(),
        "nothing staged, nothing supplied"
    );
    stage.stage(&store, &KeyProvider::ALL);
    assert_eq!(env("chela/gpt-6"), [("OPENAI_API_KEY", KEY.to_owned())]);
    assert!(env("chela/gpt-6").is_empty(), "once");
    assert!(env("agent/claude-sonnet-5").is_empty());
    assert!(env("grok-sub/grok-4.7").is_empty());
    assert_eq!(
        env("opencode/deepseek-v4.1-flash"),
        [("OPENCODE_API_KEY", KEY.to_owned())],
        "an OpenCode model gets the OpenCode key only, not DeepSeek's"
    );
    assert_eq!(
        env("claude-sonnet-5"),
        [("ANTHROPIC_API_KEY", KEY.to_owned())]
    );
    // Only the asked-for providers are read; a deleted item is not staged; a clear drops the rest.
    store.delete(KeyProvider::Anthropic).unwrap();
    stage.stage(&store, &[KeyProvider::Anthropic, KeyProvider::Deepseek]);
    assert!(env("claude-sonnet-5").is_empty());
    assert!(env("gpt-6").is_empty(), "openai was not asked for");
    stage.clear();
    assert!(env("deepseek-v4-pro").is_empty());
    store.failing(Some(KeyError::StoreFailed));
    stage.stage(&store, &KeyProvider::ALL);
    assert!(
        env("gpt-6").is_empty(),
        "an unreadable store stages nothing"
    );
}

// ---- the key file (#476) --------------------------------------------------------------------------------------

fn file_in(dir: &std::path::Path) -> FileStore {
    FileStore::new(dir.join("data").join(FILE_NAME))
}

fn key(text: &str) -> ApiKey {
    ApiKey::parse(text).unwrap()
}

#[cfg(unix)]
fn mode(path: &std::path::Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

/// B1: the first save creates the folder and the file, owner-only.
#[cfg(unix)]
#[test]
fn first_save_creates_owner_only_dir_and_file() {
    let tmp = tempfile::tempdir().unwrap();
    let store = file_in(tmp.path());
    assert_eq!(store.get(KeyProvider::Openai), Ok(None));
    assert!(!store.path.exists(), "a read creates nothing");
    store.set(KeyProvider::Openai, &key(KEY)).unwrap();
    assert_eq!(mode(&store.path), 0o600);
    assert_eq!(mode(store.path.parent().unwrap()), 0o700);
    assert_eq!(store.get(KeyProvider::Openai).unwrap(), Some(key(KEY)));
    let on_disk: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&store.path).unwrap()).unwrap();
    assert_eq!(
        on_disk,
        serde_json::json!({"version": 1, "keys": {"openai": KEY}})
    );
}

/// #482: the OpenCode key is its own record in the file; an older file without it still reads.
#[test]
fn opencode_round_trips_in_the_file() {
    let tmp = tempfile::tempdir().unwrap();
    let store = file_in(tmp.path());
    store.set(KeyProvider::Openai, &key(KEY)).unwrap();
    assert_eq!(
        store.get(KeyProvider::Opencode),
        Ok(None),
        "an older file has no record for it"
    );
    store
        .set(KeyProvider::Opencode, &key("sk-test-OC-a1F4"))
        .unwrap();
    assert_eq!(
        store.get(KeyProvider::Opencode).unwrap(),
        Some(key("sk-test-OC-a1F4"))
    );
    assert_eq!(store.get(KeyProvider::Openai).unwrap(), Some(key(KEY)));
    let on_disk: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&store.path).unwrap()).unwrap();
    assert_eq!(on_disk["keys"]["opencode"], "sk-test-OC-a1F4");
    store.delete(KeyProvider::Opencode).unwrap();
    assert_eq!(store.get(KeyProvider::Opencode), Ok(None));
    assert_eq!(store.get(KeyProvider::Openai).unwrap(), Some(key(KEY)));
}

/// B2: a loosened folder or file is repaired by the next write.
#[cfg(unix)]
#[test]
fn write_repairs_loose_modes() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let store = file_in(tmp.path());
    store.set(KeyProvider::Openai, &key(KEY)).unwrap();
    let dir = store.path.parent().unwrap();
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(&store.path, std::fs::Permissions::from_mode(0o644)).unwrap();
    store
        .set(KeyProvider::Anthropic, &key("sk-test-OTHER-b2C3"))
        .unwrap();
    assert_eq!((mode(dir), mode(&store.path)), (0o700, 0o600));
}

/// B3: a failure at any step leaves the old file whole and no staged file behind.
#[test]
fn failed_write_keeps_old_file_and_no_temp() {
    let tmp = tempfile::tempdir().unwrap();
    let store = file_in(tmp.path());
    store.set(KeyProvider::Openai, &key(KEY)).unwrap();
    let before = std::fs::read(&store.path).unwrap();
    let mut next = store.read_record().unwrap();
    next.insert(KeyProvider::Anthropic, key("sk-test-OTHER-b2C3"));
    let boom = || io::Error::other("injected");
    let attempts: [Box<dyn Fn() -> Result<(), KeyError>>; 3] = [
        Box::new(|| {
            store.write_record_with(
                &next,
                |_, _| Err(boom()),
                |f| f.sync_all(),
                |s, p| s.persist(p).map(drop).map_err(|e| e.file),
            )
        }),
        Box::new(|| {
            store.write_record_with(
                &next,
                io::Write::write_all,
                |_| Err(boom()),
                |s, p| s.persist(p).map(drop).map_err(|e| e.file),
            )
        }),
        Box::new(|| {
            store.write_record_with(&next, io::Write::write_all, |f| f.sync_all(), |s, _| Err(s))
        }),
    ];
    for attempt in attempts {
        assert_eq!(attempt(), Err(KeyError::StoreFailed));
        assert_eq!(std::fs::read(&store.path).unwrap(), before);
        let names: Vec<_> = std::fs::read_dir(store.path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(
            names,
            [std::ffi::OsString::from(FILE_NAME)],
            "no staged file left"
        );
    }
}

/// B4: a corrupt, oversized or odd file reads as unreadable (no key), and a Save replaces it.
#[test]
fn corrupt_file_reads_fail_closed_and_save_replaces_it() {
    let big = vec![b' '; (FILE_MAX + 1) as usize];
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("garbage", b"not json {{".to_vec()),
        ("array", b"[]".to_vec()),
        ("no version", br#"{"keys":{}}"#.to_vec()),
        ("version 2", br#"{"version":2,"keys":{}}"#.to_vec()),
        ("keys not an object", br#"{"version":1,"keys":[]}"#.to_vec()),
        (
            "bad key",
            br#"{"version":1,"keys":{"openai":"has space"}}"#.to_vec(),
        ),
        (
            "key not a string",
            br#"{"version":1,"keys":{"openai":5}}"#.to_vec(),
        ),
        ("oversized", big),
        ("empty", Vec::new()),
    ];
    for (name, bytes) in cases {
        let tmp = tempfile::tempdir().unwrap();
        let store = file_in(tmp.path());
        std::fs::create_dir_all(store.path.parent().unwrap()).unwrap();
        std::fs::write(&store.path, &bytes).unwrap();
        assert_eq!(
            store.get(KeyProvider::Openai),
            Err(KeyError::StoreUnreadable),
            "{name}"
        );
        assert_eq!(
            snapshot(&store).problem,
            Some(KeyError::StoreUnreadable),
            "{name}"
        );
        store.set(KeyProvider::Anthropic, &key(KEY)).unwrap();
        assert_eq!(
            store.get(KeyProvider::Anthropic).unwrap(),
            Some(key(KEY)),
            "{name}"
        );
        assert_eq!(store.get(KeyProvider::Openai), Ok(None), "{name}");
    }
    // Providers this app does not know are ignored, not an error.
    let tmp = tempfile::tempdir().unwrap();
    let store = file_in(tmp.path());
    std::fs::create_dir_all(store.path.parent().unwrap()).unwrap();
    std::fs::write(
        &store.path,
        format!(r#"{{"version":1,"keys":{{"zai":"x","openai":"{KEY}"}}}}"#),
    )
    .unwrap();
    assert_eq!(store.get(KeyProvider::Openai).unwrap(), Some(key(KEY)));
}

/// B5: two saves for different providers at once both survive.
#[test]
fn concurrent_saves_keep_both_keys() {
    let tmp = tempfile::tempdir().unwrap();
    let store = std::sync::Arc::new(file_in(tmp.path()));
    for _ in 0..20 {
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let handles: Vec<_> = [
            (KeyProvider::Anthropic, "sk-test-AAAA-a1F4"),
            (KeyProvider::Openai, "sk-test-BBBB-b2C3"),
        ]
        .into_iter()
        .map(|(p, k)| {
            let (store, barrier) = (store.clone(), barrier.clone());
            std::thread::spawn(move || {
                barrier.wait();
                store.set(p, &key(k)).unwrap();
            })
        })
        .collect();
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(
            store.get(KeyProvider::Anthropic).unwrap(),
            Some(key("sk-test-AAAA-a1F4"))
        );
        assert_eq!(
            store.get(KeyProvider::Openai).unwrap(),
            Some(key("sk-test-BBBB-b2C3"))
        );
        store.delete(KeyProvider::Anthropic).unwrap();
        store.delete(KeyProvider::Openai).unwrap();
    }
}

/// B6: a link is never followed for reading; a Save replaces the link itself.
#[cfg(unix)]
#[test]
fn symlink_is_not_followed() {
    let tmp = tempfile::tempdir().unwrap();
    let store = file_in(tmp.path());
    let target = tmp.path().join("elsewhere.json");
    std::fs::write(
        &target,
        format!(r#"{{"version":1,"keys":{{"openai":"{KEY}"}}}}"#),
    )
    .unwrap();
    std::fs::create_dir_all(store.path.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&target, &store.path).unwrap();
    assert_eq!(
        store.get(KeyProvider::Openai),
        Err(KeyError::StoreUnreadable)
    );
    store
        .set(KeyProvider::Anthropic, &key("sk-test-OTHER-b2C3"))
        .unwrap();
    assert!(
        std::fs::symlink_metadata(&store.path)
            .unwrap()
            .file_type()
            .is_file()
    );
    assert_eq!(store.get(KeyProvider::Openai), Ok(None));
    assert!(
        std::fs::read_to_string(&target).unwrap().contains(KEY),
        "the link's target is untouched"
    );
}

/// A data folder that is a link is refused for reads and saves; nothing is written or chmod-ed behind it.
#[cfg(unix)]
#[test]
fn symlinked_data_folder_is_refused() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::set_permissions(&project, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(
        project.join(FILE_NAME),
        format!(r#"{{"version":1,"keys":{{"openai":"{KEY}"}}}}"#),
    )
    .unwrap();
    let store = file_in(tmp.path());
    std::os::unix::fs::symlink(&project, store.path.parent().unwrap()).unwrap();
    assert_eq!(store.get(KeyProvider::Openai), Err(KeyError::StoreFailed));
    assert_eq!(
        store.set(KeyProvider::Anthropic, &key("sk-test-OTHER-b2C3")),
        Err(KeyError::StoreFailed)
    );
    assert_eq!(
        store.delete(KeyProvider::Openai),
        Err(KeyError::StoreFailed)
    );
    assert_eq!(mode(&project), 0o755, "the target's mode is untouched");
    let mut names: Vec<_> = std::fs::read_dir(&project)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, [FILE_NAME], "nothing was added behind the link");
    assert!(
        std::fs::read_to_string(project.join(FILE_NAME))
            .unwrap()
            .contains(KEY)
    );
}

/// S1: staged files an earlier run left (a crash before the rename) are swept before the next write,
/// and only files of the staging name are touched.
#[test]
fn orphaned_staged_files_are_swept() {
    let tmp = tempfile::tempdir().unwrap();
    let store = file_in(tmp.path());
    store.set(KeyProvider::Openai, &key(KEY)).unwrap();
    let dir = store.path.parent().unwrap();
    let orphan = dir.join(format!("{STAGED_PREFIX}abc123{STAGED_SUFFIX}"));
    std::fs::write(&orphan, format!("old {KEY}")).unwrap();
    let other = dir.join("notes.tmp");
    std::fs::write(&other, "mine").unwrap();
    store.delete(KeyProvider::Openai).unwrap();
    assert!(!orphan.exists(), "the orphan was removed");
    assert!(other.exists(), "an unrelated file stays");
    let left = std::fs::read_to_string(&store.path).unwrap();
    assert!(!left.contains(KEY));
}

/// The Keychain move gives up at its bound: a job that never answers is a failed move and the start goes on.
#[test]
fn a_keychain_move_that_never_answers_is_a_failed_move() {
    let (release, hold) = std::sync::mpsc::channel::<()>();
    let got = run_bounded(
        move || {
            let _ = hold.recv(); // blocks until the test lets go
            None
        },
        std::time::Duration::from_millis(20),
    );
    assert_eq!(got, Some(KeyNotice::KeychainMoveFailed));
    let _ = release.send(());
    assert_eq!(
        run_bounded(|| None, std::time::Duration::from_secs(30)),
        None
    );
}

/// B10: a reader that never locks sees a whole record at every moment of a run of saves.
#[test]
fn reads_see_whole_records() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let tmp = tempfile::tempdir().unwrap();
    let store = std::sync::Arc::new(file_in(tmp.path()));
    store.set(KeyProvider::Anthropic, &key(KEY)).unwrap();
    let done = std::sync::Arc::new(AtomicBool::new(false));
    let reader = {
        let (store, done) = (store.clone(), done.clone());
        std::thread::spawn(move || {
            let mut reads = 0u32;
            while !done.load(Ordering::SeqCst) {
                assert_eq!(store.get(KeyProvider::Anthropic).unwrap(), Some(key(KEY)));
                reads += 1;
            }
            reads
        })
    };
    for i in 0..50 {
        store
            .set(
                KeyProvider::Openai,
                &key(&format!("sk-test-N{i:02}-zz{i:02}")),
            )
            .unwrap();
    }
    done.store(true, Ordering::SeqCst);
    assert!(reader.join().unwrap() > 0);
}

/// A remove of a key that is not there creates nothing; removing the last key leaves a valid empty record.
#[test]
fn delete_is_idempotent_and_creates_no_file() {
    let tmp = tempfile::tempdir().unwrap();
    let store = file_in(tmp.path());
    store.delete(KeyProvider::Openai).unwrap();
    assert!(!store.path.exists());
    store.set(KeyProvider::Openai, &key(KEY)).unwrap();
    store.delete(KeyProvider::Openai).unwrap();
    store.delete(KeyProvider::Openai).unwrap();
    assert_eq!(store.get(KeyProvider::Openai), Ok(None));
    assert_eq!(snapshot(&store).saved, []);
}

/// Invariant: no Debug rendering or error of the file store holds a key value, and only `api-keys.json`
/// exists in the folder it was given.
#[test]
fn file_store_debug_and_errors_hold_no_value() {
    let tmp = tempfile::tempdir().unwrap();
    let store = file_in(tmp.path());
    store.set(KeyProvider::Anthropic, &key(KEY)).unwrap();
    let shot = snapshot(&store);
    let record = store.read_record().unwrap();
    for shown in [
        format!("{record:?}"),
        format!("{:?}", shot.saved),
        format!("{:?}", shot.problem),
    ] {
        // The last four are the one thing the page may show; the value itself never is.
        assert!(!shown.contains("SECRET"), "{shown}");
    }
    assert_eq!(format!("{record:?}"), "{Anthropic: ApiKey(****)}");
    // A corrupt file holding the key text: the error is a fixed code, never the text.
    std::fs::write(
        &store.path,
        format!("{{\"version\":1,\"keys\":{{\"openai\":\"{KEY} x\"}}}}"),
    )
    .unwrap();
    let err = store.get(KeyProvider::Openai).unwrap_err();
    assert_eq!(err, KeyError::StoreUnreadable);
    assert!(!format!("{err:?}{}", err.code()).contains("SECRET"));
}

#[test]
fn file_lives_in_the_given_dir_only() {
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let store = file_in(tmp.path());
    store.set(KeyProvider::Openai, &key(KEY)).unwrap();
    store
        .set(KeyProvider::Anthropic, &key("sk-test-OTHER-b2C3"))
        .unwrap();
    store.delete(KeyProvider::Openai).unwrap();
    let names = |dir: &std::path::Path| -> Vec<String> {
        let mut v: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        v.sort();
        v
    };
    assert_eq!(names(&tmp.path().join("data")), [FILE_NAME]);
    assert!(names(&project).is_empty());
    assert_eq!(names(tmp.path()), ["data", "project"]);
}

// ---- the Keychain move (#476) ---------------------------------------------------------------------------------

fn far() -> Instant {
    Instant::now() + std::time::Duration::from_secs(3600)
}

/// A legacy store whose read waits for the test (it says when it is inside).
struct HeldLegacy {
    inner: MemoryStore,
    entered: std::sync::mpsc::Sender<()>,
    release: Mutex<std::sync::mpsc::Receiver<()>>,
}

impl SecretStore for HeldLegacy {
    fn get(&self, p: KeyProvider) -> Result<Option<ApiKey>, KeyError> {
        let value = self.inner.get(p);
        let _ = self.entered.send(());
        let _ = self.release.lock().unwrap().recv();
        value
    }
    fn set(&self, p: KeyProvider, k: &ApiKey) -> Result<(), KeyError> {
        self.inner.set(p, k)
    }
    fn delete(&self, p: KeyProvider) -> Result<(), KeyError> {
        self.inner.delete(p)
    }
}

fn held(
    provider: KeyProvider,
) -> (
    HeldLegacy,
    std::sync::mpsc::Receiver<()>,
    std::sync::mpsc::Sender<()>,
) {
    let (entered, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release) = std::sync::mpsc::channel();
    let inner = MemoryStore::default();
    inner.set(provider, &key(KEY)).unwrap();
    (
        HeldLegacy {
            inner,
            entered,
            release: Mutex::new(release),
        },
        entered_rx,
        release_tx,
    )
}

/// A move that missed its deadline writes nothing: a Save and a Remove that happened while its legacy read
/// was held stay the last word, the slot stays empty and the Keychain item is not deleted.
#[test]
fn a_late_migration_cannot_restore_a_removed_key() {
    let tmp = tempfile::tempdir().unwrap();
    let file = file_in(tmp.path());
    let (legacy, entered, release) = held(KeyProvider::Anthropic);
    let deadline = Instant::now() + std::time::Duration::from_millis(5);
    std::thread::scope(|scope| {
        let job = scope.spawn(|| migrate(&file, &legacy, deadline));
        entered.recv().unwrap(); // the legacy read is held (from here on the deadline passes)
        file.set(KeyProvider::Anthropic, &key("sk-test-NEWER-c3H6"))
            .unwrap();
        file.delete(KeyProvider::Anthropic).unwrap();
        release.send(()).unwrap();
        drop(release); // later providers' reads are not held
        assert_eq!(job.join().unwrap(), None);
    });
    assert_eq!(file.get(KeyProvider::Anthropic), Ok(None));
    assert!(
        legacy.inner.holds(KeyProvider::Anthropic),
        "the Keychain item is kept"
    );
}

/// The write counter alone is enough: even inside the deadline, a Save or Remove since launch wins.
#[test]
fn a_migration_never_overwrites_a_save_or_remove_since_launch() {
    for save_then_remove in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let file = file_in(tmp.path());
        let (legacy, entered, release) = held(KeyProvider::Openai);
        std::thread::scope(|scope| {
            let job = scope.spawn(|| migrate(&file, &legacy, far()));
            entered.recv().unwrap();
            if save_then_remove {
                file.set(KeyProvider::Openai, &key("sk-test-NEWER-c3H6"))
                    .unwrap();
            }
            file.delete(KeyProvider::Openai).unwrap();
            release.send(()).unwrap();
            drop(release);
            assert_eq!(job.join().unwrap(), None);
        });
        assert_eq!(file.get(KeyProvider::Openai), Ok(None));
        assert!(legacy.inner.holds(KeyProvider::Openai));
    }
}

/// B7: a legacy key the file lacks is copied, then the legacy item is deleted.
#[test]
fn migration_copies_then_deletes() {
    let (file, legacy) = (MemoryStore::default(), MemoryStore::default());
    legacy.set(KeyProvider::Anthropic, &key(KEY)).unwrap();
    legacy
        .set(KeyProvider::Deepseek, &key("sk-test-DDDD-d4E5"))
        .unwrap();
    assert_eq!(migrate(&file, &legacy, far()), None);
    assert_eq!(file.get(KeyProvider::Anthropic).unwrap(), Some(key(KEY)));
    assert_eq!(
        file.get(KeyProvider::Deepseek).unwrap(),
        Some(key("sk-test-DDDD-d4E5"))
    );
    assert!(!legacy.holds(KeyProvider::Anthropic) && !legacy.holds(KeyProvider::Deepseek));
    assert_eq!(
        migrate(&file, &legacy, far()),
        None,
        "a second run has nothing to do"
    );
}

/// B8: the file wins when it already has a key; the legacy item is still removed.
#[test]
fn migration_keeps_file_key() {
    let (file, legacy) = (MemoryStore::default(), MemoryStore::default());
    file.set(KeyProvider::Anthropic, &key("sk-test-NEWER-c3H6"))
        .unwrap();
    legacy.set(KeyProvider::Anthropic, &key(KEY)).unwrap();
    assert_eq!(migrate(&file, &legacy, far()), None);
    assert_eq!(
        file.get(KeyProvider::Anthropic).unwrap(),
        Some(key("sk-test-NEWER-c3H6"))
    );
    assert!(!legacy.holds(KeyProvider::Anthropic));
}

/// B9: a legacy read or delete failure, or a file write failure, is a fixed status and loses nothing.
#[test]
fn migration_failure_is_a_status() {
    let (file, legacy) = (MemoryStore::default(), MemoryStore::default());
    legacy.set(KeyProvider::Anthropic, &key(KEY)).unwrap();
    legacy.failing(Some(KeyError::StoreFailed));
    assert_eq!(
        migrate(&file, &legacy, far()),
        Some(KeyNotice::KeychainMoveFailed)
    );
    legacy.failing(None);
    assert!(legacy.holds(KeyProvider::Anthropic) && !file.holds(KeyProvider::Anthropic));
    // The file cannot be written: the legacy key stays.
    file.failing(Some(KeyError::StoreFailed));
    assert_eq!(
        migrate(&file, &legacy, far()),
        Some(KeyNotice::KeychainMoveFailed)
    );
    file.failing(None);
    assert!(legacy.holds(KeyProvider::Anthropic) && !file.holds(KeyProvider::Anthropic));
    // Retried on the next launch.
    assert_eq!(migrate(&file, &legacy, far()), None);
    assert!(file.holds(KeyProvider::Anthropic) && !legacy.holds(KeyProvider::Anthropic));
}

/// An unreadable file is replaced by the moved key (it held nothing readable).
#[test]
fn migration_replaces_an_unreadable_file() {
    let tmp = tempfile::tempdir().unwrap();
    let file = file_in(tmp.path());
    std::fs::create_dir_all(file.path.parent().unwrap()).unwrap();
    std::fs::write(&file.path, b"garbage").unwrap();
    let legacy = MemoryStore::default();
    legacy.set(KeyProvider::Openai, &key(KEY)).unwrap();
    assert_eq!(migrate(&file, &legacy, far()), None);
    assert_eq!(file.get(KeyProvider::Openai).unwrap(), Some(key(KEY)));
}

#[test]
fn error_and_notice_codes_are_fixed_words() {
    for (e, word) in [
        (KeyError::Invalid, "invalid"),
        (KeyError::StoreFailed, "store_failed"),
        (KeyError::StoreUnreadable, "store_unreadable"),
        (KeyError::Unsupported, "unsupported"),
    ] {
        assert_eq!(e.code(), word);
        assert_eq!(serde_json::to_value(e).unwrap(), word);
    }
    assert_eq!(
        serde_json::to_value(KeyNotice::KeychainMoveFailed).unwrap(),
        "keychain_move_failed"
    );
}
