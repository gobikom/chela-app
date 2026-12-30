//! Chats are kept at Quit (#483): request child stops but leave the task sockets available for their final prompt fates.
//! The page saves each open chat and says when the writes are done. The wait has one
//! fixed upper bound; a write that fails or does not finish in time never holds Quit back (that chat is just not
//! kept). Bot tasks are closed without their "save notes" request: Quit stops the workspace, it never asks a bot
//! anything. The native stop itself (`run::stop`) is unchanged and runs after this.
//!
//! Covered: the app menu's Quit item (Cmd+Q; replaced by one that comes here instead of `[NSApp terminate:]`), closing the
//! Chat window and every `ExitRequested`. Not covered, because macOS ends them in `terminate:` and tao cannot hold that
//! back: the Dock's Quit, Shut Down, Restart and Log Out, a force quit, a crash and power loss (see #488).
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

/// The longest Quit waits for the page's writes.
pub(crate) const WAIT: Duration = Duration::from_secs(5);

enum Phase {
    Idle,
    Saving(Sender<()>),
    Done,
}

/// What a request to exit or to close the Chat window does next.
pub(crate) enum Step {
    /// Go on with the normal stop.
    Proceed,
    /// The page is already saving: hold this request, the first one carries on.
    Hold,
    /// First request: ask the page to save, then wait on this receiver (at most [`WAIT`]).
    Save(Receiver<()>),
}

pub(crate) struct Gate(Mutex<Phase>);

impl Gate {
    pub(crate) const fn new() -> Self {
        Self(Mutex::new(Phase::Idle))
    }

    /// `offered`: history is kept here and the Chat window exists; otherwise Quit is not touched.
    pub(crate) fn step(&self, offered: bool) -> Step {
        if !offered {
            return Step::Proceed;
        }
        let Ok(mut phase) = self.0.lock() else {
            return Step::Proceed;
        };
        match *phase {
            Phase::Idle => {
                let (tx, rx) = channel();
                *phase = Phase::Saving(tx);
                Step::Save(rx)
            }
            Phase::Saving(_) => Step::Hold,
            Phase::Done => Step::Proceed,
        }
    }

    /// The page says its writes are done.
    pub(crate) fn ready(&self) {
        if let Ok(phase) = self.0.lock()
            && let Phase::Saving(tx) = &*phase
        {
            let _ = tx.send(());
        }
    }

    /// The wait is over (done, timed out or the page was never there): later requests proceed.
    pub(crate) fn finish(&self) {
        if let Ok(mut phase) = self.0.lock() {
            *phase = Phase::Done;
        }
    }
}

static GATE: Gate = Gate::new();

pub(crate) fn ready() {
    GATE.ready();
}

/// Asks the page to save and waits for its answer, at most [`WAIT`]. Always ends the gate.
fn save_with<R: tauri::Runtime>(
    gate: &Gate,
    window: Option<&tauri::WebviewWindow<R>>,
    done: &Receiver<()>,
) {
    let asked = window.is_some_and(|w| {
        w.eval("if (window.__chelaQuitSave) window.__chelaQuitSave();")
            .is_ok()
    });
    if asked {
        let _ = done.recv_timeout(WAIT);
    }
    gate.finish();
}

/// Takes over an exit or a close request when history is kept: the first one starts the save and `then` runs once it
/// is over (the page answered or the wait ended); one that arrives meanwhile is held. `false`: not taken over, go on.
pub(crate) fn intercept<R: tauri::Runtime>(
    handle: &tauri::AppHandle<R>,
    then: impl FnOnce(&tauri::AppHandle<R>) + Send + 'static,
) -> bool {
    intercept_with(&GATE, super::supported(), handle, then)
}

fn intercept_with<R: tauri::Runtime>(
    gate: &'static Gate,
    offered: bool,
    handle: &tauri::AppHandle<R>,
    then: impl FnOnce(&tauri::AppHandle<R>) + Send + 'static,
) -> bool {
    use tauri::Manager;
    match gate.step(offered) {
        Step::Proceed => false,
        Step::Hold => true,
        Step::Save(done) => {
            let handle = handle.clone();
            std::thread::spawn(move || {
                let page = handle.get_webview_window("chat");
                if let Some(bridge) = handle.try_state::<crate::run::Bridge>() {
                    bridge.request_history_close();
                }
                save_with(gate, page.as_ref(), &done);
                then(&handle);
            });
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An exit request takes the save path once: it is held back, `then` (the exit, with its code) runs after the save, and a
    /// later request is not held. The mock app has no Chat window, so the save ends at once.
    #[test]
    fn an_exit_request_routes_through_the_save_and_then_goes_on_with_its_code() {
        static GATE: Gate = Gate::new();
        let app = tauri::test::mock_app();
        let (tx, rx) = std::sync::mpsc::channel();
        assert!(
            !intercept_with(&GATE, false, app.handle(), |_| {}),
            "history not kept: not taken over"
        );
        let code = 7;
        assert!(intercept_with(&GATE, true, app.handle(), move |_| {
            let _ = tx.send(code);
        }));
        assert_eq!(
            rx.recv().unwrap(),
            7,
            "the exit goes on with the code it came with"
        );
        assert!(
            !intercept_with(&GATE, true, app.handle(), |_| {}),
            "the second request goes straight through"
        );
    }
}
