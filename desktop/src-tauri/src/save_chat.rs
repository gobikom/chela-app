//! Save a task's chat as a Markdown file (#346). `save_chat` is a chat-window app command with the
//! same gate as `pick_folder` (`picker::authorize`: window `chat`, the granted bridge origin).
//!
//! Invariant: the page supplies only the Markdown text and the tab number (0 for an imported chat). It never supplies a
//! path or a file name: the native save dialog (opened here) picks the place, and this side writes
//! the bytes itself. The text is capped at [`MAX_BYTES`]. Only fixed messages are logged, never the
//! path or the content (rule #21), and the page gets a closed outcome, never a path.
use serde::Serialize;
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

/// The fixed error when the request was refused or could not run (never a path or a system message).
pub const FAILED: &str = "save_chat_failed";
/// The fixed error when the text is over [`MAX_BYTES`].
pub const TOO_LARGE: &str = "save_chat_too_large";
/// The largest chat text accepted: 8 MiB.
pub(crate) const MAX_BYTES: usize = 8 * 1024 * 1024;
/// The highest tab number a file name may carry (as in `notify`).
const MAX_NUMBER: u32 = 99;

/// How a save ended. `Cancelled` is not an error: the person closed the dialog.
#[derive(Debug, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum SaveOutcome {
    Saved,
    Cancelled,
    Failed,
}

/// The days-since-1970 to calendar date conversion (proleptic Gregorian, UTC).
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// `chela-task-<number>-<yyyy-mm-dd>.md` for a UNIX time in seconds; number 0 is an imported chat
/// (no task), named `chela-imported-<yyyy-mm-dd>.md`.
fn default_name(number: u32, unix_secs: i64) -> String {
    let (y, m, d) = civil(unix_secs.div_euclid(86_400));
    if number == 0 {
        return format!("chela-imported-{y:04}-{m:02}-{d:02}.md");
    }
    format!("chela-task-{number}-{y:04}-{m:02}-{d:02}.md")
}

/// The request's own checks, before any dialog: size cap, and a tab number a task can have (0 means an imported chat).
fn check(markdown: &str, number: u32) -> Result<(), &'static str> {
    if markdown.len() > MAX_BYTES {
        return Err(TOO_LARGE);
    }
    if number > MAX_NUMBER {
        return Err(FAILED);
    }
    Ok(())
}

/// The gate: the same check as `pick_folder`, with this command's fixed error.
fn gate(label: &str, url: Option<&url::Url>, granted: Option<u16>) -> Result<(), &'static str> {
    crate::picker::authorize(label, url, granted).map_err(|_| FAILED)
}

/// Asks where to save with the native dialog and writes the Markdown there. `Ok(Saved)`,
/// `Ok(Cancelled)` (nothing written), `Ok(Failed)` (the write failed), or `Err` with a fixed code
/// when refused (gate, size, a dialog already open).
#[tauri::command]
pub async fn save_chat(
    window: WebviewWindow,
    markdown: String,
    number: u32,
) -> Result<SaveOutcome, &'static str> {
    let url = window.url().ok();
    if let Err(why) = gate(window.label(), url.as_ref(), crate::picker::granted()) {
        crate::stop_log::warning("chela-app: save chat refused\n".into());
        return Err(why);
    }
    if let Err(why) = check(&markdown, number) {
        crate::stop_log::warning("chela-app: save chat refused (size or number)\n".into());
        return Err(why);
    }
    let guard = crate::picker::OpenGuard::take(crate::picker::Picker::ChatSave)?;
    let app = window.app_handle().clone();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(0));
    let name = default_name(number, now);
    // The blocking dialog must not run on the main thread (it needs the main loop to draw).
    let done = tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard; // released when the dialog returns
        let chosen = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name(name)
            .add_filter("Markdown", &["md"])
            .blocking_save_file()?;
        let path = chosen.into_path().ok()?;
        Some(std::fs::write(path, markdown.as_bytes()).is_ok())
    })
    .await;
    match done {
        Ok(None) => Ok(SaveOutcome::Cancelled),
        Ok(Some(true)) => Ok(SaveOutcome::Saved),
        Ok(Some(false)) => {
            crate::stop_log::warning("chela-app: the chat could not be written\n".into());
            Ok(SaveOutcome::Failed)
        }
        Err(_) => {
            crate::stop_log::warning("chela-app: the save dialog stopped unexpectedly\n".into());
            Err(FAILED)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use url::Url;

    #[test]
    fn the_gate_refuses_everything_but_the_chat_window_on_the_bridge_origin() {
        let ok = Url::parse("http://127.0.0.1:4321/?tasks=1").unwrap();
        assert_eq!(gate("chat", Some(&ok), Some(4321)), Ok(()));
        assert_eq!(gate("setup", Some(&ok), Some(4321)), Err(FAILED));
        assert_eq!(gate("chat", Some(&ok), None), Err(FAILED));
        assert_eq!(gate("chat", None, Some(4321)), Err(FAILED));
        for bad in [
            "tauri://localhost/index.html",
            "http://127.0.0.1:4322/",
            "http://localhost:4321/",
        ] {
            let url = Url::parse(bad).unwrap();
            assert_eq!(gate("chat", Some(&url), Some(4321)), Err(FAILED), "{bad}");
        }
    }

    #[test]
    fn the_size_cap_is_exact_and_the_number_is_a_tab_number() {
        assert_eq!(check(&"a".repeat(MAX_BYTES), 1), Ok(()));
        assert_eq!(check(&"a".repeat(MAX_BYTES + 1), 1), Err(TOO_LARGE));
        // Bytes, not characters: a Thai letter is three bytes.
        assert_eq!(check(&"ก".repeat(MAX_BYTES / 3 + 1), 1), Err(TOO_LARGE));
        // 0 is an imported chat; anything above the highest tab is refused.
        assert_eq!(check("", 0), Ok(()));
        assert_eq!(check("", 99), Ok(()));
        assert_eq!(check("", 100), Err(FAILED));
    }

    #[test]
    fn the_default_name_is_fixed_and_dated() {
        assert_eq!(default_name(3, 0), "chela-task-3-1970-01-01.md");
        // 2026-12-15 00:00:00 UTC, and the last second of the day before.
        assert_eq!(
            default_name(12, 1_797_292_800),
            "chela-task-12-2026-12-15.md"
        );
        assert_eq!(default_name(1, 1_797_292_799), "chela-task-1-2026-12-14.md");
        // A leap day.
        assert_eq!(default_name(1, 1_709_164_800), "chela-task-1-2024-02-29.md");
        // An imported chat (number 0) has no task number.
        assert_eq!(
            default_name(0, 1_797_292_800),
            "chela-imported-2026-12-15.md"
        );
        assert_eq!(default_name(0, 0), "chela-imported-1970-01-01.md");
        // Before 1970 does not panic.
        assert_eq!(default_name(1, -1), "chela-task-1-1969-12-31.md");
    }

    #[test]
    fn the_outcome_and_the_codes_are_closed_text() {
        assert_eq!(
            serde_json::to_string(&SaveOutcome::Saved).unwrap(),
            "\"saved\""
        );
        assert_eq!(
            serde_json::to_string(&SaveOutcome::Cancelled).unwrap(),
            "\"cancelled\""
        );
        assert_eq!(
            serde_json::to_string(&SaveOutcome::Failed).unwrap(),
            "\"failed\""
        );
        for code in [FAILED, TOO_LARGE] {
            assert!(
                code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'),
                "{code}"
            );
        }
    }
}
