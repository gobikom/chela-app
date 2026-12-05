//! The bridge as a library: the startup sequence both `chela-bridge` (CLI) and the desktop
//! app run. A caller can only reach 127.0.0.1 (invariant (i) of plan
//! chela-app-p3-tauri-shell); the guard, token and router are the CLI's own.
use crate::{
    Result, auth,
    child_owner::{Owner, State},
    lifecycle, server,
    wire::{self, Wire},
};
pub use lifecycle::Teardown;
use std::{fmt, path::PathBuf, sync::Arc, time::Duration};
use tokio::task::JoinHandle;

pub struct Config {
    pub chela: PathBuf,
    pub cwd: PathBuf,
    pub model: String,
    /// 0 picks an ephemeral port (the desktop always does).
    pub port: u16,
    pub ui_dir: Option<PathBuf>,
}

/// A running bridge. Call [`Running::stop`] (or [`Running::shutdown`]) to stop it: that
/// kills chela. Dropping it without either also stops both (never blocks: chela's owner is
/// an OS thread); `stop` additionally returns how chela's end was observed.
///
/// Invariant: a `Running` owns the serve task and the chela child exactly once. The fields
/// are `Option` so `wait`/`shutdown` can consume them and `Drop` can take what is left.
#[must_use = "dropping Running stops the bridge"]
pub struct Running {
    url: String,
    port: u16,
    serve: Option<JoinHandle<std::io::Result<()>>>,
    handle: Option<lifecycle::Handle>,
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

    /// Resolves when the server task ends: an error if it failed, `Ok` if it was stopped.
    /// The finished task is consumed, so a later `wait` returns `Ok` and `shutdown` never
    /// awaits it again.
    pub async fn wait(&mut self) -> Result<()> {
        let Some(serve) = self.serve.as_mut() else {
            return Ok(());
        };
        let joined = serve.await;
        self.serve = None; // completed: never poll it again, whatever the outcome
        match joined {
            Ok(served) => Ok(served?),
            Err(e) if e.is_cancelled() => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// Requests chela's stop and closes controller sockets first, then stops the server and
    /// waits for the OS owner to observe chela's exit. Only `Exited` means it is gone.
    pub async fn stop(mut self) -> Teardown {
        if let Some(handle) = &self.handle {
            handle.abort();
        }
        if let Some(serve) = self.serve.take() {
            serve.abort();
            if let Err(e) = serve.await
                && e.is_panic()
            {
                tracing::warn!("the bridge server task panicked: {e}");
            }
        }
        match self.handle.take() {
            Some(handle) => handle.shutdown().await,
            None => Teardown::NotSpawned,
        }
    }

    /// [`Running::stop`] that logs, rather than returns, an unconfirmed end.
    pub async fn shutdown(self) {
        self.stop().await.report();
    }
}

/// Never blocking (no `block_on`, no await): aborting the serve task drops the listener, and
/// `Handle::abort` asks chela's owner thread to kill it, whatever the runtime's state.
impl Drop for Running {
    fn drop(&mut self) {
        if let Some(serve) = self.serve.take() {
            serve.abort();
        }
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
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
    let (owner, handshake) = wire::prepare(
        &config.chela,
        &config.cwd,
        &config.model,
        wire::WRITE_TIMEOUT,
    )?;
    let attempt = Arc::new(());
    let pending = Pending {
        attempt: attempt.clone(),
        listener,
        port,
        ui_dir: config.ui_dir,
        handshake,
    };
    Ok((Startup { owner, attempt }, pending))
}

/// The stop capability for one prepared start. Not `Clone`. Dropping it stops chela
/// (never blocks); [`Startup::stop`] and [`Startup::stop_blocking`] also report how
/// chela's end was observed.
#[must_use = "dropping Startup stops chela"]
pub struct Startup {
    owner: Owner,
    attempt: Arc<()>,
}

impl fmt::Debug for Startup {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Startup")
            .field("stop_requested", &self.owner.stop_requested())
            .finish_non_exhaustive()
    }
}

impl Startup {
    /// Sync, idempotent and runtime-independent. After it, `activate` refuses.
    pub fn request_stop(&self) {
        self.owner.stop();
    }

    /// Requests the stop, then waits up to [`lifecycle::STOP_DEADLINE`] for the OS owner.
    pub async fn stop(self) -> Teardown {
        self.owner.stop();
        lifecycle::observe(&self.owner.observer(), lifecycle::STOP_DEADLINE).await
    }

    /// [`Startup::stop`] that blocks the calling OS thread instead: it needs no runtime
    /// progress. `TimedOut` means the caller's `timeout` passed first.
    pub fn stop_blocking(self, timeout: Duration) -> Teardown {
        match self.owner.stop_and_wait(timeout) {
            Some(terminal) => lifecycle::teardown_of(terminal),
            None => Teardown::TimedOut,
        }
    }

    /// Stage three: moves the stop capability into a serving [`Running`]. Refused, with
    /// this `Startup` handed back, if `ready` came from another `prepare`, a stop was
    /// requested, or chela already ended. Must run inside a Tokio runtime.
    pub fn activate(self, ready: Ready) -> std::result::Result<Running, Refused> {
        if !Arc::ptr_eq(&self.attempt, &ready.attempt) {
            return Err(self.refuse("readiness from another startup"));
        }
        if self.owner.stop_requested() {
            return Err(self.refuse("a stop was requested before activation"));
        }
        if let State::Terminal(end) = self.owner.observer().state() {
            let ended = lifecycle::teardown_of(end);
            return Err(self.refuse(&format!("chela ended before activation: {ended}")));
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
        let handle = lifecycle::spawn(Wire {
            owner: self.owner,
            events: ready.events,
            start: ready.start,
            input: ready.input,
        });
        let app = server::router(&handle, auth::Guard::new(token.clone(), port), ready.ui_dir);
        let serve = tokio::spawn(async move { axum::serve(listener, app).await });
        Ok(Running {
            url: format!("http://127.0.0.1:{port}/#t={token}"),
            port,
            serve: Some(serve),
            handle: Some(handle),
        })
    }

    fn refuse(self, why: &str) -> Refused {
        Refused::new(self, crate::error(why))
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
    attempt: Arc<()>,
    listener: std::net::TcpListener,
    port: u16,
    ui_dir: Option<PathBuf>,
    handshake: wire::Handshake,
}

impl Pending {
    pub fn port(&self) -> u16 {
        self.port
    }

    /// Bounded by the startup timeout. On `Err`, the `Startup` holder stops chela.
    pub async fn ready(self) -> Result<Ready> {
        let (events, start, input) = self.handshake.run().await?;
        Ok(Ready {
            attempt: self.attempt,
            listener: self.listener,
            port: self.port,
            ui_dir: self.ui_dir,
            events,
            start,
            input,
        })
    }
}

/// A completed handshake, usable only by the matching [`Startup::activate`].
pub struct Ready {
    attempt: Arc<()>,
    listener: std::net::TcpListener,
    port: u16,
    ui_dir: Option<PathBuf>,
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

#[cfg(test)]
mod tests {
    use super::*;

    /// R1 I1: `wait()` consumes the finished serve task; `shutdown()` must not poll it again
    /// (tokio panics: "JoinHandle polled after completion"). A `timeout(wait())` would drop
    /// the future before completion and miss this, so the task is already done here.
    #[tokio::test]
    async fn wait_then_shutdown_no_panic() {
        let mut running = Running {
            url: String::new(),
            port: 0,
            serve: Some(tokio::spawn(async { Ok(()) })),
            handle: None,
        };
        running.wait().await.unwrap();
        running.shutdown().await;
    }

    /// A server error stays visible to `wait`; a bridge that never owned chela says so.
    #[tokio::test]
    async fn server_error_survives_and_no_child_is_not_spawned() {
        let mut running = Running {
            url: String::new(),
            port: 0,
            serve: Some(tokio::spawn(async {
                Err(std::io::Error::other("accept failed"))
            })),
            handle: None,
        };
        let err = running.wait().await.unwrap_err().to_string();
        assert!(err.contains("accept failed"), "{err}");
        assert_eq!(running.stop().await, Teardown::NotSpawned);
    }

    #[tokio::test]
    async fn wait_twice_ok() {
        let mut running = Running {
            url: String::new(),
            port: 0,
            serve: Some(tokio::spawn(async { Ok(()) })),
            handle: None,
        };
        running.wait().await.unwrap();
        running.wait().await.unwrap();
    }
}
