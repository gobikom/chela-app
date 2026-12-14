//! Read-only setup facts, collected once from the launch that reached readiness.
use crate::settings::SettingsStore;
use chela_bridge::{
    app::{ChelaCode, ChelaVersion, ConfigCode, FolderCode, SetupCheck, SignInCode},
    folder::{self, FolderError},
    wire,
};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ConfigNow {
    Complete,
    Changed,
    /// The check did not answer in time or its worker failed.
    Unknown,
}

type FolderNow = FolderCode;

pub(crate) struct Inputs {
    pub version: Option<ChelaVersion>,
    pub reads_file: bool,
    pub config: ConfigNow,
    pub folder: FolderNow,
}

pub(crate) fn compute(inputs: &Inputs) -> Option<SetupCheck> {
    let version = inputs.version?;
    let ChelaVersion {
        major,
        minor,
        patch,
    } = version;
    let chela = if wire::supports_login_grok(&format!("{major}.{minor}.{patch}")) {
        ChelaCode::Works
    } else {
        ChelaCode::NoGrokLogin
    };
    let config = match (inputs.reads_file, inputs.config) {
        (false, _) => ConfigCode::DevEnv,
        (true, ConfigNow::Complete) => ConfigCode::Complete,
        (true, ConfigNow::Changed) => ConfigCode::Changed,
        (true, ConfigNow::Unknown) => ConfigCode::Unknown,
    };
    Some(SetupCheck {
        chela,
        version,
        config,
        sign_in: SignInCode::NoProblemSeen,
        folder: inputs.folder,
    })
}

fn config_now(dir: Option<&Path>) -> ConfigNow {
    let usable = dir
        .and_then(|dir| SettingsStore::new(dir.join("config.json")).ok())
        .and_then(|store| store.load().ok().flatten())
        .is_some_and(|settings| settings.validate().is_ok());
    if usable {
        ConfigNow::Complete
    } else {
        ConfigNow::Changed
    }
}

fn folder_now(path: &Path) -> FolderNow {
    if !path.is_dir() {
        return FolderCode::Missing;
    }
    if folder::policy(path, wire::DEFAULT_SANDBOX).is_err() {
        return FolderCode::Refused;
    }
    match folder::exclusive(path) {
        Ok(()) => folder_access(path),
        Err(FolderError::Shared) => FolderCode::Shared,
        Err(_) => FolderCode::Unknown,
    }
}

#[cfg(unix)]
fn folder_access(path: &Path) -> FolderNow {
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()) else {
        return FolderCode::Unknown;
    };
    // SAFETY: the C string is NUL-terminated and lives through this permission query.
    if unsafe { libc::access(path.as_ptr(), libc::W_OK | libc::X_OK) } == 0 {
        FolderCode::Ok
    } else {
        FolderCode::NotWritable
    }
}

#[cfg(not(unix))]
fn folder_access(_: &Path) -> FolderNow {
    FolderCode::Unknown
}

/// Deadline for the config check. Deliberately its own constant (same value as the folder
/// check today) so tuning `folder::CHECK_TIMEOUT` does not silently change this deadline.
const CONFIG_CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(1);

/// Runs one read-only check off the async runtime; a timeout or a failed worker yields `unknown`.
/// `tag` is a fixed literal naming the check in the log line.
async fn bounded<T: Send + 'static>(
    check: impl FnOnce() -> T + Send + 'static,
    unknown: T,
    timeout: std::time::Duration,
    tag: &'static str,
) -> T {
    match tokio::time::timeout(timeout, tauri::async_runtime::spawn_blocking(check)).await {
        Ok(Ok(now)) => now,
        Err(_) | Ok(Err(_)) => {
            warn_gather_failed(tag);
            unknown
        }
    }
}

async fn bounded_folder(check: impl FnOnce() -> FolderNow + Send + 'static) -> FolderNow {
    bounded(check, FolderCode::Unknown, folder::CHECK_TIMEOUT, "folder").await
}

async fn bounded_config(check: impl FnOnce() -> ConfigNow + Send + 'static) -> ConfigNow {
    bounded(check, ConfigNow::Unknown, CONFIG_CHECK_TIMEOUT, "config").await
}

pub(crate) async fn gather(
    dir: Option<PathBuf>,
    reads_file: bool,
    cwd: PathBuf,
    version: Option<ChelaVersion>,
) -> Option<SetupCheck> {
    let version = version?;
    let config = async {
        if !reads_file {
            return ConfigNow::Changed; // Not inspected; compute selects DevEnv.
        }
        bounded_config(move || config_now(dir.as_deref())).await
    };
    let (config, folder) = tokio::join!(config, bounded_folder(move || folder_now(&cwd)));
    compute(&Inputs {
        version: Some(version),
        reads_file,
        config,
        folder,
    })
}

fn warn_gather_failed(tag: &'static str) {
    crate::stop_log::warning(format!("chela-app: the {tag} setup check could not run\n"));
}

#[cfg(test)]
mod tests;
