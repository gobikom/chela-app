//! A supervisor owns the child process; one driver is the only writer to chela's stdin.
//! I-L: after the child exits, UI commands get `error{agent_stopped}`; no auto-restart.
//! `Handle::stopped` serves late controllers; it is not proof of OS exit.
use crate::{
    protocol::{UiCommand, UiEvent},
    session::{ReplyError, Session},
    wire::{Events, Input, Wire},
};
use serde_json::{Value, json};
use std::{
    process::ExitStatus,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    process::Child,
    sync::{Notify, broadcast, mpsc, watch},
    task::JoinHandle,
};

pub struct Handle {
    pub commands: mpsc::Sender<UiCommand>,
    pub events: broadcast::Sender<UiEvent>,
    /// `Some(reason)` once chela is gone (or the driver died). Never reset.
    pub stopped: watch::Sender<Option<String>>,
    driver: tokio::task::AbortHandle,
    stop: Arc<Notify>,
    requested: Arc<AtomicBool>,
    reaped: watch::Receiver<Option<ReapResult>>,
}

pub(crate) const REAP_WAIT: Duration = Duration::from_secs(3);
type ReapResult = Result<ExitStatus, CleanupError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum CleanupError {
    #[error("chela cleanup unconfirmed: child wait failed")]
    Wait,
    #[error("chela cleanup unconfirmed: child kill or wait failed")]
    Kill,
    #[error("chela cleanup unconfirmed: child shutdown timed out")]
    Timeout,
    #[error("chela cleanup unconfirmed: process supervisor disappeared")]
    Supervisor,
}

impl Handle {
    /// Stop the driver even if command senders are open, then await the process owner's result.
    pub async fn shutdown(mut self) -> Result<ExitStatus, CleanupError> {
        self.abort();
        tokio::time::timeout(REAP_WAIT, observed(&mut self.reaped))
            .await
            .unwrap_or(Err(CleanupError::Timeout))
    }

    /// Best effort only: the supervisor must still run to observe OS exit.
    pub fn abort(&self) {
        self.requested.store(true, Ordering::Release);
        self.stop.notify_one();
        self.driver.abort();
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        self.abort();
    }
}

async fn observed(reaped: &mut watch::Receiver<Option<ReapResult>>) -> ReapResult {
    match reaped.wait_for(Option::is_some).await {
        Ok(result) => result.expect("wait_for matched a result"),
        Err(_) => Err(CleanupError::Supervisor),
    }
}

pub fn spawn(wire: Wire) -> Handle {
    let (commands, rx) = mpsc::channel(32);
    let (events, _) = broadcast::channel(256);
    let (stopped, _) = watch::channel(None);
    let (result, reaped) = watch::channel(None);
    let stop = Arc::new(Notify::new());
    let task = tokio::spawn(drive(
        wire.events,
        wire.input,
        rx,
        events.clone(),
        stopped.clone(),
        stop.clone(),
        reaped.clone(),
    ));
    let driver = task.abort_handle();
    let requested = Arc::new(AtomicBool::new(false));
    tokio::spawn(supervise(
        wire.child,
        task,
        stop.clone(),
        requested.clone(),
        result,
        events.clone(),
        stopped.clone(),
    ));
    Handle {
        commands,
        events,
        stopped,
        driver,
        stop,
        requested,
        reaped,
    }
}

struct AbortOnDrop(JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn supervise(
    mut child: Child,
    mut driver: JoinHandle<()>,
    stop: Arc<Notify>,
    requested: Arc<AtomicBool>,
    result: watch::Sender<Option<ReapResult>>,
    out: broadcast::Sender<UiEvent>,
    state: watch::Sender<Option<String>>,
) {
    let mut driver_result = None;
    let reaped = tokio::select! {
        status = child.wait() => status.map_err(|_| CleanupError::Wait),
        () = stop.notified() => kill_and_wait(&mut child).await,
        joined = &mut driver => {
            driver_result = Some(joined);
            kill_and_wait(&mut child).await
        }
    };
    drop(child); // keep kill-on-drop fallback independent of the driver's remaining work
    result.send_replace(Some(reaped));
    if let Err(error) = reaped {
        tracing::warn!("{error}");
    }
    if let Err(error) = match driver_result {
        Some(joined) => joined,
        None => driver.await,
    } && (error.is_panic() || !requested.load(Ordering::Acquire))
    {
        tracing::warn!(
            panicked = error.is_panic(),
            "the bridge driver stopped unexpectedly"
        );
        signal_driver_failure(&out, &state);
    }
}

fn signal_driver_failure(out: &broadcast::Sender<UiEvent>, state: &watch::Sender<Option<String>>) {
    let reason = "driver failed".to_owned();
    if state.send_if_modified(|current| {
        if current.is_some() {
            return false;
        }
        *current = Some(reason.clone());
        true
    }) {
        let _ = out.send(UiEvent::AgentStopped { reason });
    }
}

async fn kill_and_wait(child: &mut Child) -> ReapResult {
    tokio::time::timeout(REAP_WAIT, async {
        child.start_kill().map_err(|_| CleanupError::Kill)?;
        child.wait().await.map_err(|_| CleanupError::Kill)
    })
    .await
    .unwrap_or(Err(CleanupError::Timeout))
}

async fn drive(
    mut chela: Events,
    mut input: Input,
    mut commands: mpsc::Receiver<UiCommand>,
    out: broadcast::Sender<UiEvent>,
    state: watch::Sender<Option<String>>,
    stop: Arc<Notify>,
    mut reaped: watch::Receiver<Option<ReapResult>>,
) {
    let (tx, mut lines) = mpsc::channel::<Value>(64);
    // Abort-on-drop: if the driver is dropped the reader dies with it.
    let mut reader = AbortOnDrop(tokio::spawn(async move {
        while let Some(event) = chela.next_event().await {
            if tx.send(event).await.is_err() {
                break;
            }
        }
    }));
    let (mut session, mut stopped, mut n) = (Session::default(), false, 0u64);
    let (mut reader_done, mut write_failed) = (false, false);
    let emit = |event: UiEvent| {
        if let UiEvent::AgentStopped { reason } = &event {
            tracing::warn!(%reason, "chela stopped");
            state.send_replace(Some(reason.clone())); // before the broadcast: late joiners read it
        }
        let _ = out.send(event); // no listener = no controller connected; `state` still holds a stop
    };
    let fail = |code: &str| emit(UiEvent::Error { code: code.into() });
    loop {
        tokio::select! {
            event = lines.recv(), if !reader_done && !stopped => {
                let mut event = match event {
                    Some(event) => event,
                    None => {
                        // The reader ended (after `process_end` it always does); if it
                        // ended without one it died, which must still stop the agent.
                        reader_done = true;
                        // It has finished, so this returns at once; name a panic.
                        if let Err(e) = (&mut reader.0).await
                            && e.is_panic()
                        {
                            tracing::error!("chela event reader panicked: {e}");
                        }
                        if !stopped {
                            tracing::error!("chela event reader ended without process_end");
                        }
                        json!({"type":"process_end","reason":"chela reader stopped"})
                    }
                };
                if event["type"] == "process_end" {
                    match tokio::time::timeout(Duration::from_millis(500), observed(&mut reaped)).await {
                        Ok(Ok(status)) => {
                            let reason = event["reason"].as_str().unwrap_or_default();
                            event["reason"] = json!(format!("{reason} ({status})"));
                        }
                        Ok(Err(error)) => tracing::warn!("{error}"),
                        Err(_) => {
                            tracing::warn!("chela did not exit within 500 ms of process_end; requesting stop");
                            stop.notify_one();
                        }
                    }
                }
                for ui in session.on_event(&event) {
                    stopped |= matches!(ui, UiEvent::AgentStopped { .. });
                    emit(ui);
                }
                for body in session.take_auto_denials() {
                    n += 1;
                    let frame = format!("bridge-deny-{n}");
                    session.correlate(&frame, body["request_id"].as_str().unwrap_or_default(), "reject");
                    if let Err(e) = input.send("approval_answer", Some(&frame), body).await {
                        tracing::warn!("auto-deny not delivered: {e}");
                        session.forget(&frame);
                        write_failed = true;
                        break;
                    }
                }
            }
            command = commands.recv() => {
                let Some(command) = command else { break };
                if stopped {
                    fail("agent_stopped");
                    continue;
                }
                n += 1;
                let sent = match command {
                    UiCommand::Prompt { text } => input.send("prompt", None, json!({"text": text})).await,
                    UiCommand::Interrupt {} => input.send("interrupt", None, json!({})).await,
                    UiCommand::ApprovalReply { id, decision } => match session.reply(&id, &decision) {
                        Ok(body) => {
                            let frame = format!("bridge-answer-{n}");
                            session.correlate(&frame, &id, &decision);
                            let sent = input.send("approval_answer", Some(&frame), body.clone()).await;
                            if sent.is_err() {
                                // chela is still waiting on this approval: keep it answerable.
                                session.restore(&frame, &id, &body);
                            }
                            sent
                        }
                        Err(e) => {
                            let code = match e {
                                ReplyError::UnknownApproval => "unknown_approval",
                                ReplyError::BadDecision => "bad_decision",
                            };
                            fail(code);
                            Ok(())
                        }
                    },
                };
                if let Err(e) = sent {
                    tracing::warn!("write to chela failed: {e}");
                    write_failed = true;
                }
            }
        }
        if write_failed {
            // A failed or timed-out write is terminal: `Input` is poisoned (a partial line
            // may be in the pipe), so the agent stops instead of failing every later command.
            fail("write_failed");
            for ui in session.stop("could not write to chela") {
                emit(ui); // resolves pending approvals, then exactly one agent_stopped
            }
            stopped = true;
            stop.notify_one();
            write_failed = false;
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{os::unix::process::ExitStatusExt, process::Stdio};

    #[tokio::test]
    async fn driver_cancellation_reaps_child_and_result_is_sticky() {
        let mut child = tokio::process::Command::new("sh")
            .args(["-c", "read -r unused"])
            .stdin(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let _stdin = child.stdin.take().unwrap();
        let driver = tokio::spawn(std::future::pending());
        let abort = driver.abort_handle();
        let stop = Arc::new(Notify::new());
        let (result, mut reaped) = watch::channel(None);
        let (out, _) = broadcast::channel(1);
        let (state, stopped) = watch::channel(None);
        let owner = tokio::spawn(supervise(
            child,
            driver,
            stop.clone(),
            Arc::new(AtomicBool::new(false)),
            result,
            out,
            state,
        ));
        assert!(
            tokio::time::timeout(Duration::ZERO, observed(&mut reaped))
                .await
                .is_err()
        );
        abort.abort();
        let status = tokio::time::timeout(REAP_WAIT, observed(&mut reaped))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(status.signal(), Some(9));
        stop.notify_one();
        stop.notify_one();
        owner.await.unwrap();
        assert_eq!(stopped.borrow().as_deref(), Some("driver failed"));
        assert_eq!(observed(&mut reaped).await, Ok(status));
    }

    #[tokio::test]
    async fn silent_supervisor_times_out() {
        let (_result, reaped) = watch::channel(None);
        let (commands, _rx) = mpsc::channel(1);
        let (events, _) = broadcast::channel(1);
        let (stopped, _) = watch::channel(None);
        let driver = tokio::spawn(std::future::pending::<()>());
        let handle = Handle {
            commands,
            events,
            stopped,
            driver: driver.abort_handle(),
            stop: Arc::new(Notify::new()),
            requested: Arc::new(AtomicBool::new(false)),
            reaped,
        };
        let result = tokio::time::timeout(REAP_WAIT * 2, handle.shutdown()).await;
        assert_eq!(result.unwrap(), Err(CleanupError::Timeout));
    }

    #[tokio::test]
    async fn missing_supervisor_result_is_not_success() {
        let (result, mut reaped) = watch::channel(None);
        drop(result);
        assert_eq!(observed(&mut reaped).await, Err(CleanupError::Supervisor));
    }
}
