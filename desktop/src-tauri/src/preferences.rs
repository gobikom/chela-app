//! The app-owned `preferences.json` (plan item 3, D8): UI language, Safety and model for new tasks,
//! recent work folders and bot profiles (#356). It sits next to `config.json`, which is never written.
//!
//! Loading fails softly: a bad field is dropped on its own, and an unreadable, oversized or
//! non-object file gives the defaults. Before any save can replace such a file, the caller keeps a
//! copy of it as `preferences.json.bad` ([`PreferencesStore::keep_bad`]); if that copy fails, the
//! session saves nothing (#358). A last-good copy, `preferences.last-good.json`, follows every clean
//! load and save so a reset can be undone (#366); the unreadable `.bad` copy never can. Saving stages a complete record in the same folder and
//! renames it over the old one, so a failed save leaves the old file whole. No error keeps the
//! record, a path or an OS message (#21).

use chela_bridge::{
    app::{Language, MAX_RECENT_FOLDERS, SafetyPreference, TextSize, Theme},
    bots::{self, Bot, MAX_BOTS},
    folder::{self, MAX_FOLDER},
    models,
};
use serde::Serialize;
use serde_json::Value;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

pub(crate) const FILE_NAME: &str = "preferences.json";
/// Inclusive size limit shared by load and save.
pub(crate) const MAX_BYTES: usize = 32 * 1024;
/// The copy of an unreadable `preferences.json`, kept next to it (#358). A newer one replaces an older.
pub(crate) const BAD_FILE_NAME: &str = "preferences.json.bad";
/// The last record that loaded or saved cleanly, kept next to `preferences.json` so a reset can be
/// undone (#366). Same format, size limit and owner-only mode; it holds no secret.
pub(crate) const LAST_GOOD_FILE_NAME: &str = "preferences.last-good.json";
/// A marker next to `preferences.json`: a reset left a restorable last-good copy that neither Restore
/// nor Dismiss has resolved. While it exists no launch or save may overwrite that copy (#366). It
/// holds a fixed word, never a path or a value.
pub(crate) const RECOVERY_FILE_NAME: &str = "preferences.recovery-pending";
const VERSION: u32 = 1;

/// Fixed log lines for the backup of an unreadable file: never a path or OS text (#21).
pub(crate) const PREFERENCES_KEPT: &str = "chela-app: unreadable preferences kept as a backup\n";
pub(crate) const PREFERENCES_NOT_KEPT: &str = "chela-app: unreadable preferences could not be backed up; settings will not be saved this session\n";

/// Fixed log lines for the last-good copy: never a path or OS text (#21).
pub(crate) const LAST_GOOD_NOT_SAVED: &str =
    "chela-app: preferences last-good copy could not be saved\n";
pub(crate) const LAST_GOOD_UNUSABLE: &str =
    "chela-app: preferences last-good copy could not be used\n";
pub(crate) const RECOVERY_NOT_MARKED: &str =
    "chela-app: preferences recovery marker could not be saved\n";
pub(crate) const RECOVERY_NOT_CLEARED: &str =
    "chela-app: preferences recovery marker could not be removed; will retry\n";
pub(crate) const WRITE_DURING_RESTORE: &str =
    "chela-app: a preferences write that overlapped a restore was ignored\n";
pub(crate) const PREFERENCES_RESTORED: &str =
    "chela-app: preferences restored from the last-good copy\n";

/// Fixed log lines: never a path, a value or OS error text.
/// One fixed log line per load failure: the kind only, never a path or OS text (#21).
pub(crate) fn read_failed(error: LoadError) -> &'static str {
    match error {
        LoadError::Read => "chela-app: preferences could not be read; using defaults\n",
        LoadError::TooLarge => "chela-app: preferences file too large; using defaults\n",
        LoadError::Invalid => "chela-app: preferences file not a JSON object; using defaults\n",
    }
}

/// The fixed log line for a refused bots list: never a name, folder or id (#21).
pub(crate) const BOTS_REFUSED: &str = "chela-app: bots refused\n";

/// One fixed log line per save failure: the step only, never a path or OS text (#21).
pub(crate) fn save_failed(error: SaveError) -> &'static str {
    match error {
        SaveError::TooLarge => "chela-app: preferences could not be saved: too large\n",
        SaveError::Encode => "chela-app: preferences could not be saved: encode\n",
        SaveError::Folder => "chela-app: preferences could not be saved: config folder\n",
        SaveError::Stage => "chela-app: preferences could not be saved: staging\n",
        SaveError::Write => "chela-app: preferences could not be saved: write\n",
        SaveError::Sync => "chela-app: preferences could not be saved: sync\n",
        SaveError::Persist => "chela-app: preferences could not be saved: replace\n",
    }
}

/// What the file holds, each field already checked on its own. `model` passed the model id rule
/// only; catalog membership is the session's decision (it knows the catalog).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Record {
    pub language: Option<Language>,
    /// No Full access variant: a saved value is the default or stricter.
    pub sandbox: Option<SafetyPreference>,
    pub model: Option<String>,
    pub theme: Option<Theme>,
    pub text_size: Option<TextSize>,
    pub notifications: Option<bool>,
    /// Display forms, most recent first, at most [`MAX_RECENT_FOLDERS`].
    pub recent_folders: Vec<String>,
    /// Valid bots only: at most [`MAX_BOTS`], unique ids (#356).
    pub bots: Vec<Bot>,
}

/// The on-disk shape: exactly these keys (AC10). Nothing secret has a place here.
#[derive(Serialize)]
struct OnDisk<'a> {
    version: u32,
    language: Option<Language>,
    sandbox: Option<SafetyPreference>,
    model: Option<&'a str>,
    theme: Option<Theme>,
    text_size: Option<TextSize>,
    notifications: Option<bool>,
    recent_folders: &'a [String],
    bots: &'a [Bot],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LoadError {
    Read,
    TooLarge,
    /// Not JSON, or not a JSON object.
    Invalid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SaveError {
    TooLarge,
    Encode,
    Folder,
    Stage,
    Write,
    Sync,
    Persist,
}

/// A recent folder as the snapshot may carry it: not empty, within the bridge's folder limit, no
/// control or Unicode format characters (the UI refuses a snapshot carrying one). Syntax only: the folder is never probed (no privacy prompts at launch).
pub(crate) fn recent_ok(folder: &str) -> bool {
    !folder.is_empty() && folder.len() <= MAX_FOLDER && !folder::spoofable(folder)
}

/// Checks every field on its own. Unknown keys and `version` are ignored (forward compatible).
pub(crate) fn decode(bytes: &[u8]) -> Result<Record, LoadError> {
    let Ok(Value::Object(mut fields)) = serde_json::from_slice::<Value>(bytes) else {
        return Err(LoadError::Invalid);
    };
    let mut take = |key: &str| fields.remove(key).unwrap_or(Value::Null);
    let language = serde_json::from_value(take("language")).ok().flatten();
    // `"danger-full-access"` has no variant, so it reads as the default.
    let sandbox = serde_json::from_value(take("sandbox")).ok().flatten();
    let model = match take("model") {
        Value::String(id) if models::check(&id).is_ok() => Some(id),
        _ => None,
    };
    let theme = serde_json::from_value(take("theme")).ok().flatten();
    let text_size = serde_json::from_value(take("text_size")).ok().flatten();
    let notifications = match take("notifications") {
        Value::Bool(enabled) => Some(enabled),
        _ => None,
    };
    let mut recent_folders: Vec<String> = Vec::new();
    if let Value::Array(items) = take("recent_folders") {
        for item in items {
            if let Value::String(folder) = item
                && recent_ok(&folder)
                && !recent_folders.contains(&folder)
            {
                recent_folders.push(folder);
            }
        }
    }
    recent_folders.truncate(MAX_RECENT_FOLDERS);
    // An invalid entry (or a repeated id) is dropped on its own; the rest are kept.
    let mut bot_list: Vec<Bot> = Vec::new();
    if let Value::Array(items) = take("bots") {
        for item in items {
            if let Ok(bot) = serde_json::from_value::<Bot>(item)
                && bots::bot_ok(&bot)
                && bot_list.iter().all(|kept| kept.id != bot.id)
            {
                bot_list.push(bot);
            }
        }
    }
    bot_list.truncate(MAX_BOTS);
    Ok(Record {
        language,
        sandbox,
        model,
        theme,
        text_size,
        notifications,
        recent_folders,
        bots: bot_list,
    })
}

fn encode(record: &Record) -> Result<Vec<u8>, SaveError> {
    let mut bytes = serde_json::to_vec(&OnDisk {
        version: VERSION,
        language: record.language,
        sandbox: record.sandbox,
        model: record.model.as_deref(),
        theme: record.theme,
        text_size: record.text_size,
        notifications: record.notifications,
        recent_folders: &record.recent_folders,
        bots: &record.bots,
    })
    .map_err(|_| SaveError::Encode)?;
    bytes.push(b'\n');
    if bytes.len() > MAX_BYTES {
        return Err(SaveError::TooLarge);
    }
    Ok(bytes)
}

/// The file's location. `new` does not probe.
#[derive(Clone, Debug)]
pub(crate) struct PreferencesStore(PathBuf);

impl PreferencesStore {
    /// `preferences.json` in `dir` (the app config folder).
    pub(crate) fn in_dir(dir: &Path) -> Self {
        Self(dir.join(FILE_NAME))
    }

    /// `Ok(None)`: no file yet (the first launch), which is not a failure.
    pub(crate) fn load(&self) -> Result<Option<Record>, LoadError> {
        load_path(&self.0)
    }

    /// The last-good copy next to the file: `Ok(None)` when there is none.
    pub(crate) fn load_last_good(&self) -> Result<Option<Record>, LoadError> {
        load_path(&self.last_good_path())
    }

    fn last_good_path(&self) -> PathBuf {
        self.0.with_file_name(LAST_GOOD_FILE_NAME)
    }

    fn recovery_path(&self) -> PathBuf {
        self.0.with_file_name(RECOVERY_FILE_NAME)
    }

    /// The recovery marker exists: an earlier launch reset the preferences and left a copy to restore.
    pub(crate) fn recovery_pending(&self) -> bool {
        fs::metadata(self.recovery_path()).is_ok_and(|m| m.is_file())
    }

    /// Writes the recovery marker with the same staged, atomic, owner-only write as a save.
    pub(crate) fn set_recovery_pending(&self) -> Result<(), SaveError> {
        self.stage_and_replace(
            &self.recovery_path(),
            b"pending\n",
            File::write_all,
            File::sync_all,
            |staged, path| {
                staged
                    .persist(path)
                    .map(drop)
                    .map_err(|failure| failure.file)
            },
        )
    }

    /// Removes the marker. `false`: it is still there.
    pub(crate) fn clear_recovery_pending(&self) -> bool {
        match fs::remove_file(self.recovery_path()) {
            Ok(()) => true,
            Err(err) => err.kind() == io::ErrorKind::NotFound,
        }
    }

    /// Copies the existing file to `preferences.json.bad` in the same folder (owner-only on Unix),
    /// replacing an older copy. `Err(())`: no copy was made (the path is not a regular file, the
    /// copy failed, ...); the caller must then not save. Never carries a path or OS text (#21).
    pub(crate) fn keep_bad(&self) -> Result<(), ()> {
        let dir = self.0.parent().ok_or(())?;
        let bad = dir.join(BAD_FILE_NAME);
        // Stage in the same folder (`0600` on Unix, by `tempfile`), then rename over the old copy:
        // a failed copy drops the staged file and leaves an older `.bad` intact.
        let mut staged = NamedTempFile::new_in(dir).map_err(|_| ())?;
        // The staged file is removed on drop, so a failed copy leaves nothing behind.
        File::open(&self.0)
            .and_then(|mut source| io::copy(&mut source, staged.as_file_mut()))
            .map_err(|_| ())?;
        // Best effort: a failed sync only weakens crash durability.
        let _ = staged.as_file().sync_all();
        staged.persist(&bad).map(drop).map_err(|_| ())
    }

    /// Creates the folder if missing (owner-only on Unix), stages and syncs a complete record in
    /// it, then atomically replaces the file. The staged file is created `0600` by `tempfile` on
    /// Unix. A failed write, sync or rename removes the staged file, never the destination. Two
    /// app instances: the last rename wins and neither corrupts the file.
    pub(crate) fn save(&self, record: &Record) -> Result<(), SaveError> {
        self.save_with(record, File::write_all, File::sync_all, |staged, path| {
            staged
                .persist(path)
                .map(drop)
                .map_err(|failure| failure.file)
        })
    }

    /// Writes the last-good copy with the same staged, atomic, owner-only write as [`Self::save`].
    pub(crate) fn save_last_good(&self, record: &Record) -> Result<(), SaveError> {
        self.save_to(
            &self.last_good_path(),
            record,
            File::write_all,
            File::sync_all,
            |staged, path| {
                staged
                    .persist(path)
                    .map(drop)
                    .map_err(|failure| failure.file)
            },
        )
    }

    fn save_with(
        &self,
        record: &Record,
        write: impl FnOnce(&mut File, &[u8]) -> io::Result<()>,
        sync: impl FnOnce(&File) -> io::Result<()>,
        persist: impl FnOnce(NamedTempFile, &Path) -> Result<(), NamedTempFile>,
    ) -> Result<(), SaveError> {
        self.save_to(&self.0, record, write, sync, persist)
    }

    fn save_to(
        &self,
        dest: &Path,
        record: &Record,
        write: impl FnOnce(&mut File, &[u8]) -> io::Result<()>,
        sync: impl FnOnce(&File) -> io::Result<()>,
        persist: impl FnOnce(NamedTempFile, &Path) -> Result<(), NamedTempFile>,
    ) -> Result<(), SaveError> {
        let bytes = encode(record)?;
        self.stage_and_replace(dest, &bytes, write, sync, persist)
    }

    fn stage_and_replace(
        &self,
        dest: &Path,
        bytes: &[u8],
        write: impl FnOnce(&mut File, &[u8]) -> io::Result<()>,
        sync: impl FnOnce(&File) -> io::Result<()>,
        persist: impl FnOnce(NamedTempFile, &Path) -> Result<(), NamedTempFile>,
    ) -> Result<(), SaveError> {
        let dir = dest.parent().ok_or(SaveError::Folder)?;
        create_folder(dir).map_err(|_| SaveError::Folder)?;
        let mut staged = NamedTempFile::new_in(dir).map_err(|_| SaveError::Stage)?;
        if write(staged.as_file_mut(), bytes).is_err() {
            return Err(discard(staged, SaveError::Write));
        }
        if sync(staged.as_file()).is_err() {
            return Err(discard(staged, SaveError::Sync));
        }
        persist(staged, dest).map_err(|staged| discard(staged, SaveError::Persist))
    }
}

/// `Ok(None)`: no file there.
fn load_path(path: &Path) -> Result<Option<Record>, LoadError> {
    match fs::metadata(path) {
        Ok(m) if m.is_file() => {}
        Ok(_) => return Err(LoadError::Read),
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(LoadError::Read),
    }
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes))
        .map_err(|_| LoadError::Read)?;
    if bytes.len() > MAX_BYTES {
        return Err(LoadError::TooLarge);
    }
    decode(&bytes).map(Some)
}

fn create_folder(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

/// Removes the staged file (best effort; the error being reported is the primary one).
fn discard(staged: NamedTempFile, error: SaveError) -> SaveError {
    let (file, path) = staged.into_parts();
    drop(file);
    let _ = path.close();
    error
}

#[cfg(test)]
mod tests;
