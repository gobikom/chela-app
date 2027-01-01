//! The work folder of a new task. The UI only ever names a folder; the bridge decides whether
//! it may be used. A [`WorkFolder`] can only come from [`resolve`], so nothing downstream (the
//! desktop apply, `wire::prepare`) can receive an unchecked path (plan PR7 D6).
//!
//! Rejections are fixed codes with no payload: no OS error text, errno or path crosses (#21).
//!
//! Unless a task is read-only, [`permit`] also refuses the home folder, any folder that
//! contains it and system locations: chela's own file tools may write anywhere inside the work
//! folder, so a home work folder would let them change shell profiles, SSH keys or login items.

use crate::wire::SandboxPreset;
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

/// Longest accepted folder text, raw and canonical (bytes).
pub const MAX_FOLDER: usize = 1024;

/// A folder check that takes longer than this has failed (a hung network mount, or a macOS
/// privacy prompt that is still open: the user approves it, then retries).
pub const CHECK_TIMEOUT: Duration = Duration::from_secs(1);

/// Folder checks still running on the blocking pool, including ones the caller stopped waiting
/// for. A check past its timeout cannot be cancelled, so a hung mount could otherwise pile up
/// blocking threads one request at a time.
const MAX_CHECKS: usize = 4;
static CHECKS: AtomicUsize = AtomicUsize::new(0);

/// A validated, canonical work folder and its display form (home shown as `~`). chela gets
/// [`WorkFolder::path`] as `--cwd`, and the user sees [`WorkFolder::display`] of the same path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkFolder {
    path: PathBuf,
    display: String,
}

impl WorkFolder {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn display(&self) -> &str {
        &self.display
    }
}

/// Why a folder cannot be used. Closed set; the wire codes are [`FolderError::as_code`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FolderError {
    Missing,
    NotAFolder,
    NotAllowed,
    Unavailable,
    /// Too many folder checks are still running (a slow or hung filesystem); try again later.
    Busy,
    /// Another account could change the folder or a folder above it ([`exclusive`], #196).
    Shared,
    /// A folder that came from an imported or closed chat is not an ordinary one any more ([`ordinary_in`]).
    NotOrdinary,
}

impl FolderError {
    pub const fn as_code(self) -> &'static str {
        match self {
            Self::Missing => "folder_missing",
            Self::NotAFolder => "folder_not_a_folder",
            Self::NotAllowed => "folder_not_allowed",
            Self::Unavailable => "folder_unavailable",
            Self::Busy => "folder_busy",
            Self::Shared => "folder_shared",
            Self::NotOrdinary => "folder_not_ordinary",
        }
    }

    /// Every code, for the contract drift guard.
    pub const ALL: [Self; 7] = [
        Self::Missing,
        Self::NotAFolder,
        Self::NotAllowed,
        Self::Unavailable,
        Self::Busy,
        Self::Shared,
        Self::NotOrdinary,
    ];
}

/// The launch folder failed [`permit`]. Fixed text: the path is not repeated (#21).
pub const LAUNCH_FOLDER_REFUSED: &str = "the work folder is your home folder, a folder that contains it, or a system folder; choose a project folder instead";

/// The launch folder failed [`exclusive`]: another account could change it or a folder above
/// it. Fixed text: the path is not repeated (#21, #196).
pub const LAUNCH_FOLDER_SHARED: &str = "other accounts on this computer can change the work folder or a folder above it; choose a folder only you can change";

/// The launch folder could not be resolved to a canonical folder, so it cannot be checked.
/// Fixed text (#21, #196).
pub const LAUNCH_FOLDER_UNAVAILABLE: &str = "the work folder could not be opened";

/// The folder is no longer the directory that was checked: at [`pin`], right before the spawn,
/// or in the spawned process before chela runs (another directory has the checked path).
/// Fixed text (#21, #196).
pub const FOLDER_CHANGED: &str = "the work folder changed after it was checked; choose it again";

/// Per-task start options, validated. `None` fields mean the launch folder (`Config.cwd`),
/// [`crate::wire::DEFAULT_SANDBOX`] and the launch model (`Config.model`): a missing field never
/// widens access or picks another model.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TaskStart {
    pub folder: Option<WorkFolder>,
    pub sandbox: Option<SandboxPreset>,
    /// An offered model ([`crate::models::Catalog::get`]); never free text.
    pub model: Option<crate::models::ModelId>,
    /// "Ask before running commands" (macOS; Linux tasks always have the approval channel).
    pub ask: AskCommands,
    /// What chela's `doctor` said, when the host asked before the start ([`crate::app::check_chela`]).
    pub checked: Option<crate::wire::ChelaCheck>,
    /// The task runs for a bot: its Safety level cannot be changed while it runs.
    pub bot: bool,
    /// Opaque Home attachment draft, only for management creates.
    pub attachment_draft: Option<String>,
    /// The kept chat the task carries on. Only the manager sets it, from the host's answer; never for a bot.
    pub continuing: Option<crate::journal::Continuation>,
}

/// What a new task does about "Ask before running commands".
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AskCommands {
    #[default]
    Off,
    /// Start with chela asking, or do not start at all.
    On,
    /// Wanted but not possible, for a task that must start anyway (the desktop's launch task,
    /// which nothing has been sent to): it starts without asking and says so in `task_info`,
    /// so the page can hold Send until the person turns the setting off.
    Unmet,
}

fn home() -> Option<PathBuf> {
    std::env::home_dir().filter(|home| home.is_absolute())
}

/// Blocking. Use [`resolve_bounded`] from async code.
pub fn resolve(raw: &str) -> Result<WorkFolder, FolderError> {
    resolve_in(raw, home().as_deref())
}

/// JavaScript's `\s` and `trim()` set (not Rust's: U+FEFF is in, U+0085 is out).
pub fn js_ws(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}'
}

/// A work folder as a chat file recorded it, kept only if it is clean: an absolute local path in this platform's
/// spelling (macOS and Linux: `/a/b`, only `/` separates, a backslash is an ordinary letter; Windows: `C:\a` or
/// `C:/a`), of at most [`MAX_FOLDER`] bytes, with no control or format character ([`spoofable`]), no surrounding
/// whitespace, no empty, `.` or `..` part (so no trailing separator) and not a root. Mirrored by `cleanFolder` in
/// `ui/src/chat/import-chat.ts`.
pub fn clean_folder(raw: &str) -> Option<String> {
    // Surrounding whitespace is part of a name that is hard to see: such a path is refused, never stored or prefilled.
    if raw.len() > MAX_FOLDER || spoofable(raw) || raw != raw.trim_matches(js_ws) {
        return None;
    }
    let rest = if cfg!(windows) {
        let bytes = raw.as_bytes();
        let drive = bytes.len() > 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/');
        drive.then(|| &raw[3..])?
    } else {
        raw.strip_prefix('/')
            .filter(|rest| !rest.starts_with('/'))?
    };
    let parts_ok = rest
        .split(if cfg!(windows) {
            &['/', '\\'][..]
        } else {
            &['/'][..]
        })
        .all(|part| !matches!(part, "" | "." | ".."));
    parts_ok.then(|| raw.to_owned())
}

/// The one rule for a folder that comes from a chat (Continue): its display form (`~/Work/shop`), or `None`.
/// Only an ordinary folder passes, all of: (a) the path is clean ([`clean_folder`]) and already canonical (no link
/// anywhere in it), (b) it is inside `home` and not `home`, (c) no part of it below `home` starts with a dot
/// (`~/.ssh`, `~/.config`), (d) it still exists as a folder and (e) `policy` accepts it. The desktop's
/// `continue_folder` (what the folder chip prefills) and a `create` that says `folder_from_chat` both call this.
pub fn ordinary_in(raw: &str, home: &Path, policy: &dyn Fn(&Path) -> bool) -> Option<String> {
    ordinary_display(raw, home, policy).ok()
}

/// Why a stored chat's folder cannot be prefilled. No paths are carried in the reason.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrdinaryFolderRefusal {
    OutsideHome,
    Unavailable,
}

/// Like [`ordinary_in`], with a distinct result for an existing canonical folder outside home.
pub fn ordinary_display(
    raw: &str,
    home: &Path,
    policy: &dyn Fn(&Path) -> bool,
) -> Result<String, OrdinaryFolderRefusal> {
    ordinary_target(raw, home, policy).map(|(_, display)| display)
}

/// [`ordinary_in`] as the canonical path that passed and its display form, all in canonical space: `home` is
/// canonicalized once, a spelling through the unresolved home (a symlinked `$HOME`) is rewritten to it, and what is
/// left must be canonical as it stands (no link below home).
fn ordinary_target(
    raw: &str,
    home: &Path,
    policy: &dyn Fn(&Path) -> bool,
) -> Result<(PathBuf, String), OrdinaryFolderRefusal> {
    use OrdinaryFolderRefusal::{OutsideHome, Unavailable};
    let text = clean_folder(raw).ok_or(Unavailable)?;
    let canon_home = std::fs::canonicalize(home).map_err(|_| Unavailable)?;
    let given = Path::new(&text);
    // A spelling through the home as it was given (a symlinked `$HOME`) is the same place as through its canonical form.
    let path = match given.strip_prefix(home) {
        Ok(rest) => canon_home.join(rest),
        Err(_) => given.to_path_buf(),
    };
    let canonical = std::fs::canonicalize(&path).map_err(|_| Unavailable)?;
    if canonical != path || !std::fs::metadata(&canonical).is_ok_and(|meta| meta.is_dir()) {
        return Err(Unavailable);
    }
    let rest = canonical
        .strip_prefix(&canon_home)
        .map_err(|_| OutsideHome)?;
    let below = rest
        .to_str()
        .filter(|below| !below.is_empty())
        .ok_or(Unavailable)?;
    if below.split('/').any(|part| part.starts_with('.')) || !policy(&canonical) {
        return Err(Unavailable);
    }
    let display = format!("~/{below}");
    Ok((canonical, display))
}

/// [`resolve`] for a folder that came from a chat: it must also be ordinary ([`ordinary_in`], with the policy of a
/// workspace-write task), else `NotOrdinary`. Blocking, like [`resolve`]. The folder is canonicalized once: the
/// `WorkFolder` is built from the very path that passed, never from the raw input a second time.
pub fn resolve_ordinary(raw: &str) -> Result<WorkFolder, FolderError> {
    resolve_ordinary_in(raw, home().as_deref(), &|folder| {
        permit(folder, Some(SandboxPreset::WorkspaceWrite)).is_ok()
    })
}

pub(crate) fn resolve_ordinary_in(
    raw: &str,
    home: Option<&Path>,
    policy: &dyn Fn(&Path) -> bool,
) -> Result<WorkFolder, FolderError> {
    let home = home.ok_or(FolderError::NotOrdinary)?;
    let expanded = expand(raw, Some(home)).map_err(|_| FolderError::NotOrdinary)?;
    let text = expanded.to_str().ok_or(FolderError::NotOrdinary)?;
    let (canonical, _) =
        ordinary_target(text, home, policy).map_err(|_| FolderError::NotOrdinary)?;
    finish(canonical, Some(home))
}

/// One slot of a check counter ([`CHECKS`] in production), released on drop (also when a
/// check panics).
struct CheckSlot(&'static AtomicUsize);

impl CheckSlot {
    fn take(counter: &'static AtomicUsize) -> Option<Self> {
        if counter.fetch_add(1, Ordering::AcqRel) >= MAX_CHECKS {
            counter.fetch_sub(1, Ordering::AcqRel);
            return None;
        }
        Some(Self(counter))
    }
}

impl Drop for CheckSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// `check` then [`permit`] for `sandbox` (the preset chela will get), on the blocking pool and
/// bounded by `timeout`, so neither the async runtime nor the caller can stall on a slow
/// filesystem.
pub async fn resolve_bounded(
    raw: String,
    sandbox: Option<SandboxPreset>,
    timeout: Duration,
    check: fn(&str) -> Result<WorkFolder, FolderError>,
) -> Result<WorkFolder, FolderError> {
    bounded(&CHECKS, raw, sandbox, timeout, check).await
}

async fn bounded(
    counter: &'static AtomicUsize,
    raw: String,
    sandbox: Option<SandboxPreset>,
    timeout: Duration,
    check: fn(&str) -> Result<WorkFolder, FolderError>,
) -> Result<WorkFolder, FolderError> {
    let Some(slot) = CheckSlot::take(counter) else {
        return Err(FolderError::Busy);
    };
    let task = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let folder = check(&raw)?;
        permit(folder.path(), sandbox)?;
        Ok(folder)
    });
    match tokio::time::timeout(timeout, task).await {
        Ok(Ok(result)) => result,
        // A panicked check or an elapsed timeout: the folder could not be checked.
        Ok(Err(_)) | Err(_) => Err(FolderError::Unavailable),
    }
}

/// Unicode general category Cf (format characters: bidi controls, zero-width characters, BOM,
/// tags, ...), Unicode 16.
fn format_char(c: char) -> bool {
    matches!(c,
        '\u{00AD}'
        | '\u{0600}'..='\u{0605}'
        | '\u{061C}'
        | '\u{06DD}'
        | '\u{070F}'
        | '\u{0890}'..='\u{0891}'
        | '\u{08E2}'
        | '\u{180E}'
        | '\u{200B}'..='\u{200F}'
        | '\u{202A}'..='\u{202E}'
        | '\u{2060}'..='\u{2064}'
        | '\u{2066}'..='\u{206F}'
        | '\u{FEFF}'
        | '\u{FFF9}'..='\u{FFFB}'
        | '\u{110BD}'
        | '\u{110CD}'
        | '\u{13430}'..='\u{1343F}'
        | '\u{1BCA0}'..='\u{1BCA3}'
        | '\u{1D173}'..='\u{1D17A}'
        | '\u{E0001}'
        | '\u{E0020}'..='\u{E007F}')
}

/// Text a user could be misled by on screen: control characters and every Unicode format
/// character (bidi controls, zero-width characters, BOM, ...). The desktop host applies the same
/// rule to saved recent folders, and the snapshot check to every recent it sends.
pub fn spoofable(text: &str) -> bool {
    text.chars().any(|c| c.is_control() || format_char(c))
}

fn expand(raw: &str, home: Option<&Path>) -> Result<PathBuf, FolderError> {
    if raw == "~" {
        return home.map(Path::to_owned).ok_or(FolderError::NotAllowed);
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return home.map(|h| h.join(rest)).ok_or(FolderError::NotAllowed);
    }
    if raw.starts_with('~') {
        return Err(FolderError::NotAllowed); // `~user` is not expanded
    }
    Ok(PathBuf::from(raw))
}

fn absolute_local(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        matches!(path.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
    }
    #[cfg(not(windows))]
    {
        !path.as_os_str().as_encoded_bytes().starts_with(b"//")
    }
}

fn unverbatim(path: &str) -> &str {
    if cfg!(windows) {
        path.strip_prefix(r"\\?\").unwrap_or(path)
    } else {
        path
    }
}

/// `path` with `home` shown as `~` / `~/rest`. Both are expected canonical.
fn abbreviate(path: &Path, home: Option<&Path>) -> String {
    if let Some(home) = home
        && let Ok(rest) = path.strip_prefix(home)
    {
        let parts: Vec<_> = rest
            .components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect();
        return if parts.is_empty() {
            "~".into()
        } else {
            format!("~/{}", parts.join("/"))
        };
    }
    unverbatim(&path.to_string_lossy()).to_owned()
}

pub(crate) fn resolve_in(raw: &str, home: Option<&Path>) -> Result<WorkFolder, FolderError> {
    if raw.is_empty() || raw.len() > MAX_FOLDER || spoofable(raw) {
        return Err(FolderError::NotAllowed);
    }
    let path = expand(raw, home)?;
    if !absolute_local(&path) {
        return Err(FolderError::NotAllowed);
    }
    let canonical = std::fs::canonicalize(&path).map_err(|e| match e.kind() {
        ErrorKind::NotFound => FolderError::Missing,
        // A file used as a parent (`file/x`) is a missing folder, not a privacy problem.
        ErrorKind::NotADirectory => FolderError::Missing,
        _ => FolderError::Unavailable,
    })?;
    finish(canonical, home)
}

/// What both resolvers do with a canonical path: it must be a readable folder and fit the limits; it becomes the
/// `WorkFolder` as it stands (no second resolution of any input).
fn finish(canonical: PathBuf, home: Option<&Path>) -> Result<WorkFolder, FolderError> {
    match std::fs::metadata(&canonical) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Err(FolderError::NotAFolder),
        Err(_) => return Err(FolderError::Unavailable),
    }
    let Some(text) = canonical.to_str() else {
        return Err(FolderError::NotAllowed);
    };
    // Again on the canonical form: a Windows junction can resolve to a UNC share.
    if !absolute_local(&canonical)
        || canonical.parent().is_none()
        || text.len() > MAX_FOLDER
        || spoofable(text)
    {
        return Err(FolderError::NotAllowed);
    }
    // Also where macOS asks for Files and Folders access, at a predictable moment.
    if std::fs::read_dir(&canonical).is_err() {
        return Err(FolderError::Unavailable);
    }
    let home = home.and_then(|h| std::fs::canonicalize(h).ok());
    let display = abbreviate(&canonical, home.as_deref());
    Ok(WorkFolder {
        path: canonical,
        display,
    })
}

/// Whether a task with `sandbox` (the preset chela will get; `None` = no preset, which does not
/// confine chela's writes either) may work in the canonical `folder`. Read-only may use any
/// folder; every other start refuses the home folder, its ancestors and system locations with
/// `folder_not_allowed`. Blocking (canonicalizes the home folder).
pub fn permit(folder: &Path, sandbox: Option<SandboxPreset>) -> Result<(), FolderError> {
    policy(folder, sandbox)?;
    exclusive(folder)
}

/// The location part of [`permit`] only (home, its ancestors, system locations), for a folder
/// that does not exist yet (desktop setup checks [`exclusive`] on its parent instead).
pub fn policy(folder: &Path, sandbox: Option<SandboxPreset>) -> Result<(), FolderError> {
    let home = home().and_then(|h| std::fs::canonicalize(h).ok());
    permit_in(folder, sandbox, home.as_deref())
}

/// A launch folder (`--cwd`, the desktop's configured folder, [`crate::wire::start`]) checked
/// like a chosen one: its canonical form, or the fixed refusal text. Blocking. Unix only (#196).
#[cfg(unix)]
pub fn check_launch(
    folder: &Path,
    sandbox: Option<SandboxPreset>,
) -> Result<PathBuf, &'static str> {
    let canonical = std::fs::canonicalize(folder).map_err(|_| LAUNCH_FOLDER_UNAVAILABLE)?;
    match permit(&canonical, sandbox) {
        Ok(()) => Ok(canonical),
        Err(FolderError::Shared) => Err(LAUNCH_FOLDER_SHARED),
        Err(FolderError::NotAllowed) => Err(LAUNCH_FOLDER_REFUSED),
        Err(_) => Err(LAUNCH_FOLDER_UNAVAILABLE),
    }
}

/// The identity (`st_dev`, `st_ino`) of a pinned work folder: chela's spawn checks that the
/// directory it entered is this one before chela runs (#196).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DirId {
    pub dev: u64,
    pub ino: u64,
}

/// A checked canonical work folder and, on unix, the directory itself: held open (the verified
/// `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC` handle) with the identity it had when it was checked.
/// Only [`pin`] makes one, so chela can only be spawned in a pinned folder; the spawn enters the
/// held directory (`fchdir`), never the path again. The handle closes when the last clone drops
/// and at chela's `exec` (close-on-exec), so chela never inherits it.
#[derive(Clone, Debug)]
pub struct Pinned {
    path: PathBuf,
    id: Option<DirId>,
    #[cfg(unix)]
    dir: Option<std::sync::Arc<std::os::fd::OwnedFd>>,
}

impl PartialEq for Pinned {
    fn eq(&self, other: &Self) -> bool {
        self.path == other.path && self.id == other.id
    }
}

impl Eq for Pinned {}

impl Pinned {
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// `None` on Windows (existing behaviour: no identity check).
    pub fn id(&self) -> Option<DirId> {
        self.id
    }

    /// The same pin with an identity no directory has (tests of the spawn's identity check).
    #[cfg(all(test, unix))]
    pub(crate) fn with_other_identity(mut self) -> Self {
        self.id = self.id.map(|id| DirId {
            dev: id.dev,
            ino: id.ino.wrapping_add(1 << 40),
        });
        self
    }

    /// The held, verified directory handle (unix; `None` elsewhere).
    #[cfg(unix)]
    pub(crate) fn dir(&self) -> Option<std::sync::Arc<std::os::fd::OwnedFd>> {
        self.dir.clone()
    }
}

/// Right before chela is spawned in the validated canonical `folder`: opens it (refusing a
/// symlink as its last component), records the opened directory's identity, and requires that
/// the opened directory's own path is still exactly `folder` and that it still passes
/// [`exclusive`]. The handle stays open in the [`Pinned`]: the spawn enters that very directory
/// with `fchdir` and still refuses to run chela unless `.` has the recorded identity
/// (`wire::prepare`), so chela starts in the checked directory (verified by device and inode)
/// on every kind of volume. `Err`: the caller refuses with [`FOLDER_CHANGED`]. Blocking.
///
/// The ownership walk ([`exclusive`]) stays path-based on purpose: it is defence in depth for
/// what chela itself later resolves by name, not part of the pin.
///
/// Windows keeps the existing behaviour: no identity, no check.
pub fn pin(folder: &Path) -> Result<Pinned, FolderError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let dir = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(folder)
            .map_err(|_| FolderError::Unavailable)?;
        let meta = dir.metadata().map_err(|_| FolderError::Unavailable)?;
        if !meta.is_dir() || opened_path(&dir).as_deref() != Some(folder) {
            return Err(FolderError::Unavailable);
        }
        exclusive(folder)?;
        Ok(Pinned {
            path: folder.to_owned(),
            id: Some(DirId {
                dev: meta.dev(),
                ino: meta.ino(),
            }),
            // std opens with O_CLOEXEC on unix.
            dir: Some(std::sync::Arc::new(std::os::fd::OwnedFd::from(dir))),
        })
    }
    #[cfg(not(unix))]
    {
        Ok(Pinned {
            path: folder.to_owned(),
            id: None,
        })
    }
}

/// The path of the directory `dir` holds open, as the kernel knows it now (not a re-resolved
/// name).
#[cfg(target_os = "macos")]
fn opened_path(dir: &std::fs::File) -> Option<PathBuf> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStrExt};
    let mut buf = [0u8; libc::PATH_MAX as usize];
    // SAFETY: F_GETPATH writes at most MAXPATHLEN (= PATH_MAX) bytes, NUL included, into `buf`.
    let rc = unsafe { libc::fcntl(dir.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) };
    if rc == -1 {
        return None;
    }
    let len = buf.iter().position(|&b| b == 0)?;
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(&buf[..len])))
}

#[cfg(target_os = "linux")]
fn opened_path(dir: &std::fs::File) -> Option<PathBuf> {
    use std::os::fd::AsRawFd;
    std::fs::read_link(format!("/proc/self/fd/{}", dir.as_raw_fd())).ok()
}

/// Other unix systems: no portable way to ask for the open directory's path; refused.
#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn opened_path(_dir: &std::fs::File) -> Option<PathBuf> {
    None // refuses: only macOS and Linux are supported hosts
}

#[cfg(unix)]
/// Owner and permission bits of one directory on the path, as [`exclusive`] reads them.
#[derive(Clone, Copy, Debug)]
struct Entry {
    uid: u32,
    mode: u32,
}

#[cfg(unix)]
const GROUP_OR_OTHER_WRITE: u32 = 0o022;
#[cfg(unix)]
const STICKY: u32 = 0o1000;

#[cfg(unix)]
/// Whether no account other than `me` (and root) can replace `dir`'s entry `child` (the next
/// directory toward the work folder; `None` when `dir` is the work folder itself) or anything
/// inside `dir`. A sticky directory that others can write (`/tmp`, `/Users/Shared`) is allowed
/// only above the work folder, and only when its `child` belongs to `me` and is closed to
/// others: then no other account can rename, remove or replace that child.
fn safe_entry(dir: Entry, child: Option<Entry>, me: u32) -> bool {
    if dir.uid != me && dir.uid != 0 {
        return false;
    }
    if dir.mode & GROUP_OR_OTHER_WRITE == 0 {
        return true;
    }
    dir.mode & STICKY != 0
        && child.is_some_and(|c| c.uid == me && c.mode & GROUP_OR_OTHER_WRITE == 0)
}

#[cfg(unix)]
mod ids {
    unsafe extern "C" {
        /// POSIX `geteuid(2)`: always succeeds, no arguments, no memory access.
        pub safe fn geteuid() -> u32;
    }
}

/// Refuses (`folder_shared`) a canonical folder that another account could swap for a symlink,
/// or change, between the bridge's check and chela's own use of the path (#196): the folder and
/// every folder above it up to `/` must belong to the user or root and be closed to group and
/// other writes, except a sticky folder above it (see [`safe_entry`]). Group-writable folders
/// are refused even when the group holds only the user: the bridge cannot prove that. Mode bits
/// only: an access control list that grants another account write access is not read. Blocking.
///
/// Windows keeps the existing behaviour (no ownership rule): its folders are protected by ACLs
/// the bridge does not evaluate, and only the location [`policy`] applies.
pub fn exclusive(folder: &Path) -> Result<(), FolderError> {
    #[cfg(unix)]
    {
        exclusive_for(folder, ids::geteuid())
    }
    #[cfg(not(unix))]
    {
        let _ = folder;
        Ok(())
    }
}

#[cfg(unix)]
fn exclusive_for(folder: &Path, me: u32) -> Result<(), FolderError> {
    use std::os::unix::fs::MetadataExt;
    if !folder.is_absolute() {
        return Err(FolderError::NotAllowed);
    }
    let mut child = None;
    for dir in folder.ancestors() {
        let meta = std::fs::symlink_metadata(dir).map_err(|_| FolderError::Unavailable)?;
        // A canonical path holds no symlinks; one now means the path changed under us.
        if !meta.file_type().is_dir() {
            return Err(FolderError::Shared);
        }
        let entry = Entry {
            uid: meta.uid(),
            mode: meta.mode(),
        };
        if !safe_entry(entry, child, me) {
            return Err(FolderError::Shared);
        }
        child = Some(entry);
    }
    Ok(())
}

fn permit_in(
    folder: &Path,
    sandbox: Option<SandboxPreset>,
    home: Option<&Path>,
) -> Result<(), FolderError> {
    if sandbox == Some(SandboxPreset::ReadOnly) || !sensitive(folder, home) {
        Ok(())
    } else {
        Err(FolderError::NotAllowed)
    }
}

/// System locations refused with everything inside them, and ones refused only as themselves
/// (they hold ordinary user folders, temp space or mount points). Canonical spellings: on macOS
/// `/etc` and `/var` resolve into `/private`.
#[cfg(target_os = "macos")]
const SYSTEM: (&[&str], &[&str]) = (
    &[
        "/System",
        "/Library",
        "/Applications",
        "/usr",
        "/bin",
        "/sbin",
        "/etc",
        "/private/etc",
        "/cores",
        "/dev",
    ],
    &[
        "/private",
        "/private/var",
        "/var",
        "/opt",
        "/Volumes",
        "/Users",
    ],
);
#[cfg(all(unix, not(target_os = "macos")))]
const SYSTEM: (&[&str], &[&str]) = (
    &[
        "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/usr", "/etc", "/boot", "/dev",
        "/proc", "/sys", "/run",
    ],
    &["/var", "/opt", "/home", "/root", "/mnt", "/media", "/srv"],
);
/// Drive-relative, lower case: `C:\Windows` and `D:\Windows` alike.
#[cfg(windows)]
const SYSTEM: (&[&str], &[&str]) = (
    &[
        "windows",
        "program files",
        "program files (x86)",
        "programdata",
    ],
    &["users"],
);

/// Inside iCloud Drive (`~/Library/Mobile Documents/com~apple~CloudDocs/...`) or inside one
/// File Provider drive (`~/Library/CloudStorage/<provider>/...`: Google Drive, OneDrive,
/// Dropbox, ...). The drive roots themselves, `CloudStorage` and every other folder under
/// `~/Library` are not (macOS).
fn in_cloud_drive(folder: &Path, home: &Path) -> bool {
    let library = home.join("Library");
    let inside = |root: PathBuf, depth: usize| {
        folder
            .strip_prefix(&root)
            .is_ok_and(|rest| rest.components().count() >= depth)
    };
    inside(library.join("Mobile Documents/com~apple~CloudDocs"), 1)
        || inside(library.join("CloudStorage"), 2)
}

fn sensitive(folder: &Path, home: Option<&Path>) -> bool {
    if folder.parent().is_none() {
        return true;
    }
    if let Some(home) = home {
        // The home folder itself and every folder that contains it.
        if home.starts_with(folder) {
            return true;
        }
        // Login items, preferences and app data live here; only folders inside the user's
        // cloud drives are project folders.
        if cfg!(target_os = "macos")
            && folder.starts_with(home.join("Library"))
            && !in_cloud_drive(folder, home)
        {
            return true;
        }
    }
    let (subtrees, exact) = SYSTEM;
    #[cfg(windows)]
    {
        let text = unverbatim(&folder.to_string_lossy()).to_lowercase();
        let rest = text.get(3..).unwrap_or_default(); // after `C:\`
        subtrees
            .iter()
            .any(|s| rest == *s || rest.starts_with(&format!("{s}\\")))
            || exact.contains(&rest)
    }
    #[cfg(not(windows))]
    {
        subtrees.iter().any(|s| folder.starts_with(s))
            || exact.iter().any(|e| folder == Path::new(e))
    }
}

/// The display form of a folder the bridge was configured with (the launch folder), which is
/// not validated here: chela is still started with it as given. Canonicalized for display
/// only, falling back to the path as given.
pub fn display_for(path: &Path) -> String {
    display_in(path, home().as_deref())
}

fn display_in(path: &Path, home: Option<&Path>) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let home = home.map(|h| std::fs::canonicalize(h).unwrap_or_else(|_| h.to_owned()));
    abbreviate(&canonical, home.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn canon(path: &Path) -> PathBuf {
        fs::canonicalize(path).unwrap()
    }

    #[test]
    fn an_existing_folder_resolves_to_its_canonical_path() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("a b");
        fs::create_dir(&sub).unwrap();
        let folder = resolve_in(sub.to_str().unwrap(), None).unwrap();
        assert_eq!(folder.path(), canon(&sub));
        assert_eq!(folder.display(), canon(&sub).to_str().unwrap());
        // A dotted spelling reaches the same canonical folder.
        let dotted = format!("{}/./../a b", sub.display());
        assert_eq!(resolve_in(&dotted, None).unwrap(), folder);
    }

    #[test]
    fn home_and_tilde_paths_expand_and_display_with_tilde() {
        let home = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join("a b/c")).unwrap();
        let h = Some(home.path());
        // `~` resolves, but only a read-only task may then work there (see `permit_*` tests).
        let at_home = resolve_in("~", h).unwrap();
        assert_eq!(at_home.path(), canon(home.path()));
        assert_eq!(at_home.display(), "~");
        let home_canon = canon(home.path());
        assert_eq!(
            permit_in(
                at_home.path(),
                Some(SandboxPreset::WorkspaceWrite),
                Some(&home_canon)
            ),
            Err(FolderError::NotAllowed)
        );
        let nested = resolve_in("~/a b/c", h).unwrap();
        assert_eq!(nested.path(), canon(&home.path().join("a b/c")));
        assert_eq!(nested.display(), "~/a b/c");
        // An absolute spelling of a home folder also displays with `~`.
        let absolute = resolve_in(home.path().join("a b").to_str().unwrap(), h).unwrap();
        assert_eq!(absolute.display(), "~/a b");
        // Without a home, `~` cannot be expanded.
        assert_eq!(resolve_in("~", None), Err(FolderError::NotAllowed));
        assert_eq!(resolve_in("~/a b", None), Err(FolderError::NotAllowed));
    }

    #[test]
    fn a_folder_outside_home_displays_unchanged() {
        let home = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let folder = resolve_in(other.path().to_str().unwrap(), Some(home.path())).unwrap();
        assert_eq!(folder.display(), canon(other.path()).to_str().unwrap());
    }

    #[test]
    fn syntax_rules_reject_with_not_allowed() {
        let home = tempfile::tempdir().unwrap();
        let h = Some(home.path());
        let long = format!("/{}", "a".repeat(MAX_FOLDER));
        assert_eq!(long.len(), MAX_FOLDER + 1);
        for bad in [
            "",
            "relative/path",
            "./here",
            "~user",
            "~user/x",
            "/tmp/a\nb",
            "/tmp/a\0b",
            "/tmp/\u{1b}[31m",
            "/tmp/\u{202E}gpj",
            "/tmp/\u{2066}x",
            "/tmp/a\u{200B}b",
            "/tmp/\u{200F}x",
            "/tmp/\u{061C}x",
            "/tmp/\u{FEFF}x",
            "/tmp/\u{00AD}x",
            "/tmp/\u{E0041}x",
            "/tmp/\u{0085}x",
            long.as_str(),
        ] {
            assert_eq!(resolve_in(bad, h), Err(FolderError::NotAllowed), "{bad:?}");
        }
        #[cfg(unix)]
        assert_eq!(resolve_in("//tmp", h), Err(FolderError::NotAllowed));
    }

    #[test]
    fn filesystem_root_is_not_allowed() {
        #[cfg(unix)]
        for root in ["/", "/.", "/.."] {
            assert_eq!(
                resolve_in(root, None),
                Err(FolderError::NotAllowed),
                "{root}"
            );
        }
    }

    #[test]
    fn missing_paths_and_files_have_their_own_codes() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope");
        assert_eq!(
            resolve_in(missing.to_str().unwrap(), None),
            Err(FolderError::Missing)
        );
        let file = dir.path().join("f.txt");
        fs::write(&file, "x").unwrap();
        assert_eq!(
            resolve_in(file.to_str().unwrap(), None),
            Err(FolderError::NotAFolder)
        );
        let under_file = file.join("x");
        assert_eq!(
            resolve_in(under_file.to_str().unwrap(), None),
            Err(FolderError::Missing)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_resolves_to_its_target_for_spawn_and_display() {
        let home = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let link = home.path().join("proj");
        std::os::unix::fs::symlink(target.path(), &link).unwrap();
        let folder = resolve_in("~/proj", Some(home.path())).unwrap();
        assert_eq!(folder.path(), canon(target.path()));
        assert_eq!(folder.display(), canon(target.path()).to_str().unwrap());
        // A symlink to a file is a file.
        let file = target.path().join("f");
        fs::write(&file, "x").unwrap();
        std::os::unix::fs::symlink(&file, home.path().join("f")).unwrap();
        assert_eq!(
            resolve_in("~/f", Some(home.path())),
            Err(FolderError::NotAFolder)
        );
        // A dangling symlink is missing.
        std::os::unix::fs::symlink(home.path().join("gone"), home.path().join("d")).unwrap();
        assert_eq!(
            resolve_in("~/d", Some(home.path())),
            Err(FolderError::Missing)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_canonical_target_with_control_characters_is_not_allowed() {
        let home = tempfile::tempdir().unwrap();
        let odd = home.path().join("odd\nname");
        fs::create_dir(&odd).unwrap();
        std::os::unix::fs::symlink(&odd, home.path().join("ok")).unwrap();
        assert_eq!(
            resolve_in("~/ok", Some(home.path())),
            Err(FolderError::NotAllowed)
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_folder_is_unavailable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let locked = dir.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::read_dir(&locked).is_ok() {
            // Running as root: permissions do not apply, nothing to check.
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
            return;
        }
        let result = resolve_in(locked.to_str().unwrap(), None);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(result, Err(FolderError::Unavailable));
    }

    #[test]
    fn codes_are_the_fixed_wire_spellings() {
        assert_eq!(FolderError::Missing.as_code(), "folder_missing");
        assert_eq!(FolderError::NotAFolder.as_code(), "folder_not_a_folder");
        assert_eq!(FolderError::NotAllowed.as_code(), "folder_not_allowed");
        assert_eq!(FolderError::Unavailable.as_code(), "folder_unavailable");
        assert_eq!(FolderError::Busy.as_code(), "folder_busy");
        assert_eq!(FolderError::Shared.as_code(), "folder_shared");
        assert_eq!(FolderError::NotOrdinary.as_code(), "folder_not_ordinary");
    }

    #[test]
    fn the_folder_that_passed_is_the_folder_used_even_if_it_is_swapped_in_between() {
        let home = tempfile::tempdir().unwrap();
        let home_path = canon(home.path());
        let shop = home_path.join("Work/shop");
        fs::create_dir_all(&shop).unwrap();
        let moved = home_path.join("Work/.shop-moved");
        // The policy runs after the path was canonicalized and checked: swap the folder for a link there.
        let swap = |_: &Path| {
            fs::rename(&shop, &moved).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&moved, &shop).unwrap();
            true
        };
        let folder = resolve_ordinary_in("~/Work/shop", Some(&home_path), &swap).unwrap();
        // Built from the path that passed, not from the raw input resolved a second time (that would be `.shop-moved`).
        assert_eq!(folder.path(), shop);
        assert_eq!(folder.display(), "~/Work/shop");
    }

    #[cfg(unix)]
    #[test]
    fn a_home_reached_through_a_symlink_still_accepts_its_ordinary_folders() {
        let base = tempfile::tempdir().unwrap();
        let base_path = canon(base.path());
        let real = base_path.join("real-home");
        fs::create_dir_all(real.join("Work/shop")).unwrap();
        fs::create_dir_all(real.join(".ssh")).unwrap();
        let linked = base_path.join("linked-home");
        std::os::unix::fs::symlink(&real, &linked).unwrap();
        let allow = |_: &Path| true;
        // As the host stores it (through either spelling of home) and as a create names it (`~/..`).
        // (A spelling through a link that is not the home as given is a link in the path, and is refused.)
        let cases = [
            (real.join("Work/shop"), &linked),
            (real.join("Work/shop"), &real),
            (linked.join("Work/shop"), &linked),
        ];
        for (raw, home) in cases {
            assert_eq!(
                ordinary_in(raw.to_str().unwrap(), home, &allow).as_deref(),
                Some("~/Work/shop"),
                "{raw:?} under {home:?}"
            );
        }
        assert_eq!(
            ordinary_in(linked.join("Work/shop").to_str().unwrap(), &real, &allow),
            None
        );
        let folder = resolve_ordinary_in("~/Work/shop", Some(&linked), &allow).unwrap();
        assert_eq!(folder.path(), real.join("Work/shop"));
        assert_eq!(folder.display(), "~/Work/shop");
        // Still refused: a dot folder, home itself, a link below home.
        assert_eq!(
            resolve_ordinary_in("~/.ssh", Some(&linked), &allow),
            Err(FolderError::NotOrdinary)
        );
        assert_eq!(
            resolve_ordinary_in("~", Some(&linked), &allow),
            Err(FolderError::NotOrdinary)
        );
        std::os::unix::fs::symlink(real.join("Work/shop"), real.join("link")).unwrap();
        assert_eq!(
            resolve_ordinary_in("~/link", Some(&linked), &allow),
            Err(FolderError::NotOrdinary)
        );
    }

    #[cfg(unix)]
    #[test]
    fn existing_canonical_folders_outside_home_are_distinguished_from_unavailable_paths() {
        use OrdinaryFolderRefusal::{OutsideHome, Unavailable};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let home = root.join("home");
        let outside = root.join("home-other");
        let missing = root.join("missing");
        let file = root.join("file");
        std::fs::create_dir(&home).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(&file, b"not a folder").unwrap();
        let policy = |_: &Path| -> bool {
            panic!("the policy must not be called for an unprefillable path")
        };
        assert_eq!(
            ordinary_display(outside.to_str().unwrap(), &home, &policy),
            Err(OutsideHome)
        );
        for path in [missing, file, home.clone()] {
            assert_eq!(
                ordinary_display(path.to_str().unwrap(), &home, &policy),
                Err(Unavailable)
            );
        }
    }

    #[test]
    fn a_folder_from_a_chat_must_be_ordinary_and_the_flag_less_check_is_not_touched() {
        let home = tempfile::tempdir().unwrap();
        let home_path = canon(home.path());
        let shop = home_path.join("Work/shop");
        fs::create_dir_all(&shop).unwrap();
        fs::create_dir_all(home_path.join(".ssh")).unwrap();
        fs::write(home_path.join("file"), b"x").unwrap();
        let outside = tempfile::tempdir().unwrap();
        let allow = |_: &Path| true;
        let deny = |_: &Path| false;
        let check = |raw: &str, policy: &dyn Fn(&Path) -> bool| {
            resolve_ordinary_in(raw, Some(&home_path), policy)
        };
        // An ordinary folder (display form or absolute) is accepted and resolves like the normal check.
        let ok = check("~/Work/shop", &allow).unwrap();
        assert_eq!(ok, resolve_in("~/Work/shop", Some(&home_path)).unwrap());
        assert_eq!(check(shop.to_str().unwrap(), &allow).unwrap(), ok);
        // Not ordinary: refused with the one code, though the normal check would take most of them.
        let not_ordinary = [
            "~".to_owned(),
            "~/.ssh".to_owned(),
            "~/Work/missing".to_owned(),
            "~/file".to_owned(),
            outside.path().to_str().unwrap().to_owned(),
            format!("{}/Work/../Work/shop", home_path.display()),
        ];
        for raw in &not_ordinary {
            assert_eq!(check(raw, &allow), Err(FolderError::NotOrdinary), "{raw}");
        }
        assert!(resolve_in("~/.ssh", Some(&home_path)).is_ok());
        // The policy (the folder rules of a workspace-write task) is part of the check.
        assert_eq!(check("~/Work/shop", &deny), Err(FolderError::NotOrdinary));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&shop, home_path.join("link")).unwrap();
            assert_eq!(check("~/link", &allow), Err(FolderError::NotOrdinary));
            assert!(resolve_in("~/link", Some(&home_path)).is_ok());
        }
        // No home folder known: nothing can be ordinary.
        assert_eq!(
            resolve_ordinary_in("/a", None, &allow),
            Err(FolderError::NotOrdinary)
        );
    }

    #[test]
    fn launch_folder_display_is_canonical_with_tilde_and_falls_back_to_the_given_path() {
        let home = tempfile::tempdir().unwrap();
        fs::create_dir(home.path().join("w")).unwrap();
        assert_eq!(
            display_in(&home.path().join("w/../w"), Some(home.path())),
            "~/w"
        );
        assert_eq!(display_in(home.path(), Some(home.path())), "~");
        let gone = home.path().join("gone");
        assert_eq!(display_in(&gone, None), gone.to_string_lossy());
    }

    const WRITE: Option<SandboxPreset> = Some(SandboxPreset::WorkspaceWrite);
    const FULL: Option<SandboxPreset> = Some(SandboxPreset::DangerFullAccess);
    const READ: Option<SandboxPreset> = Some(SandboxPreset::ReadOnly);

    #[test]
    fn permit_refuses_home_and_its_ancestors_unless_read_only() {
        let home = Path::new("/Users/someone");
        for refused in ["/Users/someone", "/Users", "/"] {
            for sandbox in [WRITE, FULL, None] {
                assert_eq!(
                    permit_in(Path::new(refused), sandbox, Some(home)),
                    Err(FolderError::NotAllowed),
                    "{refused} {sandbox:?}"
                );
            }
            assert_eq!(permit_in(Path::new(refused), READ, Some(home)), Ok(()));
        }
        for fine in ["/Users/someone/project", "/Users/someone/Documents/shop"] {
            for sandbox in [WRITE, FULL, None, READ] {
                assert_eq!(
                    permit_in(Path::new(fine), sandbox, Some(home)),
                    Ok(()),
                    "{fine}"
                );
            }
        }
        // A sibling that merely shares a prefix is not an ancestor.
        assert_eq!(
            permit_in(Path::new("/Users/some"), WRITE, Some(home)),
            Ok(())
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn permit_refuses_macos_system_locations_unless_read_only() {
        let home = Path::new("/Users/someone");
        for refused in [
            "/System",
            "/System/Library",
            "/Library",
            "/Library/LaunchDaemons",
            "/Applications",
            "/Applications/X.app",
            "/usr",
            "/usr/local/bin",
            "/bin",
            "/sbin",
            "/private/etc",
            "/private",
            "/private/var",
            "/opt",
            "/Volumes",
            "/Users/someone/Library",
            "/Users/someone/Library/LaunchAgents",
            // Only folders inside a cloud drive are allowed under ~/Library.
            "/Users/someone/Library/Mobile Documents",
            "/Users/someone/Library/Mobile Documents/com~apple~CloudDocs",
            "/Users/someone/Library/Mobile Documents/iCloud~com~apple~Pages",
            "/Users/someone/Library/Mobile Documents/iCloud~com~apple~Pages/Documents",
            "/Users/someone/Library/CloudStorage",
            "/Users/someone/Library/CloudStorage/GoogleDrive-a@b.c",
            "/Users/someone/Library/CloudStorageX/p/q",
            "/Users/someone/Library/Mobile Documents/com~apple~CloudDocsX/p",
        ] {
            assert_eq!(
                permit_in(Path::new(refused), WRITE, Some(home)),
                Err(FolderError::NotAllowed),
                "{refused}"
            );
            assert_eq!(
                permit_in(Path::new(refused), READ, Some(home)),
                Ok(()),
                "{refused}"
            );
        }
        // Temp space, mounted volumes and folders inside cloud drives stay usable.
        for fine in [
            "/Users/someone/Library/Mobile Documents/com~apple~CloudDocs/proj",
            "/Users/someone/Library/Mobile Documents/com~apple~CloudDocs/a/b",
            "/Users/someone/Library/CloudStorage/GoogleDrive-a@b.c/My Drive",
            "/Users/someone/Library/CloudStorage/OneDrive-Personal/p/q",
            "/Users/someone/Library/CloudStorage/Dropbox/proj",
            "/private/tmp/x",
            "/private/var/folders/ab/T/x",
            "/Volumes/Disk/proj",
            "/opt/proj",
        ] {
            assert_eq!(
                permit_in(Path::new(fine), WRITE, Some(home)),
                Ok(()),
                "{fine}"
            );
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn permit_refuses_linux_system_locations_unless_read_only() {
        let home = Path::new("/home/someone");
        for refused in [
            "/etc",
            "/etc/cron.d",
            "/usr",
            "/usr/local",
            "/bin",
            "/boot",
            "/proc",
            "/var",
            "/opt",
            "/home",
            "/root",
        ] {
            assert_eq!(
                permit_in(Path::new(refused), WRITE, Some(home)),
                Err(FolderError::NotAllowed),
                "{refused}"
            );
            assert_eq!(
                permit_in(Path::new(refused), READ, Some(home)),
                Ok(()),
                "{refused}"
            );
        }
        for fine in ["/tmp/x", "/var/tmp/x", "/home/someone/p", "/mnt/disk/p"] {
            assert_eq!(
                permit_in(Path::new(fine), WRITE, Some(home)),
                Ok(()),
                "{fine}"
            );
        }
    }

    #[cfg(unix)]
    fn chmod(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[cfg(unix)]
    fn me() -> u32 {
        ids::geteuid()
    }

    /// The ownership rule on its own, independent of any real filesystem (#196).
    #[cfg(unix)]
    #[test]
    fn the_ownership_rule_allows_only_the_user_root_and_closed_or_sticky_parents() {
        const ME: u32 = 501;
        const OTHER: u32 = 502;
        let e = |uid, mode| Entry { uid, mode };
        let mine = e(ME, 0o40755);
        // Closed folders of the user or root are fine, as the folder or above it.
        for dir in [e(ME, 0o40755), e(ME, 0o40700), e(0, 0o40755), e(0, 0o40555)] {
            assert!(safe_entry(dir, None, ME), "{dir:?}");
            assert!(safe_entry(dir, Some(mine), ME), "{dir:?}");
        }
        // Another owner, even closed: they could chmod it, or rename what it holds.
        assert!(!safe_entry(e(OTHER, 0o40755), None, ME));
        assert!(!safe_entry(e(OTHER, 0o40755), Some(mine), ME));
        // Group- or world-writable, not sticky: refused at every level, whoever owns it.
        for mode in [0o40775, 0o40757, 0o40777, 0o40770, 0o40720, 0o40702] {
            for uid in [ME, 0] {
                assert!(!safe_entry(e(uid, mode), None, ME), "{mode:o}");
                assert!(!safe_entry(e(uid, mode), Some(mine), ME), "{mode:o}");
            }
        }
        // A sticky shared parent (`/tmp`): only above the folder, only over the user's own
        // closed child.
        let tmp = e(0, 0o41777);
        assert!(safe_entry(tmp, Some(e(ME, 0o40700)), ME));
        assert!(safe_entry(tmp, Some(e(ME, 0o40755)), ME));
        assert!(
            !safe_entry(tmp, None, ME),
            "the work folder itself is shared"
        );
        assert!(!safe_entry(tmp, Some(e(OTHER, 0o40700)), ME));
        assert!(
            !safe_entry(tmp, Some(e(0, 0o40755)), ME),
            "the next entry must be the user's"
        );
        assert!(!safe_entry(tmp, Some(e(ME, 0o40775)), ME));
        assert!(!safe_entry(tmp, Some(e(ME, 0o40777)), ME));
        // A sticky folder of another account is still another account's.
        assert!(!safe_entry(e(OTHER, 0o41777), Some(e(ME, 0o40700)), ME));
        // Root running the bridge: its own folders are fine.
        assert!(safe_entry(e(0, 0o40755), None, 0));
    }

    /// Real folders: a temp dir (under `$TMPDIR` on macOS, sticky `/tmp` on Linux) and closed
    /// folders inside it pass; opening the folder or a parent to others refuses it (#196).
    #[cfg(unix)]
    #[test]
    fn exclusive_refuses_folders_others_can_write_and_allows_closed_ones() {
        let dir = tempfile::tempdir().unwrap();
        let base = canon(dir.path());
        assert_eq!(exclusive(&base), Ok(()), "the temp dir itself");
        // A project folder a few levels down, made like `~/Documents/x` (0755).
        let project = base.join("Documents/x");
        fs::create_dir_all(&project).unwrap();
        chmod(&base.join("Documents"), 0o755);
        chmod(&project, 0o755);
        assert_eq!(exclusive(&project), Ok(()));
        for mode in [0o777, 0o775, 0o757, 0o770] {
            chmod(&project, mode);
            assert_eq!(exclusive(&project), Err(FolderError::Shared), "{mode:o}");
        }
        chmod(&project, 0o755);
        // An open parent: anyone could rename `x` away and put a symlink in its place.
        chmod(&base.join("Documents"), 0o777);
        assert_eq!(exclusive(&project), Err(FolderError::Shared));
        // A sticky shared parent over the user's own closed folder is fine (`/tmp/x`) ...
        chmod(&base.join("Documents"), 0o1777);
        assert_eq!(exclusive(&project), Ok(()));
        // ... but not when the folder itself is open, or is the shared one.
        chmod(&project, 0o777);
        assert_eq!(exclusive(&project), Err(FolderError::Shared));
        chmod(&project, 0o755);
        assert_eq!(exclusive(&base.join("Documents")), Err(FolderError::Shared));
        chmod(&base.join("Documents"), 0o755);
        // A missing folder cannot be checked.
        assert_eq!(exclusive(&base.join("gone")), Err(FolderError::Unavailable));
        // A symlink on the path (a canonical path has none) is refused.
        let link = base.join("link");
        std::os::unix::fs::symlink(&project, &link).unwrap();
        assert_eq!(exclusive(&link), Err(FolderError::Shared));
    }

    /// A folder owned by another account is refused even when nobody else can write it.
    #[cfg(unix)]
    #[test]
    fn exclusive_refuses_a_folder_another_account_owns() {
        let dir = tempfile::tempdir().unwrap();
        let project = canon(dir.path()).join("p");
        fs::create_dir(&project).unwrap();
        chmod(&project, 0o755);
        if me() == 0 {
            // As root (the Linux container): hand the folder to `nobody`.
            std::os::unix::fs::chown(&project, Some(65534), None).unwrap();
            assert_eq!(exclusive(&project), Err(FolderError::Shared));
        } else {
            // Not root: the same folder, seen by another account, is not theirs alone.
            assert_eq!(exclusive_for(&project, me()), Ok(()));
            assert_eq!(exclusive_for(&project, me() + 1), Err(FolderError::Shared));
        }
    }

    /// The user's own folders pass: the home folder itself (owned by the user, closed) and the
    /// macOS temp folder `$TMPDIR` (`/var/folders/...`).
    #[cfg(unix)]
    #[test]
    fn the_home_folder_and_the_temp_folder_pass_the_ownership_rule() {
        if let Some(home) = home().and_then(|h| fs::canonicalize(h).ok()) {
            assert_eq!(exclusive(&home), Ok(()), "{home:?}");
        }
        let temp = canon(&std::env::temp_dir());
        // Linux `/tmp` is itself shared (sticky); only folders inside it qualify.
        if !cfg!(target_os = "linux") {
            assert_eq!(exclusive(&temp), Ok(()), "{temp:?}");
        }
    }

    /// The pin right before the spawn: a folder swapped for a symlink after it passed every
    /// check no longer opens as the checked directory and is refused (#196).
    #[cfg(unix)]
    #[test]
    fn a_folder_swapped_for_a_symlink_after_the_check_fails_the_pin() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let project = dir.path().join("p");
        fs::create_dir(&project).unwrap();
        let folder = resolve_in(project.to_str().unwrap(), None).unwrap();
        assert_eq!(permit(folder.path(), WRITE), Ok(()));
        let pinned = pin(folder.path()).unwrap();
        assert_eq!(pinned.path(), folder.path());
        let meta = fs::metadata(folder.path()).unwrap();
        assert_eq!(
            pinned.id(),
            Some(DirId {
                dev: meta.dev(),
                ino: meta.ino()
            })
        );
        fs::rename(&project, dir.path().join("moved")).unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), &project).unwrap();
        assert_eq!(pin(folder.path()), Err(FolderError::Unavailable));
        // Gone entirely: refused too.
        fs::remove_file(&project).unwrap();
        assert_eq!(pin(folder.path()), Err(FolderError::Unavailable));
        // A non-canonical spelling (through a symlinked parent) is not the opened path.
        let link = dir.path().join("l");
        std::os::unix::fs::symlink(dir.path().join("moved"), &link).unwrap();
        assert_eq!(pin(&link), Err(FolderError::Unavailable));
        // An open folder fails the ownership rule at pin time as well.
        let open = canon(dir.path()).join("moved");
        chmod(&open, 0o777);
        assert_eq!(pin(&open), Err(FolderError::Shared));
    }

    /// `permit` applies the ownership rule to every preset, read-only included.
    #[cfg(unix)]
    #[test]
    fn permit_refuses_a_shared_folder_for_every_preset() {
        let dir = tempfile::tempdir().unwrap();
        let project = canon(dir.path()).join("p");
        fs::create_dir(&project).unwrap();
        chmod(&project, 0o777);
        for sandbox in [WRITE, FULL, READ, None] {
            assert_eq!(
                permit(&project, sandbox),
                Err(FolderError::Shared),
                "{sandbox:?}"
            );
        }
        chmod(&project, 0o755);
        for sandbox in [WRITE, FULL, READ, None] {
            assert_eq!(permit(&project, sandbox), Ok(()), "{sandbox:?}");
        }
    }

    #[tokio::test]
    async fn the_bounded_check_applies_the_folder_policy() {
        // A real home is needed for `permit`; skip quietly if the environment has none.
        let Some(real_home) = home().and_then(|h| fs::canonicalize(h).ok()) else {
            return;
        };
        fn as_home(_: &str) -> Result<WorkFolder, FolderError> {
            let home = fs::canonicalize(home().unwrap()).unwrap();
            Ok(WorkFolder {
                display: "~".into(),
                path: home,
            })
        }
        let refused = resolve_bounded("~".into(), WRITE, CHECK_TIMEOUT, as_home).await;
        assert_eq!(refused, Err(FolderError::NotAllowed));
        let read = resolve_bounded("~".into(), READ, CHECK_TIMEOUT, as_home).await;
        assert_eq!(read.unwrap().path(), real_home);
    }

    #[tokio::test]
    async fn a_full_check_pool_is_busy_and_a_panicking_check_frees_its_slot() {
        // A private counter: the production pool is shared with every other test.
        static POOL: AtomicUsize = AtomicUsize::new(0);
        fn boom(_: &str) -> Result<WorkFolder, FolderError> {
            panic!("synthetic check panic")
        }
        // A leaked slot per panic would make the fifth call `folder_busy`.
        for _ in 0..(MAX_CHECKS * 3) {
            let r = bounded(&POOL, "/x".into(), WRITE, CHECK_TIMEOUT, boom).await;
            assert_eq!(r, Err(FolderError::Unavailable));
        }
        assert_eq!(POOL.load(Ordering::Acquire), 0);
        let slots: Vec<_> = (0..MAX_CHECKS)
            .map(|_| CheckSlot::take(&POOL).unwrap())
            .collect();
        assert!(CheckSlot::take(&POOL).is_none());
        assert_eq!(
            bounded(&POOL, "/x".into(), WRITE, CHECK_TIMEOUT, boom).await,
            Err(FolderError::Busy)
        );
        drop(slots);
        assert_eq!(POOL.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn the_bounded_check_times_out_as_unavailable() {
        static GATE: (std::sync::Mutex<bool>, std::sync::Condvar) =
            (std::sync::Mutex::new(false), std::sync::Condvar::new());
        fn slow(_: &str) -> Result<WorkFolder, FolderError> {
            let _released = GATE
                .1
                .wait_timeout_while(GATE.0.lock().unwrap(), Duration::from_secs(30), |open| {
                    !*open
                })
                .unwrap();
            Err(FolderError::Missing)
        }
        static POOL: AtomicUsize = AtomicUsize::new(0);
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            bounded(&POOL, "/x".into(), READ, Duration::from_millis(50), slow),
        )
        .await;
        // Returning while the check is gated, not beating a wall-clock bound, is the proof.
        *GATE.0.lock().unwrap() = true;
        GATE.1.notify_all();
        assert_eq!(result.unwrap(), Err(FolderError::Unavailable));
        tokio::time::timeout(Duration::from_secs(10), async {
            while POOL.load(Ordering::Acquire) != 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the folder check slot was not released");
        let dir = tempfile::tempdir().unwrap();
        let ok = bounded(
            &POOL,
            dir.path().to_str().unwrap().into(),
            WRITE,
            CHECK_TIMEOUT,
            resolve,
        )
        .await
        .unwrap();
        assert_eq!(ok.path(), canon(dir.path()));
    }
}
