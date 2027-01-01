//! Starts the bridge in-process, opens the chat window on it, and stops it on close/exit.
//! Invariant (iii): the launch URL carries the token; it is only handed to the webview and
//! never formatted, logged or stored. Smoke mode (debug builds) writes the port, a mode-600
//! token file for the scan and test markers; the token is never printed.
//! Invariant (vi), C2b: one attempt owns the stop capability through `Life`, on the main
//! thread; a terminal event records the end first, then stops what it took (bounded OS wait).
use crate::shutdown::SHUTDOWN;
#[cfg(target_os = "macos")]
use crate::shutdown::{Exit, STOP_WAIT_LIMIT};
use crate::{
    diag::{self, Notice},
    life::{Activated, Life, Stop},
    managed::{LAUNCH_CHECK_WAIT, Managed},
    nav,
    preferences::PreferencesStore,
    settings::{SettingsError, SettingsStore},
    setup_check, setup_cmd, stop_log,
};
#[cfg(all(test, target_os = "linux"))]
use chela_bridge::app::TaskStart;
#[cfg(all(test, target_os = "linux"))]
use chela_bridge::app::{self, Running};
use chela_bridge::wire::ChelaCheck;
use chela_bridge::{
    admission::{AdmissionError, TaskId},
    app::{
        ChelaVersion, ChildObservation, Config, Disposition, Startup, TaskCommand, TaskDriver,
        TaskPending, TaskReady, Teardown, TextSize, Theme, WorkFolder,
    },
};
use std::{
    ffi::OsString,
    fs::OpenOptions,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    webview::{NewWindowResponse, PageLoadEvent},
};
use url::Url;

pub struct Bridge {
    life: Life<Startup, TaskDriver, ChildObservation>,
    managed: Managed,
    shutdown_cutoff: std::sync::OnceLock<Instant>,
    #[cfg(target_os = "linux")]
    pub(crate) uncertain: std::sync::Arc<std::sync::OnceLock<UncertainStop>>,
}

impl Default for Bridge {
    fn default() -> Self {
        Self {
            life: Life::new(Startup::child_observation, ChildObservation::confirmed_gone),
            managed: Managed::default(),
            shutdown_cutoff: Default::default(),
            #[cfg(target_os = "linux")]
            uncertain: Default::default(),
        }
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UncertainStop {
    Deadline,
    Unconfirmed,
}

#[cfg(target_os = "linux")]
impl UncertainStop {
    fn record(first: &std::sync::OnceLock<Self>, end: &Teardown) {
        let outcome = match end {
            Teardown::TimedOut => Self::Deadline,
            Teardown::Unconfirmed(_) => Self::Unconfirmed,
            Teardown::Exited(_) | Teardown::NotSpawned => return,
        };
        let _ = first.set(outcome);
    }
}

#[derive(Clone, Default)]
pub struct Setup(Arc<Mutex<Notice>>);

impl Setup {
    fn notice(&self) -> MutexGuard<'_, Notice> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn pending(&self) -> bool {
        self.notice().pending()
    }
}

/// Why `diag::init` failed, if it did: the app then shows it and never starts the bridge.
pub struct Diag(pub Option<String>);

const PARTIAL: &str = "set CHELA_APP_CHELA, CHELA_APP_CWD and CHELA_APP_MODEL together, or none of them to use config.json (a partial or empty override is not combined with the file)";
pub(crate) const NO_FILE: &str = "no settings: create config.json in the app config directory (see the README), or set CHELA_APP_CHELA, CHELA_APP_CWD and CHELA_APP_MODEL";
const NO_DIR: &str = "the app config directory could not be resolved; set CHELA_APP_CHELA, CHELA_APP_CWD and CHELA_APP_MODEL";
/// Fixed text when the desktop UI bundle is unusable: no configured value or path is formatted.
const NO_UI: &str = "the desktop app needs the built UI: reinstall the app, or set CHELA_APP_UI_DIR to the absolute path of ui/dist (a folder containing a readable index.html), then reopen the app";
/// Installed-build forms of `NO_FILE`, `NO_DIR` and `NO_UI`: an installed build ignores the
/// variables (#229), so its text does not suggest them.
pub(crate) const NO_FILE_INSTALLED: &str =
    "no settings: create config.json in the app config directory (see the README)";
const NO_DIR_INSTALLED: &str = "the app config directory could not be resolved";
const NO_UI_INSTALLED: &str =
    "the desktop app needs the built UI: reinstall the app, then reopen it";
/// The settings-source variables (#229). A bundled build ignores all of them. The
/// `CHELA_APP_SMOKE_*` test hooks are compiled into debug builds only.
const OVERRIDES: [&str; 4] = [
    "CHELA_APP_CHELA",
    "CHELA_APP_CWD",
    "CHELA_APP_MODEL",
    "CHELA_APP_UI_DIR",
];
/// The one fixed log line when a bundled build ignores overrides; only variable names follow it.
const IGNORED: &str = "chela-app: this installed build ignores environment overrides (it reads only config.json and its bundled UI):";
/// How long a close or Quit waits for chela's end: the bridge lets it end by itself for up to 8 s (so it
/// releases its session and the chat can be continued) before it is killed, and the kill must be seen within this.
const EXIT_WAIT: Duration = Duration::from_secs(10);
/// Fixed text for a readiness worker that panicked or was aborted: its payload is never formatted.
const WORKER_FAILED: &str = "the readiness task failed before chela was ready";
/// Debug smoke holds release on their own after this, so a dead smoke never pins the app.
const HOLD_MAX: Duration = Duration::from_secs(60);
/// Chat web viewport (logical width, height) when the window opens; the title bar is outside it.
const CHAT_SIZE: (f64, f64) = (1280., 800.);
/// The smallest web viewport the Chat window can be resized to; the UI shell lays out from here.
const CHAT_MIN: (f64, f64) = (960., 640.);
/// macOS: keeps the content view (and the webview) below the title bar; see `build_chat`.
#[cfg(target_os = "macos")]
const CHAT_TITLE_BAR: tauri::TitleBarStyle = tauri::TitleBarStyle::Transparent;
/// No saved preference follows the computer, like System: native chrome is left unforced (#387).
fn native_theme(theme: Option<Theme>) -> Option<tauri::Theme> {
    match theme.unwrap_or(Theme::System) {
        Theme::Dark => Some(tauri::Theme::Dark),
        Theme::Light => Some(tauri::Theme::Light),
        Theme::System => None,
    }
}

const CHAT_BG_LIGHT: tauri::webview::Color = tauri::webview::Color(250, 250, 248, 255);
const CHAT_BG_DARK: tauri::webview::Color = tauri::webview::Color(12, 12, 12, 255);

fn chat_background(
    saved: Option<Theme>,
    system_theme: impl FnOnce() -> Option<tauri::Theme>,
) -> tauri::webview::Color {
    match native_theme(saved).or_else(system_theme) {
        Some(tauri::Theme::Light) => CHAT_BG_LIGHT,
        _ => CHAT_BG_DARK,
    }
}

/// The Setup window's native look before its first frame (#387): the saved Theme's native theme,
/// and its background when the Theme fixes one. Dark and Light fix both; System and nothing saved
/// leave the theme unforced and the background to the system (`None`: derived once the window
/// exists, see `build_setup_window`).
fn setup_look(saved: Option<Theme>) -> (Option<tauri::Theme>, Option<tauri::webview::Color>) {
    let theme = native_theme(saved);
    let background = theme.map(|t| match t {
        tauri::Theme::Light => CHAT_BG_LIGHT,
        _ => CHAT_BG_DARK,
    });
    (theme, background)
}

/// The window a second launch brings forward (#408): the Chat once it has been shown (visible, or
/// minimized so `unminimize` runs), else the Setup window (setup mode, or the Chat before the
/// reveal, when it is hidden and not minimized), else nothing yet.
fn focus_label(
    chat_visible: bool,
    chat_minimized: bool,
    setup_present: bool,
) -> Option<&'static str> {
    if chat_visible || chat_minimized {
        Some("chat")
    } else if setup_present {
        Some("setup")
    } else {
        None
    }
}

/// Single-instance callback (#408): show, unminimize and focus the existing window. Another launch
/// carries a command line and a folder, and neither is read here: they are never acted on or logged.
pub(crate) fn focus_existing(handle: &AppHandle) {
    if SHUTDOWN.quitting() {
        return; // the windows stay hidden until the app is gone
    }
    let chat = handle.get_webview_window("chat");
    let setup = handle.get_webview_window("setup");
    let flag = |check: fn(&WebviewWindow) -> tauri::Result<bool>| {
        chat.as_ref().is_some_and(|w| check(w).unwrap_or(false))
    };
    let target = match focus_label(
        flag(WebviewWindow::is_visible),
        flag(WebviewWindow::is_minimized),
        setup.is_some(),
    ) {
        Some("chat") => chat,
        Some(_) => setup,
        None => None,
    };
    if let Some(window) = target {
        // Best effort: a window that is closing has nothing to focus.
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Builds the Setup window from its config entry (`create: false` in tauri.conf.json), hidden, with
/// the saved Theme's native theme and background, then shows it: its first frame is never the other
/// palette, title bar included. Tauri APIs only.
pub(crate) fn build_setup_window(handle: &AppHandle) -> tauri::Result<()> {
    let config = setup_window_config(&handle.config().app.windows)?;
    let saved = setup_cmd::saved_theme(handle);
    let (theme, background) = setup_look(saved);
    let mut builder = WebviewWindowBuilder::from_config(handle, &config)?
        .theme(theme)
        .visible(false);
    if let Some(color) = background {
        builder = builder.background_color(color);
    }
    let window = builder.build()?;
    if background.is_none() {
        // System / nothing saved. On Linux tao already asked the desktop portal for the appearance
        // while building the window, and a stalled portal makes a second synchronous query block
        // Setup for up to ~5 s. So there the window keeps the dark fallback (`chat_background`'s
        // own answer when the system says nothing) and the page, which follows the system
        // appearance itself, paints over it at once. Elsewhere the query is local and cheap.
        #[cfg(target_os = "linux")]
        let system = || None;
        #[cfg(not(target_os = "linux"))]
        let system = || window.theme().ok();
        set_chat_background(&window, chat_background(saved, system));
    }
    window.show()
}

/// The fixed text of the error when `tauri.conf.json` has no `setup` window (never a detail).
const SETUP_WINDOW_MISSING: &str = "the setup window is missing from the app config";

/// The `setup` entry of the window config. Without it, startup would go on with no window to show
/// an error or hand off from, so it fails with a fixed text instead.
fn setup_window_config(
    windows: &[tauri::utils::config::WindowConfig],
) -> tauri::Result<tauri::utils::config::WindowConfig> {
    windows
        .iter()
        .find(|w| w.label == "setup")
        .cloned()
        .ok_or_else(|| {
            tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                SETUP_WINDOW_MISSING,
            ))
        })
}

#[derive(Debug, PartialEq)]
enum ThemeChange {
    Reassert(tauri::Theme),
    Background(tauri::webview::Color),
}

fn theme_change_action(saved: Option<Theme>, reported: tauri::Theme) -> Option<ThemeChange> {
    match native_theme(saved) {
        Some(theme) if theme != reported => Some(ThemeChange::Reassert(theme)),
        // set_theme can emit its own ThemeChanged; the matching event is already handled.
        Some(_) => None,
        None => Some(ThemeChange::Background(chat_background(saved, || {
            Some(reported)
        }))),
    }
}

fn set_chat_theme(chat: &WebviewWindow, theme: Option<tauri::Theme>) {
    if chat.set_theme(theme).is_err() {
        stop_log::warning("chela-app: could not update the window theme\n".into());
    }
}

fn set_chat_background(chat: &WebviewWindow, color: tauri::webview::Color) {
    // Tauri's combined setter updates both the window and the webview.
    if chat.set_background_color(Some(color)).is_err() {
        stop_log::warning("chela-app: could not update the chat background\n".into());
    }
}

pub(crate) fn chat_theme_changed(handle: &AppHandle, reported: tauri::Theme) {
    let saved = managed(handle).appearance().0;
    if let Some(chat) = handle.get_webview_window("chat") {
        let action = theme_change_action(saved, reported);
        #[cfg(debug_assertions)]
        {
            let skipped =
                matches!(action, Some(ThemeChange::Reassert(_))) && smoke_skip_theme_reassert();
            if smoke_theme_trace_enabled() {
                #[cfg(target_os = "linux")]
                let gtk_dark = smoke_gtk_dark();
                #[cfg(not(target_os = "linux"))]
                let gtk_dark = None;
                smoke_theme_status(&theme_trace(reported, action.as_ref(), skipped, gtk_dark));
            }
            if skipped {
                return;
            }
        }
        match action {
            Some(ThemeChange::Reassert(theme)) => set_chat_theme(&chat, Some(theme)),
            Some(ThemeChange::Background(color)) => set_chat_background(&chat, color),
            None => {}
        }
    }
}

/// Tao's Linux portal path ignores `preferred_theme` (#308). System has no value to hold.
#[cfg(any(target_os = "linux", test))]
fn gtk_dark_hold(saved: Option<Theme>, current_dark: bool) -> Option<bool> {
    native_theme(saved)
        .map(|theme| theme == tauri::Theme::Dark)
        .filter(|&dark| dark != current_dark)
}

/// Restore GTK's display-wide preference synchronously, before the next frame can paint.
/// The GTK signal reads Managed, so callers must not hold its lock across a GTK theme change.
#[cfg(target_os = "linux")]
fn hold_gtk_theme(handle: &AppHandle) {
    use gtk::prelude::*;

    #[cfg(debug_assertions)]
    if smoke_skip_theme_reassert() {
        return;
    }

    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let Some(settings) = gtk::Settings::default() else {
            stop_log::warning("chela-app: could not hold the window theme\n".into());
            return;
        };
        let handle = handle.clone();
        settings.connect_gtk_application_prefer_dark_theme_notify(move |s| {
            let saved = managed(&handle).appearance().0;
            if let Some(dark) = gtk_dark_hold(saved, s.is_gtk_application_prefer_dark_theme()) {
                s.set_gtk_application_prefer_dark_theme(dark);
            }
        });
    });
}

/// One complete source per launch: the three core environment values, else `config.json`.
/// The list is `config.json`'s extra `models` (always empty from the environment).
/// A bundled build (#229) reads only `config.json` and its bundled UI; see `bundled_build`.
pub fn launch_config(handle: &AppHandle) -> Result<(Config, Vec<String>), String> {
    let bundled = bundled_build();
    let get = settings_env(bundled, |k| std::env::var_os(k), stop_log::warning);
    launch_config_from(
        get,
        || handle.path().app_config_dir().map_err(|_| ()),
        || bundled_ui_dir(handle),
    )
    .map_err(|e| for_build(e, bundled))
}

/// Compile time, not a runtime flag (#229): `true` when the `tauri` crate was built with its
/// `custom-protocol` feature, which the Tauri CLI enables for `tauri build` (the `.app`/`.dmg`)
/// and not for `tauri dev` or a plain `cargo build`/`cargo run`/`cargo test` (dev and smoke).
const fn bundled_build() -> bool {
    !tauri::is_dev()
}

/// The environment lookup a launch uses. A dev build gets `get` unchanged. A bundled build gets
/// nothing for every key, and `warn` receives one fixed line naming (never valuing) each
/// settings variable that was set, even to an empty value.
fn settings_env(
    bundled: bool,
    get: impl Fn(&str) -> Option<OsString>,
    warn: impl FnOnce(String),
) -> impl Fn(&str) -> Option<OsString> {
    if bundled {
        let set: Vec<&str> = OVERRIDES.into_iter().filter(|k| get(k).is_some()).collect();
        if !set.is_empty() {
            warn(format!("{IGNORED} {}\n", set.join(" ")));
        }
    }
    move |k: &str| if bundled { None } else { get(k) }
}

/// The launch read `config.json`: a bundled build always does; a dev build only when none of the
/// core variables is set (a set one, even empty, is never combined with the file).
fn reads_config_file() -> bool {
    bundled_build()
        || ["CHELA_APP_CHELA", "CHELA_APP_CWD", "CHELA_APP_MODEL"]
            .iter()
            .all(|k| std::env::var_os(k).is_none())
}

/// A bundled build's launch errors do not suggest the variables it ignores.
fn for_build(msg: String, bundled: bool) -> String {
    if !bundled {
        return msg;
    }
    match msg.as_str() {
        NO_FILE => NO_FILE_INSTALLED.into(),
        NO_DIR => NO_DIR_INSTALLED.into(),
        NO_UI => NO_UI_INSTALLED.into(),
        _ => msg,
    }
}

/// `config_dir` is only called when no core variable is set. `bundled_ui` is only called when
/// `CHELA_APP_UI_DIR` is unset or empty: the variable always wins. Nothing here writes or creates
/// files. `get` is `settings_env`'s lookup, so in a bundled build no variable is ever seen.
fn launch_config_from(
    get: impl Fn(&str) -> Option<OsString>,
    config_dir: impl FnOnce() -> Result<PathBuf, ()>,
    bundled_ui: impl FnOnce() -> Option<PathBuf>,
) -> Result<(Config, Vec<String>), String> {
    const CORE: [&str; 3] = ["CHELA_APP_CHELA", "CHELA_APP_CWD", "CHELA_APP_MODEL"];
    let var = |k: &str| get(k).filter(|v| !v.is_empty());
    let ui_dir = var("CHELA_APP_UI_DIR")
        .map(PathBuf::from)
        .or_else(bundled_ui);
    let set = CORE.iter().filter(|k| get(k).is_some()).count();
    if set == CORE.len() && CORE.iter().all(|k| var(k).is_some()) {
        let [chela, cwd, model] = CORE.map(|k| var(k).expect("checked"));
        let config = Config {
            chela: chela.into(),
            cwd: cwd.into(),
            model: model.to_string_lossy().into_owned(),
            port: 0,
            ui_dir,
            launch_env: Some(crate::keys::launch_env()),
        };
        return Ok((config, Vec::new()));
    }
    if set > 0 {
        return Err(PARTIAL.into());
    }
    let dir = config_dir().map_err(|()| NO_DIR.to_string())?;
    let store = SettingsStore::new(dir.join("config.json")).map_err(describe)?;
    let settings = store.load().map_err(describe)?.ok_or(NO_FILE)?;
    settings.validate().map_err(describe)?;
    let config = Config {
        chela: settings.executable,
        cwd: settings.working_directory,
        model: settings.model,
        port: 0,
        ui_dir,
        launch_env: Some(crate::keys::launch_env()),
    };
    Ok((config, settings.models))
}

/// The built UI shipped inside the running macOS app bundle (`Contents/Resources/ui`), the only
/// UI a bundled build uses (#229: it ignores `CHELA_APP_UI_DIR`). `None` outside a bundled
/// (CLI-built, `custom-protocol`) macOS build, so `cargo run`/`cargo test` behave exactly as before. The result still goes through
/// `check_ui`; any failure there is the fixed `NO_UI` text.
fn bundled_ui_dir(handle: &AppHandle) -> Option<PathBuf> {
    if !cfg!(target_os = "macos") || !bundled_build() {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let resources = handle.path().resource_dir().ok()?;
    ui_in_bundle(&exe, &resources)
}

/// Trust boundary for the bundled UI (plan D2): the executable must sit at `<X>.app/Contents/MacOS/`
/// (checked on the canonical path), the resolved resource dir must be that bundle's own
/// `Contents/Resources`, and `ui` must canonicalize to a folder strictly inside it (a `ui` symlink
/// leading out of the bundle is refused). Anything else is `None`. Reads metadata only. A
/// symlinked launcher never gets here in practice: on macOS Tauri's `resource_dir` refuses an
/// executable path containing a symlink, so `bundled_ui_dir` is `None` (fails closed, `NO_UI`).
fn ui_in_bundle(exe: &Path, resource_dir: &Path) -> Option<PathBuf> {
    let exe = exe.canonicalize().ok()?;
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    let is_app = Path::new(app.file_name()?)
        .extension()
        .is_some_and(|e| e == "app");
    if macos.file_name()? != "MacOS" || contents.file_name()? != "Contents" || !is_app {
        return None;
    }
    let resources = contents.join("Resources").canonicalize().ok()?;
    if !resources.starts_with(app) || resource_dir.canonicalize().ok()? != resources {
        return None;
    }
    let ui = resources.join("ui").canonicalize().ok()?;
    (ui != resources && ui.starts_with(&resources) && ui.is_dir()).then_some(ui)
}

/// The app-owned `preferences.json` in the app config folder, next to `config.json` (plan D8),
/// whatever the launch source. `None` when the folder cannot be resolved: nothing is remembered.
fn preferences_store(handle: &AppHandle) -> Option<PreferencesStore> {
    let dir = handle.path().app_config_dir().ok()?;
    dir.is_absolute().then(|| PreferencesStore::in_dir(&dir))
}

/// Desktop launch only (the bridge/CLI keep their API-only mode): `index.html` under the resolved
/// UI directory must be a readable regular file. Every failure is the one fixed `NO_UI` text, so
/// neither the value nor the path reaches the page. Launch-time check only: `metadata` runs before
/// `open`, so a FIFO or device already named `index.html` is refused without being opened; a file
/// swapped in after the check is not guarded against.
fn check_ui(ui_dir: Option<&Path>) -> Result<(), String> {
    let index = ui_dir.ok_or(NO_UI)?.join("index.html");
    match std::fs::metadata(&index) {
        Ok(m) if m.is_file() && std::fs::File::open(&index).is_ok() => Ok(()),
        _ => Err(NO_UI.into()),
    }
}

/// Fixed text per settings error kind: no record data, path, URL or OS message from reading or
/// validating the file reaches the page. A later spawn failure is reported by the bridge as before.
fn describe(e: SettingsError) -> String {
    match e {
        SettingsError::InvalidExecutable => "config.json: executable is not a runnable file",
        SettingsError::InvalidWorkingDirectory => {
            "config.json: working_directory is not a directory"
        }
        SettingsError::InvalidModel => "config.json: model is not valid",
        SettingsError::InvalidModels => {
            "config.json: models has an invalid id or more than 7 entries"
        }
        SettingsError::UnsupportedPath => {
            "config.json: a path is not supported or the settings location is unusable"
        }
        SettingsError::TooLarge => "config.json is too large",
        SettingsError::Read(_) => "config.json could not be read",
        SettingsError::Inspect(_) => {
            "config.json: executable or working_directory could not be checked"
        }
        // Save-only variants cannot occur while loading or validating at startup.
        SettingsError::InvalidRecord
        | SettingsError::Encode
        | SettingsError::Stage(_)
        | SettingsError::Staged { .. } => "config.json is not a valid settings record",
    }
    .into()
}

pub(crate) fn life(handle: &AppHandle) -> &Life<Startup, TaskDriver, ChildObservation> {
    &handle.state::<Bridge>().inner().life
}

pub(crate) fn managed(handle: &AppHandle) -> &Managed {
    &handle.state::<Bridge>().inner().managed
}

/// The notifier's view of this session's saved `notifications` preference (#277).
pub(crate) fn notifications_on(handle: &AppHandle) -> bool {
    managed(handle).notifications_on()
}

/// Main thread: `prepare` installs `Startup` under the lock; the task holds only `Pending`.
pub fn start(handle: AppHandle) {
    smoke_act(&handle);
    if cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_HOLD_BRIDGE_START").is_some() {
        post_held("CHELA_APP_SMOKE_HOLD_BRIDGE_START", move || {
            let target = handle.clone();
            if handle
                .run_on_main_thread(move || start_bridge(target))
                .is_err()
            {
                stop_log::warning(
                    "chela-app: the app loop ended before bridge preparation\n".into(),
                );
            }
        });
        return;
    }
    start_after_keys(handle);
}

/// Moves keys an earlier version saved in the Keychain into the key file (once, macOS), then reads the
/// saved API keys from the file before the first task starts, off the main thread (a locked Keychain
/// may show a system prompt during the move). The remembered model is not
/// known yet, so every provider's key is staged; the start takes only its own model's. A read
/// error stages nothing and the app starts without keys (fail closed). Where keys are not offered
/// it starts at once.
fn start_after_keys(handle: AppHandle) {
    if !crate::keys::supported() {
        return start_bridge(handle);
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::keys::sweep_at_startup();
        crate::keys::migrate_once();
        crate::keys::stage_for(&crate::keys::KeyProvider::ALL);
        let target = handle.clone();
        if handle
            .run_on_main_thread(move || start_bridge(target))
            .is_err()
        {
            stop_log::warning("chela-app: the app loop ended before bridge preparation\n".into());
        }
    });
}

/// Also the in-app setup's start after it saved `config.json` (`setup_cmd::setup_save`): the
/// launch had stopped before `prepare`, so `Life` is still idle.
pub(crate) fn start_bridge(handle: AppHandle) {
    // Keys staged for this launch live until its task is prepared, or it is given up.
    let staged = StagedKeys;
    let (cfg, models) = match launch_config(&handle) {
        Ok(launch) => launch,
        Err(msg) => {
            show_error(&handle, &msg);
            // The fixed text above stays in `#status` (and the log); the page shows the form.
            if let Some(need) = setup_cmd::need_for(&msg) {
                setup_cmd::needed(&handle, need);
            }
            return;
        }
    };
    // Before `prepare`: an unusable UI bundle must not create a child, port or token.
    if let Err(msg) = check_ui(cfg.ui_dir.as_deref()) {
        return show_error(&handle, &for_build(msg, bundled_build()));
    }
    // The configured executable, for a sign-in failure's commands (`setup_cmd::sign_in_help`).
    let chela = cfg.chela.clone();
    // The one `doctor` run of this start, before `prepare` takes the lifecycle lock.
    check_off_thread(chela.clone(), LAUNCH_CHECK_WAIT, move |checked| {
        let target = handle.clone();
        if handle
            .run_on_main_thread(move || {
                let _staged = staged;
                launch(target, cfg, models, chela, checked);
            })
            .is_err()
        {
            stop_log::warning("chela-app: the app loop ended before bridge preparation\n".into());
        }
    });
}

struct StagedKeys;

impl Drop for StagedKeys {
    fn drop(&mut self) {
        crate::keys::stage().clear();
    }
}

/// Asks chela on a worker, holding no lock, and hands the answer to `then`.
pub(crate) fn check_off_thread(
    chela: PathBuf,
    wait: Duration,
    then: impl FnOnce(ChelaCheck) + Send + 'static,
) {
    tauri::async_runtime::spawn_blocking(move || {
        then(chela_bridge::app::check_chela(&chela, wait));
    });
}

/// Prepares the launch task from the check's answer. `Ok(None)`: an end (a close, a quit) came
/// first and nothing was spawned.
pub(crate) fn prepare_launch(
    life: &Life<Startup, TaskDriver, ChildObservation>,
    managed: &Managed,
    cfg: Config,
    models: &[String],
    store: impl FnOnce() -> Option<PreferencesStore>,
    checked: ChelaCheck,
) -> Result<Option<TaskPending>, AdmissionError<Box<dyn std::error::Error + Send + Sync>>> {
    life.prepare(|| {
        let rt = tauri::async_runtime::handle();
        let _runtime = rt.inner().enter();
        managed.start(cfg, models, store())?;
        // The remembered Safety and model (plan D6); nothing remembered is `TaskStart::default()`.
        // The setting is read now, after the check.
        let start = managed.launch_start_checked(Some(checked));
        managed.prepare(start)
    })
}

/// The rest of [`start_bridge`], on the main thread once chela was asked.
fn launch(
    handle: AppHandle,
    cfg: Config,
    models: Vec<String>,
    chela: PathBuf,
    checked: ChelaCheck,
) {
    let store = || preferences_store(&handle);
    let supports_pictures =
        chela_bridge::app::current_check(&chela, checked.clone()).supports_prompt_files();
    let pending = match prepare_launch(
        life(&handle),
        managed(&handle),
        cfg,
        &models,
        store,
        checked,
    ) {
        Ok(Some(pending)) => pending,
        Ok(None) => return, // an end came first: nothing was spawned
        Err(AdmissionError::Prepare(e)) => {
            managed(&handle).close_listener();
            let msg = e.to_string();
            show_error(&handle, &msg);
            // The bridge refused the configured work folder: `Life` has ended, so the form
            // saves a new folder and the person reopens the app (defence in depth: setup
            // already applies the same policy before it saves).
            if let Some(failure) = setup_cmd::refused_launch(&msg) {
                setup_cmd::failed_with(&handle, failure, reads_config_file());
            }
            return;
        }
        Err(AdmissionError::Quitting) => return,
        Err(AdmissionError::AtCapacity | AdmissionError::GenerationExhausted) => {
            return show_error(&handle, "could not reserve the initial task");
        }
    };
    if let Some(id) = life(&handle).initial_id() {
        observe_task_terminal(&handle, id);
    }
    managed(&handle).publish(life(&handle));
    schedule_ask_check(handle.clone());
    schedule_management(handle.clone());
    if supports_pictures {
        let handle = handle.clone();
        let chela = chela.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let names = managed(&handle).picture_model_names();
            let pictures =
                chela_bridge::wire::model_pictures(&chela, &names, Duration::from_secs(3));
            managed(&handle).set_picture_models(pictures);
            managed(&handle).publish(life(&handle));
        });
    }
    // The worker's JoinHandle is awaited, never dropped: a panic still reaches `on_ready`. The
    // supervisor below is unobserved; an app exit ends `Life`, which stops what it still holds.
    let worker =
        tauri::async_runtime::spawn(
            async move { pending.ready().await.map_err(|e| e.to_string()) },
        );
    tauri::async_runtime::spawn(async move {
        let ready = observe(worker).await;
        let failed = ready.as_ref().err().map(|e| diag::scrub(e));
        let mut too_old = false;
        let sign_in = match &ready {
            Err(why) if reason_code(why) == "sign_in_required" => {
                // Blocking (a bounded `chela --version` for Grok): off the async workers.
                tauri::async_runtime::spawn_blocking(move || setup_cmd::sign_in_help(&chela))
                    .await
                    .ok()
            }
            Err(why) if setup_cmd::failure_for(why) == setup_cmd::Failure::Other => {
                // A cause-free failure of a launch from the saved settings: is the saved chela too
                // old? The Setup inspection (blocking, bounded): off the async workers.
                let why = why.clone();
                let saved = reads_config_file();
                too_old = tauri::async_runtime::spawn_blocking(move || {
                    setup_cmd::launch_failure_is_too_old(&why, saved, || {
                        setup_cmd::inspect_chela(&chela, setup_cmd::VERSION_WAIT).0
                    })
                })
                .await
                .unwrap_or(false);
                None
            }
            _ => None,
        };
        post_held("CHELA_APP_SMOKE_HOLD_READY", move || {
            let h = handle.clone();
            if handle
                .run_on_main_thread(move || on_ready(&h, ready, sign_in, too_old))
                .is_err()
            {
                let why = failed.map(|f| format!(": {f}")).unwrap_or_default();
                stop_log::warning(format!(
                    "chela-app: the app loop ended before chela was ready{why}\n"
                ));
            }
        });
    });
}

/// The readiness result, or the fixed `WORKER_FAILED` when the worker panicked or was aborted.
async fn observe<T>(
    worker: tauri::async_runtime::JoinHandle<Result<T, String>>,
) -> Result<T, String> {
    match worker.await {
        Ok(ready) => ready,
        Err(e) => {
            // Fixed cause only: the payload is never formatted.
            let cause = match &e {
                tauri::Error::JoinError(j) if j.is_cancelled() => "was cancelled",
                _ => "panicked",
            };
            stop_log::warning(format!("chela-app: the readiness worker {cause}\n"));
            Err(WORKER_FAILED.into())
        }
    }
}

/// Main thread: activate, or end the attempt with the reason on the Setup page.
/// `sign_in`: the help for a `sign_in_required` failure ([`setup_cmd::sign_in_help`]).
/// `too_old`: the configured chela is too old (a generic failure then says so).
fn on_ready(
    handle: &AppHandle,
    ready: Result<TaskReady, String>,
    sign_in: Option<setup_cmd::SignInHelp>,
    too_old: bool,
) {
    let life = life(handle);
    let ready = match ready {
        Ok(ready) => ready,
        Err(why) => match life.end() {
            Stop::Nothing => {
                // Already ended: this late failure changes nothing, but it is not silent.
                let why = diag::scrub(&why);
                smoke_status("ready failed-late");
                return stop_log::warning(format!(
                    "chela-app: readiness failed after the attempt ended: {why}\n"
                ));
            }
            stop => {
                if cfg!(debug_assertions)
                    && matches!(&stop, Stop::Startup(_))
                    && why.starts_with("unsupported chela version ")
                {
                    smoke_notice_status("owned startup version rejected");
                }
                // Before the bounded stop wait: the page turns plain at once (#227).
                setup_cmd::failed(handle, &why, reads_config_file(), sign_in, too_old);
                return fail(handle, stop, &why);
            }
        },
    };
    let Some(id) = life.initial_id() else {
        smoke_status("ready late");
        return;
    };
    let version = ready.chela_version();
    let mut cwd = None;
    let activated = {
        // Attaching starts the task controller and requires the runtime context.
        let rt = tauri::async_runtime::handle();
        let _ctx = rt.inner().enter();
        life.activate(|startup| {
            cwd = startup.canonical_work_folder().map(Path::to_path_buf);
            managed(handle).attach(id, startup, ready)
        })
    };
    smoke_status(match &activated {
        Activated::Published => "ready published",
        Activated::Refused(..) => "ready refused",
        Activated::Late => "ready late",
    });
    match activated {
        Activated::Published => match managed(handle).launch() {
            Some((url, port)) => {
                managed(handle).publish(life);
                build_chat(handle, &url, port);
                if let Some(cwd) = cwd {
                    schedule_setup_check(handle.clone(), cwd, version);
                }
            }
            None => fail(handle, life.end(), "the bridge did not report its address"),
        },
        Activated::Refused(startup, why) => fail(handle, Stop::Startup(startup), &why),
        // An end came first: the readiness is dropped (its startup was already stopped).
        Activated::Late => {
            stop_log::warning("chela-app: chela became ready after the attempt ended\n".into())
        }
    }
}

/// Where the setup check reads `config.json`, and whether it does at all (not in a dev env).
pub(crate) fn setup_config_dir(handle: &AppHandle) -> (Option<PathBuf>, bool) {
    let reads_file = reads_config_file();
    let config_dir = reads_file
        .then(|| handle.path().app_config_dir().ok())
        .flatten();
    (config_dir, reads_file)
}

/// Asks chela off the main thread whether it can ask before running commands, and publishes a
/// changed answer: after launch, and after each start (a replaced chela, or one that refused).
/// A chela that gives no answer is asked again until it does.
fn schedule_ask_check(handle: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let ask = || {
            let app = handle.clone();
            async move {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    if managed(&app).refresh_ask_availability(LAUNCH_CHECK_WAIT) {
                        managed(&app).publish(life(&app));
                    }
                })
                .await;
            }
        };
        managed(&handle)
            .check_ask_until_answered(ask, tokio::time::sleep)
            .await;
    });
}

fn schedule_setup_check(handle: AppHandle, cwd: PathBuf, version: Option<ChelaVersion>) {
    let (config_dir, reads_file) = setup_config_dir(&handle);
    managed(&handle).set_setup_inputs(crate::managed::SetupInputs {
        cwd: cwd.clone(),
        version,
    });
    tauri::async_runtime::spawn(async move {
        let Some(check) = setup_check::gather(config_dir, reads_file, cwd, version).await else {
            return;
        };
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if managed(&app).set_setup_check(check) {
                managed(&app).publish(life(&app));
            }
        });
    });
}

/// How long the `doctor` run of a queued task start may take: inside the management command's 2-second receipt wait.
const QUEUED_CHECK_WAIT: Duration = Duration::from_millis(1500);

fn schedule_management(handle: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_millis(20));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            match managed(&handle).has_queued() {
                None => return,
                Some(false) => continue,
                Some(true) => {}
            }
            // A task start's key is read here, off the acting thread and outside the lifecycle and
            // session locks (file I/O). The claim below still
            // checks lease and deadline, so a start that went away first never takes the key.
            // The `doctor` run of that start is made here too: the start itself holds the lock of
            // the task list, which closing another task takes.
            let mut checked = None;
            if let Some(model) = managed(&handle).queued_start_model() {
                if let Some(provider) = crate::keys::KeyProvider::of_model(&model) {
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        crate::keys::stage_for(&[provider]);
                    })
                    .await;
                }
                let app = handle.clone();
                checked = tauri::async_runtime::spawn_blocking(move || {
                    managed(&app).check_chela(QUEUED_CHECK_WAIT)
                })
                .await
                .ok()
                .flatten();
            }
            let (finished, wait) = tokio::sync::oneshot::channel();
            let app = handle.clone();
            if handle
                .run_on_main_thread(move || {
                    // A delayed callback never owns a stale reservation. Claim, check
                    // the mailbox deadline, apply and complete on the acting thread.
                    let ran =
                        managed(&app).run_next(|command| apply_management(&app, command, checked));
                    // A staged key lives for this one callback, whether or not a task started.
                    crate::keys::stage().clear();
                    if ran == Some(false) {
                        // The action ran but its lease or deadline was gone first.
                        stop_log::warning(
                            "chela-app: task intent finished after its lease ended\n".into(),
                        );
                    }
                    let _ = finished.send(());
                })
                .is_err()
                || wait.await.is_err()
            {
                stop_log::warning("chela-app: task dispatcher lost the application loop\n".into());
                return;
            }
        }
    });
}

/// The queued start with what its check found. Never `None`: the start would then run `doctor`
/// on the main thread and under the lifecycle lock. No answer refuses a task that must ask.
pub(crate) fn with_check(
    start: &chela_bridge::app::TaskStart,
    checked: Option<ChelaCheck>,
) -> chela_bridge::app::TaskStart {
    chela_bridge::app::TaskStart {
        checked: Some(checked.unwrap_or_default()),
        ..start.clone()
    }
}

fn apply_management(
    handle: &AppHandle,
    command: &TaskCommand,
    checked: Option<ChelaCheck>,
) -> Disposition {
    match command {
        TaskCommand::Create { request, start } => {
            if let Some(model) = &start.model
                && !managed(handle).offers(model)
            {
                // The code only, never the model id (#21).
                stop_log::warning("chela-app: task model not offered\n".into());
                return Disposition::Denied;
            }
            let attachments = &managed(handle).attachment_scopes;
            let draft = start.attachment_draft.as_deref().zip(start.folder.as_ref());
            if start.attachment_draft.is_some()
                && !draft
                    .is_some_and(|(scope, folder)| attachments.matches_draft(scope, folder.path()))
            {
                return Disposition::Denied;
            }
            let recheck = || schedule_ask_check(handle.clone());
            let start = with_check(start, checked);
            match managed(handle).create_task(life(handle), request.value(), &start, recheck) {
                Ok((id, pending)) => {
                    // Retire the draft before publishing the new id. A late picker result from
                    // Home cannot add bytes after the move. If the draft disappeared, stop this
                    // unactivated child rather than silently dropping pictures.
                    if let Some((scope, folder)) = draft
                        && attachments
                            .promote(
                                scope,
                                folder.path(),
                                id.value(),
                                managed(handle).prompt_files().as_deref(),
                            )
                            .is_err()
                    {
                        if let Some((_, stop)) = life(handle).close_task(id.value()) {
                            request_task_stop(&stop);
                            finish_task(handle.clone(), id, stop);
                        }
                        return Disposition::Denied;
                    }
                    observe_task_terminal(handle, id);
                    managed(handle).publish(life(handle));
                    await_task(handle.clone(), id, pending, start.folder.clone());
                    Disposition::Accepted
                }
                Err(answer) => answer,
            }
        }
        TaskCommand::Preferences { .. } => {
            let preferences = managed(handle);
            let before = preferences.appearance().0;
            let disposition = preferences.apply_preferences_command(life(handle), command);
            // A refused save leaves memory alone. A disk failure still keeps the choice in memory.
            if before != preferences.appearance().0 {
                let app = handle.clone();
                if handle
                    .run_on_main_thread(move || {
                        if let Some(chat) = app.get_webview_window("chat") {
                            // Use the latest choice if another save arrived before this callback.
                            let saved = managed(&app).appearance().0;
                            set_chat_theme(&chat, native_theme(saved));
                            let color = chat_background(saved, || chat.theme().ok());
                            set_chat_background(&chat, color);
                        }
                    })
                    .is_err()
                {
                    stop_log::warning("chela-app: could not update the chat appearance\n".into());
                }
            }
            disposition
        }
        TaskCommand::Bots { base, bots, .. } => {
            managed(handle).apply_bots(life(handle), *base, bots)
        }
        TaskCommand::Close { task } => {
            let Some((id, stop)) = life(handle).close_task(task.value()) else {
                return Disposition::Denied;
            };
            let app = handle.clone();
            let complete = move || {
                retire_attachments(&app, id, matches!(&stop, Stop::Startup(_)));
                request_task_stop(&stop);
                managed(&app).publish(life(&app));
                finish_task(app, id, stop);
            };
            #[cfg(debug_assertions)]
            if std::env::var_os("CHELA_APP_SMOKE_HOLD_TASK_CLOSE").is_some() {
                // Publish the taken owner while delaying its stop request for the harness.
                managed(handle).publish(life(handle));
                let probe = life(handle).prepare_task::<(), _>(u64::MAX, || Err(()));
                smoke_status(if matches!(probe, Err(AdmissionError::AtCapacity)) {
                    "multi close capacity denied"
                } else {
                    "multi close capacity was not denied"
                });
                post_held("CHELA_APP_SMOKE_HOLD_TASK_CLOSE", move || {
                    smoke_status("multi close released");
                    complete();
                });
                return Disposition::Accepted;
            }
            complete();
            Disposition::Accepted
        }
    }
}

fn retire_attachments(handle: &AppHandle, id: TaskId, unactivated: bool) {
    let managed = managed(handle);
    if unactivated {
        managed
            .attachment_scopes
            .retire_startup(id.value(), managed.prompt_files().as_deref());
    } else {
        managed.attachment_scopes.forget_task(id.value());
    }
}

fn observe_task_terminal(handle: &AppHandle, id: TaskId) {
    let app = handle.clone();
    tauri::async_runtime::spawn(async move {
        managed(&app).observe_terminal(life(&app), id).await;
    });
}

/// `folder` (a chosen work folder) joins the recent folders once the task is ready.
fn await_task(handle: AppHandle, id: TaskId, pending: TaskPending, folder: Option<WorkFolder>) {
    let worker = tauri::async_runtime::spawn(async move {
        pending.ready().await.map_err(|error| error.to_string())
    });
    tauri::async_runtime::spawn(async move {
        let ready = observe(worker).await;
        let app = handle.clone();
        if handle
            .run_on_main_thread(move || on_task_ready(&app, id, ready, folder))
            .is_err()
        {
            stop_log::warning("chela-app: task readiness reached a closed application\n".into());
        }
    });
}

fn on_task_ready(
    handle: &AppHandle,
    id: TaskId,
    ready: Result<TaskReady, String>,
    folder: Option<WorkFolder>,
) {
    schedule_ask_check(handle.clone());
    let ready = match ready {
        Ok(ready) => ready,
        Err(error) => {
            if let Some(stop) = life(handle).fail_task(id) {
                retire_attachments(handle, id, true);
                managed(handle).note_start_failure(id, &error);
                request_task_stop(&stop);
                managed(handle).publish(life(handle));
                finish_task(handle.clone(), id, stop);
            }
            return;
        }
    };
    let activated = {
        let rt = tauri::async_runtime::handle();
        let _runtime = rt.inner().enter();
        life(handle).activate_task(id, |startup| managed(handle).attach(id, startup, ready))
    };
    match activated {
        Activated::Published => {
            if let Some(folder) = &folder {
                managed(handle).note_accepted(folder);
            }
            managed(handle).publish(life(handle))
        }
        Activated::Refused(startup, _) => {
            retire_attachments(handle, id, true);
            startup.request_stop();
            managed(handle).publish(life(handle));
            finish_task(handle.clone(), id, Stop::Startup(startup));
        }
        Activated::Late => {}
    }
}

fn finish_task(handle: AppHandle, id: TaskId, stop: Stop<Startup, TaskDriver>) {
    let deadline = Instant::now() + EXIT_WAIT;
    let output = match &stop {
        Stop::Running(running) => Some(running.managed_output()),
        _ => None,
    };
    tauri::async_runtime::spawn(async move {
        if let Some(output) = output {
            output.wait_after_close_request().await;
        }
        tauri::async_runtime::spawn_blocking(move || {
            let bridge = handle.state::<Bridge>();
            let Some(end) = bridge.finish_task_until(id, stop, deadline) else {
                return;
            };
            bridge.managed.publish(&bridge.life);
            report_stop(&end, None);
        });
    });
}

impl Bridge {
    /// Quit's page save needs the live task sockets, but no further writes to chela.
    pub(crate) fn request_history_close(&self) {
        self.life.for_each_running(TaskDriver::request_child_stop);
    }

    fn finish_task_until(
        &self,
        id: TaskId,
        stop: Stop<Startup, TaskDriver>,
        deadline: Instant,
    ) -> Option<Teardown> {
        let end = halt_until(stop, deadline)?;
        // A task can be reaped after this deadline. Keep uncertainty on its generation;
        // Quit checks the current owner observations, not this operation's result.
        if unconfirmed(&end).is_some() {
            self.life.note_uncertain(id);
        }
        Some(end)
    }

    fn record_shutdown_stop(&self, end: &Teardown) {
        #[cfg(target_os = "linux")]
        UncertainStop::record(&self.uncertain, end);
        #[cfg(not(target_os = "linux"))]
        let _ = end;
    }
}

/// Extend the launch fragment without changing its existing token or the document route.
fn append_appearance(launch: &mut Url, theme: Option<Theme>, text_size: Option<TextSize>) {
    let theme = match theme.unwrap_or(Theme::System) {
        Theme::Dark => "dark",
        Theme::Light => "light",
        Theme::System => "system",
    };
    let size = match text_size.unwrap_or(TextSize::M) {
        TextSize::S => "s",
        TextSize::M => "m",
        TextSize::L => "l",
    };
    let fragment = match launch.fragment() {
        Some(fragment) if !fragment.is_empty() => format!("{fragment}&th={theme}&ts={size}"),
        _ => format!("th={theme}&ts={size}"),
    };
    launch.set_fragment(Some(&fragment));
}

/// Main thread, Running published: builds the Chat hidden; `reveal` shows it later, so an end wins.
fn build_chat(handle: &AppHandle, url: &str, port: u16) {
    smoke_status("chat build"); // at entry: a late readiness that acts is visible to the smoke
    let Ok(mut launch) = Url::parse(url) else {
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
    let (theme, text_size) = managed(handle).appearance();
    let native = native_theme(theme);
    let background = chat_background(theme, || {
        handle
            .get_webview_window("setup")
            .and_then(|w| w.theme().ok())
    });
    append_appearance(&mut launch, theme, text_size);
    let origin = launch.clone();
    let reload = launch.clone();
    // Paired Started/Finished provenance of this Chat window (see `nav::Doc`); the lock is never
    // held across a navigation.
    let doc = Mutex::new(nav::Doc::None);
    // The one IPC grant the chat page gets (native folder picker), once, before its window exists.
    crate::picker::grant(handle, port);
    let builder = WebviewWindowBuilder::new(handle, "chat", WebviewUrl::External(launch));
    // Tauri's macOS default (`TitleBarStyle::Visible`) turns on the full-size content view, so the
    // title bar overlaps the webview and the page gets the inner size minus the title bar. The
    // Transparent style keeps the content view below the title bar: the sizes below are then the
    // web page's own viewport (`window.innerWidth/innerHeight`).
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(CHAT_TITLE_BAR);
    let built = builder
        .title("chela app")
        .theme(native)
        .background_color(background)
        .inner_size(CHAT_SIZE.0, CHAT_SIZE.1)
        .min_inner_size(CHAT_MIN.0, CHAT_MIN.1)
        .visible(false)
        // The token sits in this URL; keep the webview profile non-persistent so history and
        // caches never store it (WebView2 InPrivate, WebKit ephemeral context).
        .incognito(true)
        .on_navigation(move |target| nav::allow_navigation(target, &origin))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load(move |window, payload| {
            let restore = {
                let Ok(mut state) = doc.lock() else {
                    return stop_log::warning(
                        "chela-app: could not restore the chat page\n".into(),
                    );
                };
                match payload.event() {
                    PageLoadEvent::Started => {
                        // A new chat document: the old one's Add session and picked files are void.
                        crate::connectors::document_loaded();
                        nav::committed(&mut state, payload.url(), &reload);
                        None
                    }
                    PageLoadEvent::Finished => nav::finished(&mut state, payload.url(), &reload),
                }
            };
            if let Some(url) = restore
                && window.navigate(url).is_err()
            {
                stop_log::warning("chela-app: could not restore the chat page\n".into());
            }
        })
        .build();
    if built.is_err() {
        // Fixed text: the build error may echo the launch address.
        return fail(handle, life(handle).end(), "could not open the chat window");
    }
    #[cfg(target_os = "linux")]
    hold_gtk_theme(handle);
    schedule_reveal(handle, port, secret);
}

/// Posts `reveal` to the main thread, through the debug smoke hold.
fn schedule_reveal(handle: &AppHandle, port: u16, secret: Option<String>) {
    let h = handle.clone();
    post_held("CHELA_APP_SMOKE_HOLD_REVEAL", move || {
        let target = h.clone();
        if h.run_on_main_thread(move || reveal(&target, port, secret))
            .is_err()
        {
            stop_log::warning(
                "chela-app: the app loop ended before the chat window was shown\n".into(),
            );
        }
    });
}

/// Runs `post`; debug smoke (`var` = path): writes `<path>.held`, waits ≤`HOLD_MAX` for `<path>`.
fn post_held(var: &str, post: impl FnOnce() + Send + 'static) {
    let Some(gate) = std::env::var_os(var).filter(|_| cfg!(debug_assertions)) else {
        return post();
    };
    std::thread::spawn(move || {
        if std::fs::write(sidecar(&gate, "held"), b"held").is_err() {
            eprintln!("chela-app: smoke could not write the hold marker");
        }
        let until = Instant::now() + HOLD_MAX;
        while !Path::new(&gate).exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(100));
        }
        if !Path::new(&gate).exists() {
            eprintln!("chela-app: smoke hold expired");
        }
        post();
    });
}

/// Main thread: shows the hidden Chat only while the attempt is live and Setup visible, marks
/// `revealed`, then closes Setup (the expected handoff). A visibility error ends the attempt.
fn reveal(handle: &AppHandle, port: u16, secret: Option<String>) {
    let life = life(handle);
    let Some(chat) = handle.get_webview_window("chat") else {
        return unshown(handle, None, life.end(), "reveal no-chat"); // a close already ended the attempt
    };
    let setup_up = match handle.get_webview_window("setup").map(|w| w.is_visible()) {
        Some(Ok(up)) => up,
        None => false, // Setup is gone: its close already ended the attempt
        Some(Err(_)) => {
            return fail_after_stop(
                handle,
                life.end(),
                "could not check the setup window",
                Some(&chat),
            );
        }
    };
    if !setup_up {
        return unshown(handle, Some(&chat), life.end(), "reveal no-setup");
    }
    if !life.may_reveal() {
        return unshown(handle, Some(&chat), life.end(), "reveal ended");
    }
    if smoke_failed_reveal() || chat.show().is_err() {
        return fail_after_stop(
            handle,
            life.end(),
            "could not show the chat window",
            Some(&chat),
        );
    }
    if !life.revealed() {
        return destroy(&chat); // defensive: an end while showing (life.rs unit test) stopped chela
    }
    smoke_status("reveal shown");
    smoke_files(port, secret.as_deref());
    #[cfg(debug_assertions)]
    {
        #[cfg(target_os = "linux")]
        if smoke_theme_trace_enabled() {
            let desired_dark = native_theme(managed(handle).appearance().0)
                .map(|theme| theme == tauri::Theme::Dark);
            smoke_theme_paint_watch(&chat, desired_dark);
        }
        smoke_roundtrip(handle);
        smoke_multiple_tasks(handle);
    }
    if let Some(setup) = handle.get_webview_window("setup")
        && setup.close().is_err()
    {
        let warning = if setup.hide().is_err() {
            "chela-app: could neither close nor hide the setup window\n"
        } else {
            "chela-app: could not close the setup window\n"
        };
        stop_log::warning(warning.into());
    }
}

/// A reveal that will not show: closes the Chat and reports a live attempt it ended here.
fn unshown(
    handle: &AppHandle,
    chat: Option<&WebviewWindow>,
    stop: Stop<Startup, TaskDriver>,
    status: &str,
) {
    let owned = !matches!(stop, Stop::Nothing);
    finish(handle, stop);
    managed(handle).close_listener();
    smoke_status(status);
    chat.into_iter().for_each(destroy);
    if owned {
        stop_log::warning(
            "chela-app: the chat window was not shown; stopped the launch attempt\n".into(),
        );
    }
}
fn destroy(chat: &WebviewWindow) {
    destroy_with_warning(chat, |line| {
        let bridge = chat.app_handle().state::<Bridge>();
        let _delivery = stop_log::report_until(line, bridge.shutdown_cutoff.get().copied());
    });
}

fn destroy_before_notice(chat: &WebviewWindow) {
    destroy_with_warning(chat, |line| stop_log::warning(line.into()));
}

fn destroy_with_warning(chat: &WebviewWindow, warn: impl FnOnce(&'static str)) {
    let failed = chat.destroy().is_err();
    #[cfg(all(target_os = "linux", debug_assertions))]
    let failed = if std::env::var_os("CHELA_APP_SMOKE_DESTROY_ERROR").is_some() {
        smoke_status("synthetic destroy error");
        if smoke_old_destroy_order() {
            smoke_status("inline warning entered");
            eprintln!("chela-app: could not close the chat window");
            smoke_status("inline warning returned");
            return;
        }
        true // Inject only the result; always perform native destroy above.
    } else {
        failed
    };
    if failed {
        warn("chela-app: could not close the chat window\n");
    }
}

#[cfg(all(target_os = "linux", debug_assertions))]
fn smoke_old_destroy_order() -> bool {
    std::env::var_os("CHELA_APP_SMOKE_DESTROY_ERROR").is_some()
        && std::env::var_os("CHELA_APP_SMOKE_SYNC_WARNINGS").is_some()
}

/// Stops what an end took and shows `why` (plus an unconfirmed stop) on the Setup page.
fn fail(handle: &AppHandle, stop: Stop<Startup, TaskDriver>, why: &str) {
    fail_after_stop(handle, stop, why, None);
}

fn fail_after_stop(
    handle: &AppHandle,
    stop: Stop<Startup, TaskDriver>,
    why: &str,
    chat: Option<&WebviewWindow>,
) {
    // The notice is stamped when the failure happens, not after the stop wait below.
    let stamp = setup_cmd::stamp(handle);
    let bridge = handle.state::<Bridge>();
    let mut started = Instant::now();
    if chat.is_some() && smoke_failed_reveal() {
        started -= EXIT_WAIT + Duration::from_secs(1);
        smoke_reveal_cutoff("expected", Some(started + EXIT_WAIT));
    }
    let end = bridge.halt_launch_failure(stop, started, chat.is_some());
    bridge.managed.close_listener();
    if let Some(chat) = chat {
        destroy_before_notice(chat);
    }
    publish_notice(handle, why, reason_code(why), stamp, end);
}

fn failure_text(end: Option<&Teardown>, why: &str) -> String {
    match end.and_then(unconfirmed) {
        None => diag::scrub(why),
        Some(warning) => diag::scrub(&format!("{warning}; {why}")),
    }
}

impl Bridge {
    fn halt_launch_failure(
        &self,
        stop: Stop<Startup, TaskDriver>,
        started: Instant,
        destroys_chat: bool,
    ) -> Option<Teardown> {
        let cutoff = if destroys_chat {
            // Destroying Chat calls the Quit handler. Seed its cutoff before the first wait.
            self.shutdown_deadline(started)
        } else {
            started + EXIT_WAIT
        };
        smoke_reveal_cutoff("owner wait", Some(cutoff));
        let end = halt_until(stop, cutoff)?;
        self.record_shutdown_stop(&end);
        Some(end)
    }
}

fn request_task_stop(stop: &Stop<Startup, TaskDriver>) {
    match stop {
        Stop::Startup(startup) => startup.request_stop(),
        Stop::Running(running) => running.request_child_stop(),
        Stop::Nothing => {}
    }
}

fn halt_until(stop: Stop<Startup, TaskDriver>, deadline: Instant) -> Option<Teardown> {
    let end = match stop {
        Stop::Nothing => return None,
        Stop::Startup(startup) => startup.stop_until(deadline),
        Stop::Running(running) => running.stop_until(deadline),
    };
    smoke_status(match end {
        Teardown::Exited(_) => "stop exited",
        _ => "stop unobserved",
    });
    #[cfg(all(target_os = "linux", debug_assertions))]
    let end = if matches!(end, Teardown::Exited(_))
        && std::env::var_os("CHELA_APP_SMOKE_UNCERTAIN_STOP").is_some()
    {
        // Inject only after the real OS owner has confirmed exit. Never bypass cleanup.
        smoke_status("stop synthetic timeout");
        Teardown::TimedOut
    } else {
        end
    };
    Some(end)
}

fn report_stop(end: &Teardown, deadline: Option<Instant>) {
    let _delivery = stop_log::report_until(stop_diagnostic(end), deadline);
    #[cfg(all(target_os = "linux", debug_assertions))]
    if _delivery == stop_log::Delivery::AckElapsed {
        smoke_status("stop log acknowledgement elapsed");
    }
}

// This line is also emitted in release builds. Never format the typed outcome's payload here.
pub(crate) const CHILD_EXIT_OBSERVED: &str = "chela-app: stop outcome: child exit observed\n";

fn stop_diagnostic(end: &Teardown) -> &'static str {
    match end {
        Teardown::Exited(_) => CHILD_EXIT_OBSERVED,
        Teardown::NotSpawned => "chela-app: stop outcome: no child spawned\n",
        Teardown::TimedOut => {
            "chela-app: stop outcome: caller deadline elapsed; exit not observed\n"
        }
        Teardown::Unconfirmed(_) => {
            "chela-app: stop outcome: cleanup unconfirmed; child may still be running\n"
        }
    }
}

/// `None`: exit observed or never spawned; else a diagnostic (timed out ≠ unconfirmed).
fn unconfirmed(end: &Teardown) -> Option<String> {
    match end {
        Teardown::Exited(_) | Teardown::NotSpawned => None,
        Teardown::TimedOut => Some(format!(
            "chela did not stop within {} s; it may still be running",
            EXIT_WAIT.as_secs()
        )),
        Teardown::Unconfirmed(why) => {
            let reason: String = diag::scrub(why).chars().take(96).collect();
            Some(format!(
                "chela may still be running; exit not confirmed ({reason})"
            ))
        }
    }
}

/// Debug smoke, after the reveal: the port file and a mode-600 token file for the scan.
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

/// Debug smoke round trip, fixed checked-in script only (no path, env or page text becomes
/// JavaScript): each step is polled on the revealed Chat until it returns `true` or its bound
/// ends. Types the fixed prompt into the real composer, clicks its visible Send, then waits for
/// the exact fixed reply as a rendered leaf in the conversation log.
#[cfg(debug_assertions)]
const ROUNDTRIP: [(&str, &str, u64); 3] = [
    (
        "roundtrip fail ready",
        "(function(){var i=document.getElementById('composer-input');if(!i||i.disabled)return false;\
Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(i,'native round-trip ping');\
i.dispatchEvent(new Event('input',{bubbles:true}));return true;})()",
        30,
    ),
    (
        "roundtrip fail send",
        "(function(){var i=document.getElementById('composer-input');var f=i&&i.closest('[data-composer]');\
var b=f&&f.querySelector('button[data-task-action=chat-send]');if(!b||b.disabled||i.value!=='native round-trip ping')return false;\
b.click();return true;})()",
        10,
    ),
    (
        "roundtrip fail reply",
        "(function(){var l=document.querySelector('[role=log]');return !!l&&Array.prototype.some.call(\
l.querySelectorAll('*'),function(e){return e.childElementCount===0&&e.textContent.trim()==='native round-trip pong 7f3a';});})()",
        20,
    ),
];

/// Debug smoke reload regression (`CHELA_APP_SMOKE_RELOAD_FILE`, only after a `roundtrip ok`): fixed
/// scripts only. Twice: `RELOAD_MARK` sets an in-document marker; one fragment-free
/// `location.reload()` is requested (the script never touches the query or fragment); the steps poll
/// for a fresh document (marker gone), a connected composer, then a distinct prompt and its exact
/// reply over the restored connection. Nothing page-derived is stored.
#[cfg(debug_assertions)]
const RELOAD_MARK: &str = "(function(){window.__smokeDoc=1;return true;})()";
#[cfg(debug_assertions)]
const RELOAD_NOW: &str = "(function(){window.location.reload();return true;})()";
#[cfg(debug_assertions)]
const RELOAD_FRESH: &str =
    "(function(){return window.__smokeDoc===undefined&&document.readyState==='complete';})()";

/// The ready, send and reply steps for one reload round: `ping` is typed, `pong` is awaited.
#[cfg(debug_assertions)]
fn reload_steps(ping: &str, pong: &str) -> [(String, String, u64); 3] {
    let fixed = |js: &str| js.replace("@PING@", ping).replace("@PONG@", pong);
    [
        (
            "ready".into(),
            fixed(
                "(function(){var i=document.getElementById('composer-input');if(!i||i.disabled)return false;\
Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(i,'@PING@');\
i.dispatchEvent(new Event('input',{bubbles:true}));return true;})()",
            ),
            30,
        ),
        (
            "send".into(),
            fixed(
                "(function(){var i=document.getElementById('composer-input');var f=i&&i.closest('[data-composer]');\
var b=f&&f.querySelector('button[data-task-action=chat-send]');if(!b||b.disabled||i.value!=='@PING@')return false;\
b.click();return true;})()",
            ),
            10,
        ),
        (
            "reply".into(),
            fixed(
                "(function(){var l=document.querySelector('[role=log]');return !!l&&Array.prototype.some.call(\
l.querySelectorAll('*'),function(e){return e.childElementCount===0&&e.textContent.trim()==='@PONG@';});})()",
            ),
            20,
        ),
    ]
}

/// Evaluates `js` once on `chat`; true when it was sent (the result is not read).
#[cfg(debug_assertions)]
fn eval_once(chat: &WebviewWindow, js: &str) -> bool {
    chat.eval_with_callback(js, |_| {}).is_ok()
}

/// Two genuine reloads after a good round trip; one fixed outcome line: `reload ok` or
/// `reload<N> fail mark|request|document|ready|send|reply`.
#[cfg(debug_assertions)]
fn reload_outcome(chat: &WebviewWindow) -> String {
    let rounds = [
        ("native reload ping 1", "native reload pong 4b9e"),
        ("native reload ping 2", "native reload pong 8d27"),
    ];
    for (n, (ping, pong)) in rounds.iter().enumerate() {
        let fail = |what: &str| format!("reload{} fail {what}", n + 1);
        if !eval_once(chat, RELOAD_MARK)
            || !poll_true(chat, "(function(){return window.__smokeDoc===1;})()", 5)
        {
            return fail("mark");
        }
        if !eval_once(chat, RELOAD_NOW) {
            return fail("request");
        }
        if !poll_true(chat, RELOAD_FRESH, 30) {
            return fail("document");
        }
        if let Some((what, ..)) = reload_steps(ping, pong)
            .iter()
            .find(|(_, js, secs)| !poll_true(chat, js, *secs))
        {
            return fail(what);
        }
    }
    "reload ok".into()
}

/// Debug smoke (`CHELA_APP_SMOKE_ROUNDTRIP_FILE`), after the reveal: runs `ROUNDTRIP` and writes
/// one fixed outcome line (mode 600). The callback result is compared, never logged or stored.
#[cfg(debug_assertions)]
fn smoke_roundtrip(handle: &AppHandle) {
    let Some(path) = std::env::var_os("CHELA_APP_SMOKE_ROUNDTRIP_FILE") else {
        return;
    };
    let h = handle.clone();
    std::thread::spawn(move || {
        let outcome = match h.get_webview_window("chat") {
            None => "roundtrip fail chat",
            Some(chat) => ROUNDTRIP
                .iter()
                .find(|(_, js, secs)| !poll_true(&chat, js, *secs))
                .map_or("roundtrip ok", |(fail, ..)| *fail),
        };
        if write_private(&path, outcome.as_bytes()).is_err() {
            eprintln!("chela-app: smoke could not write the round-trip marker");
        }
        if outcome == "roundtrip ok"
            && let Some(rpath) = std::env::var_os("CHELA_APP_SMOKE_RELOAD_FILE")
            && let Some(chat) = h.get_webview_window("chat")
            && write_private(&rpath, reload_outcome(&chat).as_bytes()).is_err()
        {
            eprintln!("chela-app: smoke could not write the reload marker");
        }
    });
}

#[cfg(debug_assertions)]
fn smoke_multiple_tasks(handle: &AppHandle) {
    let Some(path) = std::env::var_os("CHELA_APP_SMOKE_MULTI_FILE") else {
        return;
    };
    let app = handle.clone();
    std::thread::spawn(move || {
        let outcome = if app
            .get_webview_window("chat")
            .is_some_and(|chat| smoke_multi_stages(&chat, &path))
        {
            "multi ok"
        } else {
            "multi failed"
        };
        if write_private(&path, outcome.as_bytes()).is_err() {
            eprintln!("chela-app: smoke could not write the multiple-task marker");
        }
    });
}

#[cfg(debug_assertions)]
fn smoke_multi_stages(chat: &WebviewWindow, path: &std::ffi::OsStr) -> bool {
    if std::env::var_os("CHELA_APP_SMOKE_NATURAL_EXIT").is_some() {
        return chat.eval("window.__chelaSmokeNaturalExit = true").is_ok()
            && chat
                .eval(include_str!("../../../.github/smoke/multiple-tasks.js"))
                .is_ok()
            && poll_true(chat, "window.__chelaMulti === 'multi ok'", 40);
    }
    if chat
        .eval(include_str!("../../../.github/smoke/multiple-tasks.js"))
        .is_err()
        || !poll_true(chat, "window.__chelaMulti === 'close held'", 40)
        || write_private(&sidecar(path, "close-held"), b"held").is_err()
    {
        return false;
    }
    // Only the harness can permit another Create, after /proc confirms the reap.
    let permit = sidecar(path, "create");
    let until = Instant::now() + Duration::from_secs(15);
    while !Path::new(&permit).exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }
    Path::new(&permit).exists()
        && chat.eval("window.__chelaMultiAllowCreate = true").is_ok()
        && poll_true(chat, "window.__chelaMulti === 'multi ok'", 35)
}

/// Evaluates `js` on `chat` until it yields JSON `true`, for at most `secs` seconds.
#[cfg(debug_assertions)]
fn poll_true(chat: &WebviewWindow, js: &str, secs: u64) -> bool {
    let until = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < until {
        let (tx, rx) = std::sync::mpsc::channel();
        let sent = chat.eval_with_callback(js, move |r| {
            let _ = tx.send(r == "true");
        });
        if sent.is_err() {
            eprintln!("chela-app: smoke round-trip eval could not be sent");
            return false; // the Chat is gone: no later step can succeed
        }
        if rx.recv_timeout(Duration::from_secs(2)) == Ok(true) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

/// Debug smoke act file: "close" (chat), "close-setup" (setup) or anything else (quit), so
/// the smoke drives the real native paths at any stage. Armed when `start` runs.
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
            "quit-7" => h.exit(7),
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

/// Debug smoke: appends a fixed decision or stop line to `CHELA_APP_SMOKE_STATUS_FILE`.
pub(crate) fn smoke_status(line: &str) {
    let Some(path) =
        std::env::var_os("CHELA_APP_SMOKE_STATUS_FILE").filter(|_| cfg!(debug_assertions))
    else {
        return;
    };
    let file = OpenOptions::new().append(true).create(true).open(path);
    if file
        .and_then(|mut f| f.write_all(format!("{line}\n").as_bytes()))
        .is_err()
    {
        stop_log::warning("chela-app: smoke could not write the status file\n".into());
    }
}

pub(crate) fn smoke_notice_status(line: &str) {
    if cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_NOTICE_TRACE").is_some() {
        smoke_status(line);
    }
}

#[cfg(debug_assertions)]
fn smoke_theme_trace_enabled() -> bool {
    std::env::var_os("CHELA_APP_SMOKE_THEME_TRACE").is_some()
}

#[cfg(debug_assertions)]
fn smoke_theme_status(line: &str) {
    if smoke_theme_trace_enabled() {
        smoke_status(line);
    }
}

#[cfg(debug_assertions)]
fn smoke_skip_theme_reassert() -> bool {
    std::env::var_os("CHELA_APP_SMOKE_SKIP_THEME_REASSERT").is_some()
}

#[cfg(all(debug_assertions, target_os = "linux"))]
fn smoke_gtk_dark() -> Option<bool> {
    use gtk::prelude::*;

    gtk::Settings::default().map(|s| s.property("gtk-application-prefer-dark-theme"))
}

#[cfg(all(debug_assertions, target_os = "linux"))]
fn smoke_theme_paint_watch(chat: &WebviewWindow, desired_dark: Option<bool>) {
    use gtk::prelude::*;
    use std::cell::Cell;

    let Some(desired_dark) = desired_dark else {
        return; // System follows the portal, so there is no fixed preference to watch.
    };
    let Ok(window) = chat.gtk_window() else {
        smoke_theme_status("theme paint watch unavailable");
        return;
    };
    let install = move |window: &gtk::ApplicationWindow| {
        let Some(clock) = window.frame_clock() else {
            smoke_theme_status("theme paint watch unavailable");
            return;
        };
        let was_wrong = Cell::new(false);
        clock.connect_after_paint(move |_| {
            if let Some(dark) = smoke_gtk_dark() {
                let wrong = dark != desired_dark;
                if !was_wrong.replace(wrong) && wrong {
                    smoke_theme_status("theme paint wrong");
                }
            }
        });
        smoke_theme_status("theme paint watch on");
    };
    if window.is_mapped() {
        install(&window);
    } else {
        // Tao queues the show request; GTK exposes the clock once it maps the window.
        let mapped = Cell::new(false);
        window.connect_map(move |window| {
            if !mapped.replace(true) {
                install(window);
            }
        });
    }
}

#[cfg(any(debug_assertions, test))]
fn theme_trace(
    reported: tauri::Theme,
    action: Option<&ThemeChange>,
    skipped: bool,
    gtk_dark: Option<bool>,
) -> String {
    let label = |theme| {
        if theme == tauri::Theme::Light {
            "light"
        } else {
            "dark"
        }
    };
    let reported = label(reported);
    let gtk = match gtk_dark {
        Some(true) => "dark",
        Some(false) => "light",
        None => "unknown",
    };
    let action = match action {
        Some(ThemeChange::Reassert(theme)) => {
            let suffix = if skipped { "-skipped" } else { "" };
            return format!(
                "theme event {reported} reassert-{}{suffix} gtk={gtk}",
                label(*theme)
            );
        }
        Some(ThemeChange::Background(color)) if *color == CHAT_BG_LIGHT => "background-light",
        Some(ThemeChange::Background(_)) => "background-dark",
        None => "none",
    };
    format!("theme event {reported} {action} gtk={gtk}")
}

pub(crate) fn smoke_failed_reveal() -> bool {
    cfg!(all(target_os = "linux", debug_assertions))
        && std::env::var_os("CHELA_APP_SMOKE_FAILED_REVEAL").is_some()
}

fn smoke_reveal_cutoff(stage: &str, cutoff: Option<Instant>) {
    if smoke_failed_reveal() {
        smoke_status(&format!("failed reveal {stage}: {cutoff:?}"));
    }
}

pub(crate) fn smoke_reveal_report(line: &str, cutoff: Option<Instant>, budget: Duration) {
    if smoke_failed_reveal() && line == stop_diagnostic(&Teardown::TimedOut) {
        let stage = if budget.is_zero() {
            "queued with zero ack"
        } else {
            "queued with fresh ack"
        };
        smoke_reveal_cutoff(stage, cutoff);
    }
}

/// Debug smoke: hold exit requests after the real terminal handler (late callbacks still run).
pub fn smoke_keep() -> bool {
    cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_KEEP").is_some()
}

/// Negative control for the smoke: with this set (debug builds) the stop wiring is skipped,
/// so the smoke can show that its "chela is gone" check really depends on that wiring.
fn skip_stop() -> bool {
    cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_SKIP_STOP").is_some()
}

pub(crate) fn show_error(handle: &AppHandle, raw: &str) {
    if cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_HOLD_SETUP_ERROR").is_some() {
        let handle = handle.clone();
        let text = diag::scrub(raw);
        // Classified before scrubbing: the code comes from the fixed text as written.
        let reason = reason_code(raw);
        let stamp = setup_cmd::stamp(&handle);
        post_held("CHELA_APP_SMOKE_HOLD_SETUP_ERROR", move || {
            let target = handle.clone();
            if handle
                .run_on_main_thread(move || publish_notice(&target, &text, reason, stamp, None))
                .is_err()
            {
                stop_log::warning(
                    "chela-app: the app loop ended before the Setup error was staged\n".into(),
                );
            }
        });
        return;
    }
    publish_notice(
        handle,
        raw,
        reason_code(raw),
        setup_cmd::stamp(handle),
        None,
    );
}

/// `reason`: the fixed code of `raw` ([`reason_code`]), the only thing the page gets.
/// `stamp`: when it happened ([`setup_cmd::stamp`]); a save accepted since then drops it.
fn publish_notice(
    handle: &AppHandle,
    raw: &str,
    reason: &'static str,
    stamp: setup_cmd::Stamp,
    end: Option<Teardown>,
) {
    let msg = failure_text(end.as_ref(), raw);
    let diagnostic = format!("chela-app: {msg}\n");
    if cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_SYNC_SETUP_ERROR").is_some() {
        smoke_notice_status("inline Setup warning entered");
        eprint!("{diagnostic}");
        smoke_notice_status("inline Setup warning returned");
    }
    let setup = handle.state::<Setup>();
    let mut notice = setup.notice();
    notice.set(msg, reason, stamp, end);
    #[cfg(all(target_os = "linux", debug_assertions))]
    if smoke_failed_reveal() && notice.pending() {
        smoke_status("failed reveal Setup pending");
    }
    #[cfg(debug_assertions)]
    let staged = smoke_observed_notice(&notice);
    drop(notice);
    #[cfg(debug_assertions)]
    if staged {
        smoke_notice_status("setup retained staged owner exit");
    }
    submit_notice(handle, &setup);
    stop_log::setup_warning(diagnostic);
}

fn submit_notice(handle: &AppHandle, setup: &Setup) {
    loop {
        let attempt = setup.notice().begin();
        let Some(attempt) = attempt else { return };
        smoke_notice_status("setup submission attempted");
        let result = deliver(
            handle,
            attempt.reason,
            attempt.stamp,
            attempt.outcome.as_ref(),
        );
        let mut notice = setup.notice();
        let (cleared, replaced) = notice.finish(&attempt, result.is_ok());
        let retry = result == Err(RETRYABLE_SETUP) && notice.reserve_retry(&attempt);
        #[cfg(debug_assertions)]
        let retained = smoke_observed_notice(&notice);
        drop(notice);
        if let Err(why) = result {
            if why == NO_SETUP {
                smoke_notice_status("setup target missing");
                #[cfg(debug_assertions)]
                if retained {
                    smoke_notice_status("setup retained failed owner exit");
                }
            }
            smoke_notice_status("setup submission failed");
            stop_log::warning(format!("chela-app: {why}\n"));
        } else {
            smoke_notice_status("setup submitted");
        }
        if cleared && let Some(end) = &attempt.outcome {
            let cutoff = handle.state::<Bridge>().shutdown_cutoff.get().copied();
            let _delivery = stop_log::report_until(stop_diagnostic(end), cutoff);
            if smoke_failed_reveal() && _delivery == stop_log::Delivery::AckElapsed {
                smoke_status("failed reveal Setup ack elapsed");
            }
        }
        if retry {
            retry_notice(handle, attempt);
        }
        if !replaced {
            return;
        }
    }
}

#[cfg(debug_assertions)]
fn smoke_observed_notice(notice: &Notice) -> bool {
    std::env::var("CHELA_APP_SMOKE_EXPECT_NOTICE")
        .is_ok_and(|expected| notice.matches_observed_exit(&expected))
}

fn retry_notice(handle: &AppHandle, attempt: Arc<diag::NoticeEntry>) {
    let app = handle.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let target = app.clone();
        if app
            .run_on_main_thread(move || {
                let setup = target.state::<Setup>();
                let pending = setup.notice().is_pending(&attempt);
                if pending && target.get_webview_window("setup").is_some() {
                    submit_notice(&target, &setup);
                }
            })
            .is_err()
        {
            stop_log::warning("chela-app: the app loop ended before Setup retry\n".into());
        }
    });
}

/// The setup page finished loading: show an error that arrived before it.
pub fn setup_ready(handle: &AppHandle) {
    if cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_HOLD_SETUP_READY").is_some() {
        let handle = handle.clone();
        post_held("CHELA_APP_SMOKE_HOLD_SETUP_READY", move || {
            let target = handle.clone();
            if handle
                .run_on_main_thread(move || complete_setup_ready(&target))
                .is_err()
            {
                stop_log::warning("chela-app: the app loop ended before Setup readiness\n".into());
            }
        });
        return;
    }
    complete_setup_ready(handle);
}

fn complete_setup_ready(handle: &AppHandle) {
    let setup = handle.state::<Setup>();
    setup.notice().page_ready();
    smoke_notice_status("setup page ready");
    submit_notice(handle, &setup);
}

const NO_SETUP: &str = "setup window missing, error not shown";
const RETRYABLE_SETUP: &str = "could not show the error on the setup page";

fn deliver_target<T>(win: Option<T>) -> Result<T, &'static str> {
    win.ok_or(NO_SETUP)
}

/// What the setup page may know about a launch error (rule #21): one code from a fixed set,
/// `failed:<reason>`, plus `+stop_unconfirmed` when chela's exit was not observed. The full
/// (scrubbed) text stays in the log only; nothing derived from chela's output or a path reaches
/// the page. The page shows fixed EN/TH text per code.
fn page_code(reason: &str, outcome: Option<&Teardown>) -> String {
    let stop = match outcome {
        Some(Teardown::TimedOut | Teardown::Unconfirmed(_)) => setup_cmd::STOP_UNCONFIRMED,
        _ => "",
    };
    format!("failed:{reason}{stop}")
}

/// [`page_code`] of the raw text's [`reason_code`] (tests).
#[cfg(test)]
fn notice_code(text: &str, outcome: Option<&Teardown>) -> String {
    page_code(reason_code(text), outcome)
}

/// chela could not sign in to its AI service: a bridge prefix, then one of the bridge's fixed
/// sign-in cause codes (`codes::sign_in_cause`), never chela's text. Matched as the whole text
/// only: the readiness error the desktop classifies never carries a teardown note (that travels
/// separately, as the `Teardown`), so a longer text is not one of these.
const SIGN_IN_REASONS: [&str; 4] = [
    "chela ended before readiness: provider_auth",
    "chela ended before readiness: token_expired",
    "chela startup failed: provider_auth",
    "chela startup failed: token_expired",
];

/// Fixed error texts, matched whole (or followed by the bridge's own `"; "` teardown note).
const EXACT_REASONS: [(&str, &str); 26] = [
    (NO_FILE, "settings_missing"),
    (NO_FILE_INSTALLED, "settings_missing"),
    (PARTIAL, "settings_partial"),
    (NO_DIR, "config_dir"),
    (NO_DIR_INSTALLED, "config_dir"),
    (NO_UI, "ui_missing"),
    (NO_UI_INSTALLED, "ui_missing"),
    (
        chela_bridge::folder::LAUNCH_FOLDER_REFUSED,
        "folder_refused",
    ),
    (chela_bridge::folder::LAUNCH_FOLDER_SHARED, "folder_shared"),
    // The spawn found another directory at the checked folder's path (#196).
    (chela_bridge::folder::FOLDER_CHANGED, "folder_shared"),
    (
        chela_bridge::wire::APPROVAL_CHANNEL_REFUSED,
        "approval_refused",
    ),
    (chela_bridge::wire::SANDBOX_REFUSED, "sandbox_refused"),
    // "Ask before running commands" was on for the launch task and chela would not take it.
    // Choosing an updated chela in the settings fixes it.
    (chela_bridge::wire::ASK_REFUSED, "chela_version"),
    (chela_bridge::wire::ASK_UNAVAILABLE, "chela_version"),
    ("chela stdout closed before process_start", "chela_ended"),
    ("chela closed stdout before readiness", "chela_ended"),
    ("too many chela events before readiness", "chela_ended"),
    ("could not show the chat window", "chat_failed"),
    ("could not open the chat window", "chat_failed"),
    (WORKER_FAILED, "chela_failed"),
    (
        "chela owner ended before handing off the child",
        "chela_failed",
    ),
    ("chela stdin, stdout or stderr is not piped", "chela_failed"),
    ("chela rejected the readiness probe", "chela_failed"),
    ("chela startup line too long", "chela_failed"),
    ("the bridge did not report its address", "app_failed"),
    ("could not reserve the initial task", "app_failed"),
];

/// Fixed prefixes of the texts that carry a detail after them (`format!("<prefix>{detail}")`).
/// Only the start is matched: a detail can never pick the code.
const PREFIX_REASONS: [(&str, &str); 9] = [
    ("config.json", "settings_invalid"),
    ("chela readiness timed out: ", "readiness_timeout"),
    ("unsupported chela version ", "chela_version"),
    ("cannot start chela ", "chela_cannot_start"),
    ("chela ended before readiness: ", "chela_ended"),
    ("cannot start: ", "app_init"),
    ("readiness probe rejected: ", "chela_failed"),
    ("chela startup failed: ", "chela_failed"),
    ("invalid chela startup JSON: ", "chela_failed"),
];

/// The fixed reason code of a raw launch error: a whole fixed text or a fixed prefix, never a
/// fragment found somewhere inside the text. Anything else is `app_failed`.
pub(crate) fn reason_code(text: &str) -> &'static str {
    if SIGN_IN_REASONS.contains(&text) {
        return "sign_in_required";
    }
    let exact = EXACT_REASONS.iter().find(|(fixed, _)| {
        text.strip_prefix(fixed)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with("; "))
    });
    exact
        .or_else(|| {
            PREFIX_REASONS
                .iter()
                .find(|(prefix, _)| text.starts_with(prefix))
        })
        .map_or("app_failed", |(_, code)| code)
}

/// The script run on the setup page. The fixed code (`page_code`) goes into `#status` as
/// `data-status` (its text is cleared); if the page has no `#status` the code goes into the body
/// text instead, so an error is never invisible. Debug builds with the smoke file set then report
/// what was rendered where (`smoke_rendered`). `CHELA_APP_SMOKE_DROP_STATUS` (debug only) removes
/// `#status` first, the smoke's negative control.
/// `version`: the backend version of this code (`setup_cmd::delivered`), set before the code so
/// the page reads both when the code changes.
fn render_script(code_json: &str, version: u64, smoke: bool, drop_status: bool) -> String {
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
if(s){{s.textContent='';s.setAttribute('data-version','{version}');s.setAttribute('data-status',{code_json});r=s.getAttribute('data-status');}}\
else if(document.body){{document.body.textContent={code_json};f=document.body.textContent;}}{report}}})()"
    )
}

/// `Ok` also when the notice is dropped: a save accepted after its `stamp` superseded it (it is
/// consumed, not retried, and the page and the setup state do not change).
fn deliver(
    handle: &AppHandle,
    reason: &'static str,
    stamp: setup_cmd::Stamp,
    outcome: Option<&Teardown>,
) -> Result<(), &'static str> {
    let target =
        if cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_MISSING_SETUP").is_some() {
            None
        } else {
            handle.get_webview_window("setup")
        };
    let w = deliver_target(target)?;
    #[cfg(debug_assertions)]
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        static FAIL_FIRST: AtomicBool = AtomicBool::new(true);
        if std::env::var_os("CHELA_APP_SMOKE_RETRY_NOTICE").is_some()
            && FAIL_FIRST.swap(false, Ordering::Relaxed)
        {
            return Err(RETRYABLE_SETUP);
        }
    }
    let code = page_code(reason, outcome);
    let Some(version) = setup_cmd::delivered(handle, &code, stamp) else {
        stop_log::warning(
            "chela-app: a launch notice from before the saved settings was dropped\n".into(),
        );
        return Ok(());
    };
    let text = serde_json::to_string(&code)
        .map_err(|_| "could not encode the error for the setup page")?;
    let smoke =
        cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_DELIVERED_FILE").is_some();
    let drop = cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_DROP_STATUS").is_some();
    w.eval(render_script(&text, version, smoke, drop))
        .map_err(|_| RETRYABLE_SETUP)
}

/// Chat close or native exit (main thread): end first, then stop. A replayed exit finds nothing.
pub fn stop(handle: &AppHandle) -> bool {
    begin_stop(handle)(handle)
}

/// The part of [`stop`] that never waits: from here on nothing new starts and every child was asked to end. The
/// closure returned does the bounded wait, on any thread.
fn begin_stop(handle: &AppHandle) -> impl FnOnce(&AppHandle) -> bool + Send + 'static {
    // Any `chela mcp` run in flight (a connector check, an add) stops its process group now.
    crate::connectors::shutdown();
    crate::ai_services::shutdown();
    crate::ai_login::shutdown();
    // A running job list is killed outright: its job stays resumable.
    crate::job_lists::shutdown();
    // A `doctor` run still waiting for its answer goes too.
    chela_bridge::app::stop_checks();
    let bridge = handle.state::<Bridge>();
    let cutoff = bridge.shutdown_deadline(Instant::now());
    smoke_reveal_cutoff("Quit wait", Some(cutoff));
    let stopping = bridge.begin_stop();
    move |handle: &AppHandle| {
        crate::ai_login::wait();
        handle
            .state::<Bridge>()
            .end_stop(stopping, cutoff, report_stop)
    }
}

/// Gone at once to the person: the wait that follows leaves no frozen window.
#[cfg(target_os = "macos")]
fn hide_windows(handle: &AppHandle) {
    for window in handle.webview_windows().values() {
        let _ = window.hide();
    }
}

/// macOS `ExitRequested`, after the Quit save: the windows go, the stop runs off the main thread and the exit comes
/// back with `code` when it is over. A second request meanwhile is held.
#[cfg(target_os = "macos")]
pub(crate) fn quit_requested(handle: &AppHandle, code: i32) -> Exit {
    let exit = handle.clone();
    SHUTDOWN.exit_requested(
        code,
        || {
            hide_windows(handle);
            let wait = begin_stop(handle);
            let handle = handle.clone();
            move || {
                wait(&handle);
            }
        },
        move |code| exit.exit(code),
    )
}

/// macOS: the Chat window is gone. Stopped off the main thread; an exit that follows waits for it.
#[cfg(target_os = "macos")]
pub(crate) fn chat_destroyed(handle: &AppHandle) {
    SHUTDOWN.stop(|| {
        let wait = begin_stop(handle);
        let handle = handle.clone();
        move || {
            wait(&handle);
        }
    });
}

/// macOS `Exit`: nothing can be held any more (`terminate:` from the Dock, or a logout), so a running stop is waited
/// for here, then whatever it did not cover is stopped. An exit that already ran out of time does neither again.
#[cfg(target_os = "macos")]
pub(crate) fn exiting(handle: &AppHandle) {
    hide_windows(handle);
    if SHUTDOWN.gave_up() {
        return;
    }
    SHUTDOWN.wait(STOP_WAIT_LIMIT);
    stop(handle);
}

/// What [`Bridge::begin_stop`] asked to end: the live tasks, and the closes already under way.
struct Stopping {
    stops: Vec<Stop<Startup, TaskDriver>>,
    closing: Vec<ChildObservation>,
    skipped: bool,
}

impl Bridge {
    fn shutdown_deadline(&self, started: Instant) -> Instant {
        *self.shutdown_cutoff.get_or_init(|| started + EXIT_WAIT)
    }

    #[cfg(all(test, target_os = "linux"))]
    fn stop_until(
        &self,
        deadline: Instant,
        report: impl FnMut(&Teardown, Option<Instant>),
    ) -> bool {
        self.end_stop(self.begin_stop(), deadline, report)
    }

    /// Ends the lifecycle (no task or prompt starts after this), asks every child to end and closes the control
    /// listener. Waits for no child.
    fn begin_stop(&self) -> Stopping {
        let (stops, closing) = self.life.quit_with_detached();
        if skip_stop() {
            std::mem::forget(stops); // the existing debug-only omitted stop control
            return Stopping {
                stops: Vec::new(),
                closing: Vec::new(),
                skipped: true,
            };
        }
        stops.iter().for_each(request_task_stop);
        self.managed.close_listener();
        Stopping {
            stops,
            closing,
            skipped: false,
        }
    }

    fn end_stop(
        &self,
        stopping: Stopping,
        deadline: Instant,
        mut report: impl FnMut(&Teardown, Option<Instant>),
    ) -> bool {
        let Stopping {
            stops,
            closing,
            skipped,
        } = stopping;
        if skipped {
            return false;
        }
        #[cfg(debug_assertions)]
        let smoke_multi = std::env::var_os("CHELA_APP_SMOKE_MULTI_FILE").is_some();
        let outcomes = crate::quit::collect(
            stops,
            closing,
            deadline,
            |_| {},
            || {},
            |stop, deadline| {
                let end = halt_until(stop, deadline)?;
                self.record_shutdown_stop(&end);
                Some(end)
            },
            |child, deadline| {
                #[cfg(debug_assertions)]
                if smoke_multi && !child.confirmed_gone() {
                    smoke_status("multi quit waiting for detached child");
                }
                let end = child.observe_until(deadline);
                #[cfg(debug_assertions)]
                if smoke_multi && matches!(end, Teardown::Exited(_)) {
                    smoke_status("multi quit detached exit observed");
                }
                self.record_shutdown_stop(&end);
                end
            },
        );
        let unresolved = outcomes.detached_unresolved
            || outcomes
                .live
                .iter()
                .flatten()
                .any(|end| matches!(end, Teardown::TimedOut | Teardown::Unconfirmed(_)));
        if outcomes.detached_unresolved {
            stop_log::warning(
                "chela-app: quit could not confirm an already-closing child\n".into(),
            );
        }
        for end in outcomes.live.iter().flatten() {
            report(end, Some(deadline));
        }
        unresolved
    }
}

/// Setup closing (main thread): after the reveal the handoff; earlier, terminal (Chat destroyed).
pub fn setup_closed(handle: &AppHandle) {
    let Some(stop @ (Stop::Startup(_) | Stop::Running(_))) = life(handle).setup_closed() else {
        return;
    };
    handle.state::<Bridge>().shutdown_deadline(Instant::now());
    // macOS: the same, but the wait is off the main thread.
    #[cfg(target_os = "macos")]
    {
        let chat = handle.get_webview_window("chat");
        SHUTDOWN.stop(|| {
            request_task_stop(&stop);
            let handle = handle.clone();
            move || {
                finish(&handle, stop);
                managed(&handle).close_listener();
                chat.iter().for_each(destroy);
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    finish_setup_close(handle, stop);
}

#[cfg(not(target_os = "macos"))]
fn finish_setup_close(handle: &AppHandle, stop: Stop<Startup, TaskDriver>) {
    let destroy_chat = || handle.get_webview_window("chat").iter().for_each(destroy);
    #[cfg(all(target_os = "linux", debug_assertions))]
    if smoke_old_destroy_order() {
        destroy_chat();
        finish(handle, stop);
        managed(handle).close_listener();
        return;
    }
    finish(handle, stop);
    managed(handle).close_listener();
    destroy_chat();
}

fn finish(handle: &AppHandle, stop: Stop<Startup, TaskDriver>) {
    if skip_stop() {
        std::mem::forget(stop); // existing negative control, not used by the status fixture
        return;
    }
    if matches!(stop, Stop::Nothing) {
        return;
    }
    let bridge = handle.state::<Bridge>();
    let cutoff = bridge.shutdown_deadline(Instant::now());
    if let Some(end) = halt_until(stop, cutoff) {
        bridge.record_shutdown_stop(&end);
        report_stop(&end, Some(cutoff));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_launch_focuses_the_shown_chat_else_setup() {
        assert_eq!(focus_label(true, false, true), Some("chat"));
        assert_eq!(focus_label(true, false, false), Some("chat"));
        // A minimized Chat may report not visible: it is still the window to unminimize.
        assert_eq!(focus_label(false, true, true), Some("chat"));
        assert_eq!(focus_label(false, true, false), Some("chat"));
        // Before the reveal the Chat exists but is hidden, not minimized: Setup is what the user sees.
        assert_eq!(focus_label(false, false, true), Some("setup"));
        assert_eq!(focus_label(false, false, false), None);
    }

    #[test]
    fn launch_appearance_keeps_the_token_and_route() {
        let mut launch = Url::parse("http://127.0.0.1:4321/?tasks=1#t=fixture").unwrap();
        append_appearance(&mut launch, Some(Theme::Light), Some(TextSize::L));
        assert_eq!(launch.query(), Some("tasks=1"));
        assert_eq!(launch.fragment(), Some("t=fixture&th=light&ts=l"));

        launch.set_fragment(Some("t=fixture"));
        append_appearance(&mut launch, None, None);
        assert_eq!(launch.fragment(), Some("t=fixture&th=system&ts=m"));
    }

    #[cfg(target_os = "linux")]
    use crate::life::TaskAdmission;
    use crate::settings::Settings;
    use std::{cell::Cell, fs};

    const SENTINEL: &str = "sentinel-secret-9137";

    /// The part of the stop that runs on the main thread: after it nothing new starts, whenever the wait ends.
    #[test]
    fn a_begun_stop_refuses_anything_new() {
        let bridge = Bridge::default();
        let stopping = bridge.begin_stop();
        assert!(matches!(
            bridge
                .life
                .prepare_task::<(), ()>(1, || panic!("a task after the stop")),
            Ok(crate::life::TaskAdmission::NotVisible)
        ));
        assert!(matches!(
            bridge
                .life
                .prepare::<(), ()>(|| panic!("a launch after the stop")),
            Ok(None)
        ));
        assert!(!bridge.end_stop(stopping, Instant::now() + EXIT_WAIT, |_, _| {}));
    }

    #[test]
    fn chat_window_opens_at_1280x800_and_keeps_960x640_minimum() {
        assert_eq!(CHAT_SIZE, (1280., 800.));
        assert_eq!(CHAT_MIN, (960., 640.));
        assert!(CHAT_MIN.0 <= CHAT_SIZE.0 && CHAT_MIN.1 <= CHAT_SIZE.1);
    }

    #[test]
    fn chat_window_theme_matches_saved_choice_and_defaults_to_system() {
        for (saved, native) in [
            (None, None),
            (Some(Theme::Dark), Some(tauri::Theme::Dark)),
            (Some(Theme::Light), Some(tauri::Theme::Light)),
            (Some(Theme::System), None),
        ] {
            assert_eq!(native_theme(saved), native);
        }
    }

    #[test]
    fn explicit_theme_reasserts_on_opposite_event_but_not_on_its_echo() {
        use tauri::Theme::{Dark, Light};

        for (saved, desired, opposite) in [
            (Some(Theme::Dark), Dark, Light),
            (Some(Theme::Light), Light, Dark),
        ] {
            assert_eq!(
                theme_change_action(saved, opposite),
                Some(ThemeChange::Reassert(desired))
            );
            assert_eq!(theme_change_action(saved, desired), None);
        }
    }

    #[test]
    fn setup_window_starts_in_the_saved_palette_and_leaves_system_to_the_system() {
        use tauri::webview::Color;

        let (dark, light) = (Color(12, 12, 12, 255), Color(250, 250, 248, 255));
        assert_eq!(
            setup_look(Some(Theme::Light)),
            (Some(tauri::Theme::Light), Some(light))
        );
        assert_eq!(
            setup_look(Some(Theme::Dark)),
            (Some(tauri::Theme::Dark), Some(dark))
        );
        // Unforced, like Chat: the background comes from the system's appearance once the window exists.
        assert_eq!(setup_look(Some(Theme::System)), (None, None));
        assert_eq!(setup_look(None), (None, None));
        for (os, expected) in [
            (Some(tauri::Theme::Light), light),
            (Some(tauri::Theme::Dark), dark),
        ] {
            assert_eq!(chat_background(None, || os), expected);
            assert_eq!(chat_background(Some(Theme::System), || os), expected);
        }
    }

    #[test]
    fn nothing_saved_follows_the_computer_like_system() {
        use tauri::Theme::{Dark, Light};
        use tauri::webview::Color;

        for (reported, color) in [
            (Light, Color(250, 250, 248, 255)),
            (Dark, Color(12, 12, 12, 255)),
        ] {
            assert_eq!(
                theme_change_action(None, reported),
                Some(ThemeChange::Background(color))
            );
            assert_eq!(
                theme_change_action(None, reported),
                theme_change_action(Some(Theme::System), reported)
            );
        }
        // The launch fragment says so too, so the page and the window agree.
        let mut launch = Url::parse("http://127.0.0.1:4321/#t=x").unwrap();
        append_appearance(&mut launch, None, None);
        assert!(launch.fragment().is_some_and(|f| f.contains("th=system")));
    }

    #[test]
    fn system_theme_events_update_background_without_reasserting_theme() {
        use tauri::Theme::{Dark, Light};
        use tauri::webview::Color;

        for (reported, color) in [
            (Light, Color(250, 250, 248, 255)),
            (Dark, Color(12, 12, 12, 255)),
        ] {
            assert_eq!(
                theme_change_action(Some(Theme::System), reported),
                Some(ThemeChange::Background(color))
            );
        }
    }

    #[test]
    fn a_missing_setup_window_config_fails_with_fixed_text() {
        use tauri::utils::config::WindowConfig;
        let named = |label: &str| WindowConfig {
            label: label.into(),
            ..Default::default()
        };
        let err = setup_window_config(&[named("chat"), named("Setup")]).unwrap_err();
        assert_eq!(err.to_string(), SETUP_WINDOW_MISSING);
        assert_eq!(
            setup_window_config(&[]).unwrap_err().to_string(),
            SETUP_WINDOW_MISSING
        );
        let found = setup_window_config(&[named("chat"), named("setup")]).unwrap();
        assert_eq!(found.label, "setup");
    }

    #[test]
    fn chat_background_maps_saved_and_system_appearance_to_palette() {
        use tauri::Theme::{Dark, Light};
        use tauri::webview::Color;

        let dark = Color(12, 12, 12, 255);
        let light = Color(250, 250, 248, 255);
        for (saved, os, expected) in [
            (None, Some(Light), light),
            (None, Some(Dark), dark),
            (None, None, dark),
            (Some(Theme::Dark), Some(Light), dark),
            (Some(Theme::Light), Some(Dark), light),
            (Some(Theme::System), Some(Light), light),
            (Some(Theme::System), Some(Dark), dark),
            (Some(Theme::System), None, dark),
        ] {
            assert_eq!(chat_background(saved, || os), expected);
        }
    }

    #[test]
    fn theme_trace_labels_each_action_and_gtk_value() {
        use tauri::Theme::{Dark, Light};

        for (reported, action, skipped, gtk, expected) in [
            (
                Light,
                Some(ThemeChange::Reassert(Dark)),
                false,
                Some(false),
                "theme event light reassert-dark gtk=light",
            ),
            (
                Light,
                Some(ThemeChange::Reassert(Dark)),
                true,
                Some(false),
                "theme event light reassert-dark-skipped gtk=light",
            ),
            (
                Dark,
                Some(ThemeChange::Reassert(Light)),
                false,
                Some(true),
                "theme event dark reassert-light gtk=dark",
            ),
            (
                Dark,
                Some(ThemeChange::Reassert(Light)),
                true,
                Some(true),
                "theme event dark reassert-light-skipped gtk=dark",
            ),
            (
                Dark,
                None,
                false,
                Some(true),
                "theme event dark none gtk=dark",
            ),
            (
                Light,
                Some(ThemeChange::Background(CHAT_BG_LIGHT)),
                false,
                Some(false),
                "theme event light background-light gtk=light",
            ),
            (
                Dark,
                Some(ThemeChange::Background(CHAT_BG_DARK)),
                false,
                Some(true),
                "theme event dark background-dark gtk=dark",
            ),
            (
                Light,
                None,
                false,
                None,
                "theme event light none gtk=unknown",
            ),
        ] {
            assert_eq!(
                theme_trace(reported, action.as_ref(), skipped, gtk),
                expected
            );
        }
    }

    #[test]
    fn gtk_hold_restores_only_explicit_mismatch() {
        use Theme::{Dark, Light, System};

        for (saved, current_dark, expected) in [
            (Some(Dark), false, Some(true)),
            (Some(Light), true, Some(false)),
            (None, false, None),
            (None, true, None),
            (Some(System), true, None),
            (Some(System), false, None),
            (Some(Dark), true, None),
            (Some(Light), false, None),
        ] {
            assert_eq!(gtk_dark_hold(saved, current_dark), expected);
        }

        // A new saved choice replaces the old one, even for the same current GTK value.
        let mut saved = Some(Dark);
        assert_eq!(gtk_dark_hold(saved, false), Some(true));
        saved = Some(Light);
        assert_eq!(gtk_dark_hold(saved, false), None);
        assert_eq!(gtk_dark_hold(saved, true), Some(false));
    }

    /// The sizes count the web viewport only when the title bar sits outside the content view
    /// (Tauri's default macOS style overlaps it and the page loses the title bar's height).
    #[cfg(target_os = "macos")]
    #[test]
    fn chat_title_bar_sits_outside_the_web_viewport() {
        assert!(matches!(CHAT_TITLE_BAR, tauri::TitleBarStyle::Transparent));
    }

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |k| {
            pairs
                .iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| OsString::from(*v))
        }
    }
    fn no_bundle() -> Option<PathBuf> {
        None
    }
    fn full() -> Vec<(&'static str, &'static str)> {
        vec![
            ("CHELA_APP_CHELA", "c"),
            ("CHELA_APP_CWD", "/w"),
            ("CHELA_APP_MODEL", "m"),
        ]
    }
    /// A temp config dir with a runnable fixture executable and a work directory.
    fn fixture() -> (tempfile::TempDir, Settings) {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fake-chela");
        fs::write(&exe, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let work = dir.path().join("work");
        fs::create_dir(&work).unwrap();
        let settings = Settings {
            executable: exe,
            working_directory: work,
            model: "m1".into(),
            models: Vec::new(),
        };
        (dir, settings)
    }
    fn write(dir: &Path, text: &str) {
        fs::write(dir.join("config.json"), text).unwrap();
    }
    fn from_dir(dir: &Path) -> Result<Config, String> {
        launch_from_dir(dir).map(|(config, _)| config)
    }
    fn launch_from_dir(dir: &Path) -> Result<(Config, Vec<String>), String> {
        let d = dir.to_path_buf();
        launch_config_from(env(&[]), move || Ok(d), no_bundle)
    }
    fn json(s: &Settings) -> String {
        serde_json::json!({"executable": s.executable, "working_directory": s.working_directory, "model": s.model}).to_string()
    }

    #[test]
    fn full_environment_wins_without_touching_the_file_source() {
        let called = Cell::new(false);
        let mut pairs = full();
        pairs.push(("CHELA_APP_UI_DIR", "/ui"));
        let bundle_called = Cell::new(false);
        let (cfg, models) = launch_config_from(
            env(&pairs),
            || {
                called.set(true);
                Err(())
            },
            || {
                bundle_called.set(true);
                Some(PathBuf::from("/bundle"))
            },
        )
        .unwrap();
        assert!(models.is_empty());
        assert!(!called.get());
        assert!(
            !bundle_called.get(),
            "CHELA_APP_UI_DIR wins without a bundle lookup"
        );
        assert_eq!(cfg.model, "m");
        assert_eq!(cfg.ui_dir, Some(PathBuf::from("/ui")));
    }

    #[test]
    fn partial_or_empty_environment_never_falls_back_to_the_file() {
        let (dir, s) = fixture();
        write(dir.path(), &json(&s));
        let d = dir.path().to_path_buf();
        for pairs in [
            vec![("CHELA_APP_CHELA", "c")],
            vec![("CHELA_APP_CWD", "/w"), ("CHELA_APP_MODEL", "m")],
            vec![
                ("CHELA_APP_CHELA", "c"),
                ("CHELA_APP_CWD", "/w"),
                ("CHELA_APP_MODEL", ""),
            ],
            vec![
                ("CHELA_APP_CHELA", ""),
                ("CHELA_APP_CWD", ""),
                ("CHELA_APP_MODEL", ""),
            ],
        ] {
            let called = Cell::new(false);
            let d = d.clone();
            let got = launch_config_from(
                env(&pairs),
                || {
                    called.set(true);
                    Ok(d)
                },
                no_bundle,
            );
            assert_eq!(got.err().as_deref(), Some(PARTIAL), "{pairs:?}");
            assert!(!called.get(), "{pairs:?}");
        }
    }

    #[test]
    fn file_only_settings_launch_and_ui_dir_stays_independent() {
        let (dir, s) = fixture();
        write(dir.path(), &json(&s));
        let cfg = from_dir(dir.path()).unwrap();
        assert_eq!(
            (cfg.chela, cfg.cwd, cfg.model),
            (
                s.executable.clone(),
                s.working_directory.clone(),
                "m1".into()
            )
        );
        assert_eq!(cfg.ui_dir, None);
        let d = dir.path().to_path_buf();
        let (cfg, _) = launch_config_from(
            env(&[("CHELA_APP_UI_DIR", "/ui")]),
            move || Ok(d),
            no_bundle,
        )
        .unwrap();
        assert_eq!(cfg.ui_dir, Some(PathBuf::from("/ui")));
    }

    #[test]
    fn file_models_reach_the_launch_and_bad_ones_prevent_it_with_fixed_text() {
        let (dir, s) = fixture();
        let record = |models: serde_json::Value| {
            serde_json::json!({"executable": s.executable, "working_directory": s.working_directory,
                "model": "agent/claude-sonnet-5", "models": models})
            .to_string()
        };
        write(dir.path(), &record(serde_json::json!(["glm-5.2"])));
        let (cfg, models) = launch_from_dir(dir.path()).unwrap();
        assert_eq!(cfg.model, "agent/claude-sonnet-5");
        assert_eq!(models, ["glm-5.2"]);
        write(dir.path(), &json(&s));
        assert!(launch_from_dir(dir.path()).unwrap().1.is_empty());
        write(
            dir.path(),
            &record(serde_json::json!([format!("-{SENTINEL}")])),
        );
        let err = from_dir(dir.path()).err().expect("must not launch");
        assert_eq!(
            err,
            "config.json: models has an invalid id or more than 7 entries"
        );
        assert!(!err.contains(SENTINEL), "{err}");
        let eight: Vec<String> = (0..8).map(|i| format!("{SENTINEL}{i}")).collect();
        write(dir.path(), &record(serde_json::json!(eight)));
        let err = from_dir(dir.path()).err().expect("must not launch");
        assert_eq!(
            err,
            "config.json: models has an invalid id or more than 7 entries"
        );
        // A wrongly typed list is a schema error, not a model error.
        write(dir.path(), &record(serde_json::json!([1])));
        let err = from_dir(dir.path()).err().expect("must not launch");
        assert!(err.contains("not a valid settings record"), "{err}");
    }

    #[test]
    fn missing_file_and_failed_dir_lookup_are_distinct_and_create_nothing() {
        let (dir, _) = fixture();
        assert_eq!(from_dir(dir.path()).err().as_deref(), Some(NO_FILE));
        assert!(!dir.path().join("config.json").exists());
        let got = launch_config_from(env(&[]), || Err(()), no_bundle);
        assert_eq!(got.err().as_deref(), Some(NO_DIR));
        let got = launch_config_from(env(&[]), || Ok(PathBuf::from("relative")), no_bundle);
        assert_eq!(
            got.err().as_deref(),
            Some("config.json: a path is not supported or the settings location is unusable")
        );
    }

    #[test]
    fn the_bundled_ui_is_used_only_when_the_variable_is_unset_or_empty() {
        let bundle = || Some(PathBuf::from("/bundle/ui"));
        // Environment source: unset and empty both fall back; a set value wins.
        let (cfg, _) = launch_config_from(env(&full()), || Err(()), bundle).unwrap();
        assert_eq!(cfg.ui_dir, Some(PathBuf::from("/bundle/ui")));
        let mut empty = full();
        empty.push(("CHELA_APP_UI_DIR", ""));
        let (cfg, _) = launch_config_from(env(&empty), || Err(()), bundle).unwrap();
        assert_eq!(cfg.ui_dir, Some(PathBuf::from("/bundle/ui")));
        let mut set = full();
        set.push(("CHELA_APP_UI_DIR", "/ui"));
        let (cfg, _) = launch_config_from(env(&set), || Err(()), bundle).unwrap();
        assert_eq!(cfg.ui_dir, Some(PathBuf::from("/ui")));
        // File source: same rule.
        let (dir, s) = fixture();
        write(dir.path(), &json(&s));
        let d = dir.path().to_path_buf();
        let (cfg, _) = launch_config_from(env(&[]), move || Ok(d), bundle).unwrap();
        assert_eq!(cfg.ui_dir, Some(PathBuf::from("/bundle/ui")));
        // No bundle (dev build): unchanged, and the launch check gives the fixed text.
        let (cfg, _) = launch_config_from(env(&full()), || Err(()), no_bundle).unwrap();
        assert_eq!(cfg.ui_dir, None);
        assert_eq!(check_ui(cfg.ui_dir.as_deref()), Err(NO_UI.to_string()));
    }

    type Launch = Result<(Config, Vec<String>), String>;

    /// `launch_config` with the lookup, config dir and bundle injected: the launch result (after
    /// `for_build`) and every warning line, for a bundled (`true`) or dev (`false`) build.
    fn launch_as(
        bundled: bool,
        pairs: &[(&str, &str)],
        dir: Option<&Path>,
        bundle: Option<&str>,
    ) -> (Launch, Vec<String>) {
        let warned = std::cell::RefCell::new(Vec::new());
        let get = settings_env(bundled, env(pairs), |l| warned.borrow_mut().push(l));
        let d = dir.map(Path::to_path_buf);
        let got = launch_config_from(get, move || d.ok_or(()), || bundle.map(PathBuf::from))
            .map_err(|e| for_build(e, bundled));
        (got, warned.into_inner())
    }

    /// Every settings variable set to a sentinel value (the core three plus the UI folder).
    fn all_overrides() -> Vec<(&'static str, &'static str)> {
        OVERRIDES.iter().map(|k| (*k, SENTINEL)).collect()
    }

    #[test]
    fn plain_cargo_builds_are_dev_builds_that_keep_the_overrides() {
        // `cargo test`/`cargo run` and the smoke build never enable `tauri/custom-protocol`.
        assert_eq!(bundled_build(), !tauri::is_dev());
        #[cfg(dev)]
        assert!(!bundled_build());
        // `cargo test --features tauri/custom-protocol` checks the other side of the gate.
        #[cfg(not(dev))]
        assert!(bundled_build());
    }

    #[test]
    fn a_dev_build_keeps_every_override_and_logs_nothing() {
        let (dir, s) = fixture();
        write(dir.path(), &json(&s));
        let mut pairs = full();
        pairs.push(("CHELA_APP_UI_DIR", "/ui"));
        let (got, warned) = launch_as(false, &pairs, Some(dir.path()), Some("/bundle/ui"));
        let (cfg, models) = got.unwrap();
        assert_eq!(
            (cfg.chela, cfg.cwd, cfg.model.as_str(), cfg.ui_dir),
            ("c".into(), "/w".into(), "m", Some(PathBuf::from("/ui")))
        );
        assert!(models.is_empty());
        assert!(warned.is_empty());
        // A partial set is still the setup error, and the dev texts still name the variables.
        let (got, _) = launch_as(false, &full()[..1], Some(dir.path()), None);
        assert_eq!(got.err().as_deref(), Some(PARTIAL));
        let (got, _) = launch_as(false, &[], None, None);
        assert_eq!(got.err().as_deref(), Some(NO_DIR));
        assert_eq!(for_build(NO_UI.into(), false), NO_UI);
    }

    #[test]
    fn a_bundled_build_reads_only_the_file_and_the_bundled_ui_with_both_sources_present() {
        let (dir, s) = fixture();
        write(dir.path(), &json(&s));
        let (got, warned) = launch_as(true, &all_overrides(), Some(dir.path()), Some("/bundle/ui"));
        let (cfg, _) = got.unwrap();
        assert_eq!(
            (cfg.chela, cfg.cwd, cfg.model.as_str(), cfg.ui_dir),
            (
                s.executable.clone(),
                s.working_directory.clone(),
                "m1",
                Some(PathBuf::from("/bundle/ui"))
            )
        );
        // One fixed line: the names of what was set, never a value.
        assert_eq!(
            warned,
            [format!(
                "{IGNORED} CHELA_APP_CHELA CHELA_APP_CWD CHELA_APP_MODEL CHELA_APP_UI_DIR\n"
            )]
        );
        assert!(!warned[0].contains(SENTINEL));
        // A partial or empty set is not an error either: it is ignored the same way.
        for pairs in [
            vec![("CHELA_APP_CWD", SENTINEL)],
            vec![("CHELA_APP_CHELA", ""), ("CHELA_APP_UI_DIR", "")],
        ] {
            let (got, warned) = launch_as(true, &pairs, Some(dir.path()), Some("/bundle/ui"));
            let (cfg, _) = got.expect("file source");
            assert_eq!(cfg.model, "m1");
            assert_eq!(cfg.ui_dir, Some(PathBuf::from("/bundle/ui")));
            let names: Vec<&str> = pairs.iter().map(|(k, _)| *k).collect();
            assert_eq!(warned, [format!("{IGNORED} {}\n", names.join(" "))]);
        }
        // Nothing set: nothing logged.
        let (got, warned) = launch_as(true, &[], Some(dir.path()), Some("/bundle/ui"));
        assert!(got.is_ok() && warned.is_empty());
    }

    #[test]
    fn a_bundled_build_never_launches_from_the_environment_alone() {
        // Full overrides, no config.json, no bundled UI: the file errors, never an env launch.
        let (dir, _) = fixture();
        let (got, warned) = launch_as(true, &all_overrides(), Some(dir.path()), None);
        assert_eq!(got.err().as_deref(), Some(NO_FILE_INSTALLED));
        assert_eq!(warned.len(), 1);
        let (got, _) = launch_as(true, &all_overrides(), None, None);
        assert_eq!(got.err().as_deref(), Some(NO_DIR_INSTALLED));
        // CHELA_APP_UI_DIR cannot stand in for a missing bundle.
        let (dir, s) = fixture();
        write(dir.path(), &json(&s));
        let (got, _) = launch_as(true, &all_overrides(), Some(dir.path()), None);
        let (cfg, _) = got.unwrap();
        assert_eq!(cfg.ui_dir, None);
        let ui = check_ui(cfg.ui_dir.as_deref()).map_err(|e| for_build(e, true));
        assert_eq!(ui, Err(NO_UI_INSTALLED.to_string()));
    }

    #[test]
    fn installed_texts_do_not_suggest_the_ignored_variables() {
        for (dev, installed) in [
            (NO_FILE, NO_FILE_INSTALLED),
            (NO_DIR, NO_DIR_INSTALLED),
            (NO_UI, NO_UI_INSTALLED),
        ] {
            assert_eq!(for_build(dev.into(), true), installed);
            assert!(!installed.contains("CHELA_APP"), "{installed}");
        }
        // The smoke matches these prefixes; other errors pass through unchanged.
        assert!(NO_FILE_INSTALLED.starts_with("no settings: create config.json"));
        assert!(NO_UI_INSTALLED.contains("needs the built UI"));
        assert_eq!(
            for_build("config.json is too large".into(), true),
            "config.json is too large"
        );
        assert!(!IGNORED.contains('\n') && !IGNORED.contains("{"));
    }

    /// A fake `<name>/Contents/{MacOS/chela-app, Resources/ui/index.html}` under a temp dir.
    fn fake_bundle(root: &Path, name: &str) -> (PathBuf, PathBuf) {
        let contents = root.join(name).join("Contents");
        let exe = contents.join("MacOS").join("chela-app");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, "").unwrap();
        let ui = contents.join("Resources").join("ui");
        fs::create_dir_all(&ui).unwrap();
        fs::write(ui.join("index.html"), "<!doctype html>").unwrap();
        (exe, contents.join("Resources"))
    }

    #[test]
    fn the_bundled_ui_must_be_inside_the_running_app() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (exe, res) = fake_bundle(root, "chela-app.app");
        let ui = ui_in_bundle(&exe, &res).expect("inside the app");
        assert_eq!(ui, res.join("ui").canonicalize().unwrap());
        assert_eq!(check_ui(Some(&ui)), Ok(()));

        // Not an .app, or not the MacOS/Contents layout: no fallback.
        let (exe2, res2) = fake_bundle(root, "plain");
        assert_eq!(ui_in_bundle(&exe2, &res2), None);
        let loose = root.join("target").join("release");
        fs::create_dir_all(loose.join("ui")).unwrap();
        fs::write(loose.join("chela-app"), "").unwrap();
        assert_eq!(ui_in_bundle(&loose.join("chela-app"), &loose), None);

        // A resource dir other than the running app's own: no fallback.
        let (_, other_res) = fake_bundle(root, "other.app");
        assert_eq!(ui_in_bundle(&exe, &other_res), None);
        assert_eq!(ui_in_bundle(&exe, root), None);
        assert_eq!(ui_in_bundle(&exe, &root.join("missing")), None);

        // Missing ui folder: no fallback, so the launch check gives the fixed text.
        let (exe3, res3) = fake_bundle(root, "noui.app");
        fs::remove_dir_all(res3.join("ui")).unwrap();
        assert_eq!(ui_in_bundle(&exe3, &res3), None);
        // A ui folder without index.html resolves but still fails the launch check.
        let (exe4, res4) = fake_bundle(root, "noindex.app");
        fs::remove_file(res4.join("ui").join("index.html")).unwrap();
        let got = ui_in_bundle(&exe4, &res4);
        assert!(got.is_some());
        assert_eq!(check_ui(got.as_deref()), Err(NO_UI.to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_out_of_the_bundle_is_refused() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let outside = root.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("index.html"), "x").unwrap();

        // Contents/Resources/ui -> outside.
        let (exe, res) = fake_bundle(root, "a.app");
        fs::remove_dir_all(res.join("ui")).unwrap();
        symlink(&outside, res.join("ui")).unwrap();
        assert_eq!(ui_in_bundle(&exe, &res), None);

        // Contents/Resources -> outside (which has a ui folder).
        fs::create_dir(outside.join("ui")).unwrap();
        let (exe, res) = fake_bundle(root, "b.app");
        fs::remove_dir_all(&res).unwrap();
        symlink(&outside, &res).unwrap();
        assert_eq!(ui_in_bundle(&exe, &res), None);

        // `ui_in_bundle` alone canonicalizes a symlinked exe path to the real bundle. This does not
        // make a symlinked launcher work: on macOS Tauri's `resource_dir` (`starting_binary`)
        // refuses a symlinked executable, so `bundled_ui_dir` gets no resource dir, returns
        // `None`, and the launch fails closed with `NO_UI`.
        let (exe, res) = fake_bundle(root, "c.app");
        let link = root.join("launcher");
        symlink(&exe, &link).unwrap();
        assert_eq!(
            ui_in_bundle(&link, &res),
            Some(res.join("ui").canonicalize().unwrap())
        );
    }

    #[test]
    fn a_broken_bundle_gives_the_fixed_text_without_its_path() {
        let tmp = tempfile::tempdir().unwrap();
        let (exe, res) = fake_bundle(tmp.path(), &format!("{SENTINEL}.app"));
        fs::remove_file(res.join("ui").join("index.html")).unwrap();
        let msg = check_ui(ui_in_bundle(&exe, &res).as_deref()).expect_err("no index");
        assert_eq!(msg, NO_UI);
        assert!(!msg.contains(SENTINEL) && !msg.contains(&*tmp.path().to_string_lossy()));
        // The smoke matches this phrase; the bundle case adds the reinstall step.
        assert!(msg.contains("needs the built UI") && msg.contains("reinstall the app"));
    }

    #[test]
    fn bad_files_and_records_prevent_launch_with_fixed_text() {
        let (dir, s) = fixture();
        let p = dir.path();
        let cases: Vec<(String, &str)> = vec![
            (
                format!("{{\"executable\": \"{SENTINEL}"),
                "not a valid settings record",
            ),
            (format!("[\"{SENTINEL}\"]"), "not a valid settings record"),
            (
                json(&Settings {
                    model: SENTINEL.into(),
                    executable: "/nonexistent-dir/x".into(),
                    ..Settings {
                        executable: s.executable.clone(),
                        working_directory: s.working_directory.clone(),
                        model: String::new(),
                        models: Vec::new(),
                    }
                }),
                "executable is not a runnable file",
            ),
            (
                json(&Settings {
                    executable: s.executable.clone(),
                    working_directory: p.join(SENTINEL),
                    model: "m".into(),
                    models: Vec::new(),
                }),
                "working_directory is not a directory",
            ),
            (
                json(&Settings {
                    executable: p.join("work"),
                    working_directory: s.working_directory.clone(),
                    model: "m".into(),
                    models: Vec::new(),
                }),
                "executable is not a runnable file",
            ),
            (
                json(&Settings {
                    executable: s.executable.clone(),
                    working_directory: s.working_directory.clone(),
                    model: "  ".into(),
                    models: Vec::new(),
                }),
                "not a valid settings record",
            ),
        ];
        for (text, want) in cases {
            write(p, &text);
            let err = from_dir(p).err().expect("must not launch");
            assert!(err.contains(want), "{err}");
            assert!(
                !err.contains(SENTINEL) && !err.contains(p.to_str().unwrap()),
                "{err}"
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            write(p, &json(&s));
            fs::set_permissions(&s.executable, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(from_dir(p).err().unwrap().contains("not a runnable file"));
        }
        fs::remove_file(p.join("config.json")).unwrap();
        fs::create_dir(p.join("config.json")).unwrap();
        assert_eq!(
            from_dir(p).err().as_deref(),
            Some("config.json could not be read")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn stop_diagnostic_uses_only_the_typed_outcome() {
        use std::os::unix::process::ExitStatusExt;

        for (end, expected) in [
            (
                Teardown::Exited(std::process::ExitStatus::from_raw(9)),
                "chela-app: stop outcome: child exit observed\n",
            ),
            (
                Teardown::NotSpawned,
                "chela-app: stop outcome: no child spawned\n",
            ),
            (
                Teardown::TimedOut,
                "chela-app: stop outcome: caller deadline elapsed; exit not observed\n",
            ),
            (
                Teardown::Unconfirmed("private payload: child exit observed".into()),
                "chela-app: stop outcome: cleanup unconfirmed; child may still be running\n",
            ),
        ] {
            assert_eq!(stop_diagnostic(&end), expected);
        }
    }

    #[cfg(target_os = "linux")]
    fn start_shutdown_fixture(bridge: &Bridge) -> (tempfile::TempDir, TaskId) {
        let dir = tempfile::tempdir().unwrap();
        let id = tauri::async_runtime::block_on(async {
            bridge
                .managed
                .start(
                    Config {
                        chela: crate::life::native_fixture(),
                        cwd: dir.path().to_owned(),
                        model: "hold".into(),
                        port: 0,
                        ui_dir: Some(dir.path().to_owned()),
                        launch_env: None,
                    },
                    &[],
                    None,
                )
                .unwrap();
            let pending = bridge
                .life
                .prepare(|| bridge.managed.prepare(TaskStart::default()))
                .unwrap()
                .unwrap()
                .ready()
                .await
                .unwrap();
            let id = bridge.life.initial_id().unwrap();
            assert!(matches!(
                bridge
                    .life
                    .activate(|startup| bridge.managed.attach(id, startup, pending)),
                Activated::Published
            ));
            assert!(bridge.life.revealed());
            id
        });
        (dir, id)
    }

    #[cfg(target_os = "linux")]
    fn add_shutdown_peer(bridge: &Bridge) -> TaskId {
        tauri::async_runtime::block_on(async {
            let TaskAdmission::Started(id, pending) = bridge
                .life
                .prepare_task(10, || bridge.managed.prepare(TaskStart::default()))
                .unwrap()
            else {
                panic!("second fixture was not admitted");
            };
            let ready = pending.ready().await.unwrap();
            assert!(matches!(
                bridge
                    .life
                    .activate_task(id, |startup| bridge.managed.attach(id, startup, ready)),
                Activated::Published
            ));
            id
        })
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn task_close_deadline_then_real_reap_allows_clean_quit() {
        let bridge = Bridge::default();
        let (_dir, peer) = start_shutdown_fixture(&bridge);
        let peer_child = bridge.life.observe_task(peer).unwrap();
        let id = add_shutdown_peer(&bridge);
        let child = bridge.life.observe_task(id).unwrap();
        let (_, stop) = bridge.life.close_task(id.value()).unwrap();
        let probe = || bridge.life.prepare_task::<(), _>(11, || Err(()));
        assert!(matches!(probe(), Err(AdmissionError::AtCapacity)));
        assert!(!child.confirmed_gone());
        // A deliberately spent caller budget cannot claim even a very fast later reap.
        assert!(matches!(
            bridge.finish_task_until(id, stop, Instant::now()),
            Some(Teardown::TimedOut)
        ));
        let end = child.observe_until(Instant::now() + EXIT_WAIT);
        assert!(matches!(end, Teardown::Exited(_)), "{end:?}");
        assert!(child.confirmed_gone());
        assert!(bridge.life.note_terminal(id, false));
        bridge
            .life
            .with_snapshot(|id, _, _| id, |tasks, _| assert_eq!(tasks, [peer]))
            .unwrap();
        assert!(matches!(probe(), Err(AdmissionError::Prepare(()))));
        assert!(!peer_child.confirmed_gone());
        bridge.stop_until(Instant::now() + EXIT_WAIT, report_stop);
        assert!(peer_child.confirmed_gone());
        assert_eq!(
            stop_log::native_exit(0, bridge.uncertain.get().is_some(), false, Ok(())),
            0
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn quit_reports_real_detached_child_that_outlives_its_deadline() {
        let bridge = Bridge::default();
        let (_dir, id) = start_shutdown_fixture(&bridge);
        let peer = bridge
            .life
            .observe_task(add_shutdown_peer(&bridge))
            .unwrap();
        let child = bridge.life.observe_task(id).unwrap();
        let (_, held_stop) = bridge.life.close_task(id.value()).unwrap();
        // Keep the Close owner alive without requesting stop until Quit has timed out.
        let start = Instant::now();
        let budget = Duration::from_millis(500);
        let cutoff = bridge.shutdown_deadline(start - (EXIT_WAIT - budget));
        let mut reports = Vec::new();
        bridge.stop_until(bridge.shutdown_deadline(start), |end, deadline| {
            stop_log::verify_expired_report(stop_diagnostic(end), deadline);
            reports.push((stop_diagnostic(end), deadline));
        });
        let elapsed = start.elapsed();
        let still_live = !child.confirmed_gone();
        // Reap before asserting so a failed timing check also cleans up the fixture.
        let end = halt_until(held_stop, Instant::now() + EXIT_WAIT);
        assert!(matches!(end, Some(Teardown::Exited(_))), "{end:?}");
        assert!(
            (budget..Duration::from_secs(3)).contains(&elapsed),
            "Quit waited {elapsed:?}"
        );
        assert!(still_live);
        assert!(peer.confirmed_gone());
        assert_eq!(reports, [(CHILD_EXIT_OBSERVED, Some(cutoff))]);
        assert_eq!(bridge.uncertain.get(), Some(&UncertainStop::Deadline));
        assert_eq!(stop_log::native_exit(0, true, false, Ok(())), 2);
        assert_eq!(stop_log::native_exit(7, true, false, Ok(())), 7);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn quit_classifies_a_detached_reap_after_cutoff_before_collection() {
        let bridge = Bridge::default();
        let (_dir, id) = start_shutdown_fixture(&bridge);
        let child = bridge.life.observe_task(id).unwrap();
        let (_, stop) = bridge.life.close_task(id.value()).unwrap();
        let deadline = Instant::now();
        let end = halt_until(stop, deadline + EXIT_WAIT);
        assert!(matches!(end, Some(Teardown::Exited(_))), "{end:?}");
        assert!(child.confirmed_gone());
        assert!(matches!(child.observe_until(deadline), Teardown::TimedOut));

        bridge.stop_until(deadline, report_stop);
        assert_eq!(bridge.uncertain.get(), Some(&UncertainStop::Deadline));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn earliest_uncertainty_is_latched() {
        let first = std::sync::OnceLock::new();
        UncertainStop::record(&first, &Teardown::NotSpawned);
        assert_eq!(first.get(), None);
        UncertainStop::record(&first, &Teardown::Unconfirmed("private".into()));
        UncertainStop::record(&first, &Teardown::TimedOut);
        UncertainStop::record(&first, &Teardown::NotSpawned);
        assert_eq!(first.get(), Some(&UncertainStop::Unconfirmed));
    }

    #[test]
    fn timed_out_and_unconfirmed_stay_distinct() {
        assert_eq!(unconfirmed(&Teardown::NotSpawned), None);
        let late = unconfirmed(&Teardown::TimedOut).expect("timeout is reported");
        assert!(late.contains("did not stop within 10 s"), "{late}");
        let why = unconfirmed(&Teardown::Unconfirmed("no exit after kill".into()))
            .expect("unconfirmed is reported");
        assert!(why.contains("not confirmed (no exit after kill)"), "{why}");
        assert_ne!(late, why);
    }

    #[test]
    fn long_startup_failure_keeps_the_uncertain_shutdown_warning() {
        let why = format!(
            "https://private.invalid/path {}",
            "startup reason ".repeat(80)
        );
        for outcome in [
            Teardown::TimedOut,
            Teardown::Unconfirmed("private-diagnostic ".repeat(80)),
        ] {
            let visible = super::failure_text(Some(&outcome), &why);
            assert!(visible.contains("may still be running"), "{visible}");
            assert!(visible.contains("<address> startup reason"), "{visible}");
            assert!(visible.chars().count() <= 300, "{visible}");
        }
    }

    /// End must stop the child even while Pending is still waiting for the handshake.
    /// Linux: `/proc/<pid>` proves the reap.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_end_while_starting_stops_and_reaps_the_prepared_child() {
        let dir = tempfile::tempdir().expect("temp dir");
        let cfg = Config {
            chela: crate::life::native_fixture(),
            cwd: dir.path().into(),
            model: "hold-pending".into(),
            port: 0,
            ui_dir: None,
            launch_env: None,
        };
        let l = Life::<Startup, Running>::default();
        let pending = l
            .prepare(|| app::prepare(cfg))
            .expect("prepare")
            .expect("idle");
        // Drive the handshake so the child gets its input, but keep the future (and Pending)
        // alive through End. A complete PID line is the fixture's signal to call End.
        let mut handshake = Box::pin(pending.ready());
        let pid_file = dir.path().join("owned-pids");
        let published_pid = async {
            loop {
                match fs::read_to_string(&pid_file) {
                    Ok(text) if text.ends_with('\n') => {
                        break text.trim().parse::<u32>().expect("one child PID");
                    }
                    Ok(_) => (), // The write may not be complete yet.
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
                    Err(err) => panic!("could not read fixture PID: {err}"),
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let pid = tokio::select! {
            biased;
            result = &mut handshake => {
                match result {
                    Ok(_) => panic!("fixture unexpectedly completed the handshake"),
                    Err(err) => panic!("fixture startup failed: {err}"),
                }
            }
            result = tokio::time::timeout(Duration::from_secs(5), published_pid) => {
                result.expect("fixture did not publish its PID within 5 s")
            }
        };
        let proc = format!("/proc/{pid}");
        assert!(
            Path::new(&proc).exists(),
            "prepared child must still be alive"
        );
        let Stop::Startup(s) = l.end() else { panic!() };
        let end = s.stop_blocking(EXIT_WAIT);
        assert!(matches!(end, Teardown::Exited(_)), "observed exit");
        assert!(
            !Path::new(&proc).exists(),
            "the child must be reaped, not a zombie"
        );
        assert!(
            matches!(l.end(), Stop::Nothing),
            "a replayed end stops nothing"
        );
        drop(handshake);
    }

    #[test]
    fn a_panicking_readiness_worker_is_observed_with_fixed_text() {
        use tauri::async_runtime::{block_on, spawn};
        let seen = |w| block_on(observe::<u8>(w));
        assert_eq!(
            seen(spawn(async { Ok(7) })),
            Ok(7),
            "success passes through"
        );
        assert_eq!(
            seen(spawn(async { Err("boom".into()) })),
            Err("boom".into())
        );
        let aborted = spawn(std::future::pending::<Result<u8, String>>());
        aborted.abort();
        assert_eq!(
            seen(aborted),
            Err(WORKER_FAILED.into()),
            "an abort is observed too"
        );
        let secret = "benign-synthetic-payload";
        let got = seen(spawn(async move { panic!("{secret}") }));
        assert_eq!(
            got,
            Err(WORKER_FAILED.into()),
            "a panic is observed, not dropped"
        );
        assert!(
            !got.unwrap_err().contains(secret),
            "the payload is never formatted"
        );
    }

    #[test]
    fn a_missing_setup_window_is_reported() {
        assert_eq!(deliver_target::<u8>(None), Err(NO_SETUP));
        assert_eq!(deliver_target(Some(1)), Ok(1));
    }

    #[test]
    fn render_script_reads_back_only_when_armed() {
        let plain = render_script("\"x\"", 7, false, false);
        assert!(plain.contains(
            "s.textContent='';s.setAttribute('data-version','7');s.setAttribute('data-status',\"x\")"
        ));
        assert!(!plain.contains("smoke_rendered") && !plain.contains("remove()"));
        let armed = render_script("\"x\"", 7, true, true);
        assert!(armed.contains("smoke_rendered") && armed.contains("d.remove()"));
    }

    #[test]
    fn a_missing_status_falls_back_to_the_body() {
        for smoke in [false, true] {
            let js = render_script("\"x\"", 1, smoke, false);
            assert!(js.contains("else if(document.body){document.body.textContent=\"x\""));
        }
    }

    /// Rule #21: the page gets a fixed code, never the text (which can carry chela's cause codes,
    /// a path or an OS message).
    #[test]
    fn the_setup_page_gets_only_fixed_codes() {
        let cases = [
            (NO_FILE, "failed:settings_missing"),
            (NO_FILE_INSTALLED, "failed:settings_missing"),
            (PARTIAL, "failed:settings_partial"),
            (NO_DIR, "failed:config_dir"),
            (NO_DIR_INSTALLED, "failed:config_dir"),
            (
                "config.json: executable is not a runnable file",
                "failed:settings_invalid",
            ),
            (NO_UI, "failed:ui_missing"),
            (NO_UI_INSTALLED, "failed:ui_missing"),
            (
                chela_bridge::folder::LAUNCH_FOLDER_REFUSED,
                "failed:folder_refused",
            ),
            (
                chela_bridge::folder::LAUNCH_FOLDER_SHARED,
                "failed:folder_shared",
            ),
            (chela_bridge::folder::FOLDER_CHANGED, "failed:folder_shared"),
            (
                "chela readiness timed out: provider_auth_secret_xyz",
                "failed:readiness_timeout",
            ),
            (
                "unsupported chela version (found 0.0.0; need >=1.50.0, <2.0.0)",
                "failed:chela_version",
            ),
            (
                "unsupported chela version (found unreadable; need >=1.50.0, <2.0.0)",
                "failed:chela_version",
            ),
            (
                "unsupported chela version (found missing; need >=1.50.0, <2.0.0)",
                "failed:chela_version",
            ),
            (
                "cannot start chela /home/u/secret/chela: Permission denied",
                "failed:chela_cannot_start",
            ),
            (
                "chela stdout closed before process_start",
                "failed:chela_ended",
            ),
            (
                "chela ended before readiness: provider_auth",
                "failed:sign_in_required",
            ),
            (
                "chela ended before readiness: token_expired",
                "failed:sign_in_required",
            ),
            // A sign-in text is matched whole: a note after it is not one.
            (
                "chela ended before readiness: provider_auth; chela may still be running",
                "failed:chela_ended",
            ),
            (
                "chela startup failed: token_expired; x",
                "failed:chela_failed",
            ),
            (
                "chela ended before readiness: provider_auth_x",
                "failed:chela_ended",
            ),
            (
                "chela ended before readiness: provider_init",
                "failed:chela_ended",
            ),
            ("chela ended before readiness: other", "failed:chela_ended"),
            (
                "chela ended before readiness: no cause reported",
                "failed:chela_ended",
            ),
            ("invalid chela startup JSON: syntax", "failed:chela_failed"),
            ("invalid chela startup JSON: eof", "failed:chela_failed"),
            (
                "readiness probe rejected: queue_full",
                "failed:chela_failed",
            ),
            (
                "chela startup failed: provider_auth",
                "failed:sign_in_required",
            ),
            (
                "chela startup failed: token_expired",
                "failed:sign_in_required",
            ),
            ("chela startup failed: usage", "failed:chela_failed"),
            (
                "chela startup failed: token_expired more",
                "failed:chela_failed",
            ),
            // Only the ended / startup-failed causes: a timeout keeps its own code.
            (
                "chela readiness timed out: provider_auth",
                "failed:readiness_timeout",
            ),
            (
                "chela stdin, stdout or stderr is not piped",
                "failed:chela_failed",
            ),
            (
                "cannot start: diagnostics redaction could not be installed",
                "failed:app_init",
            ),
            ("could not show the chat window", "failed:chat_failed"),
            ("could not reserve the initial task", "failed:app_failed"),
            ("anything else /tmp/x", "failed:app_failed"),
        ];
        for (text, code) in cases {
            assert_eq!(notice_code(text, None), code, "{text}");
        }
        // The reason is classified before any teardown warning is put in front of it.
        assert_eq!(
            page_code(
                reason_code("could not show the chat window"),
                Some(&Teardown::TimedOut)
            ),
            "failed:chat_failed+stop_unconfirmed"
        );
        assert_eq!(
            notice_code(
                "chela did not stop within 10 s; it may still be running; could not show the chat window",
                Some(&Teardown::TimedOut)
            ),
            "failed:app_failed+stop_unconfirmed"
        );
        // The bridge's own teardown note after a fixed text keeps the code.
        assert_eq!(
            reason_code(&format!(
                "{}; chela may still be running",
                chela_bridge::wire::SANDBOX_REFUSED
            )),
            "sandbox_refused"
        );
        assert_eq!(
            notice_code(NO_FILE, Some(&Teardown::NotSpawned)),
            "failed:settings_missing"
        );
        // Every code is the fixed shape the page and the smoke rely on.
        for (text, _) in cases {
            let code = notice_code(text, Some(&Teardown::TimedOut));
            assert!(
                code.bytes()
                    .all(|b| b.is_ascii_lowercase() || b"_:+".contains(&b)),
                "{code}"
            );
        }
    }

    /// The bridge's startup texts are the source of truth (#200 rewrote their tails): every fixed
    /// text and prefix here that the bridge's startup produces must still be in its source, so a
    /// renamed text fails this test instead of falling through to `app_failed`.
    #[test]
    fn the_bridge_still_produces_every_startup_text() {
        let start = include_str!("../../../bridge/src/wire/start.rs");
        let exact = EXACT_REASONS
            .iter()
            .map(|(text, _)| *text)
            .filter(|text| text.starts_with("chela ") || text.starts_with("too many chela "));
        for text in exact {
            assert!(start.contains(&format!("\"{text}\"")), "{text}");
        }
        // A sign-in text: one of the bridge's prefixes, then one of its fixed sign-in causes.
        for text in SIGN_IN_REASONS {
            let (prefix, cause) = ["chela ended before readiness: ", "chela startup failed: "]
                .iter()
                .find_map(|prefix| Some((*prefix, text.strip_prefix(prefix)?)))
                .expect(text);
            assert!(start.contains(&format!("\"{prefix}")), "{text}");
            assert_eq!(
                chela_bridge::codes::sign_in_cause(cause),
                Some(cause),
                "{text}"
            );
        }
        for (prefix, _) in PREFIX_REASONS {
            if matches!(prefix, "config.json" | "cannot start: ") {
                continue; // the desktop's own texts, not the bridge's
            }
            assert!(start.contains(&format!("\"{prefix}")), "{prefix}");
        }
    }

    /// codex #255 M1, wire to Setup: a real bridge start against a chela that writes its frames
    /// and exits before reading the probe ends on the setup page's sign-in failure, and only
    /// with a recognised cause. The page then lists the sign-in options; no service is guessed.
    #[cfg(unix)]
    #[test]
    fn a_chela_that_cannot_sign_in_reaches_setup_as_a_sign_in_failure() {
        use crate::setup_cmd::{Failure, failure_for};
        use std::os::unix::fs::PermissionsExt;
        let start = r#"{"type":"process_start","seq":0,"version":"1.50.0"}"#;
        let fatal = |code: &str| format!(r#"{{"type":"error","fatal":true,"code":"{code}"}}"#);
        let end = r#"{"type":"process_end","reason":"x"}"#;
        let cases = [
            (format!("{start}\n{}\n{end}", fatal("provider_auth")), true),
            (format!("{start}\n{}", fatal("token_expired")), true),
            (fatal("provider_auth"), true),
            (format!("{start}\n{}\n{end}", fatal("provider_init")), false),
            (format!("{start}\n{end}"), false),
        ];
        for (output, sign_in) in cases {
            let dir = tempfile::tempdir().unwrap();
            let chela = dir.path().join("fake-chela");
            std::fs::write(
                &chela,
                format!("#!/bin/sh\nexec 0<&-\ncat <<'EOT'\n{output}\nEOT\n"),
            )
            .unwrap();
            std::fs::set_permissions(&chela, std::fs::Permissions::from_mode(0o700)).unwrap();
            let err = tauri::async_runtime::block_on(chela_bridge::wire::start(
                &chela,
                dir.path(),
                "chatgpt-codex/gpt-6.2",
            ))
            .err()
            .expect("never ready")
            .to_string();
            let code = notice_code(&err, None);
            if sign_in {
                assert_eq!(code, "failed:sign_in_required", "{output}\n=> {err}");
                assert_eq!(failure_for(&err), Failure::SignIn, "{err}");
            } else {
                assert_ne!(code, "failed:sign_in_required", "{output}\n=> {err}");
                assert!(
                    !matches!(failure_for(&err), Failure::SignIn),
                    "{output}\n=> {err}"
                );
            }
        }
    }

    /// Only a whole fixed text or a fixed prefix picks a code: a detail that happens to contain
    /// another code's text is the generic `app_failed`.
    #[test]
    fn a_detail_never_picks_the_code() {
        let cases = [
            "the bridge returned an invalid address: chela readiness timed out: x",
            "could not check the setup window (unsupported chela version 9)",
            "x cannot start chela /bin/chela",
            "anything; could not show the chat window",
            "detail: config.json is too large",
            "readiness",
            "chela",
            "provider says: needs the built UI",
        ];
        for text in cases {
            assert_eq!(reason_code(text), "app_failed", "{text}");
        }
        let refused = chela_bridge::folder::LAUNCH_FOLDER_REFUSED;
        assert_eq!(reason_code(&format!("x {refused}")), "app_failed");
        assert_eq!(reason_code(&format!("{refused}x")), "app_failed");
        assert_eq!(reason_code(refused), "folder_refused");
        // A detail after a fixed prefix does not change the prefix's code.
        assert_eq!(
            reason_code("cannot start chela /x: chela readiness timed out: y"),
            "chela_cannot_start"
        );
        // Every code is one the page knows.
        for (_, code) in EXACT_REASONS.iter().chain(&PREFIX_REASONS) {
            assert!(
                code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'),
                "{code}"
            );
        }
    }

    /// Drift tripwire: both smoke scripts target the Send marker on the real composer.
    /// The smoke arm, not this text match, proves that they drive the rendered composer.
    #[cfg(debug_assertions)]
    #[test]
    fn the_roundtrip_script_targets_the_real_composer() {
        let chat = include_str!("../../../ui/src/chat/Chat.tsx");
        assert!(chat.contains("id=\"composer-input\"") && chat.contains("role=\"log\""));
        assert!(chat.contains("<ComposerPrimitive.Root data-composer "));
        let (_, send_button) = chat.split_once("<ComposerPrimitive.Send ").unwrap();
        let (send_button, _) = send_button.split_once("</ComposerPrimitive.Send>").unwrap();
        let (attribute, value) = ("data-task-action", "chat-send");
        assert!(send_button.contains(&format!(r#"{attribute}="{value}""#)));
        let selector = format!("f.querySelector('button[{attribute}={value}]')");
        let (ready, send, reply) = (ROUNDTRIP[0].1, ROUNDTRIP[1].1, ROUNDTRIP[2].1);
        assert!(ready.contains("composer-input"));
        let reload = super::reload_steps("ping", "pong");
        for script in [send, reload[1].1.as_str()] {
            assert!(script.contains("composer-input"));
            assert!(script.contains("i.closest('[data-composer]')"));
            assert!(script.contains(&selector) && script.contains("b.click()"));
        }
        assert!(reply.contains("==='native round-trip pong 7f3a'"));
    }

    /// Controls for the desktop UI guard: each distinct bad state and the one good state.
    #[test]
    fn the_ui_guard_distinguishes_absent_missing_directory_index_and_good() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let root = tmp.path();

        // Absent value.
        assert_eq!(check_ui(None), Err(NO_UI.to_string()));

        // Directory that does not exist.
        let missing = root.join("missing");
        assert_eq!(check_ui(Some(&missing)), Err(NO_UI.to_string()));

        // Existing directory without index.html.
        let empty = root.join("empty");
        fs::create_dir(&empty).expect("mkdir");
        assert_eq!(check_ui(Some(&empty)), Err(NO_UI.to_string()));

        // index.html is a directory, not a file.
        let as_dir = root.join("as-dir");
        fs::create_dir_all(as_dir.join("index.html")).expect("mkdir");
        assert_eq!(check_ui(Some(&as_dir)), Err(NO_UI.to_string()));

        // The UI path itself is a regular file, not a directory.
        let file = root.join("plain-file");
        fs::write(&file, "x").expect("write");
        assert_eq!(check_ui(Some(&file)), Err(NO_UI.to_string()));

        // Regular readable index.html.
        let good = root.join("good");
        fs::create_dir(&good).expect("mkdir");
        fs::write(good.join("index.html"), "<!doctype html>").expect("write");
        assert_eq!(check_ui(Some(&good)), Ok(()));
    }

    #[cfg(unix)]
    #[test]
    fn the_ui_guard_refuses_an_unreadable_index_and_a_fifo_without_opening_it() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().expect("tempdir");

        let locked = tmp.path().join("locked");
        fs::create_dir(&locked).expect("mkdir");
        let index = locked.join("index.html");
        fs::write(&index, "x").expect("write");
        fs::set_permissions(&index, fs::Permissions::from_mode(0o000)).expect("chmod");
        // A superuser can still read a mode-000 file; only assert where the OS refuses.
        if fs::File::open(&index).is_err() {
            assert_eq!(check_ui(Some(&locked)), Err(NO_UI.to_string()));
        }

        // A FIFO named index.html: opening it for read would block, so it must not be opened.
        let piped = tmp.path().join("piped");
        fs::create_dir(&piped).expect("mkdir");
        let status = std::process::Command::new("mkfifo")
            .arg(piped.join("index.html"))
            .status()
            .expect("mkfifo");
        assert!(status.success());
        assert_eq!(check_ui(Some(&piped)), Err(NO_UI.to_string()));
    }

    #[test]
    fn the_ui_guard_text_is_fixed_and_carries_no_path_or_value() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let secret = tmp.path().join(SENTINEL);
        let msg = check_ui(Some(&secret)).expect_err("missing");
        assert!(!msg.contains(SENTINEL) && !msg.contains(&*tmp.path().to_string_lossy()));
        assert!(msg.contains("CHELA_APP_UI_DIR") && msg.contains("index.html"));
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
