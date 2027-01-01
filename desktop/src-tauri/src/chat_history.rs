//! Chat history kept between launches (#483).
//!
//! Invariant: chat content (message text, task names, folders) is only ever written to the user-only history
//! store (`<app_data_dir>/chat-history/chat-<32hex>.json`, 0600 in a 0700 folder that is not a link, replaced
//! atomically) and never to logs, `Debug` output, error texts, `preferences.json`, `config.json`, the project
//! folder or any other file.
//!
//! Chats are kept when a task closes, when a chat is imported or refreshed, and at Quit (see `quit`). A chat that is
//! still open is also journaled as it goes (`journal`, #488: `open-<32hex>.jsonl`, the same folder, owner and rules) and
//! restored at the next launch if the app went away without saving it. One self-describing file per chat; the folder is the index. A write stages the file in the same folder
//! (owner-only before it is named), syncs it and renames it over the old one, so a reader sees the old or the
//! new whole file. A file that is a link, a pipe, a folder, oversized, not exactly the expected shape or whose
//! id differs from its name is renamed `*.json.bad` (rename never follows a link) and noted once. Every failure
//! is a fixed code; the log gets a fixed ASCII line and nothing else.
//!
//! Beside a chat that was journaled or imported from Terminal, `engine-<32hex>.id` keeps what continuing it
//! in chela needs (`engine`).
//!
//! The store takes its mutable state from the caller (`State`), so each test is its own "process".
use crate::keys::{self, Folder};
use chela_bridge::folder;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{Manager, WebviewWindow};
use tempfile::NamedTempFile;

pub(crate) mod command;
pub(crate) mod engine;
pub(crate) mod journal;
pub(crate) mod quit;
mod resume;

const DIR_NAME: &str = "chat-history";
const FILE_PREFIX: &str = "chat-";
const FILE_SUFFIX: &str = ".json";
const BAD_SUFFIX: &str = ".json.bad";
const STAGED_PREFIX: &str = ".chat-";
const STAGED_SUFFIX: &str = ".tmp";
/// Closed and imported chats kept; the oldest beyond this are deleted (the page keeps the same number).
pub(crate) const CLOSED_LIMIT: usize = 50;
/// The most UTF-8 text one kept chat may hold (the page's `CLOSED_CHAT_BYTES`).
const TEXT_MAX: usize = 2 * 1024 * 1024;
/// A chat file larger than this is not read (2 MiB of text at the worst JSON escaping, plus the record).
const FILE_MAX: u64 = 16 * 1024 * 1024;
const MESSAGES_MAX: usize = 20_000;
const NAME_MAX: usize = 800;
const NUMBER_MAX: u32 = 100_000;
/// The latest time a JavaScript `Date` can hold (ms); a record beyond it could not be shown by the page.
const TIME_MAX: i64 = 8_640_000_000_000_000;
const BAD_KEEP: usize = 10;

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    User,
    Assistant,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum PromptStatus {
    Pending,
    Queued,
    Unknown,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
enum Note {
    #[serde(rename = "claude-code")]
    ClaudeCode,
    #[serde(rename = "codex")]
    Codex,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
enum Source {
    #[serde(rename = "closed")]
    Closed,
    #[serde(rename = "imported-claude-code")]
    ImportedClaudeCode,
    #[serde(rename = "imported-codex")]
    ImportedCodex,
}

/// One message of a stored chat. No `Debug` derive: it holds chat text.
#[derive(Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct StoredMessage {
    role: Role,
    text: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    incomplete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prompt_status: Option<PromptStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<Note>,
}

impl StoredMessage {
    pub(crate) fn from_terminal(role: Role, text: String, truncated: bool) -> Self {
        Self {
            role,
            text,
            incomplete: truncated && role == Role::Assistant,
            prompt_status: None,
            note: None,
        }
    }
}

/// One stored chat. No `Debug` derive: it holds chat text, task names and folders.
#[derive(Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Entry {
    version: u32,
    id: String,
    source: Source,
    number: u32,
    name: Option<String>,
    folder: Option<String>,
    closed_at: i64,
    truncated: bool,
    too_long: bool,
    messages: Vec<StoredMessage>,
    /// For a chat imported from a found source (#492): the session id from that chat's file name, so a
    /// later scan can tell it is already imported. A 36-byte lowercase uuid; never on a closed chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<String>,
    /// Restored from the open-chat journal after the app went away without saving it (#488); a closed chat only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    recovered: bool,
}

/// One chat as the list reports it: everything but the transcript (#511). The page asks for one transcript with
/// `get` when a chat is opened, so the startup list stays small however long the kept chats are. No `Debug` derive.
#[derive(Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    version: u32,
    id: String,
    source: Source,
    number: u32,
    name: Option<String>,
    folder: Option<String>,
    closed_at: i64,
    truncated: bool,
    too_long: bool,
    message_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    recovered: bool,
    /// The newest part of the chat is missing (`resume`); not part of the chat's file.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    cut: bool,
}

impl Entry {
    /// The list's view of this chat: no message text.
    pub(crate) fn summary(&self) -> Summary {
        Summary {
            version: self.version,
            id: self.id.clone(),
            source: self.source,
            number: self.number,
            name: self.name.clone(),
            folder: self.folder.clone(),
            closed_at: self.closed_at,
            truncated: self.truncated,
            too_long: self.too_long,
            message_count: self.messages.len(),
            origin: self.origin.clone(),
            recovered: self.recovered,
            cut: false,
        }
    }

    /// The source chat this entry was imported from, if it was.
    fn origin_key(&self) -> Option<(crate::chat_sources::Source, String)> {
        let source = match self.source {
            Source::ImportedClaudeCode => crate::chat_sources::Source::ClaudeCode,
            Source::ImportedCodex => crate::chat_sources::Source::Codex,
            Source::Closed => return None,
        };
        Some((source, self.origin.clone()?))
    }
}

impl std::fmt::Debug for Entry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Entry {{ messages: {} }}", self.messages.len())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HistoryError {
    Unavailable,
    NotSaved,
    Invalid,
    /// The id was removed or cleared in this process (or the page's generation is old): the write is dropped on purpose.
    Stale,
    /// A delete did not complete: nothing is recorded as removed and the chat can still be written.
    NotRemoved,
}

impl HistoryError {
    #[cfg(test)]
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Unavailable => "unavailable",
            Self::NotSaved => "not_saved",
            Self::Invalid => "invalid",
            Self::Stale => "stale",
            Self::NotRemoved => "not_removed",
        }
    }
}

/// Whether an id has the shape of a host-made one: no path part can come from the page.
fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The id in `chat-<32hex>.json`, if the name has exactly that shape.
fn id_of(name: &str) -> Option<&str> {
    let id = name.strip_prefix(FILE_PREFIX)?.strip_suffix(FILE_SUFFIX)?;
    valid_id(id).then_some(id)
}

/// The id in `chat-<32hex>.json.bad`, if the name has exactly that shape.
fn bad_id_of(name: &str) -> Option<&str> {
    let id = name.strip_prefix(FILE_PREFIX)?.strip_suffix(BAD_SUFFIX)?;
    valid_id(id).then_some(id)
}

/// The shape and size limits both the page's entries and the files read back must meet.
fn check(entry: &Entry) -> Result<(), HistoryError> {
    let name_ok = entry.name.as_ref().is_none_or(|n| n.len() <= NAME_MAX);
    let folder_ok = entry
        .folder
        .as_ref()
        .is_none_or(|f| f.len() <= folder::MAX_FOLDER && !folder::spoofable(f));
    let text: usize = entry.messages.iter().map(|m| m.text.len()).sum();
    let imported_ok = entry.source == Source::Closed || entry.number == 0;
    let origin_ok = entry.origin.as_ref().is_none_or(|origin| {
        entry.source != Source::Closed && crate::chat_sources::uuid_shaped(origin)
    });
    let ok = entry.version == 1
        && valid_id(&entry.id)
        && name_ok
        && folder_ok
        && entry.number <= NUMBER_MAX
        && (0..=TIME_MAX).contains(&entry.closed_at)
        && entry.messages.len() <= MESSAGES_MAX
        && text <= TEXT_MAX
        && (!entry.too_long || entry.messages.is_empty())
        && imported_ok
        && origin_ok
        && (!entry.recovered || entry.source == Source::Closed);
    ok.then_some(()).ok_or(HistoryError::Invalid)
}

/// A file's bytes as an entry: strict shape, then [`check`], and the id must be the file's own name.
fn decode(bytes: &[u8], expected_id: &str) -> Result<Entry, HistoryError> {
    let entry: Entry = serde_json::from_slice(bytes).map_err(|_| HistoryError::Invalid)?;
    check(&entry)?;
    (entry.id == expected_id)
        .then_some(entry)
        .ok_or(HistoryError::Invalid)
}

fn encode(entry: &Entry) -> Result<Vec<u8>, HistoryError> {
    let mut bytes = serde_json::to_vec(entry).map_err(|_| HistoryError::Invalid)?;
    bytes.push(b'\n');
    if bytes.len() as u64 > FILE_MAX {
        return Err(HistoryError::Invalid);
    }
    Ok(bytes)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Notice {
    SetAside,
    NotKept,
}

impl Notice {
    pub(crate) fn word(notice: Option<Self>) -> &'static str {
        match notice {
            None => "none",
            Some(Self::SetAside) => "set_aside",
            Some(Self::NotKept) => "not_kept",
        }
    }
}

/// What the store knows of one file without keeping its text.
#[derive(Clone)]
struct Meta {
    closed_at: i64,
    /// The source chat an imported chat came from, for "already imported" (#492).
    origin: Option<(crate::chat_sources::Source, String)>,
}

/// The one authority over the history in this process.
pub(crate) struct State {
    /// Ids whose stored chat was deleted (removed, or cleared): a later `put` for one is dropped as stale.
    tombstones: BTreeSet<String>,
    notice: Option<Notice>,
    /// Bumped by every Clear; a write that carries an older one is dropped (the page learns it from list and clear).
    generation: u64,
    /// Every chat file seen or written: lets a put evict without reading the other chats.
    index: Option<BTreeMap<String, Meta>>,
    /// Chats restored at this launch from the open-chat journal (#488), in memory only: the page says so once.
    restored: Vec<String>,
    /// Ids whose chat is being deleted right now (Remove's disk work runs off the lock): a save for one is
    /// refused as stale until it is done, and a failed delete clears it again.
    removing: BTreeSet<String>,
}

impl State {
    pub(crate) const fn new() -> Self {
        Self {
            tombstones: BTreeSet::new(),
            notice: None,
            generation: 0,
            index: None,
            restored: Vec::new(),
            removing: BTreeSet::new(),
        }
    }

    pub(crate) fn notice(&self) -> Option<Notice> {
        self.notice
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn dismiss(&mut self) {
        self.notice = None;
    }

    /// The page has told the person about the restored chats (or they chose to hide it): not said again this launch.
    pub(crate) fn dismiss_restored(&mut self, id: Option<&str>) {
        match id {
            Some(id) => self.restored.retain(|r| r != id),
            None => self.restored.clear(),
        }
    }

    /// The restored chats that are still kept (a later write can evict one).
    pub(crate) fn restored(&self) -> Vec<String> {
        let index = self.index.as_ref();
        self.restored
            .iter()
            .filter(|id| index.is_some_and(|i| i.contains_key(*id)))
            .cloned()
            .collect()
    }
}

static ROOT: OnceLock<PathBuf> = OnceLock::new();
pub(crate) static HISTORY: Mutex<State> = Mutex::new(State::new());

/// Sets the app's per-user data folder, once at startup.
pub(crate) fn init(dir: PathBuf) {
    let _ = ROOT.set(dir);
}

/// Whether history is kept: macOS only for now (as for API keys, #464) and only once the data folder is known.
pub(crate) fn supported() -> bool {
    offered(ROOT.get().is_some())
}

fn offered(folder_known: bool) -> bool {
    cfg!(target_os = "macos") && folder_known
}

/// Startup (#488): restores the chats a dead process left open, then starts journaling this run's. Recovery only runs
/// where this process holds the profile lock, and before the first task can start.
pub(crate) fn begin(dir: PathBuf, lock_held: bool) {
    if !supported() {
        return;
    }
    let done = match HISTORY.lock() {
        Ok(mut st) => recover_if_held(&mut st, &dir, lock_held),
        Err(_) => journal::Recovery::default(),
    };
    if done.failed > 0 {
        crate::stop_log::warning("chela-app: chat journal failed (recover)\n".into());
    }
    journal::start(dir);
}

/// The recovery step of [`begin`]: without the profile lock another process may own the folder, so nothing is read.
fn recover_if_held(st: &mut State, dir: &Path, lock_held: bool) -> journal::Recovery {
    if lock_held {
        Store::new(dir.to_path_buf()).recover(st)
    } else {
        journal::Recovery::default()
    }
}

pub(crate) fn root() -> Option<&'static Path> {
    ROOT.get().map(PathBuf::as_path)
}

/// What a list answers with.
pub(crate) struct Listing {
    pub(crate) entries: Vec<Entry>,
}

#[derive(Clone)]
pub(crate) struct Store {
    data: PathBuf,
}

/// Remove's disk work, done outside the history lock; the claim stays held until [`Self::finish`].
pub(crate) struct RemoveJob {
    store: Store,
    id: String,
    _claim: resume::Claim,
}

impl RemoveJob {
    /// Deletes the journal, links, chat files and what goes beside them. No history lock is held here.
    pub(crate) fn disk(&self) -> Result<(), HistoryError> {
        if self.store.ready(false)? {
            let store = &self.store;
            let id = &self.id;
            let bad = store.dir().join(format!("{FILE_PREFIX}{id}{BAD_SUFFIX}"));
            let open = store.dir().join(format!("open-{id}.jsonl"));
            let open_bad = store.dir().join(format!("open-{id}.jsonl.bad"));
            // The journal first: a removed chat must not come back from its safety copy.
            journal::forget(id);
            store
                .drop_links_to(id)
                .map_err(|_| HistoryError::NotRemoved)?;
            // What continues it goes last: a write on the journal's thread then finds no chat.
            for path in [store.path(id), bad, open, open_bad, store.engine_path(id)] {
                Store::remove_entry(&path).map_err(|_| HistoryError::NotRemoved)?;
            }
            store.drop_beside(id);
        }
        Ok(())
    }

    /// Records the outcome under the history lock; the claim is kept until this has run.
    pub(crate) fn finish(
        self,
        st: &mut State,
        disk: Result<(), HistoryError>,
    ) -> Result<(), HistoryError> {
        st.removing.remove(&self.id);
        disk?;
        st.tombstones.insert(self.id.clone());
        if let Some(index) = st.index.as_mut() {
            index.remove(&self.id);
        }
        Ok(())
    }
}

/// Clear's disk work, done outside the history lock after [`Store::clear_begin`].
pub(crate) struct ClearJob {
    store: Store,
    known: Vec<String>,
}

/// What Clear's disk work came to.
pub(crate) struct ClearOutcome {
    result: Result<(), HistoryError>,
    tombstones: Vec<String>,
}

impl ClearJob {
    /// Stops and deletes the journals, walks the folder and sweeps what arrived meanwhile. No history lock is held.
    pub(crate) fn disk(
        &self,
        stop_all: impl FnOnce() -> Option<bool>,
        sweep: impl FnOnce(),
    ) -> ClearOutcome {
        let (store, known) = (&self.store, self.known.clone());
        // The writer stops every live journal and deletes the journal and engine files, in order, so a task that starts during Clear gets a
        // fresh journal that no walk touches. Without a writer there is nothing live and the walk below deletes them.
        let purged = stop_all();
        let ready = match store.ready(false) {
            Ok(ready) => ready,
            Err(e) => {
                return ClearOutcome {
                    result: Err(e),
                    tombstones: Vec::new(),
                };
            }
        };
        if !ready {
            // A chat that is open again is written when its task closes, like any open chat.
            let tombstones = known.into_iter().filter(|id| !store.claimed(id)).collect();
            return ClearOutcome {
                result: Ok(()),
                tombstones,
            };
        }
        let entries = match std::fs::read_dir(store.dir()) {
            Ok(entries) => entries,
            Err(_) => {
                return ClearOutcome {
                    result: Err(HistoryError::Unavailable),
                    tombstones: Vec::new(),
                };
            }
        };
        let mut local = State::new();
        let mut walked = store.clear_walk(
            &mut local,
            known,
            entries.map(|e| e.map(|e| e.file_name())),
            purged.is_none(),
        );
        sweep();
        if purged == Some(false) {
            walked = Err(HistoryError::NotSaved);
        }
        ClearOutcome {
            result: walked,
            tombstones: local.tombstones.into_iter().collect(),
        }
    }

    /// Applies the outcome under the history lock. The next use rescans the folder.
    pub(crate) fn finish(self, st: &mut State, outcome: ClearOutcome) -> Result<(), HistoryError> {
        st.index = None;
        st.tombstones.extend(outcome.tombstones);
        outcome.result
    }
}

impl Store {
    pub(crate) fn new(data: PathBuf) -> Self {
        Self { data }
    }

    fn dir(&self) -> PathBuf {
        self.data.join(DIR_NAME)
    }

    fn path(&self, id: &str) -> PathBuf {
        self.dir().join(format!("{FILE_PREFIX}{id}{FILE_SUFFIX}"))
    }

    /// Both folders are real folders (never a link) or the history is unavailable; `create` makes them owner-only.
    fn ready(&self, create: bool) -> Result<bool, HistoryError> {
        let dir = self.dir();
        if keys::folder_state(&self.data) == Folder::Unsafe
            || keys::folder_state(&dir) == Folder::Unsafe
        {
            return Err(HistoryError::Unavailable);
        }
        if create {
            keys::create_folder(&self.data).map_err(|_| HistoryError::Unavailable)?;
            keys::create_folder(&dir).map_err(|_| HistoryError::Unavailable)?;
        }
        Ok(keys::folder_state(&dir) == Folder::Real)
    }

    /// Reads one chat file without following a link; anything that is not exactly a chat is `Err`.
    /// The file is opened `O_NOFOLLOW | O_NONBLOCK` and its type is checked on the open descriptor, so a pipe
    /// named like a chat can neither be followed nor block the history lock. Scope: the folder is the user's own
    /// 0700 data folder, so a same-user process swapping folders between the checks is out of scope, as for the
    /// key file (`keys.rs`); there is no directory-descriptor walk.
    fn read_one(path: &Path, id: &str) -> Result<Entry, HistoryError> {
        decode(&Self::read_bytes(path)?, id)
    }

    fn read_bytes(path: &Path) -> Result<Vec<u8>, HistoryError> {
        match std::fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_file() => {}
            _ => return Err(HistoryError::Invalid),
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::custom_flags(
            &mut options,
            libc::O_NOFOLLOW | libc::O_NONBLOCK,
        );
        let file = options.open(path).map_err(|_| HistoryError::Invalid)?;
        if !file.metadata().is_ok_and(|m| m.is_file()) {
            return Err(HistoryError::Invalid);
        }
        let mut bytes = Vec::new();
        file.take(FILE_MAX + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| HistoryError::Invalid)?;
        if bytes.len() as u64 > FILE_MAX {
            return Err(HistoryError::Invalid);
        }
        Ok(bytes)
    }

    /// Renames an unreadable file to `.bad` and notes it; a failed rename leaves it and says `NotKept`.
    fn set_aside(path: &Path, st: &mut State) {
        let mut bad = path.as_os_str().to_owned();
        bad.push(".bad");
        step();
        st.notice = if std::fs::rename(path, PathBuf::from(bad)).is_ok() {
            st.notice.or(Some(Notice::SetAside))
        } else {
            Some(Notice::NotKept)
        };
    }

    /// Reads every chat file, sets aside the odd ones, evicts beyond the cap and rebuilds the index.
    fn scan(&self, st: &mut State) -> Result<Vec<Entry>, HistoryError> {
        let dir = self.dir();
        let mut loaded = Vec::new();
        if self.ready(false)? {
            keys::sweep_staged(&dir, STAGED_PREFIX, STAGED_SUFFIX);
            let names = std::fs::read_dir(&dir).map_err(|_| HistoryError::Unavailable)?;
            for name in names.flatten().map(|e| e.file_name()) {
                let Some(name) = name.to_str() else { continue };
                let Some(id) = id_of(name) else { continue };
                let path = dir.join(name);
                match Self::read_one(&path, id) {
                    Ok(entry) => loaded.push(entry),
                    Err(_) if std::fs::symlink_metadata(&path).is_err() => {}
                    Err(_) => Self::set_aside(&path, st),
                }
            }
            Self::trim_bad(&dir);
        }
        loaded.sort_by(|a, b| (b.closed_at, &a.id).cmp(&(a.closed_at, &b.id)));
        let mut kept = 0;
        loaded.retain(|entry| {
            kept += 1;
            if kept <= CLOSED_LIMIT || self.in_use(&entry.id) {
                return true;
            }
            // Over the cap: the oldest goes. A failed delete keeps it out of the list, not off the disk.
            step();
            let _ = std::fs::remove_file(self.path(&entry.id));
            self.drop_beside(&entry.id);
            false
        });
        st.index = Some(
            loaded
                .iter()
                .map(|e| {
                    (
                        e.id.clone(),
                        Meta {
                            closed_at: e.closed_at,
                            origin: e.origin_key(),
                        },
                    )
                })
                .collect(),
        );
        Ok(loaded)
    }

    /// Deletes one entry of the history folder without following a link: a real folder (a quarantined one) goes
    /// with its content, anything else (a file, a pipe, a link itself) is unlinked. Callers pass only paths built
    /// from a fully validated `chat-<32 lowercase hex>.json(.bad)` name.
    fn remove_entry(path: &Path) -> io::Result<()> {
        step();
        match std::fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_dir() => std::fs::remove_dir_all(path),
            Ok(_) => std::fs::remove_file(path),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// Keeps the newest `BAD_KEEP` set-aside copies. Only names of exactly the set-aside shape are touched.
    fn trim_bad(dir: &Path) {
        let Ok(names) = std::fs::read_dir(dir) else {
            return;
        };
        let mut bad: Vec<(std::time::SystemTime, PathBuf)> = names
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| bad_id_of(n).is_some() || journal::bad_id_of(n).is_some())
            })
            .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
            .collect();
        bad.sort();
        let extra = bad.len().saturating_sub(BAD_KEEP);
        for (_, path) in bad.into_iter().take(extra) {
            let _ = Self::remove_entry(&path);
        }
    }

    pub(crate) fn list(&self, st: &mut State) -> Result<Listing, HistoryError> {
        Ok(Listing {
            entries: self.scan(st)?,
        })
    }

    pub(super) fn has_saved_chat(&self, id: &str) -> bool {
        !matches!(std::fs::symlink_metadata(self.path(id)), Err(e) if e.kind() == io::ErrorKind::NotFound)
    }

    /// Reads one stored chat whole, for the page to open it (#511). Same strict checks as the list; a file that
    /// is missing or unreadable is `Invalid` (the next list sets an odd one aside).
    pub(crate) fn get(&self, id: &str) -> Result<Entry, HistoryError> {
        if !valid_id(id) {
            return Err(HistoryError::Invalid);
        }
        if !self.ready(false)? {
            return Err(HistoryError::Invalid);
        }
        Self::read_one(&self.path(id), id)
    }

    pub(crate) fn put(&self, st: &mut State, entry: &Entry) -> Result<(), HistoryError> {
        self.put_with(
            st,
            entry,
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

    /// The write with its three fallible steps injectable (like the key file's). A failed write, sync or
    /// rename removes the staged file, never the destination.
    pub(crate) fn put_with(
        &self,
        st: &mut State,
        entry: &Entry,
        write: impl FnOnce(&mut std::fs::File, &[u8]) -> io::Result<()>,
        sync: impl FnOnce(&std::fs::File) -> io::Result<()>,
        persist: impl FnOnce(NamedTempFile, &Path) -> Result<(), NamedTempFile>,
    ) -> Result<(), HistoryError> {
        check(entry)?;
        if st.tombstones.contains(&entry.id) || st.removing.contains(&entry.id) {
            return Err(HistoryError::Stale);
        }
        self.ready(true)?;
        let bytes = encode(entry)?;
        if st.index.is_none() {
            self.scan(st)?;
        }
        let dir = self.dir();
        keys::sweep_staged(&dir, STAGED_PREFIX, STAGED_SUFFIX);
        let mut staged = tempfile::Builder::new()
            .prefix(STAGED_PREFIX)
            .suffix(STAGED_SUFFIX)
            .tempfile_in(&dir)
            .map_err(|_| HistoryError::NotSaved)?;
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
        step();
        if write(staged.as_file_mut(), &bytes).is_err() || sync(staged.as_file()).is_err() {
            return Err(discard(staged));
        }
        if self.note_next(&entry.id, &bytes).is_err() {
            return Err(discard(staged));
        }
        step();
        persist(staged, &self.path(&entry.id)).map_err(discard)?;
        #[cfg(unix)]
        let _ = std::fs::File::open(&dir).and_then(|d| d.sync_all());
        if let Some(index) = st.index.as_mut() {
            index.insert(
                entry.id.clone(),
                Meta {
                    closed_at: entry.closed_at,
                    origin: entry.origin_key(),
                },
            );
        }
        self.evict(st);
        // The chat file is written and named first; only then does its open-chat journal go (a crash between the
        // two leaves both, and recovery lets the chat file win).
        self.drop_journal(&entry.id);
        Ok(())
    }

    /// Deletes the oldest chats beyond the cap; same order as the page.
    fn evict(&self, st: &mut State) {
        let Some(index) = st.index.as_mut() else {
            return;
        };
        let mut all: Vec<(i64, String)> = index
            .iter()
            .map(|(id, m)| (m.closed_at, id.clone()))
            .collect();
        all.sort_by(|a, b| (b.0, &a.1).cmp(&(a.0, &b.1)));
        for (_, id) in all.into_iter().skip(CLOSED_LIMIT) {
            // Open again, or with something still to be added to it: it is not the oldest any more.
            if self.in_use(&id) {
                continue;
            }
            step();
            let gone = match std::fs::remove_file(self.path(&id)) {
                Ok(()) => true,
                Err(e) => e.kind() == io::ErrorKind::NotFound,
            };
            if gone {
                self.drop_beside(&id);
                index.remove(&id);
            }
        }
    }

    /// Deletes both exact paths of a chat (`chat-<id>.json` and its `.json.bad` copy). Only when both are gone is
    /// the id recorded as removed; a failure records nothing, so a later write of the same chat still works.
    pub(crate) fn remove(&self, st: &mut State, id: &str) -> Result<(), HistoryError> {
        let job = self.remove_begin(st, id)?;
        let disk = job.disk();
        job.finish(st, disk)
    }

    /// First step of Remove, under the history lock: checks the id, holds the chat (so no task starts to carry
    /// it on) and marks it as being removed so a slow save cannot bring it back while the disk work runs.
    pub(crate) fn remove_begin(&self, st: &mut State, id: &str) -> Result<RemoveJob, HistoryError> {
        if !valid_id(id) {
            return Err(HistoryError::Invalid);
        }
        // Held while it goes, so no task can start to carry it on. One that already has would write it again at its
        // close, under an id recorded as removed, and what was said would be lost.
        let claim = self.claim(id).ok_or(HistoryError::NotRemoved)?;
        // A mark that is already there is from a removal that never finished: nothing else can hold the claim.
        st.removing.insert(id.to_owned());
        Ok(RemoveJob {
            store: self.clone(),
            id: id.to_owned(),
            _claim: claim,
        })
    }

    /// Deletes every chat file, set-aside copy and staged file. Only names of exactly the expected shape are
    /// touched. The generation is bumped first, so a write that was already on its way is dropped whatever its id.
    /// An id is recorded as removed only when both of its exact paths are confirmed absent afterwards; any error
    /// (a delete, or the folder walk itself) makes the whole Clear fail, so nothing is reported cleared that is not.
    pub(crate) fn clear(&self, st: &mut State) -> Result<(), HistoryError> {
        self.clear_with(st, journal::stop_all, journal::sweep)
    }

    /// [`Self::clear`] with the journal writer's two steps passed in.
    fn clear_with(
        &self,
        st: &mut State,
        stop_all: impl FnOnce() -> Option<bool>,
        sweep: impl FnOnce(),
    ) -> Result<(), HistoryError> {
        let job = self.clear_begin(st);
        let outcome = job.disk(stop_all, sweep);
        job.finish(st, outcome)
    }

    /// First step of Clear, under the history lock: the new generation (so a write already on its way is
    /// stale) and the ids the index knew.
    pub(crate) fn clear_begin(&self, st: &mut State) -> ClearJob {
        st.generation += 1;
        st.notice = None;
        st.restored.clear();
        let known: Vec<String> = st.index.iter().flat_map(|i| i.keys().cloned()).collect();
        st.index = None;
        ClearJob {
            store: self.clone(),
            known,
        }
    }

    /// The walk of [`Self::clear`] over the names it was given (an `Err` is a folder entry that could not be read).
    fn clear_walk(
        &self,
        st: &mut State,
        known: Vec<String>,
        names: impl Iterator<Item = io::Result<std::ffi::OsString>>,
        journals: bool,
    ) -> Result<(), HistoryError> {
        let dir = self.dir();
        let mut seen: BTreeSet<String> = known.into_iter().collect();
        let mut complete = true;
        for name in names {
            let Ok(name) = name else {
                complete = false;
                continue;
            };
            let Some(name) = name.to_str() else { continue };
            if let Some(id) = id_of(name).or_else(|| bad_id_of(name)) {
                seen.insert(id.to_owned());
                complete &= Self::remove_entry(&dir.join(name)).is_ok();
            } else if (name.starts_with(STAGED_PREFIX) && name.ends_with(STAGED_SUFFIX))
                || (journals
                    && (journal::id_of(name)
                        .or_else(|| journal::bad_id_of(name))
                        .or_else(|| engine::id_of(name))
                        .or_else(|| resume::id_of(name))
                        .is_some()
                        || engine::staged(name)
                        || resume::staged(name)))
            {
                complete &= Self::remove_entry(&dir.join(name)).is_ok();
            }
        }
        let absent = |path: PathBuf| matches!(std::fs::symlink_metadata(path), Err(e) if e.kind() == io::ErrorKind::NotFound);
        for id in seen {
            let bad = dir.join(format!("{FILE_PREFIX}{id}{BAD_SUFFIX}"));
            if absent(self.path(&id)) && absent(bad) {
                if !self.claimed(&id) {
                    st.tombstones.insert(id);
                }
            } else {
                complete = false;
            }
        }
        if complete {
            Ok(())
        } else {
            Err(HistoryError::NotSaved)
        }
    }
}

/// Comes right before every change on disk that continue, close and recovery make. In the app it does nothing; the
/// crash-safety table in `resume_tests` stops the work here, as a dead process would.
fn step() {
    #[cfg(all(test, unix))]
    crash::step();
}

#[cfg(all(test, unix))]
pub(crate) mod crash {
    use std::cell::Cell;

    thread_local!(static LEFT: Cell<Option<usize>> = const { Cell::new(None) });

    /// Stops this thread before its change number `n` (from 0).
    pub(crate) fn arm(n: usize) {
        LEFT.set(Some(n));
    }

    pub(crate) fn disarm() {
        LEFT.set(None);
    }

    pub(super) fn step() {
        match LEFT.get() {
            Some(0) => {
                LEFT.set(None);
                std::panic::resume_unwind(Box::new("stopped"));
            }
            Some(n) => LEFT.set(Some(n - 1)),
            None => {}
        }
    }
}

/// File origins come from the in-memory index. For a scan including Terminal, also read the private
/// engine files of kept or open chats. The authoritative check runs again when saving.
pub(crate) fn origins(terminal: bool) -> BTreeSet<(crate::chat_sources::Source, String)> {
    let Ok(st) = HISTORY.lock() else {
        return BTreeSet::new();
    };
    let store = terminal
        .then(root)
        .flatten()
        .map(|root| Store::new(root.to_path_buf()));
    import_origins(&st, store.as_ref())
}

pub(crate) fn import_origins(
    st: &State,
    terminal: Option<&Store>,
) -> BTreeSet<(crate::chat_sources::Source, String)> {
    let mut origins = origins_in(st);
    if let Some(store) = terminal
        && let Ok(sessions) = store.sessions()
    {
        origins.extend(
            sessions
                .into_iter()
                .map(|id| (crate::chat_sources::Source::Terminal, id)),
        );
    }
    origins
}

fn origins_in(st: &State) -> BTreeSet<(crate::chat_sources::Source, String)> {
    st.index
        .iter()
        .flat_map(BTreeMap::values)
        .filter_map(|meta| meta.origin.clone())
        .collect()
}

/// Fixed refusal text for a window or origin that may not call this command.
const FAILED: &str = "chat_history failed";

fn gate(window: &WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().ok();
    if let Err(why) =
        crate::picker::authorize(window.label(), url.as_ref(), crate::picker::granted())
    {
        crate::stop_log::warning(format!("chela-app: chat history refused ({why:?})\n"));
        return Err(FAILED);
    }
    Ok(())
}

/// A `sources` request: the scan runs off the async runtime and outside the history lock.
async fn sources_reply(
    window: &WebviewWindow,
    wanted: &[crate::chat_sources::Source],
) -> command::Reply {
    let home = window
        .app_handle()
        .path()
        .home_dir()
        .ok()
        .filter(|h| h.is_absolute());
    let (true, Some(home)) = (supported(), home) else {
        return command::Reply::NotOffered;
    };
    let exe = crate::run::managed(window.app_handle()).chela_path();
    let reply = crate::chat_sources::sources(home, wanted.to_vec(), exe).await;
    if reply.is_failure() {
        crate::stop_log::warning(command::log_line("sources", reply.code()));
    }
    reply
}

/// A `continue_folder` request: one stored work folder checked off the async runtime. The answer is a display
/// form or nothing; the page never learns why. Nothing of it is logged.
async fn continue_reply(window: &WebviewWindow, folder: String) -> command::Reply {
    let home = window
        .app_handle()
        .path()
        .home_dir()
        .ok()
        .filter(|h| h.is_absolute());
    let (true, Some(home)) = (supported(), home) else {
        return command::Reply::NotOffered;
    };
    command::Reply::ContinueFolder {
        folder: crate::chat_sources::continue_folder(home, folder).await,
    }
}

/// `continue_info`'s answer with the chat's own folder for the copy box, checked as `continue_folder` checks one.
async fn info_reply(
    state: resume::ContinueState,
    folder: Option<String>,
    path: Option<String>,
    home: Option<PathBuf>,
) -> command::Reply {
    let (chip, outside_home) = match (path, home) {
        (Some(path), Some(home)) => {
            use chela_bridge::folder::OrdinaryFolderRefusal::{OutsideHome, Unavailable};
            match crate::chat_sources::continue_folder_result(home, path).await {
                Ok(chip) => (Some(chip), false),
                Err(OutsideHome) => (None, true),
                Err(Unavailable) => (None, false),
            }
        }
        _ => (None, false),
    };
    command::Reply::ContinueInfo {
        state,
        folder,
        chip,
        outside_home,
    }
}

/// Called under the history lock, after the worker has read the transcript.
pub(crate) fn commit_terminal(
    store: &Store,
    st: &mut State,
    generation: Option<u64>,
    chat: crate::chat_sources::ReadChat,
    closed_at: i64,
) -> Result<Summary, crate::chat_sources::ItemOutcome> {
    if generation != Some(st.generation()) {
        return Err(crate::chat_sources::ItemOutcome::Gone);
    }
    save_terminal(store, st, chat, closed_at)
}

/// Save a Terminal snapshot as an ordinary Earlier chat. The real session id lives only in its engine file.
/// The caller holds HISTORY throughout the duplicate check and both writes.
fn save_terminal(
    store: &Store,
    st: &mut State,
    chat: crate::chat_sources::ReadChat,
    closed_at: i64,
) -> Result<Summary, crate::chat_sources::ItemOutcome> {
    save_terminal_with(store, st, chat, closed_at, journal::new_id(), Store::put)
}

fn save_terminal_with(
    store: &Store,
    st: &mut State,
    chat: crate::chat_sources::ReadChat,
    closed_at: i64,
    id: String,
    put: impl FnOnce(&Store, &mut State, &Entry) -> Result<(), HistoryError>,
) -> Result<Summary, crate::chat_sources::ItemOutcome> {
    use crate::chat_sources::ItemOutcome::{AlreadyImported, Failed};
    let entry = Entry {
        version: 1,
        id,
        source: Source::Closed,
        number: 0,
        name: chat.title,
        folder: None,
        closed_at,
        truncated: chat.truncated,
        too_long: false,
        messages: chat.messages,
        origin: None,
        recovered: false,
    };
    check(&entry).map_err(|_| Failed)?;
    if store
        .sessions()
        .map_err(|_| Failed)?
        .contains(chat.engine.session())
    {
        return Err(AlreadyImported);
    }
    if store.has_chat(&entry.id) || store.engine(&entry.id).is_some() {
        return Err(Failed);
    }
    store
        .keep_engine(&entry.id, &chat.engine)
        .map_err(|_| Failed)?;
    if (chat.cut && store.mark_cut(&entry.id).is_err()) || put(store, st, &entry).is_err() {
        store.drop_beside(&entry.id);
        return Err(Failed);
    }
    if !st
        .index
        .as_ref()
        .is_some_and(|index| index.contains_key(&entry.id))
    {
        return Err(Failed);
    }
    let mut summary = entry.summary();
    summary.cut = chat.cut;
    Ok(summary)
}

/// Keep the picker's order using its batch stamp, bounded to the last five minutes.
fn import_closed_at(now: i64, stamp: Option<i64>, index: usize) -> i64 {
    let at = stamp
        .unwrap_or(now)
        .clamp(now.saturating_sub(300_000).max(0), now);
    (at - index as i64).max(0)
}

/// Read off the history lock; only an on-time result is allowed to save under it.
async fn import_reply(
    scan: u32,
    ids: Vec<u32>,
    generation: Option<u64>,
    stamp: Option<i64>,
) -> command::Reply {
    let Some(root) = root().filter(|_| supported()) else {
        return command::Reply::NotOffered;
    };
    let reply = match crate::chat_sources::import_sources(scan, ids).await {
        Ok(reads) => tauri::async_runtime::spawn_blocking(move || {
            let Ok(mut st) = HISTORY.lock() else {
                return command::Reply::NotSaved;
            };
            let store = Store::new(root.to_path_buf());
            let now = journal::now_ms();
            crate::chat_sources::import_commit_with(
                reads,
                |path, identity, tail| {
                    crate::import_chat::kept().remember_found(path, identity, tail)
                },
                |index, chat| {
                    commit_terminal(
                        &store,
                        &mut st,
                        generation,
                        chat,
                        import_closed_at(now, stamp, index),
                    )
                },
            )
        })
        .await
        .unwrap_or(command::Reply::NotSaved),
        Err(reply) => reply,
    };
    if reply.is_failure() {
        crate::stop_log::warning(command::log_line("import_sources", reply.code()));
    }
    reply
}

/// The command behind Earlier chats and Settings › About › Clear chat history (#483). The request arrives as
/// plain JSON and is read only after the window is authorised, so a malformed one from an unauthorised page
/// gets the same fixed refusal as any other call.
#[tauri::command]
pub(crate) async fn chat_history(
    window: WebviewWindow,
    request: serde_json::Value,
) -> Result<command::Reply, &'static str> {
    gate(&window)?;
    let request = match command::decode(request) {
        Ok(request) => request,
        Err(reply) => {
            crate::stop_log::warning(command::log_line("request", reply.code()));
            return Ok(reply);
        }
    };
    let request = match request {
        // The walk never holds the history lock (Quit's write gate must not wait for it).
        command::Request::Sources { sources } => return Ok(sources_reply(&window, &sources).await),
        command::Request::ImportSources {
            scan,
            ids,
            generation,
            stamp,
        } => {
            return Ok(import_reply(scan, ids, generation, stamp).await);
        }
        command::Request::ContinueFolder { folder } => {
            return Ok(continue_reply(&window, folder).await);
        }
        other => other,
    };
    let action = request.action();
    let Some(root) = root().filter(|_| supported()) else {
        return Ok(command::Reply::NotOffered);
    };
    let store = Store::new(root.to_path_buf());
    // Remove and Clear do their disk work (a journal wait, deletes, the folder walk) outside the history lock.
    if matches!(
        &request,
        command::Request::Remove { .. } | command::Request::Clear {}
    ) {
        let reply = match request {
            command::Request::Remove { id } => {
                let store = store.clone();
                tauri::async_runtime::spawn_blocking(move || remove_reply(&store, &id))
                    .await
                    .unwrap_or(command::Reply::NotSaved)
            }
            command::Request::Clear {} => {
                let store = store.clone();
                tauri::async_runtime::spawn_blocking(move || clear_reply(&store))
                    .await
                    .unwrap_or(command::Reply::NotSaved)
            }
            _ => unreachable!("matched Remove or Clear"),
        };
        if reply.is_failure() {
            crate::stop_log::warning(command::log_line(action, reply.code()));
        }
        return Ok(reply);
    }
    // Disk I/O: off the async runtime's threads.
    let chat = match &request {
        command::Request::ContinueInfo { id } => Some(id.clone()),
        _ => None,
    };
    let done = tauri::async_runtime::spawn_blocking(move || match HISTORY.lock() {
        Ok(mut st) => {
            let path = chat.and_then(|id| store.continue_folder_path(&id));
            (command::handle(&store, &mut st, request), path)
        }
        Err(_) => (command::Reply::NotSaved, None),
    })
    .await;
    let (mut reply, path) = done.unwrap_or((command::Reply::NotSaved, None));
    if let command::Reply::ContinueInfo { state, folder, .. } = reply {
        let home = window.app_handle().path().home_dir().ok();
        reply = info_reply(state, folder, path, home.filter(|h| h.is_absolute())).await;
    }
    if reply.is_failure() {
        crate::stop_log::warning(command::log_line(action, reply.code()));
    }
    Ok(reply)
}

/// Remove with its disk work off the history lock. The id is marked as being removed under the lock first, so a
/// slow save that arrives meanwhile is refused instead of bringing the chat back.
fn remove_reply(store: &Store, id: &str) -> command::Reply {
    let job = match HISTORY.lock() {
        Ok(mut st) => match store.remove_begin(&mut st, id) {
            Ok(job) => job,
            Err(e) => return command::failed(e),
        },
        Err(_) => return command::Reply::NotSaved,
    };
    let disk = job.disk();
    match HISTORY.lock() {
        Ok(mut st) => job
            .finish(&mut st, disk)
            .map_or_else(command::failed, |()| command::Reply::Removed),
        Err(_) => command::Reply::NotSaved,
    }
}

/// Clear with its journal purge, folder walk and sweep off the history lock. The new generation is taken under
/// the lock first, so a save already on its way is stale while the disk work runs.
fn clear_reply(store: &Store) -> command::Reply {
    let job = match HISTORY.lock() {
        Ok(mut st) => store.clear_begin(&mut st),
        Err(_) => return command::Reply::NotSaved,
    };
    let outcome = job.disk(journal::stop_all, journal::sweep);
    match HISTORY.lock() {
        Ok(mut st) => {
            let generation = st.generation();
            match job.finish(&mut st, outcome) {
                Ok(()) => command::Reply::Cleared { generation },
                Err(_) => command::Reply::NotCleared { generation },
            }
        }
        Err(_) => command::Reply::NotSaved,
    }
}

/// Removes the staged file (best effort; the error being reported is the primary one).
fn discard(staged: NamedTempFile) -> HistoryError {
    let (file, path) = staged.into_parts();
    drop(file);
    let _ = path.close();
    HistoryError::NotSaved
}

#[cfg(test)]
pub(crate) mod tests;
