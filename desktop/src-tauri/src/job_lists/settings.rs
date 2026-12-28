//! The folders no list may work in: those that hold chela's settings or Claude's. A job there
//! could change them so that a later job runs a command. chela refuses such a folder itself under
//! `--no-commands`; this is the app's own check, made before anything is stored or started.
//!
//! Folders are compared by what they are (device and inode), not by how they are spelled, so
//! links and letter case make no difference.
use std::ffi::OsString;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

/// The `CHELA_HOME` and `CLAUDE_CONFIG_DIR` a run would see, as they are set.
#[derive(Default, Clone)]
pub(super) struct Settings {
    pub chela_home: Option<OsString>,
    pub claude_config: Option<OsString>,
}

impl Settings {
    pub(super) fn from_env() -> Self {
        let set = |name| std::env::var_os(name).filter(|v| !v.is_empty());
        Self {
            // A relative one is handed to chela made absolute from the app's own folder.
            chela_home: set("CHELA_HOME").map(|v| match std::env::current_dir() {
                Ok(here) => here.join(v).into_os_string(),
                Err(_) => v,
            }),
            claude_config: set("CLAUDE_CONFIG_DIR"),
        }
    }

    /// Whether `folder` (canonical) is, holds, or is inside one of the two settings folders.
    pub(super) fn inside(&self, folder: &Path, home: Option<&Path>) -> bool {
        [
            (&self.chela_home, ".chela"),
            (&self.claude_config, ".claude"),
        ]
        .into_iter()
        .any(|(set, name)| {
            let settings = match set {
                // A relative one is read by the run from its own folder: inside it.
                Some(path) => folder.join(path),
                None => match home {
                    Some(home) => home.join(name),
                    // Where the settings are is not known: no folder is safe.
                    None => return true,
                },
            };
            // As it is written and where its links lead, whether or not it exists yet.
            overlap(folder, &settings) || overlap(folder, &target(&settings, 0))
        })
    }
}

fn identity(path: &Path) -> Option<(u64, u64)> {
    std::fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
}

fn overlap(folder: &Path, settings: &Path) -> bool {
    let Some(this) = identity(folder) else {
        return true;
    };
    let holds = settings.ancestors().any(|a| identity(a) == Some(this));
    let inside = identity(settings)
        .is_some_and(|found| folder.ancestors().any(|a| identity(a) == Some(found)));
    holds || inside
}

/// The path with its links followed as far as they go, a missing or dangling part kept as named.
fn target(path: &Path, depth: u8) -> PathBuf {
    let mut found = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                found.pop();
            }
            Component::CurDir => {}
            _ => {
                found.push(part);
                if depth < 32
                    && let Ok(to) = std::fs::read_link(&found)
                {
                    found.pop();
                    found = target(&found.join(to), depth + 1);
                }
            }
        }
    }
    found
}
