//! Owns the chela child: one driver task is the only writer to chela's stdin.
//! I-L: after the child exits, UI commands get `error{agent_stopped}`; no auto-restart.
//! Terminal state is state, not an event: `Handle::stopped` holds the reason once chela
//! is gone, so a controller that connects late or lags still learns it.
use crate::{
    protocol::{UiCommand, UiEvent},
    session::{ReplyError, Session},
    wire::{Events, Input, Wire},
};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    process::Child,
    sync::{broadcast, mpsc, oneshot, watch},
    task::JoinHandle,
};

pub struct Handle {
    pub commands: mpsc::Sender<UiCommand>,
    pub events: broadcast::Sender<UiEvent>,
    /// `Some(reason)` once chela is gone (or the driver died). Never reset.
    pub stopped: watch::Sender<Option<String>>,
    task: JoinHandle<()>,
    /// Resolves (as `Err`) once the driver future is dropped, i.e. once chela's `Child` is.
    driver_gone: oneshot::Receiver<()>,
}

impl Handle {
    /// Stop the driver; dropping its `Child` kills chela (`kill_on_drop`). Open sockets
    /// still hold command senders, so waiting for the channel to close would hang.
    pub async fn shutdown(self) {
        self.task.abort();
        let _ = self.task.await;
        // Aborting the supervisor only schedules the abort of the driver task that owns the
        // child; wait until it has been dropped, or a caller that exits right after (the
        // process does) can beat the kill and orphan chela.
        let _ = self.driver_gone.await;
    }

    /// Sync, best effort: the kill lands when the runtime next polls the aborted tasks.
    /// Use [`Handle::shutdown`] to wait for it.
    pub fn abort(&self) {
        self.task.abort();
    }
}

pub fn spawn(wire: Wire) -> Handle {
    let (commands, rx) = mpsc::channel(32);
    let (events, _) = broadcast::channel(256);
    let (stopped, _) = watch::channel(None);
    let (driver_done, driver_gone) = oneshot::channel();
    let task = tokio::spawn(supervise(
        driver_done,
        wire.child,
        wire.events,
        wire.input,
        rx,
        events.clone(),
        stopped.clone(),
    ));
    Handle {
        commands,
        events,
        stopped,
        task,
        driver_gone,
    }
}

/// Aborts the wrapped task when dropped, so aborting the supervisor also kills chela.
struct AbortOnDrop(JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A panicking driver is reported as `agent_stopped`, never a bare socket close.
async fn supervise(
    driver_done: oneshot::Sender<()>,
    child: Child,
    chela: Events,
    input: Input,
    commands: mpsc::Receiver<UiCommand>,
    out: broadcast::Sender<UiEvent>,
    state: watch::Sender<Option<String>>,
) {
    let (drive_out, drive_state) = (out.clone(), state.clone());
    let mut driver = AbortOnDrop(tokio::spawn(async move {
        let _done = driver_done; // dropped with the driver future, however it ends
        drive(child, chela, input, commands, drive_out, drive_state).await;
    }));
    if let Err(e) = (&mut driver.0).await
        && e.is_panic()
    {
        tracing::error!("driver task panicked: {e}");
        let reason = "driver failed".to_owned();
        state.send_replace(Some(reason.clone()));
        let _ = out.send(UiEvent::AgentStopped { reason });
    }
}

async fn drive(
    mut child: Child,
    mut chela: Events,
    mut input: Input,
    mut commands: mpsc::Receiver<UiCommand>,
    out: broadcast::Sender<UiEvent>,
    state: watch::Sender<Option<String>>,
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
                    // Reap chela so the stop reason can carry its exit status.
                    match tokio::time::timeout(Duration::from_millis(500), child.wait()).await {
                        Ok(Ok(status)) => {
                            let reason = event["reason"].as_str().unwrap_or_default();
                            event["reason"] = json!(format!("{reason} ({status})"));
                        }
                        Ok(Err(e)) => tracing::warn!("cannot reap chela: {e}"),
                        Err(_) => {
                            // Still running after it announced the end: stop it, so an
                            // agent declared stopped is never left running.
                            tracing::warn!("chela announced process_end but was still running after 500 ms; killing it");
                            if let Err(e) = child.start_kill() {
                                tracing::error!("cannot kill chela: {e}");
                            }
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
            if let Err(e) = child.kill().await {
                tracing::debug!("chela already gone after a write failure: {e}");
            }
            write_failed = false;
        }
    }
    if let Err(e) = child.kill().await {
        tracing::debug!("chela already gone at shutdown: {e}");
    }
}
