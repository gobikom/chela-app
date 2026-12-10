//! Settings storage. Desktop startup reads it (`load` + `validate`); the in-app setup
//! (`setup_cmd`, #227) saves it.

use chela_bridge::models::Catalog;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

const MAX_BYTES: usize = 64 * 1024;

/// The on-disk record is a JSON object with three required string fields and an optional
/// `models` array of strings (extra model ids a new task may choose; `model` stays the default).
/// Record paths are UTF-8; the store's own filesystem path is not part of the record.
#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Settings {
    pub executable: PathBuf,
    pub working_directory: PathBuf,
    pub model: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
}

/// Never retain the record contents, paths, or an OS error's potentially identifying text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SettingsError {
    InvalidRecord,
    /// The encoded JSON exceeds the inclusive 64 KiB limit shared by load and save.
    TooLarge,
    Encode,
    UnsupportedPath,
    InvalidExecutable,
    InvalidWorkingDirectory,
    InvalidModel,
    /// `models` is present and an id (the default included) fails the catalog's id rule, or it
    /// lists more than `MAX_MODELS - 1` extras. Kept distinct from `InvalidRecord` by `load`.
    InvalidModels,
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

/// Absolute local native file path; the OS decides whether it can be opened. Unlike the
/// record fields, this path is not serialized and need not be UTF-8. `new` does not probe.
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
        // Extra models need a default and extras that all pass the catalog's stricter id rule,
        // at most `MAX_MODELS - 1` of them. Never dropped silently. Without extras, a default
        // that passes only the rule above still launches, with no model choice (legacy).
        if !self.models.is_empty() && Catalog::new(&self.model, &self.models).is_err() {
            return Err(SettingsError::InvalidModels);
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
            .and_then(|file| file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes))
            .map_err(|err| SettingsError::Read(err.kind()))?;
        if bytes.len() > MAX_BYTES {
            return Err(SettingsError::TooLarge);
        }
        // The derived struct decoder also accepts sequences; the disk schema does not.
        if bytes.trim_ascii_start().first() != Some(&b'{') {
            return Err(SettingsError::InvalidRecord);
        }
        let record: Settings =
            serde_json::from_slice(&bytes).map_err(|_| SettingsError::InvalidRecord)?;
        // A bad model list keeps its own fixed error (plan item 2, AC7); every other field
        // error reads as an invalid record, as before.
        record.check_fields().map_err(|err| match err {
            SettingsError::InvalidModels => err,
            _ => SettingsError::InvalidRecord,
        })?;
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
        settings.check_fields()?;
        // Classify size before OS path-length failures and before creating a stage.
        let bytes = encode(settings)?;
        settings.inspect_paths()?;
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

fn encode(settings: &Settings) -> Result<Vec<u8>, SettingsError> {
    struct BoundedJson {
        bytes: Vec<u8>,
        limit_hit: bool,
    }

    impl Write for BoundedJson {
        fn write(&mut self, chunk: &[u8]) -> io::Result<usize> {
            if chunk.len() > MAX_BYTES - self.bytes.len() {
                self.limit_hit = true;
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
        limit_hit: false,
    };
    serde_json::to_writer(&mut json, settings).map_err(|_| {
        if json.limit_hit {
            SettingsError::TooLarge
        } else {
            SettingsError::Encode
        }
    })?;
    Ok(json.bytes)
}

fn close_stage(staged: NamedTempFile) -> io::Result<()> {
    // Release the handle before unlinking so cleanup does not depend on open-file semantics.
    let (file, path) = staged.into_parts();
    drop(file);
    path.close()
}

#[cfg(test)]
mod tests;
