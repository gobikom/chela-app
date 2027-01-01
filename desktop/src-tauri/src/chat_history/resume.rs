//! "Continue this chat": a kept chat that chela carries on, and stays **one** chat while it does.
//!
//! The kept file `chat-<H>.json` is not touched while the chat is open again. What is said then goes to a journal of
//! its own, `open-<J>.jsonl`, with `link-<J>.id` beside it naming `H`. So:
//! - a close writes `H` whole (the kept file, then the new part), and only then drops the journal and the link;
//! - a failed save leaves all three, and the next launch adds the journal to the end of `H`;
//! - a crash does the same;
//! - an older build ignores the link and restores the journal as a chat of its own: two rows there, nothing lost.
//!
//! Whether a save was done is decided by which file is there, never by what it says. The link holds the digest of the
//! file the journal started from (`base`) and, from just before each rename, of the bytes about to replace it
//! (`next`). At launch: `next` there, the journal is in it; `base` there, it is not and is added; neither, the file is
//! left alone and the journal becomes a row of its own.
//!
//! The page never sends the kept messages back. It sends the new part, or says it did not see all of it (it was loaded
//! again, or lost the connection), and then the new part is the journal's.
//!
//! `J` is a new id, so a late line of the task that first had `H` can never land in this journal.
//!
//! Same rules as the rest of `chat_history`: the link is 0600 in the 0700 folder, staged and renamed, never followed,
//! never logged. It holds no chat text.
use super::engine::Engine;
use super::journal::{Recovery, Replayed};
use super::{
    Entry, HistoryError, MESSAGES_MAX, Source, State, Store, StoredMessage, TEXT_MAX, check,
    journal, valid_id,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

const PREFIX: &str = "link-";
const SUFFIX: &str = ".id";
const STAGED_PREFIX: &str = ".link-";
const STAGED_SUFFIX: &str = ".tmp";
const FILE_MAX: u64 = 1024;
/// `cut-<id>.id`, empty, beside a chat that lost its newest part: a mark older builds leave alone.
const CUT_PREFIX: &str = "cut-";

#[derive(Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Link {
    version: u32,
    /// The kept chat this journal carries on.
    chat: String,
    /// The digest of that chat's file when the journal started.
    base: String,
    /// The digest of the bytes last about to be written over it.
    next: Option<String>,
}

/// Chats a task of this process has open again, by the kept file's path: not offered again, not evicted.
static CLAIMS: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

fn claims() -> MutexGuard<'static, BTreeSet<PathBuf>> {
    CLAIMS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One open task's hold on a kept chat. Dropping it (the task ended, or never started) lets it go.
pub(super) struct Claim(PathBuf);

impl Drop for Claim {
    fn drop(&mut self) {
        claims().remove(&self.0);
    }
}

/// What the page knows about its own new part. The link on disk says whether there is a kept part.
#[derive(Deserialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct PagePart {
    pub(super) whole: bool,
    /// Parallel to the entry's messages; only user messages can have an id.
    pub(super) prompt_ids: Vec<Option<String>>,
    /// Explicit `unsure` dispositions, including dismissed notices with no entry message. IPC only.
    #[serde(default)]
    pub(super) unsure_prompt_ids: std::collections::BTreeSet<String>,
    /// An explicit reset makes a null name authoritative at close (IPC only).
    #[serde(default)]
    pub(super) name_reset: bool,
}

/// Where a page's write went.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Written {
    /// Under the chat's own id.
    Chat,
    /// As a row of its own: the chat's file could not be completed from here without risking a loss.
    Apart,
}

/// What the page is told about continuing one chat: never the session id or the full path.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ContinueState {
    Yes,
    /// chela could, but the work folder is no longer there as it was.
    Gone,
    No,
}

/// The id in `link-<32hex>.id`, if the name has exactly that shape.
fn link_id_of(name: &str) -> Option<&str> {
    let id = name.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    valid_id(id).then_some(id)
}

/// The id in a file this module makes (`link-<32hex>.id`, `cut-<32hex>.id`).
pub(super) fn id_of(name: &str) -> Option<&str> {
    let cut = || name.strip_prefix(CUT_PREFIX)?.strip_suffix(SUFFIX);
    link_id_of(name).or_else(|| cut().filter(|id| valid_id(id)))
}

/// The staged file of a write that never finished.
pub(super) fn staged(name: &str) -> bool {
    name.starts_with(STAGED_PREFIX) && name.ends_with(STAGED_SUFFIX)
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// The folder is still the very directory chela ran in: there, a directory, and no link anywhere in its path.
fn unchanged(folder: &str) -> bool {
    let folder = Path::new(folder);
    std::fs::canonicalize(folder).is_ok_and(|real| real == folder && real.is_dir())
}

/// Drops the oldest messages until the chat fits what may be kept.
fn trim(entry: &mut Entry) {
    let mut text: usize = entry.messages.iter().map(|m| m.text.len()).sum();
    let mut drop = 0;
    while drop < entry.messages.len()
        && (text > TEXT_MAX || entry.messages.len() - drop > MESSAGES_MAX)
    {
        text -= entry.messages[drop].text.len();
        drop += 1;
    }
    if drop > 0 {
        entry.messages.drain(..drop);
        entry.truncated = true;
    }
}

/// The kept chat with what was said after it, fitted to what may be kept. The one place messages are dropped.
fn joined(mut base: Entry, said: Vec<StoredMessage>) -> Entry {
    base.messages.extend(said);
    trim(&mut base);
    base
}

impl Store {
    pub(super) fn link_path(&self, journal: &str) -> PathBuf {
        self.dir().join(format!("{PREFIX}{journal}{SUFFIX}"))
    }

    pub(super) fn claimed(&self, chat: &str) -> bool {
        claims().contains(&self.path(chat))
    }

    /// As a new process finds it.
    #[cfg(all(test, unix))]
    pub(super) fn forget_claims(&self, chat: &str) {
        claims().remove(&self.path(chat));
    }

    /// Keeps others off the chat, `None` when it is held already: one chela for one chat, however many presses or
    /// windows.
    pub(super) fn claim(&self, chat: &str) -> Option<Claim> {
        let path = self.path(chat);
        claims().insert(path.clone()).then(|| Claim(path))
    }

    /// Not to be evicted: a task has it open, or a journal still waits to be added to it (a crash, a failed save).
    pub(super) fn in_use(&self, chat: &str) -> bool {
        self.claimed(chat) || !self.links_to(chat).is_empty()
    }

    /// The kept chat and what continues it: a closed chat with its text, chela's id, and nothing still waiting to
    /// be added to it. `None` for every other chat, whatever the reason.
    pub(super) fn continuable(&self, chat: &str) -> Option<(Entry, Engine)> {
        let engine = self.engine(chat)?;
        let entry = self.get(chat).ok()?;
        let usable = entry.source == Source::Closed
            && !entry.too_long
            && !entry.messages.is_empty()
            && self.links_to(chat).is_empty();
        usable.then_some((entry, engine))
    }

    /// The answer for the page: yes or no, and the folder's short name.
    pub(super) fn continue_state(&self, chat: &str) -> (ContinueState, Option<String>) {
        let Some((_, engine)) = self.continuable(chat) else {
            return (ContinueState::No, None);
        };
        if self.claimed(chat) {
            return (ContinueState::No, None);
        }
        let name = Path::new(engine.folder())
            .file_name()
            .and_then(|n| n.to_str())
            .map(str::to_owned);
        if unchanged(engine.folder()) {
            (ContinueState::Yes, name)
        } else {
            (ContinueState::Gone, name)
        }
    }

    /// The whole path of that folder, for [`super::info_reply`] only: it never goes to the page as it is.
    pub(super) fn continue_folder_path(&self, chat: &str) -> Option<String> {
        let (_, engine) = self.continuable(chat)?;
        (!self.claimed(chat)).then(|| engine.folder().to_owned())
    }

    pub(super) fn read_link(&self, journal: &str) -> Option<Link> {
        let path = self.link_path(journal);
        if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
            return None;
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::custom_flags(
            &mut options,
            libc::O_NOFOLLOW | libc::O_NONBLOCK,
        );
        let mut bytes = Vec::new();
        options
            .open(path)
            .ok()?
            .take(FILE_MAX + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > FILE_MAX {
            return None;
        }
        serde_json::from_slice::<Link>(&bytes)
            .ok()
            .filter(|link| link.version == 2 && valid_id(&link.chat))
    }

    /// Written before the journal it names, so a journal that holds text always has it.
    pub(super) fn write_link(&self, journal: &str, chat: &str) -> io::Result<()> {
        if !valid_id(journal) || !valid_id(chat) || !matches!(self.ready(true), Ok(true)) {
            return Err(io::ErrorKind::Other.into());
        }
        let (_, base) = self.kept(chat).ok_or(io::ErrorKind::NotFound)?;
        let link = Link {
            version: 2,
            chat: chat.to_owned(),
            base,
            next: None,
        };
        self.store_link(journal, &link)
    }

    fn store_link(&self, journal: &str, link: &Link) -> io::Result<()> {
        let dir = self.dir();
        let mut staged = tempfile::Builder::new()
            .prefix(STAGED_PREFIX)
            .suffix(STAGED_SUFFIX)
            .tempfile_in(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            staged
                .as_file()
                .set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        staged.write_all(&serde_json::to_vec(link)?)?;
        staged.as_file().sync_all()?;
        super::step();
        staged
            .persist(self.link_path(journal))
            .map_err(|e| e.error)?;
        #[cfg(unix)]
        std::fs::File::open(&dir).and_then(|d| d.sync_all())?;
        Ok(())
    }

    /// Called right before `bytes` are renamed over the chat's file: each journal that carries it on records them,
    /// durably, so a later launch knows whether the rename happened.
    pub(super) fn note_next(&self, chat: &str, bytes: &[u8]) -> io::Result<()> {
        for id in self.links_to(chat) {
            let Some(mut link) = self.read_link(&id) else {
                continue;
            };
            link.next = Some(digest(bytes));
            self.store_link(&id, &link)?;
        }
        Ok(())
    }

    /// The kept chat and the digest of its file.
    fn kept(&self, chat: &str) -> Option<(Entry, String)> {
        let bytes = Self::read_bytes(&self.path(chat)).ok()?;
        let entry = super::decode(&bytes, chat).ok()?;
        Some((entry, digest(&bytes)))
    }

    fn cut_path(&self, id: &str) -> PathBuf {
        self.dir().join(format!("{CUT_PREFIX}{id}{SUFFIX}"))
    }

    /// Whether the chat lost its newest part.
    pub(super) fn cut(&self, id: &str) -> bool {
        std::fs::symlink_metadata(self.cut_path(id)).is_ok_and(|m| m.is_file())
    }

    /// Before the chat is written, so a chat that lost its newest part is never there without saying so.
    pub(super) fn mark_cut(&self, id: &str) -> Result<(), HistoryError> {
        super::step();
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(self.cut_path(id)) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => Err(HistoryError::NotSaved),
            _ => Ok(()),
        }
    }

    /// What goes with a chat's file when the chat goes.
    pub(super) fn drop_beside(&self, id: &str) {
        self.drop_engine(id);
        let _ = Self::remove_entry(&self.cut_path(id));
    }

    /// Every link file, as the journal id in its name.
    fn link_ids(&self) -> Vec<String> {
        let Ok(names) = std::fs::read_dir(self.dir()) else {
            return Vec::new();
        };
        names
            .flatten()
            .filter_map(|e| link_id_of(e.file_name().to_str()?).map(str::to_owned))
            .collect()
    }

    /// The journals that carry `chat` on.
    pub(super) fn links_to(&self, chat: &str) -> Vec<String> {
        let mut ids = self.link_ids();
        ids.retain(|id| self.read_link(id).is_some_and(|link| link.chat == chat));
        ids
    }

    /// `chat` was written, removed or evicted: what was waiting to be added to it goes. The journal first: without
    /// its link it would come back as a chat of its own.
    pub(super) fn drop_links_to(&self, chat: &str) -> io::Result<()> {
        for id in self.links_to(chat) {
            Self::remove_entry(&self.open_path(&id))?;
            Self::remove_entry(&self.link_path(&id))?;
        }
        Ok(())
    }

    /// The links whose journal is gone, the marks whose chat is gone, and the staged files of unfinished writes.
    pub(super) fn sweep_links(&self) {
        let Ok(names) = std::fs::read_dir(self.dir()) else {
            return;
        };
        for name in names.flatten().map(|e| e.file_name()) {
            let Some(name) = name.to_str() else { continue };
            let orphan = id_of(name).is_some_and(|id| {
                let needs = if link_id_of(name).is_some() {
                    self.open_path(id)
                } else {
                    self.path(id)
                };
                std::fs::symlink_metadata(needs).is_err()
            });
            if orphan || staged(name) {
                let _ = std::fs::remove_file(self.dir().join(name));
            }
        }
    }

    /// The host joins a journaled close to the kept file, if linked, and trims the result once.
    pub(super) fn put_part(
        &self,
        st: &mut State,
        entry: &Entry,
        part: &PagePart,
        flush: impl FnOnce(&str) -> Option<bool>,
    ) -> Result<Written, HistoryError> {
        check(entry)?;
        if st.tombstones.contains(&entry.id) || st.removing.contains(&entry.id) {
            return Err(HistoryError::Stale);
        }
        if part.prompt_ids.len() != entry.messages.len()
            || part
                .prompt_ids
                .iter()
                .zip(&entry.messages)
                .any(|(id, message)| {
                    id.as_deref()
                        .is_some_and(|id| message.role != super::Role::User || !valid_id(id))
                })
        {
            return Err(HistoryError::Invalid);
        }
        // Always waited for: a carried-on chat's link is written by the same thread. Only a page that lacks messages needs
        // the journal itself, so a journal with a hole must not split a chat the page holds in full.
        let needs_journal = !part.whole || entry.too_long;
        if flush(&entry.id) == Some(false) && needs_journal {
            return self.put_apart(st, entry);
        }
        let links = self.links_to(&entry.id);
        let link = links.first();
        let mut whole = entry.clone();
        whole.messages.clear();
        if links.len() > 1 {
            return self.put_apart(st, entry);
        }
        if link.is_some() {
            if let Ok(base) = self.get(&entry.id) {
                if !part.name_reset {
                    whole.name = whole.name.or(base.name);
                }
                whole.folder = whole.folder.or(base.folder);
                whole.truncated |= base.truncated;
                whole.messages = base.messages;
            } else if self.has_saved_chat(&entry.id) {
                return self.put_apart(st, entry);
            } else {
                whole.truncated = true;
            }
        } else if self.has_saved_chat(&entry.id) {
            return self.put_apart(st, entry);
        }
        let mut new = entry.messages.clone();
        if needs_journal {
            let id = link.unwrap_or(&entry.id);
            let path = self.open_path(id);
            match journal::read(&path, id) {
                Some(said) if !said.short || (entry.too_long && said.too_long) => {
                    if !part.name_reset {
                        whole.name = whole.name.or_else(|| said.name.clone());
                    }
                    whole.folder = whole.folder.or_else(|| said.folder.clone());
                    new = said.with_page(entry, part);
                }
                _ if link.is_some()
                    || !matches!(std::fs::symlink_metadata(path), Err(e) if e.kind() == io::ErrorKind::NotFound) =>
                {
                    return self.put_apart(st, entry);
                }
                _ => {}
            }
        }
        whole = joined(whole, new);
        whole.too_long = entry.too_long && whole.messages.is_empty();
        if entry.too_long && !whole.too_long {
            self.mark_cut(&entry.id)?;
        }
        if !whole.messages.is_empty() || whole.too_long {
            self.put(st, &whole)?;
        }
        Ok(Written::Chat)
    }

    fn put_apart(&self, st: &mut State, entry: &Entry) -> Result<Written, HistoryError> {
        if !entry.messages.is_empty() || entry.too_long {
            let mut own = entry.clone();
            own.id = journal::new_id();
            own.truncated = true;
            self.put(st, &own)?;
        }
        Ok(Written::Apart)
    }

    /// Startup, before the other journals: adds each carried-on journal to the end of its chat. Answers the journals
    /// that must not be restored on their own (they could not be added yet; the next launch tries again).
    pub(super) fn recover_links(&self, st: &mut State, done: &mut Recovery) -> BTreeSet<String> {
        let mut held = BTreeSet::new();
        for id in self.link_ids() {
            let Some(link) = self.read_link(&id) else {
                let _ = Self::remove_entry(&self.link_path(&id));
                continue;
            };
            // No journal, or one that cannot be read: the ordinary recovery deals with what is there.
            let Some(said) = journal::read(&self.open_path(&id), &id) else {
                continue;
            };
            // The chat is gone (the cap): the journal is all there is, and is restored on its own.
            let Some((base, now)) = self.kept(&link.chat) else {
                let _ = Self::remove_entry(&self.link_path(&id));
                continue;
            };
            let nothing = said.messages.is_empty() && !said.too_long;
            // Saved already (only the journal was left behind), or nothing was said: the chat stays as it is.
            if link.next.as_ref() == Some(&now) || nothing {
                let _ = Self::remove_entry(&self.open_path(&id));
                let _ = Self::remove_entry(&self.link_path(&id));
                continue;
            }
            // More than could be read back (the journal's cap) and nothing before it, or a kept chat with no room
            // for more: the journal is restored on its own, as the "too long" row. Never deleted unseen.
            if said.messages.is_empty() || base.too_long {
                let _ = Self::remove_entry(&self.link_path(&id));
                continue;
            }
            // A file that is neither the one the journal started from nor the one written over it is not added to:
            // the journal becomes a row of its own.
            match self.restore(st, &id, base, said, link.base == now) {
                Ok(chat) => {
                    st.restored.push(chat);
                    done.restored += 1;
                    let _ = Self::remove_entry(&self.link_path(&id));
                }
                Err(HistoryError::Stale) => {
                    let _ = Self::remove_entry(&self.open_path(&id));
                    let _ = Self::remove_entry(&self.link_path(&id));
                }
                Err(_) => {
                    held.insert(id);
                    done.failed += 1;
                }
            }
        }
        held
    }

    /// Writes what the journal `id` holds: after `base` (`add`), or as a chat of its own. The write drops the journal.
    fn restore(
        &self,
        st: &mut State,
        id: &str,
        base: Entry,
        said: Replayed,
        add: bool,
    ) -> Result<String, HistoryError> {
        let mut entry = base;
        if add {
            entry.closed_at = entry.closed_at.max(said.last_t);
            entry.name = said.name.or(entry.name);
        } else {
            entry.id = id.to_owned();
            entry.source = Source::Closed;
            entry.closed_at = said.last_t;
            entry.name = said.name;
            entry.folder = said.folder;
            entry.truncated = false;
            entry.messages = Vec::new();
        }
        if said.number != 0 {
            entry.number = said.number;
        }
        entry.recovered = true;
        let mut new = said.messages;
        // Cut off at the journal's cap: what could be read is kept, and the chat says its newest part is missing.
        if said.too_long {
            if let Some(last) = new.last_mut() {
                last.incomplete = true;
            }
            self.mark_cut(&entry.id)?;
        }
        let entry = joined(entry, new);
        self.put(st, &entry)?;
        Ok(entry.id)
    }
}
