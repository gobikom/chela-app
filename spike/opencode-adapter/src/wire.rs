use crate::{Result, error, frame::Signer};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
};

pub struct Wire {
    pub child: Child,
    pub events: Lines<BufReader<ChildStdout>>,
    pub start: Value,
    pub input: Input,
}

pub struct Input {
    stdin: ChildStdin,
    signer: Signer,
}

impl Input {
    pub async fn send(&mut self, kind: &str, id: Option<&str>, body: Value) -> Result<()> {
        self.stdin
            .write_all(self.signer.line(kind, id, body).as_bytes())
            .await?;
        Ok(())
    }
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
        stdin: child.stdin.take().unwrap(),
        signer: Signer::new(random),
    };
    let mut events = BufReader::new(child.stdout.take().unwrap()).lines();
    let start = tokio::time::timeout(Duration::from_secs(10), async {
        input
            .stdin
            .write_all(input.signer.auth_init().as_bytes())
            .await?;
        input.send("interrupt", Some("probe-0"), json!({})).await?;
        let mut start = None;
        let mut cause = None;
        while let Some(line) = events.next_line().await? {
            let event: Value = serde_json::from_str(&line)?;
            let kind = event["type"].as_str().unwrap_or_default();
            if start.is_none() {
                if kind != "process_start" || event["seq"] != 0 {
                    return Err(error("expected process_start at seq 0").into());
                }
                start = Some(event);
                continue;
            }
            match kind {
                "input_ack"
                    if event["input_id"] == "probe-0"
                        && matches!(event["status"].as_str(), Some("accepted" | "rejected")) =>
                {
                    return Ok(start.take().unwrap());
                }
                "input_rejected" => return Err(error("chela rejected the readiness probe").into()),
                "error" => cause = event["code"].as_str().map(str::to_owned),
                "process_end" => {
                    return Err(error(&format!(
                        "chela ended before readiness: {} ({})",
                        event["reason"],
                        cause.as_deref().unwrap_or("no cause reported")
                    ))
                    .into());
                }
                _ => {}
            }
        }
        Err::<Value, Box<dyn std::error::Error + Send + Sync>>(
            error("chela closed stdout before readiness").into(),
        )
    })
    .await
    .map_err(|_| error("chela readiness timed out"))??;
    Ok(Wire {
        child,
        events,
        start,
        input,
    })
}
