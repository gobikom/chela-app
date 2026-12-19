//! The chat window's command for the "settings were reset" notice (#366). The page sends one
//! closed action; the answer is one of a closed set of fixed words. No path, file name or value
//! crosses this command in either direction (rule #21).
use crate::managed::{Dismiss, ResetNotice, Restore, RestoredView};
use serde::{Deserialize, Serialize};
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
    /// Load the last-good copy.
    Restore,
}

/// The word for the notice the page reads.
fn word(notice: Option<ResetNotice>) -> &'static str {
    match notice {
        None => "none",
        Some(ResetNotice::Restorable) => "restorable",
        Some(ResetNotice::NoCopy) => "no_copy",
        Some(ResetNotice::Unprotected) => "unprotected",
        Some(ResetNotice::NotSaved) => "not_saved",
    }
}

fn restored(result: Restore) -> &'static str {
    match result {
        Restore::Done => "restored",
        Restore::MemoryOnly => "restored_not_saved",
        Restore::Failed => "restore_failed",
    }
}

/// The command's answer: one fixed word, or (a Restore that changed the settings) the word with what
/// it restored, so the page can tell when the matching snapshot has arrived. Never logged.
#[derive(Serialize)]
#[serde(untagged)]
pub enum Answer {
    Word(&'static str),
    Restored {
        result: &'static str,
        #[serde(flatten)]
        view: RestoredView,
    },
}

#[tauri::command]
pub async fn preferences_notice(
    window: WebviewWindow,
    action: Action,
) -> Result<Answer, &'static str> {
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
        Action::Get => Ok(Answer::Word(word(managed.reset_notice()))),
        Action::Dismiss => {
            // Disk I/O: off the async runtime's threads.
            let job = app.clone();
            let result = tauri::async_runtime::spawn_blocking(move || {
                crate::run::managed(&job).dismiss_reset_notice()
            })
            .await
            .map_err(|_| FAILED)?;
            Ok(Answer::Word(match result {
                Dismiss::Done => "dismissed",
                Dismiss::Failed => "dismiss_failed",
            }))
        }
        Action::Restore => {
            // Disk I/O: off the async runtime's threads.
            let job = app.clone();
            let (result, view) = tauri::async_runtime::spawn_blocking(move || {
                crate::run::managed(&job).restore_with_view()
            })
            .await
            .map_err(|_| FAILED)?;
            if result != Restore::Failed {
                let main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    crate::run::managed(&main).publish(crate::run::life(&main));
                    crate::run::sync_chat_theme(&main);
                });
            }
            Ok(match view {
                Some(view) => Answer::Restored {
                    result: restored(result),
                    view,
                },
                None => Answer::Word(restored(result)),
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
            word(Some(ResetNotice::Restorable)),
            word(Some(ResetNotice::NoCopy)),
            word(Some(ResetNotice::Unprotected)),
            word(Some(ResetNotice::NotSaved)),
            restored(Restore::Done),
            restored(Restore::MemoryOnly),
            restored(Restore::Failed),
            "dismissed",
            "dismiss_failed",
        ];
        for w in words {
            assert!(w.chars().all(|c| c.is_ascii_lowercase() || c == '_'), "{w}");
        }
    }

    #[test]
    fn actions_are_closed() {
        for ok in ["get", "dismiss", "restore"] {
            assert!(serde_json::from_str::<Action>(&format!("\"{ok}\"")).is_ok());
        }
        assert!(serde_json::from_str::<Action>("\"delete\"").is_err());
    }
}
