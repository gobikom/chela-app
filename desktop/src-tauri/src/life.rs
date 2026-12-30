//! Native task ownership. Admission, readiness publication and taking stop capabilities
//! use the same lock. No stop wait or window call runs inside it.
use chela_bridge::admission::{Admission, AdmissionError, StartupFailures, TaskId};
use std::{
    cell::Cell,
    sync::{Mutex, MutexGuard, PoisonError},
    time::Instant,
};

enum Phase<S, R> {
    Starting(S),
    Running { r: R, shown: bool },
}

enum Initial {
    Idle,
    Installed(TaskId),
    Ended,
}

struct State<S, R, O> {
    tasks: Admission<Phase<S, R>, TaskObservation<O>>,
    initial: Initial,
    shown: bool,
    startup_failures: StartupFailures<TaskId>,
    quitting: bool,
}

struct TaskObservation<O> {
    owner: O,
    request: Option<u64>,
    uncertain: Cell<bool>,
    startup_failed: Cell<bool>,
    terminal_published: Cell<bool>,
}

impl<O> TaskObservation<O> {
    fn new(owner: O, request: Option<u64>) -> Self {
        Self {
            owner,
            request,
            uncertain: Cell::new(false),
            startup_failed: Cell::new(false),
            terminal_published: Cell::new(false),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TaskAdmission<T> {
    Started(TaskId, T),
    Duplicate,
    NotVisible,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum VisiblePhase {
    Starting,
    Ready,
    Stopped,
    Closing,
    Unconfirmed,
    Failed,
    FailedUnconfirmed,
}

/// What an end took out of the state, at most once: the caller stops it.
#[derive(Debug, PartialEq)]
#[must_use = "dropping a Stop skips the observed, bounded stop"]
pub enum Stop<S, R> {
    Nothing,
    Startup(S),
    Running(R),
}

/// The caller has taken the stops from the registry. Signal them all before
/// spending any of the one caller-side deadline on waiting or reporting.
pub fn drain_stops<S, R, T>(
    stops: Vec<Stop<S, R>>,
    deadline: Instant,
    mut request: impl FnMut(&Stop<S, R>),
    before_wait: impl FnOnce(),
    mut observe: impl FnMut(Stop<S, R>, Instant) -> T,
) -> Vec<T> {
    for stop in &stops {
        request(stop);
    }
    before_wait();
    stops
        .into_iter()
        .map(|stop| observe(stop, deadline))
        .collect()
}

/// Readiness handed to [`Life::activate`].
#[derive(Debug, PartialEq)]
#[must_use = "a refused activation hands back the startup to stop"]
pub enum Activated<S> {
    /// Running is published: build the hidden Chat.
    Published,
    /// Not starting (an end came first): the readiness is dropped, nothing is left to stop.
    Late,
    /// Refused: the state is ended and the startup comes back to be stopped.
    Refused(S, String),
}

/// An activation refusal: the startup to stop and the reason. Boxed so the `Err` of every
/// activation closure stays small (`clippy::result_large_err`) while the startup stays owned.
pub type Refusal<S> = Box<(S, String)>;

pub struct Life<S, R, O = ()> {
    state: Mutex<State<S, R, O>>,
    observe: fn(&S) -> O,
    confirmed_gone: fn(&O) -> bool,
}

impl<S, R> Default for Life<S, R, ()> {
    fn default() -> Self {
        Self::new(|_| (), |_| false)
    }
}

impl<S, R> Phase<S, R> {
    fn into_stop(self) -> Stop<S, R> {
        match self {
            Self::Starting(s) => Stop::Startup(s),
            Self::Running { r, .. } => Stop::Running(r),
        }
    }
}

impl<S, R, O> State<S, R, O> {
    fn record_startup_failure(&mut self, id: TaskId) {
        if let Some((_, _, record)) = self.tasks.records().find(|(key, _, _)| *key == id) {
            record.startup_failed.set(true);
            self.startup_failures.record(id);
        }
    }

    fn resolve(&self, wire_id: u64) -> Option<TaskId> {
        self.tasks
            .records()
            .find_map(|(id, _, _)| (id.value() == wire_id).then_some(id))
    }

    fn activate_task(
        &mut self,
        id: TaskId,
        activate: impl FnOnce(S) -> Result<R, Refusal<S>>,
    ) -> Activated<S> {
        self.tasks
            .transition(id, |phase| match phase {
                Phase::Starting(startup) => match activate(startup) {
                    Ok(r) => (
                        Some(Phase::Running { r, shown: false }),
                        Activated::Published,
                    ),
                    Err(refusal) => {
                        let (startup, why) = *refusal;
                        (None, Activated::Refused(startup, why))
                    }
                },
                running => (Some(running), Activated::Late),
            })
            .unwrap_or(Activated::Late)
    }

    fn initial_phase(&mut self) -> Option<&mut Phase<S, R>> {
        let Initial::Installed(id) = self.initial else {
            return None;
        };
        self.tasks.phase_mut(id)
    }

    fn end_initial(&mut self) -> Stop<S, R> {
        self.shown = false;
        let Initial::Installed(id) = std::mem::replace(&mut self.initial, Initial::Ended) else {
            return Stop::Nothing;
        };
        self.tasks.close(id).map_or(Stop::Nothing, Phase::into_stop)
    }
}

impl<S, R, O> Life<S, R, O> {
    pub fn new(observe: fn(&S) -> O, confirmed_gone: fn(&O) -> bool) -> Self {
        Self {
            state: Mutex::new(State {
                tasks: Admission::default(),
                initial: Initial::Idle,
                shown: false,
                startup_failures: StartupFailures::None,
                quitting: false,
            }),
            observe,
            confirmed_gone,
        }
    }

    fn lock(&self) -> MutexGuard<'_, State<S, R, O>> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Idle -> Starting, `prepare` under the lock. `Ok(None)`: an end came first, nothing ran.
    /// A failed `prepare` spawned nothing: the state ends and only its error comes back.
    pub fn prepare<P, E>(
        &self,
        prepare: impl FnOnce() -> Result<(S, P), E>,
    ) -> Result<Option<P>, AdmissionError<E>> {
        let mut state = self.lock();
        if !matches!(state.initial, Initial::Idle) {
            return Ok(None);
        }
        match state.tasks.admit(
            |record| (self.confirmed_gone)(&record.owner),
            || {
                let (s, pending) = prepare()?;
                let observation = TaskObservation::new((self.observe)(&s), None);
                Ok((Phase::Starting(s), observation, pending))
            },
        ) {
            Ok((id, pending)) => {
                state.initial = Initial::Installed(id);
                Ok(Some(pending))
            }
            Err(error @ AdmissionError::Prepare(_)) => {
                state.initial = Initial::Ended;
                Err(error)
            }
            Err(error) => Err(error),
        }
    }

    /// Starting -> Running via `activate` (under the lock, only while starting); a refusal ends.
    pub fn activate(&self, activate: impl FnOnce(S) -> Result<R, Refusal<S>>) -> Activated<S> {
        let mut state = self.lock();
        let Initial::Installed(id) = state.initial else {
            return Activated::Late;
        };
        let outcome = state.activate_task(id, activate);
        if matches!(&outcome, Activated::Refused(..)) {
            state.initial = Initial::Ended;
        }
        outcome
    }

    pub(crate) fn initial_id(&self) -> Option<TaskId> {
        match self.lock().initial {
            Initial::Installed(id) => Some(id),
            Initial::Idle | Initial::Ended => None,
        }
    }

    pub(crate) fn prepare_task<P, E>(
        &self,
        request: u64,
        prepare: impl FnOnce() -> Result<(S, P), E>,
    ) -> Result<TaskAdmission<P>, AdmissionError<E>> {
        let mut state = self.lock();
        if !state.shown {
            return Ok(TaskAdmission::NotVisible);
        }
        if state.tasks.records().any(|(_, phase, record)| {
            record.request == Some(request)
                && (phase.is_some() || !(self.confirmed_gone)(&record.owner))
        }) {
            return Ok(TaskAdmission::Duplicate);
        }
        let (id, pending) = state.tasks.admit(
            |record| (self.confirmed_gone)(&record.owner),
            || {
                let (startup, pending) = prepare()?;
                let observation = TaskObservation::new((self.observe)(&startup), Some(request));
                Ok((Phase::Starting(startup), observation, pending))
            },
        )?;
        // Keep failure attribution in later snapshots even when admission reuses its slot.
        Ok(TaskAdmission::Started(id, pending))
    }

    pub(crate) fn activate_task(
        &self,
        id: TaskId,
        activate: impl FnOnce(S) -> Result<R, Refusal<S>>,
    ) -> Activated<S> {
        let mut state = self.lock();
        let outcome = state.activate_task(id, activate);
        if matches!(outcome, Activated::Refused(..)) {
            state.record_startup_failure(id);
        }
        outcome
    }

    pub(crate) fn fail_task(&self, id: TaskId) -> Option<Stop<S, R>> {
        let mut state = self.lock();
        let stop = state.tasks.transition(id, |phase| match phase {
            Phase::Starting(startup) => (None, Some(Stop::Startup(startup))),
            running => (Some(running), None),
        })??;
        state.record_startup_failure(id);
        Some(stop)
    }

    pub(crate) fn close_task(&self, wire_id: u64) -> Option<(TaskId, Stop<S, R>)> {
        let mut state = self.lock();
        let id = state.resolve(wire_id)?;
        Some((id, state.tasks.close(id)?.into_stop()))
    }

    pub(crate) fn note_uncertain(&self, id: TaskId) {
        if let Some((_, _, record)) = self
            .lock()
            .tasks
            .records()
            .find(|(key, phase, _)| *key == id && phase.is_none())
        {
            record.uncertain.set(true);
        }
    }

    pub(crate) fn observe_task(&self, id: TaskId) -> Option<O>
    where
        O: Clone,
    {
        let state = self.lock();
        state.tasks.records().find_map(|(key, _, record)| {
            (key == id && !state.quitting).then(|| record.owner.clone())
        })
    }

    /// Request each running task's stop without taking ownership or waiting for teardown.
    pub(crate) fn for_each_running(&self, request: impl Fn(&R)) {
        let state = self.lock();
        for (_, phase, _) in state.tasks.records() {
            if let Some(Phase::Running { r, .. }) = phase {
                request(r);
            }
        }
    }

    /// Copy a read-only handle from the matching running generation.
    pub(crate) fn observe_running<T>(
        &self,
        id: TaskId,
        observe: impl FnOnce(&R) -> T,
    ) -> Option<T> {
        let state = self.lock();
        if state.quitting {
            return None;
        }
        let (_, phase, _) = state.tasks.records().find(|(key, _, _)| *key == id)?;
        match phase? {
            Phase::Running { r, .. } => Some(observe(r)),
            Phase::Starting(_) => None,
        }
    }

    /// The observer owns no stop capability. A retired generation has no state
    /// to update, and an outstanding record must match this exact task ID.
    pub(crate) fn note_terminal(&self, id: TaskId, unconfirmed: bool) -> bool {
        let state = self.lock();
        if state.quitting {
            return false;
        }
        let Some((_, _, record)) = state.tasks.records().find(|(key, _, _)| *key == id) else {
            return false;
        };
        if unconfirmed {
            record.uncertain.set(true);
        } else {
            record.terminal_published.set(true);
        }
        true
    }

    /// Commit the bounded publication before allowing any newer ownership transition.
    /// The consumer may replace mailbox data only. It must not wait or re-enter Life.
    pub(crate) fn with_snapshot<T, Rv>(
        &self,
        project: impl Fn(TaskId, Option<u64>, VisiblePhase) -> T,
        publish: impl FnOnce(Vec<T>, StartupFailures<TaskId>) -> Rv,
    ) -> Option<Rv> {
        let state = self.lock();
        if state.quitting {
            return None;
        }
        let tasks = state
            .tasks
            .records()
            .filter_map(|(id, phase, record)| {
                let visible = match phase {
                    Some(Phase::Starting(_)) => VisiblePhase::Starting,
                    Some(Phase::Running { .. })
                        if record.terminal_published.get()
                            && (self.confirmed_gone)(&record.owner) =>
                    {
                        VisiblePhase::Stopped
                    }
                    Some(Phase::Running { .. }) if record.uncertain.get() => {
                        VisiblePhase::Unconfirmed
                    }
                    Some(Phase::Running { .. }) => VisiblePhase::Ready,
                    None if (self.confirmed_gone)(&record.owner) => return None,
                    None if record.startup_failed.get() && record.uncertain.get() => {
                        VisiblePhase::FailedUnconfirmed
                    }
                    None if record.startup_failed.get() => VisiblePhase::Failed,
                    None if record.uncertain.get() => VisiblePhase::Unconfirmed,
                    None => VisiblePhase::Closing,
                };
                Some(project(id, record.request, visible))
            })
            .collect();
        let published = publish(tasks, state.startup_failures);
        drop(state);
        Some(published)
    }

    /// Running and not yet shown: the hidden Chat may be shown.
    pub fn may_reveal(&self) -> bool {
        matches!(
            self.lock().initial_phase(),
            Some(Phase::Running { shown: false, .. })
        )
    }

    /// After a show: the next Setup close is the handoff. `false`: an end came first.
    #[must_use = "`false`: an end came first and the shown Chat must be torn down"]
    pub fn revealed(&self) -> bool {
        let mut state = self.lock();
        match state.initial_phase() {
            Some(Phase::Running { shown, .. }) if !*shown => {
                *shown = true;
                state.shown = true;
                true
            }
            _ => false,
        }
    }

    /// Chat close or failure of the initial task. Other admitted tasks stay owned.
    pub fn end(&self) -> Stop<S, R> {
        self.lock().end_initial()
    }

    /// Takes live stops and retains observations for work whose Close was already handed out.
    #[must_use = "the caller must process all live and already-requested stops"]
    pub(crate) fn quit_with_detached(&self) -> (Vec<Stop<S, R>>, Vec<O>)
    where
        O: Clone,
    {
        let mut state = self.lock();
        if std::mem::replace(&mut state.quitting, true) {
            return (Vec::new(), Vec::new());
        }
        state.initial = Initial::Ended;
        state.shown = false;
        let closing = state
            .tasks
            .records()
            // A terminal record can postdate the caller's Quit deadline.
            .filter(|(_, phase, _)| phase.is_none())
            .map(|(_, _, record)| record.owner.clone())
            .collect();
        let stops = state
            .tasks
            .quit()
            .into_iter()
            .map(Phase::into_stop)
            .collect();
        (stops, closing)
    }

    /// Setup closed: after `revealed` the handoff (`None`); before it terminal, like `end`.
    #[must_use = "a terminal Setup close carries the Stop; `None` is the handoff"]
    pub fn setup_closed(&self) -> Option<Stop<S, R>> {
        let mut state = self.lock();
        if state.shown {
            return None;
        }
        Some(state.end_initial())
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) fn native_fixture() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/life/native-fixture.sh")
}

#[cfg(all(test, target_os = "linux"))]
#[path = "life/native_tests.rs"]
mod native_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    type L = Life<&'static str, u8>;

    #[test]
    fn managed_tasks_keep_generations_and_close_capabilities_separate() {
        let life = started();
        let initial = life.initial_id().unwrap();
        assert_eq!(
            life.prepare_task(7, never::<(&str, ())>),
            Ok(TaskAdmission::NotVisible)
        );
        assert_eq!(life.activate(|_| Ok(1)), Activated::Published);
        assert!(life.revealed());
        let Ok(TaskAdmission::Started(second, ())) =
            life.prepare_task(7, || Ok::<_, ()>(("second", ())))
        else {
            panic!("second owner must be admitted");
        };
        assert_ne!(second, initial);
        assert_eq!(
            life.prepare_task(7, never::<(&str, ())>),
            Ok(TaskAdmission::Duplicate)
        );
        assert_eq!(
            life.close_task(initial.value()),
            Some((initial, Stop::Running(1)))
        );
        assert_eq!(life.close_task(initial.value()), None);
        life.note_uncertain(initial);
        assert_eq!(
            life.with_snapshot(|id, request, phase| (id, request, phase), |tasks, _| tasks)
                .unwrap(),
            [
                (initial, None, VisiblePhase::Unconfirmed),
                (second, Some(7), VisiblePhase::Starting),
            ]
        );
        assert_eq!(
            life.activate_task(initial, |_| panic!("stale task activation")),
            Activated::Late
        );
        assert_eq!(life.activate_task(second, |_| Ok(2)), Activated::Published);
        assert_eq!(
            life.setup_closed(),
            None,
            "initial task close does not undo the window handoff"
        );
        assert_eq!(life.quit_with_detached().0, [Stop::Running(2)]);
        assert_eq!(
            life.prepare_task(8, never::<(&str, ())>),
            Ok(TaskAdmission::NotVisible)
        );
    }

    fn started() -> L {
        let l = L::default();
        assert_eq!(
            l.prepare(|| Ok::<_, ()>(("startup", "pending"))),
            Ok(Some("pending"))
        );
        l
    }

    #[test]
    fn snapshot_commit_holds_the_lifecycle_lock_until_publication() {
        let life = started();
        let initial = life.initial_id().unwrap();
        life.with_snapshot(
            |id, _, phase| (id, phase),
            |tasks, failed| {
                assert_eq!(tasks, [(initial, VisiblePhase::Starting)]);
                assert_eq!(failed, StartupFailures::None);
                assert!(matches!(
                    life.state.try_lock(),
                    Err(std::sync::TryLockError::WouldBlock)
                ));
            },
        )
        .unwrap();
        assert_eq!(
            life.close_task(initial.value()),
            Some((initial, Stop::Startup("startup")))
        );
        life.with_snapshot(
            |id, _, phase| (id, phase),
            |tasks, failed| {
                assert_eq!(tasks, [(initial, VisiblePhase::Closing)]);
                assert_eq!(failed, StartupFailures::None);
            },
        )
        .unwrap();
    }

    #[test]
    fn failed_task_retains_its_generation_and_uncertainty_during_another_close() {
        for refusal in [false, true] {
            let life = started();
            let initial = life.initial_id().unwrap();
            assert_eq!(life.activate(|_| Ok(1)), Activated::Published);
            assert!(life.revealed());
            let TaskAdmission::Started(second, ()) = life
                .prepare_task(7, || Ok::<_, ()>(("second", ())))
                .unwrap()
            else {
                panic!("additional task was not admitted");
            };
            if refusal {
                assert_eq!(
                    life.activate_task(second, |startup| Err(Box::new((
                        startup,
                        "refused".into()
                    )))),
                    Activated::Refused("second", "refused".into())
                );
            } else {
                assert_eq!(life.fail_task(second), Some(Stop::Startup("second")));
            }
            assert_eq!(life.fail_task(second), None);
            assert_eq!(life.close_task(second.value()), None);
            life.with_snapshot(
                |id, _, phase| (id, phase),
                |tasks, failed| {
                    assert_eq!(
                        tasks,
                        [
                            (initial, VisiblePhase::Ready),
                            (second, VisiblePhase::Failed)
                        ]
                    );
                    assert_eq!(failed, StartupFailures::One(second));
                },
            )
            .unwrap();
            life.note_uncertain(second);
            assert_eq!(
                life.close_task(initial.value()),
                Some((initial, Stop::Running(1)))
            );
            assert_eq!(life.fail_task(initial), None);
            life.with_snapshot(
                |id, _, phase| (id, phase),
                |tasks, failed| {
                    assert_eq!(
                        tasks,
                        [
                            (initial, VisiblePhase::Closing),
                            (second, VisiblePhase::FailedUnconfirmed)
                        ]
                    );
                    assert_eq!(failed, StartupFailures::One(second));
                },
            )
            .unwrap();
        }
    }

    #[test]
    fn observed_reap_releases_capacity_and_latest_snapshot_keeps_the_failure() {
        use std::rc::Rc;

        let life = Life::<Rc<Cell<bool>>, u8, _>::new(Rc::clone, |exit| exit.get());
        life.prepare(|| Ok::<_, ()>((Rc::default(), ()))).unwrap();
        let first = life.initial_id().unwrap();
        assert!(matches!(life.activate(|_| Ok(1)), Activated::Published));
        assert!(life.revealed());
        let second_exit = Rc::new(Cell::new(false));
        let TaskAdmission::Started(second, ()) = life
            .prepare_task(7, || Ok::<_, ()>((Rc::clone(&second_exit), ())))
            .unwrap()
        else {
            panic!("second task was not admitted");
        };
        assert_eq!(
            life.fail_task(second),
            Some(Stop::Startup(Rc::clone(&second_exit)))
        );
        life.note_uncertain(second);
        let view = || {
            life.with_snapshot(|id, _, phase| (id, phase), |tasks, failed| (tasks, failed))
                .unwrap()
        };
        assert_eq!(
            view(),
            (
                vec![
                    (first, VisiblePhase::Ready),
                    (second, VisiblePhase::FailedUnconfirmed)
                ],
                StartupFailures::One(second)
            )
        );
        let third_start = || Ok::<_, ()>((Rc::default(), ()));
        assert_eq!(
            life.prepare_task(8, never::<(Rc<Cell<bool>>, ())>),
            Err(AdmissionError::AtCapacity)
        );
        second_exit.set(true);
        assert_eq!(
            view(),
            (
                vec![(first, VisiblePhase::Ready)],
                StartupFailures::One(second)
            )
        );
        let TaskAdmission::Started(third, ()) = life.prepare_task(8, third_start).unwrap() else {
            panic!("confirmed exit did not free the slot");
        };
        assert_ne!(third, second);
        assert_eq!(life.fail_task(second), None);
        assert_eq!(
            life.activate_task(second, |_| panic!("retired task activated")),
            Activated::Late
        );
        assert_eq!(
            view(),
            (
                vec![
                    (first, VisiblePhase::Ready),
                    (third, VisiblePhase::Starting)
                ],
                StartupFailures::One(second)
            )
        );
    }

    #[test]
    fn two_accepted_failures_survive_reap_and_slot_reuse_before_snapshot() {
        use std::rc::Rc;

        let life = Life::<Rc<Cell<bool>>, u8, _>::new(Rc::clone, |exit| exit.get());
        let initial_exit = Rc::new(Cell::new(false));
        life.prepare(|| Ok::<_, ()>((Rc::clone(&initial_exit), ())))
            .unwrap();
        let initial = life.initial_id().unwrap();
        assert_eq!(life.activate(|_| Ok(1)), Activated::Published);
        assert!(life.revealed());
        assert_eq!(
            life.close_task(initial.value()),
            Some((initial, Stop::Running(1)))
        );
        initial_exit.set(true);

        let admit = |request| {
            let owner = Rc::new(Cell::new(false));
            let TaskAdmission::Started(id, ()) = life
                .prepare_task(request, || Ok::<_, ()>((Rc::clone(&owner), ())))
                .unwrap()
            else {
                panic!("expected an admitted task");
            };
            (id, owner)
        };
        let (a, a_exit) = admit(7);
        let (b, b_exit) = admit(8);
        assert!(matches!(
            life.activate_task(b, |startup| Err(Box::new((startup, "refused".into())))),
            Activated::Refused(owner, _) if Rc::ptr_eq(&owner, &b_exit)
        ));
        life.note_uncertain(b);
        assert_eq!(
            life.prepare_task(9, never::<(Rc<Cell<bool>>, ())>),
            Err(AdmissionError::AtCapacity)
        );
        b_exit.set(true);
        let (peer, peer_exit) = admit(9);
        assert_eq!(life.activate_task(peer, |_| Ok(2)), Activated::Published);
        assert!(matches!(
            life.fail_task(a), Some(Stop::Startup(owner)) if Rc::ptr_eq(&owner, &a_exit)
        ));
        a_exit.set(true);
        let view = || {
            life.with_snapshot(|id, _, phase| (id, phase), |tasks, failed| (tasks, failed))
                .unwrap()
        };
        assert_eq!(
            view(),
            (
                vec![(peer, VisiblePhase::Ready)],
                StartupFailures::Two([b, a])
            )
        );

        let (c, c_exit) = admit(10);
        assert_eq!(life.fail_task(b), None);
        assert_eq!(
            view(),
            (
                vec![(peer, VisiblePhase::Ready), (c, VisiblePhase::Starting)],
                StartupFailures::Two([b, a])
            )
        );
        assert!(matches!(
            life.fail_task(c), Some(Stop::Startup(owner)) if Rc::ptr_eq(&owner, &c_exit)
        ));
        c_exit.set(true);
        assert!(!peer_exit.get());
        assert_eq!(
            view(),
            (
                vec![(peer, VisiblePhase::Ready)],
                StartupFailures::Two([a, c])
            )
        );
    }

    #[test]
    fn terminal_observation_retains_a_stopped_task_and_retires_a_detached_task() {
        use std::rc::Rc;

        let life = Life::<Rc<Cell<bool>>, u8, _>::new(Rc::clone, |exit| exit.get());
        life.prepare(|| Ok::<_, ()>((Rc::default(), ()))).unwrap();
        let first = life.initial_id().unwrap();
        assert!(matches!(life.activate(|_| Ok(1)), Activated::Published));
        assert!(life.revealed());
        let TaskAdmission::Started(second, ()) = life
            .prepare_task(7, || Ok::<_, ()>((Rc::default(), ())))
            .unwrap()
        else {
            panic!("second task was not admitted");
        };
        assert!(matches!(
            life.activate_task(second, |_| Ok(2)),
            Activated::Published
        ));
        let view = || {
            life.with_snapshot(|id, _, phase| (id, phase), |tasks, _| tasks)
                .unwrap()
        };
        let first_exit = life.observe_task(first).unwrap();
        first_exit.set(true);
        assert_eq!(
            view(),
            [(first, VisiblePhase::Ready), (second, VisiblePhase::Ready)],
            "unrelated publication must not retire a running task before its output wait"
        );
        assert_eq!(life.observe_running(first, |running| *running), Some(1));
        assert!(life.note_terminal(first, false));
        assert_eq!(
            view(),
            [
                (first, VisiblePhase::Stopped),
                (second, VisiblePhase::Ready)
            ]
        );
        assert_eq!(
            life.close_task(first.value()),
            Some((first, Stop::Running(1)))
        );

        let second_exit = life.observe_task(second).unwrap();
        assert_eq!(
            life.close_task(second.value()),
            Some((second, Stop::Running(2)))
        );
        life.note_uncertain(second);
        assert_eq!(view(), [(second, VisiblePhase::Unconfirmed)]);
        second_exit.set(true);
        assert!(life.note_terminal(second, false));
        assert!(view().is_empty());

        let TaskAdmission::Started(replacement, ()) = life
            .prepare_task(8, || Ok::<_, ()>((Rc::default(), ())))
            .unwrap()
        else {
            panic!("replacement was not admitted");
        };
        assert!(!life.note_terminal(second, true));
        assert_eq!(view(), [(replacement, VisiblePhase::Starting)]);
        assert!(matches!(
            life.activate_task(replacement, |_| Ok(3)),
            Activated::Published
        ));
        assert!(life.note_terminal(replacement, true));
        assert_eq!(view(), [(replacement, VisiblePhase::Unconfirmed)]);
        drop(life.quit_with_detached());
        assert!(!life.note_terminal(replacement, true));
        assert_eq!(
            life.with_snapshot(|id, _, _| id, |_, _| panic!("published after Quit")),
            None::<()>
        );
    }

    #[test]
    fn initial_close_keeps_another_task_owned_until_global_quit() {
        let l = Life::<&str, u8, &str>::new(|startup| *startup, |_| false);
        l.prepare(|| Ok::<_, ()>(("startup", ()))).unwrap();
        let (other, ()) = l
            .lock()
            .tasks
            .admit(
                |_| false,
                || {
                    Ok::<_, ()>((
                        Phase::Starting("other"),
                        TaskObservation::new("other", Some(7)),
                        (),
                    ))
                },
            )
            .unwrap();
        assert_eq!(l.end(), Stop::Startup("startup"));
        assert!(matches!(
            l.lock().tasks.phase_mut(other),
            Some(Phase::Starting("other"))
        ));
        assert_eq!(
            l.quit_with_detached(),
            (vec![Stop::Startup("other")], vec!["startup"])
        );
        assert_eq!(l.quit_with_detached(), (vec![], vec![]));
        assert_eq!(l.prepare(never::<(&str, ())>), Ok(None));
    }

    #[test]
    fn native_quit_before_prepare_or_readiness_denies_the_pending_transition() {
        let empty = L::default();
        assert_eq!(empty.quit_with_detached(), (vec![], vec![]));
        assert_eq!(empty.prepare(never::<(&str, ())>), Ok(None));
        let l = started();
        assert_eq!(
            l.quit_with_detached(),
            (vec![Stop::Startup("startup")], vec![])
        );
        assert_eq!(
            l.activate(|_| unreachable!("late readiness must not activate")),
            Activated::Late
        );
    }

    #[test]
    fn native_quit_contends_with_prepare_and_takes_the_published_owner() {
        use std::{
            sync::{Arc, TryLockError, mpsc},
            thread,
        };
        const LIMIT: Duration = Duration::from_secs(2);

        let life = Arc::new(L::default());
        let preparing = life.clone();
        let (inside, prepared) = mpsc::channel();
        let (resume, held) = mpsc::channel();
        let prepare = thread::spawn(move || {
            preparing.prepare(|| -> Result<_, ()> {
                inside.send(()).unwrap();
                held.recv_timeout(LIMIT).unwrap();
                Ok(("startup", ()))
            })
        });
        prepared.recv_timeout(LIMIT).unwrap();
        let held_by_prepare = matches!(life.state.try_lock(), Err(TryLockError::WouldBlock));

        let quitting = life.clone();
        let (attempt, attempted) = mpsc::channel();
        let (done, outcome) = mpsc::channel();
        let quit = thread::spawn(move || {
            attempt.send(()).unwrap();
            done.send(quitting.quit_with_detached().0).unwrap();
        });
        attempted.recv_timeout(LIMIT).unwrap();
        let early = outcome.try_recv();
        resume.send(()).unwrap();
        assert_eq!(prepare.join().unwrap(), Ok(Some(())));
        let stopped = outcome.recv_timeout(LIMIT).unwrap();
        quit.join().unwrap();

        assert!(held_by_prepare);
        assert_eq!(early, Err(mpsc::TryRecvError::Empty));
        assert_eq!(stopped, [Stop::Startup("startup")]);
        assert_eq!(life.quit_with_detached(), (vec![], vec![]));
        assert_eq!(life.prepare(never::<(&str, ())>), Ok(None));
    }

    #[test]
    fn first_quit_wait_sees_every_request_and_a_later_owner_gets_the_remaining_budget() {
        use std::cell::Cell;
        let requests = Cell::new(0);
        let mut budgets = Vec::new();
        let window = Duration::from_millis(25);
        let deadline = Instant::now() + window;
        let outcomes = drain_stops(
            vec![Stop::Startup(1u8), Stop::Running(2u8)],
            deadline,
            |_| requests.set(requests.get() + 1),
            || assert_eq!(requests.get(), 2),
            |stop, shared| {
                assert_eq!(requests.get(), 2);
                assert_eq!(shared, deadline);
                let remaining = shared.saturating_duration_since(Instant::now());
                if budgets.is_empty() {
                    std::thread::sleep(window);
                }
                budgets.push(remaining);
                stop
            },
        );
        assert_eq!(budgets.len(), 2);
        assert!(budgets[0] <= window);
        assert_eq!(budgets[1], Duration::ZERO);
        assert_eq!(outcomes, [Stop::Startup(1), Stop::Running(2)]);
    }

    fn never<T>() -> Result<T, ()> {
        unreachable!("must not run after an end")
    }

    #[test]
    fn ready_path_publishes_once_and_the_setup_close_is_the_handoff() {
        let l = started();
        let activated = l.activate(|s| {
            assert_eq!(s, "startup");
            Ok(1)
        });
        assert_eq!(activated, Activated::Published);
        assert!(l.may_reveal());
        assert!(l.revealed());
        assert!(!l.may_reveal() && !l.revealed());
        assert_eq!(l.setup_closed(), None);
        assert_eq!(l.end(), Stop::Running(1));
        assert_eq!(l.end(), Stop::Nothing);
    }

    #[test]
    fn an_end_before_readiness_takes_the_startup_and_drops_the_late_handshake() {
        let l = started();
        assert_eq!(l.end(), Stop::Startup("startup"));
        assert_eq!(
            l.activate(|_| unreachable!("late readiness must not activate")),
            Activated::Late
        );
        assert!(!l.may_reveal() && !l.revealed());
    }

    #[test]
    fn setup_closed_before_readiness_is_terminal() {
        let l = started();
        assert_eq!(l.setup_closed(), Some(Stop::Startup("startup")));
        assert_eq!(l.activate(|_| unreachable!()), Activated::Late);
        assert_eq!(l.setup_closed(), Some(Stop::Nothing));
    }

    #[test]
    fn setup_closed_after_hidden_registration_is_terminal_and_the_chat_never_shows() {
        let l = started();
        assert_eq!(l.activate(|_| Ok(2)), Activated::Published); // hidden Chat built
        assert_eq!(l.setup_closed(), Some(Stop::Running(2)));
        assert!(!l.may_reveal());
        assert!(!l.revealed());
    }

    #[test]
    fn an_end_during_the_show_wins_over_the_reveal() {
        let l = started();
        assert_eq!(l.activate(|_| Ok(3)), Activated::Published);
        assert!(l.may_reveal());
        assert_eq!(l.end(), Stop::Running(3)); // e.g. a native exit while showing
        assert!(!l.revealed());
    }

    #[test]
    fn a_replayed_exit_stops_once() {
        let l = started();
        assert_eq!(l.activate(|_| Ok(4)), Activated::Published);
        assert!(l.revealed());
        assert_eq!(l.end(), Stop::Running(4)); // ExitRequested
        assert_eq!(l.end(), Stop::Nothing); // Exit
        assert_eq!(l.setup_closed(), Some(Stop::Nothing));
        assert_eq!(l.prepare(never::<(&str, ())>), Ok(None)); // Ended is final
    }

    #[test]
    fn a_refused_activation_ends_and_hands_the_startup_back() {
        let l = started();
        assert_eq!(
            l.activate(|s| Err(Box::new((s, "refused".into())))),
            Activated::Refused("startup", "refused".into())
        );
        assert_eq!(l.end(), Stop::Nothing);
        assert!(!l.revealed());
    }

    #[test]
    fn a_failed_prepare_ends_with_only_its_error() {
        let l = L::default();
        assert_eq!(
            l.prepare(|| Err::<(&str, ()), _>("spawn")),
            Err(AdmissionError::Prepare("spawn"))
        );
        assert_eq!(l.prepare(never::<(&str, ())>), Ok(None));
        assert_eq!(l.end(), Stop::Nothing);
    }

    #[test]
    fn an_end_before_prepare_prevents_the_spawn() {
        let l = L::default();
        assert_eq!(l.setup_closed(), Some(Stop::Nothing));
        assert_eq!(l.prepare(never::<(&str, ())>), Ok(None));
    }

    #[test]
    fn a_poisoned_lock_still_ends() {
        let l = std::sync::Arc::new(started());
        let l2 = l.clone();
        let _ = std::thread::spawn(move || {
            let _g = l2.state.lock().unwrap();
            panic!("poison");
        })
        .join();
        assert_eq!(l.end(), Stop::Startup("startup"));
    }
}
