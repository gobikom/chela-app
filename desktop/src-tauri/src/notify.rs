//! Background notifications (#277 PR 2). `notify_attention` is the chat window's second app
//! command: while the window is not focused and the saved `notifications` preference is on, it
//! posts one OS notification for a task that asks for approval, has a new reply, or hit a problem.
//!
//! Invariant: a notification is shown only when (a) the saved toggle is `true` in this session,
//! (b) the chat window is not in the foreground (not focused, or not visible: hidden with ⌘H, #465),
//! and (c) the request came from the chat window on the
//! granted bridge origin (the runtime capability plus `picker::authorize`). Its title and body
//! come only from the fixed table in [`text`], indexed by the closed [`Kind`] × [`Lang`] and a
//! tab number in `1..=MAX_TAB`. Rust is the single authority on "background": the page asks on
//! every attention edge and does not gate on its own focus state (#465). No text from the page, chela, the file system or the bridge
//! reaches the OS (rule #21).
//!
//! The OS side is `notify-rust` used directly (no tauri plugin is registered, so no script is
//! injected into any window). A click comes back on a thread we spawn per tracked notification
//! (`wait_for_response`, which blocks until the banner is clicked or closed); at most
//! [`MAX_TRACKED`] such threads exist, later notifications are shown untracked. A click brings
//! the chat window forward and hands the page only a Rust-minted integer id.
//!
//! Two more chat-window commands (#366) belong to the Settings toggle. `notify_test` posts one
//! fixed test notice right after the user turns notifications on; unlike `notify_attention` it
//! does not need the window to be unfocused or the saved toggle to be on, because it is an
//! explicit user action, and it is rate-limited ([`TEST_COOLDOWN`]). `open_notification_settings`
//! opens the macOS Notifications pane through a compile-time URL. Neither can tell whether the
//! system really shows notices: `notify-rust` on macOS has no authorization query, so the page
//! only ever says a test notice was attempted (never that notices work).
use crate::i18n::Key;
use serde::Deserialize;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tauri::{Manager, Runtime, WebviewWindow};

/// Off, focused, or (for the UI) otherwise not shown: never an error the person sees.
pub const NOT_SHOWN: &str = "notify_not_shown";
/// Refused (window, origin, tab number) or the OS would not take the notification.
pub const FAILED: &str = "notify_failed";
/// The highest tab number a notification may name.
pub(crate) const MAX_TAB: u8 = 99;
/// Click-tracking threads alive at once; each blocks until its banner is clicked or closed.
pub(crate) const MAX_TRACKED: usize = 8;
/// The title of every notification: the product name, the same in every language.
pub(crate) const TITLE: &str = "Chela App";
/// The page event a click dispatches; its `detail` is the id `notify_attention` returned.
pub(crate) const CLICK_EVENT: &str = "chela-notification";

/// What happened to the task (the #193 attention kinds). Closed: anything else fails to decode.
#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Approval,
    Reply,
    Problem,
}

/// The page's language for the fixed text. Closed: anything else fails to decode.
#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Lang {
    En,
    Th,
    Ja,
    ZhHans,
}

/// The fixed title and body for `kind` in `lang`, naming tab `n`. Only `n` is substituted.
pub(crate) fn text(kind: Kind, lang: Lang, n: u8) -> (&'static str, String) {
    let key = match kind {
        Kind::Approval => Key::NotifyApproval,
        Kind::Reply => Key::NotifyReply,
        Kind::Problem => Key::NotifyProblem,
    };
    (TITLE, crate::i18n::text_n(lang, key, n))
}

/// The fixed body of the test notice (#366), in the page's language. Nothing is substituted.
pub(crate) fn test_text(lang: Lang) -> (&'static str, &'static str) {
    (TITLE, crate::i18n::text(lang, Key::NotifyTest))
}

/// The least time between two test notices: a flipped toggle cannot flood Notification Center.
pub(crate) const TEST_COOLDOWN: Duration = Duration::from_secs(3);
/// When the last test notice was requested.
static LAST_TEST: Mutex<Option<Instant>> = Mutex::new(None);

/// How a test notice ended: a closed set of fixed words, so the page can require one (#366).
/// `notify-rust` on macOS submits the notice when its handle is dropped and discards the error, so
/// the best the app can say is that it tried; it can never say the system showed it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TestOutcome {
    /// Handed over; the page may not claim more.
    Attempted,
    /// Handed over, and the page may offer the system notification settings (macOS).
    AttemptedSettings,
    /// The notification service refused the request itself.
    Unavailable,
}

/// The decision for a test notice: `Ok(Attempted | AttemptedSettings)` it was handed to the OS,
/// `Ok(Unavailable)` the OS refused it (fixed log line); `Err(NOT_SHOWN)` still cooling.
pub(crate) fn decide_test(
    shell: &impl Shell,
    last: &Mutex<Option<Instant>>,
    now: Instant,
    lang: Lang,
) -> Result<TestOutcome, &'static str> {
    {
        let mut last = last
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if last.is_some_and(|at| now.saturating_duration_since(at) < TEST_COOLDOWN) {
            return Err(NOT_SHOWN);
        }
        *last = Some(now);
    }
    let (title, body) = test_text(lang);
    match shell.post(title, body.to_owned(), None) {
        Ok(()) if cfg!(target_os = "macos") => Ok(TestOutcome::AttemptedSettings),
        Ok(()) => Ok(TestOutcome::Attempted),
        Err(()) => {
            crate::stop_log::warning("chela-app: a test notification could not be shown\n".into());
            Ok(TestOutcome::Unavailable)
        }
    }
}

/// The script a click evaluates in the chat window: only the integer is interpolated.
pub(crate) fn click_script(id: u32) -> String {
    format!("window.dispatchEvent(new CustomEvent(\"{CLICK_EVENT}\",{{detail:{id}}}))")
}

/// Counts live click-tracking threads, at most [`MAX_TRACKED`].
pub(crate) struct Slots(AtomicUsize);

impl Slots {
    pub(crate) const fn new() -> Self {
        Slots(AtomicUsize::new(0))
    }

    /// A slot for notification `id`, or `None` when all are taken.
    fn take(&'static self, id: u32) -> Option<Tracked> {
        let mut n = self.0.load(Ordering::Acquire);
        loop {
            if n >= MAX_TRACKED {
                return None;
            }
            match self
                .0
                .compare_exchange_weak(n, n + 1, Ordering::AcqRel, Ordering::Acquire)
            {
                Ok(_) => return Some(Tracked { id, slots: self }),
                Err(current) => n = current,
            }
        }
    }

    #[cfg(test)]
    fn live(&self) -> usize {
        self.0.load(Ordering::Acquire)
    }
}

/// One click-tracking slot; dropping it (when the waiting thread returns) frees the slot.
pub(crate) struct Tracked {
    id: u32,
    slots: &'static Slots,
}

impl Tracked {
    pub(crate) fn id(&self) -> u32 {
        self.id
    }
}

impl Drop for Tracked {
    fn drop(&mut self) {
        self.slots.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// The OS and session side of a notification, behind a trait so the decision is unit-tested.
pub(crate) trait Shell {
    /// The saved `notifications` preference of this session is `true`.
    fn enabled(&self) -> bool;
    /// Whether the chat window is in the foreground: focused and visible (a window hidden with
    /// ⌘H is in the background even if it still reports focus). `Err` when that cannot be read.
    fn focused(&self) -> Result<bool, ()>;
    /// Posts the notification. `tap`: route a click back for this id (and hold the slot until
    /// the banner is gone); `None`: show it untracked.
    fn post(&self, title: &'static str, body: String, tap: Option<Tracked>) -> Result<(), ()>;
}

/// Ids handed to the page, unique per process.
static NEXT: AtomicU32 = AtomicU32::new(1);
/// Live click-tracking threads.
static TRACKED: Slots = Slots::new();

/// The decision after `authorize`: `Ok(Some(id))` shown and a click comes back as `id`;
/// `Ok(None)` shown untracked (all slots taken); `Err(NOT_SHOWN)` off or focused;
/// `Err(FAILED)` the tab number is out of range or the OS refused (fixed log line).
pub(crate) fn decide(
    shell: &impl Shell,
    slots: &'static Slots,
    next: &AtomicU32,
    kind: Kind,
    number: u8,
    lang: Lang,
) -> Result<Option<u32>, &'static str> {
    if !(1..=MAX_TAB).contains(&number) {
        crate::stop_log::warning("chela-app: notification refused (tab number)\n".into());
        return Err(FAILED);
    }
    if !shell.enabled() {
        return Err(NOT_SHOWN);
    }
    // A focus state that cannot be read counts as focused: fail closed.
    if shell.focused() != Ok(false) {
        return Err(NOT_SHOWN);
    }
    let id = next.fetch_add(1, Ordering::Relaxed);
    let tap = slots.take(id);
    let tracked = tap.is_some();
    let (title, body) = text(kind, lang, number);
    match shell.post(title, body, tap) {
        Ok(()) => Ok(tracked.then_some(id)),
        Err(()) => {
            crate::stop_log::warning("chela-app: a notification could not be shown\n".into());
            Err(FAILED)
        }
    }
}

/// Foreground = focused AND visible. A hidden window is never the foreground, whatever the OS
/// still reports as its focus. Any state that cannot be read fails closed: it is `Err`, which
/// `decide` treats as foreground, even when the other state says background.
pub(crate) fn foreground(focused: Result<bool, ()>, visible: Result<bool, ()>) -> Result<bool, ()> {
    let (focused, visible) = (focused?, visible?);
    Ok(focused && visible)
}

/// What a click does to the chat window, behind a trait so it is unit-tested.
pub(crate) trait Front {
    fn unminimize(&self);
    fn show(&self);
    fn set_focus(&self);
    fn eval(&self, script: &str);
}

impl<R: Runtime> Front for WebviewWindow<R> {
    fn unminimize(&self) {
        let _ = WebviewWindow::unminimize(self);
    }
    fn show(&self) {
        let _ = WebviewWindow::show(self);
    }
    fn set_focus(&self) {
        let _ = WebviewWindow::set_focus(self);
    }
    fn eval(&self, script: &str) {
        let _ = WebviewWindow::eval(self, script);
    }
}

/// A click: the window comes forward, then the page learns which notification it was.
pub(crate) fn on_tap(front: &impl Front, id: u32) {
    if crate::shutdown::SHUTDOWN.quitting() {
        return;
    }
    front.unminimize();
    front.show();
    front.set_focus();
    front.eval(&click_script(id));
}

/// The real shell for one command call.
struct Live<'a> {
    window: &'a WebviewWindow,
}

impl Shell for Live<'_> {
    fn enabled(&self) -> bool {
        crate::run::notifications_on(self.window.app_handle())
    }

    fn focused(&self) -> Result<bool, ()> {
        foreground(
            self.window.is_focused().map_err(|_| ()),
            self.window.is_visible().map_err(|_| ()),
        )
    }

    fn post(&self, title: &'static str, body: String, tap: Option<Tracked>) -> Result<(), ()> {
        let app = self.window.app_handle().clone();
        #[cfg(target_os = "macos")]
        {
            // Attribute the notification to this app's bundle (once per process). A dev run has
            // no registered bundle, so it borrows Terminal's, as the official plugin does.
            static APPLICATION: std::sync::Once = std::sync::Once::new();
            APPLICATION.call_once(|| {
                let identifier = if tauri::is_dev() {
                    "com.apple.Terminal".to_string()
                } else {
                    app.config().identifier.clone()
                };
                if notify_rust::set_application(&identifier).is_err() {
                    crate::stop_log::warning(
                        "chela-app: notifications are not attributed to the app\n".into(),
                    );
                }
            });
        }
        let handle = notify_rust::Notification::new()
            .summary(title)
            .body(&body)
            .auto_icon()
            .show()
            .map_err(|_| ())?;
        let Some(tracked) = tap else {
            // Untracked: dropping the handle leaves the notification shown (macOS posts it here).
            drop(handle);
            return Ok(());
        };
        let spawned = std::thread::Builder::new()
            .name("chela-notify".into())
            .spawn(move || {
                let id = tracked.id();
                let waited = handle.wait_for_response(
                    move |response: &notify_rust::NotificationResponse| {
                        if *response == notify_rust::NotificationResponse::Default {
                            let target = app.clone();
                            let _ = app.run_on_main_thread(move || {
                                if let Some(chat) = target.get_webview_window("chat") {
                                    on_tap(&chat, id);
                                }
                            });
                        }
                    },
                );
                if waited.is_err() {
                    crate::stop_log::warning(
                        "chela-app: a notification could not be shown\n".into(),
                    );
                }
                drop(tracked);
            });
        if spawned.is_err() {
            // The handle was dropped with the closure, so the notification is shown untracked.
            crate::stop_log::warning("chela-app: a notification click cannot be followed\n".into());
        }
        Ok(())
    }
}

/// Shows one background notification for the chat page; see the module docs. The page sends only
/// closed values: `kind`, `lang` and a tab `number`.
#[tauri::command]
pub async fn notify_attention(
    window: WebviewWindow,
    kind: Kind,
    number: u8,
    lang: Lang,
) -> Result<Option<u32>, &'static str> {
    let url = window.url().ok();
    if let Err(why) =
        crate::picker::authorize(window.label(), url.as_ref(), crate::picker::granted())
    {
        crate::stop_log::warning(format!("chela-app: notification refused ({why:?})\n"));
        return Err(FAILED);
    }
    decide(
        &Live { window: &window },
        &TRACKED,
        &NEXT,
        kind,
        number,
        lang,
    )
}

/// Posts one fixed test notice for the Settings toggle; see the module docs.
#[tauri::command]
pub async fn notify_test(window: WebviewWindow, lang: Lang) -> Result<TestOutcome, &'static str> {
    let url = window.url().ok();
    if let Err(why) =
        crate::picker::authorize(window.label(), url.as_ref(), crate::picker::granted())
    {
        crate::stop_log::warning(format!("chela-app: test notification refused ({why:?})\n"));
        return Err(FAILED);
    }
    decide_test(&Live { window: &window }, &LAST_TEST, Instant::now(), lang)
}

/// The macOS Notifications pane. A compile-time literal: nothing from the page reaches `open`.
#[cfg(target_os = "macos")]
const SETTINGS_URL: &str = "x-apple.systempreferences:com.apple.Notifications-Settings.extension";

/// Opens the system notification settings (macOS only). The page sends nothing.
#[tauri::command]
pub async fn open_notification_settings(window: WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().ok();
    if let Err(why) =
        crate::picker::authorize(window.label(), url.as_ref(), crate::picker::granted())
    {
        crate::stop_log::warning(format!(
            "chela-app: notification settings refused ({why:?})\n"
        ));
        return Err(FAILED);
    }
    #[cfg(target_os = "macos")]
    {
        let opened = tauri::async_runtime::spawn_blocking(|| {
            std::process::Command::new("/usr/bin/open")
                .arg(SETTINGS_URL)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        })
        .await
        .unwrap_or(false);
        if opened {
            Ok(())
        } else {
            crate::stop_log::warning(
                "chela-app: notification settings could not be opened\n".into(),
            );
            Err("open_failed")
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("unsupported")
    }
}

#[cfg(test)]
mod tests;
