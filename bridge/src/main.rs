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
    let token = auth::new_token()?;
    let app = server::router(&handle, auth::Guard::new(token.clone(), port), args.ui_dir);
    announce(
        &format!("http://127.0.0.1:{port}/#t={token}"),
        args.url_file.as_deref(),
    )?;
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let served = tokio::select! {
        served = axum::serve(listener, app) => served,
        () = shutdown_signal() => Ok(()),
    };
    handle.shutdown().await; // kills chela on every path, including a server error
    Ok(served?)
}

/// B1/B2/B4/B5: the launch URL goes to `--url-file` (new file, mode 0600) when given,
/// else to a terminal stdout. The file path is the only thing ever printed for a file.
fn announce(url: &str, url_file: Option<&Path>) -> Result<()> {
    let Some(path) = url_file else {
        println!("{url}");
        return Ok(());
    };
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true) // never follows a symlink, never truncates
        .mode(0o600)
        .open(path)
        .map_err(|e| error(&format!("cannot create --url-file {}: {e}", path.display())))?;
    file.write_all(format!("{url}\n").as_bytes())?;
    file.sync_all()?;
    println!("launch URL written to {}", path.display());
    Ok(())
}

/// Resolves on Ctrl-C or SIGTERM (systemd stop); a handler that cannot be installed is logged.
async fn shutdown_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let term = async {
        match signal(SignalKind::terminate()) {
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
        if let Err(e) = tokio::signal::ctrl_c().await {
            tracing::error!("cannot install the Ctrl-C handler: {e}");
            std::future::pending::<()>().await;
        }
    };
    tokio::select! { () = term => {}, () = int => {} }
}
