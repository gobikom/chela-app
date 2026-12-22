use chela_bridge::{Result, app, error, server};
#[cfg(all(test, windows))]
mod windows_url_file_tests;
use std::{
    io::{IsTerminal, Write},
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
    // Invariant (d): chela is never spawned unless the signal handlers are installed.
    let shutdown = shutdown_signal()?;
    server::check_bind_addr(&args.bind)?; // B18 before anything is spawned
    let mut running = app::start(app::Config {
        chela: args.chela,
        cwd: args.cwd,
        model: args.model,
        port: args.port,
        ui_dir: args.ui_dir,
        launch_env: None,
    })
    .await?;
    // A failed announce stops chela again; the guard removes the url file when it drops.
    let url_file = match announce(running.url(), args.url_file.as_deref()) {
        Ok(guard) => guard,
        Err(e) => {
            running.shutdown().await;
            return Err(e);
        }
    };
    let served = tokio::select! {
        served = running.wait() => served,
        () = shutdown => Ok(()),
    };
    drop(url_file);
    // Kills chela on every path, including a server error, which must not hide its outcome.
    let confirmed = running.stop().await.into_result();
    if let (Err(_), Err(e)) = (&served, &confirmed) {
        tracing::error!("{e}");
    }
    served.and(confirmed)
}

/// Keeps the created file open until shutdown or a failed write. Windows removes that
/// object by handle; Unix checks that the original path still names its device and inode.
struct UrlFile {
    #[cfg(not(windows))]
    path: PathBuf,
    file: std::fs::File,
}

#[cfg(windows)]
impl Drop for UrlFile {
    fn drop(&mut self) {
        if remove_owned_windows_file(&self.file).is_err() {
            tracing::warn!("cannot remove the owned launch URL file; leaving it");
        }
    }
}

#[cfg(windows)]
fn remove_owned_windows_file(file: &std::fs::File) -> std::io::Result<()> {
    use std::io;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_DISPOSITION_INFO, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK, FileDispositionInfo,
        GetFileInformationByHandle, GetFileType, ReOpenFile, SetFileInformationByHandle,
    };

    // Request DELETE only at shutdown so active readers need not share delete access.
    // SAFETY: the original handle stays valid for this call. No pathname is resolved.
    let raw = unsafe {
        ReOpenFile(
            file.as_raw_handle(),
            DELETE | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_FLAG_OPEN_REPARSE_POINT,
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: ReOpenFile returned a separate handle; OwnedHandle closes it once.
    let reopened = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: reopened is live and info is writable for the duration of both calls.
    if unsafe { GetFileType(reopened.as_raw_handle()) } != FILE_TYPE_DISK
        || unsafe { GetFileInformationByHandle(reopened.as_raw_handle(), &mut info) } == 0
        || info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
    {
        return Err(io::Error::other("cannot confirm a regular launch file"));
    }

    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: the buffer has the layout and length required by FileDispositionInfo, and
    // the reopened handle holds DELETE access. Windows removes it as handles close.
    let status = unsafe {
        SetFileInformationByHandle(
            reopened.as_raw_handle(),
            FileDispositionInfo,
            (&disposition as *const FILE_DISPOSITION_INFO).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if status == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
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
#[cfg(not(any(unix, windows)))]
const NOT_REMOVED: &str =
    "file identity cannot be checked on this platform; leaving the launch URL file";

/// (dev, ino) identity. Elsewhere identity cannot be proven (`same_file` is always false and
/// nothing is removed), so the file is left in place.
#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}

#[cfg(not(any(unix, windows)))]
fn same_file(_: &std::fs::Metadata, _: &std::fs::Metadata) -> bool {
    false
}

/// B1/B2/B4/B5: the launch URL goes to `--url-file` (new file, mode 0600) when given,
/// else to a terminal stdout. The file path is the only thing ever printed for a file.
/// The guard attempts cleanup on every exit, including a failed write.
fn announce(url: &str, url_file: Option<&Path>) -> Result<Option<UrlFile>> {
    let Some(path) = url_file else {
        println!("{url}");
        return Ok(None);
    };
    announce_with(path, |mut file| {
        file.write_all(format!("{url}\n").as_bytes())?;
        file.sync_all()
    })
    .map(Some)
}

fn announce_with(
    path: &Path,
    write_url: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
) -> Result<UrlFile> {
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
        #[cfg(not(windows))]
        path: path.to_owned(),
        file,
    }; // from here every failure attempts cleanup through the guard
    write_url(&guard.file)
        .map_err(|e| error(&format!("cannot write --url-file {}: {e}", path.display())))?;
    if let Err(e) = writeln!(
        std::io::stdout(),
        "launch URL written to {}",
        path.display()
    ) {
        tracing::warn!("cannot print the launch URL file path: {e}"); // a closed stdout is not fatal
    }
    Ok(guard)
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
