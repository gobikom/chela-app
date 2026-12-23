//! Chat history kept between launches (#483).
//!
//! Invariant: chat content (message text, task names, folders) is only ever written to the user-only history
//! store (`<app_data_dir>/chat-history/chat-<32hex>.json`, 0600 in a 0700 folder that is not a link, replaced
//! atomically) and never to logs, `Debug` output, error texts, `preferences.json`, `config.json`, the project
//! folder or any other file.
//!
//! One self-describing file per chat; the folder is the index. A write stages the file in the same folder
//! (owner-only before it is named), syncs it and renames it over the old one, so a reader sees the old or the
//! new whole file. A file that is a link, a pipe, a folder, oversized, not exactly the expected shape or whose
//! id differs from its name is renamed `*.json.bad` (rename never follows a link) and noted once. Every failure
//! is a fixed code; the log gets a fixed ASCII line and nothing else.
//!
//! The store takes its mutable state from the caller (`State`), so each test is its own "process".
use crate::keys::{self, Folder};
use chela_bridge::folder;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::WebviewWindow;
use tempfile::NamedTempFile;

mod command;

const DIR_NAME: &str = "chat-history";
const FILE_PREFIX: &str = "chat-";
const FILE_SUFFIX: &str = ".json";
const BAD_SUFFIX: &str = ".json.bad";
const STAGED_PREFIX: &str = ".chat-";
const STAGED_SUFFIX: &str = ".tmp";
/// Closed and imported chats kept; the oldest beyond this are deleted (the page keeps the same number).
pub(crate) const CLOSED_LIMIT: usize = 10;
/// The most open tasks the bridge admits at once.
const OPEN_LIMIT: usize = 2;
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
enum Role {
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

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Open,
    Closed,
}

/// One message of a stored chat. No `Debug` derive: it holds chat text.
#[derive(Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StoredMessage {
    role: Role,
    text: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    incomplete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prompt_status: Option<PromptStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<Note>,
}

/// One stored chat. No `Debug` derive: it holds chat text, task names and folders.
#[derive(Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Entry {
    version: u32,
    id: String,
    source: Source,
    state: Phase,
    task: Option<String>,
    number: u32,
    name: Option<String>,
    folder: Option<String>,
    closed_at: i64,
    truncated: bool,
    too_long: bool,
    messages: Vec<StoredMessage>,
}

impl std::fmt::Debug for Entry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Entry {{ messages: {} }}", self.messages.len())
    }
}

/// An entry as the page reads it: orphaned open chats come as closed rows that ended when the app closed.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListedEntry {
    #[serde(flatten)]
    entry: Entry,
    ended_at_quit: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HistoryError {
    Unavailable,
    NotSaved,
    Invalid,
    /// The id was removed or cleared in this process (or the page's generation is old): the write is dropped on purpose.
    Stale,
}

impl HistoryError {
    #[cfg(test)]
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Unavailable => "unavailable",
            Self::NotSaved => "not_saved",
            Self::Invalid => "invalid",
            Self::Stale => "stale",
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

/// The shape and size limits both the page's entries and the files read back must meet.
fn check(entry: &Entry) -> Result<(), HistoryError> {
    let task_ok = entry
        .task
        .as_ref()
        .is_none_or(|t| !t.is_empty() && t.len() <= 32 && t.bytes().all(|b| b.is_ascii_digit()));
    let name_ok = entry.name.as_ref().is_none_or(|n| n.len() <= NAME_MAX);
    let folder_ok = entry
        .folder
        .as_ref()
        .is_none_or(|f| f.len() <= folder::MAX_FOLDER && !folder::spoofable(f));
    let text: usize = entry.messages.iter().map(|m| m.text.len()).sum();
    let imported = entry.source != Source::Closed;
    let imported_ok =
        !imported || (entry.state == Phase::Closed && entry.number == 0 && entry.task.is_none());
    let ok = entry.version == 1
        && valid_id(&entry.id)
        && task_ok
        && name_ok
        && folder_ok
        && entry.number <= NUMBER_MAX
        && (0..=TIME_MAX).contains(&entry.closed_at)
        && entry.messages.len() <= MESSAGES_MAX
        && text <= TEXT_MAX
        && (!entry.too_long || entry.messages.is_empty())
        && imported_ok;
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
#[derive(Clone, Copy)]
struct Meta {
    closed_at: i64,
    /// Open and written by this process: the page may still have its task.
    open_here: bool,
}

/// The one authority over the history in this process.
pub(crate) struct State {
    /// Open chats this process wrote (`put` with `open`). Any other open file is from an earlier run.
    written_open: BTreeSet<String>,
    /// Removed or cleared ids: a later `put` for one is refused.
    tombstones: BTreeSet<String>,
    notice: Option<Notice>,
    /// Bumped by every Clear; a write that carries an older one is dropped (the page learns it from list and clear).
    generation: u64,
    /// Every chat file seen or written: lets a put evict without reading the other chats.
    index: Option<BTreeMap<String, Meta>>,
}

impl State {
    pub(crate) const fn new() -> Self {
        Self {
            written_open: BTreeSet::new(),
            tombstones: BTreeSet::new(),
            notice: None,
            generation: 0,
            index: None,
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

pub(crate) fn root() -> Option<&'static Path> {
    ROOT.get().map(PathBuf::as_path)
}

/// What a list answers with.
pub(crate) struct Listing {
    pub(crate) entries: Vec<ListedEntry>,
}

pub(crate) struct Store {
    data: PathBuf,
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
        decode(&bytes, id)
    }

    /// Renames an unreadable file to `.bad` and notes it; a failed rename leaves it and says `NotKept`.
    fn set_aside(path: &Path, st: &mut State) {
        let mut bad = path.as_os_str().to_owned();
        bad.push(".bad");
        st.notice = if std::fs::rename(path, PathBuf::from(bad)).is_ok() {
            st.notice.or(Some(Notice::SetAside))
        } else {
            Some(Notice::NotKept)
        };
    }

    /// Reads every chat file, sets aside the odd ones, evicts beyond the cap and rebuilds the index.
    fn scan(&self, st: &mut State) -> Result<Vec<(Entry, bool)>, HistoryError> {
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
                    Ok(entry) => {
                        let orphan = entry.state == Phase::Open && !st.written_open.contains(id);
                        loaded.push((entry, orphan));
                    }
                    Err(_) if std::fs::symlink_metadata(&path).is_err() => {}
                    Err(_) => Self::set_aside(&path, st),
                }
            }
            Self::trim_bad(&dir);
        }
        // Closed chats and orphaned open ones count toward the cap; open chats of this run do not.
        loaded.sort_by(|a, b| (b.0.closed_at, &a.0.id).cmp(&(a.0.closed_at, &b.0.id)));
        let mut closed_like = 0;
        loaded.retain(|(entry, orphan)| {
            if entry.state == Phase::Open && !orphan {
                return true;
            }
            closed_like += 1;
            if closed_like <= CLOSED_LIMIT {
                return true;
            }
            // Over the cap: the oldest goes. A failed delete keeps it out of the list, not off the disk.
            let _ = std::fs::remove_file(self.path(&entry.id));
            false
        });
        st.index = Some(
            loaded
                .iter()
                .map(|(e, orphan)| {
                    let open_here = e.state == Phase::Open && !orphan;
                    (
                        e.id.clone(),
                        Meta {
                            closed_at: e.closed_at,
                            open_here,
                        },
                    )
                })
                .collect(),
        );
        Ok(loaded)
    }

    /// Deletes one entry of the history folder without following a link: a real folder (a quarantined one) goes
    /// with its content, anything else (a file, a pipe, a link itself) is unlinked.
    fn remove_entry(path: &Path) -> io::Result<()> {
        match std::fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_dir() => std::fs::remove_dir_all(path),
            Ok(_) => std::fs::remove_file(path),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// Keeps the newest `BAD_KEEP` set-aside copies.
    fn trim_bad(dir: &Path) {
        let Ok(names) = std::fs::read_dir(dir) else {
            return;
        };
        let mut bad: Vec<(std::time::SystemTime, PathBuf)> = names
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with(FILE_PREFIX) && n.ends_with(BAD_SUFFIX))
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
        let entries = self
            .scan(st)?
            .into_iter()
            .map(|(mut entry, orphan)| {
                if orphan {
                    entry.state = Phase::Closed;
                    entry.task = None;
                }
                ListedEntry {
                    entry,
                    ended_at_quit: orphan,
                }
            })
            .collect();
        Ok(Listing { entries })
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
        if st.tombstones.contains(&entry.id) {
            return Err(HistoryError::Stale);
        }
        let bytes = encode(entry)?;
        self.ready(true)?;
        if st.index.is_none() {
            self.scan(st)?;
        }
        let index = st.index.get_or_insert_with(BTreeMap::new);
        let open_now = entry.state == Phase::Open;
        if open_now {
            let others = index
                .iter()
                .filter(|(id, meta)| meta.open_here && **id != entry.id)
                .count();
            if others >= OPEN_LIMIT {
                return Err(HistoryError::Invalid);
            }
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
        if write(staged.as_file_mut(), &bytes).is_err() || sync(staged.as_file()).is_err() {
            return Err(discard(staged));
        }
        persist(staged, &self.path(&entry.id)).map_err(discard)?;
        #[cfg(unix)]
        let _ = std::fs::File::open(&dir).and_then(|d| d.sync_all());
        if open_now {
            st.written_open.insert(entry.id.clone());
        } else {
            st.written_open.remove(&entry.id);
        }
        if let Some(index) = st.index.as_mut() {
            index.insert(
                entry.id.clone(),
                Meta {
                    closed_at: entry.closed_at,
                    open_here: open_now,
                },
            );
        }
        if !open_now {
            self.evict(st);
        }
        Ok(())
    }

    /// Deletes the oldest closed (or orphaned open) chats beyond the cap; same order as the page.
    fn evict(&self, st: &mut State) {
        let Some(index) = st.index.as_mut() else {
            return;
        };
        let mut closed: Vec<(i64, String)> = index
            .iter()
            .filter(|(_, m)| !m.open_here)
            .map(|(id, m)| (m.closed_at, id.clone()))
            .collect();
        closed.sort_by(|a, b| (b.0, &a.1).cmp(&(a.0, &b.1)));
        for (_, id) in closed.into_iter().skip(CLOSED_LIMIT) {
            let gone = match std::fs::remove_file(self.path(&id)) {
                Ok(()) => true,
                Err(e) => e.kind() == io::ErrorKind::NotFound,
            };
            if gone {
                index.remove(&id);
            }
        }
    }

    pub(crate) fn remove(&self, st: &mut State, id: &str) -> Result<(), HistoryError> {
        if !valid_id(id) {
            return Err(HistoryError::Invalid);
        }
        // Tombstone first: a put that races this remove must lose.
        st.tombstones.insert(id.to_owned());
        st.written_open.remove(id);
        if let Some(index) = st.index.as_mut() {
            index.remove(id);
        }
        if !self.ready(false)? {
            return Ok(());
        }
        match std::fs::remove_file(self.path(id)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(HistoryError::NotSaved),
        }
    }

    /// Deletes every chat file, set-aside copy and staged file. Every id it knew is refused afterwards.
    pub(crate) fn clear(&self, st: &mut State) -> Result<(), HistoryError> {
        let known: Vec<String> = st
            .written_open
            .iter()
            .cloned()
            .chain(st.index.iter().flat_map(|i| i.keys().cloned()))
            .collect();
        st.tombstones.extend(known);
        st.written_open.clear();
        st.index = None;
        st.notice = None;
        st.generation += 1;
        if !self.ready(false)? {
            return Ok(());
        }
        let dir = self.dir();
        let names = std::fs::read_dir(&dir).map_err(|_| HistoryError::Unavailable)?;
        let mut failed = false;
        for name in names.flatten().map(|e| e.file_name()) {
            let Some(name) = name.to_str() else { continue };
            let chat = name.starts_with(FILE_PREFIX)
                && (name.ends_with(FILE_SUFFIX) || name.ends_with(BAD_SUFFIX));
            let staged = name.starts_with(STAGED_PREFIX) && name.ends_with(STAGED_SUFFIX);
            if !(chat || staged) {
                continue;
            }
            if let Some(id) = id_of(name) {
                st.tombstones.insert(id.to_owned());
            }
            if Self::remove_entry(&dir.join(name)).is_err() {
                failed = true;
            }
        }
        if failed {
            Err(HistoryError::NotSaved)
        } else {
            Ok(())
        }
    }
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
    let action = request.action();
    let Some(root) = root().filter(|_| supported()) else {
        return Ok(command::Reply::NotOffered);
    };
    let store = Store::new(root.to_path_buf());
    // Disk I/O: off the async runtime's threads.
    let done = tauri::async_runtime::spawn_blocking(move || match HISTORY.lock() {
        Ok(mut st) => command::handle(&store, &mut st, request),
        Err(_) => command::Reply::NotSaved,
    })
    .await;
    let reply = done.unwrap_or(command::Reply::NotSaved);
    if reply.is_failure() {
        crate::stop_log::warning(command::log_line(action, reply.code()));
    }
    Ok(reply)
}

/// Removes the staged file (best effort; the error being reported is the primary one).
fn discard(staged: NamedTempFile) -> HistoryError {
    let (file, path) = staged.into_parts();
    drop(file);
    let _ = path.close();
    HistoryError::NotSaved
}

#[cfg(test)]
mod tests;
