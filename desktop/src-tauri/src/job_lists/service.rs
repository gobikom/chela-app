//! What each request does. [`Cx`] holds everything that comes from the running app, so the tests
//! drive the same code with a fake chela.
use super::drivers::{Drivers, Exit, Follow, STOP_WAIT, Sight, StartError, View};
use super::engine::{self, Lease, Reported, Row, Status};
use super::settings::Settings;
use super::store::{self, Ended, Meta, Store, TooBig};
use super::{
    Availability, Detail, DriverState, Helper, Job, JobStatus, ListState, Problem, Reply, Request,
    RunProblem, StopCause, Summary, log,
};
use crate::keys::KeyProvider;
use crate::notify::Lang;
use chela_bridge::folder::{self, FolderError};
use chela_bridge::wire::SandboxPreset;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(super) const MAX_JOBS: usize = 500;
const MAX_NAME: usize = 200;

const STOPPED: &str = "stopped";

/// What chela says about the jobs of a list this app is not running.
#[derive(PartialEq, Eq)]
enum Closed {
    /// Some job is, or may be, still open.
    Unconfirmed,
    /// chela never took the list in.
    NeverTaken,
    /// Every job in its record is closed.
    All,
}

type Env = Option<(&'static str, String)>;
type Preflight<'a> = &'a dyn Fn(&Path, &Path, &str, &Env) -> Result<(), Problem>;

pub(super) struct Cx<'a> {
    pub store: Store,
    pub drivers: &'a Arc<Drivers>,
    pub exe: Option<PathBuf>,
    /// The app's own `CLAUDE_BIN` and home folder, from which a run's `claude` is found as a chat's is.
    pub claude_bin: Option<std::ffi::OsString>,
    pub home: Option<PathBuf>,
    pub settings: Settings,
    pub read_only: bool,
    pub default_model: String,
    pub offered: &'a dyn Fn(&str) -> bool,
    pub saved_key: &'a dyn Fn(KeyProvider) -> Option<String>,
    /// Starts chela as a chat would and stops it: signed out is found before the list starts.
    pub preflight: Preflight<'a>,
}

/// The request against the running app.
pub(super) fn live(handle: &tauri::AppHandle, request: Request) -> Reply {
    let Some(dir) = super::DIR
        .get()
        .filter(|_| crate::chat_history::supported())
    else {
        return Reply::Status {
            availability: Availability::Unsupported,
        };
    };
    let managed = crate::run::managed(handle);
    let default_model = managed
        .config_models()
        .into_iter()
        .next()
        .unwrap_or_default();
    let fallback = default_model.clone();
    let cx = Cx {
        store: Store::new(dir.clone()),
        drivers: super::drivers(),
        exe: managed
            .chela_path()
            .and_then(|p| chela_bridge::wire::resolve_chela(&p)),
        claude_bin: std::env::var_os("CLAUDE_BIN"),
        home: chela_bridge::wire::home_dir(),
        settings: Settings::from_env(),
        read_only: managed.safety_read_only(),
        default_model,
        offered: &|model| model == fallback || managed.catalog_has(model),
        saved_key: &|provider| {
            if !crate::keys::supported() {
                return None;
            }
            let key = crate::keys::default_store().get(provider).ok().flatten()?;
            Some(key.expose().to_owned())
        },
        preflight: &|exe, cwd, model, env| {
            let extra: Vec<(&'static str, String)> = env.iter().cloned().collect();
            tauri::async_runtime::block_on(chela_bridge::wire::preflight(exe, cwd, model, &extra))
                .map_err(|e| start_problem(&e.to_string()))
        },
    };
    cx.handle(request)
}

/// A failed start as a closed problem. chela's text is only searched for its own fixed codes.
fn start_problem(error: &str) -> Problem {
    if ["provider_auth", "token_expired"]
        .iter()
        .any(|code| error.contains(code))
    {
        Problem::SignIn
    } else if error.contains("provider_init") || error.contains("model") {
        Problem::ModelUnavailable
    } else {
        Problem::StartFailed
    }
}

fn folder_problem(error: FolderError) -> Problem {
    match error {
        FolderError::Missing | FolderError::NotAFolder => Problem::FolderMissing,
        FolderError::NotAllowed | FolderError::NotOrdinary => Problem::FolderNotAllowed,
        FolderError::Shared => Problem::FolderShared,
        FolderError::Unavailable | FolderError::Busy => Problem::FolderUnavailable,
    }
}

/// The folder as a chat's is checked, then in the canonical form chela keys its tasks by.
fn work_folder(raw: &str) -> Result<PathBuf, Problem> {
    let folder = folder::resolve(raw).map_err(folder_problem)?;
    folder::permit(folder.path(), Some(SandboxPreset::WorkspaceWrite)).map_err(folder_problem)?;
    Ok(folder.path().to_path_buf())
}

struct Loaded {
    meta: Meta,
    jobs: Vec<String>,
}

/// What a report says about a list that is not running.
/// Reasons with which a job's first attempt ended before it could do anything.
const NO_WORK: [&str; 3] = ["refused", "model_unavailable", "provider_auth"];

fn settled(meta: &Meta, rows: &[Option<&Row>]) -> ListState {
    if meta.dropped {
        return ListState::Finished;
    }
    if rows
        .iter()
        .any(|r| r.is_some_and(|r| r.status == Status::Waiting))
    {
        ListState::Waiting
    } else if rows.iter().all(|r| r.is_some_and(|r| r.status.ended())) {
        ListState::Finished
    } else {
        ListState::Stopped
    }
}

impl Cx<'_> {
    pub(super) fn handle(&self, request: Request) -> Reply {
        let (action, done) = match request {
            Request::Status => (
                "status",
                Ok(Reply::Status {
                    availability: self.availability(),
                }),
            ),
            Request::List => ("list", self.list()),
            Request::Create {
                name,
                folder,
                model,
                helper,
                at_once,
                jobs,
                lang,
            } => (
                "create",
                self.create(name, &folder, model, helper, at_once, jobs, lang),
            ),
            Request::Folder { folder } => ("folder", self.folder(&folder)),
            Request::Detail { id } => ("detail", self.detail(&id)),
            Request::Answer { id, job } => ("answer", self.answer(&id, job)),
            Request::Continue { id, lang } => ("continue", self.go_on(&id, lang)),
            Request::Stop { id } => ("stop", self.stop(&id)),
            Request::Cancel { id, job } => ("cancel", self.cancel(&id, job)),
            Request::Deny { id, job } => ("deny", self.deny(&id, job)),
            Request::Drop { id } => ("drop", self.drop_rest(&id)),
            Request::Remove { id, anyway } => ("remove", self.remove(&id, anyway)),
        };
        done.unwrap_or_else(|code| {
            log(action, code_word(code));
            Reply::Problem { code }
        })
    }

    /// Whether a list can be started or continued now.
    fn availability(&self) -> Availability {
        match self.exe.as_deref().and_then(engine::new_enough) {
            None => Availability::NoChela,
            Some(false) => Availability::OldChela,
            // No list is started by a chela that cannot be told to run no commands.
            Some(true) if !self.exe.as_deref().is_some_and(engine::denies_commands) => {
                Availability::OldChela
            }
            // `orchestrate` takes no sandbox, so it cannot keep a Read only promise.
            Some(true) if self.read_only => Availability::ReadOnly,
            Some(true) => Availability::Ready,
        }
    }

    fn holds_settings(&self, raw: &str) -> bool {
        folder::resolve(raw).is_ok_and(|f| self.settings.inside(f.path(), self.home.as_deref()))
    }

    /// The folder a run may start in: a chat's rules, and none of the settings.
    fn start_folder(&self, raw: &str) -> Result<PathBuf, Problem> {
        // First, so that the home folder is refused for this reason and not as a chat would.
        if self.holds_settings(raw) {
            return Err(Problem::FolderSettings);
        }
        work_folder(raw)
    }

    /// Every other fault of a folder is said when the list is started.
    fn folder(&self, raw: &str) -> Result<Reply, Problem> {
        if self.holds_settings(raw) {
            return Err(Problem::FolderSettings);
        }
        Ok(Reply::Ok)
    }

    fn may_start(&self) -> Result<&Path, Problem> {
        match self.availability() {
            Availability::Ready => self.exe.as_deref().ok_or(Problem::NoChela),
            Availability::ReadOnly => Err(Problem::ReadOnly),
            Availability::OldChela => Err(Problem::OldChela),
            Availability::NoChela | Availability::Unsupported => Err(Problem::NoChela),
        }
    }

    fn exe(&self) -> Result<&Path, Problem> {
        self.exe.as_deref().ok_or(Problem::NoChela)
    }

    fn load(&self, id: &str) -> Result<Loaded, Problem> {
        if !store::valid_id(id) {
            return Err(Problem::NotFound);
        }
        let meta = self.store.meta(id).map_err(|_| Problem::NotFound)?;
        let jobs = self.store.jobs(id).map_err(|_| Problem::NotFound)?;
        Ok(Loaded { meta, jobs })
    }

    fn report(&self, id: &str, meta: &Meta) -> Reported {
        match (self.exe.as_deref(), work_folder(&meta.folder)) {
            (Some(exe), Ok(cwd)) => engine::report(exe, &cwd, id),
            _ => Reported::Failed,
        }
    }

    /// The row of job `n` and where to reach it.
    fn row(&self, id: &str, n: u32) -> Result<(PathBuf, Row), Problem> {
        let loaded = self.load(id)?;
        let cwd = work_folder(&loaded.meta.folder)?;
        let Reported::Report(mut report) = engine::report(self.exe()?, &cwd, id) else {
            return Err(Problem::Failed);
        };
        let row = report
            .rows
            .remove(&store::key(n))
            .ok_or(Problem::NotFound)?;
        Ok((cwd, row))
    }

    fn summary(&self, id: String) -> Summary {
        // Before meta, as in [`Self::detail`].
        let view = self.drivers.view(&id);
        let Ok(loaded) = self.load(&id) else {
            // Listed with what can still be read, so it can be removed with its job text.
            let meta = self.store.meta(&id).ok();
            return Summary {
                id,
                name: meta.as_ref().map(|m| m.name.clone()).unwrap_or_default(),
                folder: meta.map(|m| m.folder).unwrap_or_default(),
                state: ListState::Unreadable,
                total: 0,
                done: 0,
                failed: 0,
                cancelled: 0,
                waiting: 0,
                checking: false,
            };
        };
        let (meta, total) = (&loaded.meta, loaded.jobs.len() as u32);
        let mut summary = Summary {
            id,
            name: meta.name.clone(),
            folder: meta.folder.clone(),
            state: ListState::Unknown,
            total,
            done: 0,
            failed: 0,
            cancelled: 0,
            waiting: 0,
            checking: false,
        };
        if !view.running
            && let Some(ended) = meta.ended
        {
            summary.state = ListState::Finished;
            (summary.done, summary.failed) = (ended.done, ended.failed);
            summary.cancelled = ended.cancelled;
            return summary;
        }
        let reported = self.report(&summary.id, meta);
        let report = match &reported {
            Reported::Report(report) => Some(report),
            Reported::NoBatch => None,
            Reported::Failed => {
                if view.running {
                    summary.state = ListState::Running;
                } else {
                    let follow = self.follow(&summary.id, meta, &[], true);
                    if follow.elsewhere {
                        summary.state = ListState::Elsewhere;
                    }
                    summary.checking = follow.checking;
                }
                return summary;
            }
        };
        let rows: Vec<Option<&Row>> = (1..=total)
            .map(|n| report.and_then(|r| r.rows.get(&store::key(n))))
            .collect();
        let count = |status| {
            rows.iter()
                .filter(|r| r.is_some_and(|r| r.status == status))
                .count() as u32
        };
        summary.done = count(Status::Done);
        summary.failed = count(Status::Failed) + count(Status::Stuck);
        summary.cancelled = count(Status::Cancelled);
        summary.waiting = count(Status::Waiting);
        summary.state = if view.running {
            ListState::Running
        } else {
            let follow = self.follow(&summary.id, meta, &rows, false);
            summary.checking = follow.checking;
            if follow.elsewhere {
                ListState::Elsewhere
            } else if follow.unsure {
                ListState::Unknown
            } else {
                settled(meta, &rows)
            }
        };
        if summary.state == ListState::Finished && report.is_some() {
            let ended = Ended {
                done: summary.done,
                failed: summary.failed,
                cancelled: summary.cancelled,
                total,
            };
            self.keep_ended(&summary.id, ended);
        }
        summary
    }

    /// What this read shows of a run this app is not running: after a crash or a force quit
    /// chela goes on. Looked for only while a run's end is not recorded.
    fn follow(&self, id: &str, meta: &Meta, rows: &[Option<&Row>], unknown: bool) -> Follow {
        let sight = if !meta.running || meta.dropped || meta.ended.is_some() {
            Sight::Over
        } else if unknown {
            Sight::Unknown
        } else {
            self.sight(meta, rows)
        };
        self.drivers.follow(id, sight, engine::alive)
    }

    fn sight(&self, meta: &Meta, rows: &[Option<&Row>]) -> Sight {
        let left = |r: &Option<&Row>| {
            r.is_none_or(|r| matches!(r.status, Status::Queued | Status::Active))
        };
        if !rows.iter().any(left) {
            return Sight::Over;
        }
        let (Some(exe), Ok(cwd)) = (self.exe.as_deref(), work_folder(&meta.folder)) else {
            return Sight::Unknown;
        };
        let mut sight = Sight::Quiet;
        for row in rows.iter().flatten() {
            if row.status == Status::Active {
                match engine::lease(exe, &cwd, row.id) {
                    Lease::Held(pid) => return Sight::Working(pid),
                    Lease::Unknown => sight = Sight::Unknown,
                    Lease::Free => {}
                }
            }
        }
        sight
    }

    fn keep_ended(&self, id: &str, ended: Ended) {
        // Only a shortcut for the list screen: a failed write costs one more report.
        let _ = self.store.update(id, |meta| {
            meta.ended = Some(ended);
            meta.running = false;
        });
    }

    fn list(&self) -> Result<Reply, Problem> {
        let ids = self.store.ids().map_err(|_| Problem::Failed)?;
        let mut found: Vec<(u64, Summary)> = ids
            .into_iter()
            .map(|id| {
                // One with no readable date comes first, where it is seen.
                let created = self.store.meta(&id).map_or(u64::MAX, |m| m.created_ms);
                (created, self.summary(id))
            })
            .collect();
        found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));
        Ok(Reply::Lists {
            lists: found.into_iter().map(|(_, s)| s).collect(),
        })
    }

    fn detail(&self, id: &str) -> Result<Reply, Problem> {
        // The driver before meta and report: a run that ends between the reads shows as running
        // once more, and the next poll settles it. The other order could call a finished list
        // interrupted.
        let view = self.drivers.view(id);
        let Loaded { meta, jobs } = self.load(id)?;
        let reported = self.report(id, &meta);
        let report = match &reported {
            Reported::Report(report) => Some(report),
            _ => None,
        };
        let unknown = matches!(reported, Reported::Failed);
        let rows: Vec<Option<&Row>> = (1..=jobs.len() as u32)
            .map(|n| report.and_then(|r| r.rows.get(&store::key(n))))
            .collect();
        let tokens = rows.iter().flatten().map(|r| r.tokens).sum();
        let follow = if view.running {
            Follow::default()
        } else {
            self.follow(id, &meta, &rows, unknown)
        };
        let state = if view.running {
            ListState::Running
        } else if meta.ended.is_some() {
            ListState::Finished
        } else if follow.elsewhere {
            ListState::Elsewhere
        } else if unknown || follow.unsure {
            ListState::Unknown
        } else {
            settled(&meta, &rows)
        };
        let driver = match (view.running, view.stopping) {
            (false, _) => DriverState::None,
            (true, true) => DriverState::Stopping,
            (true, false) if matches!(reported, Reported::NoBatch) => DriverState::Starting,
            (true, false) => DriverState::Running,
        };
        let jobs: Vec<Job> = jobs
            .into_iter()
            .enumerate()
            .map(|(at, text)| {
                let n = at as u32 + 1;
                let row = rows[at];
                let elsewhere = state == ListState::Elsewhere;
                let unsure = unknown || follow.unsure;
                let status = job_status(n, row, &view, &meta, unsure, elsewhere);
                Job {
                    n,
                    text,
                    status,
                    reason: row
                        .filter(|_| matches!(status, JobStatus::Failed | JobStatus::Stuck))
                        .and_then(|r| r.reason)
                        // chela says "stopped" for a run it ended itself too.
                        .map(|reason| {
                            let by_person = meta.stopped || meta.stopped_jobs.contains(&n);
                            if reason == STOPPED && !by_person {
                                "ended_early"
                            } else {
                                reason
                            }
                        }),
                }
            })
            .collect();
        if state == ListState::Finished && meta.ended.is_none() && report.is_some() {
            let count = |wanted: &[JobStatus]| {
                jobs.iter().filter(|j| wanted.contains(&j.status)).count() as u32
            };
            let ended = Ended {
                done: count(&[JobStatus::Done]),
                failed: count(&[JobStatus::Failed, JobStatus::Stuck]),
                cancelled: count(&[JobStatus::Cancelled]),
                total: jobs.len() as u32,
            };
            self.keep_ended(id, ended);
        }
        let stop_cause = match state {
            ListState::Stopped | ListState::Waiting if meta.stopped => Some(StopCause::Stopped),
            ListState::Stopped | ListState::Waiting if meta.running => Some(StopCause::Closed),
            ListState::Stopped => Some(StopCause::Ended),
            _ => None,
        };
        // What Busy said is over once that work is seen or done, or has not been seen for a while.
        let busy_over = state == ListState::Finished || follow.elsewhere || !follow.checking;
        if busy_over {
            self.drivers.forget_busy(id, view.ran);
        }
        let run_problem = match view.exit {
            Some(Exit::Busy) => (!busy_over).then_some(RunProblem::BusyElsewhere),
            // A list with every job closed ran, whatever chela's exit code was. One that cannot
            // be read may have.
            Some(Exit::Failed) => (!matches!(state, ListState::Finished | ListState::Unknown))
                .then_some(RunProblem::CouldNotRun),
            Some(Exit::Refused) => Some(RunProblem::FolderSettings),
            Some(Exit::Ran) | None => None,
        };
        let folder_refused =
            !view.running && state != ListState::Finished && self.holds_settings(&meta.folder);
        // A job that started and did not finish may have changed files.
        let cut_short = jobs.iter().zip(&rows).any(|(job, row)| {
            let attempt = row.map_or(0, |r| r.attempt);
            // Of an earlier attempt the last reason says nothing.
            let worked =
                attempt > 1 || !matches!(job.reason, Some(reason) if NO_WORK.contains(&reason));
            matches!(job.reason, Some(STOPPED | "ended_early"))
                || (attempt > 0
                    && worked
                    && matches!(
                        job.status,
                        JobStatus::Failed | JobStatus::Stuck | JobStatus::Cancelled
                    ))
        });
        Ok(Reply::Detail {
            list: Box::new(Detail {
                id: id.to_owned(),
                name: meta.name,
                folder: meta.folder,
                model: meta.model,
                helper: meta.helper,
                at_once: meta.at_once,
                state,
                driver,
                stop_cause,
                run_problem,
                folder_refused,
                jobs,
                tokens,
                usd: report.and_then(|r| r.usd),
                usd_partial: report.is_some_and(|r| r.usd_partial),
                cut_short,
                checking: follow.checking,
            }),
        })
    }

    #[allow(clippy::too_many_arguments)] // the fields of one closed request
    fn create(
        &self,
        name: String,
        folder: &str,
        model: Option<String>,
        helper: Helper,
        at_once: u8,
        jobs: Vec<String>,
        lang: Lang,
    ) -> Result<Reply, Problem> {
        let exe = self.may_start()?;
        let name = name.trim().to_owned();
        if name.is_empty() || name.chars().count() > MAX_NAME || name.chars().any(char::is_control)
        {
            return Err(Problem::Invalid);
        }
        if jobs.len() > MAX_JOBS {
            return Err(Problem::TooManyJobs);
        }
        let jobs: Vec<String> = jobs.iter().map(|j| j.trim().to_owned()).collect();
        if jobs.is_empty() || jobs.iter().any(|j| j.is_empty() || j.contains('\0')) {
            return Err(Problem::Invalid);
        }
        if !matches!(at_once, 1 | 2 | 4) {
            return Err(Problem::Invalid);
        }
        let model = model.unwrap_or_else(|| self.default_model.clone());
        if model.is_empty() || !(self.offered)(&model) {
            return Err(Problem::ModelUnavailable);
        }
        let cwd = self.start_folder(folder)?;
        let shown = cwd.to_str().ok_or(Problem::FolderUnavailable)?.to_owned();
        let ids = self.store.ids().map_err(|_| Problem::SaveFailed)?;
        if ids.len() >= store::MAX_LISTS {
            return Err(Problem::TooManyLists);
        }
        let id = store::new_id().map_err(|_| Problem::SaveFailed)?;
        let batch = store::batch_bytes(&id, helper, &jobs).map_err(|e| match e {
            TooBig::Job => Problem::JobTooBig,
            TooBig::List => Problem::ListTooBig,
        })?;
        let env = self.key_for(&model);
        (self.preflight)(exe, &cwd, &model, &env)?;
        let meta = Meta {
            name,
            folder: shown,
            model,
            helper,
            at_once,
            created_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_millis() as u64),
            running: true,
            stopped: false,
            dropped: false,
            stopped_jobs: Vec::new(),
            ended: None,
        };
        // The list is visible from its first file on: nothing removes it before its run exists.
        let lock = self.drivers.list_lock(&id);
        let _held = self.drivers.hold(&lock);
        if self.store.create(&id, &batch, &meta).is_err() {
            let _ = self.store.remove(&id);
            return Err(Problem::SaveFailed);
        }
        if let Err(problem) = self.spawn(exe, &cwd, &id, &meta, env, HashMap::new(), lang) {
            let _ = self.store.remove(&id);
            return Err(problem);
        }
        Ok(Reply::Created { id })
    }

    /// The app's saved key for this model's provider, under that provider's name.
    fn key_for(&self, model: &str) -> Env {
        let provider = KeyProvider::of_model(model)?;
        Some((provider.env(), (self.saved_key)(provider)?))
    }

    #[allow(clippy::too_many_arguments)] // one start, all of it from the caller's checks
    fn spawn(
        &self,
        exe: &Path,
        cwd: &Path,
        id: &str,
        meta: &Meta,
        env: Env,
        resumed: HashMap<u32, u64>,
        lang: Lang,
    ) -> Result<(), Problem> {
        // Checked again right before the spawn, as a chat's folder is.
        let pinned = folder::pin(cwd).map_err(|_| Problem::FolderUnavailable)?;
        let mut command = engine::command(exe, cwd);
        let keep = KeyProvider::of_model(&meta.model).map(KeyProvider::env);
        engine::key_env(&mut command, keep, env);
        chela_bridge::wire::apply_claude_bin(
            &mut command,
            self.claude_bin.as_deref(),
            self.home.as_deref(),
        );
        command
            .env("CHELA_MODEL", &meta.model)
            .args(["orchestrate", "--batch"])
            .arg(self.store.batch_path(id))
            // Start and Continue alike: no command, process or session tool in any job.
            .arg("--no-commands")
            .args(["--max-parallel", &meta.at_once.to_string()]);
        let (store, ended_id) = (self.store.clone(), id.to_owned());
        let total = self.store.jobs(id).map_err(|_| Problem::SaveFailed)?.len() as u32;
        let (report_exe, report_cwd, report_id) =
            (exe.to_path_buf(), cwd.to_path_buf(), id.to_owned());
        let settled = Box::new(move || {
            let Reported::Report(report) = engine::report(&report_exe, &report_cwd, &report_id)
            else {
                return false;
            };
            (1..=total).all(|n| {
                let row = report.rows.get(&store::key(n));
                row.is_some_and(|r| r.status.ended())
            })
        });
        let started = self.drivers.start(
            id,
            command,
            resumed,
            lang,
            || {
                self.store
                    .update(id, |m| {
                        m.running = true;
                        m.stopped = false;
                        m.ended = None;
                    })
                    .is_ok()
            },
            settled,
            Box::new(move |exit| {
                match exit {
                    Exit::Failed => log("run", "failed"),
                    Exit::Refused => log("run", "folder_settings"),
                    Exit::Busy | Exit::Ran => {}
                }
                // Busy: another chela still drives the list, so it is not known to be still.
                if exit != Exit::Busy && store.update(&ended_id, |m| m.running = false).is_err() {
                    log("run", "save_failed");
                }
            }),
        );
        drop(pinned);
        // No run exists: the list is as it was, not one cut off while running.
        if matches!(started, Err(StartError::Spawn)) {
            let restored = self.store.update(id, |m| {
                m.running = meta.running;
                m.stopped = meta.stopped;
                m.ended = meta.ended;
            });
            if restored.is_err() {
                log("run", "save_failed");
            }
        }
        started.map_err(|e| match e {
            StartError::Running => Problem::Running,
            StartError::Closed | StartError::Spawn => Problem::StartFailed,
        })
    }

    fn go_on(&self, id: &str, lang: Lang) -> Result<Reply, Problem> {
        if !store::valid_id(id) {
            return Err(Problem::NotFound);
        }
        let lock = self.drivers.list_lock(id);
        let _held = self.drivers.hold(&lock);
        let exe = self.may_start()?;
        let Loaded { meta, jobs } = self.load(id)?;
        if self.drivers.view(id).running {
            return Err(Problem::Running);
        }
        if meta.dropped {
            return Err(Problem::Invalid);
        }
        if !(self.offered)(&meta.model) {
            return Err(Problem::ModelUnavailable);
        }
        let cwd = self.start_folder(&meta.folder)?;
        // chela keys the tasks by folder: under another path the whole list would run again.
        if cwd.to_str() != Some(meta.folder.as_str()) {
            return Err(Problem::FolderUnavailable);
        }
        let resumed = match engine::report(exe, &cwd, id) {
            Reported::Report(report) => {
                if meta.stopped {
                    let ended: Vec<u32> = (1..=jobs.len() as u32)
                        .filter(|n| {
                            let row = report.rows.get(&store::key(*n));
                            row.and_then(|r| r.reason) == Some(STOPPED)
                        })
                        .collect();
                    self.store
                        .update(id, |m| m.stopped_jobs.extend(ended))
                        .map_err(|_| Problem::SaveFailed)?;
                }
                (1..=jobs.len() as u32)
                    .filter_map(|n| {
                        let row = report.rows.get(&store::key(n))?;
                        (row.status == Status::Active).then_some((n, row.attempt))
                    })
                    .collect()
            }
            Reported::NoBatch => HashMap::new(),
            Reported::Failed => return Err(Problem::Failed),
        };
        let env = self.key_for(&meta.model);
        (self.preflight)(exe, &cwd, &meta.model, &env)?;
        self.spawn(exe, &cwd, id, &meta, env, resumed, lang)?;
        Ok(Reply::Ok)
    }

    fn stop(&self, id: &str) -> Result<Reply, Problem> {
        self.load(id)?;
        if self.drivers.view(id).running {
            self.store
                .update(id, |m| m.stopped = true)
                .map_err(|_| Problem::SaveFailed)?;
            self.drivers.stop(id, STOP_WAIT);
        }
        Ok(Reply::Ok)
    }

    fn cancel(&self, id: &str, n: u32) -> Result<Reply, Problem> {
        let (cwd, row) = self.row(id, n)?;
        if row.status.is_final() {
            return Ok(Reply::Ok);
        }
        self.drivers.set_cancelling(id, n, true);
        if !engine::cancel(self.exe()?, &cwd, row.id, row.status == Status::Active) {
            self.drivers.set_cancelling(id, n, false);
            return Err(Problem::Failed);
        }
        // The kept end counts are out of date now.
        let _ = self.store.update(id, |m| m.ended = None);
        Ok(Reply::Ok)
    }

    fn deny(&self, id: &str, n: u32) -> Result<Reply, Problem> {
        let (cwd, row) = self.row(id, n)?;
        if row.status != Status::Waiting || !engine::deny(self.exe()?, &cwd, row.id) {
            return Err(Problem::Failed);
        }
        Ok(Reply::Ok)
    }

    fn drop_rest(&self, id: &str) -> Result<Reply, Problem> {
        if !store::valid_id(id) {
            return Err(Problem::NotFound);
        }
        let lock = self.drivers.list_lock(id);
        let _held = self.drivers.hold(&lock);
        let Loaded { meta, jobs } = self.load(id)?;
        if self.drivers.view(id).running {
            return Err(Problem::Running);
        }
        work_folder(&meta.folder)?;
        self.exe()?;
        let total = jobs.len() as u32;
        // Nothing is written unless chela confirms it: Remove relies on `running`.
        match self.close_jobs(id, &meta) {
            Closed::Unconfirmed => Err(Problem::StillOpen),
            Closed::NeverTaken => self.save(id, |m| {
                m.dropped = true;
                m.running = false;
                m.ended = Some(Ended {
                    done: 0,
                    failed: 0,
                    cancelled: total,
                    total,
                });
            }),
            Closed::All => self.save(id, |m| m.running = false),
        }
    }

    fn save(&self, id: &str, change: impl FnOnce(&mut Meta)) -> Result<Reply, Problem> {
        self.store
            .update(id, change)
            .map_err(|_| Problem::SaveFailed)?;
        Ok(Reply::Ok)
    }

    fn answer(&self, id: &str, n: u32) -> Result<Reply, Problem> {
        let (cwd, row) = self.row(id, n)?;
        let (text, shortened) = engine::answer(self.exe()?, &cwd, row.id).ok_or(Problem::Failed)?;
        Ok(Reply::Answer { text, shortened })
    }

    fn remove(&self, id: &str, anyway: bool) -> Result<Reply, Problem> {
        if !store::valid_id(id) {
            return Err(Problem::NotFound);
        }
        let lock = self.drivers.list_lock(id);
        let _held = self.drivers.hold(&lock);
        if self.drivers.view(id).running {
            return Err(Problem::Running);
        }
        let meta = self.store.meta(id);
        if anyway {
            // Only for a cut-off list, the one kind that can be kept for want of chela's word.
            if !meta.is_ok_and(|m| m.running && m.ended.is_none()) {
                return Err(Problem::Invalid);
            }
        // Without a readable meta there is no folder to ask chela about.
        } else if let Ok(meta) = meta
            && meta.ended.is_none()
        {
            // A run whose end was never recorded (the app crashed or was quit, or another chela
            // drives the list) may still have helpers at work: the list stays until chela's record
            // shows every job closed. A helper notices a forced cancel at its next lease check, so
            // it can go on for a few seconds after that. After a recorded end none can be at work,
            // so chela's answer is not needed to remove the list.
            if self.close_jobs(id, &meta) == Closed::Unconfirmed && meta.running {
                return Err(Problem::NotConfirmed);
            }
        }
        self.store.remove(id).map_err(|_| Problem::SaveFailed)?;
        Ok(Reply::Ok)
    }

    /// Cancels every job of a list this app is not running that is not closed, and asks again.
    /// chela keys its record by folder, so only the folder the list was started in can answer;
    /// and while a run's end is not recorded, "no such batch" proves nothing about its helpers.
    fn close_jobs(&self, id: &str, meta: &Meta) -> Closed {
        let (Some(exe), Ok(cwd)) = (self.exe.as_deref(), work_folder(&meta.folder)) else {
            return Closed::Unconfirmed;
        };
        if cwd.to_str() != Some(meta.folder.as_str()) {
            return Closed::Unconfirmed;
        }
        let report = match engine::report(exe, &cwd, id) {
            Reported::Report(report) => report,
            Reported::NoBatch if !meta.running => return Closed::NeverTaken,
            Reported::NoBatch | Reported::Failed => return Closed::Unconfirmed,
        };
        let mut open: Vec<&Row> = report
            .rows
            .values()
            .filter(|r| !r.status.is_final())
            .collect();
        if open.is_empty() {
            return Closed::All;
        }
        open.sort_by_key(|r| r.id);
        for row in open {
            // A refusal can be a job that just ended: the next report decides.
            engine::cancel(exe, &cwd, row.id, row.status == Status::Active);
        }
        match engine::report(exe, &cwd, id) {
            Reported::Report(after) if after.rows.values().all(|r| r.status.is_final()) => {
                Closed::All
            }
            _ => Closed::Unconfirmed,
        }
    }
}

/// `held`: a worker this app is not running has the list. `unknown`: chela could not be asked.
fn job_status(
    n: u32,
    row: Option<&Row>,
    view: &View,
    meta: &Meta,
    unknown: bool,
    held: bool,
) -> JobStatus {
    let Some(row) = row else {
        return match (meta.dropped, unknown) {
            (true, _) => JobStatus::Cancelled,
            (_, true) => JobStatus::Unknown,
            _ => JobStatus::Queued,
        };
    };
    if !row.status.is_final() && view.cancelling.contains(&n) {
        return JobStatus::Cancelling;
    }
    match row.status {
        Status::Active if !view.running && !held && unknown => JobStatus::Unknown,
        Status::Active if !view.running && !held => JobStatus::Interrupted,
        Status::Active if view.resumed.get(&n) == Some(&row.attempt) => JobStatus::Restarting,
        Status::Active => JobStatus::Active,
        Status::Queued => JobStatus::Queued,
        Status::Done => JobStatus::Done,
        Status::Failed => JobStatus::Failed,
        Status::Cancelled => JobStatus::Cancelled,
        Status::Waiting => JobStatus::Waiting,
        Status::Stuck => JobStatus::Stuck,
    }
}

fn code_word(problem: Problem) -> &'static str {
    match problem {
        Problem::Invalid => "invalid",
        Problem::TooManyJobs => "too_many_jobs",
        Problem::JobTooBig => "job_too_big",
        Problem::ListTooBig => "list_too_big",
        Problem::TooManyLists => "too_many_lists",
        Problem::FolderMissing => "folder_missing",
        Problem::FolderNotAllowed => "folder_not_allowed",
        Problem::FolderShared => "folder_shared",
        Problem::FolderUnavailable => "folder_unavailable",
        Problem::FolderSettings => "folder_settings",
        Problem::ModelUnavailable => "model_unavailable",
        Problem::SignIn => "sign_in",
        Problem::StartFailed => "start_failed",
        Problem::SaveFailed => "save_failed",
        Problem::ReadOnly => "read_only",
        Problem::NoChela => "no_chela",
        Problem::OldChela => "old_chela",
        Problem::NotFound => "not_found",
        Problem::Running => "running",
        Problem::NotConfirmed => "not_confirmed",
        Problem::StillOpen => "still_open",
        Problem::Failed => "failed",
    }
}
