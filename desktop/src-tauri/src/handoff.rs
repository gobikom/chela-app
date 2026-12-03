//! Setup-to-chat intent; callers advance this only on Tauri's event loop.
use crate::cycle::Attempt;

#[derive(Default)]
pub(super) enum Intent {
    #[default]
    Idle,
    PendingSetup(Attempt),
    HiddenChatRegistered(Attempt),
    HandoffCommitted,
    Terminal,
}

impl Intent {
    pub fn register(&mut self, attempt: Attempt) -> bool {
        if !matches!(self, Self::PendingSetup(id) if *id == attempt) {
            return false;
        }
        *self = Self::HiddenChatRegistered(attempt);
        true
    }

    pub fn commit(&mut self, attempt: Attempt) -> bool {
        if !matches!(self, Self::HiddenChatRegistered(id) if *id == attempt) {
            return false;
        }
        *self = Self::HandoffCommitted;
        true
    }

    pub fn setup_closed(&mut self) -> bool {
        let pending = matches!(self, Self::PendingSetup(_) | Self::HiddenChatRegistered(_));
        if pending {
            self.exit();
        }
        pending
    }

    pub fn exit(&mut self) {
        *self = Self::Terminal;
    }
}

#[cfg(test)]
mod tests;
