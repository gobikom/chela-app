//! Chats are kept at Quit (#483): before the desktop stops its children, the page closes every open task through
//! its normal close path so each is written as a closed chat, and says when the writes are done. The wait has one
//! fixed upper bound; a write that fails or does not finish in time never holds Quit back (that chat is just not
//! kept). Bot tasks are closed without their "save notes" request: Quit stops the workspace, it never asks a bot
//! anything. The native stop itself (`run::stop`) is unchanged and runs after this.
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

pub(crate) fn step(offered: bool) -> Step {
    GATE.step(offered)
}

pub(crate) fn ready() {
    GATE.ready();
}

/// Asks the page to save and waits for its answer, at most [`WAIT`]. Always ends the gate.
pub(crate) fn save(window: Option<&tauri::WebviewWindow>, done: &Receiver<()>) {
    let asked = window.is_some_and(|w| {
        w.eval("if (window.__chelaQuitSave) window.__chelaQuitSave();")
            .is_ok()
    });
    if asked {
        let _ = done.recv_timeout(WAIT);
    }
    GATE.finish();
}
