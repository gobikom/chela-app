//! The chat page's way back after a reload (#487). The launch token is removed from the address bar once the page has read it, so a
//! reloaded page has none. `session_token` hands the page the token this process holds, but only to the chat window, on the granted
//! bridge origin (`picker::authorize`, the gate of every chat command). The page keeps it in memory only; it is never stored by the page.
//!
//! Invariant (rule #21): the token is never formatted into a log line, an error or a `Debug` text. A refusal is one fixed error and one
//! fixed log line, with no window label, address or value.
use std::sync::{Mutex, PoisonError};
use tauri::{Manager, Runtime, State, WebviewWindow};

/// The fixed error for a refused or impossible request.
pub const FAILED: &str = "session_token_failed";
/// The one log line of a refusal.
const REFUSED_LINE: &str = "chela-app: session token refused\n";

/// The launch token of this process, in memory only. Set when the chat window is built, cleared when the bridge stops.
#[derive(Default)]
pub struct LaunchToken(Mutex<Option<String>>);

impl std::fmt::Debug for LaunchToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("LaunchToken(..)")
    }
}

impl LaunchToken {
    fn held(&self) -> Option<String> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn replace(&self, token: Option<String>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = token;
    }
}

/// Remembers the token the chat window was launched with (`None`: the launch address had none).
pub fn hold<R: Runtime>(handle: &tauri::AppHandle<R>, token: Option<String>) {
    handle.state::<LaunchToken>().replace(token);
}

/// Forgets it: the bridge it belonged to is gone.
pub fn forget<R: Runtime>(handle: &tauri::AppHandle<R>) {
    handle.state::<LaunchToken>().replace(None);
}

/// The decision: the gate first, then the held token. Pure, so every refusal is testable without a window.
fn reply(
    label: &str,
    url: Option<&url::Url>,
    granted: Option<u16>,
    held: &LaunchToken,
) -> Result<String, &'static str> {
    crate::picker::authorize(label, url, granted).map_err(|_| FAILED)?;
    held.held().ok_or(FAILED)
}

/// The command body over any runtime (the command below fixes the real one).
fn serve<R: Runtime>(
    window: &WebviewWindow<R>,
    held: &LaunchToken,
    granted: Option<u16>,
) -> Result<String, &'static str> {
    let url = window.url().ok();
    reply(window.label(), url.as_ref(), granted, held).inspect_err(|_| {
        crate::stop_log::warning(REFUSED_LINE.into());
    })
}

/// Gives the chat page the launch token so a reloaded page can reconnect without it being kept anywhere the page can read after a reload.
#[tauri::command]
pub fn session_token(
    window: WebviewWindow,
    held: State<'_, LaunchToken>,
) -> Result<String, &'static str> {
    serve(&window, &held, crate::picker::granted())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::test::{MockRuntime, mock_builder};
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    const SECRET: &str = "synthetic-secret-token-value-1234567890abc";

    fn u(s: &str) -> url::Url {
        url::Url::parse(s).unwrap()
    }
    fn holding() -> LaunchToken {
        let held = LaunchToken::default();
        held.replace(Some(SECRET.into()));
        held
    }

    #[test]
    fn the_chat_window_on_the_granted_bridge_origin_gets_the_token() {
        let bridge = u("http://127.0.0.1:4321/?tasks=1");
        assert_eq!(
            reply("chat", Some(&bridge), Some(4321), &holding()).as_deref(),
            Ok(SECRET)
        );
    }

    #[test]
    fn every_other_caller_is_refused_with_the_same_fixed_error() {
        let held = holding();
        let bridge = u("http://127.0.0.1:4321/");
        let cases: [(&str, Option<url::Url>, Option<u16>); 10] = [
            ("setup", Some(bridge.clone()), Some(4321)),
            ("setup", Some(u("tauri://localhost/index.html")), Some(4321)),
            ("other", Some(bridge.clone()), Some(4321)),
            ("chat", Some(u("http://127.0.0.1:4322/")), Some(4321)),
            ("chat", Some(u("http://localhost:4321/")), Some(4321)),
            ("chat", Some(u("https://127.0.0.1:4321/")), Some(4321)),
            (
                "chat",
                Some(u("http://user:pw@127.0.0.1:4321/")),
                Some(4321),
            ),
            ("chat", Some(u("tauri://localhost/index.html")), Some(4321)),
            ("chat", None, Some(4321)),
            ("chat", Some(bridge.clone()), None),
        ];
        for (label, url, granted) in cases {
            assert_eq!(
                reply(label, url.as_ref(), granted, &held),
                Err(FAILED),
                "{label} {url:?} {granted:?}"
            );
        }
    }

    #[test]
    fn nothing_held_is_a_refusal_not_an_empty_token() {
        let bridge = u("http://127.0.0.1:4321/");
        assert_eq!(
            reply("chat", Some(&bridge), Some(4321), &LaunchToken::default()),
            Err(FAILED)
        );
        let held = holding();
        held.replace(None);
        assert_eq!(reply("chat", Some(&bridge), Some(4321), &held), Err(FAILED));
    }

    #[test]
    fn the_token_is_in_no_error_log_line_or_debug_text() {
        assert!(!FAILED.contains(SECRET) && !REFUSED_LINE.contains(SECRET));
        assert!(!format!("{:?}", holding()).contains(SECRET));
        let bridge = u("http://127.0.0.1:4321/");
        for outcome in [
            reply("setup", Some(&bridge), Some(4321), &holding()),
            reply("chat", Some(&bridge), Some(4321), &LaunchToken::default()),
        ] {
            assert!(!format!("{outcome:?}").contains(SECRET));
        }
    }

    /// The real command body on real (mock-runtime) windows: the window's own label and address decide.
    #[test]
    fn serve_answers_the_chat_window_only() {
        let app = mock_builder()
            .build(tauri::generate_context!(test = true))
            .unwrap();
        let chat = WebviewWindowBuilder::new(
            &app,
            "chat",
            WebviewUrl::External(u("http://127.0.0.1:4321/?tasks=1")),
        )
        .build()
        .unwrap();
        let setup = WebviewWindowBuilder::new(
            &app,
            "setup",
            WebviewUrl::External(u("http://127.0.0.1:4321/?tasks=1")),
        )
        .build()
        .unwrap();
        let away = WebviewWindowBuilder::new(
            &app,
            "away",
            WebviewUrl::External(u("http://127.0.0.1:4321/")),
        )
        .build()
        .unwrap();
        let held = holding();
        let call = |w: &WebviewWindow<MockRuntime>| serve(w, &held, Some(4321));
        assert_eq!(call(&chat).as_deref(), Ok(SECRET));
        assert_eq!(call(&setup), Err(FAILED));
        assert_eq!(call(&away), Err(FAILED));
    }

    #[test]
    fn hold_and_forget_follow_the_bridge() {
        let app = mock_builder()
            .build(tauri::generate_context!(test = true))
            .unwrap();
        app.manage(LaunchToken::default());
        let handle = app.handle();
        assert_eq!(handle.state::<LaunchToken>().held(), None);
        hold(handle, Some(SECRET.into()));
        assert_eq!(
            handle.state::<LaunchToken>().held().as_deref(),
            Some(SECRET)
        );
        forget(handle);
        assert_eq!(handle.state::<LaunchToken>().held(), None);
    }
}
