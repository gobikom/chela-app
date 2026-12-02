use chela_bridge::{Result, auth, error, lifecycle, server, wire};
use std::path::PathBuf;

struct Args {
    chela: PathBuf,
    cwd: PathBuf,
    model: String,
    bind: String,
    port: u16,
    ui_dir: Option<PathBuf>,
}

fn parse(mut args: impl Iterator<Item = String>) -> Result<Args> {
    let mut parsed = Args {
        chela: "chela".into(),
        cwd: std::env::current_dir()?,
        model: String::new(),
        bind: "127.0.0.1".into(),
        port: 0,
        ui_dir: None,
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
            "--port" => parsed.port = value()?.parse()?,
            "--ui-dir" => parsed.ui_dir = Some(value()?.into()),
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
    let listener = server::bind(&args.bind, args.port)?; // B18 before anything is spawned
    let port = listener.local_addr()?.port();
    let handle = lifecycle::spawn(wire::start(&args.chela, &args.cwd, &args.model).await?);
    let token = auth::new_token()?;
    let app = server::router(&handle, auth::Guard::new(token.clone(), port), args.ui_dir);
    println!("http://127.0.0.1:{port}/#t={token}");
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let served = tokio::select! {
        served = axum::serve(listener, app) => served,
        () = shutdown_signal() => Ok(()),
    };
    handle.shutdown().await; // kills chela on every path, including a server error
    Ok(served?)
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
