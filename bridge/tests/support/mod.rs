//! Test rig: a fake chela (sh script) that records every stdin line after the
//! handshake into a file, behind the real driver and server on a random port.
#![allow(dead_code)]
use chela_bridge::{app, auth, lifecycle, protocol::UiEvent, server, wire};
use futures_util::{Stream, StreamExt};
use serde_json::Value;
use std::{
    io::ErrorKind,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::time::Instant;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{self, Message, client::IntoClientRequest},
};

/// Orders the forks of this test process against a test that needs a pipe to have no reader but
/// the one it means. A child is forked holding a copy of every descriptor the process has open
/// (the close-on-exec flag only acts at its `exec`), so a pipe whose real reader is gone can
/// still have a live reader: another test's child, between its fork and its exec. A write to
/// such a pipe succeeds instead of failing with `EPIPE`. Every spawn in a rig holds this shared
/// (it ends once the child has exec'd and handshaken); [`no_forks_in_flight`] holds it exclusive.
/// A binary that uses [`no_forks_in_flight`] must start every child through the rig (`rig_task_between`);
/// a fork made any other way is not ordered by this gate.
static FORKS: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

/// Held while a test depends on a pipe's readers being exactly the ones it knows about. Taken
/// after the pipe's reader has closed it: no child forked since can still be holding a copy, and
/// no new rig spawn starts until the guard drops. Hold it only across the one write that must fail.
pub async fn no_forks_in_flight() -> tokio::sync::RwLockWriteGuard<'static, ()> {
    FORKS.write().await
}

pub type Ws = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
pub const RECORD: &str = "cat >> \"$REC\"";

pub async fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !cond() {
        assert!(tokio::time::Instant::now() < deadline, "{what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

pub async fn attach_when_free(rig: &Rig) -> Ws {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match rig.connect_with("/ws", &[]).await {
                Ok(ws) => return ws,
                Err(tungstenite::Error::Http(r)) if r.status() == 409 => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(e) => panic!("cannot attach: {e}"),
            }
        }
    })
    .await
    .expect("the controller slot was never released within 10 s")
}

pub struct Rig {
    pub port: u16,
    pub token: String,
    rec: PathBuf,
    _dir: tempfile::TempDir,
    owner: Owner,
}

enum Owner {
    Direct(lifecycle::Handle),
    App(Box<app::Running>),
}

impl Owner {
    fn handle(&self) -> &lifecycle::Handle {
        match self {
            Self::Direct(handle) => handle,
            Self::App(running) => running.handle().expect("a running bridge has a driver"),
        }
    }

    async fn stop(self) -> lifecycle::Teardown {
        match self {
            Self::Direct(handle) => handle.shutdown().await,
            Self::App(running) => running.stop().await,
        }
    }
}

/// `body` is shell run after chela's handshake; `$REC` is the recording file.
pub async fn rig(body: &str) -> Rig {
    rig_with(body, wire::WRITE_TIMEOUT).await
}

/// `rig` with a chosen stdin write timeout.
pub async fn rig_with(body: &str, write_timeout: Duration) -> Rig {
    rig_full(body, write_timeout, None).await
}

/// The `process_start` line every fake chela prints unless a test picks another.
pub const PROCESS_START: &str = r#"{"type":"process_start","seq":0,"version":"1.50.0"}"#;

/// First argument that makes a fake chela exit at once (an exec probe); real launches never pass it.
const PROBE_ARG: &str = "--chela-fake-probe-7f3a9c1e";

/// Writes an executable fake-chela `script` (must start with `#!/bin/sh\n`) to `path` and returns
/// only once `execve` of it is known to work.
///
/// The bridge spawns the script on its owner thread, after any test-side lock is gone, while other
/// tests may be writing their own scripts: a `fork()` made meanwhile inherits their write fd until
/// its `exec`, and `execve` of a file open for writing anywhere fails with ETXTBSY. A locked
/// write cannot cover those forkers. One successful probe exec proves no process holds a write fd
/// on this inode and none can open a new one (the only writer is closed), so the later real spawn
/// cannot be busy. The probe runs the script with the sentinel first argument `PROBE_ARG`, which makes it exit at
/// once; an argument (unlike an env var) cannot leak in from the caller's environment, and the
/// product never passes it.
pub fn write_script(path: &Path, script: &str) {
    let rest = script
        .strip_prefix("#!/bin/sh\n")
        .expect("a fake chela starts with #!/bin/sh");
    let script = format!("#!/bin/sh\n[ \"$1\" != \"{PROBE_ARG}\" ] || exit 0\n{rest}");
    std::fs::write(path, script).unwrap(); // the write fd is closed on return
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
    wait_exec_ready(path);
}

/// Retries a probe exec of `path` while it is busy (ETXTBSY); hang guard 10 s.
pub fn wait_exec_ready(path: &Path) {
    wait_exec_ready_with(path, || std::thread::sleep(Duration::from_millis(1)));
}

/// [`wait_exec_ready`] that calls `on_busy` after each busy attempt.
pub fn wait_exec_ready_with(path: &Path, mut on_busy: impl FnMut()) {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        match Command::new(path)
            .arg(PROBE_ARG)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
        {
            Ok(_) => return, // the exit status is irrelevant: it ran
            Err(e) if e.kind() == ErrorKind::ExecutableFileBusy => {
                assert!(
                    std::time::Instant::now() < deadline,
                    "{} still busy after 10 s",
                    path.display()
                );
                on_busy();
            }
            Err(e) => panic!("cannot exec {}: {e}", path.display()),
        }
    }
}

/// Writes an executable fake chela into `dir`; `body` runs after the handshake.
pub fn fake_chela(dir: &Path, rec: &Path, body: &str) -> PathBuf {
    fake_chela_with_start(dir, rec, PROCESS_START, body)
}

/// [`fake_chela`] that prints `start` (one JSON line, no `'`) as its `process_start`.
pub fn fake_chela_with_start(dir: &Path, rec: &Path, start: &str, body: &str) -> PathBuf {
    fake_chela_script(dir, rec, start, body, false)
}

/// [`fake_chela_with_start`] that writes `session-1` to chela's session id file, so the
/// bridge learns the conversation's id and its Safety can be changed.
pub fn fake_chela_with_session(dir: &Path, rec: &Path, start: &str, body: &str) -> PathBuf {
    fake_chela_script(dir, rec, start, body, true)
}

/// Ends the part of a `body` that runs after the handshake is read but before `process_start` is printed.
pub const THEN_START: &str = "# then start\n";

fn fake_chela_script(dir: &Path, rec: &Path, start: &str, body: &str, session: bool) -> PathBuf {
    assert!(!start.contains('\'') && !start.contains('\n'));
    let (early, body) = body.split_once(THEN_START).unwrap_or(("", body));
    let session = if session {
        "if [ -n \"$CHELA_SESSION_ID_FILE\" ]; then printf 'session-1' > \"$CHELA_SESSION_ID_FILE\"; fi\n"
    } else {
        ""
    };
    let script = format!(
        "#!/bin/sh\n[ \"$1\" = doctor ] && exit 2\nREC='{}'\n{}read -r init\nread -r probe\n{early}\nSTART='{}'\ncase \" $* \" in *' read-only '*) START=$(printf '%s' \"$START\" | sed 's/\"sandbox\":\"workspace-write\"/\"sandbox\":\"read-only\"/') ;; esac\nprintf '%s\\n' \"$START\" '{}'\n{body}\n",
        rec.display(),
        session,
        start,
        r#"{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}"#,
    );
    let child = dir.join("fake-chela");
    write_script(&child, &script);
    child
}

/// `rig_with` that can also serve a static UI directory.
pub async fn rig_full(body: &str, write_timeout: Duration, ui_dir: Option<PathBuf>) -> Rig {
    rig_task(body, write_timeout, ui_dir, wire::DEFAULT_SANDBOX).await
}

/// [`rig_full`] for a task started with `sandbox`. The task's folder is `work/` inside the rig's
/// own temp dir (`$(dirname "$REC")/work` in `body`), a real folder the bridge compares before
/// and after each turn (#215).
pub async fn rig_task(
    body: &str,
    write_timeout: Duration,
    ui_dir: Option<PathBuf>,
    sandbox: Option<wire::SandboxPreset>,
) -> Rig {
    rig_task_between(body, write_timeout, ui_dir, sandbox, |_| {}).await
}

/// [`rig_task`] that runs `between` with the task folder's path after chela is started in it
/// and before the bridge starts serving: where a folder swapped after the start would land.
pub async fn rig_task_between(
    body: &str,
    write_timeout: Duration,
    ui_dir: Option<PathBuf>,
    sandbox: Option<wire::SandboxPreset>,
    between: impl FnOnce(&Path),
) -> Rig {
    rig_task_with_start(
        body,
        write_timeout,
        ui_dir,
        sandbox,
        PROCESS_START,
        between,
        lifecycle::BackgroundPoll {
            poll: Duration::from_secs(3600),
            stop: Duration::from_secs(3600),
        },
    )
    .await
}

pub async fn rig_with_start(body: &str, start: &str) -> Rig {
    rig_with_start_poll(
        body,
        start,
        Duration::from_secs(3600),
        Duration::from_secs(3600),
    )
    .await
}

/// [`rig_with_start`] with the background poll intervals a test chooses (short ones for the
/// periodic-ask tests, long ones so no timer noise reaches the others).
pub async fn rig_with_start_poll(body: &str, start: &str, poll: Duration, stop: Duration) -> Rig {
    rig_task_with_start(
        body,
        wire::WRITE_TIMEOUT,
        None,
        wire::DEFAULT_SANDBOX,
        start,
        |_| {},
        lifecycle::BackgroundPoll { poll, stop },
    )
    .await
}

/// Like [`rig_with_start`], but through the app's staged start so the task has a Safety
/// level and a session id (where Safety can change): `changer` is present.
pub async fn rig_with_safety_start(body: &str, start: &str) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let rec = dir.path().join("stdin.rec");
    let work = dir.path().join("work");
    std::fs::create_dir(&work).unwrap();
    let work = work.canonicalize().unwrap();
    let forking = FORKS.read().await;
    let child = fake_chela_with_session(dir.path(), &rec, start, body);
    let config = app::Config {
        chela: child,
        cwd: work,
        model: "m1".into(),
        port: 0,
        ui_dir: None,
        launch_env: None,
    };
    let (startup, pending) = app::prepare(config).unwrap();
    let ready = pending.ready().await.unwrap();
    drop(forking);
    let running = startup.activate(ready).unwrap();
    let port = running.port();
    let token = running.url().split_once("#t=").unwrap().1.to_owned();
    Rig {
        port,
        token,
        rec,
        _dir: dir,
        owner: Owner::App(Box::new(running)),
    }
}

async fn rig_task_with_start(
    body: &str,
    write_timeout: Duration,
    ui_dir: Option<PathBuf>,
    sandbox: Option<wire::SandboxPreset>,
    start: &str,
    between: impl FnOnce(&Path),
    bg_poll: lifecycle::BackgroundPoll,
) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let rec = dir.path().join("stdin.rec");
    let work = dir.path().join("work");
    std::fs::create_dir(&work).unwrap();
    // The bridge keeps canonical folders; the temp dir may sit behind a symlink (/var on macOS).
    let work = work.canonicalize().unwrap();
    // Every fork of this rig (the exec probe, the bridge's spawn of the fake) is over before the
    // guard drops: see `FORKS`.
    let forking = FORKS.read().await;
    let child = fake_chela_with_start(dir.path(), &rec, start, body);
    // chela runs in the task's own folder, `work/` inside the rig's temp dir (`wire::start`
    // refuses a shared folder such as `/tmp` itself, #196). The bridge compares the very
    // directory it started chela in (#215).
    let wire = wire::start_with(&child, &work, "m1", write_timeout)
        .await
        .unwrap();
    drop(forking);
    between(&work);
    let info = lifecycle::TaskInfo {
        ask: Default::default(),
        folder: "/tmp".into(),
        sandbox,
        model: "m1".into(),
        provider: chela_bridge::models::Provider::for_id("m1"),
    };
    // Its own counter of preview reads: tests running side by side never share the two slots.
    let slots = Box::leak(Box::new(std::sync::atomic::AtomicUsize::new(0)));
    let handle = lifecycle::spawn_with_preview_limits_and_poll(
        wire,
        info,
        Some(work),
        slots,
        // Long: a slow runner must not turn a read into `unavailable`; the wait's expiry is
        // tested in `preview::tests` with its own short one.
        Duration::from_secs(30),
        bg_poll,
    );
    let listener = server::bind("127.0.0.1", 0).unwrap();
    let port = listener.local_addr().unwrap().port();
    let token = auth::new_token().unwrap();
    let app = server::router(&handle, auth::Guard::new(token.clone(), port), ui_dir);
    let listener = tokio::net::TcpListener::from_std(listener).unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    Rig {
        port,
        token,
        rec,
        _dir: dir,
        owner: Owner::Direct(handle),
    }
}

/// Raw HTTP/1.1 GET with a chosen Host header (empty = omit); returns (status, body).
pub async fn get(port: u16, path: &str, host: &str) -> (u16, String) {
    let (code, _, body) = get_full(port, path, host).await;
    (code, body)
}

/// `get` that also returns the response headers, lower-cased names, in order.
pub async fn get_full(port: u16, path: &str, host: &str) -> (u16, Vec<(String, String)>, String) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let host_line = if host.is_empty() {
        String::new()
    } else {
        format!("Host: {host}\r\n")
    };
    let request = format!("GET {path} HTTP/1.1\r\n{host_line}Connection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let code = text.split_whitespace().nth(1).unwrap().parse().unwrap();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let headers = head
        .lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    (code, headers, body.to_owned())
}

impl Rig {
    /// The real driver's event broadcast, for deterministic lag tests (test-only access).
    pub fn events(&self) -> &tokio::sync::broadcast::Sender<UiEvent> {
        &self.owner.handle().events
    }

    /// The real driver's approval watch, for tests that move it without a notification.
    pub fn approval(&self) -> &tokio::sync::watch::Sender<bool> {
        &self.owner.handle().approval
    }

    /// Resolves once the `n`th baseline walk of this task has finished (complete or not): from
    /// then on a fixture's writes cannot land inside that baseline. At once where the folder is
    /// not compared; panics if the walk never resolves.
    pub async fn baseline_resolved(&self, n: u64) {
        let Some(resolved) = self.owner.handle().baselines.as_ref() else {
            return;
        };
        let mut seen = resolved.subscribe();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            seen.wait_for(|done| *done >= n),
        )
        .await
        .expect("the baseline never resolved")
        .unwrap();
    }

    /// Resolves once the driver has taken in `n` finished comparisons (its rows are published
    /// by then). At once where the folder is not compared; panics after 10 s.
    pub async fn compared(&self, n: u64) {
        wait_count(
            self.owner.handle().compared.as_ref(),
            n,
            "the comparison never landed",
        )
        .await;
    }

    /// Resolves once `n` turns in all have been decided: compared (its rows landed) or skipped
    /// (the bridge decided they get none). Check [`Rig::compared`] to tell which. At once where
    /// the folder is not compared; panics after 10 s.
    pub async fn decided(&self, n: u64) {
        let (Some(compared), Some(skipped)) = (
            self.owner.handle().compared.as_ref(),
            self.owner.handle().skipped.as_ref(),
        ) else {
            return;
        };
        let (mut a, mut b) = (compared.subscribe(), skipped.subscribe());
        let end = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            if *a.borrow_and_update() + *b.borrow_and_update() >= n {
                return;
            }
            tokio::time::timeout_at(end, async {
                tokio::select! { _ = a.changed() => {}, _ = b.changed() => {} }
            })
            .await
            .expect("the turn was never decided");
        }
    }

    /// How many comparisons landed so far; `None` where the folder is not compared.
    pub fn compared_so_far(&self) -> Option<u64> {
        self.owner.handle().compared.as_ref().map(|c| *c.borrow())
    }

    /// Resolves once `n` prompts have been dropped by a rejecting ack. At once where the
    /// folder is not compared; panics after 10 s.
    pub async fn dropped(&self, n: u64) {
        wait_count(
            self.owner.handle().dropped.as_ref(),
            n,
            "the ack was never taken in",
        )
        .await;
    }

    /// The real driver's changed-files watch (item 5), for lag tests.
    pub fn changes(&self) -> &tokio::sync::watch::Sender<chela_bridge::changes::ChangedFiles> {
        &self.owner.handle().changes
    }

    /// Connect with the correct Host, Origin and subprotocol except where `over`
    /// replaces a header; an empty value omits it.
    pub async fn connect_with(
        &self,
        path: &str,
        over: &[(&str, &str)],
    ) -> Result<Ws, tungstenite::Error> {
        let port = self.port;
        let mut request = format!("ws://127.0.0.1:{port}{path}")
            .into_client_request()
            .unwrap();
        let defaults = [
            ("host", format!("127.0.0.1:{port}")),
            ("origin", format!("http://127.0.0.1:{port}")),
            ("sec-websocket-protocol", format!("chela.v1.{}", self.token)),
        ];
        for (name, default) in defaults {
            let value = over
                .iter()
                .find(|(n, _)| *n == name)
                .map_or(default.as_str(), |(_, v)| v);
            request.headers_mut().remove(name);
            if !value.is_empty() {
                request.headers_mut().insert(name, value.parse().unwrap());
            }
        }
        connect_async(request).await.map(|(ws, _)| ws)
    }

    pub async fn connect(&self) -> Ws {
        self.connect_with("/ws", &[]).await.unwrap()
    }

    /// The task's folder for a rig made with [`rig_task`]: the one the bridge compares.
    pub fn work(&self) -> PathBuf {
        self._dir.path().join("work")
    }

    /// Where a fake that wrote `echo $$ > "$REC.pid"` left its pid.
    pub fn pid_file(&self) -> PathBuf {
        let mut name = self.rec.clone().into_os_string();
        name.push(".pid");
        name.into()
    }

    /// Stop and reap the fixture before checking its final recording.
    pub async fn finish(self) -> Vec<Value> {
        let Self {
            rec, _dir, owner, ..
        } = self;
        assert!(
            matches!(owner.stop().await, lifecycle::Teardown::Exited(_)),
            "the fixture exit was not confirmed"
        );
        read_recording(&rec)
    }

    /// Release a fake-child gate named `$REC.<gate>` without sending a child stdin frame.
    pub fn release(&self, gate: &str) {
        let mut name = self.rec.clone().into_os_string();
        name.push(format!(".{gate}"));
        std::fs::write(PathBuf::from(name), "").unwrap();
    }

    /// Queue a driver command directly when the socket cannot supply it (e.g. no model catalog).
    pub async fn driver_command(&self, command: chela_bridge::protocol::UiCommand) {
        self.owner.handle().commands.send(command).await.unwrap();
    }

    pub fn recorded(&self) -> Vec<Value> {
        read_recording(&self.rec)
    }

    /// Wait until the fake has recorded `n` frames (a positive control proving
    /// that anything sent earlier was either written by now or never will be).
    pub async fn recorded_count(&self, n: usize) -> Vec<Value> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < deadline {
            if self.recorded().len() >= n {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        self.recorded()
    }
}

fn read_recording(path: &Path) -> Vec<Value> {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    // The fake may be mid-write: a line without its newline is not recorded yet.
    let whole = text.rfind('\n').map_or("", |end| &text[..end]);
    whole
        .lines()
        .map(|line| serde_json::from_str(line).expect("invalid fixture recording"))
        .collect()
}

pub fn status(result: Result<Ws, tungstenite::Error>) -> u16 {
    match result {
        Err(tungstenite::Error::Http(response)) => response.status().as_u16(),
        Err(other) => panic!("expected an HTTP rejection, got {other}"),
        Ok(_) => panic!("expected the upgrade to be rejected"),
    }
}

pub async fn send(ws: &mut Ws, text: &str) {
    use futures_util::SinkExt;
    ws.send(Message::text(text)).await.unwrap();
}

/// The next UI frame of any type, including the passive `approval_status` snapshots.
pub async fn next_any(
    ws: &mut (impl Stream<Item = Result<Message, tungstenite::Error>> + Unpin),
) -> Value {
    next_any_until(ws, Instant::now() + Duration::from_secs(5))
        .await
        .expect("timed out waiting for a UI event")
}

/// Read a UI frame using the caller's deadline, not a separate per-frame timeout.
pub async fn next_any_until(
    ws: &mut (impl Stream<Item = Result<Message, tungstenite::Error>> + Unpin),
    deadline: Instant,
) -> Option<Value> {
    frame_until(ws, deadline, |_| true).await
}

/// Wait for a matching UI frame without resetting the deadline on any intervening traffic.
pub async fn frame_until(
    stream: &mut (impl Stream<Item = Result<Message, tungstenite::Error>> + Unpin),
    deadline: Instant,
    matches: impl Fn(&Value) -> bool,
) -> Option<Value> {
    loop {
        if Instant::now() >= deadline {
            return None;
        }
        let frame = tokio::time::timeout_at(deadline, stream.next())
            .await
            .ok()?
            .expect("socket closed")
            .expect("UI frame read failed");
        if let Message::Text(text) = frame {
            let frame = serde_json::from_str(text.as_str()).expect("invalid UI event JSON");
            if matches(&frame) {
                return Some(frame);
            }
        }
    }
}

fn non_passive(frame: &Value) -> bool {
    !["approval_status", "task_info", "changed_files"]
        .iter()
        .any(|t| frame["type"] == *t)
        && *frame
            != serde_json::json!({"type":"activity","category":"approval_channel_unavailable"})
}

/// The next UI event, skipping passive state frames and the off-Linux approval notice.
pub async fn next(ws: &mut Ws) -> Value {
    loop {
        let frame = next_any(ws).await;
        if non_passive(&frame) {
            return frame;
        }
    }
}

pub async fn next_until(ws: &mut Ws, deadline: Instant) -> Option<Value> {
    frame_until(ws, deadline, non_passive).await
}

/// Send one command and return the next UI event.
pub async fn ask(ws: &mut Ws, text: &str) -> Value {
    send(ws, text).await;
    next(ws).await
}

pub fn err(code: &str) -> Value {
    serde_json::json!({"type":"error","code":code})
}

async fn wait_count(counter: Option<&tokio::sync::watch::Sender<u64>>, n: u64, what: &str) {
    let Some(counter) = counter else { return };
    let mut seen = counter.subscribe();
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        seen.wait_for(|done| *done >= n),
    )
    .await
    .expect(what)
    .unwrap();
}
