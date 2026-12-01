//! Owns the chela child: one driver task is the only writer to chela's stdin.
//! I-L: after the child exits, UI commands get `error{agent_stopped}`; no auto-restart.
use crate::{
    protocol::{UiCommand, UiEvent},
    session::{ReplyError, Session},
    wire::{Events, Input, Wire},
};
use serde_json::{Value, json};
use tokio::{
    process::Child,
    sync::{broadcast, mpsc},
    task::JoinHandle,
};

pub struct Handle {
    pub commands: mpsc::Sender<UiCommand>,
    pub events: broadcast::Sender<UiEvent>,
    task: JoinHandle<()>,
}

impl Handle {
    /// Stop the driver; dropping its `Child` kills chela (`kill_on_drop`). Open sockets
    /// still hold command senders, so waiting for the channel to close would hang.
    pub async fn shutdown(self) {
        self.task.abort();
        let _ = self.task.await;
    }
}

pub fn spawn(wire: Wire) -> Handle {
    let (commands, rx) = mpsc::channel(32);
    let (events, _) = broadcast::channel(256);
    let task = tokio::spawn(drive(
        wire.child,
        wire.events,
        wire.input,
        rx,
        events.clone(),
    ));
    Handle {
        commands,
        events,
        task,
    }
}

async fn drive(
    mut child: Child,
    mut chela: Events,
    mut input: Input,
    mut commands: mpsc::Receiver<UiCommand>,
    out: broadcast::Sender<UiEvent>,
) {
    let (tx, mut lines) = mpsc::channel::<Value>(64);
    tokio::spawn(async move {
        while let Some(event) = chela.next_event().await {
            if tx.send(event).await.is_err() {
                break;
            }
        }
    });
    let (mut session, mut stopped, mut n) = (Session::default(), false, 0u64);
    let emit = |event: UiEvent| {
        let _ = out.send(event); // no listener = no controller connected
    };
    let fail = |code: &str| emit(UiEvent::Error { code: code.into() });
    loop {
        tokio::select! {
            Some(event) = lines.recv() => {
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
                            input.send("approval_answer", Some(&frame), body).await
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
                    fail("write_failed");
                }
            }
        }
    }
    let _ = child.kill().await;
}
