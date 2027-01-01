//! One running app per profile (#408). The single-instance plugin is only a courtesy (it focuses
//! the existing window): it needs a D-Bus session on Linux and probes its socket asynchronously on
//! macOS, so two launches can both get past it. This lock is the authority: an exclusive,
//! non-blocking `flock` on a lock file next to the app config folder, taken before anything can
//! write the profile and held until the process ends (the OS drops it on any exit, a crash included).
//! The file sits beside the config folder, not in it, so a launch with no config yet still creates
//! no config folder (the smoke `file-missing` claim). It holds no data; the work folder is never used.
use std::path::{Path, PathBuf};

/// What taking the lock came to.
pub(crate) enum Acquired {
    /// This process owns the profile. Keep the value alive for the process lifetime.
    Held(ProfileLock),
    /// Another process holds it.
    Busy,
    /// The lock could not be set up (no folder, no `flock`): the app starts without exclusion.
    Unavailable,
}

/// The held lock. Dropping it releases it.
pub(crate) struct ProfileLock {
    #[cfg(unix)]
    file: std::fs::File,
}

/// Unlocks by name: closing alone leaves the lock with any process that is between fork and exec at
/// that moment, because it still holds a copy of the descriptor.
#[cfg(unix)]
impl Drop for ProfileLock {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        // SAFETY: `file` is still open here.
        unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_UN) };
    }
}

/// `<parent>/<name>.lock` of the config folder, resolved first so a symlinked profile and its real
/// folder share one lock: the folder itself when it exists, else its parent (the name is kept).
pub(crate) fn lock_path(config_dir: &Path) -> Option<PathBuf> {
    let (parent, name) = match config_dir.canonicalize() {
        Ok(real) => (real.parent()?.to_path_buf(), real.file_name()?.to_owned()),
        Err(_) => {
            let parent = config_dir.parent()?;
            let parent = parent
                .canonicalize()
                .unwrap_or_else(|_| parent.to_path_buf());
            (parent, config_dir.file_name()?.to_owned())
        }
    };
    let mut file = name;
    file.push(".lock");
    Some(parent.join(file))
}

#[cfg(unix)]
pub(crate) fn acquire(config_dir: &Path) -> Acquired {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
    let Some(path) = lock_path(config_dir) else {
        return Acquired::Unavailable;
    };
    if let Some(parent) = path.parent()
        && std::fs::create_dir_all(parent).is_err()
    {
        return Acquired::Unavailable;
    }
    // Rust opens with O_CLOEXEC, so a spawned chela never inherits (and so never outlives) the lock.
    let Ok(file) = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(&path)
    else {
        return Acquired::Unavailable;
    };
    // SAFETY: `file` is an open descriptor owned by this function for the whole call.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Acquired::Held(ProfileLock { file });
    }
    match std::io::Error::last_os_error().kind() {
        std::io::ErrorKind::WouldBlock => Acquired::Busy,
        _ => Acquired::Unavailable,
    }
}

/// Windows has its own mutex in the single-instance plugin; no file lock here.
#[cfg(not(unix))]
pub(crate) fn acquire(_config_dir: &Path) -> Acquired {
    Acquired::Unavailable
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lock_file_sits_beside_the_config_folder() {
        let dir = Path::new("/base/digital.goko.chela-app");
        assert_eq!(
            lock_path(dir),
            Some(PathBuf::from("/base/digital.goko.chela-app.lock"))
        );
        assert_eq!(lock_path(Path::new("/")), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_second_open_of_the_same_profile_is_busy_until_the_first_is_dropped() {
        let base = tempfile::tempdir().unwrap();
        let config = base.path().join("app");
        let Acquired::Held(first) = acquire(&config) else {
            panic!("first lock");
        };
        // flock locks belong to the open file description, so a second open in this process conflicts.
        assert!(matches!(acquire(&config), Acquired::Busy));
        // The lock created no config folder and no config file.
        assert!(!config.exists());
        drop(first);
        assert!(matches!(acquire(&config), Acquired::Held(_)));
    }

    /// What a spawn elsewhere in the process does between fork and exec: a copy of the descriptor lives on.
    #[cfg(unix)]
    #[test]
    fn a_dropped_lock_is_free_even_while_a_copy_of_its_descriptor_is_open() {
        let base = tempfile::tempdir().unwrap();
        let config = base.path().join("app");
        let Acquired::Held(first) = acquire(&config) else {
            panic!("first lock");
        };
        let copy = first.file.try_clone().unwrap();
        drop(first);
        assert!(matches!(acquire(&config), Acquired::Held(_)));
        drop(copy);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_profile_and_its_real_folder_share_one_lock() {
        let base = tempfile::tempdir().unwrap();
        let real = base.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = base.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let Acquired::Held(_held) = acquire(&real) else {
            panic!("first lock");
        };
        assert!(matches!(acquire(&link), Acquired::Busy));
    }

    #[cfg(unix)]
    #[test]
    fn different_profiles_do_not_conflict() {
        let base = tempfile::tempdir().unwrap();
        let a = acquire(&base.path().join("a"));
        let b = acquire(&base.path().join("b"));
        assert!(matches!((a, b), (Acquired::Held(_), Acquired::Held(_))));
    }
}
