//! One owner for the one desktop launch: idle -> starting(Startup) -> running(Running) ->
//! ended. Prepare, activation, the Chat reveal, Setup close, Chat close and native exit all
//! go through here, so exactly one of them takes the stop capability, and every later
//! result (a late handshake, a replayed exit, a hidden Chat of a cancelled attempt) finds
//! `Ended`. There is one launch and no retry: `Ended` is final. The lock is never held
//! across a native window call or a stop wait (`prepare` and `activate` run their bind and
//! spawn closures under it); callers stop what `end` hands out after it is released. The
//! reveal pair (`may_reveal`, then `revealed` after the show) relies on every caller being
//! on the main thread; `revealed` re-checks, so an end in between still wins.
use std::sync::{Mutex, MutexGuard, PoisonError};

enum Phase<S, R> {
    Idle,
    Starting(S),
    Running { r: R, shown: bool },
    Ended,
}

/// What an end took out of the state, at most once: the caller stops it.
#[derive(Debug, PartialEq)]
#[must_use = "dropping a Stop skips the observed, bounded stop"]
pub enum Stop<S, R> {
    Nothing,
    Startup(S),
    Running(R),
}

/// Readiness handed to [`Life::activate`].
#[derive(Debug, PartialEq)]
pub enum Activated<S> {
    /// Running is published: build the hidden Chat.
    Published,
    /// Not starting (an end came first): the readiness is dropped, nothing is left to stop.
    Late,
    /// Refused: the state is ended and the startup comes back to be stopped.
    Refused(S, String),
}

pub struct Life<S, R>(Mutex<Phase<S, R>>);

impl<S, R> Default for Life<S, R> {
    fn default() -> Self {
        Self(Mutex::new(Phase::Idle))
    }
}

fn take<S, R>(p: &mut Phase<S, R>) -> Stop<S, R> {
    match std::mem::replace(p, Phase::Ended) {
        Phase::Starting(s) => Stop::Startup(s),
        Phase::Running { r, .. } => Stop::Running(r),
        Phase::Idle | Phase::Ended => Stop::Nothing,
    }
}

impl<S, R> Life<S, R> {
    fn lock(&self) -> MutexGuard<'_, Phase<S, R>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Idle -> Starting. `prepare` runs under the lock, so no end slips between the spawn
    /// and the install. `Ok(None)`: an end came first and `prepare` never ran. A failed
    /// `prepare` spawned nothing: the state ends and only its error comes back.
    pub fn prepare<P, E>(
        &self,
        prepare: impl FnOnce() -> Result<(S, P), E>,
    ) -> Result<Option<P>, E> {
        let mut p = self.lock();
        if !matches!(*p, Phase::Idle) {
            return Ok(None);
        }
        match prepare() {
            Ok((s, pending)) => {
                *p = Phase::Starting(s);
                Ok(Some(pending))
            }
            Err(e) => {
                *p = Phase::Ended;
                Err(e)
            }
        }
    }

    /// Starting -> Running through `activate`, under the lock. `activate` runs only while
    /// starting; a refusal ends the state and hands the startup back.
    pub fn activate(&self, activate: impl FnOnce(S) -> Result<R, (S, String)>) -> Activated<S> {
        let mut p = self.lock();
        match std::mem::replace(&mut *p, Phase::Ended) {
            Phase::Starting(s) => match activate(s) {
                Ok(r) => {
                    *p = Phase::Running { r, shown: false };
                    Activated::Published
                }
                Err((s, why)) => Activated::Refused(s, why),
            },
            other => {
                *p = other;
                Activated::Late
            }
        }
    }

    /// Running and not yet shown: the hidden Chat may be shown.
    pub fn may_reveal(&self) -> bool {
        matches!(*self.lock(), Phase::Running { shown: false, .. })
    }

    /// After a successful show: the Setup close that follows is the expected handoff.
    /// `false` if an end came first; the caller then destroys the Chat.
    pub fn revealed(&self) -> bool {
        match &mut *self.lock() {
            Phase::Running { shown, .. } if !*shown => {
                *shown = true;
                true
            }
            _ => false,
        }
    }

    /// Terminal intent (Chat close, native exit, a failure): any -> Ended.
    pub fn end(&self) -> Stop<S, R> {
        take(&mut self.lock())
    }

    /// Setup closed. After `revealed` this is the expected handoff (`None`); before it the
    /// user closed Setup first, which is terminal like `end`.
    pub fn setup_closed(&self) -> Option<Stop<S, R>> {
        let mut p = self.lock();
        if matches!(*p, Phase::Running { shown: true, .. }) {
            return None;
        }
        Some(take(&mut p))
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
    fn a_window_build_failure_returns_the_running_bridge_once() {
        let l = started();
        assert_eq!(l.activate(|_| Ok(5)), Activated::Published);
        assert_eq!(l.end(), Stop::Running(5));
        assert_eq!(l.end(), Stop::Nothing);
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
            let _g = l2.0.lock().unwrap();
            panic!("poison");
        })
        .join();
        assert_eq!(l.end(), Stop::Startup("startup"));
    }
}
