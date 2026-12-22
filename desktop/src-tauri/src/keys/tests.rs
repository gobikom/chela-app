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

/// K4: the OSStatus table, and anything unknown.
#[test]
fn keychain_errors_map_to_fixed_codes() {
    assert_eq!(KeyError::from_status(-25308), KeyError::KeychainLocked);
    assert_eq!(KeyError::from_status(-25293), KeyError::KeychainDenied);
    assert_eq!(KeyError::from_status(-128), KeyError::KeychainDenied);
    assert_eq!(KeyError::from_status(-25294), KeyError::KeychainFailed);
    assert_eq!(KeyError::from_status(0), KeyError::KeychainFailed);
    assert_eq!(KeyError::from_status(i32::MIN), KeyError::KeychainFailed);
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

/// K6 (off macOS the feature is hidden; on macOS it is offered).
#[test]
fn supported_follows_the_platform() {
    assert_eq!(supported(), cfg!(target_os = "macos"));
}

/// K8: the real Keychain, with a throwaway service. Ignored by default; it can show an access
/// prompt on an unsigned build and must never touch the app's own item.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "touches the real login Keychain"]
fn real_keychain_round_trip() {
    struct Cleanup(MacKeychain);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = self.0.delete(KeyProvider::Deepseek);
        }
    }
    let service: &'static str =
        Box::leak(format!("digital.goko.chela-app.test.{}", std::process::id()).into_boxed_str());
    let guard = Cleanup(MacKeychain::with_service(service));
    let key = ApiKey::parse(KEY).unwrap();
    assert_eq!(guard.0.get(KeyProvider::Deepseek).unwrap(), None);
    guard.0.set(KeyProvider::Deepseek, &key).unwrap();
    guard.0.set(KeyProvider::Deepseek, &key).unwrap(); // replace
    assert_eq!(guard.0.get(KeyProvider::Deepseek).unwrap(), Some(key));
    guard.0.delete(KeyProvider::Deepseek).unwrap();
    guard.0.delete(KeyProvider::Deepseek).unwrap();
    assert_eq!(guard.0.get(KeyProvider::Deepseek).unwrap(), None);
}

/// The Keychain is the authority: a snapshot reads every item now, so an item added, replaced or
/// deleted outside the app is what it shows, and one pass gives one consistent answer.
#[test]
fn snapshot_reads_the_keychain_each_time() {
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

/// An unreadable Keychain stops the pass at the first error (no prompt per item) and says so.
#[test]
fn snapshot_stops_at_the_first_keychain_error() {
    let store = MemoryStore::default();
    store
        .set(KeyProvider::Anthropic, &ApiKey::parse(KEY).unwrap())
        .unwrap();
    store.failing(Some(KeyError::KeychainLocked));
    let shot = snapshot(&store);
    assert!(shot.saved.is_empty());
    assert_eq!(shot.problem, Some(KeyError::KeychainLocked));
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
        ("chela/opencode/glm-5.2", None),
        ("chela/glm-5.2", None),
    ] {
        assert_eq!(KeyProvider::of_model(model), want, "{model}");
    }
}

/// Review (this PR): a start gets only the key staged for its model's provider, once, and a
/// stage that read nothing (deleted item, unreadable Keychain) supplies no key.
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
    store.failing(Some(KeyError::KeychainDenied));
    stage.stage(&store, &KeyProvider::ALL);
    assert!(
        env("gpt-6").is_empty(),
        "an unreadable Keychain stages nothing"
    );
}
