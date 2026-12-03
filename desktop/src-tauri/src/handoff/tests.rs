use super::*;

#[test]
fn setup_close_and_activation_require_the_current_attempt_and_phase() {
    let attempt = Attempt::from_window_label("chat-2").unwrap();
    let stale = Attempt::from_window_label("chat-1").unwrap();
    for registered in [false, true] {
        let mut intent = Intent::PendingSetup(attempt);
        assert!(!intent.commit(attempt));
        assert!(!intent.register(stale));
        if registered {
            assert!(intent.register(attempt));
            assert!(!intent.commit(stale));
        }
        assert!(intent.setup_closed());
        assert!(!intent.setup_closed());
        assert!(!intent.register(attempt));
        assert!(!intent.commit(attempt));
    }
    let mut intent = Intent::PendingSetup(attempt);
    assert!(intent.register(attempt));
    assert!(intent.commit(attempt));
    assert!(!intent.setup_closed());
    assert!(!intent.commit(attempt));
}
