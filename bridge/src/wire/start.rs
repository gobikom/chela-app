use super::{Events, Input, MAX_LINE, Wire, frame::Signer, read_line};
use crate::{
    Result,
    child_owner::{Owner, Policy},
    child_process::{self, Handoff},
    error, lifecycle,
};
use semver::{Version, VersionReq};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc::{Receiver, TryRecvError},
    time::Duration,
};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
};

/// Bounds handle acquisition and the readiness handshake together.
const STARTUP: Duration = Duration::from_secs(10);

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
    let (owner, handshake) = prepare(executable, cwd, model, write_timeout)?;
    match handshake.run().await {
        Ok((events, start, input)) => Ok(Wire {
            owner,
            events,
            start,
            input,
        }),
        // Every startup failure stops chela and waits for the OS owner to see it exit.
        Err(e) => {
            owner.stop();
            let teardown = lifecycle::observe(&owner.observer(), lifecycle::STOP_DEADLINE).await;
            match teardown.into_result() {
                Ok(()) => Err(e),
                Err(unconfirmed) => Err(error(&format!("{e}; {unconfirmed}")).into()),
            }
        }
    }
}

/// The asynchronous half of a prepared start: the handoff and the readiness handshake.
/// It holds no stop capability; the matching `Owner` stays with the caller of [`prepare`].
pub(crate) struct Handshake {
    handoff: Receiver<std::result::Result<Handoff, io::ErrorKind>>,
    executable: PathBuf,
    signer: Signer,
    write_timeout: Duration,
}

/// Synchronous and runtime-free: spawns chela on its owner OS thread and returns the only
/// stop-capable `Owner` before anything is awaited.
pub(crate) fn prepare(
    executable: &Path,
    cwd: &Path,
    model: &str,
    write_timeout: Duration,
) -> Result<(Owner, Handshake)> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(std::io::Error::other)?; // before any child exists
    let mut cmd = Command::new(executable);
    cmd.args(["--interactive", "--input-format", "stream-json"])
        .args(["--output-format", "stream-json", "--approval-channel"])
        .args(["--model", model, "--cwd"])
        .arg(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    // The child lives on the owner's OS thread; only the stop-capable `Owner` comes back.
    let pending = child_process::start(cmd, Policy::default())?;
    let handshake = Handshake {
        handoff: pending.handoff,
        executable: executable.to_owned(),
        signer: Signer::new(random),
        write_timeout,
    };
    Ok((pending.owner, handshake))
}

impl Handshake {
    /// Bounded by [`STARTUP`]. Dropping it drops the handoff receiver; the `Owner` holder
    /// still decides when chela is stopped.
    pub(crate) async fn run(self) -> Result<(Events, Value, Input)> {
        let mut cause = None;
        let executable = &self.executable;
        let signer = self.signer;
        let ready = ready(
            self.handoff,
            executable,
            signer,
            self.write_timeout,
            &mut cause,
        );
        tokio::time::timeout(STARTUP, ready)
            .await
            .unwrap_or_else(|_| {
                let cause = cause.as_deref().unwrap_or("no cause reported");
                Err(error(&format!("chela readiness timed out: {cause}")).into())
            })
    }
}

/// The handoff is polled, never blocked on: a Tokio worker stays free, and dropping this
/// future drops the receiver while the caller's `Owner` still stops chela.
async fn handoff(
    rx: Receiver<std::result::Result<Handoff, io::ErrorKind>>,
    executable: &Path,
) -> Result<(ChildStdin, ChildStdout)> {
    let handoff = loop {
        match rx.try_recv() {
            Ok(handoff) => break handoff,
            Err(TryRecvError::Empty) => tokio::time::sleep(Duration::from_millis(5)).await,
            Err(TryRecvError::Disconnected) => {
                return Err(error("chela owner ended before handing off the child").into());
            }
        }
    };
    let handoff =
        handoff.map_err(|e| error(&format!("cannot start chela {}: {e}", executable.display())))?;
    let (Some(stdin), Some(stdout)) = (handoff.stdin, handoff.stdout) else {
        return Err(error("chela stdin or stdout is not piped").into());
    };
    Ok((ChildStdin::from_std(stdin)?, ChildStdout::from_std(stdout)?))
}

async fn ready(
    rx: Receiver<std::result::Result<Handoff, io::ErrorKind>>,
    executable: &Path,
    signer: Signer,
    write_timeout: Duration,
    cause: &mut Option<String>,
) -> Result<(Events, Value, Input)> {
    let (stdin, stdout) = handoff(rx, executable).await?;
    let mut input = Input::new(stdin, signer, write_timeout);
    let mut lines = BufReader::new(stdout);
    let mut buffered = VecDeque::new();
    let start: Result<Value> = async {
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
                        return Err(error(&format!("readiness probe rejected: {reason}")).into());
                    }
                    if let Some(cause) = cause.as_deref() {
                        return Err(error(&format!("chela startup failed: {cause}")).into());
                    }
                    return Ok(start);
                }
                "input_rejected" => {
                    return Err(error("chela rejected the readiness probe").into());
                }
                // P3: only a fatal error (absent flag counts as fatal) blocks readiness.
                "error" if event["fatal"] != false => {
                    cause.get_or_insert_with(|| event["code"].as_str().unwrap_or("").to_owned());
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
    let events = Events {
        lines,
        buffered,
        ended: false,
    };
    Ok((events, start?, input))
}
