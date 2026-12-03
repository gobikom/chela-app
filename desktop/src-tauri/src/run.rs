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
use chela_bridge::app::{self, Config, Running};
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

#[derive(Default)]
pub struct Bridge(Life<Running, JoinHandle<()>>);

#[derive(Default)]
pub struct Setup(Mutex<Notice>);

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
        running.shutdown().await;
        return Err("the bridge returned an invalid address".into());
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
        late.shutdown().await;
        return Ok(());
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
        if let Some(r) = life.rollback() {
            r.shutdown().await;
        }
        return Err("could not open the chat window".into());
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

/// Debug builds only: records the text handed to the setup page (already scrubbed), so the
/// smoke can assert that a startup error reaches the page, not only stderr.
fn smoke_delivered(msg: &str) {
    if !cfg!(debug_assertions) {
        return;
    }
    if let Some(path) = std::env::var_os("CHELA_APP_SMOKE_DELIVERED_FILE")
        && write_private(&path, msg.as_bytes()).is_err()
    {
        eprintln!("chela-app: smoke could not write the delivered file");
    }
}

/// Negative control for the smoke: with this set (debug builds) the stop wiring is skipped,
/// so the smoke can show that its "chela is gone" check really depends on that wiring.
fn skip_stop() -> bool {
    cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_SKIP_STOP").is_some()
}

fn show_error(handle: &AppHandle, raw: &str) {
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

fn deliver(handle: &AppHandle, msg: &str) {
    let (Some(w), Ok(text)) = (
        handle.get_webview_window("setup"),
        serde_json::to_string(msg),
    ) else {
        return;
    };
    if w.eval(format!(
        "document.getElementById('status').textContent={text}"
    ))
    .is_err()
    {
        eprintln!("chela-app: could not show the error on the setup page");
    } else {
        smoke_delivered(msg);
    }
}

/// The chat window closed: shut down in the background; exit awaits the same job.
pub fn stop(handle: &AppHandle) {
    if !skip_stop() {
        handle
            .state::<Bridge>()
            .0
            .stopping(|r| tauri::async_runtime::spawn(r.shutdown()));
    }
}

/// App exiting (main thread run loop): wait, bounded, until chela is gone. Idempotent:
/// `ExitRequested` and `Exit` both call it, and the second finds nothing left.
pub fn stop_blocking(handle: &AppHandle) {
    if skip_stop() {
        return;
    }
    let owned = handle.state::<Bridge>().0.close();
    let wait = async move {
        match owned {
            Phase::Running(r) => r.shutdown().await,
            Phase::Stopping(job) => {
                if job.await.is_err() {
                    eprintln!("chela-app: the shutdown task failed");
                }
            }
            Phase::Starting | Phase::Idle => {}
        }
    };
    // The workers that run `shutdown` do not need this (main) thread. `timeout` needs the
    // runtime context, so it is created inside the future, not in the `block_on` argument.
    let bounded = async { tokio::time::timeout(EXIT_WAIT, wait).await };
    if tauri::async_runtime::block_on(bounded).is_err() {
        eprintln!("chela-app: chela did not stop within 5 s");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_config_names_the_variables() {
        let none = |_: &str| None;
        assert_eq!(launch_config_from(none).err().as_deref(), Some(MISSING));
        let some_empty = |k: &str| (k != "CHELA_APP_MODEL").then(|| OsString::from("x"));
        assert!(launch_config_from(some_empty).is_err());
        let all = |_: &str| Some(OsString::from("x"));
        assert!(launch_config_from(all).is_ok());
    }
}
