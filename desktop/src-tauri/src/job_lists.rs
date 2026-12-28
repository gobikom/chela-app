//! Job lists ("batch runs"): several jobs given to `chela orchestrate` at once, each done by a
//! helper in one work folder. One command with a closed request and a closed reply.
//!
//! The host is the one authority. It validates the folder and the limits, makes the ids and keys,
//! writes the list file ([`store`]), starts and ends chela ([`drivers`]) and reads its report
//! ([`engine`]). The page passes its own list id and job number, never a file path or a command
//! (a new list's work folder is chosen as a chat's is, and checked the same way).
//!
//! Helpers read and change files and can use the web; they cannot run commands: every run, first
//! or continued, gets `orchestrate --no-commands` (and `CHELA_REQUIRE_CONFINEMENT`), and no list
//! is started unless `doctor --json` says the chela has that flag. Hooks the person configured in
//! chela still run.
//!
//! Offered where chat history is (macOS). Nothing here logs more than a fixed action and code
//! (rule #21): no name, folder, job, answer or path.
use serde::{Deserialize, Serialize};
use tauri::{Manager, WebviewWindow};

#[cfg(unix)]
mod drivers;
#[cfg(unix)]
mod engine;
#[cfg(unix)]
pub(crate) mod quit;
#[cfg(unix)]
mod service;
#[cfg(unix)]
mod settings;
#[cfg(unix)]
mod store;
#[cfg(all(test, target_os = "macos"))]
mod tests;

/// Which helper does each job (chela's own `subagent_type`).
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Helper {
    General,
    Explore,
}

impl Helper {
    fn subagent_type(self) -> &'static str {
        match self {
            Self::General => "general-purpose",
            Self::Explore => "Explore",
        }
    }
}

/// No `Debug`: a request can carry job text.
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    Status,
    List,
    Create {
        name: String,
        folder: String,
        #[serde(default)]
        model: Option<String>,
        helper: Helper,
        at_once: u8,
        jobs: Vec<String>,
        lang: crate::notify::Lang,
    },
    /// Whether a folder just chosen can be a list's work folder, as far as settings go.
    Folder {
        folder: String,
    },
    Detail {
        id: String,
    },
    Answer {
        id: String,
        job: u32,
    },
    Continue {
        id: String,
        lang: crate::notify::Lang,
    },
    Stop {
        id: String,
    },
    Cancel {
        id: String,
        job: u32,
    },
    Deny {
        id: String,
        job: u32,
    },
    /// Cancel every job that has not ended, of a list that is not running.
    Drop {
        id: String,
    },
    Remove {
        id: String,
        /// "Remove anyway": delete the app's files of a cut-off list without asking chela.
        #[serde(default)]
        anyway: bool,
    },
}

/// Why something was not done. Closed: the page has one fixed text for each.
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Problem {
    Invalid,
    TooManyJobs,
    JobTooBig,
    ListTooBig,
    TooManyLists,
    FolderMissing,
    FolderNotAllowed,
    FolderShared,
    FolderUnavailable,
    /// The folder holds, or is inside, chela's or Claude's settings.
    FolderSettings,
    ModelUnavailable,
    SignIn,
    StartFailed,
    SaveFailed,
    ReadOnly,
    NoChela,
    OldChela,
    NotFound,
    Running,
    /// Remove: chela could not confirm that the list's helpers have ended.
    NotConfirmed,
    /// Cancel the rest: chela could not confirm that every job is closed.
    StillOpen,
    Failed,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Availability {
    Ready,
    Unsupported,
    NoChela,
    OldChela,
    ReadOnly,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ListState {
    Running,
    /// Not running, with jobs left that a Continue would do.
    Stopped,
    /// A job needs a person's answer.
    Waiting,
    Finished,
    Unknown,
    /// This app is not running it, but a worker from before still holds one of its jobs.
    Elsewhere,
    /// Its files cannot be read: it can only be removed.
    Unreadable,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DriverState {
    None,
    /// Started; chela has not taken the list in yet.
    Starting,
    Running,
    Stopping,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StopCause {
    /// The app closed while it ran.
    Closed,
    /// The person pressed Stop.
    Stopped,
    /// The run ended with jobs left.
    Ended,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RunProblem {
    /// Another chela is still working on this list.
    BusyElsewhere,
    CouldNotRun,
    /// chela refused the work folder ([`Problem::FolderSettings`]).
    FolderSettings,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum JobStatus {
    Queued,
    Active,
    Done,
    Failed,
    Cancelled,
    Waiting,
    Stuck,
    /// Read as being worked on with nothing running it: a Continue does it again.
    Interrupted,
    /// Continued; chela is waiting to take the interrupted job over.
    Restarting,
    Cancelling,
    Unknown,
}

#[derive(Serialize)]
pub(crate) struct Summary {
    id: String,
    name: String,
    folder: String,
    state: ListState,
    total: u32,
    done: u32,
    failed: u32,
    cancelled: u32,
    waiting: u32,
    /// Another read may still find a run from before: the page keeps reading.
    checking: bool,
}

#[derive(Serialize)]
pub(crate) struct Job {
    n: u32,
    text: String,
    status: JobStatus,
    /// A closed word ([`engine::reason_code`]), for a job that did not finish.
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

#[derive(Serialize)]
pub(crate) struct Detail {
    id: String,
    name: String,
    folder: String,
    model: String,
    helper: Helper,
    at_once: u8,
    state: ListState,
    driver: DriverState,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop_cause: Option<StopCause>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_problem: Option<RunProblem>,
    /// The folder of an unfinished list now holds settings, so Continue would be refused. Looked
    /// up at every read and never stored: a folder since put right is offered again.
    folder_refused: bool,
    jobs: Vec<Job>,
    tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    usd: Option<f64>,
    /// chela gave the price of only some of the work: `usd` is the least it was.
    usd_partial: bool,
    /// A job was stopped or cancelled after it had started, so it may have changed files.
    cut_short: bool,
    /// As [`Summary::checking`].
    checking: bool,
}

/// chela keeps only the start of a long answer.
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Shortened {
    /// chela has more of it in its own record.
    Kept,
    /// The rest was not kept.
    Lost,
}

#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub(crate) enum Reply {
    Status {
        availability: Availability,
    },
    Lists {
        lists: Vec<Summary>,
    },
    Created {
        id: String,
    },
    Detail {
        list: Box<Detail>,
    },
    Answer {
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        shortened: Option<Shortened>,
    },
    Ok,
    Problem {
        code: Problem,
    },
}

const FAILED: &str = "job_lists_failed";

#[cfg(unix)]
static DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// Where the lists live: a folder of their own in the app's per-user data dir.
pub(crate) fn init(app_data_dir: std::path::PathBuf) {
    #[cfg(unix)]
    let _ = DIR.set(app_data_dir.join("job-lists"));
    #[cfg(not(unix))]
    let _ = app_data_dir;
}

#[cfg(unix)]
fn drivers() -> &'static std::sync::Arc<drivers::Drivers> {
    static DRIVERS: std::sync::LazyLock<std::sync::Arc<drivers::Drivers>> =
        std::sync::LazyLock::new(Default::default);
    &DRIVERS
}

/// Quit: every run is killed now (`run::stop`), so its job stays resumable.
pub(crate) fn shutdown() {
    #[cfg(unix)]
    drivers().kill_all();
}

/// The one log line this module writes: two fixed words.
fn log(action: &'static str, code: &'static str) {
    let line = format!("chela-app: job_lists {action} {code}\n");
    #[cfg(all(test, target_os = "macos"))]
    tests::record(&line);
    crate::stop_log::warning(line);
}

/// The Job lists screen's command.
#[tauri::command]
pub(crate) async fn job_lists(
    window: WebviewWindow,
    request: Request,
) -> Result<Reply, &'static str> {
    let url = window.url().ok();
    if crate::picker::authorize(window.label(), url.as_ref(), crate::picker::granted()).is_err() {
        log("command", "refused");
        return Err(FAILED);
    }
    #[cfg(unix)]
    {
        let handle = window.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || service::live(&handle, request))
            .await
            .map_err(|_| FAILED)
    }
    #[cfg(not(unix))]
    {
        let _ = (window.app_handle(), request);
        Ok(Reply::Status {
            availability: Availability::Unsupported,
        })
    }
}
