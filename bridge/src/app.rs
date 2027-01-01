//! The bridge as a library: the startup sequence both `chela-bridge` (CLI) and the desktop
//! app run. A caller can only reach 127.0.0.1 (invariant (i) of plan
//! chela-app-p3-tauri-shell); the guard, token and router are the CLI's own.
pub use crate::folder::{AskCommands, TaskStart, WorkFolder};
pub use crate::models::{Catalog, ModelId, Provider};
pub use crate::preferences::{Language, Preferences, SafetyPreference, TextSize, Theme};
pub use crate::setup_check::{
    ChelaCode, ChelaVersion, ConfigCode, FolderCode, SetupCheck, SignInCode,
};
use crate::{
    Result, auth,
    child_owner::{Slot, State, Terminal, Watched},
    lifecycle, manager, server,
    wire::{self, Wire},
};
pub use lifecycle::{TaskInfo, Teardown};
pub use manager::{
    Command as TaskCommand, Disposition, MAX_RECENT_FOLDERS, Owner as Management,
    Phase as TaskPhase, Snapshot as TaskSnapshot, Task as TaskStatus, WireId,
};
use std::{
    fmt,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::task::JoinHandle;
use tower_http::services::ServeDir;
pub use wire::{DEFAULT_SANDBOX, SANDBOX_CHOICE, SandboxPreset};

/// Variables a host adds to the environment of a chela it starts, read at each spawn. The
/// argument is the model the task runs, so the host can supply only that model's provider key.
/// Only names in [`wire::LAUNCH_ENV_NAMES`] reach the child; values are never logged.
pub type LaunchEnv = Arc<dyn Fn(&str) -> Vec<(&'static str, String)> + Send + Sync>;

pub struct Config {
    pub chela: PathBuf,
    pub cwd: PathBuf,
    pub model: String,
    /// 0 picks an ephemeral port (the desktop always does).
    pub port: u16,
    pub ui_dir: Option<PathBuf>,
    /// `None` for the standalone CLI bridge, which has no key store.
    pub launch_env: Option<LaunchEnv>,
}

/// Owns the desktop listener. Task drivers and admission are owned by the desktop
/// application separately. This path is independent of the standalone CLI listener.
pub struct TaskServer {
    serving: Serving,
    routes: Arc<server::task_routes::Routes>,
    url: String,
    port: u16,
    /// The catalog a task's model may be changed within.
    offered: crate::models::Offered,
    /// What a running task's chela is started again with (#559); see [`TaskServer::set_relaunch_env`].
    /// Mounted attachment authority; absent on the standalone/test listener by default.
    prompt_files: Option<Arc<crate::prompt_files::Cache>>,
    relaunch_env: Option<LaunchEnv>,
}

pub struct TaskPending(PendingDriver);
pub struct TaskReady(ReadyDriver);

impl TaskPending {
    pub async fn ready(self) -> Result<TaskReady> {
        self.0.ready().await.map(TaskReady)
    }
}

impl TaskReady {
    /// The configured chela's validated startup version, without pre-release or build text.
    pub fn chela_version(&self) -> Option<ChelaVersion> {
        ChelaVersion::from_start(&self.0.start)
    }
}

impl TaskServer {
    /// Binds and authenticates before any task can spawn. Call with a Tokio runtime entered.
    pub fn bind(ui_dir: PathBuf) -> Result<(Self, Management)> {
        Self::bind_with(ui_dir, |listener| listener)
    }

    /// `bind` with the accepted transport wrapped by `wrap`. Production passes the identity;
    /// tests pass a stream that can stall writes on the real mounted listener (#171 S2).
    pub fn bind_with_prompt_files(
        ui_dir: PathBuf,
        cache: Option<Arc<crate::prompt_files::Cache>>,
    ) -> Result<(Self, Management)> {
        Self::bind_inner(ui_dir, |listener| listener, cache)
    }

    fn bind_with<L>(
        ui_dir: PathBuf,
        wrap: impl FnOnce(tokio::net::TcpListener) -> L,
    ) -> Result<(Self, Management)>
    where
        L: axum::serve::Listener,
        L::Addr: std::fmt::Debug,
    {
        Self::bind_inner(ui_dir, wrap, None)
    }

    fn bind_inner<L>(
        ui_dir: PathBuf,
        wrap: impl FnOnce(tokio::net::TcpListener) -> L,
        cache: Option<Arc<crate::prompt_files::Cache>>,
    ) -> Result<(Self, Management)>
    where
        L: axum::serve::Listener,
        L::Addr: std::fmt::Debug,
    {
        let listener = server::bind("127.0.0.1", 0)?;
        let port = listener.local_addr()?.port();
        let token = auth::new_token()?;
        let url = format!("http://127.0.0.1:{port}/?tasks=1#t={token}");
        let listener = wrap(tokio::net::TcpListener::from_std(listener)?);
        let routes = Arc::new(server::task_routes::Routes::default());
        let guard = Arc::new(auth::Guard::new(token, port));
        let initial = TaskSnapshot {
            sandbox_choice: wire::SANDBOX_CHOICE,
            ..TaskSnapshot::default()
        };
        let (management_router, owner) = manager::router(guard.clone(), initial);
        let mut router =
            server::task_routes::router(guard.clone(), routes.clone()).merge(management_router);
        if let Some(cache) = &cache {
            router = router.merge(server::prompt_pictures::router(
                guard.clone(),
                cache.clone(),
            )?);
        }
        let router = router.fallback_service(ServeDir::new(ui_dir));
        // Use the existing Host policy on the static fallback as well as the managed routes.
        let router = server::guard_host(router, guard);
        let serving = Serving::spawn(listener, router);
        Ok((
            Self {
                serving,
                routes,
                url,
                port,
                offered: owner.offered(),
                prompt_files: cache,
                relaunch_env: None,
            },
            owner,
        ))
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// The environment for a chela started again during a task, when `Config::launch_env` gives
    /// its keys only once per start. Asked at each such start with the model it runs.
    pub fn set_relaunch_env(&mut self, env: LaunchEnv) {
        self.relaunch_env = Some(env);
    }

    /// The live listener is a precondition. The caller schedules under its admission lock.
    /// `start` is the task's validated options; its `None` fields mean `config.cwd` and
    /// [`wire::DEFAULT_SANDBOX`]. `config` itself is never changed.
    pub fn prepare(&self, config: &Config, start: TaskStart) -> Result<(Startup, TaskPending)> {
        prepare_driver(config, &start, self.relaunch_env.as_ref())
            .map(|(startup, pending)| (startup, TaskPending(pending)))
    }

    /// The caller has validated the admitted task generation. A duplicate route returns
    /// the original startup so its child remains explicitly owned and stoppable.
    pub fn attach(
        &self,
        task: u64,
        initial: bool,
        startup: Startup,
        ready: TaskReady,
    ) -> std::result::Result<TaskDriver, Refused> {
        if let Err(error) = startup.check_ready(&ready.0) {
            return Err(Refused::new(startup, error));
        }
        let files =
            self.prompt_files
                .as_ref()
                .map(|cache| crate::prompt_file_protocol::TaskFiles {
                    cache: cache.clone(),
                    scope: format!("task:{task:016x}"),
                });
        let published = self.routes.publish(task, initial, startup, |startup| {
            let handle = startup.into_handle_with_files(ready.0, files.clone());
            let controller = server::Controller::new(&handle, Some(self.offered.clone()));
            (controller, Driver(Some(handle)))
        });
        match published {
            Ok((controller, driver)) => Ok(TaskDriver {
                task,
                routes: self.routes.clone(),
                controller,
                driver: Some(driver),
                files,
            }),
            Err(startup) => Err(Refused::new(startup, crate::error("task already attached"))),
        }
    }

    pub async fn shutdown(mut self) {
        self.routes.close();
        self.serving.stop().await;
    }

    pub fn shutdown_blocking(mut self) {
        self.routes.close();
        self.serving.stop_blocking();
    }
}

impl Drop for TaskServer {
    fn drop(&mut self) {
        self.routes.close();
    }
}

#[must_use = "dropping a task driver withdraws its route and stops its child"]
pub struct TaskDriver {
    task: u64,
    routes: Arc<server::task_routes::Routes>,
    controller: Arc<server::Controller>,
    driver: Option<Driver>,
    files: Option<crate::prompt_file_protocol::TaskFiles>,
}

impl TaskDriver {
    pub fn request_child_stop(&self) {
        self.controller.begin_managed_close();
        if let Some(handle) = self.driver.as_ref().and_then(|driver| driver.0.as_ref()) {
            handle.request_child_stop();
        }
    }

    /// A read-only signal for the attached managed socket's output opportunity.
    pub fn managed_output(&self) -> ManagedOutput {
        ManagedOutput(self.controller.clone())
    }

    pub fn request_stop(&self) {
        if let Some(driver) = &self.driver {
            driver.request_stop();
        }
        self.routes.withdraw(self.task, &self.controller);
    }

    pub async fn stop(mut self) -> Teardown {
        self.routes.withdraw(self.task, &self.controller);
        match self.driver.take() {
            Some(driver) => driver.stop().await,
            None => Teardown::NotSpawned,
        }
    }

    pub fn stop_until(mut self, deadline: Instant) -> Teardown {
        self.routes.withdraw(self.task, &self.controller);
        match self.driver.take() {
            Some(driver) => driver.stop_blocking(|handle| handle.stop_until(deadline)),
            None => Teardown::NotSpawned,
        }
    }
}

/// Observes managed output without owning the child or listener.
#[derive(Clone)]
pub struct ManagedOutput(Arc<server::Controller>);

impl ManagedOutput {
    /// Call after observing a confirmed natural exit and before withdrawing its
    /// route or publishing a stopped snapshot. Keep the driver and listener
    /// alive during the wait. Resolves when the terminal tail was flushed to the
    /// attached managed socket (it stays open for `preview` until the task closes),
    /// the socket ended, or the fixed deadline from OS retirement expires. This is
    /// not a client delivery acknowledgement. Other outcomes return immediately.
    pub async fn wait_after_natural_exit(&self) {
        self.0.wait_for_managed_output().await;
    }

    /// After `TaskDriver::request_child_stop`, keep that driver and the listener alive until
    /// this wait returns. The attached socket gets a bounded opportunity to flush prompt fates
    /// and its `managed_prompt_tail`; this is not a browser delivery acknowledgement.
    pub async fn wait_after_close_request(&self) {
        self.0.wait_for_managed_close().await;
    }
}

impl Drop for TaskDriver {
    fn drop(&mut self) {
        self.request_stop();
        if let Some(files) = &self.files {
            files.cache.drop_scope(&files.scope);
        }
    }
}

/// A running bridge. Call [`Running::stop`] (or [`Running::shutdown`]) to stop it: that
/// kills chela. Dropping it without either also stops both (never blocks: chela's owner is
/// an OS thread); `stop` additionally returns how chela's end was observed.
///
/// A `Running` composes the serving owner and one driver owner. The serving task is
/// dropped first if the bridge is dropped without an explicit stop.
#[must_use = "dropping Running stops the bridge"]
pub struct Running {
    url: String,
    port: u16,
    serving: Serving,
    driver: Driver,
}

/// A read-only observation of this one child, valid across readiness and driver teardown.
#[derive(Clone)]
pub struct ChildObservation(Watched);

pub use crate::child_owner::StopCause as ChildStopCause;

/// A reaped child's status and the cleanup cause, if the owner had to stop it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ObservedChildExit {
    pub status: std::process::ExitStatus,
    pub stop: Option<ChildStopCause>,
}

impl ChildObservation {
    /// True after an observed reap or a confirmed failure to spawn. Only an
    /// immutable published record can release a slot; the phase lock is not read.
    pub fn confirmed_gone(&self) -> bool {
        matches!(
            self.0.try_terminal(),
            Some(Terminal::Exited { .. } | Terminal::SpawnFailed(_))
        )
    }

    /// The immutable reaped outcome. A stop request by itself never creates one.
    pub fn exit(&self) -> Option<ObservedChildExit> {
        match self.0.try_terminal()? {
            Terminal::Exited { status, stop, .. } => Some(ObservedChildExit { status, stop }),
            _ => None,
        }
    }

    /// Observe a stop already handed to another caller without taking its ownership.
    pub fn observe_until(&self, deadline: Instant) -> Teardown {
        self.0
            .wait_until(deadline)
            .map_or(Teardown::TimedOut, lifecycle::teardown_of)
    }

    /// Waits for the owner's terminal record without a deadline. Canceling this
    /// observation does not stop the child or affect another observer.
    pub async fn terminal(&self) -> Teardown {
        lifecycle::teardown_of(self.0.terminal().await)
    }
}

/// Owns the serving task and thus the listening socket, not any driver.
struct Serving(Option<JoinHandle<std::io::Result<()>>>);

/// Owns one child and its controller shutdown, not the listening socket.
struct Driver(Option<lifecycle::Handle>);

impl Driver {
    fn request_stop(&self) {
        if let Some(handle) = &self.0 {
            handle.abort();
        }
    }

    async fn stop(mut self) -> Teardown {
        match self.0.take() {
            Some(handle) => handle.shutdown().await,
            None => Teardown::NotSpawned,
        }
    }

    fn stop_blocking(mut self, stop: impl FnOnce(lifecycle::Handle) -> Teardown) -> Teardown {
        self.0.take().map_or(Teardown::NotSpawned, stop)
    }
}

impl Drop for Driver {
    fn drop(&mut self) {
        self.request_stop();
    }
}

impl Serving {
    fn new(task: JoinHandle<std::io::Result<()>>) -> Self {
        Self(Some(task))
    }

    fn spawn<L>(listener: L, app: axum::Router) -> Self
    where
        L: axum::serve::Listener,
        L::Addr: std::fmt::Debug,
    {
        let task = tokio::spawn(async move {
            #[cfg(all(target_os = "linux", debug_assertions))]
            if std::env::var_os("CHELA_APP_SMOKE_SERVER_ERROR").is_some() {
                return Err(std::io::Error::other(
                    "synthetic server failure http://smoke.invalid/SCRUBME",
                ));
            }
            axum::serve(listener, app).await
        });
        #[cfg(all(target_os = "linux", debug_assertions))]
        if let Some(marker) = std::env::var_os("CHELA_APP_SMOKE_SERVER_ERROR") {
            let finished = task.abort_handle();
            tokio::spawn(async move {
                while !finished.is_finished() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                let _ = std::fs::write(marker, b"finished");
            });
        }
        Self::new(task)
    }

    async fn wait(&mut self) -> Result<()> {
        let Some(serve) = self.0.as_mut() else {
            return Ok(());
        };
        let joined = serve.await;
        self.0 = None;
        match joined {
            Ok(Ok(())) => Err("the bridge server stopped unexpectedly".into()),
            Ok(Err(e)) => Err(e.into()),
            Err(e) if e.is_cancelled() => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// One warning for a serve task that already ended on its own: an I/O error, a panic,
    /// or an unexpected clean return. Texts are matched by the desktop diagnostics and the
    /// smoke script: keep them.
    fn report(joined: std::result::Result<std::io::Result<()>, tokio::task::JoinError>) {
        match joined {
            Ok(Ok(())) => tracing::warn!("the bridge server stopped unexpectedly"),
            Ok(Err(e)) => tracing::warn!("the bridge server failed: {e}"),
            Err(e) if e.is_panic() => tracing::warn!("the bridge server task panicked: {e}"),
            _ => {}
        }
    }

    async fn stop(&mut self) {
        if let Some(serve) = self.0.take() {
            serve.abort();
            Self::report(serve.await);
        }
    }

    fn stop_blocking(&mut self) {
        self.release();
    }

    /// Stops the serve task without waiting: a task that already ended on its own is
    /// reported once, a task cancelled here is not. Never blocks, needs no runtime. A task
    /// still winding down after the abort is silent: seeing it would need a wait.
    fn release(&mut self) {
        let Some(mut serve) = self.0.take() else {
            return;
        };
        if !serve.is_finished() {
            serve.abort();
        }
        if let Some(joined) = lifecycle::finished(&mut serve) {
            Self::report(joined);
        }
    }
}

impl Drop for Serving {
    fn drop(&mut self) {
        self.release();
    }
}

/// Never prints the launch URL: it carries the per-launch token.
impl fmt::Debug for Running {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Running")
            .field("port", &self.port)
            .field("url", &"<redacted>")
            .finish_non_exhaustive()
    }
}

impl Running {
    /// `http://127.0.0.1:<port>/#t=<token>`. Never log it.
    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Test access to the running driver's handle.
    #[doc(hidden)]
    pub fn handle(&self) -> Option<&lifecycle::Handle> {
        self.driver.0.as_ref()
    }

    /// Requests child stop without waiting or taking this bridge's listener.
    /// A caller draining several owners can request every stop before the first wait.
    pub fn request_stop(&self) {
        if let Some(handle) = &self.driver.0 {
            handle.request_stop();
        }
    }

    /// Resolves when the server task ends: an error if it failed, panicked or ended on its
    /// own (the bridge never configures a graceful shutdown), `Ok` only if it was cancelled.
    /// The finished task is consumed, so a later `wait` returns `Ok` and `shutdown` never
    /// awaits it again.
    pub async fn wait(&mut self) -> Result<()> {
        self.serving.wait().await
    }

    /// Requests chela's stop and closes controller sockets first, then stops the server and
    /// waits for the OS owner to observe chela's exit. Only `Exited` means it is gone.
    pub async fn stop(mut self) -> Teardown {
        self.serving.stop().await;
        self.driver.stop().await
    }

    /// [`Running::stop`] that logs, rather than returns, an unconfirmed end.
    pub async fn shutdown(self) {
        self.stop().await.report();
    }

    /// [`Running::stop`] for a plain OS thread: requests chela's stop before anything else,
    /// schedules the controller closes and the driver and server cancellation, then blocks
    /// up to `timeout` for the OS owner to observe chela's exit. It needs no runtime
    /// progress; do not call it on a runtime worker, which it would block. Only `Exited`
    /// means chela is gone, and `TimedOut` means the caller's `timeout` passed first; this
    /// consumes the bridge, so a later wait is not possible. An observed exit says nothing
    /// about the listener: a stalled runtime releases it later. A server task that already
    /// ended is logged here (error or panic); one still running is only cancelled.
    pub fn stop_blocking(self, timeout: Duration) -> Teardown {
        self.stop_driver()
            .stop_blocking(|handle| handle.stop_blocking(timeout))
    }

    /// Requests stop, then observes the owner within the remaining absolute budget.
    /// An expired observer only accepts terminal evidence proven visible by the deadline.
    /// This budget does not cap earlier synchronous teardown or OS scheduling delays.
    pub fn stop_until(self, deadline: Instant) -> Teardown {
        self.stop_driver()
            .stop_blocking(|handle| handle.stop_until(deadline))
    }

    fn stop_driver(mut self) -> Driver {
        // Asked before anything else; the wait that follows may shorten the time.
        if let Some(handle) = &self.driver.0 {
            handle.request_child_stop();
        }
        self.serving.stop_blocking();
        self.driver
    }
}

/// Binds 127.0.0.1 first (B18), then spawns chela, mints the token and starts serving.
/// Any failure after chela is spawned stops chela before returning; cancelling it drops
/// the [`Startup`], whose owner thread then kills chela.
pub async fn start(config: Config) -> Result<Running> {
    let (startup, pending) = prepare(config)?;
    match pending.ready().await {
        Ok(ready) => match startup.activate(ready) {
            Ok(running) => Ok(running),
            Err(refused) => fail(refused.startup, refused.error).await,
        },
        Err(e) => fail(startup, e).await,
    }
}

/// Stops chela; an unconfirmed end stays in the error, a spawn failure keeps its own.
async fn fail(startup: Startup, e: Box<dyn std::error::Error + Send + Sync>) -> Result<Running> {
    match startup.stop().await.into_result() {
        Ok(()) => Err(e),
        Err(teardown) => Err(crate::error(&format!("{e}; {teardown}")).into()),
    }
}

/// Asks the chela a start will run what it can do, before that start: hand the answer to it in
/// [`TaskStart::checked`]. Blocks for at most `wait`; take no lock around it.
pub fn check_chela(executable: &Path, wait: std::time::Duration) -> wire::ChelaCheck {
    wire::check(executable, wait)
}

/// `check` if `executable` is still the file that gave it, else no answer. It runs nothing.
pub fn current_check(executable: &Path, check: wire::ChelaCheck) -> wire::ChelaCheck {
    wire::current(executable, check)
}

/// Ends every run of [`check_chela`] and starts no more: the app is quitting.
pub fn stop_checks() {
    wire::stop_checks();
}

/// Stage one of a staged start, synchronous and runtime-free: binds 127.0.0.1 (B18), then
/// spawns chela. A bind failure spawns nothing. Once it returns `Ok`, the [`Startup`] is
/// the only stop-capable handle on chela; the [`Pending`] work holds none.
///
/// Error cleanup after each move: while the caller holds the `Startup` (during
/// [`Pending::ready`], and after [`Startup::activate`] refuses and hands it back), the
/// caller stops chela; once `activate` returns `Ok`, the [`Running`] owns it.
pub fn prepare(config: Config) -> Result<(Startup, Pending)> {
    let listener = server::bind("127.0.0.1", config.port)?; // before anything is spawned
    let port = listener.local_addr()?.port();
    let (startup, driver) = prepare_driver(&config, &TaskStart::default(), None)?;
    let pending = Pending {
        listener,
        port,
        ui_dir: config.ui_dir,
        driver,
    };
    Ok((startup, pending))
}

/// The launch folder (`config.cwd`) as `(cwd, display, root)`, under the same policy as a
/// chosen one. Unix: chela gets the canonical folder, and one that cannot be canonicalized (so
/// cannot be checked) is refused before anything is spawned (#196).
#[cfg(unix)]
fn launch_folder(
    config: &Config,
    sandbox: Option<wire::SandboxPreset>,
) -> Result<(PathBuf, String, Option<PathBuf>)> {
    use crate::folder;
    let canonical = folder::check_launch(&config.cwd, sandbox).map_err(crate::error)?;
    let display = folder::display_for(&canonical);
    Ok((canonical.clone(), display, Some(canonical)))
}

/// Windows keeps the existing behaviour: the launch folder's argv stays exactly as configured
/// and is canonicalized for display only; one that cannot be canonicalized is left to chela,
/// which then fails to start there.
#[cfg(not(unix))]
fn launch_folder(
    config: &Config,
    sandbox: Option<wire::SandboxPreset>,
) -> Result<(PathBuf, String, Option<PathBuf>)> {
    let canonical = std::fs::canonicalize(&config.cwd).ok();
    if let Some(canonical) = &canonical
        && crate::folder::permit(canonical, sandbox).is_err()
    {
        return Err(crate::error(crate::folder::LAUNCH_FOLDER_REFUSED).into());
    }
    let display = crate::folder::display_for(&config.cwd);
    Ok((config.cwd.clone(), display, canonical))
}

fn prepare_driver(
    config: &Config,
    start: &TaskStart,
    relaunch_env: Option<&LaunchEnv>,
) -> Result<(Startup, PendingDriver)> {
    let sandbox = start.sandbox.or(wire::DEFAULT_SANDBOX);
    // On unix chela gets the canonical folder (`--cwd` and its working directory), never a
    // spelling that goes through a symlink another account could retarget (#196).
    // `root`: the canonical folder, kept as text so changed files show relative to it (item 5).
    let (cwd, folder, root) = match &start.folder {
        Some(folder) => (
            folder.path().to_owned(),
            folder.display().to_owned(),
            Some(folder.path().to_owned()),
        ),
        None => launch_folder(config, sandbox)?,
    };
    // The folder was checked earlier (a chosen one on the blocking pool, maybe seconds ago):
    // right before the spawn it is pinned (still exactly that path, still the user's alone, and
    // its identity recorded), and the spawn runs chela only in that very directory (#196).
    let cwd = crate::folder::pin(&cwd).map_err(|_| crate::error(crate::folder::FOLDER_CHANGED))?;
    let model = start
        .model
        .as_ref()
        .map_or(config.model.as_str(), crate::models::ModelId::as_str);
    // Allow all never asks, whatever was wished for: the start is neither blocked by the Ask
    // setting nor reported as an unmet wish.
    let wants_ask = if sandbox == Some(wire::SandboxPreset::AllowAll) {
        AskCommands::Off
    } else {
        start.ask
    };
    let extra_env = config
        .launch_env
        .as_ref()
        .map(|f| f(model))
        .unwrap_or_default();
    // Chela is asked for the id of a chat's conversation, so it can be continued: by a change of its
    // Safety while it runs (#559) and by the host once it is closed. Never for a bot.
    let changes = wire::SANDBOX_CHOICE && sandbox.is_some();
    // A kept chat is carried on only in the very folder chela ran it in, and never for a bot.
    let continued = match &start.continuing {
        Some(continuing) => {
            let session = crate::safety::SessionId::parse(continuing.session());
            let same = start
                .folder
                .as_ref()
                .is_some_and(|folder| folder.path() == continuing.folder());
            Some(
                session
                    .filter(|_| same && !start.bot)
                    .ok_or_else(|| crate::error(CANNOT_CONTINUE))?,
            )
        }
        None => None,
    };
    let id_file = (!start.bot).then(crate::safety::IdFile::new).flatten();
    let id_path = id_file.as_ref().map(crate::safety::IdFile::path);
    let (owner, handshake) = wire::prepare_resumable(
        &config.chela,
        &cwd,
        model,
        sandbox,
        wants_ask == AskCommands::On,
        &extra_env,
        wire::WRITE_TIMEOUT,
        start.checked.clone(),
        wire::Resume {
            id_file: id_path.as_deref(),
            session: continued.as_ref().map(crate::safety::SessionId::as_str),
        },
    )?;
    // What the header says follows the channel chela was actually started with, not the wish: it
    // cannot say "asks" without the flags. Linux tasks always have their own channel: no setting.
    let ask = crate::safety::ask_of(handshake.channel, wants_ask != AskCommands::Off);
    let attempt = Arc::new(());
    let pending = PendingDriver {
        attempt: attempt.clone(),
        handshake,
        id_file,
        continued,
    };
    let relaunch = changes.then(|| Changes {
        relaunch: Arc::new(crate::safety::Relaunch {
            executable: config.chela.clone(),
            folder: cwd.clone(),
            launch_env: relaunch_env.cloned().or_else(|| config.launch_env.clone()),
            write_timeout: wire::WRITE_TIMEOUT,
        }),
        model: model.to_owned(),
        bot: start.bot,
    });
    let info = TaskInfo {
        folder,
        ask,
        sandbox,
        model: crate::models::shown(model),
        provider: crate::models::Provider::for_id(model),
    };
    Ok((
        Startup {
            owner: Slot::new(owner),
            attempt,
            info,
            root,
            launched: Box::new(Launched {
                folder: cwd,
                changes: relaunch,
                continuing: start.continuing.clone(),
            }),
        },
        pending,
    ))
}

/// A continuation that does not fit the start it came with; the host never makes one.
const CANNOT_CONTINUE: &str = "this chat cannot be continued here";

/// The stop capability for one prepared start. Not `Clone`. Dropping it stops chela
/// (never blocks); [`Startup::stop`] and [`Startup::stop_blocking`] also report how
/// chela's end was observed.
#[must_use = "dropping Startup stops chela"]
pub struct Startup {
    owner: Arc<Slot>,
    attempt: Arc<()>,
    info: TaskInfo,
    /// The canonical work folder (text only), for the changed-files list.
    root: Option<PathBuf>,
    /// What chela was started in and with, boxed to keep [`Refused`] small.
    launched: Box<Launched>,
}

struct Launched {
    /// The pinned directory chela was started in, kept for the folder comparison (#215).
    folder: crate::folder::Pinned,
    /// Set where the task's Safety can be changed while it runs (#559).
    changes: Option<Changes>,
    /// The kept chat the task carries on.
    continuing: Option<crate::journal::Continuation>,
}

struct Changes {
    relaunch: Arc<crate::safety::Relaunch>,
    model: String,
    bot: bool,
}

impl fmt::Debug for Startup {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Startup")
            .field("stop_requested", &self.owner.stop_requested())
            .finish_non_exhaustive()
    }
}

impl Startup {
    /// Identity of the pinned work folder, for native attachment classification.
    pub fn work_folder_identity(&self) -> Option<crate::folder::DirId> {
        self.launched.folder.id()
    }
    /// The canonical folder selected at prepare time, not a re-resolution of the settings path.
    pub fn canonical_work_folder(&self) -> Option<&std::path::Path> {
        self.root.as_deref()
    }

    pub fn child_observation(&self) -> ChildObservation {
        ChildObservation(self.owner.watched())
    }

    /// Sync, idempotent and runtime-independent. After it, `activate` refuses.
    pub fn request_stop(&self) {
        self.owner.stop();
    }

    /// Requests the stop, then waits up to [`lifecycle::STOP_DEADLINE`] for the OS owner.
    pub async fn stop(self) -> Teardown {
        self.owner.stop();
        lifecycle::observe(&self.owner.current(), lifecycle::STOP_DEADLINE).await
    }

    /// [`Startup::stop`] that blocks the calling OS thread instead: it needs no runtime
    /// progress. `TimedOut` means the caller's `timeout` passed first.
    pub fn stop_blocking(self, timeout: Duration) -> Teardown {
        self.owner.stop();
        match self.owner.current().wait_blocking(timeout) {
            Some(terminal) => lifecycle::teardown_of(terminal),
            None => Teardown::TimedOut,
        }
    }

    /// Requests stop and observes the startup owner up to an absolute deadline.
    pub fn stop_until(self, deadline: Instant) -> Teardown {
        self.owner.stop();
        lifecycle::observe_until(&self.owner.current(), deadline)
    }

    /// Stage three: moves the stop capability into a serving [`Running`]. Refused, with
    /// this `Startup` handed back, if `ready` came from another `prepare`, a stop was
    /// requested, or chela already ended. Must run inside a Tokio runtime.
    pub fn activate(self, ready: Ready) -> std::result::Result<Running, Refused> {
        if let Err(error) = self.check_ready(&ready.driver) {
            return Err(Refused::new(self, error));
        }
        // Every fallible step comes before the owner moves into the lifecycle handle.
        let token = match auth::new_token() {
            Ok(token) => token,
            Err(e) => return Err(Refused::new(self, e)),
        };
        let listener = match tokio::net::TcpListener::from_std(ready.listener) {
            Ok(listener) => listener,
            Err(e) => return Err(Refused::new(self, e)),
        };
        let port = ready.port;
        let handle = self.into_handle(ready.driver);
        let app = server::router(&handle, auth::Guard::new(token.clone(), port), ready.ui_dir);
        Ok(Running {
            url: format!("http://127.0.0.1:{port}/#t={token}"),
            port,
            serving: Serving::spawn(listener, app),
            driver: Driver(Some(handle)),
        })
    }

    fn check_ready(&self, ready: &ReadyDriver) -> Result<()> {
        if !Arc::ptr_eq(&self.attempt, &ready.attempt) {
            return Err(crate::error("readiness from another startup").into());
        }
        if self.owner.stop_requested() {
            return Err(crate::error("a stop was requested before activation").into());
        }
        if let State::Terminal(end) = self.owner.current().state() {
            let ended = lifecycle::teardown_of(end);
            return Err(crate::error(&format!("chela ended before activation: {ended}")).into());
        }
        Ok(())
    }

    /// Transfer the owner only after `check_ready` and fallible listener setup succeed.
    fn into_handle(self, ready: ReadyDriver) -> lifecycle::Handle {
        self.into_handle_with_files(ready, None)
    }

    fn into_handle_with_files(
        self,
        ready: ReadyDriver,
        files: Option<crate::prompt_file_protocol::TaskFiles>,
    ) -> lifecycle::Handle {
        let wire = Wire {
            owner: self.owner,
            events: ready.events,
            start: ready.start,
            input: ready.input,
            folder: self.launched.folder,
            approval_channel: ready.approval_channel,
            set_model: ready.set_model,
        };
        match self.launched.changes {
            Some(changes) => lifecycle::spawn_replaceable(
                wire,
                self.info,
                self.root,
                crate::safety::Replaceable {
                    relaunch: changes.relaunch,
                    model: changes.model,
                    session: ready.session,
                    bot: changes.bot,
                },
                self.launched.continuing,
                files,
            ),
            None => lifecycle::spawn_known(
                wire,
                self.info,
                self.root,
                ready.session,
                self.launched.continuing,
                files,
            ),
        }
    }
}

/// [`Startup::activate`] refused: the caller still owns the stop capability.
pub struct Refused {
    pub startup: Startup,
    pub error: Box<dyn std::error::Error + Send + Sync>,
}

impl Refused {
    fn new(startup: Startup, error: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> Self {
        let error = error.into();
        Self { startup, error }
    }
}

impl fmt::Debug for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Refused")
            .field("error", &self.error)
            .finish_non_exhaustive()
    }
}

/// Stage two: chela's handoff and readiness handshake. Holds the bound listener and the
/// streams, never a stop capability; dropping it closes the handoff and the listener.
pub struct Pending {
    listener: std::net::TcpListener,
    port: u16,
    ui_dir: Option<PathBuf>,
    driver: PendingDriver,
}

impl Pending {
    pub fn port(&self) -> u16 {
        self.port
    }

    /// Bounded by the startup timeout. On `Err`, the `Startup` holder stops chela.
    pub async fn ready(self) -> Result<Ready> {
        let driver = self.driver.ready().await?;
        Ok(Ready {
            listener: self.listener,
            port: self.port,
            ui_dir: self.ui_dir,
            driver,
        })
    }
}

/// A completed handshake, usable only by the matching [`Startup::activate`].
pub struct Ready {
    listener: std::net::TcpListener,
    port: u16,
    ui_dir: Option<PathBuf>,
    driver: ReadyDriver,
}

struct PendingDriver {
    attempt: Arc<()>,
    handshake: wire::Handshake,
    /// Where chela writes its session id; removed once read.
    id_file: Option<crate::safety::IdFile>,
    /// The id chela was started with to carry a conversation on.
    continued: Option<crate::safety::SessionId>,
}

impl PendingDriver {
    async fn ready(self) -> Result<ReadyDriver> {
        let approval_channel = self.handshake.channel != wire::Channel::Off;
        let set_model = self.handshake.set_model;
        let (events, start, input) = self.handshake.run().await?;
        Ok(ReadyDriver {
            session: self
                .id_file
                .and_then(crate::safety::IdFile::read)
                .or(self.continued),
            approval_channel,
            set_model,
            attempt: self.attempt,
            events,
            start,
            input,
        })
    }
}

struct ReadyDriver {
    attempt: Arc<()>,
    session: Option<crate::safety::SessionId>,
    approval_channel: bool,
    set_model: Option<bool>,
    events: wire::Events,
    start: serde_json::Value,
    input: wire::Input,
}

impl fmt::Debug for Ready {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ready")
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

#[cfg(all(test, unix))]
mod shared_tests;

#[cfg(all(test, target_os = "linux"))]
mod owner_proof;

// macOS: the one platform where the level can be chosen and the fake chela (sh) runs.
#[cfg(all(test, target_os = "macos"))]
mod safety_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_observation_survives_a_canceled_wait_and_a_late_reap() {
        use crate::child_owner::{Policy, State, Terminal, pair};
        use std::os::unix::process::ExitStatusExt;

        let (owner, supervisor) = pair(Policy::default()).unwrap();
        let child = ChildObservation(Watched::of(owner.observer()));
        assert!(matches!(
            child.observe_until(Instant::now()),
            Teardown::TimedOut
        ));
        {
            let canceled = child.terminal();
            tokio::pin!(canceled);
            assert!(futures_util::poll!(&mut canceled).is_pending());
        }
        assert_eq!(supervisor.selected_stop(), None);
        let (pending, started) = tokio::sync::oneshot::channel();
        let waiter = tokio::spawn({
            let child = child.clone();
            async move {
                let terminal = child.terminal();
                tokio::pin!(terminal);
                let mut pending = Some(pending);
                std::future::poll_fn(|cx| {
                    let result = terminal.as_mut().poll(cx);
                    if result.is_pending()
                        && let Some(pending) = pending.take()
                    {
                        let _ = pending.send(());
                    }
                    result
                })
                .await
            }
        });
        tokio::time::timeout(Duration::from_secs(2), started)
            .await
            .unwrap()
            .unwrap();
        assert!(supervisor.publish(State::Terminal(Terminal::Exited {
            status: std::process::ExitStatus::from_raw(0),
            stop: None,
            recovered: false,
        })));
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(2), waiter).await.unwrap().unwrap(),
            Teardown::Exited(status) if status.success()
        ));
        assert!(child.confirmed_gone());
    }

    /// R1 I1: `wait()` consumes the finished serve task; `shutdown()` must not poll it again
    /// (tokio panics: "JoinHandle polled after completion"). A `timeout(wait())` would drop
    /// the future before completion and miss this, so the task is already done here.
    #[tokio::test]
    async fn wait_then_shutdown_no_panic() {
        let mut running = Running {
            url: String::new(),
            port: 0,
            serving: Serving::new(tokio::spawn(async { Ok(()) })),
            driver: Driver(None),
        };
        let err = running.wait().await.unwrap_err().to_string();
        assert!(err.contains("stopped unexpectedly"), "{err}");
        running.shutdown().await;
    }

    /// A server error stays visible to `wait`; a bridge that never owned chela says so.
    #[tokio::test]
    async fn server_error_survives_and_no_child_is_not_spawned() {
        let mut running = Running {
            url: String::new(),
            port: 0,
            serving: Serving::new(tokio::spawn(async {
                Err(std::io::Error::other("accept failed"))
            })),
            driver: Driver(None),
        };
        let err = running.wait().await.unwrap_err().to_string();
        assert!(err.contains("accept failed"), "{err}");
        assert_eq!(running.stop().await, Teardown::NotSpawned);
    }

    /// chela ending between readiness and activation is refused with its observed end. The
    /// test waits for the owner's own terminal record (the event `activate` reads), bounded
    /// and failing loudly, never a fixed delay. A real private child does the handshake,
    /// then exits 3; `cancelled_startup_stops_chela` keeps the independent real-reap check.
    /// The "never serves" check reads a connection queued on the prepared listener, so
    /// reusing its port cannot affect the result (#310).
    #[cfg(unix)]
    #[tokio::test]
    async fn activation_refuses_an_ended_chela_and_keeps_its_status() {
        use crate::child_owner::Terminal;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("ended-chela");
        let body = concat!(
            "#!/bin/sh\nread -r init; read -r probe\n",
            r#"echo '{"type":"process_start","seq":0,"version":"1.50.0"}'"#,
            "\n",
            r#"echo '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'"#,
            "\nexit 3\n",
        );
        crate::test_script::write_script(&script, body);
        let config = || Config {
            chela: script.clone(),
            cwd: dir.path().to_owned(),
            model: "m1".into(),
            port: 0,
            ui_dir: None,
            launch_env: None,
        };
        let (startup, pending) = prepare(config()).unwrap();
        let port = pending.port();
        let ready = pending.ready().await.unwrap();
        let published = startup.owner.current();
        let end = tokio::time::timeout(Duration::from_secs(10), published.terminal())
            .await
            .expect("the owner published chela's end within 10 s");
        assert!(
            matches!(end, Terminal::Exited { status, stop: None, .. } if status.code() == Some(3)),
            "{end:?}"
        );
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // Queued in this listener's own backlog: it cannot reach another test's listener on a
        // reused port, unlike a fresh connect after the refusal released the port (#310).
        let mut probe = tokio::time::timeout(
            Duration::from_secs(10),
            tokio::net::TcpStream::connect(("127.0.0.1", port)),
        )
        .await
        .expect("probe connected within 10 s")
        .expect("the prepared listener accepts into its backlog");
        let request =
            format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        probe.write_all(request.as_bytes()).await.unwrap();
        let refused = startup.activate(ready).unwrap_err();
        let error = refused.error.to_string();
        assert!(error.contains("ended before activation"), "{error}");
        assert!(error.contains("exit status: 3"), "{error}");
        let mut buf = [0u8; 64];
        let read = tokio::time::timeout(Duration::from_secs(10), probe.read(&mut buf))
            .await
            .expect(
                "refused activation neither closed nor served the queued connection within 10 s",
            );
        assert!(
            matches!(&read, Ok(0))
                || matches!(&read, Err(e) if matches!(
                    e.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                )),
            "a refused activation never serves: {read:?}"
        );
        assert!(matches!(refused.startup.stop().await, Teardown::Exited(_)));
    }

    /// The blocking stop reads a server task that already ended without any runtime, and a
    /// bridge that never owned chela says so; a running task reads as still running.
    #[test]
    fn blocking_stop_reads_an_ended_server_task_off_the_runtime() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let failed = rt.spawn(async { Err::<(), _>(std::io::Error::other("accept failed")) });
        let mut idle = rt.spawn(std::future::pending::<std::io::Result<()>>());
        rt.block_on(async {
            while !failed.is_finished() {
                tokio::task::yield_now().await;
            }
        });
        let mut probe = rt.spawn(async { Err::<(), _>(std::io::Error::other("probe")) });
        rt.block_on(async {
            while !probe.is_finished() {
                tokio::task::yield_now().await;
            }
        });
        let read = lifecycle::finished(&mut probe);
        assert!(
            matches!(&read, Some(Ok(Err(e))) if e.to_string() == "probe"),
            "{read:?}"
        );
        assert!(lifecycle::finished(&mut idle).is_none(), "still running");
        let running = Running {
            url: String::new(),
            port: 0,
            serving: Serving::new(failed),
            driver: Driver(None),
        };
        assert_eq!(
            running.stop_blocking(Duration::from_millis(10)),
            Teardown::NotSpawned
        );
    }

    #[cfg(unix)]
    #[test]
    fn running_stop_carries_the_deadline_across_server_failure_reporting() {
        check_running_stop_deadline(false);
    }

    #[cfg(unix)]
    #[test]
    fn running_stop_rejects_a_late_outcome_published_during_reporting() {
        check_running_stop_deadline(true);
    }

    #[cfg(unix)]
    fn check_running_stop_deadline(publish_during_warning: bool) {
        use crate::child_owner::{Policy, Terminal, pair};
        use std::{
            os::unix::process::ExitStatusExt,
            process::ExitStatus,
            sync::{
                Mutex,
                atomic::{AtomicBool, Ordering},
                mpsc,
            },
            thread,
        };
        use tracing_subscriber::{Layer, Registry, layer::SubscriberExt};

        struct WarningDelay {
            deadline: Instant,
            ran: Arc<AtomicBool>,
            publish: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
            driver: (tokio::runtime::Runtime, tokio::task::AbortHandle),
            child: crate::child_owner::Observer,
        }

        impl Layer<Registry> for WarningDelay {
            fn on_event(
                &self,
                _: &tracing::Event<'_>,
                _: tracing_subscriber::layer::Context<'_, Registry>,
            ) {
                self.driver.0.block_on(tokio::task::yield_now());
                // chela was asked to end; its driver stays to close it.
                assert!(self.child.claim_command().is_none());
                assert!(!self.driver.1.is_finished());
                thread::sleep(
                    self.deadline.saturating_duration_since(Instant::now())
                        + Duration::from_millis(1),
                );
                if let Some((release, published)) = self.publish.lock().unwrap().take() {
                    release.send(()).unwrap();
                    published.recv_timeout(Duration::from_secs(2)).unwrap();
                }
                self.ran.store(true, Ordering::Relaxed);
            }
        }

        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let failed =
            runtime.spawn(async { Err::<(), _>(std::io::Error::other("fixture server failure")) });
        runtime.block_on(async {
            while !failed.is_finished() {
                tokio::task::yield_now().await;
            }
        });
        let (owner, supervisor) = pair(Policy::default()).unwrap();
        assert!(supervisor.publish(State::Running { stop: None }));
        let observed = owner.observer();
        let task = runtime.spawn(std::future::pending());
        let driver_abort = task.abort_handle();
        let driver = lifecycle::Handle::with_test_owner(owner, task);
        let running = Running {
            url: String::new(),
            port: 0,
            serving: Serving::new(failed),
            driver: Driver(Some(driver)),
        };
        let (release, gate) = mpsc::channel();
        let (did_publish, published) = mpsc::channel();
        let publisher = thread::spawn(move || {
            let _ = gate.recv_timeout(Duration::from_secs(2));
            assert!(supervisor.publish(State::Terminal(Terminal::Exited {
                status: ExitStatus::from_raw(9),
                stop: None,
                recovered: false,
            })));
            let _ = did_publish.send(());
        });

        let deadline = Instant::now() + Duration::from_millis(200);
        let delayed = Arc::new(AtomicBool::new(false));
        let subscriber = Registry::default().with(WarningDelay {
            deadline,
            ran: delayed.clone(),
            publish: Mutex::new(publish_during_warning.then(|| (release.clone(), published))),
            driver: (runtime, driver_abort),
            child: observed.clone(),
        });
        let result = tracing::subscriber::with_default(subscriber, || running.stop_until(deadline));
        let _ = release.send(());
        publisher.join().unwrap();
        assert!(delayed.load(Ordering::Relaxed), "the server diagnostic ran");
        assert_eq!(result, Teardown::TimedOut);
        assert!(
            !observed.waited_with_budget(),
            "the diagnostic exhausted the deadline before observation"
        );
        assert!(matches!(
            observed.state(),
            State::Terminal(Terminal::Exited { .. })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn running_stop_observes_a_pending_owner_within_the_absolute_deadline() {
        use crate::child_owner::{Policy, Terminal, pair};
        use std::{os::unix::process::ExitStatusExt, process::ExitStatus, thread};

        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let (owner, supervisor) = pair(Policy::default()).unwrap();
        assert!(supervisor.publish(State::Running { stop: None }));
        let pending = owner.observer().notify_at_first_wait();
        let driver =
            lifecycle::Handle::with_test_owner(owner, runtime.spawn(std::future::pending()));
        let running = Running {
            url: String::new(),
            port: 0,
            serving: Serving::new(runtime.spawn(std::future::pending())),
            driver: Driver(Some(driver)),
        };
        let status = ExitStatus::from_raw(0);
        let publisher = thread::spawn(move || {
            pending
                .recv_timeout(Duration::from_secs(2))
                .expect("public stop must observe a pending owner while time remains");
            assert!(supervisor.publish(State::Terminal(Terminal::Exited {
                status,
                stop: None,
                recovered: false,
            })));
        });

        let stopped = running.stop_until(Instant::now() + Duration::from_secs(3));
        let publication = publisher.join();
        assert_eq!(
            stopped,
            Teardown::Exited(status),
            "public stop returned before observing its owner"
        );
        publication.unwrap();
    }

    /// The actual blocking stop warns for a server task that already failed (I/O error) or
    /// panicked, and stays silent for one still running, which it only cancels; each stop
    /// still returns its own typed outcome.
    #[test]
    fn blocking_stop_warns_for_an_ended_server_task_only() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let failed =
            rt.spawn(async { Err::<(), _>(std::io::Error::other("synthetic accept failure")) });
        let panicked: JoinHandle<std::io::Result<()>> =
            rt.spawn(async { panic!("synthetic serve panic") });
        let idle = rt.spawn(std::future::pending::<std::io::Result<()>>());
        rt.block_on(async {
            for _ in 0..1000 {
                if failed.is_finished() && panicked.is_finished() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        });
        assert!(failed.is_finished() && panicked.is_finished());
        let stop = |serve| {
            let running = Running {
                url: String::new(),
                port: 0,
                serving: Serving::new(serve),
                driver: Driver(None),
            };
            lifecycle::warnings::during(|| running.stop_blocking(Duration::from_millis(10)))
        };
        let (teardown, warned) = stop(failed);
        assert_eq!(teardown, Teardown::NotSpawned);
        assert_eq!(
            warned,
            ["the bridge server failed: synthetic accept failure"]
        );
        let (teardown, warned) = stop(panicked);
        assert_eq!(teardown, Teardown::NotSpawned);
        assert_eq!(warned.len(), 1, "{warned:?}");
        assert!(
            warned[0].starts_with("the bridge server task panicked: ")
                && warned[0].contains("synthetic serve panic"),
            "{warned:?}"
        );
        let (teardown, warned) = stop(idle);
        assert_eq!(teardown, Teardown::NotSpawned);
        assert!(
            warned.is_empty(),
            "a running server is only cancelled: {warned:?}"
        );
    }

    #[tokio::test]
    async fn second_wait_is_ok_after_the_first_consumed_the_task() {
        let mut running = Running {
            url: String::new(),
            port: 0,
            serving: Serving::new(tokio::spawn(async { Ok(()) })),
            driver: Driver(None),
        };
        assert!(running.wait().await.is_err());
        running.wait().await.unwrap();
    }

    /// An unexpected clean end and a panic are errors; only a cancellation is `Ok`.
    #[tokio::test]
    async fn wait_reports_unexpected_clean_end_and_panic() {
        let mut clean = Serving::new(tokio::spawn(async { Ok(()) }));
        let err = clean.wait().await.unwrap_err().to_string();
        assert_eq!(err, "the bridge server stopped unexpectedly");
        let mut panicked = Serving::new(tokio::spawn(async { panic!("synthetic serve panic") }));
        let err = panicked.wait().await.unwrap_err().to_string();
        assert!(err.contains("panic"), "{err}");
        let task = tokio::spawn(std::future::pending::<std::io::Result<()>>());
        task.abort();
        let mut cancelled = Serving::new(task);
        cancelled.wait().await.unwrap();
    }

    /// Runs `stop` against a task on a current-thread runtime and returns the outcome and the
    /// warnings it logged.
    fn stop_async(
        rt: &tokio::runtime::Runtime,
        serve: JoinHandle<std::io::Result<()>>,
    ) -> (Teardown, Vec<String>) {
        lifecycle::warnings::during(|| {
            rt.block_on(
                Running {
                    url: String::new(),
                    port: 0,
                    serving: Serving::new(serve),
                    driver: Driver(None),
                }
                .stop(),
            )
        })
    }

    /// The async stop, called once on a live `Running`, warns once for a server task that
    /// already ended on its own (clean return, I/O error, panic) and stays silent for a
    /// running one, which it only cancels.
    #[test]
    fn async_stop_warns_once_per_ended_server_task() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let clean = rt.spawn(async { Ok(()) });
        let failed =
            rt.spawn(async { Err::<(), _>(std::io::Error::other("synthetic accept failure")) });
        let panicked: JoinHandle<std::io::Result<()>> =
            rt.spawn(async { panic!("synthetic serve panic") });
        let idle = rt.spawn(std::future::pending::<std::io::Result<()>>());
        rt.block_on(async {
            for _ in 0..1000 {
                if clean.is_finished() && failed.is_finished() && panicked.is_finished() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        });
        assert!(clean.is_finished() && failed.is_finished() && panicked.is_finished());
        let (teardown, warned) = stop_async(&rt, clean);
        assert_eq!(teardown, Teardown::NotSpawned);
        assert_eq!(warned, ["the bridge server stopped unexpectedly"]);
        let (teardown, warned) = stop_async(&rt, failed);
        assert_eq!(teardown, Teardown::NotSpawned);
        assert_eq!(
            warned,
            ["the bridge server failed: synthetic accept failure"]
        );
        let (teardown, warned) = stop_async(&rt, panicked);
        assert_eq!(teardown, Teardown::NotSpawned);
        assert_eq!(warned.len(), 1, "{warned:?}");
        assert!(
            warned[0].starts_with("the bridge server task panicked: ")
                && warned[0].contains("synthetic serve panic"),
            "{warned:?}"
        );
        let (teardown, warned) = stop_async(&rt, idle);
        assert_eq!(teardown, Teardown::NotSpawned);
        assert!(warned.is_empty(), "{warned:?}");
    }

    /// A second stop on an already-ended task has nothing left to report.
    #[test]
    fn serving_stop_is_idempotent() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let failed =
            rt.spawn(async { Err::<(), _>(std::io::Error::other("synthetic accept failure")) });
        rt.block_on(async {
            for _ in 0..1000 {
                if failed.is_finished() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        });
        assert!(failed.is_finished());
        let mut serving = Serving::new(failed);
        let ((), warned) = lifecycle::warnings::during(|| {
            rt.block_on(async {
                serving.stop().await;
                serving.stop().await;
            })
        });
        assert_eq!(
            warned,
            ["the bridge server failed: synthetic accept failure"]
        );
    }

    /// The blocking stop also warns for a server task that returned cleanly on its own.
    #[test]
    fn blocking_stop_warns_for_a_clean_end() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let clean = rt.spawn(async { Ok::<(), std::io::Error>(()) });
        rt.block_on(async {
            for _ in 0..1000 {
                if clean.is_finished() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        });
        assert!(clean.is_finished());
        let running = Running {
            url: String::new(),
            port: 0,
            serving: Serving::new(clean),
            driver: Driver(None),
        };
        let (teardown, warned) =
            lifecycle::warnings::during(|| running.stop_blocking(Duration::from_millis(10)));
        assert_eq!(teardown, Teardown::NotSpawned);
        assert_eq!(warned, ["the bridge server stopped unexpectedly"]);
    }

    /// A current-thread runtime plus a serve task that has already ended with `body`.
    fn ended_task(
        body: impl std::future::Future<Output = std::io::Result<()>> + Send + 'static,
    ) -> (tokio::runtime::Runtime, JoinHandle<std::io::Result<()>>) {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let task = rt.spawn(body);
        rt.block_on(async {
            for _ in 0..1000 {
                if task.is_finished() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        });
        assert!(task.is_finished());
        (rt, task)
    }

    #[test]
    fn drop_reports_an_ended_server_task_once() {
        let (_rt, clean) = ended_task(async { Ok(()) });
        let (_, warned) = lifecycle::warnings::during(|| drop(Serving::new(clean)));
        assert_eq!(warned, ["the bridge server stopped unexpectedly"]);

        let (_rt, failed) = ended_task(async { Err(std::io::Error::other("x")) });
        let (_, warned) = lifecycle::warnings::during(|| drop(Serving::new(failed)));
        assert_eq!(warned, ["the bridge server failed: x"]);

        let (_rt, panicked) = ended_task(async { panic!("synthetic serve panic") });
        let (_, warned) = lifecycle::warnings::during(|| drop(Serving::new(panicked)));
        assert_eq!(warned.len(), 1, "{warned:?}");
        assert!(
            warned[0].starts_with("the bridge server task panicked: "),
            "{warned:?}"
        );
    }

    #[test]
    fn drop_through_running_reports_an_ended_server_task_once() {
        let (_rt, clean) = ended_task(async { Ok(()) });
        let running = Running {
            url: String::new(),
            port: 0,
            serving: Serving::new(clean),
            driver: Driver(None),
        };
        let (_, warned) = lifecycle::warnings::during(|| drop(running));
        assert_eq!(warned, ["the bridge server stopped unexpectedly"]);
    }

    /// Drives a current-thread runtime until a task aborted on it has been torn down.
    fn settle(rt: &tokio::runtime::Runtime, task: &tokio::task::AbortHandle) {
        rt.block_on(async {
            for _ in 0..1000 {
                if task.is_finished() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        });
    }

    #[test]
    fn drop_of_a_running_server_task_is_silent_and_aborts_it() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let idle = rt.spawn(std::future::pending::<std::io::Result<()>>());
        let handle = idle.abort_handle();
        let (_, warned) = lifecycle::warnings::during(|| drop(Serving::new(idle)));
        assert!(warned.is_empty(), "{warned:?}");
        settle(&rt, &handle);
        assert!(
            handle.is_finished(),
            "drop must cancel a running server task"
        );
    }

    #[test]
    fn drop_after_the_runtime_is_gone_is_silent() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let idle = rt.spawn(std::future::pending::<std::io::Result<()>>());
        drop(rt); // the task is now finished-with-Cancelled
        let (_, warned) = lifecycle::warnings::during(|| drop(Serving::new(idle)));
        assert!(
            warned.is_empty(),
            "a cancellation is never reported: {warned:?}"
        );
    }

    #[test]
    fn drop_after_wait_or_async_stop_does_not_report_again() {
        let (rt, clean) = ended_task(async { Ok(()) });
        let (_, warned) = lifecycle::warnings::during(|| {
            let mut serving = Serving::new(clean);
            assert!(rt.block_on(serving.wait()).is_err());
            drop(serving);
        });
        assert!(warned.is_empty(), "wait returns it as an error: {warned:?}");

        let (rt, failed) = ended_task(async { Err(std::io::Error::other("x")) });
        let (_, warned) = lifecycle::warnings::during(|| {
            let mut serving = Serving::new(failed);
            rt.block_on(serving.stop());
            drop(serving);
        });
        assert_eq!(warned, ["the bridge server failed: x"]);
    }

    #[test]
    fn blocking_stop_reports_a_natural_end_seen_before_abort() {
        let (_rt, failed) = ended_task(async { Err(std::io::Error::other("x")) });
        let (_, warned) = lifecycle::warnings::during(|| {
            let mut serving = Serving::new(failed);
            serving.stop_blocking();
        });
        assert_eq!(warned, ["the bridge server failed: x"]);
    }

    #[test]
    fn blocking_stop_is_idempotent() {
        let (_rt, clean) = ended_task(async { Ok(()) });
        let (_, warned) = lifecycle::warnings::during(|| {
            let mut serving = Serving::new(clean);
            serving.stop_blocking();
            serving.stop_blocking();
            drop(serving);
        });
        assert_eq!(warned, ["the bridge server stopped unexpectedly"]);

        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let idle = rt.spawn(std::future::pending::<std::io::Result<()>>());
        let handle = idle.abort_handle();
        let (_, warned) = lifecycle::warnings::during(|| {
            let mut serving = Serving::new(idle);
            serving.stop_blocking();
            serving.stop_blocking();
            drop(serving);
        });
        assert!(warned.is_empty(), "{warned:?}");
        settle(&rt, &handle);
        assert!(
            handle.is_finished(),
            "stop_blocking must cancel a running server task"
        );
    }

    #[test]
    fn release_outside_a_runtime_does_not_panic() {
        let (_rt, clean) = ended_task(async { Ok(()) });
        let serving = Serving::new(clean);
        let warned = std::thread::spawn(move || lifecycle::warnings::during(|| drop(serving)).1)
            .join()
            .unwrap();
        assert_eq!(warned, ["the bridge server stopped unexpectedly"]);
    }
}
