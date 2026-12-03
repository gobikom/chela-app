//! Starts the bridge in-process, opens the chat window on it, and stops it on close/exit.
//! Invariant (iii): the launch URL carries the token; it is only handed to the webview and
//! never formatted, logged or stored. Smoke mode (debug builds) writes the port only.
//! Invariant (vi): startup, window close and exit all go through `Life`, so a bridge is shut
//! down exactly once and exit awaits that same shutdown.
use crate::{
    diag::{self, Notice},
    life::{Life, Phase},
    nav,
    settings::{self, Settings},
};
use chela_bridge::app::{self, Config, Running};
use std::{
    ffi::OsString,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, Ordering},
    },
    time::Duration,
};
use tauri::{
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, async_runtime::JoinHandle,
    webview::NewWindowResponse,
};
use tauri_plugin_dialog::DialogExt;
use url::Url;

#[derive(Default)]
pub struct Bridge(
    Life<Running, JoinHandle<()>>,
    Arc<tokio::sync::Mutex<()>>,
    AtomicU8,
);

#[derive(Default)]
pub struct Setup(Mutex<Notice>);

/// Why `diag::init` failed, if it did: the app then shows it and never starts the bridge.
pub struct Diag(pub Option<String>);

const MISSING: &str =
    "Choose settings here or set CHELA_APP_CHELA, CHELA_APP_CWD and CHELA_APP_MODEL.";
const EXIT_WAIT: Duration = Duration::from_secs(5);

impl Bridge {
    pub fn startup_failed(&self) {
        self.0.failed();
    }
}

fn config_dir(handle: &AppHandle) -> Result<std::path::PathBuf, &'static str> {
    handle
        .path()
        .app_config_dir()
        .map_err(|_| "invalidSettings")
}

fn config(settings: Settings) -> Config {
    Config {
        chela: settings.chela,
        cwd: settings.cwd,
        model: settings.model,
        port: 0,
        ui_dir: std::env::var_os("CHELA_APP_UI_DIR")
            .filter(|v| !v.is_empty())
            .map(Into::into),
    }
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

pub fn startup(handle: AppHandle) {
    let result: Result<Config, String> =
        launch_config_from(|key| std::env::var_os(key)).or_else(|_| {
            let saved = config_dir(&handle)
                .and_then(|dir| settings::load(&dir))
                .map_err(str::to_owned)?;
            let saved = saved.ok_or_else(|| MISSING.to_owned())?;
            saved.validate().map_err(str::to_owned)?;
            Ok(config(saved))
        });
    match result {
        Ok(cfg) => {
            let gate = handle.state::<Bridge>().1.clone();
            let guard = gate
                .try_lock_owned()
                .expect("startup owns the initial launch");
            tauri::async_runtime::spawn(async move {
                let _guard = guard;
                if let Err(msg) = launch(&handle, cfg).await {
                    handle.state::<Bridge>().startup_failed();
                    report_start_error(&handle, &msg);
                }
            });
        }
        Err(msg) => {
            handle.state::<Bridge>().startup_failed();
            report_start_error(&handle, &msg);
        }
    }
}

fn setup_only(window: &tauri::WebviewWindow) -> Result<(), &'static str> {
    if window.label() == "setup" && window.url().is_ok_and(|address| nav::is_setup(&address)) {
        Ok(())
    } else {
        Err("notAllowed")
    }
}

#[tauri::command]
pub async fn settings_form(window: tauri::WebviewWindow) -> Result<Settings, &'static str> {
    setup_only(&window)?;
    Ok(config_dir(window.app_handle())
        .and_then(|dir| settings::load(&dir))
        .ok()
        .flatten()
        .unwrap_or_else(settings::defaults))
}

#[tauri::command]
pub async fn save_settings(
    window: tauri::WebviewWindow,
    settings: Settings,
) -> Result<(), &'static str> {
    setup_only(&window)?;
    let handle = window.app_handle();
    let bridge = handle.state::<Bridge>();
    let _guard = bridge.1.try_lock().map_err(|_| "busy")?;
    if bridge.2.load(Ordering::Acquire) != 0 || handle.get_webview_window("chat").is_some() {
        return Err("busy");
    }
    settings::save(&config_dir(handle)?, &settings)
}

#[tauri::command]
pub async fn start(window: tauri::WebviewWindow) -> Result<(), String> {
    setup_only(&window)?;
    let handle = window.app_handle();
    let bridge = handle.state::<Bridge>();
    let _guard = bridge.1.try_lock().map_err(|_| "busy")?;
    if handle.state::<Diag>().0.is_some() {
        return Err("diagnosticsRequired".into());
    }
    let saved = settings::load(&config_dir(handle)?)?.ok_or("invalidSettings")?;
    saved.validate()?;
    if bridge.2.load(Ordering::Acquire) != 0
        || handle.get_webview_window("chat").is_some()
        || !bridge.0.begin()
    {
        return Err("busy".into());
    }
    if let Err(msg) = launch(handle, config(saved)).await {
        bridge.startup_failed();
        eprintln!("chela-app: {}", diag::scrub(&msg));
        return Err(if msg == "missingUi" {
            msg
        } else {
            "startFailed".into()
        });
    }
    Ok(())
}

fn report_start_error(handle: &AppHandle, msg: &str) {
    // Localized keys are not diagnostics. Existing smoke/error delivery retains fixed copy.
    let message = match msg {
        "invalidSettings" => "Saved settings could not be read. Review the fields and save again.",
        "invalidExecutable" => "Choose a valid Chela executable.",
        "invalidDirectory" => "Choose an existing working directory.",
        "invalidModel" => "Enter a model ID of up to 200 characters.",
        "missingUi" => "Build the chat UI and set CHELA_APP_UI_DIR to its dist folder.",
        other => other,
    };
    show_error(handle, message);
}

async fn launch(handle: &AppHandle, cfg: Config) -> Result<(), String> {
    if !cfg
        .ui_dir
        .as_ref()
        .is_some_and(|dir| dir.join("index.html").is_file())
    {
        return Err("missingUi".into());
    }
    let running = app::start(cfg).await.map_err(|err| err.to_string())?;
    if handle.state::<Bridge>().2.load(Ordering::Acquire) != 0 {
        running.shutdown().await;
        return Err("startup cancelled by app exit".into());
    }
    open_chat(handle, running).await
}

pub fn build_setup(handle: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    WebviewWindowBuilder::from_config(handle, &handle.config().app.windows[0])?
        .on_navigation(nav::is_setup)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()
}

pub fn open_settings(handle: &AppHandle) {
    if let Some(setup) = handle.get_webview_window("setup") {
        if setup.set_focus().is_err() {
            eprintln!("chela-app: could not focus setup");
        }
        return;
    }
    let Some(chat) = handle.get_webview_window("chat") else {
        return;
    };
    let bridge = handle.state::<Bridge>();
    let Ok(guard) = bridge.1.clone().try_lock_owned() else {
        return;
    };
    if bridge.2.load(Ordering::Acquire) != 0 {
        return;
    }
    let running = bridge.0.rollback();
    if !bridge.0.begin() {
        return;
    }
    let handle = handle.clone();
    // The worker owns both shutdown and window creation; exit waits without blocking the UI thread.
    tauri::async_runtime::spawn(async move {
        let _guard = guard;
        if let Some(running) = running {
            running.shutdown().await;
        }
        let bridge = handle.state::<Bridge>();
        if bridge.2.load(Ordering::Acquire) != 0 {
            return;
        }
        let life = &bridge.0;
        *handle
            .state::<Setup>()
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Notice::default();
        if build_setup(&handle).is_err() {
            life.failed();
            handle
                .dialog()
                .message("Settings could not open. Try again.")
                .show(|_| {});
            return;
        }
        // Keep chat alive until setup exists so closing chat cannot trigger app exit.
        if chat.destroy().is_err() {
            show_error(
                &handle,
                "Could not close the previous chat. Restart the app before starting again.",
            );
        }
        life.failed();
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
    let restore = nav::restore_script(&launch);
    let origin = launch.clone();
    let built = WebviewWindowBuilder::new(handle, "chat", WebviewUrl::External(launch))
        .title("chela-app")
        // The token sits in this URL; keep the webview profile non-persistent so history and
        // caches never store it (WebView2 InPrivate, WebKit ephemeral context).
        .incognito(true)
        .on_navigation(move |target| nav::allow_navigation(target, &origin))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .initialization_script(restore);
    #[cfg(debug_assertions)]
    let built = if let Some(path) = std::env::var_os("CHELA_APP_SMOKE_RELOADED_FILE") {
        built.on_document_title_changed(move |_, title| {
            if title == "chela-smoke-reloaded" && std::fs::write(&path, b"ok").is_err() {
                eprintln!("chela-app: smoke could not write the reload marker");
            }
        })
    } else {
        built
    };
    if built.build().is_err() {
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
    if setup_only(&window).is_err() {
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

/// The chat window closed: shut down in the background; exit awaits the same job.
pub fn stop(handle: &AppHandle) {
    if !skip_stop() {
        handle
            .state::<Bridge>()
            .0
            .stopping(|r| tauri::async_runtime::spawn(r.shutdown()));
    }
}

/// Prevent exit while the launch/reopen worker or the current bridge still owns a child.
/// Tauri must keep processing native events until window work and cleanup complete.
pub fn defer_exit(handle: &AppHandle, code: i32) -> bool {
    if skip_stop() {
        return false;
    }
    let bridge = handle.state::<Bridge>();
    let exit = &bridge.2;
    match exit.compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire) {
        Err(2) => return false,
        Err(_) => return true,
        Ok(_) => {}
    }
    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        let bridge = handle.state::<Bridge>();
        let _guard = bridge.1.lock().await;
        let wait = async {
            match bridge.0.close() {
                Phase::Running(r) => r.shutdown().await,
                Phase::Stopping(job) => {
                    if job.await.is_err() {
                        eprintln!("chela-app: the shutdown task failed");
                    }
                }
                Phase::Starting | Phase::Idle | Phase::Closed => {}
            }
        };
        if tokio::time::timeout(EXIT_WAIT, wait).await.is_err() {
            eprintln!("chela-app: chela did not stop within 5 s");
        }
        bridge.2.store(2, Ordering::Release);
        handle.exit(code);
    });
    true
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
