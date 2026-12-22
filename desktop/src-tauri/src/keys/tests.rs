use super::*;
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

/// K5: remove clears the store and the cache, so the next spawn has no variable.
#[test]
fn remove_clears_store_cache_and_env() {
    let (store, cache) = (MemoryStore::default(), KeyCache::default());
    let key = ApiKey::parse(KEY).unwrap();
    store.set(KeyProvider::Openai, &key).unwrap();
    cache.insert(KeyProvider::Openai, key).unwrap();
    assert_eq!(
        cache
            .credential(&store, Some(KeyProvider::Openai))
            .unwrap()
            .pair,
        Some(("OPENAI_API_KEY", KEY.to_owned()))
    );
    store.delete(KeyProvider::Openai).unwrap();
    cache.remove(KeyProvider::Openai).unwrap();
    assert!(!store.holds(KeyProvider::Openai));
    assert!(
        cache
            .credential(&store, Some(KeyProvider::Openai))
            .unwrap()
            .pair
            .is_none()
            && cache.saved().is_empty()
    );
    // A missing item is success.
    store.delete(KeyProvider::Openai).unwrap();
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

/// Launch read: a good item loads; a Keychain error leaves the cache empty (fail closed) and
/// is remembered once, without reading further items.
#[test]
fn load_reads_items_and_fails_closed_on_error() {
    let (store, cache) = (MemoryStore::default(), KeyCache::default());
    store
        .set(KeyProvider::Anthropic, &ApiKey::parse(KEY).unwrap())
        .unwrap();
    cache.load(&store);
    assert_eq!(
        cache.saved(),
        [(KeyProvider::Anthropic, Some("a1F4".into()))]
    );
    assert_eq!(cache.problem(), None);
    store.failing(Some(KeyError::KeychainLocked));
    cache.load(&store);
    assert_eq!(cache.problem(), Some(KeyError::KeychainLocked));
    // A failed re-read drops nothing already held, and a good one clears the problem.
    assert_eq!(
        cache.saved(),
        [(KeyProvider::Anthropic, Some("a1F4".into()))]
    );
    store.failing(None);
    cache.load(&store);
    assert_eq!(cache.problem(), None);
    // At launch a failure leaves nothing in the cache (fail closed).
    let fresh = KeyCache::default();
    store.failing(Some(KeyError::KeychainDenied));
    fresh.load(&store);
    assert!(fresh.saved().is_empty());
    assert_eq!(fresh.problem(), Some(KeyError::KeychainDenied));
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

/// Review 2: a reload reconciles the cache with the Keychain: an item that is missing is evicted,
/// one replaced outside the app is taken, and a failed read keeps what was held (the credential
/// read, not the cache, decides what a child gets).
#[test]
fn load_evicts_items_missing_from_the_keychain() {
    let (store, cache) = (MemoryStore::default(), KeyCache::default());
    let key = ApiKey::parse(KEY).unwrap();
    store.set(KeyProvider::Anthropic, &key).unwrap();
    store.set(KeyProvider::Openai, &key).unwrap();
    cache.load(&store);
    assert_eq!(cache.saved().len(), 2);
    store.delete(KeyProvider::Openai).unwrap();
    store
        .set(
            KeyProvider::Anthropic,
            &ApiKey::parse("sk-test-NEWER-c3H6").unwrap(),
        )
        .unwrap();
    let before = cache.generation();
    cache.load(&store);
    assert_eq!(
        cache.saved(),
        [(KeyProvider::Anthropic, Some("c3H6".into()))]
    );
    assert!(cache.generation() > before);
    // Nothing changed: the generation stays.
    let steady = cache.generation();
    cache.load(&store);
    assert_eq!(cache.generation(), steady);
}

/// Review 2 and 1: the credential is read from the Keychain when it is needed, only for the
/// provider asked for; a missing item gives nothing and evicts, an unreadable Keychain is an error.
#[test]
fn credential_is_read_from_the_keychain_for_one_provider() {
    let (store, cache) = (MemoryStore::default(), KeyCache::default());
    let key = ApiKey::parse(KEY).unwrap();
    store.set(KeyProvider::Anthropic, &key).unwrap();
    store.set(KeyProvider::Openai, &key).unwrap();
    cache.load(&store);
    let got = cache.credential(&store, Some(KeyProvider::Openai)).unwrap();
    assert_eq!(got.pair, Some(("OPENAI_API_KEY", KEY.to_owned())));
    // A model with no stored provider key gets nothing, whatever is saved.
    let none = cache.credential(&store, None).unwrap();
    assert!(none.pair.is_none());
    store.delete(KeyProvider::Openai).unwrap();
    let gone = cache.credential(&store, Some(KeyProvider::Openai)).unwrap();
    assert!(gone.pair.is_none() && !cache.has(KeyProvider::Openai));
    assert!(
        gone.generation > got.generation,
        "the change is a new generation"
    );
    store.failing(Some(KeyError::KeychainDenied));
    assert_eq!(
        cache.credential(&store, Some(KeyProvider::Anthropic)).err(),
        Some(KeyError::KeychainDenied)
    );
    assert!(
        cache.has(KeyProvider::Anthropic),
        "a failed read evicts nothing"
    );
}

/// Review 1: the bridge asks for the key of the task's model only.
#[test]
fn launch_env_supplies_only_the_models_own_key() {
    let store = MemoryStore::default();
    let key = ApiKey::parse(KEY).unwrap();
    for p in KeyProvider::ALL {
        store.set(p, &key).unwrap();
    }
    let store = Arc::new(store);
    let cache: &'static KeyCache = Box::leak(Box::default());
    cache.load(store.as_ref());
    let env = launch_env_with(store.clone(), cache);
    assert_eq!(
        env("claude-sonnet-5"),
        [("ANTHROPIC_API_KEY", KEY.to_owned())]
    );
    assert_eq!(env("gpt-6"), [("OPENAI_API_KEY", KEY.to_owned())]);
    assert!(env("agent/claude-sonnet-5").is_empty());
    assert!(env("grok-sub/grok-4").is_empty());
    // Deleted outside the app: the next spawn gets nothing. Unreadable: nothing either.
    store.delete(KeyProvider::Anthropic).unwrap();
    assert!(env("claude-sonnet-5").is_empty());
    store.failing(Some(KeyError::KeychainLocked));
    assert!(env("gpt-6").is_empty());
}
