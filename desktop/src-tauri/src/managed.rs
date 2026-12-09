use crate::life::{Life, VisiblePhase};
#[cfg(test)]
use chela_bridge::manager_owner::Dispatch;
use chela_bridge::{
    admission::{StartupFailures, TaskId},
    app::{
        Catalog, ChildObservation, Config, DEFAULT_SANDBOX, Disposition, MAX_RECENT_FOLDERS,
        Management, ModelId, SANDBOX_CHOICE, Startup, TaskCommand, TaskDriver, TaskPending,
        TaskPhase, TaskReady, TaskServer, TaskSnapshot, TaskStart, TaskStatus, Teardown,
        WorkFolder,
    },
};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};
use tokio::sync::watch;

struct Session {
    listener: TaskServer,
    config: Config,
    owner: Arc<Management>,
    terminal_watch: watch::Sender<()>,
    /// Folders of accepted creates, most recent first, seeded with the launch folder.
    /// Session memory only (plan PR7 D2).
    recent: VecDeque<WorkFolder>,
    /// The models a new task may choose (plan item 2, D1). Empty: no choice (a legacy `model`
    /// that fails the catalog's id rule). Fixed for the session.
    catalog: Catalog,
}

/// Logged once when a legacy default turns model choice off. Fixed text: never the id (#21).
const LEGACY_MODEL: &str =
    "chela-app: config.json model is not a catalog id; model choice is off\n";

/// `config.model` first, then `extras`. Extras that fail are an error (the settings validation
/// already refused them); without extras a legacy default gives the empty catalog and `warn`
/// receives the fixed `LEGACY_MODEL` line, so the lost choice is never silent (D2.4).
fn catalog(
    config: &Config,
    extras: &[String],
    warn: impl FnOnce(&'static str),
) -> chela_bridge::Result<Catalog> {
    match Catalog::new(&config.model, extras) {
        Ok(catalog) => Ok(catalog),
        Err(_) if extras.is_empty() => {
            warn(LEGACY_MODEL);
            Ok(Catalog::default())
        }
        Err(_) => Err(chela_bridge::error(
            "config.json: models has an invalid id or more than 7 entries",
        )
        .into()),
    }
}

/// Moves `folder` to the front, deduplicated by canonical path, keeping at most
/// [`MAX_RECENT_FOLDERS`].
fn remember(recent: &mut VecDeque<WorkFolder>, folder: &WorkFolder) {
    recent.retain(|known| known.path() != folder.path());
    recent.push_front(folder.clone());
    recent.truncate(MAX_RECENT_FOLDERS);
}

#[derive(Default)]
pub(crate) struct Managed(Mutex<Option<Session>>);

impl Managed {
    fn session(&self) -> MutexGuard<'_, Option<Session>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The listener binds before the application schedules its first child. `models` are the
    /// extra model ids of `config.json` (none from the environment).
    pub(crate) fn start(&self, config: Config, models: &[String]) -> chela_bridge::Result<()> {
        let catalog = catalog(&config, models, |line| {
            crate::stop_log::warning(line.into())
        })?;
        // The launch folder seeds the recents only if it passes the same checks as a chosen one.
        // Checked before the session lock is taken: it touches the filesystem.
        let mut recent = VecDeque::new();
        if let Some(folder) = config.cwd.to_str().and_then(|cwd| {
            let folder = chela_bridge::folder::resolve(cwd).ok()?;
            chela_bridge::folder::permit(folder.path(), DEFAULT_SANDBOX).ok()?;
            Some(folder)
        }) {
            recent.push_front(folder);
        }
        let mut session = self.session();
        if session.is_some() {
            return Err(chela_bridge::error("desktop task listener already started").into());
        }
        let ui = config
            .ui_dir
            .clone()
            .ok_or_else(|| chela_bridge::error("desktop UI unavailable"))?;
        let (listener, owner) = TaskServer::bind(ui)?;
        let (terminal_watch, _) = watch::channel(());
        *session = Some(Session {
            listener,
            owner: Arc::new(owner),
            config,
            terminal_watch,
            recent,
            catalog,
        });
        Ok(())
    }

    /// Whether this session's catalog offers `model`: `apply` re-checks what the carrier
    /// checked against the snapshot (defence in depth).
    pub(crate) fn offers(&self, model: &ModelId) -> bool {
        self.session()
            .as_ref()
            .is_some_and(|session| session.catalog.get(model.as_str()).is_some())
    }

    /// `start` was validated by the management carrier; the launch `Config` is never changed.
    pub(crate) fn prepare(&self, start: TaskStart) -> chela_bridge::Result<(Startup, TaskPending)> {
        let session = self.session();
        let session = session
            .as_ref()
            .ok_or_else(|| chela_bridge::error("desktop task listener closed"))?;
        session.listener.prepare(&session.config, start)
    }

    /// Records the folder of a create whose task became ready; the next `publish` carries it.
    pub(crate) fn note_accepted(&self, folder: &WorkFolder) {
        if let Some(session) = self.session().as_mut() {
            remember(&mut session.recent, folder);
        }
    }

    pub(crate) fn attach(
        &self,
        id: TaskId,
        startup: Startup,
        ready: TaskReady,
    ) -> Result<TaskDriver, (Startup, String)> {
        let session = self.session();
        let Some(session) = session.as_ref() else {
            return Err((startup, "desktop task listener closed".into()));
        };
        session
            .listener
            // Native task sockets are generation-scoped. The standalone Bridge
            // retains its own compatibility /ws listener and stopped replay.
            .attach(id.value(), false, startup, ready)
            .map_err(|refused| (refused.startup, refused.error.to_string()))
    }

    /// `None` terminates the runtime's scheduling loop. `Some(true)` only hints
    /// that the main thread may have work when its callback runs.
    pub(crate) fn has_queued(&self) -> Option<bool> {
        Some(self.session().as_ref()?.owner.has_queued())
    }

    /// Test-only: holds a reservation across async steps. Production claims through
    /// `run_next`, which never lets a reservation outlive the acting thread's call.
    #[cfg(test)]
    pub(crate) fn take_command(&self) -> Option<Dispatch> {
        self.session().as_ref()?.owner.try_dispatch()
    }

    /// Claim, apply and complete the next intent on the calling (acting) thread.
    pub(crate) fn run_next(&self, apply: impl FnOnce(&TaskCommand) -> Disposition) -> Option<bool> {
        // The session guard must not be held while `apply` runs: `apply` re-enters
        // `Managed` (prepare, publish), and the mutex is not reentrant.
        let owner = self.session().as_ref()?.owner.clone();
        owner.run_next(apply)
    }

    pub(crate) fn launch(&self) -> Option<(String, u16)> {
        let session = self.session();
        let listener = &session.as_ref()?.listener;
        Some((listener.url().to_owned(), listener.port()))
    }

    pub(crate) async fn observe_terminal(
        &self,
        life: &Life<Startup, TaskDriver, ChildObservation>,
        id: TaskId,
    ) {
        let Some(child) = life.observe_task(id) else {
            return;
        };
        let Some(mut shutdown) = self
            .session()
            .as_ref()
            .map(|session| session.terminal_watch.subscribe())
        else {
            return;
        };
        let end = tokio::select! {
            biased;
            _ = shutdown.changed() => return,
            end = child.terminal() => end,
        };
        if matches!(end, Teardown::Exited(_))
            && let Some(output) = life.observe_running(id, TaskDriver::managed_output)
        {
            tokio::select! {
                biased;
                _ = shutdown.changed() => return,
                () = output.wait_after_natural_exit() => {}
            }
        }
        if life.note_terminal(id, matches!(end, Teardown::Unconfirmed(_))) {
            // Project current state, including a concurrent Close or replacement.
            self.publish(life);
        }
    }

    pub(crate) fn publish(&self, life: &Life<Startup, TaskDriver, ChildObservation>) {
        let _ = life.with_snapshot(
            |id, request, phase| TaskStatus {
                task: id.value().into(),
                request: request.map(Into::into),
                phase: match phase {
                    VisiblePhase::Starting => TaskPhase::Starting,
                    VisiblePhase::Ready => TaskPhase::Ready,
                    VisiblePhase::Stopped => TaskPhase::Stopped,
                    VisiblePhase::Closing => TaskPhase::Closing,
                    VisiblePhase::Unconfirmed => TaskPhase::Unconfirmed,
                    VisiblePhase::Failed => TaskPhase::Failed,
                    VisiblePhase::FailedUnconfirmed => TaskPhase::FailedUnconfirmed,
                },
            },
            |tasks, failed| {
                if let Some(session) = self.session().as_ref() {
                    let _ = session.owner.publish(TaskSnapshot {
                        tasks,
                        failed: match failed {
                            StartupFailures::None => StartupFailures::None,
                            StartupFailures::One(id) => StartupFailures::One(id.value().into()),
                            StartupFailures::Two(ids) => {
                                StartupFailures::Two(ids.map(|id| id.value().into()))
                            }
                        },
                        recent_folders: session
                            .recent
                            .iter()
                            .map(|folder| folder.display().to_owned())
                            .collect(),
                        sandbox_choice: SANDBOX_CHOICE,
                        models: session.catalog.clone(),
                        // Saving choices comes with the desktop store (item 3b).
                        preferences: None,
                    });
                }
            },
        );
    }

    pub(crate) fn close_listener(&self) {
        let session = self.session().take();
        if let Some(session) = session {
            drop(session.terminal_watch);
            session.owner.close();
            session.listener.shutdown_blocking();
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests;

#[cfg(all(test, unix))]
mod model_tests;

#[cfg(test)]
mod recent_tests {
    use super::*;

    #[test]
    fn recents_are_most_recent_first_deduplicated_by_canonical_path_and_bounded() {
        let dirs: Vec<_> = (0..7).map(|_| tempfile::tempdir().unwrap()).collect();
        let folder =
            |i: usize| chela_bridge::folder::resolve(dirs[i].path().to_str().unwrap()).unwrap();
        let mut recent = VecDeque::new();
        for i in 0..3 {
            remember(&mut recent, &folder(i));
        }
        // The same folder through another spelling moves to the front, once.
        let again =
            chela_bridge::folder::resolve(&format!("{}/.", dirs[0].path().display())).unwrap();
        remember(&mut recent, &again);
        let paths =
            |r: &VecDeque<WorkFolder>| r.iter().map(|f| f.path().to_owned()).collect::<Vec<_>>();
        assert_eq!(
            paths(&recent),
            [folder(0), folder(2), folder(1)].map(|f| f.path().to_owned())
        );
        for i in 3..7 {
            remember(&mut recent, &folder(i));
        }
        assert_eq!(recent.len(), MAX_RECENT_FOLDERS);
        assert_eq!(
            paths(&recent),
            [6, 5, 4, 3, 0].map(|i| folder(i).path().to_owned())
        );
    }
}
