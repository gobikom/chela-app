use crate::life::{Life, VisiblePhase};
#[cfg(test)]
use chela_bridge::manager_owner::Dispatch;
use chela_bridge::{
    admission::{StartupFailures, TaskId},
    app::{
        ChildObservation, Config, Disposition, Management, Startup, TaskCommand, TaskDriver,
        TaskPending, TaskPhase, TaskReady, TaskServer, TaskSnapshot, TaskStatus, Teardown,
    },
};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio::sync::watch;

struct Session {
    listener: TaskServer,
    config: Config,
    owner: Arc<Management>,
    terminal_watch: watch::Sender<()>,
}

#[derive(Default)]
pub(crate) struct Managed(Mutex<Option<Session>>);

impl Managed {
    fn session(&self) -> MutexGuard<'_, Option<Session>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The listener binds before the application schedules its first child.
    pub(crate) fn start(&self, config: Config) -> chela_bridge::Result<()> {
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
        });
        Ok(())
    }

    pub(crate) fn prepare(&self) -> chela_bridge::Result<(Startup, TaskPending)> {
        let session = self.session();
        let session = session
            .as_ref()
            .ok_or_else(|| chela_bridge::error("desktop task listener closed"))?;
        session
            .listener
            .prepare(&session.config, chela_bridge::app::TaskStart::default())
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
