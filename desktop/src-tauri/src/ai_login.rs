//! In-app sign-in (#434): the page signs in to a subscription without a Terminal.
//!
//! The host runs `chela login <codex|grok> --json` and turns its NDJSON events (see
//! `chela help login-json`) into a short list of typed events the page reads by long-polling
//! (`next`). The page never gets a raw line, a URL, or chela's text. It gets the short user code
//! (it must show it) and a fixed failure reason chosen from
//! chela's closed `login_failed.code` list.
//!
//! Rule #21: the user code, the verification URL, the authorize URL and everything chela prints
//! are never logged, never put in `Debug` output and never kept past the session. The log gets
//! `chela-app: ai_login <action> <word>` with fixed words only. The verification URL lives in host
//! memory only. It must pass [`safe_https`] and be on the provider's own domain ([`pinned`]); it is
//! opened only when the person presses "Open sign-in page" (`open_page`), and what is opened is the
//! parsed copy (what is checked is what is used).
//!
//! One login at a time. Cancel stops chela's process group, but only before `authorized`: after
//! it chela stores the login, so the host answers `too_late` and does not signal anything. If the
//! app cannot be sure whether a login was stored (chela ended or hung after `authorized`, or a
//! cancel raced it) the end is `maybe_saved`, never "nothing was saved".
use crate::picker;
use crate::setup_cmd::{Peek, kill_group, peek_exit, reap_bounded};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{Manager, WebviewWindow};

/// Fixed refusal text for a window or origin that may not call this command.
const FAILED: &str = "ai_login failed";
/// The longest the page's long poll is held before an empty answer.
const POLL_WAIT: Duration = Duration::from_secs(20);
/// How long a cancel waits for the run to stop (SIGTERM grace + reap are about a second).
const CANCEL_WAIT: Duration = Duration::from_secs(8);
/// A login whose page stopped asking (reloaded or closed) is stopped after this, before `authorized`.
const IDLE_LIMIT: Duration = Duration::from_secs(60);
/// After a terminal event or the end of stdout, chela gets this long to exit before its group is stopped.
const EXIT_GRACE: Duration = Duration::from_secs(2);
/// Once `authorized` was read chela stores the login (a busy store is retried for about 6.5 s). It is given this long, counted from
/// `authorized`, and is then reported as `maybe_saved`.
const STORE_GRACE: Duration = Duration::from_secs(15);
/// The longest line read from chela, and the most bytes read in all. A real login prints under 1 KB.
const LINE_MAX: usize = 8 * 1024;
const TOTAL_MAX: usize = 64 * 1024;
/// The longest user code (chela's own bound), and the longest URL the host keeps.
const CODE_MAX: usize = 32;
const URL_MAX: usize = 2048;

static SHUTDOWN: AtomicBool = AtomicBool::new(false);
static ACTIVE: AtomicUsize = AtomicUsize::new(0);

/// The services the app signs in to. A closed set: the page cannot name another, and each maps to one fixed argument. `chela login claude`
/// signs in `anthropic`, which is not the app's Claude (Claude Code) row, so it is not offered.
#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LoginProvider {
    Chatgpt,
    Grok,
}

impl LoginProvider {
    fn arg(self) -> &'static str {
        match self {
            Self::Chatgpt => "codex",
            Self::Grok => "grok",
        }
    }
}

/// The closed request. Nothing here is secret, so `Debug` is derived.
#[derive(Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    /// Whether this build and chela can sign in from the app (chela 1.63.0 or later, Unix).
    Capability,
    Start {
        provider: LoginProvider,
    },
    /// Long poll: the events after `after`, held until there is one, the login ended, or [`POLL_WAIT`].
    Next {
        id: u64,
        after: u64,
    },
    Cancel {
        id: u64,
    },
    /// Stops this service's running sign-in without its id (#543): a reloaded page lost the id, and the login has no one to cancel it
    /// until it times out. Only before approval, like `Cancel`; the answer is the same. Only the person's click sends it.
    CancelOpen {
        provider: LoginProvider,
    },
    /// Opens the kept sign-in page again in the default browser.
    OpenPage {
        id: u64,
    },
}

impl Request {
    fn action(&self) -> &'static str {
        match self {
            Self::Capability => "capability",
            Self::Start { .. } => "start",
            Self::Next { .. } => "next",
            Self::Cancel { .. } => "cancel",
            Self::CancelOpen { .. } => "cancel_open",
            Self::OpenPage { .. } => "open_page",
        }
    }
}

/// Why a sign-in failed, from chela's closed `login_failed.code` list. Anything not in the list is `Other`.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Reason {
    TimedOut,
    Denied,
    Network,
    /// The service answered something chela could not use.
    Service,
    ConfigInvalid,
    /// chela could not save the login on this computer.
    Store,
    /// chela could not start its local sign-in listener.
    Callback,
    Cancelled,
    /// chela was approved and may have stored the login, but the app did not see the end: check the status.
    MaybeSaved,
    Other,
}

impl Reason {
    fn word(self) -> &'static str {
        match self {
            Self::TimedOut => "timed_out",
            Self::Denied => "denied",
            Self::Network => "network",
            Self::Service => "service",
            Self::ConfigInvalid => "config_invalid",
            Self::Store => "store",
            Self::Callback => "callback",
            Self::Cancelled => "cancelled",
            Self::MaybeSaved => "maybe_saved",
            Self::Other => "other",
        }
    }
}

/// The fixed reason for one of chela's codes (chela `login_cli.rs` `code_info` and the codes its flows emit): 14 codes today.
pub(crate) fn reason_of(code: &str) -> Reason {
    match code {
        "timed_out" => Reason::TimedOut,
        "authorization_denied" => Reason::Denied,
        "network_error" => Reason::Network,
        "device_code_request_failed" | "exchange_failed" | "provider_response_invalid" => {
            Reason::Service
        }
        "config_invalid" => Reason::ConfigInvalid,
        "store_locked" | "store_unsafe" | "store_write_failed" => Reason::Store,
        "callback_unavailable" => Reason::Callback,
        "cancelled" => Reason::Cancelled,
        // unsupported_provider, internal_error, and any code this app does not know.
        _ => Reason::Other,
    }
}

/// What the page is told. `Debug` is written by hand: the code is a sign-in code and is never printed.
#[derive(Serialize, Clone, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum Event {
    /// The code to show. The page is opened by the person (`open_page`), never by the host on its own.
    Device {
        code: String,
    },
    Waiting,
    /// Approved: chela is storing the login. Cancel is no longer possible.
    Authorized,
    Complete,
    Failed {
        reason: Reason,
        retryable: bool,
    },
}

impl std::fmt::Debug for Event {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Device { .. } => "Event::Device",
            Self::Waiting => "Event::Waiting",
            Self::Authorized => "Event::Authorized",
            Self::Complete => "Event::Complete",
            Self::Failed { .. } => "Event::Failed",
        })
    }
}

/// One event with its place in the stream (1, 2, ...).
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct Item {
    pub seq: u64,
    #[serde(flatten)]
    pub event: Event,
}

/// The closed reply. No raw chela text, no URL, no path.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub(crate) enum Reply {
    Capability {
        available: bool,
    },
    Started {
        id: u64,
    },
    Events {
        events: Vec<Item>,
        done: bool,
    },
    /// The login was stopped before approval; nothing was saved.
    Cancelled,
    /// Approved already (chela is storing it) or over: not stopped.
    TooLate,
    /// The sign-in page was handed to the system opener (not that the browser has shown it).
    Opened {
        opened: bool,
    },
    /// Another sign-in is running. `same_service`: it is for the service asked for (so `cancel_open` can stop it). A yes or no, never a name.
    Busy {
        same_service: bool,
    },
    Unavailable,
    Unsupported,
    /// No such sign-in (finished and cleared, or never started).
    Unknown,
    Refused,
}

impl Reply {
    fn code(&self) -> &'static str {
        match self {
            Self::Capability { available: true } => "available",
            Self::Capability { available: false } => "not_available",
            Self::Started { .. } => "started",
            Self::Events { done: true, .. } => "events_done",
            Self::Events { .. } => "events",
            Self::Cancelled => "cancelled",
            Self::TooLate => "too_late",
            Self::Opened { opened: true } => "opened",
            Self::Opened { opened: false } => "not_opened",
            Self::Busy { .. } => "busy",
            Self::Unavailable => "unavailable",
            Self::Unsupported => "unsupported",
            Self::Unknown => "unknown",
            Self::Refused => "refused",
        }
    }
}

/// The log line for one request: the action and a fixed word.
fn log_line(action: &str, word: &str) -> String {
    format!("chela-app: ai_login {action} {word}\n")
}

/// `value` as a URL the host may open, in the form to open: ASCII, `https`, a DNS name with at least one dot and no empty label, the default
/// port, no user info, no whitespace, control or backslash. The parsed copy is returned; the raw one is never used.
pub(crate) fn safe_https(value: &str) -> Option<String> {
    // ASCII only, as written: a hidden or look-alike character is refused, never stripped or encoded (what is checked is what is used).
    if value.is_empty()
        || value.len() > URL_MAX
        || !value.is_ascii()
        || value
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return None;
    }
    // User info in any form (even an empty one) is refused before parsing, so no other parser can read a different host.
    let authority = value.split_once("://")?.1.split(['/', '?', '#']).next()?;
    if authority.contains('@') {
        return None;
    }
    let url = url::Url::parse(value).ok()?;
    let host = match url.host()? {
        url::Host::Domain(host) => host,
        _ => return None,
    };
    let named = host.contains('.') && host.split('.').all(|label| !label.is_empty());
    let plain = url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    let text = url.as_str();
    (named && plain && text.is_ascii() && text.len() <= URL_MAX).then(|| text.to_owned())
}

/// The domain a provider's verification page must be on: chela's own pin (`CODEX_VERIFY_DOMAIN`, `GROK_VERIFY_DOMAIN`, chela#396/#441).
const fn verify_domain(provider: LoginProvider) -> &'static str {
    match provider {
        LoginProvider::Chatgpt => "openai.com",
        LoginProvider::Grok => "x.ai",
    }
}

/// `url` (already through [`safe_https`]) is on the provider's domain or one of its subdomains: the same rule as chela's `pinned_uri`
/// (the host is the domain, or ends with `.` and the domain; a look-alike suffix such as `evilopenai.com` is not).
pub(crate) fn pinned(provider: LoginProvider, url: &str) -> bool {
    let domain = verify_domain(provider);
    url::Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .is_some_and(|host| {
            host == domain
                || host
                    .strip_suffix(domain)
                    .is_some_and(|front| front.ends_with('.'))
        })
}

/// A user code is what a device code can contain: ASCII letters, digits and `-`, 1 to [`CODE_MAX`] characters.
fn clean_code(value: &str) -> Option<String> {
    let ok = (1..=CODE_MAX).contains(&value.len())
        && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    ok.then(|| value.to_owned())
}

/// What one valid line of chela's output means. The URL stays in the host.
enum Line {
    Device {
        code: String,
        url: String,
    },
    Waiting,
    Authorized,
    Complete,
    Failed {
        reason: Reason,
        retryable: bool,
    },
    /// An event type this app does not know, or another schema: skipped.
    Ignored,
}

/// Reads one line. `None`: not an event at all (not JSON, not an object, no `event`), or a known event with a broken
/// field (a code or URL that fails its check): the caller ends the login as failed.
fn parse_line(line: &[u8], provider: LoginProvider) -> Option<Line> {
    let value: serde_json::Value = serde_json::from_slice(line).ok()?;
    let object = value.as_object()?;
    let kind = object.get("event")?.as_str()?;
    if object.get("schema").and_then(serde_json::Value::as_u64) != Some(1) {
        return Some(Line::Ignored);
    }
    let text = |name: &str| object.get(name).and_then(serde_json::Value::as_str);
    Some(match kind {
        "device_code" => {
            let code = clean_code(text("user_code")?)?;
            let url = safe_https(text("verification_uri")?)?;
            if pinned(provider, &url) {
                Line::Device { code, url }
            } else {
                // An address off the provider's domain is never kept or opened: the login ends with a fixed reason.
                Line::Failed {
                    reason: Reason::Service,
                    retryable: false,
                }
            }
        }
        "waiting" => Line::Waiting,
        "authorized" => Line::Authorized,
        "login_complete" => Line::Complete,
        "login_failed" => Line::Failed {
            reason: reason_of(text("code").filter(|c| c.len() <= 64).unwrap_or("")),
            retryable: object
                .get("retryable")
                .and_then(serde_json::Value::as_bool)?,
        },
        _ => Line::Ignored,
    })
}

/// What the run needs from the host, so tests drive it with a stub chela, a recording opener and a captured log.
#[derive(Clone)]
pub(crate) struct Host {
    /// Hands a URL to the system opener without waiting for the browser: `true` when it was handed over.
    pub open: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    pub log: Arc<dyn Fn(String) + Send + Sync>,
    /// Milliseconds a page may stop asking before an unapproved login is stopped (a test moves it).
    pub idle_limit_ms: Arc<AtomicU64>,
    pub poll_wait: Duration,
    /// How long an approved login is given to finish storing, from `authorized` ([`STORE_GRACE`]).
    pub store_grace: Duration,
    /// The app is quitting ([`SHUTDOWN`]).
    pub quitting: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl Host {
    pub(crate) fn live() -> Self {
        Host {
            open: Arc::new(open_in_browser),
            log: Arc::new(crate::stop_log::warning),
            idle_limit_ms: Arc::new(AtomicU64::new(IDLE_LIMIT.as_millis() as u64)),
            poll_wait: POLL_WAIT,
            store_grace: STORE_GRACE,
            quitting: Arc::new(|| SHUTDOWN.load(Ordering::SeqCst)),
        }
    }
}

/// Hands an already-checked `https` URL to the system opener. It does not wait for it: some openers stay until the browser is closed. A
/// detached thread reaps the opener when it ends.
fn open_in_browser(url: &str) -> bool {
    let Some(program) = crate::setup_cmd::opener() else {
        return false;
    };
    let spawned = std::process::Command::new(program)
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    match spawned {
        Ok(mut child) => {
            let reaper = std::thread::Builder::new()
                .name("ai-login-open".into())
                .spawn(move || {
                    let _ = child.wait();
                });
            reaper.is_ok()
        }
        Err(_) => false,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CancelState {
    Idle,
    Asked,
    Stopped,
    TooLate,
}

struct State {
    items: Vec<Item>,
    done: bool,
    /// `authorized` was read: chela stores the login now.
    authorized: bool,
    /// The sign-in page, kept for `open_page`. Never sent anywhere else.
    url: Option<String>,
    cancel: CancelState,
    last_poll: Instant,
}

/// One sign-in. `Debug` is not derived: its state holds a URL.
struct Session {
    id: u64,
    provider: LoginProvider,
    state: Mutex<State>,
    changed: Condvar,
}

impl Session {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Adds an event and wakes the poller. Nothing is added after the login is done.
    fn push(&self, event: Event) {
        let mut state = self.lock();
        if state.done {
            return;
        }
        if matches!(event, Event::Authorized) {
            state.authorized = true;
        }
        let seq = state.items.len() as u64 + 1;
        state.items.push(Item { seq, event });
        drop(state);
        self.changed.notify_all();
    }

    /// Ends the login. `fallback` is the terminal event when none was seen.
    fn finish(&self, fallback: Option<Event>) -> &'static str {
        let mut state = self.lock();
        let seen = terminal_in(&state);
        if !seen && let Some(event) = fallback {
            let seq = state.items.len() as u64 + 1;
            state.items.push(Item { seq, event });
        }
        let word = match state.items.last().map(|item| &item.event) {
            Some(Event::Complete) => "complete",
            Some(Event::Failed { reason, .. }) => reason.word(),
            _ => "failed",
        };
        state.done = true;
        state.url = None;
        if state.cancel == CancelState::Asked {
            state.cancel = CancelState::TooLate;
        }
        drop(state);
        self.changed.notify_all();
        word
    }

    fn terminal(&self) -> bool {
        terminal_in(&self.lock())
    }
}

/// The login has its one terminal event.
fn terminal_in(state: &State) -> bool {
    state
        .items
        .last()
        .is_some_and(|item| matches!(item.event, Event::Complete | Event::Failed { .. }))
}

/// The sign-ins of this app: at most one that is running, plus a finished one the page may still be reading.
pub(crate) struct Registry {
    sessions: Mutex<Vec<Arc<Session>>>,
    next_id: AtomicU64,
}

impl Registry {
    pub(crate) const fn new() -> Self {
        Registry {
            sessions: Mutex::new(Vec::new()),
            next_id: AtomicU64::new(1),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Arc<Session>>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn find(&self, id: u64) -> Option<Arc<Session>> {
        self.lock().iter().find(|s| s.id == id).cloned()
    }

    /// Starts a sign-in, unless one is running.
    fn start(&self, host: &Host, chela: &Path, provider: LoginProvider) -> Reply {
        if !cfg!(unix) {
            return Reply::Unsupported;
        }
        let mut sessions = self.lock();
        if let Some(running) = sessions.iter().find(|s| !s.lock().done) {
            return Reply::Busy {
                same_service: running.provider == provider,
            };
        }
        // A finished one is dropped now: a new sign-in replaces what the old dialog was reading.
        sessions.clear();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let session = Arc::new(Session {
            id,
            provider,
            state: Mutex::new(State {
                items: Vec::new(),
                done: false,
                authorized: false,
                url: None,
                cancel: CancelState::Idle,
                last_poll: Instant::now(),
            }),
            changed: Condvar::new(),
        });
        // Counted before the thread starts, so a shutdown that follows waits for it.
        let active = Active::enter();
        let (run_session, run_host, exe) = (session.clone(), host.clone(), chela.to_path_buf());
        let spawned = std::thread::Builder::new()
            .name("ai-login".into())
            .spawn(move || {
                let _active = active;
                let word = drive(&run_session, &run_host, &exe, provider);
                (run_host.log)(log_line("end", word));
            });
        if spawned.is_err() {
            return Reply::Unavailable;
        }
        sessions.push(session);
        Reply::Started { id }
    }

    /// The events after `after`, waiting for one. `done` is true once the login ended and every event is in this answer.
    fn next(&self, host: &Host, id: u64, after: u64) -> Reply {
        let Some(session) = self.find(id) else {
            return Reply::Unknown;
        };
        let end = Instant::now() + host.poll_wait;
        let mut state = session.lock();
        loop {
            state.last_poll = Instant::now();
            let events: Vec<Item> = state
                .items
                .iter()
                .filter(|item| item.seq > after)
                .cloned()
                .collect();
            let left = end.saturating_duration_since(Instant::now());
            if !events.is_empty() || state.done || left.is_zero() {
                let done = state.done;
                drop(state);
                if done {
                    // Everything was handed over: the slot and the entry are free.
                    self.lock().retain(|s| s.id != id);
                }
                return Reply::Events { events, done };
            }
            state = session
                .changed
                .wait_timeout(state, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }

    /// Stops the login, only before approval. Answers once the run has stopped chela's group and reaped it.
    fn cancel(&self, id: u64) -> Reply {
        let Some(session) = self.find(id) else {
            return Reply::Unknown;
        };
        let mut state = session.lock();
        if state.done || state.authorized {
            return Reply::TooLate;
        }
        state.cancel = CancelState::Asked;
        let end = Instant::now() + CANCEL_WAIT;
        while state.cancel == CancelState::Asked {
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Reply::Refused;
            }
            state = session
                .changed
                .wait_timeout(state, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        match state.cancel {
            CancelState::Stopped => Reply::Cancelled,
            _ => Reply::TooLate,
        }
    }

    /// [`Registry::cancel`] for the running sign-in of `provider`, found without its id. `Unknown`: none is running for it. A stopped
    /// one is also over (not just asked to stop) when this answers `Cancelled`, so the next `start` is not told `Busy`.
    fn cancel_open(&self, provider: LoginProvider) -> Reply {
        let running = self
            .lock()
            .iter()
            .find(|s| s.provider == provider && !s.lock().done)
            .cloned();
        let Some(session) = running else {
            return Reply::Unknown;
        };
        let answer = self.cancel(session.id);
        if answer == Reply::Cancelled {
            let end = Instant::now() + CANCEL_WAIT;
            let mut state = session.lock();
            while !state.done {
                let left = end.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Reply::Refused;
                }
                state = session
                    .changed
                    .wait_timeout(state, left)
                    .unwrap_or_else(|e| e.into_inner())
                    .0;
            }
        }
        answer
    }

    fn open_page(&self, host: &Host, id: u64) -> Reply {
        let Some(session) = self.find(id) else {
            return Reply::Unknown;
        };
        // Taken out of the lock before the opener runs.
        let url = session.lock().url.clone();
        Reply::Opened {
            opened: url.is_some_and(|url| (host.open)(&url)),
        }
    }
}

static REGISTRY: Registry = Registry::new();

/// Counts runs between spawn and reap; [`shutdown`] waits for it to reach zero.
struct Active;

impl Active {
    fn enter() -> Self {
        ACTIVE.fetch_add(1, Ordering::SeqCst);
        Active
    }
}

impl Drop for Active {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Everything a request needs besides the registry.
pub(crate) struct Ctx<'a> {
    pub registry: &'a Registry,
    pub host: &'a Host,
    /// The resolved chela; `None` when this session has none.
    pub chela: Option<&'a Path>,
    /// The version text of `chela --version`, read only for `capability`.
    pub version: &'a dyn Fn(&Path) -> Option<String>,
}

pub(crate) fn handle(ctx: &Ctx<'_>, request: Request) -> Reply {
    match request {
        Request::Capability => Reply::Capability {
            available: cfg!(unix)
                && ctx.chela.is_some_and(|chela| {
                    (ctx.version)(chela)
                        .as_deref()
                        .and_then(crate::setup_cmd::parse_version)
                        .is_some_and(chela_bridge::wire::supports_login_json)
                }),
        },
        Request::Start { provider } => {
            let Some(chela) = ctx.chela else {
                return Reply::Unavailable;
            };
            let supported = (ctx.version)(chela)
                .as_deref()
                .and_then(crate::setup_cmd::parse_version)
                .is_some_and(chela_bridge::wire::supports_login_json);
            if !supported {
                return Reply::Unsupported;
            }
            ctx.registry.start(ctx.host, chela, provider)
        }
        Request::Next { id, after } => ctx.registry.next(ctx.host, id, after),
        Request::Cancel { id } => ctx.registry.cancel(id),
        Request::CancelOpen { provider } => ctx.registry.cancel_open(provider),
        Request::OpenPage { id } => ctx.registry.open_page(ctx.host, id),
    }
}

/// [`handle`], then the one fixed log line.
fn handle_logged(ctx: &Ctx<'_>, request: Request) -> Reply {
    let action = request.action();
    let reply = handle(ctx, request);
    // A poll that returns nothing new is every 20 s; it is not worth a line.
    if !matches!(reply, Reply::Events { done: false, .. }) {
        (ctx.host.log)(log_line(action, reply.code()));
    }
    reply
}

// ---- the run -------------------------------------------------------------------------------------------------------

/// Feeds chela's stdout, line by line, into a session.
struct Pump<'a> {
    session: &'a Session,
    provider: LoginProvider,
    buf: Vec<u8>,
    total: usize,
    /// A line that could not be trusted: the login ends as failed.
    fatal: bool,
    seen_device: bool,
}

impl Pump<'_> {
    fn feed(&mut self, bytes: &[u8]) {
        self.total += bytes.len();
        self.buf.extend_from_slice(bytes);
        while let Some(end) = self.buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=end).collect();
            self.line(&line[..line.len() - 1]);
        }
        if self.buf.len() > LINE_MAX || self.total > TOTAL_MAX {
            // Once approved chela is storing the login: the app must not stop it over noise. It only drops what it cannot use.
            if self.approved() {
                self.buf.clear();
            } else {
                self.fatal = true;
            }
        }
    }

    fn approved(&self) -> bool {
        self.session.lock().authorized
    }

    /// The last bytes with no newline after them, at the end of the stream.
    fn flush(&mut self) {
        if !self.buf.is_empty() {
            let line = std::mem::take(&mut self.buf);
            self.line(&line);
        }
    }

    fn line(&mut self, line: &[u8]) {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.iter().all(u8::is_ascii_whitespace) || self.fatal || self.session.terminal() {
            return;
        }
        let Some(parsed) = parse_line(line, self.provider) else {
            // A line that is not an event ends the login as failed, unless it was approved already (see `feed`).
            self.fatal = !self.approved();
            return;
        };
        match parsed {
            Line::Device { code, url } => {
                if self.seen_device {
                    return;
                }
                self.seen_device = true;
                self.session.lock().url = Some(url);
                self.session.push(Event::Device { code });
            }
            Line::Waiting => self.session.push(Event::Waiting),
            Line::Authorized => self.session.push(Event::Authorized),
            Line::Complete => self.session.push(Event::Complete),
            Line::Failed { reason, retryable } => {
                self.session.push(Event::Failed { reason, retryable });
            }
            Line::Ignored => {}
        }
    }
}

#[cfg(not(unix))]
fn drive(session: &Session, _: &Host, _: &Path, _: LoginProvider) -> &'static str {
    session.finish(Some(Event::Failed {
        reason: Reason::Other,
        retryable: false,
    }))
}

/// Runs one login to its end and returns the fixed word for the log.
#[cfg(unix)]
fn drive(session: &Session, host: &Host, chela: &Path, provider: LoginProvider) -> &'static str {
    use crate::connectors::run::nonblocking;
    use std::io::Read;
    use std::process::{Command, Stdio};
    let failed = |reason, retryable| Event::Failed { reason, retryable };
    if (host.quitting)() {
        return session.finish(Some(failed(Reason::Other, true)));
    }
    let mut command = Command::new(chela);
    if let Some(home) = chela_bridge::wire::chela_home_absolute() {
        command.env("CHELA_HOME", home);
    }
    // A test run starts from none of the developer's provider keys.
    #[cfg(test)]
    for name in chela_bridge::wire::LAUNCH_ENV_NAMES {
        command.env_remove(name);
    }
    command
        .args(["login", provider.arg(), "--json"])
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut tries = 0;
    let mut child = loop {
        match command.spawn() {
            Ok(child) => break child,
            // ETXTBSY: the file is still open for writing somewhere (an update in progress).
            Err(e) if e.raw_os_error() == Some(26) && tries < 5 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return session.finish(Some(failed(Reason::Other, true))),
        }
    };
    let Some(mut stdout) = child.stdout.take() else {
        stop(child);
        return session.finish(Some(failed(Reason::Other, true)));
    };
    if !nonblocking(&stdout) {
        stop(child);
        return session.finish(Some(failed(Reason::Other, true)));
    }
    let mut pump = Pump {
        session,
        provider,
        buf: Vec::new(),
        total: 0,
        fatal: false,
        seen_device: false,
    };
    // Reads what is there. `Ok(true)`: end of stream. `Err`: a read error.
    let mut read = |pump: &mut Pump<'_>| -> Result<bool, ()> {
        let mut chunk = [0u8; 4096];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => return Ok(true),
                Ok(n) => pump.feed(&chunk[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return Ok(false),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => return Err(()),
            }
            if pump.fatal {
                return Err(());
            }
        }
    };
    // The end when none was read. Once approved chela may have stored the login, so the app cannot say nothing was saved.
    let unsure = || {
        if session.lock().authorized {
            failed(Reason::MaybeSaved, true)
        } else {
            failed(Reason::Other, true)
        }
    };
    let mut winding_down: Option<Instant> = None;
    let fallback = loop {
        let eof = match read(&mut pump) {
            Ok(eof) => eof,
            Err(()) => {
                stop(child);
                // A line that cannot be trusted (or a read error) before approval: not retryable. After it, only `maybe_saved` is true.
                break Some(if session.lock().authorized {
                    failed(Reason::MaybeSaved, true)
                } else {
                    failed(Reason::Other, false)
                });
            }
        };
        let approved = session.lock().authorized;
        if winding_down.is_none() {
            // An approved login is being stored: it is given time to finish, counted from `authorized`, and not cut off before.
            if approved {
                winding_down = Some(Instant::now() + host.store_grace);
            } else if eof || session.terminal() {
                winding_down = Some(Instant::now() + EXIT_GRACE);
            }
        }
        match peek_exit(&mut child) {
            Peek::Exited(_) => {
                // Whatever the leader left running in its group goes with it; the zombie keeps the group id ours until `wait`.
                kill_group(&child);
                let _ = read(&mut pump);
                pump.flush();
                let _ = child.wait();
                // End of output with no terminal event is a failure (cancelled by a signal, or crashed).
                break Some(unsure());
            }
            Peek::Running => {}
            Peek::Lost => {
                let _ = child.try_wait();
                break Some(unsure());
            }
        }
        // A cancel is honoured only if, after one more read, `authorized` has still not arrived.
        let cancel_asked = session.lock().cancel == CancelState::Asked;
        if cancel_asked {
            let _ = read(&mut pump);
            let mut state = session.lock();
            if state.authorized || terminal_in(&state) {
                state.cancel = CancelState::TooLate;
                drop(state);
                session.changed.notify_all();
            } else {
                drop(state);
                stop(child);
                // chela may have written `authorized` and stored the login before the signal landed. Now that it is reaped,
                // what it left in the pipe is all there is: read it once more before saying anything was or was not saved.
                let _ = read(&mut pump);
                pump.flush();
                let state = session.lock();
                let (ended, authorized) = (terminal_in(&state), state.authorized);
                drop(state);
                if !ended {
                    session.push(if authorized {
                        failed(Reason::MaybeSaved, true)
                    } else {
                        failed(Reason::Cancelled, true)
                    });
                }
                session.lock().cancel = if ended || authorized {
                    CancelState::TooLate
                } else {
                    CancelState::Stopped
                };
                session.changed.notify_all();
                break None;
            }
        }
        let idle = {
            let state = session.lock();
            !state.authorized
                && state.last_poll.elapsed()
                    > Duration::from_millis(host.idle_limit_ms.load(Ordering::SeqCst))
        };
        // Quitting the app does not cut an approved login off mid-save: chela finishes it (the app waits a few seconds for it).
        let quit = (host.quitting)() && !approved;
        if quit || idle || winding_down.is_some_and(|t| Instant::now() >= t) {
            stop(child);
            // The end of what chela wrote, now that it is reaped: a `login_complete` may be in it.
            let _ = read(&mut pump);
            pump.flush();
            break Some(unsure());
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    session.finish(fallback)
}

/// SIGTERM to chela's process group (its own cleanup), a short grace, then SIGKILL, then a bounded reap. Only the group this run
/// created, and only while its leader is still unreaped (the pid is ours): the same rule as the other runs of this app.
#[cfg(unix)]
fn stop(mut child: std::process::Child) {
    let owned = |child: &mut std::process::Child| !matches!(peek_exit(child), Peek::Lost);
    if owned(&mut child) {
        if let Ok(pgid) = libc::pid_t::try_from(child.id())
            && pgid > 1
        {
            // SAFETY: plain syscall naming this run's own process group, whose leader is not yet reaped (checked above).
            unsafe {
                libc::kill(-pgid, libc::SIGTERM);
            }
        }
        let until = Instant::now() + Duration::from_millis(500);
        while Instant::now() < until {
            match peek_exit(&mut child) {
                Peek::Running => std::thread::sleep(Duration::from_millis(10)),
                Peek::Exited(_) | Peek::Lost => break,
            }
        }
        if owned(&mut child) {
            kill_group(&child);
            let _ = child.kill();
        }
    }
    reap_bounded(child);
}

/// App shutdown: every sign-in, now and later, stops its group. Does not wait (see [`wait`]).
pub(crate) fn shutdown() {
    SHUTDOWN.store(true, Ordering::SeqCst);
}

/// Waits (bounded) for running sign-ins to stop; the shutdown worker calls this, never the main thread.
pub(crate) fn wait() {
    wait_until_none(&ACTIVE, Duration::from_secs(3));
}

/// `true` when none was left, `false` when `limit` passed first.
fn wait_until_none(active: &AtomicUsize, limit: Duration) -> bool {
    let end = Instant::now() + limit;
    while active.load(Ordering::SeqCst) > 0 {
        if Instant::now() >= end {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

// ---- the command ---------------------------------------------------------------------------------------------------

fn gate(window: &WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().ok();
    if let Err(why) = picker::authorize(window.label(), url.as_ref(), picker::granted()) {
        crate::stop_log::warning(format!("chela-app: ai_login refused ({why:?})\n"));
        return Err(FAILED);
    }
    Ok(())
}

/// The command behind the sign-in dialog. The request arrives as plain JSON and is read only after the window is authorised;
/// serde's text (field names, values) is dropped, so a refusal is always the same fixed reply.
#[tauri::command]
pub(crate) async fn ai_login(
    window: WebviewWindow,
    request: serde_json::Value,
) -> Result<Reply, &'static str> {
    gate(&window)?;
    let Ok(request) = serde_json::from_value::<Request>(request) else {
        crate::stop_log::warning(log_line("request", "refused"));
        return Ok(Reply::Refused);
    };
    let action = request.action();
    let handle = window.app_handle().clone();
    let done = tauri::async_runtime::spawn_blocking(move || {
        let managed = crate::run::managed(&handle);
        let chela: Option<PathBuf> = managed
            .chela_path()
            .and_then(|p| chela_bridge::wire::resolve_chela(&p));
        let host = Host::live();
        let version =
            |path: &Path| crate::setup_cmd::version_output(path, crate::setup_cmd::VERSION_WAIT);
        let ctx = Ctx {
            registry: &REGISTRY,
            host: &host,
            chela: chela.as_deref(),
            version: &version,
        };
        handle_logged(&ctx, request)
    })
    .await;
    Ok(done.unwrap_or_else(|_| {
        crate::stop_log::warning(log_line(action, "failed"));
        Reply::Refused
    }))
}

#[cfg(test)]
mod tests;
