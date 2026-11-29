mod api;
mod auth;
mod sse;
use opencode_adapter::wire;

use std::{error::Error, io, net::Ipv4Addr, path::PathBuf, sync::Arc};

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;
fn error(message: &str) -> io::Error {
    io::Error::other(message)
}

struct Args {
    port: u16,
    cwd: PathBuf,
    chela: PathBuf,
}

impl Args {
    fn parse() -> Result<Self> {
        let (mut port, mut cwd, mut chela) = (4096, None, PathBuf::from("chela"));
        let mut args = std::env::args_os().skip(1);
        while let Some(flag) = args.next() {
            let value = args.next().ok_or_else(|| error("missing flag value"))?;
            match flag.to_str() {
                Some("--host") if value != Ipv4Addr::LOCALHOST.to_string().as_str() => {
                    return Err(error("--host must be 127.0.0.1").into());
                }
                Some("--host") => {}
                Some("--port") => {
                    port = value
                        .to_str()
                        .ok_or_else(|| error("invalid port"))?
                        .parse()?
                }
                Some("--cwd") => cwd = Some(PathBuf::from(value)),
                Some("--chela") => chela = value.into(),
                _ => return Err(error("unknown adapter flag").into()),
            }
        }
        Ok(Self {
            port,
            cwd: cwd.ok_or_else(|| error("--cwd is required"))?,
            chela,
        })
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse()?;
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let cwd = args.cwd.canonicalize()?;
    let runtime =
        std::env::var_os("XDG_RUNTIME_DIR").ok_or_else(|| error("XDG_RUNTIME_DIR is required"))?;
    let wire = wire::start(&args.chela, &cwd).await?;
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, args.port)).await?;
    let port = listener.local_addr()?.port();
    let auth = Arc::new(auth::Auth::create(&PathBuf::from(runtime), port)?);
    let (app, worker) = api::router(wire, &cwd.to_string_lossy(), auth.clone());
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        result = axum::serve(listener, app) => result?,
        result = tokio::signal::ctrl_c() => result?,
        _ = terminate.recv() => {},
        result = worker => {
            result?;
            return Err(error("chela child stopped").into());
        }
    }
    Ok(())
}
