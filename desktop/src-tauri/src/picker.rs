//! Native folder picker (PR 7c). `pick_folder` is the only app command the `chat` window may call.
//! The bundled setup window reuses the dialog runner (`open`) through its own commands (#227).
//!
//! Trust boundary: the grant is one runtime capability (`capability`) for window `chat`, remote
//! origin `http://127.0.0.1:<bridge port>/*` only (`local: false`, so a bundled `tauri://` page in
//! that window gets nothing), and the single permission `allow-pick-folder`. The command checks
//! the same thing again itself (`authorize`), so a mistake in either layer alone does not widen
//! it. No dialog-plugin permission is granted to any window. The picked path is only text for the
//! New task dialog: the bridge validates it exactly like a typed path.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use url::Url;

/// The only window that may open the picker.
const CHAT: &str = "chat";
/// The fixed error the page sees when the picker could not run (never a path or a system message).
pub const FAILED: &str = "picker_failed";
/// Set while a picker is open: a second call returns `None` instead of stacking dialogs.
static OPEN: AtomicBool = AtomicBool::new(false);
/// When the last picker closed: a new one opens only after `COOLDOWN`, so a page cannot pop the
/// system dialog back up in a loop (a call inside the window returns `None`, like a cancel).
static LAST_CLOSED: Mutex<Option<Instant>> = Mutex::new(None);
const COOLDOWN: Duration = Duration::from_millis(750);
/// The bridge port the capability was added for, once per process (`None`: adding it failed).
static GRANTED: OnceLock<Option<u16>> = OnceLock::new();

struct OpenGuard;

impl OpenGuard {
    fn take() -> Option<Self> {
        OPEN.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| OpenGuard)
    }
}

impl Drop for OpenGuard {
    fn drop(&mut self) {
        if let Ok(mut last) = LAST_CLOSED.lock() {
            *last = Some(Instant::now());
        }
        OPEN.store(false, Ordering::Release);
    }
}

/// True while the previous picker closed less than `COOLDOWN` ago.
fn cooling(last: Option<Instant>, now: Instant) -> bool {
    last.is_some_and(|closed| now.saturating_duration_since(closed) < COOLDOWN)
}

/// The runtime capability for the chat window, as JSON for `add_capability`. `port` is the
/// bridge's own loopback port; nothing else is reachable through this grant. `local: false`:
/// a local (bundled `tauri://`) page loaded in the chat window does not get it.
pub fn capability(port: u16) -> String {
    serde_json::json!({
        "identifier": "chat-picker",
        "description": "Native folder picker for the bridge page in the chat window only.",
        "windows": [CHAT],
        "local": false,
        "remote": { "urls": [format!("http://127.0.0.1:{port}/*")] },
        "permissions": ["allow-pick-folder"],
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

/// Why `pick_folder` refused before opening anything.
#[derive(Debug, PartialEq, Eq)]
enum Refusal {
    Window,
    NotGranted,
    Origin,
}

/// The command's own check, mirroring the capability: window `chat`, the granted port, and a page
/// on exactly `http://127.0.0.1:<port>` (no credentials).
fn authorize(label: &str, url: Option<&Url>, granted: Option<u16>) -> Result<(), Refusal> {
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
/// path. `Ok(None)`: cancelled, another picker is already open, or the last one closed under
/// `COOLDOWN` ago. `Err(FAILED)`: refused or the picker failed; logged with fixed text only, so
/// the page can tell the person instead of looking like a cancel.
#[tauri::command]
pub async fn pick_folder(window: WebviewWindow) -> Result<Option<String>, &'static str> {
    let url = window.url().ok();
    if let Err(why) = authorize(
        window.label(),
        url.as_ref(),
        GRANTED.get().copied().flatten(),
    ) {
        crate::stop_log::warning(format!("chela-app: folder picker refused ({why:?})\n"));
        return Err(FAILED);
    }
    open(window, Dialog::Folder).await
}

/// What [`open`] asks the system for.
pub(crate) enum Dialog {
    Folder,
    /// One file, starting in this folder when it is given.
    File(Option<std::path::PathBuf>),
}

/// The shared dialog runner for an already authorized window (`pick_folder` above, and the setup
/// window's pickers in `setup_cmd`): one dialog at a time across the app, the `COOLDOWN`, the
/// dialog parented to `window`, and only an absolute UTF-8 path back. Fixed log text only.
pub(crate) async fn open(
    window: WebviewWindow,
    what: Dialog,
) -> Result<Option<String>, &'static str> {
    let last = LAST_CLOSED.lock().ok().and_then(|last| *last);
    if cooling(last, Instant::now()) {
        return Ok(None);
    }
    let Some(guard) = OpenGuard::take() else {
        return Ok(None);
    };
    let app = window.app_handle().clone();
    // The blocking dialog must not run on the main thread (it needs the main loop to draw).
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard; // released when the dialog returns
        let dialog = app.dialog().file().set_parent(&window);
        match what {
            Dialog::Folder => dialog.blocking_pick_folder(),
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
    fn capability_is_one_window_one_origin_one_permission_and_not_local() {
        let cap: Value = serde_json::from_str(&capability(4321)).unwrap();
        assert_eq!(cap["windows"], serde_json::json!(["chat"]));
        assert_eq!(
            cap["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:4321/*"])
        );
        assert_eq!(cap["local"], Value::Bool(false));
        assert_eq!(cap["permissions"], serde_json::json!(["allow-pick-folder"]));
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
    fn a_second_picker_is_refused_until_the_first_returns() {
        let first = OpenGuard::take().expect("first");
        assert!(OpenGuard::take().is_none());
        drop(first);
        assert!(OpenGuard::take().is_some());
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
    /// origin reaches `pick_folder`; a local page in the chat window (`local: false`), other ports,
    /// `localhost` and other windows do not.
    #[test]
    fn the_acl_reaches_pick_folder_only_from_the_chat_window_on_the_bridge_origin() {
        use tauri::ipc::{CallbackFn, InvokeBody};
        use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder};
        use tauri::webview::InvokeRequest;
        use tauri::{WebviewUrl, WebviewWindowBuilder};

        let app = mock_builder()
            // Stands in for the real command, so the ACL (not the dialog) is what this exercises.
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
        let call = |window: &tauri::WebviewWindow<tauri::test::MockRuntime>, url: &str| {
            get_ipc_response(
                window,
                InvokeRequest {
                    cmd: "pick_folder".into(),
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
        assert!(
            call(&chat, bridge.as_str()),
            "the bridge page must reach it"
        );
        assert!(call(&chat, "http://127.0.0.1:4321/task/1/"));
        for denied in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "http://127.0.0.1:4322/",
            "http://localhost:4321/",
            "https://127.0.0.1:4321/",
        ] {
            assert!(!call(&chat, denied), "chat window on {denied}");
        }
        for url in [
            "tauri://localhost/index.html",
            "http://127.0.0.1:4321/?tasks=1",
        ] {
            assert!(!call(&setup, url), "setup window on {url}");
        }
    }
}
