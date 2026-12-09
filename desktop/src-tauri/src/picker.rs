//! Native folder picker (PR 7c). `pick_folder` is the only app command the remote `chat` page may
//! call, granted at runtime by `capability` (window `chat`, the exact bridge origin, one
//! permission). No dialog-plugin permission is granted to any window. The picked path is only
//! text for the New task dialog: the bridge validates it exactly like a typed path.
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

/// The only window that may open the picker.
const CHAT: &str = "chat";
/// Set while a picker is open: a second call returns `None` instead of stacking dialogs.
static OPEN: AtomicBool = AtomicBool::new(false);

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
        OPEN.store(false, Ordering::Release);
    }
}

/// The runtime capability for the chat window, as JSON for `add_capability`. `port` is the
/// bridge's own loopback port; nothing else is reachable through this grant.
pub fn capability(port: u16) -> String {
    serde_json::json!({
        "identifier": "chat-picker",
        "windows": [CHAT],
        "remote": { "urls": [format!("http://127.0.0.1:{port}/*")] },
        "permissions": ["allow-pick-folder"],
    })
    .to_string()
}

/// An absolute UTF-8 path, or `None`.
fn absolute_utf8(path: tauri_plugin_dialog::FilePath) -> Option<String> {
    let path = path.into_path().ok()?;
    if !path.is_absolute() {
        return None;
    }
    path.into_os_string().into_string().ok()
}

/// Opens the system folder dialog parented to the chat window. Returns the chosen absolute
/// path, or `null` on cancel, refusal, or while another picker is open.
#[tauri::command]
pub async fn pick_folder(window: WebviewWindow) -> Option<String> {
    if window.label() != CHAT {
        return None;
    }
    let guard = OpenGuard::take()?;
    let app = window.app_handle().clone();
    // The blocking dialog must not run on the main thread (it needs the main loop to draw).
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard; // released when the dialog returns
        app.dialog()
            .file()
            .set_parent(&window)
            .blocking_pick_folder()
    })
    .await
    .ok()??;
    absolute_utf8(picked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use tauri_plugin_dialog::FilePath;

    #[test]
    fn capability_is_one_window_one_origin_one_permission() {
        let cap: Value = serde_json::from_str(&capability(4321)).unwrap();
        assert_eq!(cap["windows"], serde_json::json!(["chat"]));
        assert_eq!(
            cap["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:4321/*"])
        );
        assert_eq!(cap["permissions"], serde_json::json!(["allow-pick-folder"]));
        assert!(cap.get("webviews").is_none());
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
    }

    #[test]
    fn a_second_picker_is_refused_until_the_first_returns() {
        let first = OpenGuard::take().expect("first");
        assert!(OpenGuard::take().is_none());
        drop(first);
        assert!(OpenGuard::take().is_some());
    }

    #[test]
    fn only_absolute_paths_come_back() {
        assert_eq!(
            absolute_utf8(FilePath::Path("/tmp/work".into())).as_deref(),
            Some("/tmp/work")
        );
        assert_eq!(absolute_utf8(FilePath::Path("work".into())), None);
    }
}
