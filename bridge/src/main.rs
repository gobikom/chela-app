use chela_bridge::{Result, app, error, server};
use std::{
    io::{IsTerminal, Write},
    path::{Path, PathBuf},
    process::ExitCode,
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
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    if let Err(e) = run().await {
        eprintln!("chela-bridge: {e}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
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
    // Invariant (d): chela is never spawned unless the signal handlers are installed.
    let shutdown = shutdown_signal()?;
    server::check_bind_addr(&args.bind)?; // B18 before anything is spawned
    let mut running = app::start(app::Config {
        chela: args.chela,
        cwd: args.cwd,
        model: args.model,
        port: args.port,
        ui_dir: args.ui_dir,
    })
    .await?;
    // A failed announce stops chela again; the guard removes the url file when it drops.
    let url_file = match announce(running.url(), args.url_file.as_deref()) {
        Ok(guard) => guard,
        Err(e) => {
            if let Err(cleanup) = running.shutdown().await {
                return Err(error(&format!("{e}; {cleanup}")).into());
            }
            return Err(e);
        }
    };
    let served = tokio::select! {
        served = running.wait() => served,
        () = shutdown => Ok(()),
    };
    drop(url_file);
    match (served, running.shutdown().await) {
        (Err(e), Err(cleanup)) => Err(error(&format!("{e}; {cleanup}")).into()),
        (Ok(()), Err(cleanup)) => Err(cleanup.into()),
        (served, Ok(())) => served,
    }
}

/// Removes the launch URL file when dropped, so a restart can create it again. It holds the
/// `File` it created: the path is unlinked only while it still names that same file
/// (dev, ino), so a file put there since is never removed. The open handle keeps the
/// inode from being reused while the guard lives.
struct UrlFile {
    path: PathBuf,
    file: std::fs::File,
}

impl Drop for UrlFile {
    fn drop(&mut self) {
        let path = self.path.display();
        let on_disk = match std::fs::symlink_metadata(&self.path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(e) => {
                tracing::warn!(%path, "cannot inspect the launch URL file: {e}");
                return;
            }
        };
        match self.file.metadata() {
            Ok(mine) if same_file(&mine, &on_disk) => {
                if let Err(e) = std::fs::remove_file(&self.path)
                    && e.kind() != std::io::ErrorKind::NotFound
                {
                    tracing::warn!(%path, "cannot remove the launch URL file: {e}");
                }
            }
            Ok(_) => tracing::warn!(%path, "{NOT_REMOVED}"),
            Err(e) => {
                tracing::warn!(%path, "cannot inspect the launch URL handle; leaving the file: {e}")
            }
        }
    }
}

/// Logged when the file is left in place.
#[cfg(unix)]
const NOT_REMOVED: &str = "the launch URL file is not the one created here; leaving it";
#[cfg(not(unix))]
const NOT_REMOVED: &str =
    "file identity cannot be checked on this platform; leaving the launch URL file";

/// (dev, ino) identity. Elsewhere identity cannot be proven (`same_file` is always false and
/// nothing is removed), so the file is left in place.
#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}

#[cfg(not(unix))]
fn same_file(_: &std::fs::Metadata, _: &std::fs::Metadata) -> bool {
    false
}

/// B1/B2/B4/B5: the launch URL goes to `--url-file` (new file, mode 0600) when given,
/// else to a terminal stdout. The file path is the only thing ever printed for a file.
/// The returned guard removes the file again on every exit, including a failed write here.
fn announce(url: &str, url_file: Option<&Path>) -> Result<Option<UrlFile>> {
    let Some(path) = url_file else {
        println!("{url}");
        return Ok(None);
    };
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true); // never follows a symlink, never truncates
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(path).map_err(|e| {
            let hint = if e.kind() == std::io::ErrorKind::AlreadyExists {
                " (already exists: another bridge may be serving it, or a crashed run left it; remove it only if no bridge uses it)"
            } else {
                ""
            };
            error(&format!(
                "cannot create --url-file {}: {e}{hint}",
                path.display()
            ))
        })?;
    let guard = UrlFile {
        path: path.to_owned(),
        file,
    }; // from here every failure removes the file again
    (&guard.file)
        .write_all(format!("{url}\n").as_bytes())
        .and_then(|()| guard.file.sync_all())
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

/// Resolves on Ctrl-C or SIGTERM. The handlers are installed when this is CALLED, first in
/// `run`, before anything is bound or spawned: an install failure is an error that stops the
/// bridge with no chela and no url file, and a later signal is always handled.
#[cfg(unix)]
fn shutdown_signal() -> Result<impl std::future::Future<Output = ()>> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate())
        .map_err(|e| error(&format!("cannot install the SIGTERM/SIGINT handler: {e}")))?;
    let mut int = signal(SignalKind::interrupt())
        .map_err(|e| error(&format!("cannot install the SIGTERM/SIGINT handler: {e}")))?;
    Ok(async move {
        tokio::select! { _ = term.recv() => {}, _ = int.recv() => {} }
    })
}

/// Windows has no SIGTERM: Ctrl-C only, installed when called (same invariant as unix).
#[cfg(not(unix))]
fn shutdown_signal() -> Result<impl std::future::Future<Output = ()>> {
    let mut ctrl_c = tokio::signal::windows::ctrl_c()
        .map_err(|e| error(&format!("cannot install the Ctrl-C handler: {e}")))?;
    Ok(async move {
        ctrl_c.recv().await;
    })
}
