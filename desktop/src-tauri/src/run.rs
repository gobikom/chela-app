//! Starts the bridge in-process, opens the chat window on it, and stops it on close/exit.
//! Invariant (iii): the launch URL carries the token; it is only handed to the webview and
//! never formatted, logged or stored. Smoke mode (debug builds) writes the port, a mode-600
//! token file for the scan and test markers; the token is never printed.
//! Invariant (vi), C2b: from `prepare` until chela's confirmed exit one attempt owns the stop
//! capability, through `Life`. Activation, the Chat reveal and every native close or exit run
//! on the main thread; each terminal event records the end before any wait, then stops what
//! it took with a bounded OS wait that needs no Tokio progress.
use crate::{
    diag::{self, Notice},
    life::{Activated, Life, Stop},
    nav,
};
use chela_bridge::app::{self, Config, Ready, Running, Startup, Teardown};
use std::{
    ffi::OsString,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    webview::{NewWindowResponse, PageLoadEvent},
};
use url::Url;

#[derive(Default)]
pub struct Bridge(Life<Startup, Running>);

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

fn life(handle: &AppHandle) -> &Life<Startup, Running> {
    &handle.state::<Bridge>().inner().0
}

/// Main thread (setup hook). `prepare` and the install of its `Startup` are one locked
/// transition; the readiness task holds only `Pending`, never a stop capability.
pub fn start(handle: AppHandle) {
    smoke_act(&handle);
    let cfg = match launch_config() {
        Ok(cfg) => cfg,
        Err(msg) => return show_error(&handle, &msg),
    };
    let pending = match life(&handle).prepare(|| app::prepare(cfg)) {
        Ok(Some(pending)) => pending,
        Ok(None) => return, // an end came first: nothing was spawned
        Err(e) => return show_error(&handle, &e.to_string()),
    };
    tauri::async_runtime::spawn(async move {
        let ready = pending.ready().await.map_err(|e| e.to_string());
        let h = handle.clone();
        if handle
            .run_on_main_thread(move || on_ready(&h, ready))
            .is_err()
        {
            eprintln!("chela-app: the app loop ended before chela was ready");
        }
    });
}

/// Main thread: activate, or end the attempt with the reason on the Setup page.
fn on_ready(handle: &AppHandle, ready: Result<Ready, String>) {
    let life = life(handle);
    let ready = match ready {
        Ok(ready) => ready,
        Err(why) => match life.end() {
            Stop::Nothing => {
                // Already ended: this late failure changes nothing, but it is not silent.
                let why = diag::scrub(&why);
                return eprintln!("chela-app: readiness failed after the attempt ended: {why}");
            }
            stop => return fail(handle, stop, &why),
        },
    };
    let mut launch = None;
    let activated = {
        // `activate` spawns the server: it needs the runtime context, not a `block_on`.
        let rt = tauri::async_runtime::handle();
        let _ctx = rt.inner().enter();
        life.activate(|startup| match startup.activate(ready) {
            Ok(running) => {
                launch = Some((running.url().to_owned(), running.port()));
                Ok(running)
            }
            Err(refused) => Err((refused.startup, refused.error.to_string())),
        })
    };
    match activated {
        Activated::Published => match launch {
            Some((url, port)) => build_chat(handle, &url, port),
            None => fail(handle, life.end(), "the bridge did not report its address"),
        },
        Activated::Refused(startup, why) => fail(handle, Stop::Startup(startup), &why),
        Activated::Late => {} // an end came first: the readiness is dropped
    }
}

/// Main thread, Running published: builds the Chat hidden. Showing it is a later main-thread
/// step (`reveal`), so a Setup close or exit in between is seen first and wins.
fn build_chat(handle: &AppHandle, url: &str, port: u16) {
    let Ok(launch) = Url::parse(url) else {
        return fail(
            handle,
            life(handle).end(),
            "the bridge returned an invalid address",
        );
    };
    let secret = launch
        .fragment()
        .and_then(|f| f.strip_prefix("t="))
        .map(str::to_owned);
    let origin = launch.clone();
    let reload = launch.clone();
    let injected = Arc::new(AtomicBool::new(false));
    let built = WebviewWindowBuilder::new(handle, "chat", WebviewUrl::External(launch))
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
        .build();
    if built.is_err() {
        // Fixed text: the build error may echo the launch address.
        return fail(handle, life(handle).end(), "could not open the chat window");
    }
    schedule_reveal(handle, port, secret);
}

/// Posts `reveal` to the main thread. Debug smoke only: with `CHELA_APP_SMOKE_HOLD_REVEAL`
/// set it first writes `<path>.built` and waits for `<path>`, so the smoke can close Setup
/// while the hidden Chat is registered.
fn schedule_reveal(handle: &AppHandle, port: u16, secret: Option<String>) {
    let h = handle.clone();
    let post = move || {
        let target = h.clone();
        if h.run_on_main_thread(move || reveal(&target, port, secret))
            .is_err()
        {
            eprintln!("chela-app: the app loop ended before the chat window was shown");
        }
    };
    let hold = std::env::var_os("CHELA_APP_SMOKE_HOLD_REVEAL").filter(|_| cfg!(debug_assertions));
    let Some(gate) = hold else { return post() };
    std::thread::spawn(move || {
        if std::fs::write(sidecar(&gate, "built"), b"built").is_err() {
            eprintln!("chela-app: smoke could not write the hold marker");
        }
        while !Path::new(&gate).exists() {
            std::thread::sleep(Duration::from_millis(100));
        }
        post();
    });
}

/// Main thread: shows the hidden Chat only while the attempt is live and Setup is still the
/// visible window, marks the handoff (`revealed`), then closes Setup itself; that close is
/// the expected handoff, not a terminal one. A Setup visibility error ends the attempt.
fn reveal(handle: &AppHandle, port: u16, secret: Option<String>) {
    let life = life(handle);
    let Some(chat) = handle.get_webview_window("chat") else {
        return finish(life.end()); // no Chat: a Setup or Chat close already ended the attempt
    };
    let setup_up = match handle.get_webview_window("setup").map(|w| w.is_visible()) {
        Some(Ok(up)) => up,
        None => false, // Setup is gone: its close already ended the attempt
        Some(Err(e)) => {
            eprintln!("chela-app: {}", diag::scrub(&e.to_string()));
            let stop = life.end();
            destroy(&chat);
            return fail(handle, stop, "could not check the setup window");
        }
    };
    if !life.may_reveal() || !setup_up {
        let stop = life.end();
        destroy(&chat);
        return finish(stop);
    }
    if chat.show().is_err() {
        let stop = life.end();
        destroy(&chat);
        return fail(handle, stop, "could not show the chat window");
    }
    if !life.revealed() {
        return destroy(&chat); // an end arrived while showing; it already stopped chela
    }
    smoke_files(port, secret.as_deref());
    if let Some(setup) = handle.get_webview_window("setup")
        && setup.close().is_err()
    {
        eprintln!("chela-app: could not close the setup window");
        if setup.hide().is_err() {
            eprintln!("chela-app: could not hide the setup window either");
        }
    }
}

fn destroy(chat: &WebviewWindow) {
    if chat.destroy().is_err() {
        eprintln!("chela-app: could not close the chat window");
    }
}

/// Stops what an end already took and shows `why` on the Setup page; an unconfirmed stop is
/// added to it.
fn fail(handle: &AppHandle, stop: Stop<Startup, Running>, why: &str) {
    match halt(stop) {
        None => show_error(handle, why),
        Some(end) => show_error(handle, &format!("{why}; {end}")),
    }
}

/// Stops what an end handed out, bounded, on the calling thread: the OS owner confirms the
/// exit without any runtime progress. `None` once chela is known gone.
fn halt(stop: Stop<Startup, Running>) -> Option<String> {
    let end = match stop {
        Stop::Nothing => return None,
        Stop::Startup(startup) => startup.stop_blocking(EXIT_WAIT),
        Stop::Running(running) => running.stop_blocking(EXIT_WAIT),
    };
    unconfirmed(end)
}

/// `None` when chela's exit was observed or it never spawned; else a diagnostic. Timed out
/// and unconfirmed stay distinct. An observed exit says nothing about the listener.
fn unconfirmed(end: Teardown) -> Option<String> {
    match end {
        Teardown::Exited(_) | Teardown::NotSpawned => None,
        Teardown::TimedOut => Some(format!(
            "chela did not stop within {} s; it may still be running",
            EXIT_WAIT.as_secs()
        )),
        Teardown::Unconfirmed(_) => Some(end.to_string()),
    }
}

/// Debug builds only, armed by env vars the smoke sets: the port file, written once the Chat
/// is shown, and a mode-600 file with the session token for the exact-token scan.
fn smoke_files(port: u16, secret: Option<&str>) {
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
}

/// Debug builds only: a file whose content makes the app close the chat window ("close"),
/// close the setup window ("close-setup") or quit (anything else), so the smoke exercises
/// the real native paths at any stage. Armed when `start` runs.
fn smoke_act(handle: &AppHandle) {
    if !cfg!(debug_assertions) {
        return;
    }
    let Some(path) = std::env::var_os("CHELA_APP_SMOKE_ACT_FILE") else {
        return;
    };
    let h = handle.clone();
    std::thread::spawn(move || {
        let act = loop {
            match std::fs::read_to_string(&path) {
                Ok(s) if !s.is_empty() => break s,
                _ => std::thread::sleep(Duration::from_millis(200)),
            }
        };
        let close = |label: &str| {
            if let Some(w) = h.get_webview_window(label) {
                let _ = w.close();
            }
        };
        match act.trim() {
            "close" => close("chat"),
            "close-setup" => close("setup"),
            _ => h.exit(0),
        }
    });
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

/// `<path>.<ext>`: a sidecar of a smoke file.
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

/// Terminal intent from Chat close or a native exit (main thread): ends the attempt first,
/// then stops what it owned. Idempotent: a replayed exit finds nothing.
pub fn stop(handle: &AppHandle) {
    finish(life(handle).end());
}

/// Setup closed or closing (main thread). After the reveal it is the expected handoff; any
/// earlier close is the user's: terminal, and a hidden Chat is destroyed so it never shows.
pub fn setup_closed(handle: &AppHandle) {
    let Some(stop) = life(handle).setup_closed() else {
        return;
    };
    if let Some(chat) = handle.get_webview_window("chat") {
        destroy(&chat);
    }
    finish(stop);
}

fn finish(stop: Stop<Startup, Running>) {
    if skip_stop() {
        std::mem::forget(stop); // negative control: chela must outlive the app
        return;
    }
    if let Some(end) = halt(stop) {
        eprintln!("chela-app: {}", diag::scrub(&end));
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
    fn timed_out_and_unconfirmed_stay_distinct() {
        assert_eq!(unconfirmed(Teardown::NotSpawned), None);
        let late = unconfirmed(Teardown::TimedOut).expect("timeout is reported");
        assert!(late.contains("did not stop within 5 s"), "{late}");
        let why = unconfirmed(Teardown::Unconfirmed("no exit after kill".into()))
            .expect("unconfirmed is reported");
        assert!(why.contains("not confirmed (no exit after kill)"), "{why}");
        assert_ne!(late, why);
    }

    /// Private fixture: a real child that records its pid and idles, ignoring stdin EOF, so
    /// only the stop path can remove it. Kept pending (no handshake) on purpose. Linux only:
    /// `/proc/<pid>` proves the reap.
    #[cfg(target_os = "linux")]
    #[test]
    fn an_end_while_starting_stops_and_reaps_the_prepared_child() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("temp dir");
        let pidfile = dir.path().join("pid");
        let script = dir.path().join("fake-chela");
        let body = format!(
            "#!/bin/sh\necho $$ > '{}'\nexec sleep 30\n",
            pidfile.display()
        );
        std::fs::write(&script, body).expect("write fixture");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).expect("chmod");
        let cfg = Config {
            chela: script,
            cwd: dir.path().into(),
            model: "smoke-model".into(),
            port: 0,
            ui_dir: None,
        };
        let life = Life::<Startup, Running>::default();
        let pending = life
            .prepare(|| app::prepare(cfg))
            .expect("prepare")
            .expect("idle");
        let mut pid = String::new();
        for _ in 0..100 {
            pid = std::fs::read_to_string(&pidfile).unwrap_or_default();
            if pid.ends_with('\n') {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let proc = format!("/proc/{}", pid.trim());
        assert!(
            !pid.trim().is_empty() && Path::new(&proc).exists(),
            "child never ran"
        );
        assert_eq!(halt(life.end()), None, "the end must be an observed exit");
        assert!(
            !Path::new(&proc).exists(),
            "the child must be reaped, not a zombie"
        );
        assert_eq!(halt(life.end()), None, "a replayed end stops nothing");
        drop(pending);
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
