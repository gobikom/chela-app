pub mod frame;
mod start;

use crate::wire::frame::Signer;
use serde_json::{Value, json};
use std::collections::VecDeque;
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
};

pub use start::{SUPPORTED, start};

/// One chela stdout line may not exceed this (B15).
pub const MAX_LINE: usize = 1 << 20;

pub struct Wire {
    pub child: Child,
    pub events: Events,
    pub start: Value,
    pub input: Input,
}

pub struct Events {
    pub(crate) lines: BufReader<ChildStdout>,
    pub(crate) buffered: VecDeque<Value>,
    pub(crate) ended: bool,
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

impl Events {
    pub async fn next_event(&mut self) -> Option<Value> {
        if self.ended {
            return None;
        }
        let event = if let Some(event) = self.buffered.pop_front() {
            event
        } else {
            match read_line(&mut self.lines, MAX_LINE).await {
                Ok(Some(Ok(line))) => serde_json::from_str(&line).unwrap_or_else(|_| {
                    tracing::warn!("dropped a non-JSON chela line");
                    json!({"type":"invalid_json"})
                }),
                Ok(Some(Err(()))) => json!({"type":"process_end","reason":"chela line too long"}),
                Ok(None) | Err(_) => json!({"type":"process_end","reason":"chela stdout closed"}),
            }
        };
        self.ended = event["type"] == "process_end";
        Some(event)
    }
}

pub struct Input {
    pub(crate) stdin: ChildStdin,
    pub(crate) signer: Signer,
}

impl Input {
    pub(crate) async fn send(
        &mut self,
        kind: &str,
        id: Option<&str>,
        body: Value,
    ) -> std::io::Result<()> {
        self.stdin
            .write_all(self.signer.line(kind, id, body).as_bytes())
            .await
    }
}
