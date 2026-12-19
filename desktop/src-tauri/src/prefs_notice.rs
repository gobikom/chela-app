//! The chat window's command for the "settings were reset" notice (#366). The page sends one
//! closed action; the answer is one of a closed set of fixed words. No path, file name or value
//! crosses this command in either direction (rule #21).
use crate::managed::{Dismiss, ResetNotice};
use serde::Deserialize;
use tauri::{Manager, WebviewWindow};

/// Refused (window or origin) or the app has no session.
const FAILED: &str = "notice_failed";

/// What the page asks for. Closed: anything else fails to decode.
#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    /// Read the notice without changing anything.
    Get,
    /// End the notice for this session.
    Dismiss,
}

/// The word for the notice the page reads.
fn word(notice: Option<ResetNotice>) -> &'static str {
    match notice {
        None => "none",
        Some(ResetNotice::Reset) => "reset",
        Some(ResetNotice::NotSaved) => "not_saved",
    }
}

#[tauri::command]
pub async fn preferences_notice(
    window: WebviewWindow,
    action: Action,
) -> Result<&'static str, &'static str> {
    let url = window.url().ok();
    if let Err(why) =
        crate::picker::authorize(window.label(), url.as_ref(), crate::picker::granted())
    {
        crate::stop_log::warning(format!("chela-app: preferences notice refused ({why:?})\n"));
        return Err(FAILED);
    }
    let app = window.app_handle().clone();
    let managed = crate::run::managed(&app);
    match action {
        Action::Get => Ok(word(managed.reset_notice())),
        Action::Dismiss => {
            // Disk I/O: off the async runtime's threads.
            let job = app.clone();
            let result = tauri::async_runtime::spawn_blocking(move || {
                crate::run::managed(&job).dismiss_reset_notice()
            })
            .await
            .map_err(|_| FAILED)?;
            Ok(match result {
                Dismiss::Done => "dismissed",
                Dismiss::Failed => "dismiss_failed",
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_answer_is_a_fixed_word() {
        let words = [
            word(None),
            word(Some(ResetNotice::Reset)),
            word(Some(ResetNotice::NotSaved)),
            "dismissed",
            "dismiss_failed",
        ];
        for w in words {
            assert!(w.chars().all(|c| c.is_ascii_lowercase() || c == '_'), "{w}");
        }
    }

    #[test]
    fn actions_are_closed() {
        for ok in ["get", "dismiss"] {
            assert!(serde_json::from_str::<Action>(&format!("\"{ok}\"")).is_ok());
        }
        assert!(serde_json::from_str::<Action>("\"restore\"").is_err());
    }
}
