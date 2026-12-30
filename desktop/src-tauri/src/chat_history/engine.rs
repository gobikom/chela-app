//! What is needed to continue a kept chat in chela: `engine-<32hex>.id` beside the chat's files, keyed by the
//! history id. It holds chela's own session id and the real folder chela ran in. The journal writer records it for
//! open chats, and the history store writes it when importing a Terminal chat.
//!
//! Same invariant as the rest of `chat_history` (0600 in the 0700 folder, staged and renamed, never followed through
//! a link, never in a log, `Debug` text or error), and neither value goes to the page. It is an extra: a file that is
//! missing, damaged or not exactly this shape only means the chat cannot be continued, never an error for the chat.
use super::{FILE_PREFIX, FILE_SUFFIX, Store, journal, valid_id};
use chela_bridge::folder;
use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

const PREFIX: &str = "engine-";
const SUFFIX: &str = ".id";
const STAGED_PREFIX: &str = ".engine-";
const STAGED_SUFFIX: &str = ".tmp";
/// Larger than this is not read: an id, a folder path (`MAX_FOLDER`) and the field names, escaped at worst.
pub(super) const FILE_MAX: u64 = 32 * 1024;
/// The longest session id the bridge passes back to chela.
const SESSION_MAX: usize = 128;

/// No `Debug` derive: neither value may be printed.
#[derive(Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Engine {
    version: u32,
    session: String,
    folder: String,
}

impl Engine {
    /// `None` unless the id is a short token that chela cannot read as a flag and the folder is a plain full path.
    pub(crate) fn new(session: &str, folder: &str) -> Option<Self> {
        let engine = Self {
            version: 1,
            session: session.to_owned(),
            folder: folder.to_owned(),
        };
        engine.well_formed().then_some(engine)
    }

    fn well_formed(&self) -> bool {
        self.version == 1
            && (1..=SESSION_MAX).contains(&self.session.len())
            && !self.session.starts_with('-')
            && self
                .session
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            && self.folder.len() <= folder::MAX_FOLDER
            && Path::new(&self.folder).is_absolute()
            && !folder::spoofable(&self.folder)
    }

    pub(crate) fn session(&self) -> &str {
        &self.session
    }

    pub(crate) fn folder(&self) -> &str {
        &self.folder
    }
}

/// The id in `engine-<32hex>.id`, if the name has exactly that shape.
pub(super) fn id_of(name: &str) -> Option<&str> {
    let id = name.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    valid_id(id).then_some(id)
}

/// The staged file of a write that never finished.
pub(super) fn staged(name: &str) -> bool {
    name.starts_with(STAGED_PREFIX) && name.ends_with(STAGED_SUFFIX)
}

impl Store {
    pub(super) fn engine_path(&self, id: &str) -> PathBuf {
        self.dir().join(format!("{PREFIX}{id}{SUFFIX}"))
    }

    /// What was kept for `id`; `None` for a chat that cannot be continued, whatever the reason.
    pub(super) fn engine(&self, id: &str) -> Option<Engine> {
        if !valid_id(id) || !matches!(self.ready(false), Ok(true)) {
            return None;
        }
        let path = self.engine_path(id);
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
        let file = options.open(path).ok()?;
        if !file.metadata().is_ok_and(|m| m.is_file()) {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(FILE_MAX + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 > FILE_MAX {
            return None;
        }
        serde_json::from_slice::<Engine>(&bytes)
            .ok()
            .filter(Engine::well_formed)
    }

    /// Replaces what is kept for `id`. When it cannot be written, what was there goes too: it may name an
    /// earlier chela session, and continuing that would lose what was said since.
    pub(super) fn keep_engine(&self, id: &str, engine: &Engine) -> io::Result<()> {
        let written = self.write_engine(id, engine);
        if written.is_err() {
            self.drop_engine(id);
        }
        written
    }

    fn write_engine(&self, id: &str, engine: &Engine) -> io::Result<()> {
        if !valid_id(id) || !matches!(self.ready(true), Ok(true)) {
            return Err(io::ErrorKind::Other.into());
        }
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
        staged.write_all(&serde_json::to_vec(engine)?)?;
        staged.as_file().sync_all()?;
        // A rename replaces a link itself, never what it points to.
        super::step();
        staged.persist(self.engine_path(id)).map_err(|e| e.error)?;
        #[cfg(unix)]
        let _ = std::fs::File::open(&dir).and_then(|d| d.sync_all());
        Ok(())
    }

    pub(super) fn drop_engine(&self, id: &str) {
        let _ = Self::remove_entry(&self.engine_path(id));
    }

    /// Whether there is a chat for `id` that the file could belong to: kept, or still open.
    pub(super) fn has_chat(&self, id: &str) -> bool {
        let chat = self.dir().join(format!("{FILE_PREFIX}{id}{FILE_SUFFIX}"));
        std::fs::symlink_metadata(chat).is_ok()
            || std::fs::symlink_metadata(self.dir().join(journal::file_name(id))).is_ok()
    }

    /// Read only engine records with a kept chat or a live journal. The caller holds the history lock.
    pub(super) fn sessions(&self) -> io::Result<std::collections::BTreeSet<String>> {
        let mut sessions = std::collections::BTreeSet::new();
        if !self.ready(false).map_err(|_| io::ErrorKind::Other)? {
            return Ok(sessions);
        }
        for entry in std::fs::read_dir(self.dir())? {
            let name = entry?.file_name();
            let Some(id) = name.to_str().and_then(id_of) else {
                continue;
            };
            if self.has_chat(id)
                && let Some(engine) = self.engine(id)
            {
                sessions.insert(engine.session);
            }
        }
        Ok(sessions)
    }

    /// Deletes the files with no chat left and the staged files of unfinished writes. Only names of exactly
    /// those shapes are touched. Run under the history lock; a journal is made before its file, so an open
    /// chat's is not mistaken for a leftover.
    pub(super) fn sweep_engines(&self) {
        let Ok(names) = std::fs::read_dir(self.dir()) else {
            return;
        };
        for name in names.flatten().map(|e| e.file_name()) {
            let Some(name) = name.to_str() else { continue };
            if let Some(id) = id_of(name) {
                if !self.has_chat(id) {
                    self.drop_engine(id);
                }
            } else if staged(name) {
                let _ = std::fs::remove_file(self.dir().join(name));
            }
        }
    }
}
