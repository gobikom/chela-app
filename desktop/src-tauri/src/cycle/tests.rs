use super::*;

#[test]
fn chat_window_identity_is_bound_to_its_attempt() {
    let mut cycle = Model::default();
    let old = cycle.start().unwrap();
    assert!(cycle.start_failed(old));
    let current = cycle.start().unwrap();
    assert_ne!(old.window_label(), current.window_label());
    assert_eq!(Attempt::from_window_label(&old.window_label()), Some(old));
    for invalid in ["setup", "chat", "chat-0", "chat-01", "chat-+1"] {
        assert_eq!(Attempt::from_window_label(invalid), None);
    }
    assert!(cycle.is_starting(current));
    assert!(!cycle.is_starting(old));
    assert!(matches!(
        cycle.publish(current, Box::new(1)),
        Publish::Accepted
    ));
    assert!(cycle.close(old).is_none());
    assert!(cycle.is_running(current));
    let (_, ticket) = cycle.close(current).unwrap().into_parts();
    assert!(!cycle.is_running(current));
    assert_eq!(cycle.start(), Err(StartError::Busy));
    assert!(cycle.stopped(ticket));
}

type Model = Cycle<Box<u8>>;

#[test]
fn start_failure_releases_only_the_matching_attempt() {
    let mut cycle = Model::default();
    let first = cycle.start().unwrap();
    assert_eq!(cycle.start(), Err(StartError::Busy));
    assert!(cycle.start_failed(first));
    let second = cycle.start().unwrap();
    assert_ne!(first, second);
    assert!(!cycle.start_failed(first));
    assert_eq!(cycle.start(), Err(StartError::Busy));
    assert!(matches!(
        cycle.publish(second, Box::new(2)),
        Publish::Accepted
    ));
    assert!(!cycle.start_failed(second));
}

#[test]
fn publish_returns_stale_and_duplicate_values_for_disposal() {
    let mut cycle = Model::default();
    let stale = cycle.start().unwrap();
    assert!(cycle.start_failed(stale));
    let current = cycle.start().unwrap();
    assert!(matches!(cycle.publish(stale, Box::new(1)), Publish::Dispose(value) if *value == 1));
    assert!(matches!(
        cycle.publish(current, Box::new(2)),
        Publish::Accepted
    ));
    assert!(matches!(cycle.publish(current, Box::new(3)), Publish::Dispose(value) if *value == 3));
    assert!(cycle.close(stale).is_none());
    let (value, ticket) = cycle.close(current).unwrap().into_parts();
    assert_eq!(*value, 2);
    assert!(cycle.close(current).is_none());
    assert_eq!(cycle.start(), Err(StartError::Busy));
    drop(value);
    assert!(cycle.stopped(ticket));
    let reopened = cycle.start().unwrap();
    assert_ne!(current, reopened);
    assert!(matches!(cycle.publish(current, Box::new(4)), Publish::Dispose(value) if *value == 4));
    assert!(!cycle.stopped(StopTicket(current)));
    assert_eq!(cycle.start(), Err(StartError::Busy));
}

#[test]
fn cancelled_start_waits_for_failure_or_disposal_acknowledgement() {
    for returns_bridge in [false, true] {
        let mut cycle = Model::default();
        let attempt = cycle.start().unwrap();
        assert!(cycle.close(attempt).is_none());
        assert!(cycle.close(attempt).is_none());
        assert_eq!(cycle.start(), Err(StartError::Busy));
        if returns_bridge {
            let Publish::Stop(stop) = cycle.publish(attempt, Box::new(7)) else {
                panic!("cancelled bridge must be returned with an acknowledgement ticket");
            };
            assert_eq!(*stop.value, 7);
            assert!(!cycle.start_failed(attempt));
            assert_eq!(cycle.start(), Err(StartError::Busy));
            assert!(cycle.stopped(stop.ticket));
        } else {
            assert!(cycle.start_failed(attempt));
        }
        assert_ne!(cycle.start().unwrap(), attempt);
    }
}

#[test]
fn exit_is_terminal_from_each_phase() {
    for initial in ["idle", "starting", "cancelled", "running", "stopping"] {
        let mut cycle = Model::default();
        let attempt = (initial != "idle").then(|| cycle.start().unwrap());
        let mut stop = None;
        if let Some(id) = attempt {
            if initial == "cancelled" {
                assert!(cycle.close(id).is_none());
            } else if matches!(initial, "running" | "stopping") {
                assert!(matches!(cycle.publish(id, Box::new(9)), Publish::Accepted));
                if initial == "stopping" {
                    stop = cycle.close(id);
                }
            }
        }
        let on_exit = cycle.exit();
        assert_eq!(on_exit.is_some(), initial == "running", "{initial}");
        assert!(cycle.exit().is_none(), "{initial}");
        assert_eq!(cycle.start(), Err(StartError::Exiting), "{initial}");
        assert_eq!(cycle.is_exited(), initial == "idle", "{initial}");
        if let Some(id) = attempt {
            assert!(cycle.close(id).is_none());
            if matches!(initial, "starting" | "cancelled") {
                let Publish::Stop(late) = cycle.publish(id, Box::new(9)) else {
                    panic!("exit must dispose a late bridge before draining");
                };
                stop = Some(late);
            }
            let stop = stop.or(on_exit).unwrap();
            assert_eq!(*stop.value, 9);
            assert!(!cycle.is_exited());
            assert!(cycle.stopped(stop.ticket));
            assert!(matches!(
                cycle.publish(id, Box::new(8)),
                Publish::Dispose(_)
            ));
        }
        assert!(cycle.is_exited(), "{initial}");
        assert_eq!(cycle.start(), Err(StartError::Exiting), "{initial}");
    }
}

#[test]
fn exit_can_drain_a_failed_start_and_exhaustion_never_reuses_an_id() {
    let mut cycle = Model {
        last: u64::MAX - 1,
        ..Model::default()
    };
    let last = cycle.start().unwrap();
    assert_eq!(last, Attempt(u64::MAX));
    assert!(cycle.start_failed(last));
    assert_eq!(cycle.start(), Err(StartError::Exhausted));
    assert_eq!(cycle.start(), Err(StartError::Exhausted));

    let mut cycle = Model::default();
    let attempt = cycle.start().unwrap();
    assert!(cycle.exit().is_none());
    assert!(!cycle.is_exited());
    assert!(cycle.start_failed(attempt));
    assert!(cycle.is_exited());
}
