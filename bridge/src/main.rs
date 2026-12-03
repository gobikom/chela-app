use chela_bridge::{Result, auth, error, lifecycle, server, wire};
use std::{
    io::{IsTerminal, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

struct Args {
    chela: PathBuf,
    cwd: PathBuf,
    model: String,
    bind: String,
    port: u16,
    ui_dir: Option<PathBuf>,
    url_file: Option<PathBuf>,
}

fn parse(mut args: impl Iterator<Item = String>) -> Result<Args> {
    let mut parsed = Args {
        chela: "chela".into(),
        cwd: std::env::current_dir()?,
        model: String::new(),
        bind: "127.0.0.1".into(),
        port: 0,
        ui_dir: None,
        url_file: None,
    };
    while let Some(flag) = args.next() {
        let mut value = || {
            args.next()
                .ok_or_else(|| error(&format!("{flag} needs a value")))
        };
        match flag.as_str() {
            "--chela" => parsed.chela = value()?.into(),
            "--cwd" => parsed.cwd = value()?.into(),
            "--model" => parsed.model = value()?,
            "--bind" => parsed.bind = value()?,
            "--port" => {
                let raw = value()?;
                parsed.port = raw
                    .parse()
                    .map_err(|e| error(&format!("invalid --port {raw:?}: {e}")))?;
            }
            "--ui-dir" => parsed.ui_dir = Some(value()?.into()),
            "--url-file" => parsed.url_file = Some(value()?.into()),
            other => return Err(error(&format!("unknown argument {other:?}")).into()),
        }
    }
    if parsed.model.is_empty() {
        return Err(error("--model is required").into());
    }
    Ok(parsed)
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    if let Err(e) = run().await {
        eprintln!("chela-bridge: {e}");
        std::process::exit(1);
    }
}

async fn run() -> Result<()> {
    let args = parse(std::env::args().skip(1))?;
    // B3: refuse before anything is bound, spawned or minted, so no token can reach a log.
    if args.url_file.is_none() && !std::io::stdout().is_terminal() {
        return Err(error(
            "stdout is not a terminal; pass --url-file <path> to receive the launch URL",
        )
        .into());
    }
    let listener = server::bind(&args.bind, args.port)?; // B18 before anything is spawned
    let port = listener.local_addr()?.port();
    let handle = lifecycle::spawn(wire::start(&args.chela, &args.cwd, &args.model).await?);
    let served = serve(
        &handle,
        listener,
        port,
        args.ui_dir,
        args.url_file.as_deref(),
    )
    .await;
    handle.shutdown().await; // kills chela on every path, including an announce or server error
    served
}

/// Everything after chela is spawned; any failure here returns to `run`, which stops chela.
async fn serve(
    handle: &lifecycle::Handle,
    listener: std::net::TcpListener,
    port: u16,
    ui_dir: Option<PathBuf>,
    url_file: Option<&Path>,
) -> Result<()> {
    let shutdown = shutdown_signal(); // before the announce: see its doc
    let token = auth::new_token()?;
    let app = server::router(handle, auth::Guard::new(token.clone(), port), ui_dir);
    let _url_file = announce(&format!("http://127.0.0.1:{port}/#t={token}"), url_file)?;
    let listener = tokio::net::TcpListener::from_std(listener)?;
    tokio::select! {
        served = axum::serve(listener, app) => Ok(served?),
        () = shutdown => Ok(()),
    }
}

/// Removes the launch URL file when dropped, so a restart can create it again. Built only
/// after `create_new` succeeded: a file this process did not create is never removed.
struct UrlFile(PathBuf);

impl Drop for UrlFile {
    fn drop(&mut self) {
        if let Err(e) = std::fs::remove_file(&self.0)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(path = %self.0.display(), "cannot remove the launch URL file: {e}");
        }
    }
}

/// B1/B2/B4/B5: the launch URL goes to `--url-file` (new file, mode 0600) when given,
/// else to a terminal stdout. The file path is the only thing ever printed for a file.
/// The returned guard removes the file again on every exit, including a failed write here.
fn announce(url: &str, url_file: Option<&Path>) -> Result<Option<UrlFile>> {
    let Some(path) = url_file else {
        println!("{url}");
        return Ok(None);
    };
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true) // never follows a symlink, never truncates
        .mode(0o600)
        .open(path)
        .map_err(|e| {
            let hint = if e.kind() == std::io::ErrorKind::AlreadyExists {
                " (left by an earlier run? remove it and retry)"
            } else {
                ""
            };
            error(&format!(
                "cannot create --url-file {}: {e}{hint}",
                path.display()
            ))
        })?;
    let guard = UrlFile(path.to_owned()); // from here every failure removes the file again
    file.write_all(format!("{url}\n").as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|e| error(&format!("cannot write --url-file {}: {e}", path.display())))?;
    if let Err(e) = writeln!(
        std::io::stdout(),
        "launch URL written to {}",
        path.display()
    ) {
        tracing::warn!("cannot print the launch URL file path: {e}"); // a closed stdout is not fatal
    }
    Ok(Some(guard))
}

/// Resolves on Ctrl-C or SIGTERM. The handlers are installed when this is CALLED, not when
/// the future is first polled: `serve` calls it before the launch URL is announced, so a
/// signal sent as soon as the url file appears is handled, not fatal with the file left.
fn shutdown_signal() -> impl std::future::Future<Output = ()> {
    use tokio::signal::unix::{SignalKind, signal};
    let term = signal(SignalKind::terminate());
    let int = signal(SignalKind::interrupt());
    async move {
        let term = async {
            match term {
                Ok(mut term) => {
                    term.recv().await;
                }
                Err(e) => {
                    tracing::error!("cannot install the SIGTERM handler: {e}");
                    std::future::pending::<()>().await;
                }
            }
        };
        let int = async {
            match int {
                Ok(mut int) => {
                    int.recv().await;
                }
                Err(e) => {
                    tracing::error!("cannot install the Ctrl-C handler: {e}");
                    std::future::pending::<()>().await;
                }
            }
        };
        tokio::select! { () = term => {}, () = int => {} }
    }
}
