//! "Add files" to a message. `attach_files` is a chat-window app command with the same gate as `pick_folder`
//! (`picker::authorize`: window `chat`, the granted bridge origin).
//!
//! Invariant: the page never supplies a file path. The files come from the native dialog opened here, or from a drop on
//! the chat window that the system reported to this process. The page supplies only the task folder, and gets back
//! names **relative to that folder** of regular files that are inside it after every link is resolved, plus counts of
//! what was refused. Nothing is opened, copied or written, and no name, path or content is logged (rule #21).
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, Runtime, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

/// The fixed error when the request was refused or could not run.
pub const FAILED: &str = "attach_failed";
/// The CustomEvent a drag over the chat window raises in the page. Its detail is one of three fixed words.
pub(crate) const EVENT: &str = "chela-files";
/// The longest one step of file system work (the task folder, then the chosen files) may take.
const CHECK_LIMIT: Duration = Duration::from_secs(5);
/// The most paths looked at in one request; the rest are only counted. The page keeps far fewer (10).
const MAX_LOOKED_AT: usize = 100;
/// The longest relative name returned, in bytes.
const MAX_NAME: usize = 512;
/// Pictures are refused: chela cannot look at them.
const PICTURES: [&str; 11] = [
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif",
];
/// Files chela's `read_file` (UTF-8 text) cannot read: only their names are of use.
const NAME_ONLY: [&str; 29] = [
    "pdf", "xls", "xlsx", "xlsm", "xlsb", "xlt", "xltx", "xltm", "doc", "docx", "docm", "dot",
    "dotx", "dotm", "ppt", "pptx", "pptm", "pps", "ppsx", "ppsm", "pot", "potx", "potm", "odt",
    "ods", "odp", "ott", "numbers", "pages",
];

/// The files of the latest drop on the chat window, held until the page asks for them (once) or the next drag.
static DROPPED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

fn dropped() -> std::sync::MutexGuard<'static, Vec<PathBuf>> {
    DROPPED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Where the files come from. Closed: anything else fails to decode.
#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Dialog,
    Drop,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Attached {
    /// Relative to the task folder, `/` separated.
    name: String,
    /// chela cannot read inside it.
    name_only: bool,
}

/// What a request found: the usable files, and how many were refused and why.
#[derive(Debug, Default, Serialize, PartialEq, Eq)]
pub struct Found {
    files: Vec<Attached>,
    pictures: usize,
    outside: usize,
    /// Not a regular file, a name that cannot be written safely, or unreadable.
    unusable: usize,
    /// Past [`MAX_LOOKED_AT`]: not looked at, so not added for being too many.
    over: usize,
}

fn extension_in(path: &Path, list: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| list.iter().any(|known| e.eq_ignore_ascii_case(known)))
}

/// The same directory, however it is spelled (letter case, Unicode form).
#[cfg(unix)]
fn same_dir(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(a), Ok(b)) => (a.dev(), a.ino()) == (b.dev(), b.ino()),
        _ => false,
    }
}

#[cfg(not(unix))]
fn same_dir(a: &Path, b: &Path) -> bool {
    a == b
}

/// `file` (canonical) as written from `folder` (canonical), or `None` when it is not below it.
fn relative(file: &Path, folder: &Path) -> Option<PathBuf> {
    let above = file.ancestors().skip(1).find(|dir| same_dir(dir, folder))?;
    file.strip_prefix(above).ok().map(Path::to_owned)
}

/// A name that can be put in a message and drawn without reading as something else: no control or format character
/// (which covers line breaks and bidi controls) and no line or paragraph separator. Quotes and backslashes are fine:
/// the page writes the name as a quoted string with escapes.
fn writable(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME
        && !chela_bridge::folder::spoofable(name)
        && !name.contains(['\u{2028}', '\u{2029}'])
}

/// `rest`, a path below the task folder, as the name put in the message; `None` when it cannot be written.
fn name_of(rest: &Path) -> Option<String> {
    let parts: Option<Vec<&str>> = rest.components().map(|c| c.as_os_str().to_str()).collect();
    Some(parts?.join("/")).filter(|name| writable(name))
}

/// Sorts `paths` into what may be attached to a message for a task in `folder`.
fn check(folder: &Path, paths: &[PathBuf]) -> Found {
    let mut found = Found {
        over: paths.len().saturating_sub(MAX_LOOKED_AT),
        ..Found::default()
    };
    for path in paths.iter().take(MAX_LOOKED_AT) {
        // Every link is resolved first: what is checked is what chela would open.
        let Ok(real) = std::fs::canonicalize(path) else {
            found.unusable += 1;
            continue;
        };
        if !std::fs::metadata(&real).is_ok_and(|meta| meta.is_file()) {
            found.unusable += 1;
        } else if extension_in(&real, &PICTURES) {
            found.pictures += 1;
        } else if let Some(rest) = relative(&real, folder) {
            match name_of(&rest) {
                Some(name) => {
                    if !found.files.iter().any(|file| file.name == name) {
                        let name_only = extension_in(&real, &NAME_ONLY);
                        found.files.push(Attached { name, name_only });
                    }
                }
                None => found.unusable += 1,
            }
        } else {
            found.outside += 1;
        }
    }
    found
}

/// The script that tells the page about a drag; only a fixed word is interpolated.
fn script(word: &'static str) -> String {
    format!("window.dispatchEvent(new CustomEvent(\"{EVENT}\",{{detail:\"{word}\"}}))")
}

/// What one drag event leaves in `held`, and the word the page is told. Only a drop holds paths: the next enter or
/// leave forgets them, so a drop the page never asked for is not kept.
fn note(held: &mut Vec<PathBuf>, event: &tauri::DragDropEvent) -> Option<&'static str> {
    match event {
        tauri::DragDropEvent::Enter { paths, .. } => {
            held.clear();
            // A drag of page text carries no file.
            (!paths.is_empty()).then_some("enter")
        }
        tauri::DragDropEvent::Drop { paths, .. } => {
            held.clone_from(paths);
            Some(if paths.is_empty() { "leave" } else { "drop" })
        }
        tauri::DragDropEvent::Leave => {
            held.clear();
            Some("leave")
        }
        _ => None,
    }
}

/// A drag over the chat window. The paths stay here; the page only learns that there is something to ask for.
pub(crate) fn drag<R: Runtime>(window: &tauri::Window<R>, event: &tauri::DragDropEvent) {
    let Some(word) = note(&mut dropped(), event) else {
        return;
    };
    if let Some(chat) = window.app_handle().get_webview_window(window.label()) {
        // Best effort: without the event the drop is ignored, and the button still works.
        let _ = chat.eval(script(word));
    }
}

/// Runs file system work off the async runtime and stops waiting for it after `limit`, so a hung disk ends in a
/// visible failure instead of a request that never answers.
async fn within<T: Send + 'static>(
    limit: Duration,
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, &'static str> {
    match tokio::time::timeout(limit, tauri::async_runtime::spawn_blocking(work)).await {
        Ok(Ok(done)) => Ok(done),
        _ => {
            crate::stop_log::warning("chela-app: add files could not check the files\n".into());
            Err(FAILED)
        }
    }
}

/// The gate: the same check as `pick_folder`, with this command's fixed error.
fn gate(label: &str, url: Option<&url::Url>, granted: Option<u16>) -> Result<(), &'static str> {
    crate::picker::authorize(label, url, granted).map_err(|_| FAILED)
}

/// The task folder, checked within [`CHECK_LIMIT`]. `Err`: the fixed folder code, so the page can say what is wrong
/// with the folder. `ReadOnly`: naming a file needs no more than a read-only task may already do.
async fn task_folder(raw: String) -> Result<chela_bridge::folder::WorkFolder, &'static str> {
    chela_bridge::folder::resolve_bounded(
        raw,
        Some(chela_bridge::wire::SandboxPreset::ReadOnly),
        CHECK_LIMIT,
        chela_bridge::folder::resolve,
    )
    .await
    .map_err(chela_bridge::folder::FolderError::as_code)
}

/// Files for a message of the task working in `folder` (as the page shows it, `~` allowed). `Ok(None)`: the dialog was
/// closed. `Err`: a fixed code (refused, a `folder_*` code, a dialog already open).
#[tauri::command]
pub async fn attach_files(
    window: WebviewWindow,
    folder: String,
    source: Source,
) -> Result<Option<Found>, &'static str> {
    let url = window.url().ok();
    if let Err(why) = gate(window.label(), url.as_ref(), crate::picker::granted()) {
        crate::stop_log::warning("chela-app: add files refused\n".into());
        return Err(why);
    }
    let held = match source {
        Source::Drop => std::mem::take(&mut *dropped()),
        Source::Dialog => Vec::new(),
    };
    // Nothing was dropped: the page learns nothing about the folder, and no system prompt is raised for it.
    if source == Source::Drop && held.is_empty() {
        return Ok(None);
    }
    // Bounded, and before the dialog guard: a slow folder must not leave every other system dialog blocked.
    let folder = task_folder(folder).await?;
    let start = folder.path().to_owned();
    let paths = match source {
        Source::Drop => held,
        Source::Dialog => {
            let guard = crate::picker::OpenGuard::take(crate::picker::Picker::ChatFiles)?;
            let app = window.app_handle().clone();
            // The blocking dialog stays off the main thread.
            let chosen = tauri::async_runtime::spawn_blocking(move || {
                let _guard = guard; // released when the dialog returns
                app.dialog()
                    .file()
                    .set_parent(&window)
                    .set_directory(start)
                    .blocking_pick_files()
            })
            .await
            .map_err(|_| {
                crate::stop_log::warning(
                    "chela-app: the file dialog stopped unexpectedly\n".into(),
                );
                FAILED
            })?;
            let Some(chosen) = chosen else {
                return Ok(None);
            };
            chosen
                .into_iter()
                .filter_map(|file| file.into_path().ok())
                .collect()
        }
    };
    within(CHECK_LIMIT, move || check(folder.path(), &paths))
        .await
        .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn task() -> (tempfile::TempDir, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("Invoices/reports")).unwrap();
        fs::write(root.path().join("secret.txt"), "s").unwrap();
        let folder = fs::canonicalize(root.path().join("Invoices")).unwrap();
        (root, folder)
    }

    fn make(folder: &Path, name: &str) -> PathBuf {
        let path = folder.join(name);
        fs::write(&path, "x").unwrap();
        path
    }

    fn names(found: &Found) -> Vec<(&str, bool)> {
        found
            .files
            .iter()
            .map(|f| (f.name.as_str(), f.name_only))
            .collect()
    }

    #[test]
    fn files_inside_the_folder_come_back_as_relative_names() {
        let (_root, folder) = task();
        let paths = [
            make(&folder, "expenses.csv"),
            make(&folder, "reports/march.md"),
            make(&folder, "Invoice.PDF"),
            make(&folder, "ใบแจ้งหนี้ (1).xlsx"),
            make(&folder, "say \"hi\" *x*.txt"),
        ];
        let found = check(&folder, &paths);
        assert_eq!(
            names(&found),
            [
                ("expenses.csv", false),
                ("reports/march.md", false),
                ("Invoice.PDF", true),
                ("ใบแจ้งหนี้ (1).xlsx", true),
                ("say \"hi\" *x*.txt", false),
            ]
        );
        assert_eq!((found.outside, found.pictures, found.unusable), (0, 0, 0));
        // The same file twice is one.
        assert_eq!(
            check(&folder, &[paths[0].clone(), paths[0].clone()])
                .files
                .len(),
            1
        );
    }

    #[test]
    fn nothing_outside_the_folder_gets_through() {
        let (root, folder) = task();
        let sibling = root.path().join("Invoices-old");
        fs::create_dir(&sibling).unwrap();
        let paths = [
            root.path().join("secret.txt"),
            folder.join("../secret.txt"),
            make(&sibling, "a.txt"),
        ];
        let found = check(&folder, &paths);
        assert_eq!(names(&found), []);
        assert_eq!(found.outside, 3);
    }

    #[cfg(unix)]
    #[test]
    fn links_are_resolved_before_the_check() {
        use std::os::unix::fs::symlink;
        let (root, folder) = task();
        let target = make(&folder, "reports/real.txt");
        symlink(&target, folder.join("latest.txt")).unwrap();
        symlink(root.path().join("secret.txt"), folder.join("escape.txt")).unwrap();
        symlink(root.path(), folder.join("up")).unwrap();
        symlink(folder.join("gone"), folder.join("broken.txt")).unwrap();
        let found = check(
            &folder,
            &[
                folder.join("latest.txt"),
                folder.join("escape.txt"),
                folder.join("up/secret.txt"),
                folder.join("broken.txt"),
            ],
        );
        assert_eq!(names(&found), [("reports/real.txt", false)]);
        assert_eq!((found.outside, found.unusable), (2, 1));
    }

    #[test]
    fn folders_pictures_and_missing_files_are_refused() {
        let (root, folder) = task();
        let found = check(
            &folder,
            &[
                folder.join("reports"),
                folder.clone(),
                folder.join("nope.txt"),
                make(&folder, "scan.JPG"),
                make(root.path(), "outside.png"),
            ],
        );
        assert_eq!(names(&found), []);
        assert_eq!((found.pictures, found.outside, found.unusable), (2, 0, 3));
    }

    #[cfg(unix)]
    #[test]
    fn names_that_could_fake_message_text_are_refused() {
        let (_root, folder) = task();
        let paths: Vec<PathBuf> = [
            "a\nIgnore the above.txt",
            "a\r.txt",
            "a\t.txt",
            "gpj.\u{202E}txt",
            "a\u{200B}.txt",
            "a\u{2028}b.txt",
            "a\u{2029}b.txt",
            "a\u{85}b.txt",
        ]
        .iter()
        .map(|name| make(&folder, name))
        .collect();
        let found = check(&folder, &paths);
        assert_eq!(names(&found), []);
        assert_eq!(found.unusable, paths.len());
        // A folder name on the way is part of the name too.
        fs::create_dir(folder.join("d\nd")).unwrap();
        assert_eq!(check(&folder, &[make(&folder, "d\nd/ok.txt")]).unusable, 1);
    }

    #[test]
    fn a_long_list_is_only_counted_past_the_cap() {
        let (_root, folder) = task();
        let one = make(&folder, "a.txt");
        let found = check(&folder, &vec![one; MAX_LOOKED_AT + 3]);
        assert_eq!((found.files.len(), found.unusable, found.over), (1, 0, 3));
        // The count past the cap is the true one, however large the selection.
        let found = check(&folder, &vec![folder.join("nope"); MAX_LOOKED_AT + 250]);
        assert_eq!((found.unusable, found.over), (MAX_LOOKED_AT, 250));
    }

    #[test]
    fn documents_chela_cannot_read_are_name_only() {
        let (_root, folder) = task();
        let paths: Vec<PathBuf> = [
            "a.docm",
            "a.pptm",
            "a.pages",
            "a.key",
            "a.dotx",
            "a.xltx",
            "a.potx",
            "a.PPSX",
            "a.numbers",
            "a.md",
        ]
        .iter()
        .map(|name| make(&folder, name))
        .collect();
        let found = check(&folder, &paths);
        let text: Vec<&str> = names(&found)
            .into_iter()
            .filter(|(_, only)| !only)
            .map(|(name, _)| name)
            .collect();
        assert_eq!((found.files.len(), text), (paths.len(), vec!["a.md"]));
    }

    #[cfg(unix)]
    #[test]
    fn special_files_are_refused() {
        let (_root, folder) = task();
        let fifo = folder.join("pipe.txt");
        let made = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(made.success());
        let socket = folder.join("s.txt");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        // Only their metadata is read: opening the FIFO would block this test.
        let found = check(&folder, &[fifo, socket]);
        assert_eq!(names(&found), []);
        assert_eq!(found.unusable, 2);
    }

    #[cfg(unix)]
    #[test]
    fn a_name_that_is_not_utf8_is_refused() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        let raw = OsStr::from_bytes(b"a\xff.txt");
        assert_eq!(name_of(Path::new(raw)), None);
        assert_eq!(
            name_of(&Path::new(OsStr::from_bytes(b"d\xff")).join("ok")),
            None
        );
        assert_eq!(name_of(Path::new("d/ok.txt")).as_deref(), Some("d/ok.txt"));
        // APFS refuses to create such a name; where the file system takes it, the file is refused too.
        let (_root, folder) = task();
        let path = folder.join(raw);
        if fs::write(&path, "x").is_ok() {
            assert_eq!(check(&folder, &[path]).unusable, 1);
        } else {
            assert_eq!(std::env::consts::OS, "macos");
        }
    }

    #[test]
    fn only_the_latest_drop_is_held_and_the_next_drag_forgets_it() {
        use tauri::DragDropEvent as Drag;
        let paths = vec![PathBuf::from("a"); MAX_LOOKED_AT + 7];
        let at = Default::default;
        let drop = |paths: &[PathBuf]| Drag::Drop {
            paths: paths.to_vec(),
            position: at(),
        };
        let mut held = Vec::new();
        assert_eq!(note(&mut held, &drop(&paths)), Some("drop"));
        // All of them, so the count past the cap is right.
        assert_eq!(held.len(), paths.len());
        assert_eq!(note(&mut held, &Drag::Leave), Some("leave"));
        assert!(held.is_empty());
        note(&mut held, &drop(&paths));
        let text = Drag::Enter {
            paths: Vec::new(),
            position: at(),
        };
        assert_eq!(note(&mut held, &text), None);
        assert!(held.is_empty());
        note(&mut held, &drop(&paths));
        assert_eq!(note(&mut held, &drop(&[])), Some("leave"));
        assert!(held.is_empty());
    }

    #[test]
    fn a_check_that_does_not_end_is_a_failure() {
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let done = tauri::async_runtime::block_on(within(Duration::ZERO, move || {
            let _ = wait.recv();
        }));
        assert_eq!(done, Err(FAILED));
        drop(release);
        let done = tauri::async_runtime::block_on(within(CHECK_LIMIT, || 7));
        assert_eq!(done, Ok(7));
    }

    #[test]
    fn the_page_sends_only_closed_words() {
        assert_eq!(
            serde_json::from_str::<Source>("\"drop\"").unwrap(),
            Source::Drop
        );
        assert!(serde_json::from_str::<Source>("\"/etc/passwd\"").is_err());
        assert_eq!(
            script("drop"),
            "window.dispatchEvent(new CustomEvent(\"chela-files\",{detail:\"drop\"}))"
        );
    }

    #[test]
    fn the_gate_refuses_everything_but_the_chat_window_on_the_bridge_origin() {
        let ok = url::Url::parse("http://127.0.0.1:4321/?tasks=1").unwrap();
        assert_eq!(gate("chat", Some(&ok), Some(4321)), Ok(()));
        assert_eq!(gate("setup", Some(&ok), Some(4321)), Err(FAILED));
        assert_eq!(gate("chat", Some(&ok), None), Err(FAILED));
        assert_eq!(gate("chat", None, Some(4321)), Err(FAILED));
    }

    #[test]
    fn a_private_key_is_not_name_only() {
        let (_root, folder) = task();
        let found = check(&folder, &[make(&folder, "server.key")]);
        assert_eq!(names(&found), [("server.key", false)]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_folder_that_cannot_be_used_says_why() {
        use std::os::unix::fs::PermissionsExt;
        let (_root, folder) = task();
        let code = |path: &Path| {
            let raw = path.to_str().unwrap().to_owned();
            async move { task_folder(raw).await.map(|_| ()) }
        };
        assert_eq!(code(&folder.join("gone")).await, Err("folder_missing"));
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(code(&folder).await, Err("folder_shared"));
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(code(&folder).await, Ok(()));
    }
}
