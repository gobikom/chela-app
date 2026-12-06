//! Diagnostics that cannot leak (invariant (iii)). Bridge `tracing` events reach stderr as
//! level, target and the fixed `message` only: structured fields (child-supplied reasons,
//! paths) are dropped by construction, and `scrub` removes addresses and token-shaped runs
//! from whatever text remains. Errors shown to the user go through `scrub` too.
use std::fmt::Debug;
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

impl<S: Subscriber> Layer<S> for Redacted {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        let mut m = Message(String::new());
        event.record(&mut m);
        let meta = event.metadata();
        let line = format!(
            "chela-app: {} {}: {}\n",
            meta.level(),
            meta.target(),
            scrub(&m.0)
        );
        #[cfg(all(target_os = "linux", debug_assertions))]
        {
            let fault = if m
                .0
                .starts_with("the bridge server failed: synthetic server failure")
            {
                1
            } else if m.0 == "child owner: kill failed" {
                2
            } else {
                0
            };
            SMOKE_WARNINGS.fetch_or(fault, std::sync::atomic::Ordering::Relaxed);
            // Private negative control: restore the old inline sink for these fault arms only.
            if fault != 0 && std::env::var_os("CHELA_APP_SMOKE_SYNC_WARNINGS").is_some() {
                crate::run::smoke_status("inline warning entered");
                eprint!("{line}");
                crate::run::smoke_status("inline warning returned");
                return;
            }
        }
        crate::stop_log::warning(line);
    }
}

#[cfg(all(target_os = "linux", debug_assertions))]
static SMOKE_WARNINGS: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

#[cfg(all(target_os = "linux", debug_assertions))]
pub(crate) fn smoke_warnings() {
    if std::env::var_os("CHELA_APP_SMOKE_SERVER_ERROR").is_none()
        && std::env::var_os("CHELA_APP_SMOKE_KILL_ERROR").is_none()
    {
        return;
    }
    let seen = SMOKE_WARNINGS.load(std::sync::atomic::Ordering::Relaxed);
    if seen & 1 != 0 {
        crate::run::smoke_status("server warning seen");
    }
    if seen & 2 != 0 {
        crate::run::smoke_status("owner warning seen");
    }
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

/// The setup page's status line: a message that arrives before the page is ready waits for it.
#[derive(Default)]
pub struct Notice {
    loaded: bool,
    pending: Option<String>,
}

impl Notice {
    /// Returns the text to show now, or keeps it until `page_ready`.
    pub fn set(&mut self, msg: String) -> Option<String> {
        if self.loaded {
            Some(msg)
        } else {
            self.pending = Some(msg);
            None
        }
    }
    pub fn page_ready(&mut self) -> Option<String> {
        self.loaded = true;
        self.pending.take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn notice_waits_for_the_page() {
        let mut n = Notice::default();
        assert_eq!(n.set("boom".into()), None);
        assert_eq!(n.page_ready(), Some("boom".into()));
        assert_eq!(n.set("later".into()), Some("later".into()));
    }
    #[test]
    fn notice_without_error_shows_nothing() {
        assert_eq!(Notice::default().page_ready(), None);
    }
}
