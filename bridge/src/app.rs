//! The bridge as a library: the startup sequence both `chela-bridge` (CLI) and the desktop
//! app run. A caller can only reach 127.0.0.1 (invariant (i) of plan
//! chela-app-p3-tauri-shell); the guard, token and router are the CLI's own.
use crate::{Result, auth, lifecycle, server, wire};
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

/// A running bridge. Explicit shutdown confirms child reaping; drop only requests it.
/// `Option` lets `wait` and `shutdown` consume the tasks without double polling.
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

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum ShutdownError {
    #[error(transparent)]
    Child(#[from] lifecycle::CleanupError),
    #[error(transparent)]
    Server(#[from] ServerShutdownError),
    #[error("{child}; {server}")]
    Both {
        child: lifecycle::CleanupError,
        server: ServerShutdownError,
    },
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum ServerShutdownError {
    #[error("bridge server task failed during shutdown")]
    Failed,
    #[error("bridge cleanup unconfirmed: server shutdown timed out")]
    Timeout,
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

    /// Confirm server task completion and OS child exit, waiting up to three seconds
    /// for both concurrently. Report either failure without masking the other.
    pub async fn shutdown(mut self) -> std::result::Result<(), ShutdownError> {
        if let Some(serve) = &self.serve {
            serve.abort();
        }
        let handle = self.handle.take();
        let (child, server) = tokio::join!(
            async {
                match handle {
                    Some(handle) => handle.shutdown().await.map(|_| ()),
                    None => Ok(()), // only used by server-only test fixtures
                }
            },
            tokio::time::timeout(lifecycle::REAP_WAIT, self.wait())
        );
        let server = match server {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(ServerShutdownError::Failed),
            Err(_) => Err(ServerShutdownError::Timeout),
        };
        match (child, server) {
            (Ok(()), Ok(())) => Ok(()),
            (Err(child), Ok(())) => Err(child.into()),
            (Ok(()), Err(server)) => Err(server.into()),
            (Err(child), Err(server)) => Err(ShutdownError::Both { child, server }),
        }
    }
}

/// Best effort and never blocking: abort the server and request child cleanup without
/// waiting for the supervisor to observe OS exit.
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
        Err(e) => {
            if let Err(cleanup) = handle.shutdown().await {
                return Err(crate::error(&format!("{e}; {cleanup}")).into());
            }
            Err(e)
        }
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
        running.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn shutdown_reports_server_panic() {
        let (started, ready) = tokio::sync::oneshot::channel();
        let serve = tokio::spawn(async move {
            started.send(()).unwrap();
            panic!("synthetic server failure");
        });
        ready.await.unwrap();
        let running = Running {
            url: String::new(),
            port: 0,
            serve: Some(serve),
            handle: None,
        };
        assert_eq!(
            running.shutdown().await,
            Err(ShutdownError::Server(ServerShutdownError::Failed))
        );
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
