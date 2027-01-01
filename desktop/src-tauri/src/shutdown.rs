//! The bounded stop of the children, run off the main thread (macOS): the windows are hidden, the event loop keeps
//! going and the exit is held until the stop is over. No Tauri types here: the caller gives the work and the exit.
//!
//! `prepare` runs on the calling thread before it returns (it refuses anything new and asks the children to end); the
//! closure it returns does the waiting on a thread of its own.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))] // only macOS holds an exit for the stop
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

type Then = Box<dyn FnOnce(i32) + Send>;

/// The most a held exit waits for its stop workers before it goes on with its code.
pub(crate) const STOP_WAIT_LIMIT: Duration = Duration::from_secs(12);

/// What an exit request does next.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Exit {
    /// The stop is over: let the app exit.
    Proceed,
    /// A stop is under way; the exit follows it by itself.
    Hold,
}

struct State {
    running: usize,
    /// The exit that was asked for, with its latest code.
    exit: Option<(i32, Then)>,
    done: bool,
}

pub(crate) struct Shutdown {
    state: Mutex<State>,
    idle: Condvar,
    /// How long a held exit may wait for the stop workers (injectable for tests).
    limit: Duration,
}

pub(crate) static SHUTDOWN: Shutdown = Shutdown::new();

/// Counts one worker out, also if its work panicked.
struct Worker(&'static Shutdown);

impl Drop for Worker {
    fn drop(&mut self) {
        let shutdown = self.0;
        let exit = {
            let mut state = shutdown.lock();
            state.running -= 1;
            if state.running > 0 {
                return;
            }
            let exit = state.exit.take();
            state.done |= exit.is_some();
            exit
        };
        shutdown.idle.notify_all();
        if let Some((code, then)) = exit {
            then(code);
        }
    }
}

impl Shutdown {
    pub(crate) const fn new() -> Self {
        Self::with_limit(STOP_WAIT_LIMIT)
    }

    const fn with_limit(limit: Duration) -> Self {
        Self {
            state: Mutex::new(State {
                running: 0,
                exit: None,
                done: false,
            }),
            idle: Condvar::new(),
            limit,
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The app was asked to exit. The first request starts the stop; `then(code)` is called once every stop is over.
    /// Later requests are held too (the last code wins) until then.
    pub(crate) fn exit_requested<W: FnOnce() + Send + 'static>(
        &'static self,
        code: i32,
        prepare: impl FnOnce() -> W,
        then: impl FnOnce(i32) + Send + 'static,
    ) -> Exit {
        {
            let mut state = self.lock();
            if state.done {
                return Exit::Proceed;
            }
            if let Some(exit) = state.exit.as_mut() {
                exit.0 = code;
                return Exit::Hold;
            }
            state.exit = Some((code, Box::new(then)));
            state.running += 1;
        }
        self.spawn(prepare);
        self.arm_limit();
        Exit::Hold
    }

    /// Calls the held exit with its latest code once the overall limit passes, unless the workers got there
    /// first. Only one of this and the last worker's drop takes the exit, so it is called exactly once.
    fn arm_limit(&'static self) {
        let limit = self.limit;
        // Without this thread the exit still goes on with its last worker.
        let _ = std::thread::Builder::new().spawn(move || {
            let state = self.lock();
            let (mut state, _) = self
                .idle
                .wait_timeout_while(state, limit, |state| !state.done)
                .unwrap_or_else(PoisonError::into_inner);
            if state.done {
                return;
            }
            let exit = state.exit.take();
            state.done |= exit.is_some();
            drop(state);
            if let Some((code, then)) = exit {
                then(code);
            }
        });
    }

    /// A stop that is not itself an exit (a window that is gone). An exit asked for meanwhile waits for it.
    pub(crate) fn stop<W: FnOnce() + Send + 'static>(&'static self, prepare: impl FnOnce() -> W) {
        self.lock().running += 1;
        self.spawn(prepare);
    }

    fn spawn<W: FnOnce() + Send + 'static>(&'static self, prepare: impl FnOnce() -> W) {
        let worker = Worker(self);
        let work = prepare();
        std::thread::spawn(move || {
            let _worker = worker;
            work();
        });
    }

    /// Waits until no stop is running, at most `limit`: for an exit that cannot be held (macOS `terminate:`).
    /// `false`: the limit passed first.
    pub(crate) fn wait(&self, limit: Duration) -> bool {
        let (state, _) = self
            .idle
            .wait_timeout_while(self.lock(), limit, |state| state.running > 0)
            .unwrap_or_else(PoisonError::into_inner);
        state.running == 0
    }

    /// The exit went on at its limit while a stop was still running: there is nothing more to wait for.
    pub(crate) fn gave_up(&self) -> bool {
        let state = self.lock();
        state.done && state.running > 0
    }

    /// The app is on its way out: no window is brought back.
    pub(crate) fn quitting(&self) -> bool {
        let state = self.lock();
        state.done || state.exit.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{Receiver, Sender, channel};

    /// Work that runs until the test lets it, and says where it ran.
    fn held(
        started: Sender<std::thread::ThreadId>,
        release: Receiver<()>,
    ) -> impl FnOnce() + Send + 'static {
        move || {
            started.send(std::thread::current().id()).unwrap();
            let _ = release.recv();
        }
    }

    fn exits() -> (impl FnOnce(i32) + Send + 'static, Receiver<i32>) {
        let (tx, rx) = channel();
        (move |code| tx.send(code).unwrap(), rx)
    }

    fn unused() -> fn() {
        panic!("a second stop was started")
    }

    /// A held exit that outlives its overall limit goes on once, and a later worker end is not a second exit.
    #[test]
    fn a_held_exit_ends_at_its_limit_once_and_a_later_worker_end_does_not_call_it_again() {
        static S: Shutdown = Shutdown::with_limit(Duration::ZERO);
        let (started, at) = channel();
        let (release, held_until) = channel();
        let (then, exited) = exits();
        assert_eq!(
            S.exit_requested(5, || held(started, held_until), then),
            Exit::Hold
        );
        at.recv().unwrap();
        assert_eq!(
            exited.recv().unwrap(),
            5,
            "the limit called the exit anyway"
        );
        assert!(S.gave_up(), "a stop is still running");
        assert_eq!(S.exit_requested(9, unused, |_| {}), Exit::Proceed);
        release.send(()).unwrap();
        assert!(S.wait(Duration::from_secs(600)), "the worker ended");
        assert!(!S.gave_up());
        assert!(
            exited.try_recv().is_err(),
            "the later end must not call it again"
        );
    }

    #[test]
    fn an_exit_waits_off_the_calling_thread_and_later_requests_are_held() {
        static S: Shutdown = Shutdown::new();
        let (started, at) = channel();
        let (release, held_until) = channel();
        let (then, exited) = exits();
        let mut prepared = None;
        assert!(!S.quitting());
        let first = S.exit_requested(
            0,
            || {
                prepared = Some(std::thread::current().id());
                held(started, held_until)
            },
            then,
        );
        // Back at once with the work still waiting: the caller's thread is free.
        assert_eq!(first, Exit::Hold);
        assert_eq!(prepared, Some(std::thread::current().id()));
        assert_ne!(at.recv().unwrap(), std::thread::current().id());
        assert!(S.quitting());
        assert!(!S.wait(Duration::ZERO), "the bounded wait gives up");
        assert!(!S.gave_up(), "the exit is still held, not past its limit");
        assert_eq!(S.exit_requested(7, unused, |_| {}), Exit::Hold);
        assert!(exited.try_recv().is_err(), "no exit before the stop ended");
        release.send(()).unwrap();
        assert_eq!(exited.recv().unwrap(), 7);
        assert!(exited.recv().is_err(), "one exit");
        assert_eq!(S.exit_requested(7, unused, |_| {}), Exit::Proceed);
        assert!(S.wait(Duration::ZERO));
    }

    #[test]
    fn an_exit_during_another_stop_follows_both() {
        static S: Shutdown = Shutdown::new();
        let (started, at) = channel();
        let (release_window, window) = channel();
        let (release_exit, exit) = channel();
        let (then, exited) = exits();
        S.stop(|| held(started.clone(), window));
        at.recv().unwrap();
        assert!(!S.quitting(), "a window that is gone is not an exit");
        assert_eq!(
            S.exit_requested(0, || held(started, exit), then),
            Exit::Hold
        );
        at.recv().unwrap();
        release_exit.send(()).unwrap();
        // The exit's own worker has counted out, and the exit is still held for the first stop.
        while S.lock().running > 1 {
            std::thread::yield_now();
        }
        assert!(S.lock().exit.is_some(), "the first stop still runs");
        assert!(exited.try_recv().is_err());
        release_window.send(()).unwrap();
        assert_eq!(exited.recv().unwrap(), 0);
    }

    #[test]
    fn a_stop_that_is_not_an_exit_leaves_the_next_exit_its_own_stop() {
        static S: Shutdown = Shutdown::new();
        S.stop(|| || {});
        assert!(S.wait(Duration::from_secs(600)));
        let (started, at) = channel();
        let (release, held_until) = channel();
        let (then, exited) = exits();
        assert_eq!(
            S.exit_requested(3, || held(started, held_until), then),
            Exit::Hold
        );
        at.recv().unwrap();
        release.send(()).unwrap();
        assert_eq!(exited.recv().unwrap(), 3);
    }

    /// The exit that cannot be held: it returns only once the running stop is over.
    #[test]
    fn a_wait_returns_when_the_running_stop_ends() {
        static S: Shutdown = Shutdown::new();
        let (release, held_until) = channel();
        let (started, at) = channel();
        S.stop(|| held(started, held_until));
        at.recv().unwrap();
        let (waited, ended) = channel();
        let waiter = std::thread::spawn(move || {
            waited.send(S.wait(Duration::from_secs(600))).unwrap();
        });
        assert!(ended.try_recv().is_err());
        release.send(()).unwrap();
        assert!(ended.recv().unwrap());
        waiter.join().unwrap();
    }

    #[test]
    fn a_stop_that_panics_still_lets_the_app_exit() {
        static S: Shutdown = Shutdown::new();
        let (then, exited) = exits();
        assert_eq!(
            S.exit_requested(1, || || panic!("the stop failed"), then),
            Exit::Hold
        );
        assert_eq!(exited.recv().unwrap(), 1);
    }
}
