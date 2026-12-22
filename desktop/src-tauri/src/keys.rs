//! Provider API keys in the macOS Keychain (#469).
//!
//! Invariant: a saved key value exists only in (a) the Keychain item
//! `digital.goko.chela-app.api-key` / `<provider>`, (b) a [`Stage`] ticket that lives for one task start, and (c) the
//! environment of chela processes this app starts, under the provider's own variable. It never
//! reaches a page reply, a log line, argv, a file this app writes, an error text or a `Debug`
//! rendering. Every Keychain failure becomes one fixed [`KeyError`] code.
//!
//! The store is a trait so every test uses [`tests::MemoryStore`]; only the `#[ignore]`d K8 test
//! touches the real Keychain, under its own throwaway service name.
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};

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

/// What the Keychain holds right now, for the page: provider and last four, nothing else.
/// Built from ONE pass over the items, so the saved list, the mask and each service's `key_saved`
/// state all come from the same moment.
pub(crate) struct Snapshot {
    pub saved: Vec<(KeyProvider, Option<String>)>,
    /// The first Keychain error of the pass. The pass stops there (a locked Keychain would prompt
    /// once per item), so providers after it are not listed.
    pub problem: Option<KeyError>,
}

impl Snapshot {
    pub(crate) fn has(&self, provider: KeyProvider) -> bool {
        self.saved.iter().any(|(p, _)| *p == provider)
    }
}

/// The Keychain is the only authority: nothing is remembered between calls.
pub(crate) fn snapshot(store: &dyn SecretStore) -> Snapshot {
    let mut saved = Vec::new();
    let mut problem = None;
    for provider in KeyProvider::ALL {
        match store.get(provider) {
            Ok(Some(key)) => saved.push((provider, key.last4())),
            Ok(None) => {}
            Err(e) => {
                problem = Some(e);
                break;
            }
        }
    }
    Snapshot { saved, problem }
}

/// The key a task start will use, read on a worker thread before admission and handed to the
/// start in one callback. It holds no more than the providers asked for and is emptied when that
/// callback ends, so no key outlives the start it was read for.
#[derive(Default)]
pub(crate) struct Stage {
    staged: Mutex<Vec<(KeyProvider, ApiKey)>>,
}

impl Stage {
    /// Reads `providers` from the store and keeps what is found, replacing anything staged. A read
    /// error stages nothing for that provider: the start goes ahead without a key.
    pub(crate) fn stage(&self, store: &dyn SecretStore, providers: &[KeyProvider]) {
        let found: Vec<_> = providers
            .iter()
            .filter_map(|p| store.get(*p).ok().flatten().map(|key| (*p, key)))
            .collect();
        if let Ok(mut staged) = self.staged.lock() {
            *staged = found;
        }
    }

    /// The staged key for this model's provider, once.
    pub(crate) fn take(&self, model: &str) -> Vec<(&'static str, String)> {
        let Some(provider) = KeyProvider::of_model(model) else {
            return Vec::new();
        };
        let Ok(mut staged) = self.staged.lock() else {
            return Vec::new();
        };
        let Some(at) = staged.iter().position(|(p, _)| *p == provider) else {
            return Vec::new();
        };
        let (_, key) = staged.remove(at);
        vec![(provider.env(), key.expose().to_owned())]
    }

    pub(crate) fn clear(&self) {
        if let Ok(mut staged) = self.staged.lock() {
            staged.clear();
        }
    }
}

static STAGE: Stage = Stage {
    staged: Mutex::new(Vec::new()),
};

/// The app's one stage.
pub(crate) fn stage() -> &'static Stage {
    &STAGE
}

/// Reads `providers` into the stage. Blocking (a locked Keychain may show the system prompt): the
/// caller runs it off the event loop, before the task start is claimed.
pub(crate) fn stage_for(providers: &[KeyProvider]) {
    if supported() && !providers.is_empty() {
        STAGE.stage(default_store().as_ref(), providers);
    }
}

/// The closure the bridge calls at every chela spawn. It reads no Keychain: a start gets the key
/// staged for its model's provider (one provider, once), or none.
pub(crate) fn launch_env() -> chela_bridge::app::LaunchEnv {
    launch_env_with(stage())
}

pub(crate) fn launch_env_with(stage: &'static Stage) -> chela_bridge::app::LaunchEnv {
    Arc::new(move |model: &str| stage.take(model))
}

#[cfg(test)]
pub(crate) mod tests;
