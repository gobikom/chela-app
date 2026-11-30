use crate::{Result, error, frame::Signer};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
};

pub struct Wire {
    pub child: Child,
    pub events: Events,
    pub start: Value,
    pub input: Input,
}

pub struct Events {
    lines: Lines<BufReader<ChildStdout>>,
    buffered: VecDeque<Value>,
    ended: bool,
}

impl Events {
    pub async fn next_event(&mut self) -> Option<Value> {
        if self.ended {
            return None;
        }
        let event = if let Some(event) = self.buffered.pop_front() {
            event
        } else {
            match self.lines.next_line().await {
                Ok(Some(line)) => match serde_json::from_str::<Value>(&line) {
                    Ok(event) => event,
                    Err(_) => {
                        eprintln!(
                            "malformed chela event: bytes={} sha256={:x}",
                            line.len(),
                            Sha256::digest(line.as_bytes())
                        );
                        json!({"type":"invalid_json"})
                    }
                },
                Ok(None) | Err(_) => json!({"type":"process_end","reason":"chela stdout closed"}),
            }
        };
        self.ended = event["type"] == "process_end";
        Some(event)
    }
}

pub struct Input {
    stdin: Option<ChildStdin>,
    signer: Signer,
}

impl Input {
    pub async fn send(&mut self, kind: &str, id: Option<&str>, body: Value) -> std::io::Result<()> {
        // On I/O failure or cancellation, drop stdin rather than append to a partial frame.
        let mut stdin = self
            .stdin
            .take()
            .ok_or_else(|| error("chela stdin closed"))?;
        let line = self.signer.line(kind, id, body);
        if line.len() > 65_537 {
            self.stdin = Some(stdin);
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Chela frame exceeds 64 KiB",
            ));
        }
        tokio::time::timeout(Duration::from_secs(2), stdin.write_all(line.as_bytes())).await??;
        self.stdin = Some(stdin);
        Ok(())
    }
}

fn startup_json(line: &str) -> std::io::Result<Value> {
    serde_json::from_str(line).map_err(|e| error(&format!("invalid chela startup JSON: {e}")))
}

pub async fn start(executable: &Path, cwd: &Path) -> Result<Wire> {
    let mut child = Command::new(executable)
        .args([
            "--interactive",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--approval-channel",
            "--cwd",
        ])
        .arg(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(std::io::Error::other)?;
    let mut input = Input {
        stdin: child.stdin.take(),
        signer: Signer::new(random),
    };
    let mut events = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut buffered = VecDeque::new();
    let mut cause = None;
    let start = tokio::time::timeout(Duration::from_secs(10), async {
        input
            .stdin
            .as_mut()
            .unwrap()
            .write_all(input.signer.auth_init().as_bytes())
            .await?;
        input.send("interrupt", Some("probe-0"), json!({})).await?;
        let first = events
            .next_line()
            .await?
            .ok_or_else(|| error("chela stdout closed before process_start"))?;
        let start = startup_json(&first)?;
        if start["type"] != "process_start" || start["seq"] != 0 {
            let kind = start["type"].as_str();
            let seq = start["seq"].as_u64();
            return Err(error(&format!(
                "expected process_start at seq 0; got {kind:?} at {seq:?}"
            )));
        }
        while let Some(line) = events.next_line().await? {
            let event = startup_json(&line)?;
            match event["type"].as_str().unwrap_or_default() {
                "input_ack" if event["input_id"] == "probe-0" => {
                    let reason = event["reason"].as_str().unwrap_or("missing reason");
                    if event["status"] != "accepted"
                        && !(event["status"] == "rejected" && reason == "no_turn_running")
                    {
                        return Err(error(&format!("readiness probe rejected: {reason}")));
                    }
                    if let Some(cause) = &cause {
                        return Err(error(&format!("chela startup failed: {cause}")));
                    }
                    return Ok(start);
                }
                "input_rejected" => return Err(error("chela rejected the readiness probe")),
                "error" => {
                    cause.get_or_insert_with(|| crate::map::field(&event, "code").to_owned());
                }
                "process_end" => {
                    let reason = &event["reason"];
                    let cause = cause.as_deref().unwrap_or("no cause reported");
                    return Err(error(&format!(
                        "chela ended before readiness: {reason} ({cause})"
                    )));
                }
                _ if buffered.len() < 64 => buffered.push_back(event),
                _ => return Err(error("too many chela events before readiness")),
            }
        }
        Err(error("chela closed stdout before readiness"))
    })
    .await
    .map_err(|_| {
        error(&format!(
            "chela readiness timed out: {}",
            cause.as_deref().unwrap_or("no cause reported")
        ))
    })??;
    Ok(Wire {
        child,
        events: Events {
            lines: events,
            buffered,
            ended: false,
        },
        start,
        input,
    })
}
