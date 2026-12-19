//! Read-only setup facts, collected once from the launch that reached readiness.
use crate::settings::SettingsStore;
use chela_bridge::{
    app::{ChelaCode, ChelaVersion, ConfigCode, FolderCode, SetupCheck, SignInCode},
    folder::{self, FolderError},
    wire,
};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Manager, WebviewWindow};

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

/// One blocking worker per check, kept occupied until the worker has really exited. A deadline
/// frees the page, not the worker (a blocking call cannot be cancelled), so a stalled folder must
/// never gather more stuck workers through repeated "Check again" (#366).
pub(crate) struct Slot(
    AtomicBool,
    /// Test-only: told when the worker has exited and the slot is free again.
    #[cfg(test)]
    tokio::sync::Notify,
);

impl Slot {
    pub(crate) const fn new() -> Self {
        Slot(
            AtomicBool::new(false),
            #[cfg(test)]
            tokio::sync::Notify::const_new(),
        )
    }

    fn take(&'static self) -> Option<SlotHeld> {
        self.0
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| SlotHeld(self))
    }

    #[cfg(test)]
    fn occupied(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

/// Moves into the worker closure: dropped when the worker returns or unwinds.
struct SlotHeld(&'static Slot);

impl Drop for SlotHeld {
    fn drop(&mut self) {
        self.0.0.store(false, Ordering::Release);
        #[cfg(test)]
        self.0.1.notify_one();
    }
}

static FOLDER_SLOT: Slot = Slot::new();
static CONFIG_SLOT: Slot = Slot::new();

/// Runs one read-only check off the async runtime; a timeout, a failed worker or a worker of the
/// same check that has not exited yet yields `unknown` (no second worker starts).
/// `tag` is a fixed literal naming the check in the log line.
async fn bounded<T: Send + 'static>(
    slot: &'static Slot,
    check: impl FnOnce() -> T + Send + 'static,
    unknown: T,
    deadline: impl std::future::Future<Output = ()>,
    tag: &'static str,
) -> T {
    let Some(held) = slot.take() else {
        warn_gather_failed(tag);
        return unknown;
    };
    let worker = tauri::async_runtime::spawn_blocking(move || {
        let _held = held;
        check()
    });
    // The deadline is a future so a test can fire it explicitly.
    tokio::select! {
        done = worker => match done {
            Ok(now) => now,
            Err(_) => {
                warn_gather_failed(tag);
                unknown
            }
        },
        () = deadline => {
            warn_gather_failed(tag);
            unknown
        }
    }
}

async fn bounded_folder(check: impl FnOnce() -> FolderNow + Send + 'static) -> FolderNow {
    bounded(
        &FOLDER_SLOT,
        check,
        FolderCode::Unknown,
        tokio::time::sleep(folder::CHECK_TIMEOUT),
        "folder",
    )
    .await
}

async fn bounded_config(check: impl FnOnce() -> ConfigNow + Send + 'static) -> ConfigNow {
    bounded(
        &CONFIG_SLOT,
        check,
        ConfigNow::Unknown,
        tokio::time::sleep(CONFIG_CHECK_TIMEOUT),
        "config",
    )
    .await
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

/// One "Check again" at a time.
static RECHECKING: AtomicBool = AtomicBool::new(false);

/// Holds [`RECHECKING`] until dropped.
struct Busy<'a>(&'a AtomicBool);

impl<'a> Busy<'a> {
    fn take(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Busy(flag))
    }
}

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// The gate of "Check again": `Err("busy")` while another run holds `flag`, `Err("unavailable")`
/// before the launch reached readiness (no inputs), else the result of `run`.
pub(crate) async fn recheck_with<F: Future<Output = Result<(), &'static str>>>(
    flag: &AtomicBool,
    inputs: Option<crate::managed::SetupInputs>,
    run: impl FnOnce(crate::managed::SetupInputs) -> F,
) -> Result<(), &'static str> {
    let Some(_busy) = Busy::take(flag) else {
        return Err("busy");
    };
    let Some(inputs) = inputs else {
        return Err("unavailable");
    };
    run(inputs).await
}

/// Runs the config and folder checks again and republishes the snapshot (#366). The chela version
/// is the launch's: re-checking it would need a new launch. The page sends nothing.
#[tauri::command]
pub async fn recheck_setup(window: WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().ok();
    if let Err(why) =
        crate::picker::authorize(window.label(), url.as_ref(), crate::picker::granted())
    {
        crate::stop_log::warning(format!("chela-app: setup recheck refused ({why:?})\n"));
        return Err("failed");
    }
    let handle = window.app_handle().clone();
    let inputs = crate::run::managed(&handle).setup_inputs();
    recheck_with(&RECHECKING, inputs, |inputs| async move {
        let (config_dir, reads_file) = crate::run::setup_config_dir(&handle);
        let check = gather(config_dir, reads_file, inputs.cwd, inputs.version)
            .await
            .ok_or("failed")?;
        let (done, published) = tokio::sync::oneshot::channel();
        let app = handle.clone();
        handle
            .run_on_main_thread(move || {
                let kept = crate::run::managed(&app).set_setup_check(check);
                if kept {
                    crate::run::managed(&app).publish(crate::run::life(&app));
                }
                let _ = done.send(kept);
            })
            .map_err(|_| "failed")?;
        match published.await {
            Ok(true) => Ok(()),
            _ => Err("failed"),
        }
    })
    .await
}

fn warn_gather_failed(tag: &'static str) {
    crate::stop_log::warning(format!("chela-app: the {tag} setup check could not run\n"));
}

#[cfg(test)]
mod tests;
