//! Provider API keys in the macOS Keychain (#469).
//!
//! Invariant: a saved key value exists only in (a) the Keychain item
//! `digital.goko.chela-app.api-key` / `<provider>`, (b) the in-memory [`KeyCache`], and (c) the
//! environment of chela processes this app starts, under the provider's own variable. It never
//! reaches a page reply, a log line, argv, a file this app writes, an error text or a `Debug`
//! rendering. Every Keychain failure becomes one fixed [`KeyError`] code.
//!
//! The store is a trait so every test uses [`tests::MemoryStore`]; only the `#[ignore]`d K8 test
//! touches the real Keychain, under its own throwaway service name.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLock};

/// The Keychain `service` of every item this app stores.
#[cfg(target_os = "macos")]
const SERVICE: &str = "digital.goko.chela-app.api-key";
/// An API key is at most this many bytes (real keys are far shorter).
const KEY_MAX: usize = 512;
/// The page may send at most this many bytes; anything longer is refused before it is parsed.
pub(crate) const REQUEST_MAX: usize = 4096;
/// `last4` is shown only for keys at least this long, so a short key is never mostly revealed.
const LAST4_MIN_LEN: usize = 12;

/// The providers whose API keys the app stores. A closed set: the page cannot name another.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub(crate) enum KeyProvider {
    Anthropic,
    Openai,
    Deepseek,
}

impl KeyProvider {
    pub(crate) const ALL: [Self; 3] = [Self::Anthropic, Self::Openai, Self::Deepseek];

    /// The environment variable chela reads this key from (one of
    /// `chela_bridge::wire::LAUNCH_ENV_NAMES`).
    pub(crate) fn env(self) -> &'static str {
        match self {
            Self::Anthropic => "ANTHROPIC_API_KEY",
            Self::Openai => "OPENAI_API_KEY",
            Self::Deepseek => "DEEPSEEK_API_KEY",
        }
    }

    /// The Keychain `account`.
    pub(crate) fn account(self) -> &'static str {
        match self {
            Self::Anthropic => "anthropic",
            Self::Openai => "openai",
            Self::Deepseek => "deepseek",
        }
    }

    /// The provider whose key a model id would use, if the app stores one for it.
    pub(crate) fn of_model(model: &str) -> Option<Self> {
        use chela_bridge::models::Provider;
        match Provider::for_id(model) {
            Provider::Anthropic => Some(Self::Anthropic),
            Provider::Openai => Some(Self::Openai),
            Provider::Deepseek => Some(Self::Deepseek),
            _ => None,
        }
    }
}

/// Why a key operation failed. Closed and fixed: never carries Keychain or key text.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum KeyError {
    Invalid,
    KeychainLocked,
    KeychainDenied,
    KeychainFailed,
    Unsupported,
}

impl KeyError {
    /// The fixed token used in the one-line log.
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Invalid => "invalid",
            Self::KeychainLocked => "keychain_locked",
            Self::KeychainDenied => "keychain_denied",
            Self::KeychainFailed => "keychain_failed",
            Self::Unsupported => "unsupported",
        }
    }

    /// Maps a Security.framework `OSStatus` to a fixed code. Anything unlisted is `KeychainFailed`.
    pub(crate) fn from_status(status: i32) -> Self {
        match status {
            -25308 => Self::KeychainLocked,        // errSecInteractionNotAllowed
            -25293 | -128 => Self::KeychainDenied, // errSecAuthFailed, errSecUserCanceled
            _ => Self::KeychainFailed,
        }
    }
}

/// A validated API key. The value is reachable only through [`ApiKey::expose`], and has no
/// `Display`/`Serialize`; `Debug` hides it.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ApiKey(String);

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ApiKey(****)")
    }
}

impl Drop for ApiKey {
    fn drop(&mut self) {
        // Best effort: no zeroize dependency for three short strings.
        self.0.clear();
    }
}

impl ApiKey {
    /// Trims ASCII whitespace at the ends only, then needs 1..=512 printable ASCII bytes with no
    /// whitespace or control character inside.
    pub(crate) fn parse(raw: &str) -> Result<Self, KeyError> {
        let value = raw.trim_matches(|c: char| c.is_ascii_whitespace());
        let ok = (1..=KEY_MAX).contains(&value.len())
            && value.bytes().all(|b| (0x21..=0x7E).contains(&b));
        if ok {
            Ok(Self(value.to_owned()))
        } else {
            Err(KeyError::Invalid)
        }
    }

    /// The last four characters, only when the key is long enough that this reveals little.
    pub(crate) fn last4(&self) -> Option<String> {
        (self.0.len() >= LAST4_MIN_LEN).then(|| self.0[self.0.len() - 4..].to_owned())
    }

    /// The value, for the environment of a chela child. Never log or return it.
    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

/// Where keys persist. `get` of a missing item is `Ok(None)`; `delete` of one is `Ok(())`.
pub(crate) trait SecretStore: Send + Sync {
    fn get(&self, provider: KeyProvider) -> Result<Option<ApiKey>, KeyError>;
    fn set(&self, provider: KeyProvider, key: &ApiKey) -> Result<(), KeyError>;
    fn delete(&self, provider: KeyProvider) -> Result<(), KeyError>;
}

/// Whether this build can store keys. Off macOS the feature is not offered (no fake capability).
pub(crate) fn supported() -> bool {
    cfg!(target_os = "macos")
}

/// The login Keychain through generic password items. Not the data-protection keychain (it needs
/// an entitlement); not iCloud-synchronizable.
#[cfg(target_os = "macos")]
pub(crate) struct MacKeychain {
    service: &'static str,
}

#[cfg(target_os = "macos")]
impl MacKeychain {
    pub(crate) fn new() -> Self {
        Self { service: SERVICE }
    }

    #[cfg(test)]
    fn with_service(service: &'static str) -> Self {
        Self { service }
    }
}

#[cfg(target_os = "macos")]
const NOT_FOUND: i32 = -25300; // errSecItemNotFound

#[cfg(target_os = "macos")]
impl SecretStore for MacKeychain {
    fn get(&self, provider: KeyProvider) -> Result<Option<ApiKey>, KeyError> {
        use security_framework::passwords::get_generic_password;
        match get_generic_password(self.service, provider.account()) {
            Ok(bytes) => {
                // Never lossy: a value that is not exactly a valid key is a failure, not a guess.
                let text = String::from_utf8(bytes).map_err(|_| KeyError::KeychainFailed)?;
                ApiKey::parse(&text)
                    .map(Some)
                    .map_err(|_| KeyError::KeychainFailed)
            }
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(e) => Err(KeyError::from_status(e.code())),
        }
    }

    fn set(&self, provider: KeyProvider, key: &ApiKey) -> Result<(), KeyError> {
        use security_framework::passwords::set_generic_password;
        // The library updates an existing item in place: there is no delete-then-add window in
        // which a failed second write could leave the Keychain without the old key.
        set_generic_password(self.service, provider.account(), key.expose().as_bytes())
            .map_err(|e| KeyError::from_status(e.code()))
    }

    fn delete(&self, provider: KeyProvider) -> Result<(), KeyError> {
        use security_framework::passwords::delete_generic_password;
        match delete_generic_password(self.service, provider.account()) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == NOT_FOUND => Ok(()),
            Err(e) => Err(KeyError::from_status(e.code())),
        }
    }
}

/// The store for this build: the Keychain on macOS, a refusing store elsewhere.
pub(crate) fn default_store() -> Box<dyn SecretStore> {
    #[cfg(target_os = "macos")]
    {
        Box::new(MacKeychain::new())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Box::new(Unsupported)
    }
}

#[cfg(not(target_os = "macos"))]
struct Unsupported;

#[cfg(not(target_os = "macos"))]
impl SecretStore for Unsupported {
    fn get(&self, _: KeyProvider) -> Result<Option<ApiKey>, KeyError> {
        Err(KeyError::Unsupported)
    }
    fn set(&self, _: KeyProvider, _: &ApiKey) -> Result<(), KeyError> {
        Err(KeyError::Unsupported)
    }
    fn delete(&self, _: KeyProvider) -> Result<(), KeyError> {
        Err(KeyError::Unsupported)
    }
}

/// The keys in memory: the page's saved-key metadata (provider and last four) without a Keychain
/// read. A key handed to a chela child is never taken from here but re-read from the Keychain
/// ([`KeyCache::credential`]), so an item deleted outside the app is not supplied again. A poisoned
/// lock reads as empty (fail closed).
#[derive(Default)]
pub(crate) struct KeyCache {
    keys: RwLock<HashMap<KeyProvider, ApiKey>>,
    /// The Keychain problem from the launch read, shown once on the AI services page.
    problem: Mutex<Option<KeyError>>,
    /// Counts every change to which key is current (save, remove, a reconcile that finds a
    /// different or missing item). A result computed under an older number describes a key that is gone.
    generation: AtomicU64,
    /// Orders saves, removes, reloads and credential reads against each other.
    order: Mutex<()>,
}

/// The key a child gets, and the generation it was read under.
pub(crate) struct Credential {
    pub generation: u64,
    /// `None`: no usable key for this provider (none saved, or the Keychain could not be read).
    pub pair: Option<(&'static str, String)>,
}

impl KeyCache {
    /// Held across a Keychain write and the cache change that follows it.
    pub(crate) fn order(&self) -> Result<MutexGuard<'_, ()>, KeyError> {
        self.order.lock().map_err(|_| KeyError::KeychainFailed)
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    fn bump(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
    }

    /// Makes the cache agree with one Keychain answer: an item that is there is held, one that is
    /// missing is evicted. Caller holds the order lock.
    fn reconcile(&self, provider: KeyProvider, found: Option<ApiKey>) {
        let Ok(mut keys) = self.keys.write() else {
            return;
        };
        if keys.get(&provider) != found.as_ref() {
            match found {
                Some(key) => keys.insert(provider, key),
                None => keys.remove(&provider),
            };
            self.bump();
        }
    }

    /// Reads every provider's item and reconciles the cache with it: items found are held, items
    /// missing are evicted. On the first Keychain error it stops (a locked Keychain would prompt
    /// per item), remembers the code and leaves the providers not yet read as they were.
    pub(crate) fn load(&self, store: &dyn SecretStore) {
        if let Ok(order) = self.order() {
            self.load_held(store, &order);
        }
    }

    /// [`KeyCache::load`] for a caller that already holds the order lock.
    pub(crate) fn load_held(&self, store: &dyn SecretStore, _order: &MutexGuard<'_, ()>) {
        let mut problem = None;
        for provider in KeyProvider::ALL {
            match store.get(provider) {
                Ok(found) => self.reconcile(provider, found),
                Err(e) => {
                    problem = Some(e);
                    break;
                }
            }
        }
        self.set_problem(problem);
    }

    /// The key for one provider, as the Keychain holds it now, with the generation it was read
    /// under. The cache is reconciled first, so a replaced or deleted item is seen at once. An
    /// unreadable Keychain is an error: nothing is supplied (fail closed).
    pub(crate) fn credential(
        &self,
        store: &dyn SecretStore,
        provider: Option<KeyProvider>,
    ) -> Result<Credential, KeyError> {
        let _order = self.order()?;
        let Some(provider) = provider else {
            return Ok(Credential {
                generation: self.generation(),
                pair: None,
            });
        };
        let found = store.get(provider)?;
        let pair = found
            .as_ref()
            .map(|k| (provider.env(), k.expose().to_owned()));
        self.reconcile(provider, found);
        Ok(Credential {
            generation: self.generation(),
            pair,
        })
    }

    /// Called after the Keychain accepted the key. Bumps the generation.
    pub(crate) fn insert(&self, provider: KeyProvider, key: ApiKey) -> Result<(), KeyError> {
        let mut keys = self.keys.write().map_err(|_| KeyError::KeychainFailed)?;
        keys.insert(provider, key);
        self.bump();
        Ok(())
    }

    pub(crate) fn remove(&self, provider: KeyProvider) -> Result<(), KeyError> {
        let mut keys = self.keys.write().map_err(|_| KeyError::KeychainFailed)?;
        keys.remove(&provider);
        self.bump();
        Ok(())
    }

    /// `(provider, last4)` for every saved key, in provider order. The only view the page gets.
    pub(crate) fn saved(&self) -> Vec<(KeyProvider, Option<String>)> {
        let Ok(keys) = self.keys.read() else {
            return Vec::new();
        };
        KeyProvider::ALL
            .into_iter()
            .filter_map(|p| keys.get(&p).map(|k| (p, k.last4())))
            .collect()
    }

    pub(crate) fn has(&self, provider: KeyProvider) -> bool {
        self.keys
            .read()
            .is_ok_and(|keys| keys.contains_key(&provider))
    }

    pub(crate) fn problem(&self) -> Option<KeyError> {
        self.problem.lock().ok().and_then(|p| *p)
    }

    pub(crate) fn set_problem(&self, problem: Option<KeyError>) {
        if let Ok(mut slot) = self.problem.lock() {
            *slot = problem;
        }
    }
}

static CACHE: OnceLock<KeyCache> = OnceLock::new();

/// The app's one cache.
pub(crate) fn cache() -> &'static KeyCache {
    CACHE.get_or_init(KeyCache::default)
}

/// Reads the Keychain into the app's cache. Blocking (a locked Keychain may show the system
/// prompt): the caller runs it off the event loop, before the first task.
pub(crate) fn load_cache() {
    if supported() {
        cache().load(default_store().as_ref());
    }
}

/// The closure the bridge calls at every chela spawn (BC8: a later save applies to later tasks).
/// A task gets only the key of the provider its model uses, read from the Keychain at that moment;
/// a missing item or an unreadable Keychain gives it nothing.
pub(crate) fn launch_env() -> chela_bridge::app::LaunchEnv {
    launch_env_with(Arc::from(default_store()), cache())
}

pub(crate) fn launch_env_with(
    store: Arc<dyn SecretStore>,
    cache: &'static KeyCache,
) -> chela_bridge::app::LaunchEnv {
    Arc::new(move |model: &str| {
        KeyProvider::of_model(model)
            .and_then(|p| cache.credential(store.as_ref(), Some(p)).ok())
            .and_then(|c| c.pair)
            .into_iter()
            .collect()
    })
}

#[cfg(test)]
pub(crate) mod tests;
