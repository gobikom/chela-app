//! Native task ownership. Admission, readiness publication and taking stop capabilities
//! use the same lock. No stop wait or window call runs inside it.
#[path = "admission.rs"]
mod admission;
use admission::{Admission, TaskId};
use std::{
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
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
    tasks: Admission<Phase<S, R>, O>,
    initial: Initial,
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
pub fn drain_stops<S, R>(
    stops: Vec<Stop<S, R>>,
    started: Instant,
    timeout: Duration,
    mut request: impl FnMut(&Stop<S, R>),
    mut finish: impl FnMut(Stop<S, R>, Duration),
) {
    for stop in &stops {
        request(stop);
    }
    for stop in stops {
        finish(stop, timeout.saturating_sub(started.elapsed()));
    }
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
    fn initial_phase(&mut self) -> Option<&mut Phase<S, R>> {
        let Initial::Installed(id) = self.initial else {
            return None;
        };
        self.tasks.phase_mut(id)
    }

    fn end_initial(&mut self) -> Stop<S, R> {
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
    ) -> Result<Option<P>, E> {
        let mut state = self.lock();
        if !matches!(state.initial, Initial::Idle) {
            return Ok(None);
        }
        match state.tasks.admit(self.confirmed_gone, || {
            let (s, pending) = prepare()?;
            let observation = (self.observe)(&s);
            Ok((Phase::Starting(s), observation, pending))
        }) {
            Ok(Some((id, pending))) => {
                state.initial = Initial::Installed(id);
                Ok(Some(pending))
            }
            Ok(None) => Ok(None),
            Err(e) => {
                state.initial = Initial::Ended;
                Err(e)
            }
        }
    }

    /// Starting -> Running via `activate` (under the lock, only while starting); a refusal ends.
    pub fn activate(&self, activate: impl FnOnce(S) -> Result<R, (S, String)>) -> Activated<S> {
        let mut state = self.lock();
        let Initial::Installed(id) = state.initial else {
            return Activated::Late;
        };
        let Some(slot) = state.tasks.phase_slot_mut(id) else {
            return Activated::Late;
        };
        match slot.take() {
            Some(Phase::Starting(s)) => match activate(s) {
                Ok(r) => {
                    *slot = Some(Phase::Running { r, shown: false });
                    Activated::Published
                }
                Err((s, why)) => {
                    state.initial = Initial::Ended;
                    Activated::Refused(s, why)
                }
            },
            other => {
                *slot = other;
                Activated::Late
            }
        }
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
        match self.lock().initial_phase() {
            Some(Phase::Running { shown, .. }) if !*shown => {
                *shown = true;
                true
            }
            _ => false,
        }
    }

    /// Chat close or failure of the initial task. Other admitted tasks stay owned.
    pub fn end(&self) -> Stop<S, R> {
        self.lock().end_initial()
    }

    /// Closes admission and takes every outstanding stop capability for application Quit.
    #[must_use = "the caller must process all admitted stop capabilities"]
    pub fn quit(&self) -> Vec<Stop<S, R>> {
        let mut state = self.lock();
        state.initial = Initial::Ended;
        state
            .tasks
            .quit()
            .into_iter()
            .map(Phase::into_stop)
            .collect()
    }

    /// Setup closed: after `revealed` the handoff (`None`); before it terminal, like `end`.
    #[must_use = "a terminal Setup close carries the Stop; `None` is the handoff"]
    pub fn setup_closed(&self) -> Option<Stop<S, R>> {
        let mut state = self.lock();
        if matches!(
            state.initial_phase(),
            Some(Phase::Running { shown: true, .. })
        ) {
            return None;
        }
        Some(state.end_initial())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type L = Life<&'static str, u8>;

    fn started() -> L {
        let l = L::default();
        assert_eq!(
            l.prepare(|| Ok::<_, ()>(("startup", "pending"))),
            Ok(Some("pending"))
        );
        l
    }

    #[test]
    fn initial_close_keeps_another_task_owned_until_global_quit() {
        let l = started();
        let (other, ()) = l
            .lock()
            .tasks
            .admit(
                |_| false,
                || Ok::<_, ()>((Phase::Starting("other"), (), ())),
            )
            .unwrap()
            .unwrap();
        assert_eq!(l.end(), Stop::Startup("startup"));
        assert!(matches!(
            l.lock().tasks.phase_mut(other),
            Some(Phase::Starting("other"))
        ));
        assert_eq!(l.quit(), vec![Stop::Startup("other")]);
        assert!(l.quit().is_empty());
        assert_eq!(l.prepare(never::<(&str, ())>), Ok(None));
    }

    #[test]
    fn native_quit_before_prepare_or_readiness_denies_the_pending_transition() {
        let empty = L::default();
        assert!(empty.quit().is_empty());
        assert_eq!(empty.prepare(never::<(&str, ())>), Ok(None));
        let l = started();
        assert_eq!(l.quit(), vec![Stop::Startup("startup")]);
        assert_eq!(
            l.activate(|_| unreachable!("late readiness must not activate")),
            Activated::Late
        );
    }

    #[test]
    fn first_quit_wait_sees_every_request_and_a_later_owner_gets_the_remaining_budget() {
        use std::cell::Cell;
        let requests = Cell::new(0);
        let mut budgets = Vec::new();
        let window = Duration::from_millis(25);
        drain_stops(
            vec![Stop::Startup(1u8), Stop::Running(2u8)],
            Instant::now(),
            window,
            |_| requests.set(requests.get() + 1),
            |_, remaining| {
                assert_eq!(requests.get(), 2);
                if budgets.is_empty() {
                    std::thread::sleep(window);
                }
                budgets.push(remaining);
            },
        );
        assert_eq!(budgets.len(), 2);
        assert!(budgets[0] <= window);
        assert_eq!(budgets[1], Duration::ZERO);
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
            l.activate(|s| Err((s, "refused".into()))),
            Activated::Refused("startup", "refused".into())
        );
        assert_eq!(l.end(), Stop::Nothing);
        assert!(!l.revealed());
    }

    #[test]
    fn a_failed_prepare_ends_with_only_its_error() {
        let l = L::default();
        assert_eq!(l.prepare(|| Err::<(&str, ()), _>("spawn")), Err("spawn"));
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
