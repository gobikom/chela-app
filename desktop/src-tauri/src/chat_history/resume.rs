//! "Continue this chat": a kept chat that chela carries on, and stays **one** chat while it does.
//!
//! The kept file `chat-<H>.json` is not touched while the chat is open again. What is said then goes to a journal of
//! its own, `open-<J>.jsonl`, with `link-<J>.id` beside it naming `H` (and the kept file it started from). So:
//! - a close writes `H` whole (old and new messages), and only then drops the journal and the link;
//! - a failed save leaves all three, and the next launch adds the journal to the end of `H`;
//! - a crash does the same;
//! - an older build ignores the link and restores the journal as a chat of its own: two rows there, nothing lost.
//!
//! `J` is a new id, so a late line of the task that first had `H` can never land in this journal.
//!
//! Same rules as the rest of `chat_history`: the link is 0600 in the 0700 folder, staged and renamed, never followed,
//! never logged. It holds no chat text.
use super::engine::Engine;
use super::journal::Recovery;
use super::{
    Entry, HistoryError, MESSAGES_MAX, Role, Source, State, Store, StoredMessage, TEXT_MAX,
    journal, valid_id,
};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::BTreeSet;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

const PREFIX: &str = "link-";
const SUFFIX: &str = ".id";
const STAGED_PREFIX: &str = ".link-";
const STAGED_SUFFIX: &str = ".tmp";
const FILE_MAX: u64 = 1024;

#[derive(Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Link {
    version: u32,
    /// The kept chat this journal carries on.
    chat: String,
    /// When that chat's file was closed and how many messages it held: tells whether it was written since.
    closed_at: i64,
    messages: usize,
}

/// Chats of this process that are, or were, carried on again; by the kept file's path.
struct Claims {
    /// A task has it open now: it is not offered again, not evicted and not removed by the cap.
    live: BTreeSet<PathBuf>,
    /// A task has had it in this process: a write of it must not lose what was kept before ([`Store::keep_base`]).
    continued: BTreeSet<PathBuf>,
}

static CLAIMS: Mutex<Claims> = Mutex::new(Claims {
    live: BTreeSet::new(),
    continued: BTreeSet::new(),
});

fn claims() -> MutexGuard<'static, Claims> {
    CLAIMS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One open task's hold on a kept chat. Dropping it (the task ended, or never started) lets it go.
pub(super) struct Claim(PathBuf);

impl Drop for Claim {
    fn drop(&mut self) {
        claims().live.remove(&self.0);
    }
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
pub(super) fn id_of(name: &str) -> Option<&str> {
    let id = name.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    valid_id(id).then_some(id)
}

/// The staged file of a write that never finished.
pub(super) fn staged(name: &str) -> bool {
    name.starts_with(STAGED_PREFIX) && name.ends_with(STAGED_SUFFIX)
}

/// The folder is still the very directory chela ran in: there, a directory, and no link anywhere in its path.
fn unchanged(folder: &str) -> bool {
    let folder = Path::new(folder);
    std::fs::canonicalize(folder).is_ok_and(|real| real == folder && real.is_dir())
}

/// Who said what, without the blank messages.
fn said_in(messages: &[StoredMessage]) -> Vec<(Role, &str)> {
    messages
        .iter()
        .filter(|m| !m.text.trim().is_empty())
        .map(|m| (m.role, m.text.as_str()))
        .collect()
}

/// Every prompt of the journal is, in order, among the messages the chat file gained since the journal started: it
/// was saved, and only the journal was left behind.
fn saved_in(base: &Entry, link: &Link, said: &[StoredMessage]) -> bool {
    // A shortened chat lost messages at its start, so the count no longer tells where the new ones begin.
    let from = if base.truncated { 0 } else { link.messages };
    let mut added = base
        .messages
        .iter()
        .skip(from)
        .filter(|m| m.role == Role::User);
    said.iter()
        .filter(|m| m.role == Role::User)
        .all(|prompt| added.any(|m| m.text == prompt.text))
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

impl Store {
    pub(super) fn link_path(&self, journal: &str) -> PathBuf {
        self.dir().join(format!("{PREFIX}{journal}{SUFFIX}"))
    }

    pub(super) fn claimed(&self, chat: &str) -> bool {
        claims().live.contains(&self.path(chat))
    }

    /// As a new process finds it.
    #[cfg(all(test, unix))]
    pub(super) fn forget_claims(&self, chat: &str) {
        let path = self.path(chat);
        let mut claims = claims();
        claims.live.remove(&path);
        claims.continued.remove(&path);
    }

    /// Keeps others off the chat: `None` when it is held already.
    pub(super) fn hold(&self, chat: &str) -> Option<Claim> {
        let path = self.path(chat);
        claims().live.insert(path.clone()).then(|| Claim(path))
    }

    /// The hold of a task that carries the chat on: one chela for one chat, however many presses or windows.
    pub(super) fn claim(&self, chat: &str) -> Option<Claim> {
        let claim = self.hold(chat)?;
        claims().continued.insert(claim.0.clone());
        Some(claim)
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
            .filter(|link| link.version == 1 && valid_id(&link.chat))
    }

    /// Written before the journal it names, so a journal that holds text always has it.
    pub(super) fn write_link(&self, journal: &str, chat: &str) -> io::Result<()> {
        if !valid_id(journal) || !valid_id(chat) || !matches!(self.ready(true), Ok(true)) {
            return Err(io::ErrorKind::Other.into());
        }
        let base = self.get(chat).map_err(|_| io::ErrorKind::NotFound)?;
        let link = Link {
            version: 1,
            chat: chat.to_owned(),
            closed_at: base.closed_at,
            messages: base.messages.len(),
        };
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
        staged.write_all(&serde_json::to_vec(&link)?)?;
        staged.as_file().sync_all()?;
        super::step();
        staged
            .persist(self.link_path(journal))
            .map_err(|e| e.error)?;
        #[cfg(unix)]
        std::fs::File::open(&dir).and_then(|d| d.sync_all())?;
        Ok(())
    }

    /// Every link file, as the journal id in its name.
    fn link_ids(&self) -> Vec<String> {
        let Ok(names) = std::fs::read_dir(self.dir()) else {
            return Vec::new();
        };
        names
            .flatten()
            .filter_map(|e| id_of(e.file_name().to_str()?).map(str::to_owned))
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

    /// The links whose journal is gone, and the staged files of unfinished writes.
    pub(super) fn sweep_links(&self) {
        for id in self.link_ids() {
            if std::fs::symlink_metadata(self.open_path(&id)).is_err() {
                let _ = Self::remove_entry(&self.link_path(&id));
            }
        }
        let Ok(names) = std::fs::read_dir(self.dir()) else {
            return;
        };
        for name in names.flatten().map(|e| e.file_name()) {
            if name.to_str().is_some_and(staged) {
                let _ = std::fs::remove_file(self.dir().join(name));
            }
        }
    }

    /// The page writes a chat that was carried on. It writes the whole chat; a page that was loaded again while the
    /// task was open holds only the new part, so what was kept before is put back in front of it.
    pub(super) fn keep_base<'a>(&self, entry: &'a Entry) -> Cow<'a, Entry> {
        if !claims().continued.contains(&self.path(&entry.id)) {
            return Cow::Borrowed(entry);
        }
        let Ok(base) = self.get(&entry.id) else {
            return Cow::Borrowed(entry);
        };
        // Whole means: it begins with everything the kept chat holds, in order. Words that only turn up somewhere in
        // it do not. Blank messages are left out of this: the page does not keep them.
        let said = |entry: &'a Entry| said_in(&entry.messages);
        let kept = said_in(&base.messages);
        let now = said(entry);
        // A chat the page had to shorten lost its oldest messages only.
        if now.starts_with(&kept)
            || entry.truncated && (1..kept.len()).any(|from| now.starts_with(&kept[from..]))
        {
            return Cow::Borrowed(entry);
        }
        let mut whole = entry.clone();
        let mut messages = base.messages.clone();
        messages.append(&mut whole.messages);
        whole.messages = messages;
        whole.too_long = false;
        whole.truncated |= base.truncated;
        trim(&mut whole);
        Cow::Owned(whole)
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
            let Ok(base) = self.get(&link.chat) else {
                let _ = Self::remove_entry(&self.link_path(&id));
                continue;
            };
            // More than could be read back (the journal's cap) and nothing before it, or a kept chat with no room
            // for more: the journal is restored on its own, as the "too long" row. Never deleted unseen.
            if said.too_long && said.messages.is_empty()
                || base.too_long && !said.messages.is_empty()
            {
                let _ = Self::remove_entry(&self.link_path(&id));
                continue;
            }
            let written_since =
                base.closed_at != link.closed_at || base.messages.len() != link.messages;
            // Nothing said, or all of it saved already: the kept chat stays as it is.
            if said.messages.is_empty() || written_since && saved_in(&base, &link, &said.messages) {
                let _ = Self::remove_entry(&self.open_path(&id));
                let _ = Self::remove_entry(&self.link_path(&id));
                continue;
            }
            let mut entry = base;
            entry.messages.extend(said.messages);
            entry.closed_at = entry.closed_at.max(said.last_t);
            entry.name = said.name.or(entry.name);
            if said.number != 0 {
                entry.number = said.number;
            }
            entry.recovered = true;
            // Cut off at the journal's cap: what could be read is kept, and the chat says it is shortened.
            entry.truncated |= said.too_long;
            if said.too_long
                && let Some(last) = entry.messages.last_mut()
            {
                last.incomplete = true;
            }
            trim(&mut entry);
            match self.put(st, &entry) {
                // The write dropped the journal and the link.
                Ok(()) => {
                    st.restored.push(entry.id);
                    done.restored += 1;
                }
                Err(HistoryError::Stale) => {
                    let _ = self.drop_links_to(&entry.id);
                }
                Err(_) => {
                    held.insert(id);
                    done.failed += 1;
                }
            }
        }
        held
    }
}
