//! Internal T3a settings storage. No desktop startup or GUI code calls this module yet.

use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

const MAX_BYTES: usize = 64 * 1024;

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
    /// The JSON record exceeds the shared 64 KiB load/save limit.
    TooLarge,
    UnsupportedPath,
    InvalidExecutable,
    InvalidWorkingDirectory,
    InvalidModel,
    Read(io::ErrorKind),
    Inspect(io::ErrorKind),
    Serialize,
    Stage(io::ErrorKind),
    Write(io::ErrorKind),
    Sync(io::ErrorKind),
    Persist(io::ErrorKind),
}

/// The caller supplies an absolute local UTF-8 file path. This is the store's
/// portable path policy, independently of the JSON record's UTF-8 path fields.
/// Construction neither resolves nor opens the path.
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
        if self.executable.to_str().is_none()
            || self.working_directory.to_str().is_none()
            || !local_syntax(&self.executable)
            || !local_syntax(&self.working_directory)
        {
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
        self.inspect_paths()
    }

    fn inspect_paths(&self) -> Result<(), SettingsError> {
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
        if path.to_str().is_none() || !local_syntax(&path) || path.file_name().is_none() {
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
            .and_then(|file| file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes))
            .map_err(|err| SettingsError::Read(err.kind()))?;
        if bytes.len() > MAX_BYTES {
            return Err(SettingsError::TooLarge);
        }
        // Serde structs also accept sequences; the on-disk contract is an object.
        if bytes.trim_ascii_start().first() != Some(&b'{') {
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
    /// directory before atomically replacing the destination. This is not a promise of
    /// directory-entry durability across sudden power loss.
    pub(crate) fn save(&self, settings: &Settings) -> Result<(), SettingsError> {
        self.save_with(settings, File::write_all, File::sync_all, replace)
    }

    fn save_with(
        &self,
        settings: &Settings,
        write: impl FnOnce(&mut File, &[u8]) -> io::Result<()>,
        sync: impl FnOnce(&File) -> io::Result<()>,
        persist: impl FnOnce(NamedTempFile, &Path) -> io::Result<()>,
    ) -> Result<(), SettingsError> {
        settings.check_fields()?;
        // Enforce the record limit before OS path-length checks or staging.
        let bytes = encode(settings)?;
        settings.inspect_paths()?;
        let mut staged = NamedTempFile::new_in(self.0.parent().expect("absolute file path"))
            .map_err(|err| SettingsError::Stage(err.kind()))?;
        write(staged.as_file_mut(), &bytes).map_err(|err| SettingsError::Write(err.kind()))?;
        sync(staged.as_file()).map_err(|err| SettingsError::Sync(err.kind()))?;
        persist(staged, &self.0).map_err(|err| SettingsError::Persist(err.kind()))
    }
}

fn encode(settings: &Settings) -> Result<Vec<u8>, SettingsError> {
    struct BoundedJson {
        bytes: Vec<u8>,
        too_large: bool,
    }

    impl Write for BoundedJson {
        fn write(&mut self, chunk: &[u8]) -> io::Result<usize> {
            if chunk.len() > MAX_BYTES - self.bytes.len() {
                self.too_large = true;
                return Err(io::ErrorKind::FileTooLarge.into());
            }
            self.bytes.extend_from_slice(chunk);
            Ok(chunk.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let mut json = BoundedJson {
        bytes: Vec::with_capacity(MAX_BYTES),
        too_large: false,
    };
    serde_json::to_writer(&mut json, settings).map_err(|_| {
        if json.too_large {
            SettingsError::TooLarge
        } else {
            SettingsError::Serialize
        }
    })?;
    Ok(json.bytes)
}

fn replace(staged: NamedTempFile, destination: &Path) -> io::Result<()> {
    staged
        .persist(destination)
        .map(|_| ())
        .map_err(|failure| failure.error)
}

#[cfg(test)]
mod tests;
