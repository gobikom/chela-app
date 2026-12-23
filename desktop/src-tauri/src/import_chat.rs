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
/// How many picked paths are remembered for Refresh; the oldest is dropped first.
pub(crate) const MAX_KEPT: usize = 10;

/// How a pick or a re-read ended. `Cancelled` is not an error: the person closed the dialog.
#[derive(Debug, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Picked,
    Cancelled,
    Failed,
    TooLarge,
}

/// What the page gets back. Never a path or a file name.
#[derive(Debug, Serialize, PartialEq, Eq)]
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

impl Imported {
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
/// [`MAX_BYTES`]; a larger one is read from its tail only (the last [`MAX_BYTES`], from the first whole line),
/// and the answer says so. The text must be valid UTF-8 as a whole.
pub(crate) fn read_open_or_tail(mut file: std::fs::File) -> Result<(String, bool), ReadError> {
    use std::io::{Seek, SeekFrom};
    let meta = file.metadata().map_err(|_| ReadError::Failed)?;
    if !meta.is_file() {
        return Err(ReadError::Failed);
    }
    if meta.len() <= MAX_BYTES {
        return Ok((decode(read_capped(file, MAX_BYTES)?)?, false));
    }
    file.seek(SeekFrom::Start(meta.len() - MAX_BYTES))
        .map_err(|_| ReadError::Failed)?;
    let bytes = read_capped(file, MAX_BYTES)?;
    // The cut is in the middle of a line (and maybe of a character): the text starts after the first newline.
    let start = bytes
        .iter()
        .position(|b| *b == b'\n')
        .ok_or(ReadError::Failed)?
        + 1;
    Ok((decode(bytes[start..].to_vec())?, true))
}

/// A found chat read again for Refresh: opened without following a link, and it must be the file that was read.
fn reread_found(path: &Path, recorded: Identity) -> Result<(String, bool), ReadError> {
    let file = open(path, false).map_err(|_| ReadError::Failed)?;
    let opened = file.metadata().map_err(|_| ReadError::Failed)?;
    if !same_file(recorded, identity_of(&opened)) {
        return Err(ReadError::Failed);
    }
    read_open_or_tail(file)
}

/// The session-only table of picked paths: id → path, newest last, at most [`MAX_KEPT`].
pub(crate) struct Kept {
    next: u32,
    items: Vec<(u32, PathBuf, Identity)>,
    /// Ids of chats found by the host scan: Refresh reads them with [`read_open_or_tail`].
    found: Vec<u32>,
}

impl Kept {
    pub(crate) const fn new() -> Self {
        Kept {
            next: 0,
            items: Vec::new(),
            found: Vec::new(),
        }
    }

    /// [`Self::remember`] for a chat the host scan found (read with the tail rule on Refresh).
    pub(crate) fn remember_found(&mut self, path: PathBuf, identity: Identity) -> u32 {
        let id = self.remember(path, identity);
        if !self.found.contains(&id) {
            self.found.push(id);
        }
        id
    }

    fn is_found(&self, id: u32) -> bool {
        self.found.contains(&id)
    }

    /// Remembers `path` and returns its id (always above 0). The same path again keeps its id, so an
    /// older row's Refresh still works; once over the cap the oldest entry is dropped.
    pub(crate) fn remember(&mut self, path: PathBuf, identity: Identity) -> u32 {
        if let Some(at) = self.items.iter().position(|(_, kept, _)| *kept == path) {
            let mut entry = self.items.remove(at);
            let id = entry.0;
            entry.2 = identity;
            self.items.push(entry);
            return id;
        }
        self.next = self.next.wrapping_add(1);
        if self.next == 0 {
            self.next = 1;
        }
        let id = self.next;
        self.items.retain(|(old, _, _)| *old != id);
        self.items.push((id, path, identity));
        while self.items.len() > MAX_KEPT {
            self.items.remove(0);
        }
        // A dropped id, or one the counter reused, is no longer a found chat.
        self.found
            .retain(|f| *f != id && self.items.iter().any(|(kept, _, _)| kept == f));
        id
    }

    pub(crate) fn get(&self, id: u32) -> Option<(PathBuf, Identity)> {
        self.items
            .iter()
            .find(|(kept, _, _)| *kept == id)
            .map(|(_, path, identity)| (path.clone(), *identity))
    }

    /// Drops `id` (an unknown id is nothing to do).
    pub(crate) fn forget(&mut self, id: u32) {
        self.items.retain(|(kept, _, _)| *kept != id);
        self.found.retain(|f| *f != id);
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
        crate::chat_sources::IMPORT_WAIT,
        move || {
            if found {
                reread_found(&path, identity)
            } else {
                read_file(&path, identity).map(|(text, _)| (text, false))
            }
        },
        |read| read,
    )
    .await;
    match read {
        crate::chat_sources::Bound::Done(Ok((text, tail))) => Ok(Imported {
            outcome: Outcome::Picked,
            id: Some(id),
            text: Some(text),
            tail,
        }),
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

    #[test]
    fn at_most_ten_paths_are_kept_and_the_oldest_goes_first() {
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
            Some((PathBuf::from("/x/11"), None))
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
        assert_eq!(kept.items.last().map(|(id, _, _)| *id), Some(a));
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
        let found = kept.remember_found(PathBuf::from("/x/b"), None);
        assert!(!kept.is_found(plain) && kept.is_found(found));
        kept.forget(found);
        assert!(!kept.is_found(found));
        let again = kept.remember(PathBuf::from("/x/c"), None);
        assert!(!kept.is_found(again));
        // Dropped past the cap: the mark is dropped with it.
        let first = kept.remember_found(PathBuf::from("/x/first"), None);
        for n in 0..MAX_KEPT {
            kept.remember(PathBuf::from(format!("/y/{n}")), None);
        }
        assert!(kept.get(first).is_none() && !kept.is_found(first));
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
}
