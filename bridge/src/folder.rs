//! The work folder of a new task. The UI only ever names a folder; the bridge decides whether
//! it may be used. A [`WorkFolder`] can only come from [`resolve`], so nothing downstream (the
//! desktop apply, `wire::prepare`) can receive an unchecked path (plan PR7 D6).
//!
//! Rejections are fixed codes with no payload: no OS error text, errno or path crosses (#21).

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
}

impl FolderError {
    pub const fn as_code(self) -> &'static str {
        match self {
            Self::Missing => "folder_missing",
            Self::NotAFolder => "folder_not_a_folder",
            Self::NotAllowed => "folder_not_allowed",
            Self::Unavailable => "folder_unavailable",
        }
    }
}

/// Per-task start options, validated. `None` fields mean the launch folder (`Config.cwd`) and
/// [`crate::wire::DEFAULT_SANDBOX`]: a missing field never widens access.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TaskStart {
    pub folder: Option<WorkFolder>,
    pub sandbox: Option<SandboxPreset>,
}

fn home() -> Option<PathBuf> {
    std::env::home_dir().filter(|home| home.is_absolute())
}

/// Blocking. Use [`resolve_bounded`] from async code.
pub fn resolve(raw: &str) -> Result<WorkFolder, FolderError> {
    resolve_in(raw, home().as_deref())
}

/// [`resolve`] on the blocking pool, bounded by `timeout`, so neither the async runtime nor
/// the caller can stall on a slow filesystem.
pub async fn resolve_bounded(
    raw: String,
    timeout: Duration,
    check: fn(&str) -> Result<WorkFolder, FolderError>,
) -> Result<WorkFolder, FolderError> {
    if CHECKS.fetch_add(1, Ordering::AcqRel) >= MAX_CHECKS {
        CHECKS.fetch_sub(1, Ordering::AcqRel);
        return Err(FolderError::Unavailable);
    }
    let task = tokio::task::spawn_blocking(move || {
        let result = check(&raw);
        CHECKS.fetch_sub(1, Ordering::AcqRel);
        result
    });
    match tokio::time::timeout(timeout, task).await {
        Ok(Ok(result)) => result,
        // A panicked check or an elapsed timeout: the folder could not be checked.
        Ok(Err(_)) | Err(_) => Err(FolderError::Unavailable),
    }
}

/// Text a user could be misled by on screen: control characters and the Unicode bidi
/// embedding / override / isolate controls.
fn spoofable(text: &str) -> bool {
    text.chars()
        .any(|c| c.is_control() || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'))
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
    match std::fs::metadata(&canonical) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Err(FolderError::NotAFolder),
        Err(_) => return Err(FolderError::Unavailable),
    }
    let Some(text) = canonical.to_str() else {
        return Err(FolderError::NotAllowed);
    };
    if canonical.parent().is_none() || text.len() > MAX_FOLDER || spoofable(text) {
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
        let at_home = resolve_in("~", h).unwrap();
        assert_eq!(at_home.path(), canon(home.path()));
        assert_eq!(at_home.display(), "~");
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

    #[tokio::test]
    async fn the_bounded_check_times_out_as_unavailable() {
        fn slow(_: &str) -> Result<WorkFolder, FolderError> {
            std::thread::sleep(Duration::from_millis(400));
            Err(FolderError::Missing)
        }
        let started = std::time::Instant::now();
        let result = resolve_bounded("/x".into(), Duration::from_millis(50), slow).await;
        assert_eq!(result, Err(FolderError::Unavailable));
        assert!(started.elapsed() < Duration::from_millis(350));
        let dir = tempfile::tempdir().unwrap();
        let ok = resolve_bounded(dir.path().to_str().unwrap().into(), CHECK_TIMEOUT, resolve)
            .await
            .unwrap();
        assert_eq!(ok.path(), canon(dir.path()));
    }
}
