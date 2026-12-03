use super::{Events, Input, MAX_LINE, Wire, frame::Signer, read_line};
use crate::{Result, error};
use semver::{Version, VersionReq};
use serde_json::{Value, json};
use std::{collections::VecDeque, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::Command,
};

/// I-V: outside this range the bridge refuses to serve (fails closed).
pub const SUPPORTED: &str = ">=1.49.1, <2.0.0";

fn check_version(start: &Value) -> Result<()> {
    let found = start["version"].as_str().unwrap_or_default();
    let req = VersionReq::parse(SUPPORTED).expect("valid SUPPORTED");
    match Version::parse(found) {
        Ok(v) if req.matches(&v) => Ok(()),
        _ => Err(error(&format!(
            "unsupported chela version {:?} (need {SUPPORTED})",
            if found.is_empty() { "missing" } else { found }
        ))
        .into()),
    }
}

fn startup_json(line: &str) -> std::io::Result<Value> {
    serde_json::from_str(line).map_err(|e| error(&format!("invalid chela startup JSON: {e}")))
}

async fn startup_line<R: tokio::io::AsyncBufRead + Unpin>(r: &mut R) -> Result<Option<String>> {
    match read_line(r, MAX_LINE).await? {
        None => Ok(None),
        Some(Ok(line)) => Ok(Some(line)),
        Some(Err(())) => Err(error("chela startup line too long").into()),
    }
}

pub async fn start(executable: &Path, cwd: &Path, model: &str) -> Result<Wire> {
    start_with(executable, cwd, model, super::WRITE_TIMEOUT).await
}

/// `start` with an explicit stdin write timeout (tests shorten it).
pub async fn start_with(
    executable: &Path,
    cwd: &Path,
    model: &str,
    write_timeout: Duration,
) -> Result<Wire> {
    start_cancellable(
        executable,
        cwd,
        model,
        write_timeout,
        std::future::pending(),
    )
    .await
}

pub(crate) async fn start_cancellable(
    executable: &Path,
    cwd: &Path,
    model: &str,
    write_timeout: Duration,
    cancel: impl Future<Output = ()>,
) -> Result<Wire> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(std::io::Error::other)?;
    let mut child = Command::new(executable)
        .args(["--interactive", "--input-format", "stream-json"])
        .args(["--output-format", "stream-json", "--approval-channel"])
        .args(["--model", model, "--cwd"])
        .arg(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| error(&format!("cannot start chela {}: {e}", executable.display())))?;
    let mut input = Input::new(
        child.stdin.take().unwrap(),
        Signer::new(random),
        write_timeout,
    );
    let mut lines = BufReader::new(child.stdout.take().unwrap());
    let mut buffered = VecDeque::new();
    let mut cause = None;
    let handshake = tokio::time::timeout(Duration::from_secs(10), async {
        let r: Result<Value> = async {
            input
                .stdin
                .write_all(input.signer.auth_init().as_bytes())
                .await?;
            input.send("interrupt", Some("probe-0"), json!({})).await?;
            let first = startup_line(&mut lines)
                .await?
                .ok_or_else(|| error("chela stdout closed before process_start"))?;
            let start = startup_json(&first)?;
            if start["type"] != "process_start" || start["seq"] != 0 {
                return Err(error(&format!(
                    "expected process_start at seq 0; got {:?}",
                    start["type"].as_str()
                ))
                .into());
            }
            check_version(&start)?;
            while let Some(line) = startup_line(&mut lines).await? {
                let event = startup_json(&line)?;
                match event["type"].as_str().unwrap_or_default() {
                    "input_ack" if event["input_id"] == "probe-0" => {
                        let reason = event["reason"].as_str().unwrap_or("missing reason");
                        if event["status"] != "accepted"
                            && !(event["status"] == "rejected" && reason == "no_turn_running")
                        {
                            return Err(
                                error(&format!("readiness probe rejected: {reason}")).into()
                            );
                        }
                        if let Some(cause) = &cause {
                            return Err(error(&format!("chela startup failed: {cause}")).into());
                        }
                        return Ok(start);
                    }
                    "input_rejected" => {
                        return Err(error("chela rejected the readiness probe").into());
                    }
                    // P3: only a fatal error (absent flag counts as fatal) blocks readiness.
                    "error" if event["fatal"] != false => {
                        cause
                            .get_or_insert_with(|| event["code"].as_str().unwrap_or("").to_owned());
                    }
                    "process_end" => {
                        let reason = &event["reason"];
                        let cause = cause.as_deref().unwrap_or("no cause reported");
                        return Err(error(&format!(
                            "chela ended before readiness: {reason} ({cause})"
                        ))
                        .into());
                    }
                    _ if buffered.len() < 64 => buffered.push_back(event),
                    _ => return Err(error("too many chela events before readiness").into()),
                }
            }
            Err(error("chela closed stdout before readiness").into())
        }
        .await;
        r
    });
    let result = tokio::select! {
        biased;
        () = cancel => Some(Err(error("chela startup cancelled for terminal exit").into())),
        result = handshake => result.ok(),
    };
    let result = result.unwrap_or_else(|| {
        Err(error(&format!(
            "chela readiness timed out: {}",
            cause.as_deref().unwrap_or("no cause reported")
        ))
        .into())
    });
    let start = match result {
        Ok(start) => start,
        Err(reason) => {
            if let Err(cleanup) = child.kill().await {
                return Err(error(&format!(
                    "{reason}; could not stop startup child: {cleanup}"
                ))
                .into());
            }
            return Err(reason);
        }
    };
    Ok(Wire {
        child,
        events: Events {
            lines,
            buffered,
            ended: false,
        },
        start,
        input,
    })
}
