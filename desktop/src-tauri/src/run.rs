//! Starts the bridge in-process, opens the chat window on it, and stops it on close/exit.
//! Invariant (iii): the launch URL carries the token; it is only handed to the webview and
//! never formatted, logged or stored. Smoke mode (debug builds) writes the port only.
//! Invariant (vi): startup, window close and exit all go through `Life`, so a bridge is shut
//! down exactly once and exit awaits that same shutdown.
use crate::{
    diag::{self, Notice},
    life::{Life, Phase},
    nav,
};
use chela_bridge::app::{self, Config, Running, ShutdownError};
use std::{
    ffi::OsString,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder,
    async_runtime::JoinHandle,
    webview::{NewWindowResponse, PageLoadEvent},
};
use url::Url;

type ShutdownJob = JoinHandle<Result<(), ShutdownError>>;

#[derive(Default)]
pub struct Bridge(Life<Running, ShutdownJob>);

#[derive(Default)]
pub struct Setup(Mutex<Notice>);

/// Why `diag::init` failed, if it did: the app then shows it and never starts the bridge.
pub struct Diag(pub Option<String>);

const MISSING: &str = "set CHELA_APP_CHELA, CHELA_APP_CWD and CHELA_APP_MODEL (the settings screen arrives in a later version)";
const EXIT_WAIT: Duration = Duration::from_secs(5);

pub fn launch_config() -> Result<Config, String> {
    launch_config_from(|k| std::env::var_os(k))
}

fn launch_config_from(get: impl Fn(&str) -> Option<OsString>) -> Result<Config, String> {
    let var = |k: &str| get(k).filter(|v| !v.is_empty());
    let (Some(chela), Some(cwd), Some(model)) = (
        var("CHELA_APP_CHELA"),
        var("CHELA_APP_CWD"),
        var("CHELA_APP_MODEL"),
    ) else {
        return Err(MISSING.into());
    };
    Ok(Config {
        chela: chela.into(),
        cwd: cwd.into(),
        model: model.to_string_lossy().into_owned(),
        port: 0,
        ui_dir: var("CHELA_APP_UI_DIR").map(Into::into),
    })
}

pub fn start(handle: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let result = match launch_config() {
            Ok(cfg) => app::start(cfg).await.map_err(|e| e.to_string()),
            Err(msg) => Err(msg),
        };
        match result {
            Ok(running) => {
                if let Err(msg) = open_chat(&handle, running).await {
                    show_error(&handle, &msg);
                }
            }
            Err(msg) => show_error(&handle, &msg),
        }
    });
}

async fn open_chat(handle: &AppHandle, running: Running) -> Result<(), String> {
    let Ok(launch) = Url::parse(running.url()) else {
        return Err(with_shutdown_error(
            "the bridge returned an invalid address",
            running.shutdown().await,
        ));
    };
    let port = running.port();
    let secret = launch
        .fragment()
        .and_then(|f| f.strip_prefix("t="))
        .map(str::to_owned);
    let life = &handle.state::<Bridge>().0;
    // Publish before the window exists: an exit or close from here on finds and stops it. If
    // an exit already began, this late bridge is shut down instead of published.
    if let Err(late) = life.publish(running) {
        return late.shutdown().await.map_err(|error| error.to_string());
    }
    let origin = launch.clone();
    let reload = launch.clone();
    let injected = Arc::new(AtomicBool::new(false));
    let built = WebviewWindowBuilder::new(handle, "chat", WebviewUrl::External(launch))
        .title("chela-app")
        // The token sits in this URL; keep the webview profile non-persistent so history and
        // caches never store it (WebView2 InPrivate, WebKit ephemeral context).
        .incognito(true)
        .on_navigation(move |target| nav::allow_navigation(target, &origin))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load(move |window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            if !nav::needs_token(payload.url(), &reload) {
                injected.store(false, Ordering::SeqCst);
            } else if !injected.swap(true, Ordering::SeqCst)
                && window.navigate(reload.clone()).is_err()
            {
                injected.store(false, Ordering::SeqCst);
                eprintln!("chela-app: could not restore the chat page");
            }
        })
        .build();
    if built.is_err() {
        // Fixed text: the build error may echo the launch address.
        let cleanup = match life.rollback() {
            Some(running) => running.shutdown().await,
            None => Ok(()),
        };
        return Err(with_shutdown_error(
            "could not open the chat window",
            cleanup,
        ));
    }
    smoke_hooks(handle, port, secret.as_deref());
    if let Some(setup) = handle.get_webview_window("setup")
        && setup.close().is_err()
    {
        eprintln!("chela-app: could not close the setup window");
    }
    Ok(())
}

/// Debug builds only, armed by env vars the smoke sets: the port file, and a file whose
/// content ("close" or "quit") makes the app close the chat window or quit, so the smoke
/// exercises the real graceful paths; a third file receives the session token (mode 600) for the exact-token scan. Not compiled into behaviour in release builds.
fn smoke_hooks(handle: &AppHandle, port: u16, secret: Option<&str>) {
    if !cfg!(debug_assertions) {
        return;
    }
    if let Some(path) = std::env::var_os("CHELA_APP_SMOKE_PORT_FILE")
        && std::fs::write(path, port.to_string()).is_err()
    {
        eprintln!("chela-app: smoke could not write the port file");
    }
    // The smoke scans app/profile/log dirs for this exact session token afterwards. The file
    // is mode 600 and lives outside those dirs; the value is never printed.
    if let (Some(path), Some(secret)) = (std::env::var_os("CHELA_APP_SMOKE_TOKEN_FILE"), secret) {
        let wrote = write_private(&path, secret.as_bytes());
        if wrote.is_err() {
            eprintln!("chela-app: smoke could not write the check file");
        }
    }
    if let Some(path) = std::env::var_os("CHELA_APP_SMOKE_ACT_FILE") {
        let h = handle.clone();
        std::thread::spawn(move || {
            let act = loop {
                match std::fs::read_to_string(&path) {
                    Ok(s) if !s.is_empty() => break s,
                    _ => std::thread::sleep(Duration::from_millis(200)),
                }
            };
            match act.trim() {
                "close" => {
                    if let Some(w) = h.get_webview_window("chat") {
                        let _ = w.close();
                    }
                }
                _ => h.exit(0),
            }
        });
    }
}

/// Writes a file readable by the owner only (mode 600 on unix), replacing any earlier content.
fn write_private(path: &std::ffi::OsStr, bytes: &[u8]) -> std::io::Result<()> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(path)
        .and_then(|mut f| std::io::Write::write_all(&mut f, bytes))
}

/// `<path>.<ext>`: a sidecar of the smoke's rendered-text file.
#[cfg(debug_assertions)]
fn sidecar(path: &std::ffi::OsStr, ext: &str) -> OsString {
    let mut p = path.to_owned();
    p.push(".");
    p.push(ext);
    p
}

/// Debug builds only: the setup page calls this once its eval has run. `text` is what it read back
/// from `#status` (None when there is no `#status`); `fallback` is the body text it wrote instead.
/// Files: `<f>` (text), `<f>.fallback` (fallback), then `<f>.ran` LAST: it proves the eval ran, so
/// an absence assertion on the others is only valid once it exists.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn smoke_rendered(
    window: tauri::WebviewWindow,
    text: Option<String>,
    fallback: Option<String>,
) {
    if window.label() != "setup" {
        return;
    }
    let Some(path) = std::env::var_os("CHELA_APP_SMOKE_DELIVERED_FILE") else {
        return;
    };
    let mut ok = true;
    if let Some(t) = text {
        ok &= write_private(&path, t.as_bytes()).is_ok();
    }
    if let Some(f) = fallback {
        ok &= write_private(&sidecar(&path, "fallback"), f.as_bytes()).is_ok();
    }
    ok &= write_private(&sidecar(&path, "ran"), b"ran").is_ok();
    if !ok {
        eprintln!("chela-app: smoke could not write the rendered files");
    }
}

/// Negative control for the smoke: with this set (debug builds) the stop wiring is skipped,
/// so the smoke can show that its "chela is gone" check really depends on that wiring.
fn skip_stop() -> bool {
    cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_SKIP_STOP").is_some()
}

pub(crate) fn show_error(handle: &AppHandle, raw: &str) {
    let msg = diag::scrub(raw);
    eprintln!("chela-app: {msg}");
    let now = handle
        .state::<Setup>()
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .set(msg);
    if let Some(m) = now {
        deliver(handle, &m);
    }
}

/// The setup page finished loading: show an error that arrived before it.
pub fn setup_ready(handle: &AppHandle) {
    let pending = handle
        .state::<Setup>()
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .page_ready();
    if let Some(m) = pending {
        deliver(handle, &m);
    }
}

const NO_SETUP: &str = "setup window missing, error not shown";

fn deliver_target<T>(win: Option<T>) -> Result<T, &'static str> {
    win.ok_or(NO_SETUP)
}

/// The script run on the setup page. The text goes into `#status`; if the page has no `#status`
/// it goes into the body instead, so an error is never invisible. Debug builds with the smoke file
/// set then report what was rendered where (`smoke_rendered`). `CHELA_APP_SMOKE_DROP_STATUS` (debug
/// only) removes `#status` first, the smoke's negative control.
fn render_script(text_json: &str, smoke: bool, drop_status: bool) -> String {
    let drop = if drop_status {
        "var d=document.getElementById('status');if(d){d.remove();}"
    } else {
        ""
    };
    let report = if smoke {
        "window.__TAURI_INTERNALS__.invoke('smoke_rendered',{text:r,fallback:f});"
    } else {
        ""
    };
    format!(
        "(function(){{{drop}var s=document.getElementById('status');var r=null,f=null;\
if(s){{s.textContent={text_json};r=s.textContent;}}\
else if(document.body){{document.body.textContent={text_json};f=document.body.textContent;}}{report}}})()"
    )
}

fn deliver(handle: &AppHandle, msg: &str) {
    let w = match deliver_target(handle.get_webview_window("setup")) {
        Ok(w) => w,
        Err(m) => {
            eprintln!("chela-app: {m}");
            return;
        }
    };
    let Ok(text) = serde_json::to_string(msg) else {
        eprintln!("chela-app: could not encode the error for the setup page");
        return;
    };
    let smoke =
        cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_DELIVERED_FILE").is_some();
    let drop = cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_DROP_STATUS").is_some();
    if w.eval(render_script(&text, smoke, drop)).is_err() {
        eprintln!("chela-app: could not show the error on the setup page");
    }
}

fn with_shutdown_error(message: &str, cleanup: Result<(), ShutdownError>) -> String {
    match cleanup {
        Ok(()) => message.to_owned(),
        Err(error) => format!("{message}; {error}"),
    }
}

async fn wait_for_shutdown(
    phase: Phase<Running, ShutdownJob>,
) -> tauri::Result<Result<(), ShutdownError>> {
    match phase {
        Phase::Running(running) => Ok(running.shutdown().await),
        Phase::Stopping(job) => job.await,
        Phase::Starting | Phase::Idle => Ok(Ok(())),
    }
}

/// The chat window closed: shut down in the background; exit awaits the same job.
pub fn stop(handle: &AppHandle) {
    if !skip_stop() {
        handle.state::<Bridge>().0.stopping(|running| {
            tauri::async_runtime::spawn(async move {
                let cleanup = running.shutdown().await;
                if let Err(error) = &cleanup {
                    // A window-close job can fail before the user ever requests app exit.
                    eprintln!("chela-app: background bridge shutdown failed: {error}");
                }
                cleanup
            })
        });
    }
}

/// App exiting (main thread run loop): await the typed shutdown outcome for up to 5 s.
/// `ExitRequested` and `Exit` both call it, and the second finds nothing left.
pub fn stop_blocking(handle: &AppHandle) {
    if skip_stop() {
        return;
    }
    let owned = handle.state::<Bridge>().0.close();
    // The workers do not need the main thread. Create the timeout inside the runtime.
    let bounded = async { tokio::time::timeout(EXIT_WAIT, wait_for_shutdown(owned)).await };
    match tauri::async_runtime::block_on(bounded) {
        Ok(Ok(Ok(()))) => (),
        Ok(Ok(Err(error))) => eprintln!("chela-app: exit bridge shutdown failed: {error}"),
        Ok(Err(_)) => eprintln!("chela-app: bridge cleanup unconfirmed: shutdown task failed"),
        Err(_) => eprintln!("chela-app: bridge cleanup unconfirmed after 5 s"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_close_job_preserves_typed_cleanup_failure_for_exit() {
        tauri::async_runtime::block_on(async {
            let job = tauri::async_runtime::spawn(async {
                Err(chela_bridge::lifecycle::CleanupError::Timeout.into())
            });
            let outcome = wait_for_shutdown(Phase::Stopping(job)).await.unwrap();
            assert_eq!(
                outcome,
                Err(ShutdownError::Child(
                    chela_bridge::lifecycle::CleanupError::Timeout
                ))
            );
            assert_eq!(
                with_shutdown_error("could not open the chat window", outcome),
                "could not open the chat window; chela cleanup unconfirmed: child shutdown timed out"
            );
        });
    }

    #[test]
    fn missing_config_names_the_variables() {
        let none = |_: &str| None;
        assert_eq!(launch_config_from(none).err().as_deref(), Some(MISSING));
        let some_empty = |k: &str| (k != "CHELA_APP_MODEL").then(|| OsString::from("x"));
        assert!(launch_config_from(some_empty).is_err());
        let all = |_: &str| Some(OsString::from("x"));
        assert!(launch_config_from(all).is_ok());
    }

    #[test]
    fn a_missing_setup_window_is_reported() {
        assert_eq!(deliver_target::<u8>(None), Err(NO_SETUP));
        assert_eq!(deliver_target(Some(1)), Ok(1));
    }

    #[test]
    fn render_script_reads_back_only_when_armed() {
        let plain = render_script("\"x\"", false, false);
        assert!(plain.contains("s.textContent=\"x\""));
        assert!(!plain.contains("smoke_rendered") && !plain.contains("remove()"));
        let armed = render_script("\"x\"", true, true);
        assert!(armed.contains("smoke_rendered") && armed.contains("d.remove()"));
    }

    #[test]
    fn a_missing_status_falls_back_to_the_body() {
        for smoke in [false, true] {
            let js = render_script("\"x\"", smoke, false);
            assert!(js.contains("else if(document.body){document.body.textContent=\"x\""));
        }
    }

    #[test]
    fn the_setup_page_has_the_status_element() {
        let html = include_str!("../../setup/index.html");
        assert!(
            html.contains("id=\"status\""),
            "render_script targets #status"
        );
    }
}
