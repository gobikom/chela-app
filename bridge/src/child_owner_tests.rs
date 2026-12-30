//! Part A tests: isolated in-memory state only. No process is created, killed or waited on;
//! `ExitStatus` values are synthetic.
use super::*;
use std::{os::unix::process::ExitStatusExt, thread, time::Instant};

const LONG: Duration = Duration::from_secs(10);
const FAR: Duration = Duration::from_secs(600);

#[test]
fn published_terminal_is_visible_while_phase_lock_is_held() {
    let (owner, supervisor) = pair(Policy::default()).unwrap();
    let observer = owner.observer();
    let terminal = exited(0);
    assert!(supervisor.publish(State::Terminal(terminal)));
    let phase = observer.0.state.lock().unwrap();
    let (tx, rx) = mpsc::channel();
    let reading = observer.clone();
    let caller = thread::spawn(move || {
        let _ = tx.send(reading.try_terminal());
    });
    let contended = rx.recv_timeout(Duration::from_secs(2));
    drop(phase);
    assert_eq!(contended, Ok(Some(terminal)));
    caller.join().unwrap();
    assert_eq!(observer.try_terminal(), Some(terminal));
}

#[test]
fn absolute_observation_expires_while_phase_lock_is_held() {
    let (owner, _supervisor) = pair(Policy::default()).unwrap();
    let observer = owner.observer();
    let held = observer.0.state.lock().unwrap();
    let waiting = observer.clone();
    let (done, result) = mpsc::channel();
    let waiter = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_millis(10);
        let _ = done.send(waiting.wait_until(deadline));
    });
    let before_unlock = result.recv_timeout(Duration::from_secs(2));
    drop(held);
    waiter.join().unwrap();
    assert_eq!(before_unlock, Ok(None));
}

#[test]
fn absolute_observation_reads_the_terminal_published_during_its_budget() {
    let (owner, supervisor) = pair(Policy::default()).unwrap();
    assert!(supervisor.publish(State::Running { stop: None }));
    let observer = owner.observer();
    let expected = exited(7);
    let (waiting, start) = mpsc::channel();
    let waiter = thread::spawn(move || {
        let mut first_empty = Some(waiting);
        observer.wait_until_after_pending(Instant::now() + LONG, || {
            if let Some(waiting) = first_empty.take() {
                waiting.send(()).unwrap();
            }
        })
    });
    start.recv_timeout(LONG).unwrap();
    assert!(supervisor.publish(State::Terminal(expected)));
    assert_eq!(waiter.join().unwrap(), Some(expected));
    assert_eq!(owner.observer().wait_until(Instant::now()), Some(expected));
}

fn retry_on_missed_precondition(attempts: usize, budget: Duration, body: impl Fn(Instant) -> bool) {
    for _ in 0..attempts {
        if body(Instant::now() + budget) {
            return;
        }
    }
    panic!("the scheduling precondition was missed on all {attempts} attempts");
}

const BUDGET: Duration = Duration::from_secs(2);

// The pending hook orders the fixture against the observer's empty read. Only
// the cutoff itself needs a real clock; don't add a scheduling grace after it.
fn pass_cutoff(deadline: Instant) {
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        thread::sleep(remaining.max(Duration::from_nanos(1)));
    }
}

#[test]
fn absolute_observation_rejects_a_terminal_recorded_after_pending_expiry() {
    retry_on_missed_precondition(3, BUDGET, |deadline| {
        let (owner, supervisor) = pair(Policy::default()).unwrap();
        let observer = owner.observer();
        let terminal = exited(7);
        let mut pending = false;
        let outcome = observer.wait_until_after_pending(deadline, || {
            pending = true;
            pass_cutoff(deadline);
            assert!(supervisor.publish(State::Terminal(terminal)));
        });
        if !pending {
            return false;
        }
        assert_eq!(outcome, None, "an active wait observed a late publication");
        assert_eq!(observer.wait_until(Instant::now()), Some(terminal));
        true
    });
}

#[test]
fn absolute_observation_rejects_a_store_delayed_across_the_deadline() {
    retry_on_missed_precondition(3, BUDGET, |deadline| {
        let (owner, supervisor) = pair(Policy::default()).unwrap();
        let observer = owner.observer();
        let terminal = exited(7);
        let mut held_before_cutoff = false;
        let outcome = observer.wait_until_after_pending(deadline, || {
            assert!(supervisor.shared.publish_before_terminal_store(
                State::Terminal(terminal),
                || {
                    held_before_cutoff = Instant::now() < deadline;
                    pass_cutoff(deadline);
                    assert!(observer.0.terminal.get().is_none());
                }
            ));
        });
        if !held_before_cutoff {
            return false;
        }
        assert_eq!(
            outcome, None,
            "terminal only became visible after the deadline"
        );
        assert_eq!(observer.wait_until(Instant::now()), Some(terminal));
        true
    });
}

#[test]
fn absolute_observation_recovers_proven_timely_publication_after_cutoff() {
    retry_on_missed_precondition(3, BUDGET, |deadline| {
        let (owner, supervisor) = pair(Policy::default()).unwrap();
        let observer = owner.observer();
        let terminal = exited(7);
        let mut published_before_cutoff = false;
        let outcome = observer.wait_until_after_pending(deadline, || {
            assert!(supervisor.publish(State::Terminal(terminal)));
            // An independent post-publication sample proves the whole publish
            // completed in time, without using the predicate under test.
            published_before_cutoff = Instant::now() <= deadline;
            pass_cutoff(deadline);
        });
        if !published_before_cutoff {
            return false;
        }
        assert_eq!(outcome, Some(terminal));
        true
    });
}

#[test]
fn absolute_observation_does_not_infer_visibility_time_from_terminal_alone() {
    retry_on_missed_precondition(3, BUDGET, |deadline| {
        let (owner, _supervisor) = pair(Policy::default()).unwrap();
        let observer = owner.observer();
        let terminal = exited(7);
        let mut stored_before_cutoff = false;
        let outcome = observer.wait_until_after_pending(deadline, || {
            // Simulate a publisher paused after the terminal store but before its
            // clock sample. Make the state terminal so drop cannot republish it.
            *observer.0.state.lock().unwrap() = State::Terminal(terminal);
            observer
                .0
                .terminal
                .set(TerminalRecord {
                    result: terminal,
                    retirement_started: Instant::now(),
                    visible_at_latest: OnceLock::new(),
                })
                .unwrap();
            // Check after the store; callback entry alone cannot prove it was timely.
            stored_before_cutoff = Instant::now() <= deadline;
            pass_cutoff(deadline);
        });
        if !stored_before_cutoff {
            return false;
        }
        assert_eq!(outcome, None);
        // Reuse the expired cutoff: `wait_until(Instant::now())` can sample the same
        // tick as the observation, making it a live read rather than a cutoff check.
        assert_eq!(observer.wait_until(deadline), None);
        assert_eq!(observer.state(), State::Terminal(terminal));
        true
    });
}

fn quick() -> Policy {
    Policy {
        poll: Duration::from_millis(5),
        kill_attempts: 2,
        observe_after_kill: Duration::from_millis(200),
        wait_error_budget: 2,
    }
}

fn exited(code: i32) -> Terminal {
    let status = ExitStatus::from_raw(code << 8);
    Terminal::Exited {
        status,
        stop: None,
        recovered: false,
    }
}

fn exited_with(stop: Option<StopCause>) -> Terminal {
    let status = ExitStatus::from_raw(9);
    Terminal::Exited {
        status,
        stop,
        recovered: false,
    }
}

fn unconfirmed_with(stop: Option<StopCause>) -> Terminal {
    let last = Failure::NoExitAfterKill;
    Terminal::Unconfirmed {
        stop,
        last,
        recovered: false,
    }
}

/// `quick()` with one field changed.
fn with(change: impl FnOnce(&mut Policy)) -> Policy {
    let mut policy = quick();
    change(&mut policy);
    policy
}

#[test]
fn budgets_inside_the_bounds_are_accepted_and_kept() {
    let ms = Duration::from_millis;
    let edges = [
        Policy::default(),
        with(|p| p.poll = ms(1)),
        with(|p| p.poll = ms(1000)),
        with(|p| p.kill_attempts = 1),
        with(|p| p.kill_attempts = 10),
        with(|p| p.observe_after_kill = Duration::ZERO),
        with(|p| p.observe_after_kill = ms(60_000)),
        with(|p| p.wait_error_budget = 1),
        with(|p| p.wait_error_budget = 100),
    ];
    for policy in edges {
        let (_owner, supervisor) = pair(policy).unwrap();
        assert_eq!(supervisor.policy(), policy);
    }
}

#[test]
fn budgets_outside_the_bounds_are_rejected_before_any_state_exists() {
    let over = |d: u64| Duration::from_millis(d) + Duration::from_nanos(1);
    let bad = [
        with(|p| p.observe_after_kill = Duration::MAX),
        with(|p| p.observe_after_kill = over(60_000)),
        with(|p| p.poll = Duration::MAX),
        with(|p| p.poll = Duration::ZERO),
        with(|p| p.poll = Duration::from_millis(1) - Duration::from_nanos(1)),
        with(|p| p.poll = over(1000)),
        with(|p| p.kill_attempts = 0),
        with(|p| p.kill_attempts = 11),
        with(|p| p.kill_attempts = u32::MAX),
        with(|p| p.wait_error_budget = 0),
        with(|p| p.wait_error_budget = 101),
    ];
    for policy in bad {
        let kind = pair(policy).err().map(|e| e.kind());
        assert_eq!(kind, Some(io::ErrorKind::InvalidInput), "{policy:?}");
    }
}

#[test]
fn a_published_terminal_is_never_replaced() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let observer = owner.observer();
    assert_eq!(observer.state(), State::Starting);
    let stop = Some(StopCause::Requested);
    assert!(supervisor.publish(State::Running { stop }));
    assert_eq!(supervisor.requested_stop(), stop);
    let first = Terminal::Exited {
        status: ExitStatus::from_raw(3 << 8),
        stop,
        recovered: false,
    };
    assert!(supervisor.publish(State::Terminal(first)));
    let spawn_failed = Terminal::SpawnFailed(io::ErrorKind::NotFound);
    for later in [
        State::Terminal(spawn_failed),
        State::Running { stop: None },
        State::Starting,
    ] {
        assert!(!supervisor.publish(later));
    }
    assert_eq!(observer.state(), State::Terminal(first));
    assert_eq!(observer.wait_blocking(LONG), Some(first));
    assert_eq!(supervisor.requested_stop(), None);
}

#[test]
fn state_only_moves_forward_and_a_recorded_cause_is_kept() {
    let (owner, supervisor) = pair(quick()).unwrap();
    assert!(supervisor.publish(State::Running { stop: None }));
    assert!(!supervisor.publish(State::Starting));
    let stop = Some(StopCause::OwnerDropped);
    assert!(supervisor.publish(State::Running { stop }));
    assert!(supervisor.publish(State::Running { stop }));
    for other in [None, Some(StopCause::Requested)] {
        assert!(!supervisor.publish(State::Running { stop: other }));
    }
    assert_eq!(owner.observer().state(), State::Running { stop });
}

#[test]
fn a_supervisor_dropped_without_a_terminal_publishes_unconfirmed() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let (owner, supervisor) = pair(quick()).unwrap();
    let stop = Some(StopCause::Requested);
    assert!(supervisor.publish(State::Running { stop }));
    let observer = owner.observer();
    let waiter = thread::spawn(move || observer.wait_blocking(LONG));
    drop(supervisor);
    let last = Failure::SupervisorEnded;
    let t = Terminal::Unconfirmed {
        stop,
        last,
        recovered: false,
    };
    assert_eq!(waiter.join().unwrap(), Some(t));
    assert_eq!(rt.block_on(owner.observer().terminal()), t);
}

#[test]
fn a_terminal_must_carry_the_cause_running_recorded() {
    let recorded = Some(StopCause::Requested);
    let spawn_failed = Terminal::SpawnFailed(io::ErrorKind::NotFound);
    let makers: [fn(Option<StopCause>) -> Terminal; 2] = [exited_with, unconfirmed_with];
    for make in makers {
        let (owner, supervisor) = pair(quick()).unwrap();
        let observer = owner.observer();
        assert!(supervisor.publish(State::Running { stop: recorded }));
        let other = Some(StopCause::OwnerDropped);
        for bad in [make(None), make(other), spawn_failed] {
            assert!(!supervisor.publish(State::Terminal(bad)), "{bad:?}");
            assert_eq!(observer.state(), State::Running { stop: recorded });
            assert_eq!(supervisor.requested_stop(), recorded);
        }
        let good = make(recorded);
        assert!(supervisor.publish(State::Terminal(good)));
        assert_eq!(observer.wait_blocking(LONG), Some(good));
    }
}

#[test]
fn a_spawn_failure_is_only_consistent_with_starting() {
    let spawn_failed = Terminal::SpawnFailed(io::ErrorKind::NotFound);
    let (owner, supervisor) = pair(quick()).unwrap();
    let observer = owner.observer();
    assert!(supervisor.publish(State::Running { stop: None }));
    assert!(!supervisor.publish(State::Terminal(spawn_failed)));
    assert_eq!(observer.state(), State::Running { stop: None });
    // No cause was recorded, so the terminal may carry the first one.
    let t = exited_with(Some(StopCause::OwnerDropped));
    assert!(supervisor.publish(State::Terminal(t)));
    assert_eq!(observer.wait_blocking(LONG), Some(t));
    let (owner, supervisor) = pair(quick()).unwrap();
    assert!(supervisor.publish(State::Terminal(spawn_failed)));
    assert_eq!(owner.observer().wait_blocking(LONG), Some(spawn_failed));
}

#[test]
fn a_supervisor_dropped_before_any_cause_publishes_unconfirmed_without_one() {
    let t = Terminal::Unconfirmed {
        stop: None,
        last: Failure::SupervisorEnded,
        recovered: false,
    };
    for before in [None, Some(State::Running { stop: None })] {
        let (owner, supervisor) = pair(quick()).unwrap();
        if let Some(state) = before {
            assert!(supervisor.publish(state));
        }
        let observer = owner.observer();
        let waiter = thread::spawn(move || observer.wait_blocking(LONG));
        drop(supervisor);
        assert_eq!(waiter.join().unwrap(), Some(t), "{before:?}");
        assert_eq!(owner.observer().state(), State::Terminal(t));
    }
}

#[test]
fn an_observer_timeout_is_not_a_terminal_and_touches_no_state() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let observer = owner.observer();
    let wait = Duration::from_millis(30);
    for state in [State::Starting, State::Running { stop: None }] {
        assert!(supervisor.publish(state));
        let started = Instant::now();
        assert_eq!(observer.wait_blocking(wait), None);
        assert!(started.elapsed() >= wait);
        assert_eq!(observer.state(), state);
    }
    let last = Failure::NoExitAfterKill;
    let stop = Some(StopCause::OwnerDropped);
    let t = Terminal::Unconfirmed {
        stop,
        last,
        recovered: false,
    };
    assert!(supervisor.publish(State::Terminal(t)));
    assert_eq!(observer.wait_blocking(wait), Some(t));
}

#[test]
fn concurrent_blocking_and_async_waiters_all_see_the_same_terminal() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_time()
        .build()
        .unwrap();
    let (owner, supervisor) = pair(quick()).unwrap();
    let (done, result) = mpsc::channel();
    let blocking: Vec<_> = (0..4)
        .map(|_| {
            let observer = owner.observer();
            let done = done.clone();
            thread::spawn(move || {
                let _ = done.send(observer.wait_blocking(FAR));
            })
        })
        .collect();
    let futures: Vec<_> = (0..4)
        .map(|_| {
            let observer = owner.observer();
            let done = done.clone();
            rt.spawn(async move {
                let _ = done.send(Some(observer.terminal().await));
            })
        })
        .collect();
    drop(done);
    assert!(supervisor.publish(State::Running { stop: None }));
    // Negative grace only: allows an erroneous early return to become observable.
    thread::sleep(Duration::from_millis(30));
    assert!(blocking.iter().all(|w| !w.is_finished()));
    assert!(futures.iter().all(|f| !f.is_finished()));
    let t = exited(5);
    assert!(supervisor.publish(State::Terminal(t)));
    // A 600 s deadline can only be beaten by the publish, not by the wait expiring.
    for _ in 0..blocking.len() + futures.len() {
        assert_eq!(result.recv_timeout(LONG * 3), Ok(Some(t)));
    }
    for waiter in blocking {
        waiter.join().unwrap();
    }
    for future in futures {
        rt.block_on(future).unwrap();
    }
}

#[test]
fn a_dropped_async_wait_affects_nothing_and_a_later_one_completes() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let (owner, supervisor) = pair(quick()).unwrap();
    let observer = owner.observer();
    let early = rt.block_on(async {
        tokio::time::timeout(Duration::from_millis(20), observer.terminal()).await
    });
    assert!(early.is_err());
    assert_eq!(observer.state(), State::Starting);
    assert_eq!(supervisor.selected_stop(), None);
    let t = exited(0);
    assert!(supervisor.publish(State::Terminal(t)));
    assert_eq!(rt.block_on(observer.terminal()), t);
}

#[test]
fn retirement_wins_after_capacity_reservation_without_a_phase_lock() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let observer = owner.observer();
    let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
    let reserved = sender.try_reserve().unwrap();
    let command_observer = observer.clone();
    let phase = observer.0.state.lock().unwrap();
    let (reported, report) = std::sync::mpsc::channel();
    let (open, after_stop) = std::thread::scope(|scope| {
        scope.spawn(move || {
            let open = command_observer.claim_command().is_some();
            owner.stop();
            let after_stop = command_observer.claim_command().is_some();
            if after_stop {
                reserved.send(());
            }
            reported.send((open, after_stop)).unwrap();
        });
        let outcome = report.recv_timeout(Duration::from_secs(2));
        drop(phase);
        outcome.expect("claim and stop remain independent of the phase lock")
    });
    assert!(open);
    assert!(!after_stop);
    assert!(matches!(
        receiver.try_recv(),
        Err(tokio::sync::mpsc::error::TryRecvError::Empty)
    ));
    assert_eq!(supervisor.selected_stop(), Some(StopCause::Requested));
}

#[test]
fn natural_terminal_retires_commands_without_inventing_a_stop_cause() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let observer = owner.observer();
    assert!(observer.claim_command().is_some());
    assert!(supervisor.publish(State::Terminal(exited(0))));
    assert!(observer.claim_command().is_none());
    assert!(!owner.stop_requested());
    assert_eq!(supervisor.selected_stop(), None);
    owner.stop();
    assert_eq!(supervisor.selected_stop(), Some(StopCause::Requested));
    assert!(observer.claim_command().is_none());
}

#[test]
fn replacement_timeout_keeps_an_armed_close_deadline() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let slot = Slot::new(owner);
    let child = slot.current();
    slot.close_within(FAR);
    let deadline = *child.0.close_by();
    assert!(deadline.is_some());

    slot.stop_current_unless_closing();

    assert_eq!(*child.0.close_by(), deadline);
    assert_eq!(supervisor.selected_stop(), None);
}

#[test]
fn replacement_timeout_stops_immediately_without_close() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let slot = Slot::new(owner);
    slot.stop_current_unless_closing();
    assert_eq!(supervisor.selected_stop(), Some(StopCause::Requested));
    assert!(slot.current().0.close_by().is_none());
}

#[test]
fn repeated_stops_and_drop_keep_the_first_cause() {
    for (first, expected) in [
        (StopRequest::Requested, StopCause::Requested),
        (StopRequest::EventStreamEnded, StopCause::EventStreamEnded),
    ] {
        let (owner, supervisor) = pair(quick()).unwrap();
        owner.stop_with_cause(first);
        owner.stop();
        owner.stop_with_cause(StopRequest::DriverEnded);
        assert_eq!(owner.stop_and_wait(Duration::from_millis(10)), None);
        assert_eq!(supervisor.selected_stop(), Some(expected));
        drop(owner);
        assert_eq!(supervisor.select_stop(StopCause::HandoffDropped), expected);
    }
}

#[test]
fn caller_cannot_replace_a_supervisor_fallback() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let fallback = StopCause::ObservationFailed(io::ErrorKind::Interrupted);
    assert_eq!(supervisor.select_stop(fallback), fallback);
    owner.stop();
    assert!(owner.stop_requested());
    assert_eq!(supervisor.select_stop(StopCause::OwnerDropped), fallback);
}

#[test]
fn stop_and_wait_signals_before_it_blocks() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let entered = owner.observer().notify_at_first_wait();
    let (done, result) = mpsc::channel();
    let waiter = thread::spawn(move || {
        // The hang guards below must not consume the operation's budget.
        let _ = done.send(owner.stop_and_wait(FAR));
    });

    let readiness = entered.recv_timeout(LONG);
    let cause_at_entry = supervisor.selected_stop();
    let t = exited(2);
    // Release the waiter even if the readiness or stop-order check will fail.
    assert!(supervisor.publish(State::Terminal(t)));
    let outcome = result.recv_timeout(LONG).expect("stop_and_wait completed");
    waiter.join().unwrap();

    readiness.expect("stop_and_wait entered its wait");
    assert_eq!(cause_at_entry, Some(StopCause::Requested));
    assert_eq!(outcome, Some(t));
}

#[test]
fn drop_without_stop_is_observable_and_observers_never_signal() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let observer = owner.observer();
    drop(observer.clone());
    assert_eq!(supervisor.selected_stop(), None);
    drop(owner);
    assert_eq!(supervisor.selected_stop(), Some(StopCause::OwnerDropped));
    assert_eq!(observer.state(), State::Starting);
}

#[test]
fn stop_after_the_supervisor_is_gone_is_a_no_op_and_keeps_the_record() {
    let (owner, supervisor) = pair(quick()).unwrap();
    let observer = owner.observer();
    let t = exited(1);
    assert!(supervisor.publish(State::Terminal(t)));
    drop(supervisor);
    assert_eq!(owner.stop_and_wait(LONG), Some(t));
    owner.stop();
    assert_eq!(observer.state(), State::Terminal(t));
}

#[test]
fn every_cause_and_failure_is_published_and_observed_unchanged() {
    let kind = io::ErrorKind::PermissionDenied;
    let causes = [
        StopCause::Requested,
        StopCause::OwnerDropped,
        StopCause::HandoffDropped,
        StopCause::ObservationFailed(kind),
        StopCause::SupervisorFailed,
    ];
    let failures = [
        Failure::Kill(kind),
        Failure::Wait(kind),
        Failure::NoExitAfterKill,
        Failure::Panicked,
        Failure::SupervisorEnded,
    ];
    for (i, cause) in causes.into_iter().enumerate() {
        let last = failures[i % failures.len()];
        let stop = Some(cause);
        let recovered = i % 2 == 0;
        let status = ExitStatus::from_raw(9);
        for t in [
            Terminal::Unconfirmed {
                stop,
                last,
                recovered,
            },
            Terminal::Exited {
                status,
                stop,
                recovered,
            },
        ] {
            let (owner, supervisor) = pair(quick()).unwrap();
            assert!(supervisor.publish(State::Running { stop }));
            assert_eq!(supervisor.requested_stop(), stop);
            assert!(supervisor.publish(State::Terminal(t)));
            assert_eq!(owner.observer().wait_blocking(LONG), Some(t));
        }
    }
}
