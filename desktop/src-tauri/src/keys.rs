//! Provider API keys in one per-user file (#469, #476).
//!
//! Invariant: a saved key value exists only in (a) `api-keys.json` in the app's per-user data folder, (b) a
//! [`Stage`] ticket that lives for one task start, and (c) the environment of chela processes this app starts,
//! under the provider's own variable. It never reaches a page reply, a log line, argv, any other file this app
//! writes (and nothing at all is written in the user's project folder), an error text or a `Debug` rendering.
//! Every store failure becomes one fixed [`KeyError`] code.
//!
//! The file is the single authority: every read opens it fresh, off-lock; writes are serialized by one process
//! mutex and replace the file atomically (a staged temp file, synced, then renamed over it), so a reader sees the
//! old or the new whole file and a failed write leaves the old one. Unix: folder 0700 and file 0600, set on create
//! and repaired on every write. Windows: the file sits under `%APPDATA%\<identifier>`, whose default ACL gives
//! access to the user, SYSTEM and Administrators only; the app sets no ACL itself. A file that is oversized, not a
//! regular file, not exactly the expected shape or holding an invalid key reads as `store_unreadable`; the next
//! Save replaces it with a fresh record.
//!
//! The store is a trait so every test uses [`tests::MemoryStore`] or a temp folder; only the `#[ignore]`d K8 test
//! touches the real Keychain, under its own throwaway service name. The Keychain is used on macOS only to move a
//! key an earlier version saved there into the file, once (`migrate`).
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
#[cfg(any(test, target_os = "macos"))]
use std::time::Instant;
use tempfile::NamedTempFile;

/// The Keychain `service` of the items an earlier version stored (read only to move them out).
#[cfg(target_os = "macos")]
const SERVICE: &str = "digital.goko.chela-app.api-key";
/// The key file's name in the app's data folder.
const FILE_NAME: &str = "api-keys.json";
/// A key file larger than this is not read (four keys of at most 512 bytes fit many times over).
const FILE_MAX: u64 = 64 * 1024;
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
    Opencode,
}

impl KeyProvider {
    pub(crate) const ALL: [Self; 4] = [
        Self::Anthropic,
        Self::Openai,
        Self::Deepseek,
        Self::Opencode,
    ];

    /// The environment variable chela reads this key from (one of
    /// `chela_bridge::wire::LAUNCH_ENV_NAMES`).
    pub(crate) fn env(self) -> &'static str {
        match self {
            Self::Anthropic => "ANTHROPIC_API_KEY",
            Self::Openai => "OPENAI_API_KEY",
            Self::Deepseek => "DEEPSEEK_API_KEY",
            Self::Opencode => "OPENCODE_API_KEY",
        }
    }

    /// The name in the key file (and the Keychain `account` of an earlier version).
    pub(crate) fn account(self) -> &'static str {
        match self {
            Self::Anthropic => "anthropic",
            Self::Openai => "openai",
            Self::Deepseek => "deepseek",
            Self::Opencode => "opencode",
        }
    }

    /// The provider whose key a model id would use, if the app stores one for it.
    pub(crate) fn of_model(model: &str) -> Option<Self> {
        Self::of_model_provider(chela_bridge::models::Provider::for_id(model))
    }

    /// The same for a provider that is already known.
    pub(crate) fn of_model_provider(provider: chela_bridge::models::Provider) -> Option<Self> {
        use chela_bridge::models::Provider;
        match provider {
            Provider::Anthropic => Some(Self::Anthropic),
            Provider::Openai => Some(Self::Openai),
            Provider::Deepseek => Some(Self::Deepseek),
            Provider::Opencode => Some(Self::Opencode),
            _ => None,
        }
    }
}

/// Why a key operation failed. Closed and fixed: never carries file, OS or key text.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum KeyError {
    Invalid,
    /// The key file could not be read or written (disk, permissions, no data folder).
    StoreFailed,
    /// The key file is there but is not a record this app wrote; a Save replaces it.
    StoreUnreadable,
    Unsupported,
}

impl KeyError {
    /// The fixed token used in the one-line log.
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Invalid => "invalid",
            Self::StoreFailed => "store_failed",
            Self::StoreUnreadable => "store_unreadable",
            Self::Unsupported => "unsupported",
        }
    }
}

/// A one-time fact the page may show beside the keys. Closed and fixed.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum KeyNotice {
    /// A key an earlier version saved in the Keychain could not be moved to the file (locked, denied, ...).
    #[cfg(any(test, target_os = "macos"))]
    KeychainMoveFailed,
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
        // Best effort: no zeroize dependency for four short strings.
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

    /// A counter of this slot's Saves and Removes since launch: unchanged means nobody wrote it.
    #[cfg(any(test, target_os = "macos"))]
    fn epoch(&self, _provider: KeyProvider) -> u64 {
        0
    }

    /// The Keychain move's write: `Ok(false)` (nothing written) when `deadline` has passed or the slot
    /// was saved or removed since `since` was read. The file store decides this under its write lock,
    /// so a move that missed its deadline can never write after the caller went on.
    #[cfg(any(test, target_os = "macos"))]
    fn set_if_untouched(
        &self,
        provider: KeyProvider,
        key: &ApiKey,
        since: u64,
        deadline: Instant,
    ) -> Result<bool, KeyError> {
        if Instant::now() >= deadline || self.epoch(provider) != since {
            return Ok(false);
        }
        self.set(provider, key).map(|()| true)
    }
}

static KEYS_FILE: OnceLock<PathBuf> = OnceLock::new();
/// The one authority over the key file in this process: its lock serializes every read-modify-write, and
/// it holds each slot's write counter, bumped by every Save and Remove under that same lock.
static WRITE: Mutex<Writes> = Mutex::new(Writes {
    epochs: BTreeMap::new(),
});

struct Writes {
    epochs: BTreeMap<(PathBuf, KeyProvider), u64>,
}

impl Writes {
    #[cfg(any(test, target_os = "macos"))]
    fn epoch(&self, path: &Path, provider: KeyProvider) -> u64 {
        self.epochs
            .get(&(path.to_path_buf(), provider))
            .copied()
            .unwrap_or(0)
    }

    fn bump(&mut self, path: &Path, provider: KeyProvider) {
        let n = self
            .epochs
            .entry((path.to_path_buf(), provider))
            .or_insert(0);
        *n = n.saturating_add(1);
    }
}

/// Sets the folder the key file lives in (the app's per-user data folder), once at startup.
pub(crate) fn init(dir: PathBuf) {
    let _ = KEYS_FILE.set(dir.join(FILE_NAME));
}

/// Whether keys are offered: macOS only for now (Linux and Windows desktop builds are not shipped, #464) and
/// only once the data folder is known. Elsewhere the feature is not offered (no fake capability).
pub(crate) fn supported() -> bool {
    offered(KEYS_FILE.get().is_some())
}

fn offered(folder_known: bool) -> bool {
    cfg!(target_os = "macos") && folder_known
}

/// The key file of one owner: records `{"version":1,"keys":{"<provider>":"<key>"}}`.
pub(crate) struct FileStore {
    path: PathBuf,
}

impl FileStore {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path }
    }

    /// Every key in the file. A missing file is empty; anything odd is `StoreUnreadable`.
    fn read_record(&self) -> Result<BTreeMap<KeyProvider, ApiKey>, KeyError> {
        // A data folder that is a link may point into a project: nothing is read through it.
        if self
            .path
            .parent()
            .is_some_and(|dir| folder_state(dir) == Folder::Unsafe)
        {
            return Err(KeyError::StoreFailed);
        }
        match std::fs::symlink_metadata(&self.path) {
            Ok(meta) if meta.file_type().is_file() => {}
            Ok(_) => return Err(KeyError::StoreUnreadable), // a link or folder is never followed
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(_) => return Err(KeyError::StoreFailed),
        }
        let mut bytes = Vec::new();
        let read = std::fs::File::open(&self.path)
            .and_then(|f| f.take(FILE_MAX + 1).read_to_end(&mut bytes));
        let parsed = match read {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(_) => Err(KeyError::StoreFailed),
            Ok(_) if bytes.len() as u64 > FILE_MAX => Err(KeyError::StoreUnreadable),
            Ok(_) => decode(&bytes),
        };
        bytes.fill(0);
        parsed
    }

    fn write_record(&self, record: &BTreeMap<KeyProvider, ApiKey>) -> Result<(), KeyError> {
        self.write_record_with(
            record,
            io::Write::write_all,
            std::fs::File::sync_all,
            |staged, path| {
                staged
                    .persist(path)
                    .map(drop)
                    .map_err(|failure| failure.file)
            },
        )
    }

    /// The write with its three fallible steps injectable, like the preferences file's `save_with`.
    /// A failed write, sync or rename removes the staged file, never the destination.
    fn write_record_with(
        &self,
        record: &BTreeMap<KeyProvider, ApiKey>,
        write: impl FnOnce(&mut std::fs::File, &[u8]) -> io::Result<()>,
        sync: impl FnOnce(&std::fs::File) -> io::Result<()>,
        persist: impl FnOnce(NamedTempFile, &Path) -> Result<(), NamedTempFile>,
    ) -> Result<(), KeyError> {
        let mut bytes = encode(record);
        let dir = self.path.parent().ok_or(KeyError::StoreFailed)?;
        let outcome = (|| {
            create_folder(dir).map_err(|_| KeyError::StoreFailed)?;
            sweep_staged(dir, STAGED_PREFIX, STAGED_SUFFIX);
            let mut staged = tempfile::Builder::new()
                .prefix(STAGED_PREFIX)
                .suffix(STAGED_SUFFIX)
                .tempfile_in(dir)
                .map_err(|_| KeyError::StoreFailed)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                // On the open staged file (never a path that could be a link): owner-only before it is named.
                if staged
                    .as_file()
                    .set_permissions(std::fs::Permissions::from_mode(0o600))
                    .is_err()
                {
                    return Err(discard(staged));
                }
            }
            if write(staged.as_file_mut(), &bytes).is_err() || sync(staged.as_file()).is_err() {
                return Err(discard(staged));
            }
            persist(staged, &self.path).map_err(discard)?;
            #[cfg(unix)]
            let _ = std::fs::File::open(dir).and_then(|d| d.sync_all());
            Ok(())
        })();
        bytes.fill(0);
        outcome
    }
}

/// Removes the staged file (best effort; the error being reported is the primary one).
fn discard(staged: NamedTempFile) -> KeyError {
    let (file, path) = staged.into_parts();
    drop(file);
    let _ = path.close();
    KeyError::StoreFailed
}

/// What the data folder is, looked at without following a link.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Folder {
    Missing,
    Real,
    /// A link, a file or anything that is not a plain folder.
    Unsafe,
}

pub(crate) fn folder_state(dir: &Path) -> Folder {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_dir() => Folder::Real,
        Ok(_) => Folder::Unsafe,
        Err(e) if e.kind() == io::ErrorKind::NotFound => Folder::Missing,
        Err(_) => Folder::Unsafe,
    }
}

/// Creates the data folder owner-only, or repairs its mode. A folder that is a link is refused: the
/// key file must never land in (or change the mode of) the place a link points to. Folders this call
/// creates are made one level at a time with no link followed; the mode is set on the opened folder.
pub(crate) fn create_folder(dir: &Path) -> io::Result<()> {
    match folder_state(dir) {
        Folder::Unsafe => return Err(io::Error::other("data folder is not a plain folder")),
        Folder::Missing => {
            if let Some(parent) = dir.parent() {
                // The parents are the platform's own (`~/Library/Application Support`, ...).
                std::fs::create_dir_all(parent)?;
            }
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
            match builder.create(dir) {
                Ok(()) => {}
                // Raced with another creator: it is checked again below.
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
        }
        Folder::Real => {}
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        // `O_NOFOLLOW | O_DIRECTORY`: a link swapped in after the check fails to open, and the mode
        // is set on the opened folder (`fchmod`), never through a path.
        let opened = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(dir)?;
        opened.set_permissions(std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    if folder_state(dir) != Folder::Real {
        return Err(io::Error::other("data folder is not a plain folder"));
    }
    Ok(())
}

const STAGED_PREFIX: &str = ".api-keys-";
const STAGED_SUFFIX: &str = ".tmp";

/// Removes staged key files an earlier run left behind (a crash between the write and the rename):
/// regular files of this app's staging name only, in the key file's own folder. Best effort.
pub(crate) fn sweep_staged(dir: &Path, prefix: &str, suffix: &str) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.starts_with(prefix)
            && name.ends_with(suffix)
            && entry.file_type().is_ok_and(|t| t.is_file())
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Startup cleanup of staged key files (see [`sweep_staged`]), serialized with every write.
pub(crate) fn sweep_at_startup() {
    if let Some(dir) = KEYS_FILE.get().and_then(|p| p.parent()) {
        let _guard = WRITE.lock();
        if folder_state(dir) == Folder::Real {
            sweep_staged(dir, STAGED_PREFIX, STAGED_SUFFIX);
        }
    }
}

fn encode(record: &BTreeMap<KeyProvider, ApiKey>) -> Vec<u8> {
    let keys: serde_json::Map<String, serde_json::Value> = record
        .iter()
        .map(|(p, k)| (p.account().to_owned(), serde_json::Value::from(k.expose())))
        .collect();
    serde_json::to_vec(&serde_json::json!({ "version": 1, "keys": keys })).unwrap_or_default()
}

/// Exactly `{"version":1,"keys":{...}}`: other providers are ignored, any invalid value fails the whole file.
fn decode(bytes: &[u8]) -> Result<BTreeMap<KeyProvider, ApiKey>, KeyError> {
    let serde_json::Value::Object(root) =
        serde_json::from_slice(bytes).map_err(|_| KeyError::StoreUnreadable)?
    else {
        return Err(KeyError::StoreUnreadable);
    };
    let (Some(serde_json::Value::Number(version)), Some(serde_json::Value::Object(keys))) =
        (root.get("version"), root.get("keys"))
    else {
        return Err(KeyError::StoreUnreadable);
    };
    if version.as_u64() != Some(1) {
        return Err(KeyError::StoreUnreadable);
    }
    let mut out = BTreeMap::new();
    for provider in KeyProvider::ALL {
        let Some(value) = keys.get(provider.account()) else {
            continue;
        };
        let text = value.as_str().ok_or(KeyError::StoreUnreadable)?;
        let key = ApiKey::parse(text).map_err(|_| KeyError::StoreUnreadable)?;
        out.insert(provider, key);
    }
    Ok(out)
}

impl SecretStore for FileStore {
    fn get(&self, provider: KeyProvider) -> Result<Option<ApiKey>, KeyError> {
        Ok(self.read_record()?.remove(&provider))
    }

    fn set(&self, provider: KeyProvider, key: &ApiKey) -> Result<(), KeyError> {
        let mut guard = WRITE.lock().map_err(|_| KeyError::StoreFailed)?;
        guard.bump(&self.path, provider);
        self.put(provider, key)
    }

    fn delete(&self, provider: KeyProvider) -> Result<(), KeyError> {
        let mut guard = WRITE.lock().map_err(|_| KeyError::StoreFailed)?;
        guard.bump(&self.path, provider);
        let mut record = match self.read_record() {
            Err(KeyError::StoreUnreadable) => BTreeMap::new(),
            other => other?,
        };
        if record.remove(&provider).is_none() && !self.path.exists() {
            return Ok(()); // nothing there: no file is created for a remove
        }
        self.write_record(&record)
    }

    #[cfg(any(test, target_os = "macos"))]
    fn epoch(&self, provider: KeyProvider) -> u64 {
        WRITE
            .lock()
            .map_or(u64::MAX, |guard| guard.epoch(&self.path, provider))
    }

    #[cfg(any(test, target_os = "macos"))]
    fn set_if_untouched(
        &self,
        provider: KeyProvider,
        key: &ApiKey,
        since: u64,
        deadline: Instant,
    ) -> Result<bool, KeyError> {
        let mut guard = WRITE.lock().map_err(|_| KeyError::StoreFailed)?;
        // Both checks under the lock every Save and Remove takes: nothing can slip between them and the write.
        if Instant::now() >= deadline || guard.epoch(&self.path, provider) != since {
            return Ok(false);
        }
        guard.bump(&self.path, provider);
        self.put(provider, key).map(|()| true)
    }
}

impl FileStore {
    /// Inserts one key and writes the file. The caller holds the write lock.
    fn put(&self, provider: KeyProvider, key: &ApiKey) -> Result<(), KeyError> {
        // A file that cannot be read is replaced by this Save (it holds nothing readable to lose).
        let mut record = match self.read_record() {
            Err(KeyError::StoreUnreadable) => BTreeMap::new(),
            other => other?,
        };
        record.insert(provider, key.clone());
        self.write_record(&record)
    }
}

/// The store for this build: the key file once the data folder is known, a refusing store before that.
pub(crate) fn default_store() -> Box<dyn SecretStore> {
    match KEYS_FILE.get() {
        Some(path) => Box::new(FileStore::new(path.clone())),
        None => Box::new(Unsupported),
    }
}

struct Unsupported;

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

/// The login Keychain through generic password items, as an earlier version stored keys (#469). Read and
/// delete only, to move a key into the file; it never writes. Not the data-protection keychain.
// TODO(remove after 0.18): legacy Keychain migration.
#[cfg(target_os = "macos")]
pub(crate) struct LegacyKeychain {
    service: &'static str,
}

#[cfg(target_os = "macos")]
impl LegacyKeychain {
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
impl SecretStore for LegacyKeychain {
    fn get(&self, provider: KeyProvider) -> Result<Option<ApiKey>, KeyError> {
        use security_framework::passwords::get_generic_password;
        // A locked or access-controlled item answers with an error instead of a system prompt.
        let _quiet =
            security_framework::os::macos::keychain::SecKeychain::disable_user_interaction();
        match get_generic_password(self.service, provider.account()) {
            Ok(bytes) => {
                // Never lossy: a value that is not exactly a valid key is a failure, not a guess.
                let text = String::from_utf8(bytes).map_err(|_| KeyError::StoreFailed)?;
                ApiKey::parse(&text)
                    .map(Some)
                    .map_err(|_| KeyError::StoreFailed)
            }
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(_) => Err(KeyError::StoreFailed),
        }
    }

    fn set(&self, _: KeyProvider, _: &ApiKey) -> Result<(), KeyError> {
        Err(KeyError::Unsupported)
    }

    fn delete(&self, provider: KeyProvider) -> Result<(), KeyError> {
        use security_framework::passwords::delete_generic_password;
        let _quiet =
            security_framework::os::macos::keychain::SecKeychain::disable_user_interaction();
        match delete_generic_password(self.service, provider.account()) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == NOT_FOUND => Ok(()),
            Err(_) => Err(KeyError::StoreFailed),
        }
    }
}

/// Moves what `legacy` holds into `file`: for each provider, a legacy key is copied when the file has none (the
/// file wins when it has one), and the legacy item is deleted only once the file holds a key for that provider.
/// The file store's write lock is the authority on whether a copy may happen: it is written only if `deadline`
/// has not passed and the provider's slot was not saved or removed since this pass began (a Save or Remove by
/// the person always wins). Otherwise the legacy value is dropped from memory and the Keychain item is left
/// alone, so nothing is lost. Any failure stops the pass with a fixed notice; the next launch tries again.
#[cfg(any(test, target_os = "macos"))]
pub(crate) fn migrate(
    file: &dyn SecretStore,
    legacy: &dyn SecretStore,
    deadline: Instant,
) -> Option<KeyNotice> {
    // Read before any slow legacy call: "since launch", not "since this provider's turn".
    let since: Vec<u64> = KeyProvider::ALL.iter().map(|p| file.epoch(*p)).collect();
    for (provider, since) in KeyProvider::ALL.into_iter().zip(since) {
        let moved = (|| {
            let Some(old) = legacy.get(provider)? else {
                return Ok(());
            };
            let wrote = match file.get(provider) {
                Ok(Some(_)) => false,
                Ok(None) | Err(KeyError::StoreUnreadable) => {
                    if !file.set_if_untouched(provider, &old, since, deadline)? {
                        return Ok(()); // late or overtaken: leave the Keychain item as it is
                    }
                    true
                }
                Err(e) => return Err(e),
            };
            if !wrote && (Instant::now() >= deadline || file.epoch(provider) != since) {
                return Ok(());
            }
            legacy.delete(provider)
        })();
        if moved.is_err() {
            return Some(KeyNotice::KeychainMoveFailed);
        }
    }
    None
}

static MIGRATION: OnceLock<Option<KeyNotice>> = OnceLock::new();

/// The longest the start waits for the Keychain move. A Keychain that cannot answer in time is a
/// failed move (the notice shows, the next launch tries again), never a stuck start.
#[cfg(target_os = "macos")]
const MIGRATION_WAIT: std::time::Duration = std::time::Duration::from_secs(8);

/// Runs `job` on its own thread and waits at most `wait` for its answer: no answer is a failed move.
#[cfg(any(test, target_os = "macos"))]
fn run_bounded(
    job: impl FnOnce() -> Option<KeyNotice> + Send + 'static,
    wait: std::time::Duration,
) -> Option<KeyNotice> {
    let (tx, rx) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("keychain-move".into())
        .spawn(move || {
            let _ = tx.send(job());
        });
    if spawned.is_err() {
        return Some(KeyNotice::KeychainMoveFailed);
    }
    rx.recv_timeout(wait)
        .unwrap_or(Some(KeyNotice::KeychainMoveFailed))
}

/// Runs the Keychain move at most once per launch, without Keychain prompts (the legacy store reads
/// with user interaction off) and for at most eight seconds. Blocking: the caller runs it off
/// the event loop. A no-op off macOS.
pub(crate) fn migrate_once() {
    MIGRATION.get_or_init(|| {
        #[cfg(target_os = "macos")]
        if supported() {
            let deadline = Instant::now() + MIGRATION_WAIT;
            return run_bounded(
                move || migrate(default_store().as_ref(), &LegacyKeychain::new(), deadline),
                MIGRATION_WAIT,
            );
        }
        None
    });
}

/// The notice the move left, if any.
pub(crate) fn notice() -> Option<KeyNotice> {
    MIGRATION.get().copied().flatten()
}

/// What the key file holds right now, for the page: provider and last four, nothing else.
/// Built from ONE pass over the items, so the saved list, the mask and each service's `key_saved`
/// state all come from the same moment.
pub(crate) struct Snapshot {
    pub saved: Vec<(KeyProvider, Option<String>)>,
    /// The first store error of the pass. The pass stops there, so providers after it are not listed.
    pub problem: Option<KeyError>,
}

impl Snapshot {
    pub(crate) fn has(&self, provider: KeyProvider) -> bool {
        self.saved.iter().any(|(p, _)| *p == provider)
    }
}

/// The key file is the only authority: nothing is remembered between calls.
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

/// A non-empty value in the app's own environment for this key. Presence only.
pub(crate) fn env_present(provider: KeyProvider) -> bool {
    std::env::var_os(provider.env()).is_some_and(|value| !value.is_empty())
}

/// Whether `provider` has a key now (#486): saved by the app (macOS, where keys are offered), or a
/// non-empty value in the app's own environment. Presence only: no key text is read into the result
/// or logged. Reads the key file, so call it before taking any lock.
pub(crate) fn key_present(provider: chela_bridge::models::Provider) -> bool {
    let Some(kp) = KeyProvider::of_model_provider(provider) else {
        return false;
    };
    env_present(kp) || (supported() && matches!(default_store().get(kp), Ok(Some(_))))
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

/// Reads `providers` into the stage. Blocking file I/O: the caller runs it off the event loop, before the
/// task start is claimed.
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

/// The closure for a chela the bridge starts again during a task (a Safety change): the start's
/// ticket is spent, so the key is read from the store for this one start and not kept.
pub(crate) fn relaunch_env() -> chela_bridge::app::LaunchEnv {
    Arc::new(|model: &str| {
        let stage = Stage {
            staged: Mutex::new(Vec::new()),
        };
        if supported()
            && let Some(provider) = KeyProvider::of_model(model)
        {
            stage.stage(default_store().as_ref(), &[provider]);
        }
        stage.take(model)
    })
}

#[cfg(test)]
pub(crate) mod tests;
