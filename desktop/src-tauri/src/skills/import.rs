//! "Import skill…" (#225 part B): choose a folder or a `.md` file with the native dialog, then run
//! `chela skills import <path> --name NAME [--replace] --json` in the task's work folder.
//!
//! Trust boundary (rule #21): the path never reaches the page and the page never sends one. The dialog is opened here (no
//! dialog-plugin permission is granted to any window), the picked path stays in this process, and the page gets a number and the
//! last segment (which it draws only as a token). Before chela runs, the path must still be absolute and exist. It is passed as
//! one argument (no shell) and is never logged. Links are not resolved here: chela refuses them itself.
use super::{Cancel, Reply, argv, exec, run, valid_name};
use crate::picker::{OpenGuard, Picker};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

/// A source that cannot exist: chela answering `not_found` for it is how this side knows `skills import` is there.
const PROBE: &str = "/nonexistent-chela-app-probe/skill";
const PROBE_WAIT: Duration = Duration::from_secs(15);
/// The most characters of the chosen item's last segment that go to the page.
const LABEL_MAX: usize = 255;

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    Folder,
    File,
}

/// Why chela did not import. A closed list; anything chela adds later is `unknown` (a general message, never its text).
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ImportCode {
    Usage,
    InvalidName,
    NotFound,
    Exists,
    Reserved,
    InvalidSkill,
    TooLarge,
    Symlink,
    Hardlink,
    IoError,
    InvalidConfig,
    CwdUnresolved,
    HomeUnresolved,
    /// Said by this side, never by chela: the task folder's `.claude` or `.claude/skills` is a link ([`linked_target`]).
    FolderLink,
    /// Said by this side, never by chela: what holds the name in the task folder's skills is a link.
    NameLink,
    Unknown,
}

impl ImportCode {
    pub(crate) fn from_chela(code: &str) -> Self {
        match code {
            "usage" => Self::Usage,
            "invalid_name" => Self::InvalidName,
            "not_found" => Self::NotFound,
            "exists" => Self::Exists,
            "reserved" => Self::Reserved,
            "invalid_skill" => Self::InvalidSkill,
            "too_large" => Self::TooLarge,
            "symlink" => Self::Symlink,
            "hardlink" => Self::Hardlink,
            "io_error" => Self::IoError,
            "invalid_config" => Self::InvalidConfig,
            "cwd_unresolved" => Self::CwdUnresolved,
            "home_unresolved" => Self::HomeUnresolved,
            _ => Self::Unknown,
        }
    }
}

/// The argument list. `path` is one argument, whatever it holds.
pub(crate) fn import_argv(path: &Path, name: &str, replace: bool) -> Vec<OsString> {
    let mut args = argv(&["skills", "import"]);
    args.push(path.as_os_str().to_owned());
    args.extend(argv(&["--name", name]));
    if replace {
        args.push("--replace".into());
    }
    args.push("--json".into());
    args
}

/// What `skills import --json` printed: the reply, or `None` when it is neither shape or names another skill.
pub(crate) fn parse_import(stdout: &[u8], name: &str, success: bool) -> Option<Reply> {
    let value: Value = serde_json::from_slice(stdout).ok()?;
    if value.get("ok") == Some(&Value::Bool(false)) {
        return Some(Reply::ImportRefused {
            code: ImportCode::from_chela(value.get("error")?.as_str()?),
        });
    }
    if !success || value.get("name")?.as_str()? != name {
        return None;
    }
    Some(Reply::Imported {
        files: u32::try_from(value.get("files")?.as_u64()?.min(9999)).ok()?,
        replaced: value.get("replaced")?.as_bool()?,
        enabled: value.get("enabled")?.as_bool()?,
    })
}

/// Whether this chela has `skills import`. An older one answers `usage` (or nothing in JSON), so the button is not offered.
pub(crate) fn supported(exe: &Path, cancel: &Cancel) -> bool {
    let args = import_argv(Path::new(PROBE), "probe", false);
    let temp = std::env::temp_dir();
    match run::run_in(exe, &args, PROBE_WAIT, cancel, Some(&temp)) {
        run::Ran::Exited { stdout, .. } => matches!(
            parse_import(&stdout, "probe", false),
            Some(Reply::ImportRefused {
                code: ImportCode::NotFound
            })
        ),
        _ => false,
    }
}

/// The picked item, kept here. A new pick replaces it; a cancelled one keeps it.
#[derive(Default)]
pub(crate) struct Picks {
    last: u32,
    held: Option<(u32, PathBuf)>,
}

impl Picks {
    pub(crate) fn remember(&mut self, path: PathBuf) -> u32 {
        self.last = self.last.wrapping_add(1).max(1);
        self.held = Some((self.last, path));
        self.last
    }

    pub(crate) fn get(&self, id: u32) -> Option<PathBuf> {
        self.held
            .as_ref()
            .filter(|(held, _)| *held == id)
            .map(|(_, path)| path.clone())
    }
}

static PICKS: Mutex<Picks> = Mutex::new(Picks {
    last: 0,
    held: None,
});

fn picks() -> std::sync::MutexGuard<'static, Picks> {
    PICKS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Absolute and still there. A link is not followed (chela refuses it with its own code).
pub(crate) fn usable(path: &Path) -> bool {
    path.is_absolute() && path.symlink_metadata().is_ok()
}

/// The last segment, without control characters, bounded.
pub(crate) fn label(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_string_lossy();
    let clean: String = name
        .chars()
        .filter(|c| !c.is_control())
        .take(LABEL_MAX)
        .collect();
    (!clean.is_empty()).then_some(clean)
}

/// A skill's main file says nothing about the skill: its folder's name does. Only for that file, only that one segment.
pub(crate) fn parent_label(path: &Path) -> Option<String> {
    path.file_name()?
        .to_str()?
        .eq_ignore_ascii_case("SKILL.md")
        .then(|| path.parent().and_then(label))
        .flatten()
}

fn keep(path: PathBuf, kind: Kind) -> Reply {
    match label(&path) {
        Some(label) if usable(&path) => Reply::Picked {
            parent: (kind == Kind::File).then(|| parent_label(&path)).flatten(),
            pick: picks().remember(path),
            label,
        },
        _ => Reply::Failed,
    }
}

/// Opens the native folder or file dialog. `Err`: another dialog is open, or this one closed just now.
pub(crate) async fn pick(window: WebviewWindow, kind: Kind) -> Result<Reply, &'static str> {
    let guard = OpenGuard::take(Picker::ChatSkill)?;
    let app = window.app_handle().clone();
    // The blocking dialog must not run on the main thread.
    let done = tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard; // released when the dialog returns
        let dialog = app.dialog().file().set_parent(&window);
        let chosen = match kind {
            Kind::Folder => dialog.blocking_pick_folder(),
            Kind::File => dialog.add_filter("Markdown", &["md"]).blocking_pick_file(),
        };
        match chosen {
            None => Reply::Cancelled,
            Some(chosen) => chosen
                .into_path()
                .map_or(Reply::Failed, |path| keep(path, kind)),
        }
    })
    .await;
    Ok(done.unwrap_or(Reply::Failed))
}

/// chela says `symlink` both for a link in the chosen item and for one where the copy would go. Only the second is looked for
/// here (the link itself, never what it points at); `None` leaves chela's answer about the chosen item.
fn linked_target(cwd: &Path, name: &str) -> Option<ImportCode> {
    let is_link = |path: &Path| {
        path.symlink_metadata()
            .is_ok_and(|meta| meta.file_type().is_symlink())
    };
    let claude = cwd.join(".claude");
    let skills = claude.join("skills");
    if is_link(&claude) || is_link(&skills) {
        Some(ImportCode::FolderLink)
    } else if is_link(&skills.join(name)) {
        Some(ImportCode::NameLink)
    } else {
        None
    }
}

/// Imports the picked item into `cwd`. Blocking.
pub(crate) fn import(
    exe: &Path,
    cwd: &Path,
    source: Option<PathBuf>,
    name: &str,
    replace: bool,
    cancel: &Cancel,
) -> Reply {
    if !valid_name(name) {
        return Reply::ImportRefused {
            code: ImportCode::InvalidName,
        };
    }
    let Some(source) = source.filter(|path| usable(path)) else {
        return Reply::ImportRefused {
            code: ImportCode::NotFound,
        };
    };
    match exec(
        exe,
        "import",
        &import_argv(&source, name, replace),
        cwd,
        cancel,
    ) {
        run::Ran::Exited { code, stdout } => {
            match parse_import(&stdout, name, code == Some(0)).unwrap_or(Reply::Failed) {
                Reply::ImportRefused {
                    code: ImportCode::Symlink,
                } => Reply::ImportRefused {
                    code: linked_target(cwd, name).unwrap_or(ImportCode::Symlink),
                },
                reply => reply,
            }
        }
        _ => Reply::Failed,
    }
}

/// The path kept for a pick id.
pub(crate) fn picked(id: u32) -> Option<PathBuf> {
    picks().get(id)
}

#[cfg(test)]
mod tests;
