//! Starts the bridge in-process, opens the chat window on it, and stops it on close/exit.
//! Invariant (iii): the launch URL carries the token; it is only handed to the webview and
//! never formatted, logged or stored. Smoke mode (debug builds) writes the port only.
//! Startup, window destruction and exit share one generation-bound `Cycle`.
use crate::{
    cycle::{Attempt, Cycle, Publish, Stop},
    diag::{self, Notice},
    handoff::Intent,
    nav,
};
use chela_bridge::app::{self, Config, Running};
use std::{
    ffi::OsString,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{
    AppHandle, ExitRequestApi, Manager, RESTART_EXIT_CODE, WebviewUrl, WebviewWindowBuilder,
    webview::{NewWindowResponse, PageLoadEvent},
};
use tokio::sync::Notify;
use url::Url;

#[derive(Default)]
pub struct Bridge {
    cycle: Mutex<Cycle<Running>>,
    changed: Notify,
    // A permit survives if terminal exit runs before startup polls this signal.
    terminal_startup: Notify,
    intent: Mutex<Intent>,
    // Debug fixture only: release the real activation callback from Setup's close event.
    #[cfg(debug_assertions)]
    held_activation: Mutex<Option<Activation>>,
    // Only Tauri's event loop reads/writes the deferred request and arms its replay.
    deferred: Mutex<Option<DeferredExit>>,
}

#[cfg(debug_assertions)]
type Activation = Box<dyn FnOnce() + Send>;

struct DeferredExit {
    code: i32,
    replay: bool,
}

impl DeferredExit {
    fn allows(&self, code: Option<i32>) -> bool {
        self.replay && code == Some(self.code)
    }
}

impl Bridge {
    fn cycle(&self) -> MutexGuard<'_, Cycle<Running>> {
        self.cycle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn intent(&self) -> MutexGuard<'_, Intent> {
        self.intent
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    async fn drained(&self) {
        loop {
            let changed = self.changed.notified();
            if self.cycle().is_exited() {
                return;
            }
            changed.await;
        }
    }
}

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
    let attempt = match handle.state::<Bridge>().cycle().start() {
        Ok(attempt) => attempt,
        Err(err) => {
            eprintln!("chela-app: launch refused ({err:?})");
            return;
        }
    };
    *handle.state::<Bridge>().intent() = Intent::PendingSetup(attempt);
    smoke_actions(&handle, attempt);
    tauri::async_runtime::spawn(async move {
        let result = match launch_config() {
            Ok(cfg) => {
                let bridge = handle.state::<Bridge>();
                app::start_cancellable(cfg, bridge.terminal_startup.notified())
                    .await
                    .map_err(|e| e.to_string())
            }
            Err(msg) => Err(msg),
        };
        match result {
            Ok(running) => open_chat(&handle, attempt, running).await,
            Err(msg) => start_failed(&handle, attempt, &msg),
        }
    });
}

fn start_failed(handle: &AppHandle, attempt: Attempt, msg: &str) {
    let bridge = handle.state::<Bridge>();
    let (current, report) = {
        let mut cycle = bridge.cycle();
        let report = cycle.is_starting(attempt);
        (cycle.start_failed(attempt), report)
    };
    if current {
        if report {
            show_error(handle, msg);
        } else {
            eprintln!(
                "chela-app: startup failed during exit: {}",
                diag::scrub(msg)
            );
        }
        bridge.changed.notify_waiters();
    } else {
        eprintln!("chela-app: ignored a stale startup failure");
    }
}

async fn open_chat(handle: &AppHandle, attempt: Attempt, running: Running) {
    let Ok(launch) = Url::parse(running.url()) else {
        running.shutdown().await;
        start_failed(handle, attempt, "the bridge returned an invalid address");
        return;
    };
    let port = running.port();
    let secret = launch
        .fragment()
        .and_then(|f| f.strip_prefix("t="))
        .map(str::to_owned);
    smoke_check_value(secret.as_deref());
    let bridge = handle.state::<Bridge>();
    // Publish before native creation: terminal exit can drain the resource without waiting for
    // the window builder, which needs a live main event loop.
    let published = bridge.cycle().publish(attempt, running);
    match published {
        Publish::Accepted => {}
        Publish::Stop(work) => return shutdown(&bridge, work, None).await,
        Publish::Dispose(stale) => return stale.shutdown().await,
    }
    let h = handle.clone();
    let built = tauri::async_runtime::spawn_blocking(move || {
        h.state::<Bridge>()
            .cycle()
            .is_running(attempt)
            .then_some(())?;
        Some(build_chat(&h, attempt, launch))
    })
    .await;
    match built {
        Ok(Some(Ok(window))) => {
            let main = handle.clone();
            if handle
                .run_on_main_thread(move || {
                    let bridge = main.state::<Bridge>();
                    if !bridge.intent().register(attempt) {
                        close_hidden(&window);
                        return;
                    }
                    #[cfg(debug_assertions)]
                    if let Some(path) = std::env::var_os("CHELA_APP_SMOKE_HIDDEN_FILE") {
                        let observed_hidden = window.is_visible().is_ok_and(|v| !v);
                        let app = main.clone();
                        *bridge.held_activation.lock().unwrap() = Some(Box::new(move || {
                            activate_chat(&app, attempt, window, port);
                        }));
                        if observed_hidden && write_private(&path, b"registered hidden").is_err() {
                            eprintln!("chela-app: smoke could not mark hidden registration");
                        }
                        return;
                    }
                    activate_chat(&main, attempt, window, port);
                })
                .is_err()
            {
                eprintln!("chela-app: could not dispatch chat activation");
                close(handle, attempt);
            }
        }
        Ok(Some(Err(()))) | Err(_) => {
            let stop = bridge.cycle().close(attempt);
            if let Some(work) = stop {
                shutdown(&bridge, work, Some(handle)).await;
            }
        }
        Ok(None) => {} // Already cancelled before the builder ran.
    }
}

fn close_hidden(window: &tauri::WebviewWindow) {
    if window.destroy().is_err() {
        eprintln!("chela-app: could not destroy the hidden chat window");
    }
}

fn activate_chat(handle: &AppHandle, attempt: Attempt, window: tauri::WebviewWindow, port: u16) {
    let bridge = handle.state::<Bridge>();
    let current = bridge.cycle().is_running(attempt);
    let committed = current && bridge.intent().commit(attempt);
    if !committed {
        #[cfg(debug_assertions)]
        if let Some(path) = std::env::var_os("CHELA_APP_SMOKE_HIDDEN_FILE")
            && window.is_visible().is_ok_and(|v| !v)
            && write_private(&sidecar(&path, "cancelled"), b"hidden").is_err()
        {
            eprintln!("chela-app: smoke could not mark cancelled activation");
        }
        close_hidden(&window);
        return;
    }
    if window.show().is_err() {
        *bridge.intent() = Intent::PendingSetup(attempt);
        close(handle, attempt);
        close_hidden(&window);
        show_error(handle, "could not open the chat window");
        return;
    }
    if let Some(setup) = handle.get_webview_window("setup")
        && setup.destroy().is_err()
    {
        eprintln!("chela-app: could not close the setup window");
    }
    smoke_port(port);
}

fn build_chat(
    handle: &AppHandle,
    attempt: Attempt,
    launch: Url,
) -> Result<tauri::WebviewWindow, ()> {
    // Exercise an actual Tauri build error without a platform-specific webview failure.
    let mut label = attempt.window_label();
    if cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_FAIL_CHAT").is_some() {
        label = "setup".to_owned();
    }
    let origin = launch.clone();
    let reload = launch.clone();
    let injected = Arc::new(AtomicBool::new(false));
    WebviewWindowBuilder::new(handle, label, WebviewUrl::External(launch))
        .title("chela-app")
        .visible(false)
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
        .build()
        // Fixed diagnostic: the native error could echo the launch address.
        .map_err(|_| ())
}

/// Debug builds only: save the check value even if the bridge never opens a window.
fn smoke_check_value(secret: Option<&str>) {
    if !cfg!(debug_assertions) {
        return;
    }
    // The smoke scans app/profile/log dirs for this exact session token afterwards. The file
    // is mode 600 and lives outside those dirs; the value is never printed.
    if let (Some(path), Some(secret)) = (std::env::var_os("CHELA_APP_SMOKE_TOKEN_FILE"), secret) {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        if options
            .open(path)
            .and_then(|mut f| std::io::Write::write_all(&mut f, secret.as_bytes()))
            .is_err()
        {
            eprintln!("chela-app: smoke could not write the check file");
        }
    }
}

fn smoke_port(port: u16) {
    if cfg!(debug_assertions)
        && let Some(path) = std::env::var_os("CHELA_APP_SMOKE_PORT_FILE")
        && std::fs::write(path, port.to_string()).is_err()
    {
        eprintln!("chela-app: smoke could not write the port file");
    }
}

/// Arm before startup so the private fixture can close Setup or quit during the handshake.
fn smoke_actions(handle: &AppHandle, attempt: Attempt) {
    if !cfg!(debug_assertions) {
        return;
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
            let label = match act.trim() {
                "close" => attempt.window_label(),
                "close-setup" => "setup".to_owned(),
                "quit" => return h.exit(0),
                "quit-twice" => {
                    h.exit(7);
                    return h.exit(9);
                }
                "terminal" => return h.exit(RESTART_EXIT_CODE),
                _ => return eprintln!("chela-app: unknown smoke action"),
            };
            match h.get_webview_window(&label) {
                Some(w) if w.close().is_ok() => {}
                _ => eprintln!("chela-app: could not close the smoke window"),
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

pub(super) fn setup_closed(handle: &AppHandle) {
    let bridge = handle.state::<Bridge>();
    let user_close = bridge.intent().setup_closed();
    if user_close {
        #[cfg(debug_assertions)]
        {
            // Exercise the intent veto while the generation is still live.
            let activation = bridge.held_activation.lock().unwrap().take();
            if let Some(activate) = activation {
                activate();
            }
        }
        let stop = bridge.cycle().exit();
        schedule_stop(handle, stop);
        handle.exit(0);
    }
}

/// A chat destruction can only stop the bridge that belonged to that window.
pub(super) fn close(handle: &AppHandle, attempt: Attempt) {
    if !skip_stop() {
        let stop = handle.state::<Bridge>().cycle().close(attempt);
        schedule_stop(handle, stop);
    }
}

fn schedule_stop(handle: &AppHandle, stop: Option<Stop<Running>>) {
    if let Some(work) = stop {
        let h = handle.clone();
        tauri::async_runtime::spawn(async move {
            shutdown(&h.state::<Bridge>(), work, None).await;
        });
    }
}

async fn shutdown(bridge: &Bridge, work: Stop<Running>, report: Option<&AppHandle>) {
    let (running, ticket) = work.into_parts();
    running.shutdown().await;
    let (accepted, exiting) = {
        let mut cycle = bridge.cycle();
        (cycle.stopped(ticket), cycle.is_exiting())
    };
    if accepted {
        bridge.changed.notify_waiters();
        if !exiting && let Some(handle) = report {
            show_error(handle, "could not open the chat window");
        }
    } else {
        eprintln!("chela-app: ignored a stale shutdown acknowledgement");
    }
}

/// Prevent deferrable exit while bridge work drains, without blocking the event loop.
/// The first deferred request owns the eventual reissue and its exit code.
pub fn request_exit(handle: &AppHandle, code: Option<i32>, api: ExitRequestApi) {
    if skip_stop() || code == Some(RESTART_EXIT_CODE) {
        return;
    }
    let bridge = handle.state::<Bridge>();
    bridge.intent().exit();
    let (code, stop) = {
        let mut deferred = bridge
            .deferred
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut cycle = bridge.cycle();
        if let Some(request) = deferred.as_ref() {
            if request.allows(code) {
                return;
            }
            api.prevent_exit();
            if cfg!(debug_assertions)
                && code == Some(9)
                && std::env::var_os("CHELA_APP_SMOKE_HELD_EXIT_FILE").is_some()
            {
                eprintln!("chela-app: smoke held exit 9");
            }
            return;
        }
        let stop = cycle.exit();
        if cycle.is_exited() {
            return;
        }
        api.prevent_exit();
        let code = code.unwrap_or(0);
        *deferred = Some(DeferredExit {
            code,
            replay: false,
        });
        (code, stop)
    };
    schedule_stop(handle, stop);
    if cfg!(debug_assertions)
        && let Some(path) = std::env::var_os("CHELA_APP_SMOKE_HELD_EXIT_FILE")
        && write_private(&path, b"held").is_err()
    {
        eprintln!("chela-app: smoke could not mark the held exit");
    }
    let h = handle.clone();
    tauri::async_runtime::spawn(async move {
        // The bridge handshake can take 10 s. Missing acknowledgements must not make Quit hang
        // forever; terminal exit makes one final bounded attempt without claiming success.
        if tokio::time::timeout(Duration::from_secs(15), h.state::<Bridge>().drained())
            .await
            .is_err()
        {
            eprintln!("chela-app: timed out waiting for bridge drain; attempting terminal exit");
        }
        let main = h.clone();
        if h.run_on_main_thread(move || {
            let bridge = main.state::<Bridge>();
            if let Some(request) = bridge
                .deferred
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_mut()
            {
                request.replay = true;
            }
            main.exit(code);
        })
        .is_err()
        {
            eprintln!("chela-app: could not dispatch the drained exit");
        }
    });
}

/// Terminal exit (including restart) cannot be prevented. Only bridge work is awaited:
/// startup and shutdown use runtime workers, never the native window builder.
/// On timeout we cannot guarantee cleanup before Tauri ends the process.
pub fn terminal_exit(handle: &AppHandle) {
    if skip_stop() {
        return;
    }
    let bridge = handle.state::<Bridge>();
    bridge.intent().exit();
    let stop = bridge.cycle().exit();
    bridge.terminal_startup.notify_one();
    schedule_stop(handle, stop);
    if tauri::async_runtime::block_on(async {
        tokio::time::timeout(EXIT_WAIT, bridge.drained()).await
    })
    .is_err()
    {
        eprintln!("chela-app: bridge did not drain before terminal exit");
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
