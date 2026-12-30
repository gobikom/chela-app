//! Private child-owner state contract (chela-app #19/#31 prerequisite, part A). NOT WIRED:
//! no runtime caller, and nothing here creates, kills or waits on an OS process; the owner
//! thread and its cleanup arrive in part B.
//!
//! Invariant: `pair` validates the `Policy` budget before any owner state exists, so an
//! out-of-bounds budget (including `Duration::MAX`) never reaches a supervisor. A
//! published `Terminal` is never replaced. A caller timeout returns `None` and never
//! touches state; every waiter that sees a terminal sees the same one. The `Owner` publishes
//! a stop request or its own drop for the OS supervisor to poll independently.
//! An `Observer` can never stop anything. State only moves forward
//! (`Starting` -> `Running` -> `Terminal`). Once `Running` records a stop cause, every
//! permitted successor carries that same cause, including the final `Exited` or
//! `Unconfirmed`; a `SpawnFailed` terminal is only consistent with `Starting`. A rejected
//! publication returns false and leaves the previous record intact. A `Supervisor` dropped without a terminal publishes `Unconfirmed`, so no waiter hangs.
//!
//! The vocabulary below describes part B's owner thread; part A only stores and publishes it.
#[cfg(all(test, unix))]
use std::sync::{atomic::AtomicBool, mpsc};
use std::{
    cell::Cell,
    io,
    process::ExitStatus,
    sync::{
        Arc, Condvar, Mutex, OnceLock,
        atomic::{AtomicU8, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::Notify;

/// Why the owner killed the child. Never conflated with how it exited.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopCause {
    /// `Owner::stop` was called.
    Requested,
    /// The event stream ended before the child exited.
    EventStreamEnded,
    /// The child announced its end but did not exit in time.
    ProcessEndDeadline,
    /// The driver finished or could no longer send commands.
    DriverEnded,
    /// The `Owner` was dropped.
    OwnerDropped,
    /// The startup handoff could not be sent (receiver already gone). Send-time only.
    HandoffDropped,
    /// `try_wait` failed `wait_error_budget` times in a row, so observation was abandoned.
    ObservationFailed(io::ErrorKind),
    /// The supervisor panicked before any other cause existed; recovery killed the child.
    SupervisorFailed,
}

const NO_STOP: u8 = 0;
const REQUESTED_STOP: u8 = 1;
const STREAM_ENDED: u8 = 2;
const END_DEADLINE: u8 = 3;
const DRIVER_ENDED: u8 = 4;
const SUPERVISOR_STOP: u8 = 5;
const OWNER_DROPPED: u8 = 6;
/// The child was asked to end by itself: no new command, and it is killed at `close_by`.
const CLOSING: u8 = 1 << 6;
const COMMANDS_RETIRED: u8 = 1 << 7;
const STOP_CAUSE_MASK: u8 = !(COMMANDS_RETIRED | CLOSING);

/// Request causes that can be published across threads in one atomic operation.
#[derive(Clone, Copy, Debug)]
#[repr(u8)]
pub(crate) enum StopRequest {
    Requested = REQUESTED_STOP,
    EventStreamEnded = STREAM_ENDED,
    ProcessEndDeadline = END_DEADLINE,
    DriverEnded = DRIVER_ENDED,
}

fn requested_cause(slot: u8) -> Option<StopCause> {
    match slot & STOP_CAUSE_MASK {
        REQUESTED_STOP => Some(StopCause::Requested),
        STREAM_ENDED => Some(StopCause::EventStreamEnded),
        END_DEADLINE => Some(StopCause::ProcessEndDeadline),
        DRIVER_ENDED => Some(StopCause::DriverEnded),
        OWNER_DROPPED => Some(StopCause::OwnerDropped),
        NO_STOP | SUPERVISOR_STOP => None,
        _ => unreachable!("unknown child stop selection"),
    }
}

/// The fixed failure classes that keep a record from being an observed exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Failure {
    /// A `kill` call failed (takes precedence over later wait errors).
    Kill(io::ErrorKind),
    /// `try_wait` failed after the kill.
    Wait(io::ErrorKind),
    /// Every kill succeeded but no exit was observed within the bounds.
    NoExitAfterKill,
    /// A panic left no cleanup outcome: in spawn (no child), or inside recovery's own
    /// cleanup after at least the first kill call.
    Panicked,
    /// The supervisor ended (dropped or unwound) without publishing a terminal.
    SupervisorEnded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Terminal {
    /// `try_wait` returned this status; the child is reaped. `stop: None` means the owner
    /// never killed it. `recovered` means the supervisor panicked and recovery observed it.
    Exited {
        status: ExitStatus,
        stop: Option<StopCause>,
        recovered: bool,
    },
    /// `Command::spawn` failed on the owner thread; no child exists.
    SpawnFailed(io::ErrorKind),
    /// No exit was observed (cleanup bounds exhausted or interrupted): the child may still
    /// be alive and is never reported as gone. `recovered` as for `Exited`.
    Unconfirmed {
        stop: Option<StopCause>,
        last: Failure,
        recovered: bool,
    },
}

/// Forward-only: `Starting` -> `Running` -> `Terminal` (see `Supervisor::publish`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum State {
    Starting,
    Running { stop: Option<StopCause> },
    Terminal(Terminal),
}

/// Explicit bounds for observation and cleanup retries, validated by `pair`.
/// Part A enforces only the bounds; the retry semantics are part B's contract. Worst-case
/// cleanup time is about `kill_attempts * (observe_after_kill + poll)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Policy {
    /// 1 ms to 1 s.
    pub poll: Duration,
    /// 1 to 10.
    pub kill_attempts: u32,
    /// At most 60 s, measured as elapsed time (no `Instant` arithmetic).
    pub observe_after_kill: Duration,
    /// 1 to 100 consecutive `try_wait` errors (reset by any `Ok`) before the owner kills.
    pub wait_error_budget: u32,
}

impl Policy {
    fn validated(self) -> io::Result<Self> {
        let ok = (Duration::from_millis(1)..=Duration::from_secs(1)).contains(&self.poll)
            && (1..=10).contains(&self.kill_attempts)
            && self.observe_after_kill <= Duration::from_secs(60)
            && (1..=100).contains(&self.wait_error_budget);
        if ok {
            Ok(self)
        } else {
            let msg = "child owner: policy out of bounds";
            Err(io::Error::new(io::ErrorKind::InvalidInput, msg))
        }
    }
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            poll: Duration::from_millis(20),
            kill_attempts: 3,
            observe_after_kill: Duration::from_secs(2),
            wait_error_budget: 3,
        }
    }
}

#[derive(Debug)]
struct TerminalRecord {
    result: Terminal,
    retirement_started: Instant,
    visible_at_latest: OnceLock<Instant>,
}

impl TerminalRecord {
    fn visible_by(&self, deadline: Instant) -> bool {
        self.visible_at_latest
            .get()
            .is_some_and(|visible_at_latest| *visible_at_latest <= deadline)
    }
}

struct Shared {
    state: Mutex<State>,
    terminal: OnceLock<TerminalRecord>,
    stop_cause: AtomicU8,
    /// When a child that was asked to end by itself is killed; only ever moved earlier.
    close_by: Mutex<Option<Instant>>,
    changed: Condvar,
    notify: Notify,
    #[cfg(all(test, unix))]
    waited: AtomicBool,
    #[cfg(all(test, unix))]
    first_wait: Mutex<Option<mpsc::Sender<()>>>,
}

impl Shared {
    fn select_stop(&self, cause: u8) -> std::result::Result<(), u8> {
        let mut current = self.stop_cause.load(Ordering::Relaxed);
        loop {
            let selected = current & STOP_CAUSE_MASK;
            if selected != NO_STOP {
                return Err(selected);
            }
            // Only the terminal bit or the first competing cause can change the value.
            match self.stop_cause.compare_exchange(
                current,
                current | cause,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return Ok(()),
                Err(observed) => current = observed,
            }
        }
    }

    // Poison is tolerated everywhere: `State` is `Copy` and assigned whole, so never torn.
    fn get(&self) -> State {
        *self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn close_by(&self) -> std::sync::MutexGuard<'_, Option<Instant>> {
        self.close_by.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn requested_stop(&self) -> Option<StopCause> {
        match self.get() {
            State::Running { stop } => stop,
            State::Starting | State::Terminal(_) => None,
        }
    }

    fn publish(&self, next: State) -> bool {
        self.publish_before_terminal_store(next, || {})
    }

    fn publish_before_terminal_store(&self, next: State, before_store: impl FnOnce()) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        // The whole transition table; no catch-all, so a new variant must be placed here.
        let allowed = match (*state, next) {
            (State::Terminal(_), _) => false,
            (State::Running { .. }, State::Starting) => false,
            (State::Running { .. }, State::Terminal(Terminal::SpawnFailed(_))) => false,
            (
                State::Running { stop: Some(c) },
                State::Running { stop }
                | State::Terminal(Terminal::Exited { stop, .. } | Terminal::Unconfirmed { stop, .. }),
            ) => stop == Some(c),
            (State::Starting, _) | (State::Running { stop: None }, _) => true,
        };
        if allowed {
            *state = next;
            if let State::Terminal(terminal) = next {
                // The transition table excludes a second terminal publication.
                before_store();
                let record = TerminalRecord {
                    result: terminal,
                    retirement_started: Instant::now(),
                    visible_at_latest: OnceLock::new(),
                };
                self.stop_cause
                    .fetch_or(COMMANDS_RETIRED, Ordering::Relaxed);
                self.terminal.set(record).expect("terminal published once");
                // Sample after the store to bound when the outcome became
                // visible to readers.
                self.terminal
                    .get()
                    .expect("terminal just published")
                    .visible_at_latest
                    .set(Instant::now())
                    .expect("visibility bound published once");
            }
            drop(state);
            self.changed.notify_all();
            self.notify.notify_waiters();
        }
        allowed
    }
}

/// Read-only view: cloning or dropping it never stops the child.
#[derive(Clone)]
pub(crate) struct Observer(Arc<Shared>);

/// A single write whose dispatch decision preceded retirement.
pub(crate) struct CommandClaim(());

impl Observer {
    pub fn state(&self) -> State {
        self.0.get()
    }

    #[cfg(all(test, unix))]
    pub(crate) fn waited_with_budget(&self) -> bool {
        self.0.waited.load(Ordering::Relaxed)
    }

    #[cfg(all(test, unix))]
    pub(crate) fn notify_at_first_wait(&self) -> mpsc::Receiver<()> {
        let (tx, rx) = mpsc::channel();
        *self.0.first_wait.lock().unwrap() = Some(tx);
        rx
    }

    #[cfg(all(test, unix))]
    fn record_budgeted_wait(&self) {
        self.0.waited.store(true, Ordering::Relaxed);
        if let Some(tx) = self.0.first_wait.lock().unwrap().take() {
            let _ = tx.send(());
        }
    }

    /// Blocks the calling OS thread; `None` means the caller timed out, not that it exited.
    pub fn wait_blocking(&self, timeout: Duration) -> Option<Terminal> {
        let state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(all(test, unix))]
        if !timeout.is_zero() && !matches!(*state, State::Terminal(_)) {
            self.record_budgeted_wait();
        }
        let (state, _) = self
            .0
            .changed
            .wait_timeout_while(state, timeout, |s| !matches!(s, State::Terminal(_)))
            .unwrap_or_else(|e| e.into_inner());
        match *state {
            State::Terminal(t) => Some(t),
            State::Starting | State::Running { .. } => None,
        }
    }

    /// Snapshot of the immutable record, independent of phase contention.
    pub(crate) fn try_terminal(&self) -> Option<Terminal> {
        self.0.terminal.get().map(|record| record.result)
    }

    pub(crate) fn natural_exit_at(&self) -> Option<Instant> {
        let record = self.0.terminal.get()?;
        matches!(
            record.result,
            Terminal::Exited {
                stop: None,
                recovered: false,
                ..
            }
        )
        .then_some(record.retirement_started)
    }

    /// Orders the start of a command against stop selection and terminal publication.
    /// A caller checks again before dispatch if a queue separates admission from dispatch.
    pub(crate) fn claim_command(&self) -> Option<CommandClaim> {
        self.0
            .stop_cause
            .compare_exchange(NO_STOP, NO_STOP, Ordering::Relaxed, Ordering::Relaxed)
            .ok()
            .map(|_| CommandClaim(()))
    }

    /// Reads the immutable terminal without taking the phase lock or re-locking
    /// after a timed condition wait.
    pub(crate) fn wait_until(&self, deadline: Instant) -> Option<Terminal> {
        self.wait_until_after_pending(deadline, || {})
    }

    fn wait_until_after_pending(
        &self,
        deadline: Instant,
        mut on_pending: impl FnMut(),
    ) -> Option<Terminal> {
        const POLL: Duration = Duration::from_millis(5);
        loop {
            let record = self.0.terminal.get();
            let observed_at = Instant::now();
            if let Some(record) = record {
                return (observed_at <= deadline || record.visible_by(deadline))
                    .then_some(record.result);
            }
            if observed_at >= deadline {
                // A publication may have appeared between the empty read
                // and the clock sample. Check for prior visibility once.
                return self
                    .0
                    .terminal
                    .get()
                    .filter(|record| record.visible_by(deadline))
                    .map(|record| record.result);
            }
            #[cfg(all(test, unix))]
            self.record_budgeted_wait();
            on_pending();
            std::thread::sleep(deadline.saturating_duration_since(Instant::now()).min(POLL));
        }
    }

    /// Cancel-safe: dropping this future affects nothing but this caller.
    pub async fn terminal(&self) -> Terminal {
        loop {
            let notified = self.0.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let State::Terminal(t) = self.0.get() {
                return t;
            }
            notified.await;
        }
    }
}

/// What a [`Watched`] follows: a task's chela, which a Safety change replaces (#559).
struct View {
    current: Observer,
    /// Between the old process's exit and the new one being ready: the task has not ended.
    replacing: bool,
    /// The task's chela is being stopped for good.
    closed: bool,
    /// And it is given time to end by itself first: the driver is to close it.
    closing: bool,
}

struct Followed {
    view: Mutex<View>,
    changed: Condvar,
    moved: tokio::sync::watch::Sender<u64>,
}

impl Followed {
    fn update(&self, change: impl FnOnce(&mut View)) {
        change(&mut self.view.lock().unwrap_or_else(|e| e.into_inner()));
        self.changed.notify_all();
        self.moved.send_modify(|n| *n += 1);
    }

    fn view(&self) -> std::sync::MutexGuard<'_, View> {
        self.view.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn get(&self) -> (Observer, bool) {
        let view = self.view();
        (view.current.clone(), view.replacing)
    }
}

/// The stop capability of a task across replacements of its chela. At most one child is live:
/// a replacement is installed only after the one before it was seen to exit.
pub(crate) struct Slot {
    owner: Mutex<(Owner, bool)>,
    followed: Arc<Followed>,
}

impl Slot {
    pub(crate) fn new(owner: Owner) -> Arc<Self> {
        let followed = Arc::new(Followed {
            view: Mutex::new(View {
                current: owner.observer(),
                replacing: false,
                closed: false,
                closing: false,
            }),
            changed: Condvar::new(),
            moved: tokio::sync::watch::channel(0).0,
        });
        Arc::new(Self {
            owner: Mutex::new((owner, false)),
            followed,
        })
    }

    pub(crate) fn watched(&self) -> Watched {
        Watched(self.followed.clone())
    }

    /// The child there is now, whatever happens to the task later.
    pub(crate) fn current(&self) -> Observer {
        self.followed.get().0
    }

    fn owner(&self) -> std::sync::MutexGuard<'_, (Owner, bool)> {
        self.owner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn stop_requested(&self) -> bool {
        self.owner().0.stop_requested()
    }

    /// Stops the task's chela for good: no replacement starts after this.
    pub(crate) fn stop(&self) {
        self.stop_with_cause(StopRequest::Requested);
    }

    pub(crate) fn stop_with_cause(&self, cause: StopRequest) {
        let mut owner = self.owner();
        owner.1 = true;
        self.followed.update(|view| view.closed = true);
        owner.0.stop_with_cause(cause);
    }

    /// Ends the task's chela for good, giving it `grace` to end by itself: no replacement
    /// starts and no command is claimed after this.
    pub(crate) fn close_within(&self, grace: Duration) {
        let mut owner = self.owner();
        owner.1 = true;
        owner.0.close_within(grace);
        self.followed.update(|view| {
            view.closed = true;
            view.closing = true;
        });
    }

    /// The driver is to close chela.
    pub(crate) fn closing(&self) -> bool {
        self.followed.view().closing
    }

    /// Changes whenever [`Slot::closing`] may have.
    pub(crate) fn moves(&self) -> tokio::sync::watch::Receiver<u64> {
        self.followed.moved.subscribe()
    }

    pub(crate) fn closed(&self) -> bool {
        self.owner().1
    }

    /// Stops the child there is now; the task goes on.
    pub(crate) fn stop_current(&self) {
        self.owner().0.stop();
    }

    /// The replacement timed out; do not take away grace if Close already won the owner lock.
    pub(crate) fn stop_current_unless_closing(&self) {
        let owner = self.owner();
        if !self.closing() {
            owner.0.stop();
        }
    }

    /// The old child is about to be closed. `None`: the task is stopping, leave it alone.
    pub(crate) fn replace(&self) -> Option<Arc<Replacing>> {
        let owner = self.owner();
        if owner.1 {
            return None;
        }
        self.followed.update(|view| view.replacing = true);
        Some(Arc::new(Replacing(self.followed.clone())))
    }

    /// Takes the new child, whose predecessor has exited. `false`: the task stopped meanwhile,
    /// and the new child is being stopped too.
    pub(crate) fn install(&self, new: Owner) -> bool {
        let mut owner = self.owner();
        self.followed.update(|view| view.current = new.observer());
        owner.0 = new;
        if owner.1 {
            // Closing: the caller drops the new child's input, so it ends by itself and
            // releases the session it just took.
            if self.closing() {
                owner.0.close_within(crate::lifecycle::CLOSE_GRACE);
            } else {
                owner.0.stop();
            }
        }
        !owner.1
    }
}

/// Held while a replacement runs; dropping it (done, failed or cancelled) lets observers see
/// whatever child is then current, running or ended.
pub(crate) struct Replacing(Arc<Followed>);

impl Drop for Replacing {
    fn drop(&mut self) {
        self.0.update(|view| view.replacing = false);
    }
}

/// An [`Observer`] of a task rather than of one process: during a replacement the task has
/// neither ended nor retired.
#[derive(Clone)]
pub(crate) struct Watched(Arc<Followed>);

impl Watched {
    #[cfg(test)]
    pub(crate) fn of(observer: Observer) -> Self {
        Self(Arc::new(Followed {
            view: Mutex::new(View {
                current: observer,
                replacing: false,
                closed: false,
                closing: false,
            }),
            changed: Condvar::new(),
            moved: tokio::sync::watch::channel(0).0,
        }))
    }

    #[cfg(all(test, target_os = "linux"))]
    pub(crate) fn current(&self) -> Observer {
        self.0.get().0
    }

    fn settled(&self) -> Option<Observer> {
        let (current, replacing) = self.0.get();
        (!replacing).then_some(current)
    }

    pub(crate) fn try_terminal(&self) -> Option<Terminal> {
        self.settled()?.try_terminal()
    }

    pub(crate) fn natural_exit_at(&self) -> Option<Instant> {
        self.settled()?.natural_exit_at()
    }

    pub(crate) fn claim_command(&self) -> Option<CommandClaim> {
        let view = self.0.view.lock().unwrap_or_else(|e| e.into_inner());
        if !view.replacing {
            return view.current.claim_command();
        }
        (!view.closed).then_some(CommandClaim(()))
    }

    pub(crate) async fn terminal(&self) -> Terminal {
        let mut moved = self.0.moved.subscribe();
        loop {
            moved.borrow_and_update();
            let Some(current) = self.settled() else {
                // The sender lives as long as `self`.
                let _ = moved.changed().await;
                continue;
            };
            tokio::select! {
                terminal = current.terminal() => {
                    // A replacement may have begun before this exit was read.
                    if !moved.has_changed().unwrap_or(false) {
                        return terminal;
                    }
                }
                _ = moved.changed() => {}
            }
        }
    }

    /// Blocks until no replacement runs; `false`: the deadline passed first.
    fn wait_settled(&self, deadline: Instant) -> bool {
        let view = self.0.view.lock().unwrap_or_else(|e| e.into_inner());
        let left = deadline.saturating_duration_since(Instant::now());
        let (view, _) = self
            .0
            .changed
            .wait_timeout_while(view, left, |view| view.replacing)
            .unwrap_or_else(|e| e.into_inner());
        !view.replacing
    }

    pub(crate) fn wait_blocking(&self, timeout: Duration) -> Option<Terminal> {
        let deadline = Instant::now() + timeout;
        if !self.wait_settled(deadline) {
            return None;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        self.settled()?.wait_blocking(left)
    }

    pub(crate) fn wait_until(&self, deadline: Instant) -> Option<Terminal> {
        if !self.wait_settled(deadline) {
            return None;
        }
        self.settled()?.wait_until(deadline)
    }
}

/// The single stop-capable handle. Dropping it selects `OwnerDropped` if still idle.
pub(crate) struct Owner {
    observer: Observer,
}

impl Owner {
    pub fn observer(&self) -> Observer {
        self.observer.clone()
    }

    /// Idempotent and non-blocking.
    pub fn stop(&self) {
        self.stop_with_cause(StopRequest::Requested);
    }

    fn publish_stop(&self, code: u8) {
        let _ = self.observer.0.select_stop(code);
    }

    pub(crate) fn stop_with_cause(&self, cause: StopRequest) {
        self.publish_stop(cause as u8);
    }

    /// The child is to end by itself (the driver closes its input): no new command starts, and
    /// the owner thread kills it if it is still there after `grace`, with or without a runtime.
    /// Idempotent and non-blocking; a later call can only shorten the time.
    pub(crate) fn close_within(&self, grace: Duration) {
        let by = Instant::now() + grace;
        {
            let mut close_by = self.observer.0.close_by();
            *close_by = Some(close_by.map_or(by, |old| old.min(by)));
        }
        self.observer
            .0
            .stop_cause
            .fetch_or(CLOSING, Ordering::Relaxed);
    }

    /// `true` once cleanup has been selected by either side; never reset.
    pub fn stop_requested(&self) -> bool {
        self.observer.0.stop_cause.load(Ordering::Relaxed) & STOP_CAUSE_MASK != NO_STOP
    }

    /// Requests stop, then blocks up to `timeout`; `None` is a caller timeout, not an exit.
    pub fn stop_and_wait(&self, timeout: Duration) -> Option<Terminal> {
        self.stop();
        self.observer.wait_blocking(timeout)
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        self.publish_stop(OWNER_DROPPED);
    }
}

/// The supervisor's side of one `Owner` and the state it publishes.
pub(crate) struct Supervisor {
    policy: Policy,
    shared: Arc<Shared>,
    // The same OS supervisor selects and consumes the fallback detail.
    fallback: Cell<Option<StopCause>>,
}

impl Supervisor {
    pub fn selected_stop(&self) -> Option<StopCause> {
        requested_cause(self.shared.stop_cause.load(Ordering::Relaxed))
            .or_else(|| self.fallback.get())
    }

    /// Claim a fallback cause only if a competing stop has not selected one.
    pub fn select_stop(&self, fallback: StopCause) -> StopCause {
        match self.shared.select_stop(SUPERVISOR_STOP) {
            Ok(_) => {
                self.fallback.set(Some(fallback));
                fallback
            }
            Err(SUPERVISOR_STOP) => self.fallback.get().expect("supervisor keeps the fallback"),
            Err(request) => requested_cause(request).expect("owner published its stop cause"),
        }
    }

    /// The child was asked to end by itself.
    pub(crate) fn closing(&self) -> bool {
        self.shared.close_by().is_some()
    }

    /// The time it had for that has passed.
    pub(crate) fn close_overdue(&self) -> bool {
        self.shared
            .close_by()
            .is_some_and(|by| Instant::now() >= by)
    }

    /// The budget `pair` validated; read-only, so it cannot leave the bounds afterwards.
    pub fn policy(&self) -> Policy {
        self.policy
    }

    /// Forward-only. Returns false, changing nothing, for a regression (`Running` to
    /// `Starting`), a successor (`Running` or terminal) that erases or changes the recorded
    /// stop cause, `SpawnFailed` after `Running`, or anything after a terminal.
    #[must_use]
    pub fn publish(&self, next: State) -> bool {
        self.shared.publish(next)
    }

    /// The cause recorded in `Running`; `None` in `Starting` and after a terminal (the
    /// cause then lives in the `Terminal`).
    pub fn requested_stop(&self) -> Option<StopCause> {
        self.shared.requested_stop()
    }
}

impl Drop for Supervisor {
    /// Backstop: never reports the child as gone, and leaves no waiter hanging.
    fn drop(&mut self) {
        let stop = self.requested_stop().or_else(|| self.selected_stop());
        let last = Failure::SupervisorEnded;
        let ended = Terminal::Unconfirmed {
            stop,
            last,
            recovered: false,
        };
        // false: a terminal was already published, and it stands.
        let _ = self.publish(State::Terminal(ended));
    }
}

/// Validates `policy`, then creates a connected owner and supervisor in `Starting`.
pub(crate) fn pair(policy: Policy) -> io::Result<(Owner, Supervisor)> {
    let policy = policy.validated()?;
    let shared = Arc::new(Shared {
        state: Mutex::new(State::Starting),
        terminal: OnceLock::new(),
        stop_cause: AtomicU8::new(NO_STOP),
        close_by: Mutex::new(None),
        changed: Condvar::new(),
        notify: Notify::new(),
        #[cfg(all(test, unix))]
        waited: AtomicBool::new(false),
        #[cfg(all(test, unix))]
        first_wait: Mutex::new(None),
    });
    let owner = Owner {
        observer: Observer(shared.clone()),
    };
    Ok((
        owner,
        Supervisor {
            policy,
            shared,
            fallback: Cell::new(None),
        },
    ))
}

#[cfg(all(test, unix))]
#[path = "child_owner_tests.rs"]
mod tests;
