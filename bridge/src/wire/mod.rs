pub mod frame;
mod start;

use crate::{
    child_owner::{CommandClaim, Owner},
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

pub use start::{
    AI_SERVICES, APPROVAL_CHANNEL, APPROVAL_CHANNEL_REFUSED, DEFAULT_SANDBOX, LAUNCH_ENV_NAMES,
    LOGIN_GROK, SANDBOX_CHOICE, SANDBOX_REFUSED, SUPPORTED, SandboxPreset, chela_home_absolute,
    confines, display_version, folder_confined, older_than_supported, resolve_chela, start,
    start_with, supported_version, supports_ai_services, supports_login_grok,
};
pub(crate) use start::{Handshake, prepare, supports};

/// One chela stdout line may not exceed this (B15).
pub const MAX_LINE: usize = 1 << 20;

/// A write to chela's stdin that takes longer than this has failed.
pub const WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

pub struct Wire {
    /// The only stop-capable handle on chela, whose OS thread owns the child; dropping it
    /// kills chela.
    pub(crate) owner: Owner,
    pub events: Events,
    pub start: Value,
    pub input: Input,
    /// The pinned work folder chela was started in (the very directory it entered, #196): the
    /// folder comparison of #215 is taken from this handle, never from the path again.
    pub(crate) folder: Pinned,
}

pub struct Events {
    pub(crate) lines: BufReader<ChildStdout>,
    pub(crate) buffered: VecDeque<Value>,
    pub(crate) ended: bool,
    /// What chela's stderr hinted about a failure (see [`crate::failure::StderrHint`]); `None` in tests that
    /// have no stderr drain.
    pub(crate) hint: Option<crate::failure::StderrHint>,
}

/// The key the reader adds to a `turn_error` event: a fixed [`crate::protocol::FailureClass`] token from chela's
/// stderr, if the drain saw one. Whatever chela sends under this key is only ever parsed against that closed set.
pub const STDERR_CLASS_KEY: &str = "bridge_stderr_class";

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
    /// A failed turn carries the stderr hint (the token only) for the session to read; a finished turn
    /// forgets it. chela writes its stderr line before the failing event, but the drain task may be a moment
    /// behind, so a failed turn waits a short, bounded grace for it (it ends the moment a hint arrives).
    async fn with_stderr_class(&self, mut event: Value) -> Value {
        let Some(hint) = &self.hint else {
            return event;
        };
        match event["type"].as_str() {
            // The stderr lines of a turn count only while that turn is open (see `StderrHint`).
            Some("turn_start") => hint.open(),
            Some("turn_end") => hint.close(),
            Some("error") if event["code"] == "turn_error" => {
                // chela's own top-level `kind` (chela#1299) and its message decide whether a hint could matter.
                let kind = event["kind"].as_str();
                let message = event["message"].as_str().unwrap_or_default();
                let class = if crate::failure::hint_could_matter(kind, message) {
                    hint.take_within(crate::failure::HINT_GRACE).await
                } else {
                    let _ = hint.take(); // a definitive class: no waiting, and the hint is not used
                    None
                };
                if let Some(map) = event.as_object_mut() {
                    map.remove(STDERR_CLASS_KEY); // never trust a key chela sent itself
                    if let Some(class) = class {
                        map.insert(STDERR_CLASS_KEY.into(), class.as_str().into());
                    }
                }
            }
            _ => {}
        }
        event
    }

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
        Some((self.with_stderr_class(event).await, reader_ended))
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
    pub(crate) stdin: ChildStdin,
    pub(crate) signer: Signer,
    pub(crate) write_timeout: std::time::Duration,
    /// Set by the first failed write and never cleared: a cancelled `write_all` can leave a
    /// partial line in the pipe and the signer has already advanced `n`, so nothing more
    /// may follow on this stream.
    poisoned: bool,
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
            stdin,
            signer,
            write_timeout,
            poisoned: false,
            drain: None,
        }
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
        if self.poisoned {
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
        // A chela that stops reading stdin must not wedge the driver forever.
        let written =
            tokio::time::timeout(self.write_timeout, self.stdin.write_all(line.as_bytes()))
                .await
                .unwrap_or_else(|_| {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "write to chela timed out",
                    ))
                });
        self.poisoned = written.is_err();
        written
    }
}
