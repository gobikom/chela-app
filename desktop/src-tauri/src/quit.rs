//! Native Quit observes every owner under one absolute deadline. Detached owners
//! are read-only: the caller that took their stop capability still owns it.
use crate::life::Stop;
use chela_bridge::app::Teardown;
use std::time::Instant;

#[must_use = "Quit must report live stops and account for unresolved detached children"]
pub(crate) struct QuitOutcomes {
    pub(crate) live: Vec<Option<Teardown>>,
    pub(crate) detached_unresolved: bool,
}

pub(crate) fn collect<S, R, O>(
    stops: Vec<Stop<S, R>>,
    detached: impl IntoIterator<Item = O>,
    deadline: Instant,
    request: impl FnMut(&Stop<S, R>),
    before_wait: impl FnOnce(),
    observe_live: impl FnMut(Stop<S, R>, Instant) -> Option<Teardown>,
    mut observe_detached: impl FnMut(O, Instant) -> Teardown,
) -> QuitOutcomes {
    let live = crate::life::drain_stops(stops, deadline, request, before_wait, observe_live);
    let mut detached_unresolved = false;
    for child in detached {
        // Do not short-circuit: even after a timeout another owner can have
        // terminal evidence published before this same deadline.
        detached_unresolved |= matches!(
            observe_detached(child, deadline),
            Teardown::TimedOut | Teardown::Unconfirmed(_)
        );
    }
    QuitOutcomes {
        live,
        detached_unresolved,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, time::Duration};

    #[test]
    fn signals_before_wait_and_observes_later_owners_after_timeout() {
        let trace = RefCell::new(Vec::new());
        let deadline = Instant::now() - Duration::from_millis(1);
        let result = collect(
            vec![Stop::<u8, u8>::Startup(1), Stop::Running(2)],
            vec![6, 7],
            deadline,
            |stop| {
                trace.borrow_mut().push(match stop {
                    Stop::Startup(1) => 1,
                    Stop::Running(2) => 2,
                    _ => unreachable!(),
                })
            },
            || trace.borrow_mut().push(3),
            |stop, received| {
                assert_eq!(received, deadline);
                trace.borrow_mut().push(match stop {
                    Stop::Startup(1) => 4,
                    Stop::Running(2) => 5,
                    _ => unreachable!(),
                });
                Some(Teardown::NotSpawned)
            },
            |child, received| {
                assert_eq!(received, deadline);
                trace.borrow_mut().push(child);
                if child == 6 {
                    Teardown::TimedOut
                } else {
                    Teardown::NotSpawned
                }
            },
        );
        assert_eq!(trace.into_inner(), [1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(result.live.len(), 2);
        assert!(result.detached_unresolved);
    }
}
