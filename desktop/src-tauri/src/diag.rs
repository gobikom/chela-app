//! Diagnostics that cannot leak (invariant (iii)). Bridge `tracing` events reach stderr as
//! level, target and the fixed `message` only: structured fields (child-supplied reasons,
//! paths) are dropped by construction, and `scrub` removes addresses and token-shaped runs
//! from whatever text remains. Errors shown to the user go through `scrub` too.
use chela_bridge::app::Teardown;
use std::{fmt::Debug, sync::Arc};
use tracing::{
    Event, Subscriber,
    field::{Field, Visit},
};
use tracing_subscriber::{Layer, filter::LevelFilter, layer::Context, prelude::*};

const MAX_LEN: usize = 300;
const TOKEN_RUN: usize = 32;
const FAILED: &str = "diagnostics redaction could not be installed";

/// Replaces addresses and token-shaped runs, drops control characters (ESC, C1, NUL: they
/// could drive a terminal or hide text), and bounds the length.
pub fn scrub(text: &str) -> String {
    let words: Vec<String> = text
        .split_whitespace()
        .map(|w| word(&w.chars().filter(|c| !c.is_control()).collect::<String>()))
        .collect();
    words.join(" ").chars().take(MAX_LEN).collect()
}

fn word(w: &str) -> String {
    if w.contains("://") || w.contains("#t=") {
        return "<address>".into();
    }
    let (mut out, mut run) = (String::new(), String::new());
    for c in w.chars().chain(std::iter::once(' ')) {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            run.push(c);
            continue;
        }
        out.push_str(if run.len() >= TOKEN_RUN {
            "<redacted>"
        } else {
            &run
        });
        run.clear();
        if c != ' ' {
            out.push(c);
        }
    }
    out
}

struct Message(String);

impl Visit for Message {
    fn record_debug(&mut self, field: &Field, value: &dyn Debug) {
        if field.name() == "message" {
            self.0 = format!("{value:?}");
        }
    }
}

struct Redacted;

/// Events of the single-instance plugin and its D-Bus client never reach stderr: they quote raw
/// bus errors, which can carry a session-bus address or path (rule #21, #408). Only these
/// targets are dropped; the bridge's events keep their redacted path.
fn quiet_target(target: &str) -> bool {
    ["tauri_plugin_single_instance", "zbus"]
        .iter()
        .any(|quiet| target == *quiet || target.starts_with(&format!("{quiet}::")))
}

impl<S: Subscriber> Layer<S> for Redacted {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        let meta = event.metadata();
        if quiet_target(meta.target()) {
            return;
        }
        let mut m = Message(String::new());
        event.record(&mut m);
        let line = format!(
            "chela-app: {} {}: {}\n",
            meta.level(),
            meta.target(),
            scrub(&m.0)
        );
        #[cfg(all(target_os = "linux", debug_assertions))]
        {
            let marker = if m
                .0
                .starts_with("the bridge server failed: synthetic server failure")
            {
                Some("server warning seen")
            } else if m.0 == "child owner: kill failed" {
                Some("owner warning seen")
            } else {
                None
            };
            if let Some(marker) = marker {
                crate::run::smoke_status(marker);
                // Private negative control restores the old sink for these faults only.
                if std::env::var_os("CHELA_APP_SMOKE_SYNC_WARNINGS").is_some() {
                    crate::run::smoke_status("inline warning entered");
                    eprint!("{line}");
                    crate::run::smoke_status("inline warning returned");
                    return;
                }
            }
        }
        crate::stop_log::warning(line);
    }
}

#[cfg(all(target_os = "linux", debug_assertions))]
pub(crate) fn smoke_warnings() {
    if std::env::var_os("CHELA_APP_SMOKE_OVERFLOW").is_some() {
        crate::stop_log::warning("chela-app: synthetic overflow probe\n".into());
        if crate::stop_log::lost() != 0 {
            crate::run::smoke_status("warning loss recorded");
        }
    }
}

/// Warnings and errors only, to stderr, redacted. Fails closed: if the redacting subscriber
/// cannot be installed (another global one is set), the caller shows the reason and does not
/// start the bridge, because its events would then be logged unredacted. Debug builds only:
/// `CHELA_APP_SMOKE_FAIL_DIAG` forces that failure (ignored in release).
pub fn init() -> Result<(), String> {
    if cfg!(debug_assertions) && std::env::var_os("CHELA_APP_SMOKE_FAIL_DIAG").is_some() {
        return Err(FAILED.to_string());
    }
    tracing_subscriber::registry()
        .with(LevelFilter::WARN)
        .with(Redacted)
        .try_init()
        .map_err(|_| FAILED.to_string())
}

/// The status line stays pending until the ready Setup window accepts its submission.
pub struct NoticeEntry {
    /// The raw notice text. Kept only for the debug smoke check and tests: release builds never
    /// read it, so they do not hold it.
    #[cfg(any(debug_assertions, test))]
    pub text: String,
    /// The fixed reason code for the setup page (`run::reason_code` of the raw reason, before
    /// any teardown warning was added to the text).
    pub reason: &'static str,
    /// When it happened (`setup_cmd::stamp`): every attempt, retries included, sends this.
    pub stamp: crate::setup_cmd::Stamp,
    pub outcome: Option<Teardown>,
}

#[derive(Default)]
pub struct Notice {
    loaded: bool,
    pending: Option<Arc<NoticeEntry>>,
    submitting: bool,
    retried: bool,
}

impl Notice {
    pub fn set(
        &mut self,
        text: String,
        reason: &'static str,
        stamp: crate::setup_cmd::Stamp,
        outcome: Option<Teardown>,
    ) {
        // Release builds never read the raw text, so drop it here instead of storing it.
        #[cfg(not(any(debug_assertions, test)))]
        let _ = text;
        if !self
            .pending
            .as_ref()
            .is_some_and(|entry| entry.outcome.is_some())
        {
            self.pending = Some(Arc::new(NoticeEntry {
                #[cfg(any(debug_assertions, test))]
                text,
                reason,
                stamp,
                outcome,
            }));
            self.retried = false;
        }
    }

    pub fn page_ready(&mut self) {
        self.loaded = true;
    }

    #[cfg(any(target_os = "linux", test))]
    pub fn pending(&self) -> bool {
        self.pending.is_some()
    }

    #[cfg(debug_assertions)]
    pub fn matches_observed_exit(&self, text: &str) -> bool {
        self.pending.as_ref().is_some_and(|entry| {
            entry.text == text && matches!(entry.outcome, Some(Teardown::Exited(_)))
        })
    }

    pub fn begin(&mut self) -> Option<Arc<NoticeEntry>> {
        if !self.loaded || self.submitting {
            return None;
        }
        let attempt = self.pending.clone()?;
        self.submitting = true;
        Some(attempt)
    }

    pub fn is_pending(&self, attempt: &Arc<NoticeEntry>) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|entry| Arc::ptr_eq(entry, attempt))
    }

    pub fn reserve_retry(&mut self, attempt: &Arc<NoticeEntry>) -> bool {
        if self.retried || !self.is_pending(attempt) {
            return false;
        }
        self.retried = true;
        true
    }

    /// Returns whether this submission cleared its exact entry and whether it was replaced.
    pub fn finish(&mut self, attempt: &Arc<NoticeEntry>, accepted: bool) -> (bool, bool) {
        self.submitting = false;
        let replaced = !self.is_pending(attempt);
        let cleared = accepted && !replaced;
        if cleared {
            self.pending = None;
        }
        (cleared, replaced)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_instance_and_dbus_events_are_dropped_by_target() {
        for quiet in [
            "tauri_plugin_single_instance",
            "tauri_plugin_single_instance::platform_impl::linux",
            "zbus",
            "zbus::connection",
        ] {
            assert!(quiet_target(quiet), "{quiet}");
        }
        for loud in ["chela_bridge::app", "chela_app_lib::run", "zbusx", ""] {
            assert!(!quiet_target(loud), "{loud}");
        }
    }
    use crate::setup_cmd::Stamp;

    #[test]
    fn scrub_removes_addresses_and_token_runs() {
        let tok = "A".repeat(43);
        assert_eq!(
            scrub("open http://127.0.0.1:1/#t=abc failed"),
            "open <address> failed"
        );
        assert_eq!(scrub(&format!("bad {tok} here")), "bad <redacted> here");
        assert_eq!(scrub(&format!("x={tok}.")), "x=<redacted>.");
        assert_eq!(scrub("short-token_ok stays"), "short-token_ok stays");
    }
    #[test]
    fn scrub_drops_control_chars_and_escape() {
        assert_eq!(scrub("a\x1b[31mred\x07 b\u{9b}c\0d"), "a[31mred bcd");
    }
    #[test]
    fn scrub_bounds_length() {
        assert_eq!(scrub(&"ab ".repeat(500)).chars().count(), MAX_LEN);
    }
    #[test]
    fn failed_submission_retains_notice_and_owner_until_ready_retry() {
        let mut n = Notice::default();
        n.set(
            "boom".into(),
            "app_failed",
            Stamp::default(),
            Some(Teardown::TimedOut),
        );
        assert!(n.begin().is_none());
        n.page_ready();
        let attempt = n.begin().unwrap();
        assert_eq!(attempt.text, "boom");
        assert!(n.begin().is_none());
        assert_eq!(n.finish(&attempt, false), (false, false));
        assert!(n.pending());
        assert!(n.reserve_retry(&attempt));
        assert!(!n.reserve_retry(&attempt));
        let retry = n.begin().unwrap();
        assert!(Arc::ptr_eq(&attempt, &retry));
        // A retry re-sends the same entry: the same stamp, never a new one.
        assert_eq!(retry.stamp, attempt.stamp);
        assert!(matches!(retry.outcome, Some(Teardown::TimedOut)));
        assert_eq!(n.finish(&retry, true), (true, false));
        assert!(!n.pending());
        assert!(n.begin().is_none());
    }

    #[test]
    fn equal_text_replacement_survives_old_submission_and_keeps_owner_once() {
        let mut n = Notice::default();
        n.page_ready();
        assert!(n.begin().is_none());
        n.set("same".into(), "app_failed", Stamp::default(), None);
        let old = n.begin().unwrap();
        n.set(
            "same".into(),
            "app_failed",
            Stamp::default(),
            Some(Teardown::TimedOut),
        );
        assert!(n.begin().is_none());
        assert_eq!(n.finish(&old, true), (false, true));
        let new = n.begin().unwrap();
        assert!(!Arc::ptr_eq(&old, &new));
        n.set("unrelated".into(), "app_failed", Stamp::default(), None);
        assert_eq!(new.text, "same");
        assert!(matches!(new.outcome, Some(Teardown::TimedOut)));
        assert_eq!(n.finish(&new, true), (true, false));
        assert!(n.begin().is_none());
    }
}
