//! Import a chat file from Claude Code or Codex (#352). `import_chat` and `reread_chat` are chat-window
//! app commands with the same gate as `save_chat` (`picker::authorize`: window `chat`, the granted bridge
//! origin).
//!
//! Invariant: the page supplies nothing but a small number (`reread_chat`'s `id`). The native open dialog
//! (here) picks the file, and this side reads it. The chosen PATH stays in this process, in a session-only
//! table of at most [`MAX_KEPT`] entries; neither the path nor the file name is ever sent to the page or
//! logged (rule #21: fixed log lines only). A file is read only if it is a regular file, at most
//! [`MAX_BYTES`] long (checked on its metadata AND while reading), and valid UTF-8. The page gets a closed
//! outcome and, for `picked`, the text and an id.
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

/// The fixed error when the request was refused or could not run (never a path or a system message).
pub const FAILED: &str = "import_chat_failed";
/// The largest file read: 64 MiB.
pub(crate) const MAX_BYTES: u64 = 64 * 1024 * 1024;
/// The narrowest window the tail of a file over [`MAX_BYTES`] is read with: half the cap. With less room left
/// in an import request the file does not fit, and is `TooLarge` (never an empty or token text).
pub(crate) const MIN_TAIL: u64 = MAX_BYTES / 2;
/// How many picked paths are remembered for Refresh; the oldest is dropped first. At least what one whole import keeps: the page's
/// import takes up to 50 chats in batches of `chat_sources::IMPORT_MAX` (#502), and Earlier chats keeps 50, so every chat it keeps
/// can still be refreshed. The table holds paths only (session-only).
pub(crate) const MAX_KEPT: usize = 50;
// Everything Earlier chats keeps (what one whole import may add) stays refreshable.
const _: () = assert!(MAX_KEPT >= crate::chat_history::CLOSED_LIMIT);

/// How a pick or a re-read ended. `Cancelled` is not an error: the person closed the dialog.
#[derive(Debug, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Picked,
    Cancelled,
    Failed,
    TooLarge,
}

/// What the page gets back. Never a path or a file name. `Debug` prints the outcome only.
#[derive(Serialize, PartialEq, Eq)]
pub struct Imported {
    outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    /// Only the end of a file over [`MAX_BYTES`] was read (a chat found by the host scan, #492).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    tail: bool,
}

impl std::fmt::Debug for Imported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Imported({:?})", self.outcome)
    }
}

impl Imported {
    /// A Refresh answer holding the chat's text. The whole reply, envelope included, must fit
    /// [`crate::chat_sources::IMPORT_WIRE_MAX`] as JSON (control characters grow six-fold): else `TooLarge`.
    pub(crate) fn picked_within_wire(id: u32, text: String, tail: bool) -> Result<Self, ReadError> {
        let picked = Imported {
            outcome: Outcome::Picked,
            id: Some(id),
            text: Some(text),
            tail,
        };
        if crate::chat_sources::encoded_len(&picked) > crate::chat_sources::IMPORT_WIRE_MAX {
            return Err(ReadError::TooLarge);
        }
        Ok(picked)
    }

    fn only(outcome: Outcome) -> Self {
        Imported {
            outcome,
            id: None,
            text: None,
            tail: false,
        }
    }
}

/// Why a file was not read.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ReadError {
    TooLarge,
    Failed,
}

impl From<ReadError> for Outcome {
    fn from(error: ReadError) -> Self {
        match error {
            ReadError::TooLarge => Outcome::TooLarge,
            ReadError::Failed => Outcome::Failed,
        }
    }
}

/// The metadata check: a regular file (not a directory, device, pipe or socket) within the cap.
pub(crate) fn check_meta(is_file: bool, len: u64) -> Result<(), ReadError> {
    if !is_file {
        return Err(ReadError::Failed);
    }
    if len > MAX_BYTES {
        return Err(ReadError::TooLarge);
    }
    Ok(())
}

/// Reads at most `max` bytes: one more byte than `max` proves the source is over the cap even when
/// its metadata said otherwise (a file that grew, or lied).
pub(crate) fn read_capped<R: Read>(reader: R, max: u64) -> Result<Vec<u8>, ReadError> {
    let mut bytes = Vec::new();
    reader
        .take(max.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| ReadError::Failed)?;
    if bytes.len() as u64 > max {
        return Err(ReadError::TooLarge);
    }
    Ok(bytes)
}

/// The text must be valid UTF-8, as a whole.
pub(crate) fn decode(bytes: Vec<u8>) -> Result<String, ReadError> {
    String::from_utf8(bytes).map_err(|_| ReadError::Failed)
}

/// A file's identity: (device, inode) on Unix. Elsewhere there is none, so nothing is compared.
pub(crate) type Identity = Option<(u64, u64)>;

#[cfg(unix)]
pub(crate) fn identity_of(meta: &std::fs::Metadata) -> Identity {
    use std::os::unix::fs::MetadataExt;
    Some((meta.dev(), meta.ino()))
}

#[cfg(not(unix))]
pub(crate) fn identity_of(_meta: &std::fs::Metadata) -> Identity {
    None
}

/// Refresh reads only the file that was picked: when an identity was recorded, the opened file must
/// carry the same one. Without a recorded identity (the first read) anything passes.
pub(crate) fn same_file(recorded: Identity, opened: Identity) -> bool {
    match recorded {
        None => true,
        Some(_) => recorded == opened,
    }
}

/// Opens `path` for reading without blocking on a pipe (Unix), so a named pipe cannot stall the read.
/// With `follow` false a symlink at `path` is not followed (`O_NOFOLLOW`).
pub(crate) fn open(path: &Path, follow: bool) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let nofollow = if follow { 0 } else { libc::O_NOFOLLOW };
        options.custom_flags(libc::O_NONBLOCK | nofollow);
    }
    #[cfg(not(unix))]
    let _ = follow;
    options.open(path)
}

/// Reads one chat file with every check: regular file and size on the path, again on the opened
/// handle, then a capped read and UTF-8. With a `recorded` identity (a re-read) the path is opened
/// without following a symlink and the opened file must be the one that was picked. Returns the text
/// and the opened file's identity.
pub(crate) fn read_file(path: &Path, recorded: Identity) -> Result<(String, Identity), ReadError> {
    let before = std::fs::metadata(path).map_err(|_| ReadError::Failed)?;
    check_meta(before.is_file(), before.len())?;
    let file = open(path, recorded.is_none()).map_err(|_| ReadError::Failed)?;
    let opened = file.metadata().map_err(|_| ReadError::Failed)?;
    check_meta(opened.is_file(), opened.len())?;
    let identity = identity_of(&opened);
    if !same_file(recorded, identity) {
        return Err(ReadError::Failed);
    }
    Ok((decode(read_capped(file, MAX_BYTES)?)?, identity))
}

/// Reads an opened chat file of the host scan (#492): a regular file whose text is read whole when it is within
/// `limit` (at most [`MAX_BYTES`]); a larger one is read from its tail only, and the answer says so. Never more
/// than `limit` bytes are read: a file that fits [`MAX_BYTES`] but not `limit` is `TooLarge` without a read
/// (the request has no room for it), and the size is the one sampled now, so a file that grows while it is read
/// cannot push the answer over the cap. The text must be valid UTF-8 as a whole.
///
/// The tail is the last `limit` bytes. When the cut falls inside a line (the byte before it is not a newline)
/// the partial line, and with it any half character, is dropped; a cut exactly between two records keeps the
/// record after it. The buffer is trimmed in place and becomes the string without a copy.
pub(crate) fn read_open_or_tail(
    mut file: std::fs::File,
    limit: u64,
) -> Result<(String, bool), ReadError> {
    let limit = limit.min(MAX_BYTES);
    let meta = file.metadata().map_err(|_| ReadError::Failed)?;
    if !meta.is_file() {
        return Err(ReadError::Failed);
    }
    let len = meta.len();
    if len <= limit {
        let mut bytes = Vec::with_capacity(usize::try_from(len).unwrap_or(0));
        file.take(len)
            .read_to_end(&mut bytes)
            .map_err(|_| ReadError::Failed)?;
        return Ok((decode(bytes)?, false));
    }
    // A file over the cap is read from its tail only when the request still has a real window for it. A
    // narrower window (the earlier chats of the request used the budget) would give an empty or token text
    // that looks like a success, so the file does not fit: `TooLarge`, the same as a file with no room at all.
    if len <= MAX_BYTES || limit < MIN_TAIL {
        return Err(ReadError::TooLarge);
    }
    read_tail(&mut file, len, limit)
}

/// The last `limit` bytes of a file that was `len` bytes when sampled, cut to whole records (see [`read_open_or_tail`]).
/// Only a window that was read in full can say the file does not fit: a short read (the file shrank while it was
/// read) tells nothing about it, so it is `Failed`, never `TooLarge`.
fn read_tail(file: &mut std::fs::File, len: u64, limit: u64) -> Result<(String, bool), ReadError> {
    use std::io::{Seek, SeekFrom};
    // One byte before the cut tells whether the cut is on a record boundary.
    let cut = len - limit;
    file.seek(SeekFrom::Start(cut - 1))
        .map_err(|_| ReadError::Failed)?;
    let mut bytes = Vec::with_capacity(usize::try_from(limit + 1).unwrap_or(0));
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ReadError::Failed)?;
    if bytes.len() as u64 != limit + 1 {
        return Err(ReadError::Failed);
    }
    let start = if bytes.first() == Some(&b'\n') {
        1
    } else {
        bytes
            .iter()
            .skip(1)
            .position(|b| *b == b'\n')
            // One record longer than the whole window: nothing usable fits.
            .ok_or(ReadError::TooLarge)?
            + 2
    };
    bytes.drain(..start);
    // The buffer was sized for the whole window; what survives may be far less. Give the rest back, so the
    // memory held (and charged to the request) is what the text really needs.
    bytes.shrink_to_fit();
    let text = decode(bytes)?;
    // The one authority: a truncated tail that leaves no usable text (the cut fell inside a huge last record, so
    // the first newline is the file's end) is a chat that does not fit, never a `picked` with an empty text.
    if text.trim().is_empty() {
        return Err(ReadError::TooLarge);
    }
    Ok((text, true))
}

/// A found chat read again for Refresh: opened without following a link, and it must be the file that was read.
pub(crate) fn reread_found(path: &Path, recorded: Identity) -> Result<(String, bool), ReadError> {
    let file = open(path, false).map_err(|_| ReadError::Failed)?;
    let opened = file.metadata().map_err(|_| ReadError::Failed)?;
    if !same_file(recorded, identity_of(&opened)) {
        return Err(ReadError::Failed);
    }
    read_open_or_tail(file, MAX_BYTES)
}

/// How a remembered file was read. A handle is reused only for the same path, identity AND mode.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    /// Picked in the dialog: read whole.
    Picked,
    /// Found by the host scan (#492); `tail`: only its end was read.
    Found { tail: bool },
}

struct Slot {
    id: u32,
    path: PathBuf,
    identity: Identity,
    mode: Mode,
}

/// The session-only table of picked paths: id → path, newest last, at most [`MAX_KEPT`].
pub(crate) struct Kept {
    next: u32,
    items: Vec<Slot>,
}

impl Kept {
    pub(crate) const fn new() -> Self {
        Kept {
            next: 0,
            items: Vec::new(),
        }
    }

    /// Remembers a picked `path` and returns its id (always above 0).
    pub(crate) fn remember(&mut self, path: PathBuf, identity: Identity) -> u32 {
        self.remember_as(path, identity, Mode::Picked)
    }

    /// [`Self::remember`] for a chat the host scan found (read with the tail rule on Refresh).
    pub(crate) fn remember_found(&mut self, path: PathBuf, identity: Identity, tail: bool) -> u32 {
        self.remember_as(path, identity, Mode::Found { tail })
    }

    /// The same path, identity and mode again keeps its id, so an older row's Refresh still works. A file
    /// replaced at the same path (another identity), or read another way, gets a handle of its own: the old
    /// row's Refresh still refuses it. Once over the cap the oldest entry is dropped.
    fn remember_as(&mut self, path: PathBuf, identity: Identity, mode: Mode) -> u32 {
        if let Some(at) = self
            .items
            .iter()
            .position(|s| s.path == path && s.identity == identity && s.mode == mode)
        {
            let slot = self.items.remove(at);
            let id = slot.id;
            self.items.push(slot);
            return id;
        }
        self.next = self.next.wrapping_add(1);
        if self.next == 0 {
            self.next = 1;
        }
        let id = self.next;
        self.items.retain(|s| s.id != id);
        self.items.push(Slot {
            id,
            path,
            identity,
            mode,
        });
        while self.items.len() > MAX_KEPT {
            self.items.remove(0);
        }
        id
    }

    pub(crate) fn get(&self, id: u32) -> Option<(PathBuf, Identity)> {
        self.items
            .iter()
            .find(|s| s.id == id)
            .map(|s| (s.path.clone(), s.identity))
    }

    fn is_found(&self, id: u32) -> bool {
        self.items
            .iter()
            .any(|s| s.id == id && matches!(s.mode, Mode::Found { .. }))
    }

    /// Drops `id` (an unknown id is nothing to do).
    pub(crate) fn forget(&mut self, id: u32) {
        self.items.retain(|s| s.id != id);
    }
}

static KEPT: Mutex<Kept> = Mutex::new(Kept::new());

pub(crate) fn kept() -> std::sync::MutexGuard<'static, Kept> {
    KEPT.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The gate: the same check as `save_chat`, with this command's fixed error.
fn gate(label: &str, url: Option<&url::Url>, granted: Option<u16>) -> Result<(), &'static str> {
    crate::picker::authorize(label, url, granted).map_err(|_| FAILED)
}

/// Asks which chat file to import with the native open dialog and reads it. `Ok(picked)` with the
/// text and an id for [`reread_chat`], `Ok(cancelled)`, `Ok(failed)` / `Ok(too_large)` (the file
/// could not be used), or `Err` with a fixed code when refused (gate, a dialog already open, cooling).
#[tauri::command]
pub async fn import_chat(window: WebviewWindow) -> Result<Imported, &'static str> {
    let url = window.url().ok();
    if let Err(why) = gate(window.label(), url.as_ref(), crate::picker::granted()) {
        crate::stop_log::warning("chela-app: import chat refused\n".into());
        return Err(why);
    }
    let guard = crate::picker::OpenGuard::take(crate::picker::Picker::ChatImport)?;
    let app = window.app_handle().clone();
    // The blocking dialog and the read must not run on the main thread.
    let done = tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard; // released when the dialog returns
        let chosen = app
            .dialog()
            .file()
            .set_parent(&window)
            .add_filter("Chat files", &["jsonl"])
            .add_filter("All files", &["*"])
            .blocking_pick_file()?;
        let Ok(path) = chosen.into_path() else {
            return Some(Err(ReadError::Failed));
        };
        // Keep the resolved file, so a Refresh (which never follows a link) opens the file that
        // was read here even when the person picked a link to it.
        let Ok(path) = std::fs::canonicalize(&path) else {
            return Some(Err(ReadError::Failed));
        };
        Some(read_file(&path, None).map(|(text, identity)| (kept().remember(path, identity), text)))
    })
    .await;
    match done {
        Ok(None) => Ok(Imported::only(Outcome::Cancelled)),
        Ok(Some(Ok((id, text)))) => Ok(Imported {
            outcome: Outcome::Picked,
            id: Some(id),
            text: Some(text),
            tail: false,
        }),
        Ok(Some(Err(error))) => {
            crate::stop_log::warning("chela-app: the chat file could not be used\n".into());
            Ok(Imported::only(error.into()))
        }
        Err(_) => {
            crate::stop_log::warning("chela-app: the import dialog stopped unexpectedly\n".into());
            Err(FAILED)
        }
    }
}

/// Reads the file picked earlier (by `id`) again, with the same checks. An unknown id is `failed`.
#[tauri::command]
pub async fn reread_chat(window: WebviewWindow, id: u32) -> Result<Imported, &'static str> {
    let url = window.url().ok();
    if let Err(why) = gate(window.label(), url.as_ref(), crate::picker::granted()) {
        crate::stop_log::warning("chela-app: reread chat refused\n".into());
        return Err(why);
    }
    let (entry, found) = {
        let kept = kept();
        (kept.get(id), kept.is_found(id))
    };
    let Some((path, identity)) = entry else {
        return Ok(Imported::only(Outcome::Failed));
    };
    // Refresh needs the recorded identity; where there is none (not Unix) it reads as for a pick. The read
    // goes through the same bounded authority as a scan or an import (one at a time, a hard wait).
    let read = crate::chat_sources::bounded_with(
        &crate::chat_sources::REGISTRY,
        crate::chat_sources::REFRESH_WAIT,
        move || {
            let read = if found {
                reread_found(&path, identity)
            } else {
                read_file(&path, identity).map(|(text, _)| (text, false))
            };
            // Measured here, off the request: a reply too big for the page's IPC is dropped, not sent.
            read.and_then(|(text, tail)| Imported::picked_within_wire(id, text, tail))
        },
        |read| read,
    )
    .await;
    match read {
        crate::chat_sources::Bound::Done(Ok(picked)) => Ok(picked),
        crate::chat_sources::Bound::Done(Err(error)) => {
            crate::stop_log::warning("chela-app: the chat file could not be read again\n".into());
            Ok(Imported::only(error.into()))
        }
        // Another scan, import or read is running, or this one ran out of time: the fixed refusal.
        crate::chat_sources::Bound::Busy | crate::chat_sources::Bound::Unavailable => {
            crate::stop_log::warning("chela-app: the chat read did not finish\n".into());
            Err(FAILED)
        }
    }
}

/// Forgets a picked file (`id`) once its row is removed, so Refresh can no longer reach it. Never fails
/// on an unknown id; only the gate can refuse.
#[tauri::command]
pub async fn forget_chat(window: WebviewWindow, id: u32) -> Result<(), &'static str> {
    let url = window.url().ok();
    if let Err(why) = gate(window.label(), url.as_ref(), crate::picker::granted()) {
        crate::stop_log::warning("chela-app: forget chat refused\n".into());
        return Err(why);
    }
    kept().forget(id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    use url::Url;

    #[test]
    fn the_gate_refuses_everything_but_the_chat_window_on_the_bridge_origin() {
        let ok = Url::parse("http://127.0.0.1:4321/?tasks=1").unwrap();
        assert_eq!(gate("chat", Some(&ok), Some(4321)), Ok(()));
        assert_eq!(gate("setup", Some(&ok), Some(4321)), Err(FAILED));
        assert_eq!(gate("chat", Some(&ok), None), Err(FAILED));
        assert_eq!(gate("chat", None, Some(4321)), Err(FAILED));
        for bad in [
            "tauri://localhost/index.html",
            "http://127.0.0.1:4322/",
            "http://localhost:4321/",
        ] {
            let url = Url::parse(bad).unwrap();
            assert_eq!(gate("chat", Some(&url), Some(4321)), Err(FAILED), "{bad}");
        }
    }

    #[test]
    fn the_metadata_check_wants_a_regular_file_within_the_cap() {
        assert_eq!(check_meta(true, 0), Ok(()));
        assert_eq!(check_meta(true, MAX_BYTES), Ok(()));
        assert_eq!(check_meta(true, MAX_BYTES + 1), Err(ReadError::TooLarge));
        assert_eq!(check_meta(false, 10), Err(ReadError::Failed));
        // Not a regular file wins over any size.
        assert_eq!(check_meta(false, MAX_BYTES + 1), Err(ReadError::Failed));
    }

    #[test]
    fn the_read_is_capped_exactly_whatever_the_metadata_said() {
        assert_eq!(
            read_capped(Cursor::new(vec![b'a'; 8]), 8),
            Ok(vec![b'a'; 8])
        );
        assert_eq!(
            read_capped(Cursor::new(vec![b'a'; 9]), 8),
            Err(ReadError::TooLarge)
        );
        assert_eq!(read_capped(Cursor::new(Vec::new()), 8), Ok(Vec::new()));
        // An endless source stops at the cap instead of filling memory.
        assert_eq!(
            read_capped(std::io::repeat(b'x'), 16),
            Err(ReadError::TooLarge)
        );
    }

    #[test]
    fn the_text_must_be_valid_utf8() {
        assert_eq!(decode("สวัสดี".as_bytes().to_vec()), Ok("สวัสดี".to_string()));
        assert_eq!(decode(vec![0xff, 0xfe, b'a']), Err(ReadError::Failed));
        // Cut in the middle of a three-byte character.
        assert_eq!(decode(vec![0xe0, 0xb8]), Err(ReadError::Failed));
    }

    #[test]
    fn a_real_file_is_read_and_a_directory_or_missing_file_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.jsonl");
        std::fs::File::create(&file)
            .unwrap()
            .write_all(b"{\"type\":\"user\"}\n")
            .unwrap();
        assert_eq!(
            read_file(&file, None).map(|(text, _)| text).as_deref(),
            Ok("{\"type\":\"user\"}\n")
        );
        assert_eq!(read_file(dir.path(), None), Err(ReadError::Failed));
        assert_eq!(
            read_file(&dir.path().join("missing"), None),
            Err(ReadError::Failed)
        );
        let bad = dir.path().join("bad.jsonl");
        std::fs::write(&bad, [0xff, 0xff]).unwrap();
        assert_eq!(read_file(&bad, None), Err(ReadError::Failed));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_directory_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(dir.path(), &link).unwrap();
        assert_eq!(read_file(&link, None), Err(ReadError::Failed));
    }

    #[test]
    fn a_reread_wants_the_file_that_was_picked() {
        assert!(same_file(None, None));
        assert!(same_file(None, Some((1, 2))));
        assert!(same_file(Some((1, 2)), Some((1, 2))));
        assert!(!same_file(Some((1, 2)), Some((1, 3))));
        assert!(!same_file(Some((1, 2)), Some((9, 2))));
        assert!(!same_file(Some((1, 2)), None));
    }

    #[cfg(unix)]
    #[test]
    fn a_reread_refuses_a_swapped_file_and_a_swapped_in_link() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.jsonl");
        std::fs::write(&file, "one\n").unwrap();
        let (text, identity) = read_file(&file, None).unwrap();
        assert_eq!(text, "one\n");
        assert!(identity.is_some());
        // The same file again reads.
        assert_eq!(
            read_file(&file, identity).map(|(text, _)| text),
            Ok("one\n".to_string())
        );
        // A different file at the same path (kept alive so its inode cannot be reused).
        let other = dir.path().join("b.jsonl");
        std::fs::write(&other, "two\n").unwrap();
        std::fs::rename(&file, dir.path().join("moved.jsonl")).unwrap();
        std::fs::copy(&other, &file).unwrap();
        assert_eq!(read_file(&file, identity), Err(ReadError::Failed));
        // A link to another regular file is not followed.
        std::fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink(&other, &file).unwrap();
        assert_eq!(read_file(&file, identity), Err(ReadError::Failed));
        // The first read of a path (the picker's choice) may be a link.
        assert!(read_file(&file, None).is_ok());
    }

    #[test]
    fn forgetting_an_id_drops_only_that_entry() {
        let mut kept = Kept::new();
        let a = kept.remember(PathBuf::from("/x/a"), None);
        let b = kept.remember(PathBuf::from("/x/b"), None);
        kept.forget(a);
        assert_eq!(kept.get(a), None);
        assert_eq!(kept.get(b), Some((PathBuf::from("/x/b"), None)));
        kept.forget(a);
        kept.forget(0);
        assert_eq!(kept.items.len(), 1);
    }

    /// #502: one whole import (the page's largest selection, in batches of `IMPORT_MAX`) keeps every chat's Refresh handle.
    #[test]
    fn a_whole_batched_import_keeps_every_handle() {
        const SELECTION: usize = crate::chat_history::CLOSED_LIMIT;
        let mut kept = Kept::new();
        let ids: Vec<u32> = (0..SELECTION)
            .map(|n| {
                kept.remember_found(
                    PathBuf::from(format!("/x/{n}")),
                    None,
                    n % crate::chat_sources::IMPORT_MAX == 0,
                )
            })
            .collect();
        assert_eq!(kept.items.len(), SELECTION);
        assert!(ids.iter().all(|id| kept.get(*id).is_some()));
    }

    #[test]
    fn at_most_max_kept_paths_are_kept_and_the_oldest_goes_first() {
        let mut kept = Kept::new();
        let ids: Vec<u32> = (0..MAX_KEPT + 2)
            .map(|n| kept.remember(PathBuf::from(format!("/x/{n}")), None))
            .collect();
        assert!(ids.iter().all(|id| *id > 0));
        assert_eq!(kept.items.len(), MAX_KEPT);
        assert_eq!(kept.get(ids[0]), None);
        assert_eq!(kept.get(ids[1]), None);
        assert_eq!(kept.get(ids[2]), Some((PathBuf::from("/x/2"), None)));
        assert_eq!(
            kept.get(ids[MAX_KEPT + 1]),
            Some((PathBuf::from(format!("/x/{}", MAX_KEPT + 1)), None))
        );
        assert_eq!(kept.get(0), None);
    }

    #[test]
    fn the_same_path_keeps_its_id_and_becomes_the_newest() {
        let mut kept = Kept::new();
        let a = kept.remember(PathBuf::from("/x/a"), None);
        let b = kept.remember(PathBuf::from("/x/b"), None);
        assert_ne!(a, b);
        assert_eq!(kept.remember(PathBuf::from("/x/a"), None), a);
        assert_eq!(kept.items.len(), 2);
        assert_eq!(kept.items.last().map(|s| s.id), Some(a));
    }

    #[test]
    fn the_ids_never_wrap_to_zero() {
        let mut kept = Kept::new();
        kept.next = u32::MAX;
        assert_eq!(kept.remember(PathBuf::from("/x/a"), None), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_found_chat_is_read_again_only_if_it_is_the_same_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("chat.jsonl");
        std::fs::write(&file, "one\n").unwrap();
        let (_, identity) = read_file(&file, None).unwrap();
        assert_eq!(
            reread_found(&file, identity),
            Ok(("one\n".to_owned(), false))
        );
        // Another file under the same name, and a link to the first: both refused.
        let other = dir.path().join("other");
        std::fs::write(&other, "two\n").unwrap();
        std::fs::rename(&other, &file).unwrap();
        assert_eq!(reread_found(&file, identity), Err(ReadError::Failed));
        let link = dir.path().join("link.jsonl");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert_eq!(reread_found(&link, None), Err(ReadError::Failed));
        assert!(reread_found(dir.path(), None).is_err());
    }

    #[test]
    fn only_found_chats_are_marked_found_and_the_mark_goes_with_the_row() {
        let mut kept = Kept::new();
        let plain = kept.remember(PathBuf::from("/x/a"), None);
        let found = kept.remember_found(PathBuf::from("/x/b"), None, false);
        assert!(!kept.is_found(plain) && kept.is_found(found));
        kept.forget(found);
        assert!(!kept.is_found(found));
        let again = kept.remember(PathBuf::from("/x/c"), None);
        assert!(!kept.is_found(again));
        // Dropped past the cap: the mark is dropped with it.
        let first = kept.remember_found(PathBuf::from("/x/first"), None, false);
        for n in 0..MAX_KEPT {
            kept.remember(PathBuf::from(format!("/y/{n}")), None);
        }
        assert!(kept.get(first).is_none() && !kept.is_found(first));
    }

    /// A sparse file of `MAX_BYTES + extra` bytes (zeros are valid UTF-8) with `writes` at their offsets.
    fn big(extra: u64, writes: &[(u64, &[u8])]) -> std::fs::File {
        use std::io::{Seek, SeekFrom};
        let mut file = tempfile::tempfile().unwrap();
        file.set_len(MAX_BYTES + extra).unwrap();
        for (at, bytes) in writes {
            file.seek(SeekFrom::Start(*at)).unwrap();
            file.write_all(bytes).unwrap();
        }
        file
    }

    #[test]
    fn a_tail_cut_exactly_on_a_record_boundary_keeps_that_record() {
        // The cut is at 100 (the file is 100 bytes over the cap): the byte before it is a newline.
        let file = big(100, &[(91, b"old line\n"), (100, b"{\"keep\":1}\n")]);
        let (text, tail) = read_open_or_tail(file, MAX_BYTES).unwrap();
        assert!(tail);
        assert!(text.starts_with("{\"keep\":1}\n"));
        assert!(text.len() as u64 <= MAX_BYTES);
    }

    #[test]
    fn a_tail_cut_inside_a_line_drops_the_partial_line_and_a_split_character() {
        // 'é' is C3 A9 and the cut falls between them.
        let file = big(100, &[(99, "é".as_bytes()), (101, b"\n{\"keep\":2}\n")]);
        let (text, tail) = read_open_or_tail(file, MAX_BYTES).unwrap();
        assert!(tail);
        assert!(text.starts_with("{\"keep\":2}\n"));
        // Valid text that the importer's parser reads.
        assert!(
            text.lines()
                .next()
                .map(|l| serde_json::from_str::<serde_json::Value>(l).is_ok())
                == Some(true)
        );
    }

    #[test]
    fn a_tail_window_narrower_than_the_minimum_is_too_large_never_an_empty_text() {
        // The last byte is a newline: with a 1-byte window the old code answered Ok(("", true)).
        let newline_at_end = || big(100, &[(MAX_BYTES + 99, b"\n")]);
        assert_eq!(
            read_open_or_tail(newline_at_end(), 1),
            Err(ReadError::TooLarge)
        );
        assert_eq!(
            read_open_or_tail(newline_at_end(), MIN_TAIL - 1),
            Err(ReadError::TooLarge)
        );
        // At the minimum the tail is still read.
        let file = big(100, &[(MAX_BYTES + 91, b"x\n{\"a\":1}\n")]);
        let (text, tail) = read_open_or_tail(file, MIN_TAIL).unwrap();
        assert!(tail && text == "{\"a\":1}\n");
    }

    #[test]
    fn a_short_read_of_the_tail_window_is_failed_not_too_large() {
        // The file was sampled as MAX_BYTES + 100 but is shorter now (truncated while it was read): the window is
        // not read in full, so nothing is known about the file, and an empty or newline-less result is `Failed`.
        let len = MAX_BYTES + 100;
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(b"just a few bytes\n").unwrap();
        assert_eq!(read_tail(&mut file, len, MIN_TAIL), Err(ReadError::Failed));
        // The same window read in full, with a newline only at its very end, is the too-large case.
        let mut whole = big(100, &[(MAX_BYTES + 99, b"\n")]);
        assert_eq!(
            read_tail(&mut whole, len, MIN_TAIL),
            Err(ReadError::TooLarge)
        );
    }

    #[test]
    fn a_tail_with_no_newline_in_its_window_is_too_large() {
        let file = big(100, &[]);
        assert_eq!(read_open_or_tail(file, MAX_BYTES), Err(ReadError::TooLarge));
    }

    #[test]
    fn a_tail_that_starts_inside_a_huge_last_record_is_too_large_whatever_the_window() {
        // The last record is longer than the window and ends with a newline at the file's end: the only newline
        // in the window is the last byte, so dropping the partial line leaves nothing. Old code: Ok(("", true)).
        for limit in [MIN_TAIL, MAX_BYTES] {
            let file = big(100, &[(MAX_BYTES + 99, b"\n")]);
            assert_eq!(
                read_open_or_tail(file, limit),
                Err(ReadError::TooLarge),
                "limit {limit}"
            );
        }
    }

    #[test]
    fn a_read_never_goes_past_its_limit() {
        let file = |bytes: &[u8]| {
            let mut file = tempfile::tempfile().unwrap();
            file.write_all(bytes).unwrap();
            std::io::Seek::rewind(&mut file).unwrap();
            file
        };
        assert_eq!(
            read_open_or_tail(file(b"12345678"), 8),
            Ok(("12345678".to_owned(), false))
        );
        // Fits the cap but not the room left: not read at all.
        assert_eq!(
            read_open_or_tail(file(b"123456789"), 8),
            Err(ReadError::TooLarge)
        );
        assert_eq!(read_open_or_tail(file(b""), 0), Ok((String::new(), false)));
        // A large file with no room left is too large, not an empty tail.
        assert_eq!(read_open_or_tail(big(10, &[]), 0), Err(ReadError::TooLarge));
    }

    #[test]
    fn the_outcome_is_closed_text_and_carries_no_path() {
        let json = |o| serde_json::to_string(&Imported::only(o)).unwrap();
        assert_eq!(json(Outcome::Cancelled), r#"{"outcome":"cancelled"}"#);
        assert_eq!(json(Outcome::Failed), r#"{"outcome":"failed"}"#);
        assert_eq!(json(Outcome::TooLarge), r#"{"outcome":"too_large"}"#);
        let picked = Imported {
            outcome: Outcome::Picked,
            id: Some(3),
            text: Some("hi".into()),
            tail: false,
        };
        assert_eq!(
            serde_json::to_string(&picked).unwrap(),
            r#"{"outcome":"picked","id":3,"text":"hi"}"#
        );
        let tail = Imported {
            tail: true,
            ..picked
        };
        assert!(
            serde_json::to_string(&tail)
                .unwrap()
                .ends_with(r#","tail":true}"#)
        );
        assert!(FAILED.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'));
    }
    #[test]
    fn a_tail_keeps_no_more_memory_than_it_holds() {
        // 64 MiB of zeros with one short record at the very end: the dropped part must not stay allocated.
        let file = big(100, &[(MAX_BYTES + 91, b"x\n{\"a\":1}\n")]);
        let (text, tail) = read_open_or_tail(file, MAX_BYTES).unwrap();
        assert!(tail);
        assert_eq!(text, "{\"a\":1}\n");
        assert!(text.capacity() <= text.len() + 8);
    }

    #[test]
    fn a_refresh_reply_over_the_encoded_cap_is_too_large() {
        // 17 MiB of a control character is under the text cap but over 100 MiB as JSON.
        let heavy = "\u{1}".repeat(17 << 20);
        assert_eq!(
            Imported::picked_within_wire(1, heavy, false).map(|_| ()),
            Err(ReadError::TooLarge)
        );
        let small = Imported::picked_within_wire(1, "hello".to_owned(), true).unwrap();
        assert_eq!(small.text.as_deref(), Some("hello"));
        assert!(small.tail);
    }

    #[test]
    fn imported_debug_is_the_outcome_only() {
        let picked = Imported::picked_within_wire(3, "secret words".to_owned(), false).unwrap();
        let shown = format!("{picked:?}");
        assert!(!shown.contains("secret") && !shown.contains('3'));
        assert!(shown.contains("Picked"));
    }
}
