use crate::life::{Life, VisiblePhase};
use chela_bridge::{
    admission::{StartupFailures, TaskId},
    app::{
        ChildObservation, Config, Management, Startup, TaskDriver, TaskPending, TaskPhase,
        TaskReady, TaskServer, TaskSnapshot, TaskStatus,
    },
    manager_owner::Dispatch,
};
use std::sync::{Mutex, MutexGuard, PoisonError};

struct Session {
    listener: TaskServer,
    config: Config,
    owner: Management,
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
        *session = Some(Session {
            listener,
            owner,
            config,
        });
        Ok(())
    }

    pub(crate) fn prepare(&self) -> chela_bridge::Result<(Startup, TaskPending)> {
        let session = self.session();
        let session = session
            .as_ref()
            .ok_or_else(|| chela_bridge::error("desktop task listener closed"))?;
        session.listener.prepare(&session.config)
    }

    pub(crate) fn attach(
        &self,
        id: TaskId,
        initial: bool,
        startup: Startup,
        ready: TaskReady,
    ) -> Result<TaskDriver, (Startup, String)> {
        let session = self.session();
        let Some(session) = session.as_ref() else {
            return Err((startup, "desktop task listener closed".into()));
        };
        session
            .listener
            .attach(id.value(), initial, startup, ready)
            .map_err(|refused| (refused.startup, refused.error.to_string()))
    }

    /// `None` terminates the runtime's scheduling loop. `Some(true)` only hints
    /// that the main thread may have work when its callback runs.
    pub(crate) fn has_queued(&self) -> Option<bool> {
        Some(self.session().as_ref()?.owner.has_queued())
    }

    pub(crate) fn take_command(&self) -> Option<Dispatch> {
        self.session().as_ref()?.owner.try_dispatch()
    }

    pub(crate) fn launch(&self) -> Option<(String, u16)> {
        let session = self.session();
        let listener = &session.as_ref()?.listener;
        Some((listener.url().to_owned(), listener.port()))
    }

    pub(crate) fn publish(&self, life: &Life<Startup, TaskDriver, ChildObservation>) {
        life.with_snapshot(
            |id, request, phase| TaskStatus {
                task: id.value().into(),
                request: request.map(Into::into),
                phase: match phase {
                    VisiblePhase::Starting => TaskPhase::Starting,
                    VisiblePhase::Ready => TaskPhase::Ready,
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
            session.owner.close();
            session.listener.shutdown_blocking();
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::life::{Activated, Stop, TaskAdmission, drain_stops};
    use chela_bridge::app::Teardown;
    use std::{
        fs,
        os::unix::fs::PermissionsExt,
        path::Path,
        time::{Duration, Instant},
    };

    #[tokio::test]
    async fn quit_observes_the_detached_close_and_reaps_both_children() {
        let scratch = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap();
        let fixture = scratch.path().join("fixture-chela");
        fs::write(
            &fixture,
            r#"#!/bin/sh
for directory do :; done
cd "$directory" || exit 1
IFS= read -r _init && IFS= read -r _probe || exit 1
printf '%s\n' "$$" >> owned-pids
printf '%s\n' '{"type":"process_start","seq":0,"version":"1.49.1"}'
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
while IFS= read -r _command; do :; done
"#,
        )
        .unwrap();
        fs::set_permissions(&fixture, fs::Permissions::from_mode(0o700)).unwrap();
        let managed = Managed::default();
        managed
            .start(Config {
                chela: fixture,
                cwd: scratch.path().into(),
                model: "fixture".into(),
                port: 0,
                ui_dir: Some(scratch.path().into()),
            })
            .unwrap();
        let life = Life::new(Startup::child_observation, ChildObservation::confirmed_gone);
        let first = life.prepare(|| managed.prepare()).unwrap().unwrap();
        let first_id = life.initial_id().unwrap();
        let ready = first.ready().await.unwrap();
        assert!(matches!(
            life.activate(|start| managed.attach(first_id, true, start, ready)),
            Activated::Published
        ));
        assert!(life.revealed());
        let TaskAdmission::Started(second_id, second) =
            life.prepare_task(7, || managed.prepare()).unwrap()
        else {
            panic!("no second child");
        };
        let ready = second.ready().await.unwrap();
        assert!(matches!(
            life.activate_task(second_id, |start| managed
                .attach(second_id, false, start, ready)),
            Activated::Published
        ));
        let pids = fs::read_to_string(scratch.path().join("owned-pids")).unwrap();
        let pids: Vec<u32> = pids.lines().map(|pid| pid.parse().unwrap()).collect();
        assert_eq!(pids.len(), 2);
        assert_ne!(pids[0], pids[1]);
        assert!(
            pids.iter()
                .all(|pid| Path::new(&format!("/proc/{pid}")).exists())
        );

        let (_, Stop::Running(closing_driver)) = life.close_task(first_id.value()).unwrap() else {
            panic!("Close did not detach the first running child");
        };
        let (stops, closing) = life.quit();
        assert_eq!(closing.len(), 1);
        assert!(matches!(
            closing[0].observe_until(Instant::now()),
            Teardown::TimedOut
        ));
        closing_driver.request_child_stop();
        let deadline = Instant::now() + Duration::from_secs(4);
        let outcomes = drain_stops(
            stops,
            deadline,
            |stop| match stop {
                Stop::Running(driver) => driver.request_child_stop(),
                _ => panic!("expected the second running child"),
            },
            || managed.close_listener(),
            |stop, deadline| match stop {
                Stop::Running(driver) => driver.stop_until(deadline),
                _ => panic!("expected the second running child"),
            },
        );
        assert!(matches!(outcomes.as_slice(), [Teardown::Exited(_)]));
        assert!(matches!(
            closing[0].observe_until(deadline),
            Teardown::Exited(_)
        ));
        assert!(
            pids.iter()
                .all(|pid| !Path::new(&format!("/proc/{pid}")).exists())
        );
        assert!(matches!(life.quit(), (stops, closing) if stops.is_empty() && closing.is_empty()));
    }
}
