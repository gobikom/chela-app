//! The bridge as a library: the startup sequence both `chela-bridge` (CLI) and the desktop
//! app run. A caller can only reach 127.0.0.1 (invariant (i) of plan
//! chela-app-p3-tauri-shell); the guard, token and router are the CLI's own.
use crate::{Result, auth, lifecycle, server, wire};
pub use lifecycle::Teardown;
use std::{fmt, path::PathBuf};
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
/// Any failure after chela is spawned stops chela before returning.
pub async fn start(config: Config) -> Result<Running> {
    let listener = server::bind("127.0.0.1", config.port)?; // before anything is spawned
    let port = listener.local_addr()?.port();
    let wire = wire::start(&config.chela, &config.cwd, &config.model).await?;
    let handle = lifecycle::spawn(wire);
    match serve(&handle, listener, port, config.ui_dir) {
        Ok((url, serve)) => Ok(Running {
            url,
            port,
            serve: Some(serve),
            handle: Some(handle),
        }),
        // Kills chela on every failure path; an unconfirmed end stays in the error.
        Err(e) => match handle.shutdown().await.into_result() {
            Ok(()) => Err(e),
            Err(teardown) => Err(crate::error(&format!("{e}; {teardown}")).into()),
        },
    }
}

type Serving = (String, JoinHandle<std::io::Result<()>>);

fn serve(
    handle: &lifecycle::Handle,
    listener: std::net::TcpListener,
    port: u16,
    ui_dir: Option<PathBuf>,
) -> Result<Serving> {
    let token = auth::new_token()?;
    let app = server::router(handle, auth::Guard::new(token.clone(), port), ui_dir);
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let serve = tokio::spawn(async move { axum::serve(listener, app).await });
    Ok((format!("http://127.0.0.1:{port}/#t={token}"), serve))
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
