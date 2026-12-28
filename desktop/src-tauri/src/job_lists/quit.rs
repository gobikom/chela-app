//! Quitting while a list runs warns first (owner decision 2026-12-28). Confirmed: the runs are
//! killed (`Drivers::kill_all`, from `run::stop`) after the chat save, and the Quit goes on. Kept
//! open: nothing changes. The Dock's Quit, Shut Down and Log Out cannot be held back (see
//! `chat_history::quit`): they get no warning, and the exit event still kills the runs.
use std::sync::atomic::{AtomicU8, Ordering};

use crate::i18n::{Key, text};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const IDLE: u8 = 0;
const ASKING: u8 = 1;
const CONFIRMED: u8 = 2;

pub(super) struct Gate(AtomicU8);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Step {
    /// Nothing runs, or the person already said yes.
    Proceed,
    /// The warning is open: hold this request.
    Hold,
    /// First request: show the warning.
    Ask,
}

impl Gate {
    pub(super) const fn new() -> Self {
        Self(AtomicU8::new(IDLE))
    }

    pub(super) fn step(&self, running: bool) -> Step {
        match self.0.load(Ordering::SeqCst) {
            CONFIRMED => Step::Proceed,
            _ if !running => Step::Proceed,
            _ => match self
                .0
                .compare_exchange(IDLE, ASKING, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => Step::Ask,
                Err(_) => Step::Hold,
            },
        }
    }

    /// The person's answer. `true`: quit.
    pub(super) fn answer(&self, quit: bool) {
        self.0
            .store(if quit { CONFIRMED } else { IDLE }, Ordering::SeqCst);
    }
}

static GATE: Gate = Gate::new();

/// `true`: this exit or close is held; `then` repeats it if the person confirms.
pub(crate) fn intercept(
    handle: &tauri::AppHandle,
    then: impl FnOnce(&tauri::AppHandle) + Send + 'static,
) -> bool {
    let running = super::drivers().running_lang();
    match GATE.step(running.is_some()) {
        Step::Proceed => false,
        Step::Hold => true,
        Step::Ask => {
            let lang = running.unwrap_or(crate::notify::Lang::En);
            let handle = handle.clone();
            let shown = handle.clone();
            handle
                .dialog()
                .message(text(lang, Key::JobsQuitBody))
                .title(text(lang, Key::JobsQuitTitle))
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    text(lang, Key::JobsQuitConfirm).to_owned(),
                    text(lang, Key::JobsQuitKeep).to_owned(),
                ))
                .show(move |quit| {
                    GATE.answer(quit);
                    if quit {
                        then(&shown);
                    }
                });
            true
        }
    }
}
