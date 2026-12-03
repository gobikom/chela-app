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

/// A running bridge. Call [`Running::shutdown`] to stop it: that kills chela.
pub struct Running {
    url: String,
    port: u16,
    serve: JoinHandle<std::io::Result<()>>,
    handle: lifecycle::Handle,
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
    pub async fn wait(&mut self) -> Result<()> {
        match (&mut self.serve).await {
            Ok(served) => Ok(served?),
            Err(e) if e.is_cancelled() => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// Stops the server, then chela. Returns once chela's `Child` has been dropped (killed).
    pub async fn shutdown(self) {
        self.serve.abort();
        let _ = self.serve.await;
        self.handle.shutdown().await;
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
            serve,
            handle,
        }),
        Err(e) => {
            handle.shutdown().await; // kills chela on every failure path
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
