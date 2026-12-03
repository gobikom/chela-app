//! Internal T3a settings storage. No desktop startup or GUI code calls this module yet.

use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

const MAX_BYTES: u64 = 64 * 1024;

/// The entire on-disk schema. Runtime state does not belong here.
#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Settings {
    pub executable: PathBuf,
    pub working_directory: PathBuf,
    pub model: String,
}

/// Never retain the record contents, paths, or an OS error's potentially identifying text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SettingsError {
    InvalidRecord,
    UnsupportedPath,
    InvalidExecutable,
    InvalidWorkingDirectory,
    InvalidModel,
    Read(io::ErrorKind),
    Inspect(io::ErrorKind),
    Stage(io::ErrorKind),
    /// The primary operation failed. `cleanup` is the secondary error, if removal failed.
    Staged {
        phase: SavePhase,
        primary: io::ErrorKind,
        cleanup: Option<io::ErrorKind>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SavePhase {
    Write,
    Sync,
    Persist,
}

/// The caller supplies an absolute file path. Construction neither resolves nor opens it.
pub(crate) struct SettingsStore(PathBuf);

fn local_syntax(path: &Path) -> bool {
    if !path.is_absolute() || path.as_os_str().as_encoded_bytes().contains(&0) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::{
            os::windows::ffi::OsStrExt,
            path::{Component, Prefix},
        };
        let mut components = path.components();
        matches!(components.next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
            && components.all(|part| {
                !part
                    .as_os_str()
                    .encode_wide()
                    .any(|unit| unit == u16::from(b':'))
            })
    }
    #[cfg(unix)]
    {
        !path.as_os_str().as_encoded_bytes().starts_with(b"//")
    }
}

fn metadata(path: &Path) -> Result<Option<fs::Metadata>, SettingsError> {
    match fs::metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(SettingsError::Inspect(err.kind())),
    }
}

impl Settings {
    fn check_fields(&self) -> Result<(), SettingsError> {
        if !local_syntax(&self.executable) || !local_syntax(&self.working_directory) {
            return Err(SettingsError::UnsupportedPath);
        }
        if self.model.trim().is_empty()
            || self.model.chars().count() > 200
            || self.model.chars().any(char::is_control)
        {
            return Err(SettingsError::InvalidModel);
        }
        Ok(())
    }

    /// Explicit filesystem validation. Rejects unsupported path syntax before probing
    /// either path; mapped drives, mounts and links still follow OS filesystem policy.
    pub(crate) fn validate(&self) -> Result<(), SettingsError> {
        self.check_fields()?;
        #[cfg(windows)]
        if !self
            .executable
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        {
            return Err(SettingsError::InvalidExecutable);
        }
        let Some(executable) = metadata(&self.executable)?.filter(fs::Metadata::is_file) else {
            return Err(SettingsError::InvalidExecutable);
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if executable.permissions().mode() & 0o111 == 0 {
                return Err(SettingsError::InvalidExecutable);
            }
        }
        #[cfg(windows)]
        let _ = executable;
        if !metadata(&self.working_directory)?.is_some_and(|m| m.is_dir()) {
            return Err(SettingsError::InvalidWorkingDirectory);
        }
        Ok(())
    }
}

impl SettingsStore {
    pub(crate) fn new(path: PathBuf) -> Result<Self, SettingsError> {
        if !local_syntax(&path) || path.file_name().is_none() {
            return Err(SettingsError::UnsupportedPath);
        }
        Ok(Self(path))
    }

    /// Read only the settings file. Never probe the paths contained in the record.
    pub(crate) fn load(&self) -> Result<Option<Settings>, SettingsError> {
        match fs::metadata(&self.0) {
            Ok(m) if m.is_file() => {}
            Ok(_) => return Err(SettingsError::Read(io::ErrorKind::InvalidInput)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(SettingsError::Read(err.kind())),
        }
        let mut bytes = Vec::new();
        File::open(&self.0)
            .and_then(|file| file.take(MAX_BYTES + 1).read_to_end(&mut bytes))
            .map_err(|err| SettingsError::Read(err.kind()))?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(SettingsError::InvalidRecord);
        }
        let record: Settings =
            serde_json::from_slice(&bytes).map_err(|_| SettingsError::InvalidRecord)?;
        record
            .check_fields()
            .map_err(|_| SettingsError::InvalidRecord)?;
        Ok(Some(record))
    }

    /// The caller creates the parent directory. Stage and sync a complete record in that
    /// directory before atomically replacing the destination. A failed write, sync, or
    /// replacement explicitly attempts to remove the staged file, not the destination.
    /// This is not a promise of directory-entry durability across sudden power loss.
    pub(crate) fn save(&self, settings: &Settings) -> Result<(), SettingsError> {
        self.save_with(
            settings,
            File::write_all,
            File::sync_all,
            |staged, destination| staged.persist(destination),
            close_stage,
        )
    }

    fn save_with(
        &self,
        settings: &Settings,
        write: impl FnOnce(&mut File, &[u8]) -> io::Result<()>,
        sync: impl FnOnce(&File) -> io::Result<()>,
        persist: impl FnOnce(NamedTempFile, &Path) -> Result<File, tempfile::PersistError>,
        cleanup: impl FnOnce(NamedTempFile) -> io::Result<()>,
    ) -> Result<(), SettingsError> {
        settings.validate()?;
        let bytes = serde_json::to_vec(settings).map_err(|_| SettingsError::InvalidRecord)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(SettingsError::InvalidRecord);
        }
        let mut staged = NamedTempFile::new_in(self.0.parent().expect("absolute file path"))
            .map_err(|err| SettingsError::Stage(err.kind()))?;
        let failed = |staged, phase, primary: io::Error| SettingsError::Staged {
            phase,
            primary: primary.kind(),
            cleanup: cleanup(staged).err().map(|err| err.kind()),
        };
        if let Err(err) = write(staged.as_file_mut(), &bytes) {
            return Err(failed(staged, SavePhase::Write, err));
        }
        if let Err(err) = sync(staged.as_file()) {
            return Err(failed(staged, SavePhase::Sync, err));
        }
        match persist(staged, &self.0) {
            Ok(_) => Ok(()),
            Err(failure) => Err(failed(failure.file, SavePhase::Persist, failure.error)),
        }
    }
}

fn close_stage(staged: NamedTempFile) -> io::Result<()> {
    // Release the handle before unlinking so cleanup does not depend on open-file semantics.
    let (file, path) = staged.into_parts();
    drop(file);
    path.close()
}

#[cfg(test)]
mod tests;
