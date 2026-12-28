//! Native folder picker (PR 7c). `pick_folder`, `notify_attention` (#277, `notify.rs`) and `save_chat`
//! (#346, `save_chat.rs`), `import_chat` and `reread_chat` (#352, `import_chat.rs`), and `preferences_notice` (`prefs_notice.rs`), `notify_test`, `open_notification_settings` and `recheck_setup` (#366) are the only app commands the `chat` window may call. The bundled setup window reuses the dialog
//! runner (`open`) through its own commands (#227).
//!
//! Trust boundary: the grant is one runtime capability (`capability`) for window `chat`, remote
//! origin `http://127.0.0.1:<bridge port>/*` only (`local: false`, so a bundled `tauri://` page in
//! that window gets nothing), and exactly the permissions `allow-pick-folder`,
//! `allow-notify-attention`, `allow-save-chat`, `allow-import-chat`, `allow-reread-chat`, `allow-forget-chat`, and the four settings commands of #366 (`allow-preferences-notice`, `allow-notify-test`, `allow-open-notification-settings`, `allow-recheck-setup`), `allow-connectors` (the Connectors page, `connectors.rs`) and `allow-connectors-exec` (its execution-capable operations, kept apart so the grant is auditable), `allow-skills` (the Skills on/off switches, `skills.rs`, #225), `allow-ai-services`, `allow-ai-login` (the in-app sign-in, `ai_login.rs`, #434) `allow-chat-history` (the user-only chat history, `chat_history.rs`, #483), `allow-job-lists` (job lists, `job_lists.rs`) and `allow-attach-files` ("Add files" to a message, `attach.rs`). Each command checks the same thing again itself (`authorize`), so a
//! mistake in either layer alone does not widen it. No dialog-plugin permission is granted to any window. The picked path is only text for the
//! New task dialog: the bridge validates it exactly like a typed path.
use crate::notify::Lang;
use serde::Deserialize;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use url::Url;

/// The only window that may open the picker.
const CHAT: &str = "chat";
/// The fixed error the page sees when the picker could not run (never a path or a system message).
pub const FAILED: &str = "picker_failed";
/// The fixed error when this picker closed under `COOLDOWN` ago (#242). The page keeps that
/// button disabled, with a fixed reason, until the cooldown ends; it is never a silent cancel.
pub const COOLING: &str = "picker_cooling";
/// The fixed error when another picker's dialog is still open (one system dialog at a time).
pub const BUSY: &str = "picker_busy";
/// Each picker's wait after its own dialog closed, so a page cannot pop the same system dialog
/// back up in a loop. Another picker is not held back by it (#242). The UIs mirror this value.
pub const COOLDOWN: Duration = Duration::from_millis(750);
/// The app's pickers: open state and cooldowns, one lock.
static PICKERS: Mutex<Pickers> = Mutex::new(Pickers::new());
/// The bridge port the capability was added for, once per process (`None`: adding it failed).
static GRANTED: OnceLock<Option<u16>> = OnceLock::new();

/// Which picker asks: each has its own cooldown (#242).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Picker {
    /// The chat window's folder picker (`pick_folder`).
    ChatFolder,
    /// The setup window's chela picker.
    SetupChela,
    /// The setup window's work folder picker.
    SetupFolder,
    /// The chat window's save dialog (`save_chat`, #346).
    ChatSave,
    /// The chat window's open dialog (`import_chat`, #352).
    ChatImport,
    /// The chat window's file dialog for a connector's token or settings file (the Connectors page).
    ChatConnector,
    /// The chat window's folder or file dialog for "Import skill…" (#225).
    ChatSkill,
    /// The chat window's "Add files" dialog.
    ChatFiles,
}

impl Picker {
    const COUNT: usize = 8;

    fn slot(self) -> usize {
        match self {
            Picker::ChatFolder => 0,
            Picker::SetupChela => 1,
            Picker::SetupFolder => 2,
            Picker::ChatSave => 3,
            Picker::ChatImport => 4,
            Picker::ChatConnector => 5,
            Picker::ChatSkill => 6,
            Picker::ChatFiles => 7,
        }
    }
}

/// One dialog open at a time across the app; each picker's own last close time.
struct Pickers {
    open: bool,
    closed: [Option<Instant>; Picker::COUNT],
}

impl Pickers {
    const fn new() -> Self {
        Pickers {
            open: false,
            closed: [None; Picker::COUNT],
        }
    }

    /// Opens `which` or says why not, with a fixed code: [`COOLING`] (its own cooldown) or
    /// [`BUSY`] (a dialog is open). Never a silent `None`.
    fn begin(&mut self, which: Picker, now: Instant) -> Result<(), &'static str> {
        if cooling(self.closed[which.slot()], now) {
            return Err(COOLING);
        }
        if self.open {
            return Err(BUSY);
        }
        self.open = true;
        Ok(())
    }

    fn end(&mut self, which: Picker, now: Instant) {
        self.closed[which.slot()] = Some(now);
        self.open = false;
    }
}

fn pickers() -> std::sync::MutexGuard<'static, Pickers> {
    PICKERS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Held while `which`'s dialog is open; closing it starts that picker's cooldown.
pub(crate) struct OpenGuard(Picker);

impl OpenGuard {
    pub(crate) fn take(which: Picker) -> Result<Self, &'static str> {
        pickers()
            .begin(which, Instant::now())
            .map(|()| OpenGuard(which))
    }
}

impl Drop for OpenGuard {
    fn drop(&mut self) {
        pickers().end(self.0, Instant::now());
    }
}

/// True while the picker closed less than `COOLDOWN` ago.
fn cooling(last: Option<Instant>, now: Instant) -> bool {
    last.is_some_and(|closed| now.saturating_duration_since(closed) < COOLDOWN)
}

/// The runtime capability for the chat window, as JSON for `add_capability`. `port` is the
/// bridge's own loopback port; nothing else is reachable through this grant. `local: false`:
/// a local (bundled `tauri://`) page loaded in the chat window does not get it.
pub fn capability(port: u16) -> String {
    serde_json::json!({
        "identifier": "chat-picker",
        "description": "Folder picker, background notifications, save chat and import chat for the bridge page in the chat window only.",
        "windows": [CHAT],
        "local": false,
        "remote": { "urls": [format!("http://127.0.0.1:{port}/*")] },
        "permissions": ["allow-pick-folder", "allow-notify-attention", "allow-save-chat", "allow-import-chat", "allow-reread-chat", "allow-forget-chat", "allow-preferences-notice", "allow-notify-test", "allow-open-notification-settings", "allow-recheck-setup", "allow-connectors", "allow-connectors-exec", "allow-skills", "allow-ai-services", "allow-ai-login", "allow-chat-history", "allow-job-lists", "allow-attach-files"],
    })
    .to_string()
}

/// Adds the capability once per process, before the chat window exists. A later call (another
/// port) adds nothing, so no grant for an old port can pile up; the picker then refuses.
pub fn grant<R: tauri::Runtime>(handle: &AppHandle<R>, port: u16) {
    let mut first = false;
    let granted = GRANTED.get_or_init(|| {
        first = true;
        handle.add_capability(capability(port)).ok().map(|()| port)
    });
    if first && granted.is_none() {
        // Not fatal: the page shows a fixed error when the picker is used; typed paths still work.
        crate::stop_log::warning("chela-app: the folder picker is unavailable\n".into());
    } else if !first && *granted != Some(port) {
        crate::stop_log::warning("chela-app: the folder picker stays off for this window\n".into());
    }
}

/// The bridge port the chat capability was granted for, if it was.
pub(crate) fn granted() -> Option<u16> {
    GRANTED.get().copied().flatten()
}

/// Why `pick_folder` or `notify_attention` refused before doing anything.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    Window,
    NotGranted,
    Origin,
}

/// The command's own check, mirroring the capability: window `chat`, the granted port, and a page
/// on exactly `http://127.0.0.1:<port>` (no credentials).
pub(crate) fn authorize(
    label: &str,
    url: Option<&Url>,
    granted: Option<u16>,
) -> Result<(), Refusal> {
    if label != CHAT {
        return Err(Refusal::Window);
    }
    let Some(port) = granted else {
        return Err(Refusal::NotGranted);
    };
    let Some(url) = url else {
        return Err(Refusal::Origin);
    };
    let bridge = url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(port)
        && url.username().is_empty()
        && url.password().is_none();
    if bridge { Ok(()) } else { Err(Refusal::Origin) }
}

/// An absolute UTF-8 path, or `None`.
fn absolute_utf8(path: tauri_plugin_dialog::FilePath) -> Option<String> {
    let path = path.into_path().ok()?;
    if !path.is_absolute() {
        return None;
    }
    path.into_os_string().into_string().ok()
}

/// Opens the system folder dialog parented to the chat window. `Ok(Some(path))`: an absolute
/// path. `Ok(None)`: cancelled. `Err(COOLING)` / `Err(BUSY)`: not opened, see [`open`].
/// `Err(FAILED)`: refused or the picker failed; logged with fixed text only, so the page can tell
/// the person instead of looking like a cancel.
#[tauri::command]
pub async fn pick_folder(
    window: WebviewWindow,
    purpose: Option<Purpose>,
    lang: Option<Lang>,
) -> Result<Option<String>, &'static str> {
    let url = window.url().ok();
    if let Err(why) = authorize(window.label(), url.as_ref(), granted()) {
        crate::stop_log::warning(format!("chela-app: folder picker refused ({why:?})\n"));
        return Err(FAILED);
    }
    // The page names a closed purpose and language; the title is a fixed string chosen here (rule #21).
    let title = purpose.map(|purpose| title(purpose, lang.unwrap_or(Lang::En)));
    open(window, Picker::ChatFolder, Dialog::Folder(title)).await
}

/// Why the chat page opens the folder dialog. Closed: anything else fails to decode. No text from
/// the page ever becomes a dialog title.
#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Purpose {
    /// The bot form's work folder.
    BotFolder,
}

/// The fixed dialog title for `purpose` in `lang`.
pub(crate) fn title(purpose: Purpose, lang: Lang) -> &'static str {
    match purpose {
        Purpose::BotFolder => crate::i18n::text(lang, crate::i18n::Key::PickerBotFolder),
    }
}

/// What [`open`] asks the system for.
pub(crate) enum Dialog {
    /// A folder, with a fixed window title when it has one.
    Folder(Option<&'static str>),
    /// One file, starting in this folder when it is given.
    File(Option<std::path::PathBuf>),
}

/// The shared dialog runner for an already authorized window (`pick_folder` above, and the setup
/// window's pickers in `setup_cmd`): one dialog at a time across the app, each picker's own
/// `COOLDOWN`, the dialog parented to `window`, and only an absolute UTF-8 path back. A call that
/// cannot open says why (`Err(COOLING)` / `Err(BUSY)`), never a silent `None` (#242). Fixed log
/// text only.
pub(crate) async fn open(
    window: WebviewWindow,
    which: Picker,
    what: Dialog,
) -> Result<Option<String>, &'static str> {
    let guard = OpenGuard::take(which)?;
    let app = window.app_handle().clone();
    // The blocking dialog must not run on the main thread (it needs the main loop to draw).
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard; // released when the dialog returns
        let dialog = app.dialog().file().set_parent(&window);
        match what {
            Dialog::Folder(None) => dialog.blocking_pick_folder(),
            Dialog::Folder(Some(title)) => dialog.set_title(title).blocking_pick_folder(),
            Dialog::File(start) => match start {
                Some(dir) => dialog.set_directory(dir).blocking_pick_file(),
                None => dialog.blocking_pick_file(),
            },
        }
    })
    .await;
    let picked = match picked {
        Ok(Some(picked)) => picked,
        Ok(None) => return Ok(None), // cancelled
        Err(_) => {
            crate::stop_log::warning("chela-app: the picker stopped unexpectedly\n".into());
            return Err(FAILED);
        }
    };
    match absolute_utf8(picked) {
        Some(path) => Ok(Some(path)),
        None => {
            crate::stop_log::warning(
                "chela-app: the chosen item is not an absolute UTF-8 path\n".into(),
            );
            Err(FAILED)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use tauri_plugin_dialog::FilePath;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn capability_is_one_window_one_origin_listed_permissions_and_not_local() {
        let cap: Value = serde_json::from_str(&capability(4321)).unwrap();
        assert_eq!(cap["windows"], serde_json::json!(["chat"]));
        assert_eq!(
            cap["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:4321/*"])
        );
        assert_eq!(cap["local"], Value::Bool(false));
        // Exactly these: no `notification:*`, no `core:event:*`, no dialog permission (#277).
        assert_eq!(
            cap["permissions"],
            serde_json::json!([
                "allow-pick-folder",
                "allow-notify-attention",
                "allow-save-chat",
                "allow-import-chat",
                "allow-reread-chat",
                "allow-forget-chat",
                "allow-preferences-notice",
                "allow-notify-test",
                "allow-open-notification-settings",
                "allow-recheck-setup",
                "allow-connectors",
                "allow-connectors-exec",
                "allow-skills",
                "allow-ai-services",
                "allow-ai-login",
                "allow-chat-history",
                "allow-job-lists",
                "allow-attach-files"
            ])
        );
        assert!(cap.get("webviews").is_none());
        assert!(cap.get("platforms").is_none() || cap["platforms"].is_array());
    }

    #[test]
    fn setup_capability_keeps_smoke_rendered_and_not_the_picker() {
        let text = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/capabilities/setup.json"
        ))
        .unwrap();
        let cap: Value = serde_json::from_str(&text).unwrap();
        let perms = cap["permissions"].as_array().unwrap();
        assert!(perms.iter().any(|p| p == "allow-smoke-rendered"));
        assert!(!perms.iter().any(|p| p == "allow-pick-folder"));
        assert!(!perms.iter().any(|p| p == "allow-notify-attention"));
        assert!(!perms.iter().any(|p| p == "allow-save-chat"));
        assert!(!perms.iter().any(|p| p == "allow-import-chat"));
        assert!(!perms.iter().any(|p| p == "allow-reread-chat"));
        assert!(!perms.iter().any(|p| p == "allow-forget-chat"));
        for name in [
            "allow-preferences-notice",
            "allow-notify-test",
            "allow-open-notification-settings",
            "allow-recheck-setup",
            "allow-connectors",
            "allow-connectors-exec",
            "allow-skills",
            "allow-chat-history",
            "allow-job-lists",
            "allow-attach-files",
        ] {
            assert!(!perms.iter().any(|p| p == name), "{name}");
        }
        assert!(
            !perms
                .iter()
                .any(|p| p.as_str().is_some_and(|p| p.starts_with("dialog:")))
        );
    }

    #[test]
    fn authorize_accepts_only_the_chat_window_on_the_granted_bridge_origin() {
        let ok = u("http://127.0.0.1:4321/?tasks=1#t=x");
        assert_eq!(authorize("chat", Some(&ok), Some(4321)), Ok(()));
        // Any other window label.
        for label in ["setup", "Chat", "chat2", "", "main"] {
            assert_eq!(
                authorize(label, Some(&ok), Some(4321)),
                Err(Refusal::Window)
            );
        }
        // No capability was added (or it failed).
        assert_eq!(authorize("chat", Some(&ok), None), Err(Refusal::NotGranted));
        // No URL, or anything but the exact bridge origin.
        assert_eq!(authorize("chat", None, Some(4321)), Err(Refusal::Origin));
        for bad in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "http://127.0.0.1:4322/",
            "http://127.0.0.1/",
            "http://localhost:4321/",
            "https://127.0.0.1:4321/",
            "http://u:p@127.0.0.1:4321/",
            "http://127.0.0.1.evil.com:4321/",
            "file:///tmp/x.html",
            "about:blank",
        ] {
            assert_eq!(
                authorize("chat", Some(&u(bad)), Some(4321)),
                Err(Refusal::Origin),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_second_picker_is_refused_with_busy_until_the_first_returns() {
        let mut p = Pickers::new();
        let now = Instant::now();
        assert_eq!(p.begin(Picker::SetupChela, now), Ok(()));
        // Reported, never a silent `None`.
        assert_eq!(p.begin(Picker::SetupFolder, now), Err(BUSY));
        assert_eq!(p.begin(Picker::ChatFolder, now), Err(BUSY));
        p.end(Picker::SetupChela, now);
        assert_eq!(p.begin(Picker::SetupFolder, now), Ok(()));
    }

    /// #242: the cooldown is per picker, so another picker right after the first one runs.
    #[test]
    fn two_different_pickers_back_to_back_both_run() {
        let mut p = Pickers::new();
        let now = Instant::now();
        assert_eq!(p.begin(Picker::SetupChela, now), Ok(()));
        p.end(Picker::SetupChela, now);
        assert_eq!(p.begin(Picker::SetupFolder, now), Ok(()));
        p.end(Picker::SetupFolder, now);
        assert_eq!(p.begin(Picker::ChatFolder, now), Ok(()));
        p.end(Picker::ChatFolder, now);
    }

    /// #242: the same picker inside its cooldown is reported with the fixed code, and runs again
    /// once the cooldown has passed.
    #[test]
    fn the_same_picker_within_its_cooldown_is_reported_not_dropped() {
        let mut p = Pickers::new();
        let now = Instant::now();
        assert_eq!(p.begin(Picker::SetupFolder, now), Ok(()));
        p.end(Picker::SetupFolder, now);
        let soon = now + COOLDOWN - Duration::from_millis(1);
        assert_eq!(p.begin(Picker::SetupFolder, soon), Err(COOLING));
        // Refusing it changed nothing: no dialog is held open, the cooldown did not restart.
        assert_eq!(p.begin(Picker::SetupChela, soon), Ok(()));
        p.end(Picker::SetupChela, soon);
        assert_eq!(p.begin(Picker::SetupFolder, now + COOLDOWN), Ok(()));
    }

    /// The codes the pages know: fixed, never a path or a system message (rule #21).
    #[test]
    fn the_refusal_codes_are_fixed() {
        for code in [COOLING, BUSY, FAILED] {
            assert!(
                code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'),
                "{code}"
            );
        }
        assert_eq!(COOLDOWN, Duration::from_millis(750));
    }

    #[test]
    fn a_dialog_title_comes_from_a_closed_purpose_and_language() {
        use crate::notify::Lang::{En, Ja, Th, ZhHans};
        let all = [En, Th, Ja, ZhHans].map(|lang| title(Purpose::BotFolder, lang));
        for text in all {
            assert!(!text.trim().is_empty() && !chela_bridge::folder::spoofable(text));
        }
        assert_eq!(
            all.iter().collect::<std::collections::HashSet<_>>().len(),
            4
        );
        // The page cannot send text: only the closed words decode.
        assert!(serde_json::from_str::<Purpose>("\"bot_folder\"").is_ok());
        for bad in [
            "\"Choose the folder\"",
            "\"BotFolder\"",
            "\"\"",
            "1",
            "null",
        ] {
            assert!(serde_json::from_str::<Purpose>(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_new_picker_waits_for_the_cooldown_after_the_last_one_closed() {
        let now = Instant::now();
        assert!(!cooling(None, now));
        assert!(cooling(Some(now), now));
        assert!(cooling(
            Some(now),
            now + COOLDOWN - Duration::from_millis(1)
        ));
        assert!(!cooling(Some(now), now + COOLDOWN));
        // A clock that seems to go backwards still counts as cooling, never as a panic.
        assert!(cooling(Some(now + Duration::from_secs(1)), now));
    }

    #[test]
    fn only_absolute_paths_come_back() {
        assert_eq!(
            absolute_utf8(FilePath::Path("/tmp/work".into())).as_deref(),
            Some("/tmp/work")
        );
        assert_eq!(absolute_utf8(FilePath::Path("work".into())), None);
    }

    /// The real Tauri ACL with the real capability JSON: only the chat window on the exact bridge
    /// origin reaches `pick_folder` and `notify_attention` (#277); a local page in the chat window
    /// (`local: false`), other ports, `localhost` and other windows do not. A command nobody was
    /// granted stays unreachable even from the bridge page.
    #[test]
    fn the_acl_reaches_the_chat_commands_only_from_the_chat_window_on_the_bridge_origin() {
        use tauri::ipc::{CallbackFn, InvokeBody};
        use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder};
        use tauri::webview::InvokeRequest;
        use tauri::{WebviewUrl, WebviewWindowBuilder};

        let app = mock_builder()
            // Stands in for the real commands, so the ACL (not the dialog) is what this exercises.
            .invoke_handler(|invoke| {
                invoke.resolver.resolve("reached");
                true
            })
            .build(tauri::generate_context!(test = true))
            .unwrap();
        app.add_capability(capability(4321)).unwrap();
        let bridge = u("http://127.0.0.1:4321/?tasks=1");
        let chat = WebviewWindowBuilder::new(&app, "chat", WebviewUrl::External(bridge.clone()))
            .build()
            .unwrap();
        let setup = WebviewWindowBuilder::new(&app, "setup", WebviewUrl::default())
            .build()
            .unwrap();
        let call =
            |window: &tauri::WebviewWindow<tauri::test::MockRuntime>, cmd: &str, url: &str| {
                get_ipc_response(
                    window,
                    InvokeRequest {
                        cmd: cmd.into(),
                        callback: CallbackFn(0),
                        error: CallbackFn(1),
                        url: u(url),
                        body: InvokeBody::default(),
                        headers: Default::default(),
                        invoke_key: INVOKE_KEY.to_string(),
                    },
                )
                .is_ok()
            };
        for cmd in [
            "pick_folder",
            "notify_attention",
            "save_chat",
            "import_chat",
            "reread_chat",
            "forget_chat",
            "connectors",
            "connectors_exec",
            "skills",
            "chat_history",
            "job_lists",
            "attach_files",
        ] {
            assert!(
                call(&chat, cmd, bridge.as_str()),
                "the bridge page must reach {cmd}"
            );
            assert!(call(&chat, cmd, "http://127.0.0.1:4321/task/1/"), "{cmd}");
            for denied in [
                "tauri://localhost/index.html",
                "http://tauri.localhost/index.html",
                "http://127.0.0.1:4322/",
                "http://localhost:4321/",
                "https://127.0.0.1:4321/",
            ] {
                assert!(!call(&chat, cmd, denied), "{cmd}: chat window on {denied}");
            }
            for url in [
                "tauri://localhost/index.html",
                "http://127.0.0.1:4321/?tasks=1",
            ] {
                assert!(!call(&setup, cmd, url), "{cmd}: setup window on {url}");
            }
        }
        // Granted to nobody: the setup window's own commands are not reachable from chat.
        assert!(!call(&chat, "setup_save", bridge.as_str()));
    }
}
