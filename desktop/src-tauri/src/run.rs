//! Starts the bridge in-process, opens the chat window on it, and stops it on close/exit.
//! Invariant (iii): the launch URL carries the token; it is only handed to the webview and
//! never formatted, logged or stored. Smoke mode (debug builds) writes the port only.
use crate::nav;
use chela_bridge::app::{self, Config, Running};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tauri::{
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
    webview::{NewWindowResponse, PageLoadEvent},
};
use url::Url;

#[derive(Default)]
pub struct Bridge(Mutex<Option<Running>>);

const MISSING: &str = "set CHELA_APP_CHELA, CHELA_APP_CWD and CHELA_APP_MODEL (the settings screen arrives in a later version)";

pub fn launch_config() -> Result<Config, String> {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty());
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
        if let Err(msg) = result.and_then(|r| open_chat(&handle, r)) {
            show_error(&handle, &msg);
        }
    });
}

fn open_chat(handle: &AppHandle, running: Running) -> Result<(), String> {
    let launch = Url::parse(running.url()).map_err(|e| e.to_string())?;
    let origin = launch.clone();
    let reload = launch.clone();
    let injected = Arc::new(AtomicBool::new(false));
    let built = WebviewWindowBuilder::new(handle, "chat", WebviewUrl::External(launch))
        .title("chela-app")
        .on_navigation(move |target| nav::allow_navigation(target, &origin))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load(move |window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            if !nav::needs_token(payload.url(), &reload) {
                injected.store(false, Ordering::SeqCst);
            } else if !injected.swap(true, Ordering::SeqCst) {
                let _ = window.navigate(reload.clone());
            }
        })
        .build();
    let window = match built {
        Ok(w) => w,
        // `running` drops here: that stops the bridge and chela.
        Err(e) => return Err(format!("could not open the chat window: {e}")),
    };
    let h = handle.clone();
    window.on_window_event(move |ev| {
        if matches!(ev, WindowEvent::Destroyed) {
            stop(&h);
        }
    });
    if cfg!(debug_assertions)
        && let Some(path) = std::env::var_os("CHELA_APP_SMOKE_PORT_FILE")
    {
        let _ = std::fs::write(path, running.port().to_string());
    }
    if let Some(setup) = handle.get_webview_window("setup") {
        let _ = setup.close();
    }
    *handle.state::<Bridge>().0.lock().unwrap() = Some(running);
    Ok(())
}

fn show_error(handle: &AppHandle, msg: &str) {
    eprintln!("chela-app: {msg}");
    if let (Some(w), Ok(text)) = (
        handle.get_webview_window("setup"),
        serde_json::to_string(msg),
    ) {
        let _ = w.eval(format!(
            "document.getElementById('status').textContent={text}"
        ));
    }
}

fn take(handle: &AppHandle) -> Option<Running> {
    handle.state::<Bridge>().0.lock().unwrap().take()
}

/// Window closed: stop in the background.
pub fn stop(handle: &AppHandle) {
    if let Some(r) = take(handle) {
        tauri::async_runtime::spawn(r.shutdown());
    }
}

/// App exiting (main thread run loop): wait until chela is gone.
pub fn stop_blocking(handle: &AppHandle) {
    if let Some(r) = take(handle) {
        tauri::async_runtime::block_on(r.shutdown());
    }
}
