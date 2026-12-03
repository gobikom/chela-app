//! One owner for the bridge's life: starting -> running -> stopping -> idle. Startup, window
//! close and exit all go through here, so a late startup result, a close racing an exit and
//! a window-build failure each end in exactly one shutdown. No lock is held across an await.
use std::sync::{Mutex, MutexGuard, PoisonError};

pub enum Phase<R, J> {
    Starting,
    Running(R),
    Stopping(J),
    Idle,
}

pub struct Life<R, J>(Mutex<Phase<R, J>>);

impl<R, J> Default for Life<R, J> {
    fn default() -> Self {
        Self(Mutex::new(Phase::Starting))
    }
}

impl<R, J> Life<R, J> {
    fn lock(&self) -> MutexGuard<'_, Phase<R, J>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn begin(&self) -> bool {
        let mut p = self.lock();
        if matches!(*p, Phase::Idle) {
            *p = Phase::Starting;
            true
        } else {
            false
        }
    }

    pub fn failed(&self) {
        let mut p = self.lock();
        if matches!(*p, Phase::Starting) {
            *p = Phase::Idle;
        }
    }

    /// Take the bridge for Settings, blocking new starts until shutdown finishes.
    pub fn begin_settings(&self) -> Option<R> {
        let mut p = self.lock();
        if matches!(*p, Phase::Running(_))
            && let Phase::Running(r) = std::mem::replace(&mut *p, Phase::Starting)
        {
            Some(r)
        } else {
            None
        }
    }

    /// Starting -> Running. In any other phase an exit already began: `r` comes back and the
    /// caller shuts it down instead of opening a window.
    pub fn publish(&self, r: R) -> Result<(), R> {
        let mut p = self.lock();
        if matches!(*p, Phase::Starting) {
            *p = Phase::Running(r);
            Ok(())
        } else {
            Err(r)
        }
    }

    /// Keep starts blocked after a failed window build until the caller shuts the value down.
    pub fn rollback(&self) -> Option<R> {
        let mut p = self.lock();
        match std::mem::replace(&mut *p, Phase::Starting) {
            Phase::Running(r) => Some(r),
            other => {
                *p = other;
                None
            }
        }
    }

    /// Running -> Stopping(spawn(r)): the window closed, shut down in the background. `spawn`
    /// must not block.
    pub fn stopping(&self, spawn: impl FnOnce(R) -> J) {
        let mut p = self.lock();
        match std::mem::replace(&mut *p, Phase::Idle) {
            Phase::Running(r) => *p = Phase::Stopping(spawn(r)),
            other => *p = other,
        }
    }

    /// Any -> Idle, handing back what was owned so exit can finish or await it. A second
    /// call finds Idle: shutdown is idempotent.
    pub fn close(&self) -> Phase<R, J> {
        std::mem::replace(&mut *self.lock(), Phase::Idle)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type L = Life<u8, &'static str>;

    #[test]
    fn publish_then_close_returns_running_once() {
        let l = L::default();
        assert!(l.publish(1).is_ok());
        assert!(matches!(l.close(), Phase::Running(1)));
        assert!(matches!(l.close(), Phase::Idle));
    }
    #[test]
    fn exit_while_starting_rejects_the_late_result() {
        let l = L::default();
        assert!(matches!(l.close(), Phase::Starting));
        assert_eq!(l.publish(7).unwrap_err(), 7);
    }
    #[test]
    fn close_window_then_exit_awaits_the_same_shutdown() {
        let l = L::default();
        l.publish(1).unwrap();
        l.stopping(|r| if r == 1 { "job" } else { "?" });
        l.stopping(|_| "second"); // idempotent: nothing left to stop
        assert!(matches!(l.close(), Phase::Stopping("job")));
        assert!(matches!(l.close(), Phase::Idle));
    }
    #[test]
    fn rollback_returns_the_value_once() {
        let l = L::default();
        l.publish(3).unwrap();
        assert_eq!(l.rollback(), Some(3));
        assert_eq!(l.rollback(), None);
        assert!(!l.begin());
        l.failed();
        assert!(l.publish(4).is_err());
    }
    #[test]
    fn settings_shutdown_excludes_another_start_until_complete() {
        let l = L::default();
        l.publish(1).unwrap();
        assert_eq!(l.begin_settings(), Some(1));
        assert_eq!(l.begin_settings(), None);
        assert!(!l.begin());
        l.stopping(|_| "unexpected shutdown");
        l.failed();
        assert!(l.begin());
        assert!(!l.begin());
        l.publish(2).unwrap();
        assert!(matches!(l.close(), Phase::Running(2)));
    }

    #[test]
    fn poisoned_lock_still_closes() {
        let l = std::sync::Arc::new(L::default());
        l.publish(5).unwrap();
        let l2 = l.clone();
        let _ = std::thread::spawn(move || {
            let _g = l2.0.lock().unwrap();
            panic!("poison");
        })
        .join();
        assert!(matches!(l.close(), Phase::Running(5)));
    }
}
