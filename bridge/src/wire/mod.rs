pub mod frame;
mod probe;
pub(crate) use probe::shutdown as stop_checks;
pub use probe::{ChelaCheck, model_pictures};
pub(crate) use probe::{PROBE_WAIT, look};
mod start;

use crate::{
    child_owner::{CommandClaim, Slot},
    folder::Pinned,
    protocol::StopReason,
    wire::frame::Signer,
};
use serde_json::{Value, json};
use std::collections::VecDeque;
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
};

#[cfg(unix)]
pub use start::isolate_chela;
pub use start::{
    AI_SERVICES, ALLOW_ALL_NOT_APPLIED, ALLOW_ALL_REFUSED, ALLOW_ALL_UNCONFIRMED, APPROVAL_CHANNEL,
    APPROVAL_CHANNEL_REFUSED, ASK_REFUSED, ASK_UNAVAILABLE, CONTINUE_IN_USE, CONTINUE_UNKNOWN,
    DEFAULT_SANDBOX, LAUNCH_ENV_NAMES, LOGIN_GROK, SANDBOX_CHOICE, SANDBOX_REFUSED, SUPPORTED,
    SandboxPreset, apply_claude_bin, chela_home_absolute, confines, display_version,
    folder_confined, home_dir, older_than_supported, preflight, resolve_chela, start, start_with,
    supported_version, supports_ai_services, supports_login_grok, supports_login_json,
};
pub(crate) use start::{
    Channel, Handshake, Resume, check, current, prepare_resumable, supports,
    supports_skill_prompts, supports_skills_on_claude_code,
};

/// One chela stdout line may not exceed this (B15).
pub const MAX_LINE: usize = 1 << 20;

/// A write to chela's stdin that takes longer than this has failed.
pub const WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// What a write still has once its task is closing.
pub(crate) const CLOSING_WRITE_LIMIT: std::time::Duration = std::time::Duration::from_secs(1);

#[cfg(test)]
thread_local! {
    /// A write on this thread found chela's pipe full.
    pub(crate) static WRITE_WAITING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Returns once the slot's task is asked to close; never without a slot.
pub(crate) async fn closing(slot: Option<std::sync::Weak<crate::child_owner::Slot>>) {
    if let Some(slot) = slot
        && let Some(mut moves) = slot.upgrade().map(|slot| slot.moves())
    {
        while slot.upgrade().is_some_and(|slot| !slot.closing()) {
            if moves.changed().await.is_err() {
                break;
            }
        }
        if slot.upgrade().is_some_and(|slot| slot.closing()) {
            return;
        }
    }
    std::future::pending().await
}

pub struct Wire {
    /// The only stop-capable handle on chela, whose OS thread owns the child; dropping it
    /// kills chela.
    pub(crate) owner: std::sync::Arc<Slot>,
    pub events: Events,
    pub start: Value,
    pub input: Input,
    /// The pinned work folder chela was started in (the very directory it entered, #196): the
    /// folder comparison of #215 is taken from this handle, never from the path again.
    pub(crate) folder: Pinned,
    /// chela runs with `--approval-channel`.
    pub(crate) approval_channel: bool,
    /// Whether the model can be changed during the task (`set_model`); `None` if not known.
    pub(crate) set_model: Option<bool>,
}

pub struct Events {
    pub(crate) lines: BufReader<ChildStdout>,
    pub(crate) buffered: VecDeque<Value>,
    pub(crate) ended: bool,
    /// chela's process id, only when its version starts each background command in a session of
    /// its own, so that [`crate::descendants`] can tell when none is left. Never signalled.
    pub(crate) probe: Option<u32>,
    /// The protocol and active-model declarations of this child, never inferred from version or provider.
    pub(crate) prompt_files: bool,
    pub(crate) pictures: Option<bool>,
}

/// `Ok(None)` = EOF, `Ok(Some(Err(())))` = line over `cap` (stream no longer trustworthy).
pub(crate) async fn read_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    cap: usize,
) -> std::io::Result<Option<Result<String, ()>>> {
    let mut buf = Vec::new();
    loop {
        let chunk = reader.fill_buf().await?;
        if chunk.is_empty() {
            let line = String::from_utf8_lossy(&buf).into_owned();
            return Ok((!buf.is_empty()).then_some(Ok(line)));
        }
        let end = chunk.iter().position(|b| *b == b'\n');
        let take = end.unwrap_or(chunk.len());
        buf.extend_from_slice(&chunk[..take]);
        reader.consume(take + usize::from(end.is_some()));
        if buf.len() > cap {
            return Ok(Some(Err(())));
        }
        if end.is_some() {
            return Ok(Some(Ok(String::from_utf8_lossy(&buf).into_owned())));
        }
    }
}

/// A `process_end` the reader synthesizes; its reason is a fixed [`StopReason`] code.
pub(crate) fn end(reason: StopReason) -> Value {
    json!({"type":"process_end","reason":reason.as_str()})
}

impl Events {
    pub async fn next_event(&mut self) -> Option<Value> {
        self.next_event_with_origin().await.map(|(event, _)| event)
    }

    /// The second value indicates a terminal event synthesized by the reader.
    pub(crate) async fn next_event_with_origin(&mut self) -> Option<(Value, bool)> {
        if self.ended {
            return None;
        }
        let mut reader_ended = false;
        let event = if let Some(event) = self.buffered.pop_front() {
            event
        } else {
            match read_line(&mut self.lines, MAX_LINE).await {
                Ok(Some(Ok(line))) => serde_json::from_str(&line).unwrap_or_else(|_| {
                    tracing::warn!("dropped a non-JSON chela line");
                    json!({"type":"invalid_json"})
                }),
                Ok(Some(Err(()))) => {
                    reader_ended = true;
                    end(StopReason::LineTooLong)
                }
                Ok(None) => {
                    reader_ended = true;
                    end(StopReason::StdoutClosed)
                }
                Err(e) => {
                    reader_ended = true;
                    tracing::warn!(kind = ?e.kind(), "reading chela stdout failed");
                    end(StopReason::ReadFailed)
                }
            }
        };
        self.ended = event["type"] == "process_end";
        Some((event, reader_ended))
    }
}

/// The chela stderr drain task (`start::drain_stderr`); aborted when dropped.
pub(crate) struct Drain(pub(crate) tokio::task::JoinHandle<()>);

impl Drop for Drain {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub struct Input {
    /// `None` once closed ([`Input::close`]).
    pub(crate) stdin: Option<ChildStdin>,
    pub(crate) signer: Signer,
    pub(crate) write_timeout: std::time::Duration,
    /// Set by the first failed write and never cleared: a cancelled `write_all` can leave a
    /// partial line in the pipe and the signer has already advanced `n`, so nothing more
    /// may follow on this stream.
    poisoned: bool,
    /// The task's slot, so a write does not outlast a close (see [`Input::send`]).
    pub(crate) slot: Option<std::sync::Weak<crate::child_owner::Slot>>,
    /// Held for the driver's lifetime: the stderr drain ends when this `Input` drops (#200).
    pub(crate) drain: Option<Drain>,
}

impl Input {
    pub(crate) fn new(
        stdin: ChildStdin,
        signer: Signer,
        write_timeout: std::time::Duration,
    ) -> Self {
        Self {
            stdin: Some(stdin),
            signer,
            write_timeout,
            poisoned: false,
            slot: None,
            drain: None,
        }
    }

    /// Closes chela's stdin, which ends an idle chela. Nothing can be written afterwards.
    pub(crate) fn close(&mut self) {
        self.stdin = None;
    }

    /// The claim is the dispatch decision, so a bounded write already claimed
    /// before retirement can still make its first pipe poll afterwards.
    pub(crate) async fn send_claimed(
        &mut self,
        _claim: CommandClaim,
        kind: &str,
        id: Option<&str>,
        body: Value,
    ) -> std::io::Result<()> {
        self.send(kind, id, body).await
    }

    pub(crate) async fn send(
        &mut self,
        kind: &str,
        id: Option<&str>,
        body: Value,
    ) -> std::io::Result<()> {
        if self.poisoned || self.stdin.is_none() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "chela input is closed after an earlier write failed",
            ));
        }
        // chela refuses a line over its cap; refuse it here, write nothing, and leave the stream usable (#507).
        let Some(line) = self
            .signer
            .line_within(crate::protocol::INPUT_LINE_MAX, kind, id, body)
        else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "signed line is over chela's input limit",
            ));
        };
        let Some(stdin) = self.stdin.as_mut() else {
            return Ok(()); // refused above
        };
        // A chela that stops reading stdin must not wedge the driver forever, and once the task is
        // closing it gets only a moment: what is left of the close is the kill.
        let closing = closing(self.slot.clone());
        let write = async {
            let write = stdin.write_all(line.as_bytes());
            tokio::pin!(write);
            #[cfg(test)]
            match futures_util::poll!(&mut write) {
                std::task::Poll::Ready(result) => return Some(result),
                std::task::Poll::Pending => WRITE_WAITING.set(true),
            }
            tokio::select! {
                biased;
                result = &mut write => Some(result),
                () = closing => tokio::time::timeout(CLOSING_WRITE_LIMIT, &mut write).await.ok(),
            }
        };
        let written = tokio::time::timeout(self.write_timeout, write)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "write to chela timed out",
                ))
            });
        self.poisoned = written.is_err();
        written
    }
}
