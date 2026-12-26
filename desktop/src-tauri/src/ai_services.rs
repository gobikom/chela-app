//! Settings › AI services (#469): API keys in a per-user file, live status, and Test.
//!
//! One command with a closed action set. The page sends a key once (`save`) and never gets it
//! back: a reply holds the provider and the last four characters only. See [`crate::keys`] for the
//! invariant. Status and Test run `chela auth status --json` and `chela --self-test` through
//! [`probe`]; their output is parsed or matched against fixed tokens and then dropped.
//!
//! Every failure is a fixed code from a closed set. The log gets `chela-app: ai_services <action>
//! <code>` and nothing else.
use crate::keys::{self, ApiKey, KeyError, KeyNotice, KeyProvider, SecretStore};
use crate::managed::ModelSave;
use crate::picker;
use chela_bridge::models::{self, Provider};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;
use tauri::{Manager, WebviewWindow};

mod live;
mod probe;

/// Fixed refusal text for a window or origin that may not call this command.
const FAILED: &str = "ai_services failed";
/// `auth status --json` must answer within this.
const STATUS_WAIT: Duration = Duration::from_secs(10);
/// chela's own self-test limit is 25 s plus startup.
const TEST_WAIT: Duration = Duration::from_secs(40);

/// The closed request. No `Debug` derive: `Save` holds a key, so `Debug` is written by hand.
#[derive(Deserialize, Clone, PartialEq, Eq)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    /// `wait`: when a Test is running, wait for it to end before the live check (the page asks
    /// once without, to show something at once, then once with).
    Status {
        #[serde(default)]
        wait: bool,
    },
    /// Whether this build manages keys. Runs no probe and takes no slot, so any part of the page may ask
    /// (an error card does); the page asks once per window and keeps the answer.
    Capability,
    Save {
        provider: KeyProvider,
        key: String,
    },
    Remove {
        provider: KeyProvider,
    },
    Test {
        model: String,
    },
    /// Turn one model on or off in the model menu (#486, #491). The host accepts only an id that
    /// passes `models::addable_id` for the provider. One id per request, so a repeat is harmless.
    Model {
        provider: AddProvider,
        model: String,
        on: bool,
    },
    /// The ids a card's Add a model can offer now (#491). OpenCode: the provider's live list when
    /// a key is set, else the bundled one. Claude Code: the bundled aliases.
    List {
        provider: AddProvider,
    },
}

impl std::fmt::Debug for Request {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Status { .. } => "Request::Status",
            Self::Capability => "Request::Capability",
            Self::Save { .. } => "Request::Save(****)",
            Self::Remove { .. } => "Request::Remove",
            Self::Test { .. } => "Request::Test",
            Self::Model { .. } => "Request::Model",
            Self::List { .. } => "Request::List",
        })
    }
}

impl Request {
    fn action(&self) -> &'static str {
        match self {
            Self::Status { .. } => "status",
            Self::Capability => "capability",
            Self::Save { .. } => "save",
            Self::Remove { .. } => "remove",
            Self::Test { .. } => "test",
            Self::Model { .. } => "model",
            Self::List { .. } => "list",
        }
    }
}

/// The providers whose card has Add a model (#491). A closed set: the page cannot name another.
/// The wire names match `models::Provider`'s (`opencode`, `claude_code`, `grok`, `chatgpt`).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AddProvider {
    Opencode,
    ClaudeCode,
    Grok,
    Chatgpt,
}

impl AddProvider {
    const ALL: [Self; 4] = [Self::Opencode, Self::ClaudeCode, Self::Grok, Self::Chatgpt];

    fn service(self) -> Provider {
        match self {
            Self::Opencode => Provider::Opencode,
            Self::ClaudeCode => Provider::ClaudeCode,
            Self::Grok => Provider::Grok,
            Self::Chatgpt => Provider::Chatgpt,
        }
    }
}

/// How one service is set up, from chela's `auth status --json` and the saved keys.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ServiceState {
    SignedIn,
    NeedsSignIn,
    KeySaved,
    /// A key is in the environment chela was started with, not saved by this app.
    SetOutside,
    NotSetUp,
    Unknown,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ServiceStatus {
    provider: Provider,
    state: ServiceState,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub(crate) struct SavedKey {
    provider: KeyProvider,
    last4: Option<String>,
}

/// The models a card can turn on (#486, #491): the provider's suggested list without the ids the
/// config already offers, and which ids are on. Only providers with an Add a model control appear.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub(crate) struct AddableModels {
    provider: AddProvider,
    /// The host's own answer: the service is ready now. OpenCode: a key is saved by the app or in
    /// its environment. Claude Code: always, it needs no key. It does not depend on the status
    /// probe, so a busy or failed probe leaves it correct.
    key_present: bool,
    addable: Vec<&'static str>,
    added: Vec<String>,
}

/// Why a model could not be turned on or off. Closed.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ModelProblem {
    NotOffered,
    /// The id fails `models::addable_id` (#491).
    InvalidId,
    Full,
    NotSaved,
    /// A legacy default turned model choice off.
    NotAvailable,
}

/// Where a model list came from. Closed; the page shows one fixed line for `Bundled`.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ListSource {
    /// The provider's current list, fetched by the host.
    Live,
    /// The app's own list: no key, no listing API, or the fetch failed.
    Bundled,
}

/// What a Test found. Fixed words; chela's own text is never passed on.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TestResult {
    Works,
    KeyRejected,
    NotSignedIn,
    Unreachable,
    CredentialUnreadable,
    ServiceError,
    ModelNotTestable,
    /// The model's service refused or failed the request after chela started.
    ServiceRejected,
    Timeout,
    NotRun,
}

impl TestResult {
    fn code(self) -> &'static str {
        match self {
            Self::Works => "works",
            Self::KeyRejected => "key_rejected",
            Self::NotSignedIn => "not_signed_in",
            Self::Unreachable => "unreachable",
            Self::CredentialUnreadable => "credential_unreadable",
            Self::ServiceError => "service_error",
            Self::ServiceRejected => "service_rejected",
            Self::ModelNotTestable => "model_not_testable",
            Self::Timeout => "timeout",
            Self::NotRun => "not_run",
        }
    }
}

/// The closed reply. Never carries a key, a path, chela's text or an error string.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub(crate) enum Reply {
    /// The answer to `Capability`: this build can store keys (the same value as `Status.keys`).
    Capability {
        keys: bool,
    },
    Status {
        /// This build can store keys (macOS). When `false` the page shows today's screen.
        keys: bool,
        /// This chela can report status and be tested (1.56.0 or later).
        checkable: bool,
        /// `services` comes from a status check that ran now. `false`: another probe held the
        /// slot for too long, so only saved keys are marked and the rest are `unknown`.
        live: bool,
        services: Vec<ServiceStatus>,
        saved: Vec<SavedKey>,
        /// The key file problem from this read, if any.
        problem: Option<KeyError>,
        /// A one-time fact about moving an earlier version's Keychain keys into the file, if any.
        notice: Option<KeyNotice>,
        /// The models each card can turn on; empty where there is no key store (#486).
        models: Vec<AddableModels>,
    },
    Saved {
        provider: KeyProvider,
        last4: Option<String>,
    },
    Removed {
        provider: KeyProvider,
    },
    /// What a Test found, and which key it was about: the provider and the last four of the key
    /// the app gave the child (`app_key: false`: none, the child used what its own environment or
    /// sign-in held). The page shows the result only while that is still the current key.
    Tested {
        result: TestResult,
        provider: Option<KeyProvider>,
        app_key: bool,
        last4: Option<String>,
    },
    Refused {
        reason: KeyError,
    },
    /// A model was turned on or off; `added` is every model turned on for the provider now.
    ModelSaved {
        provider: AddProvider,
        added: Vec<String>,
        /// The id is already in the menu through `config.json`: nothing was written. Left out when false.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        configured: bool,
    },
    ModelRefused {
        reason: ModelProblem,
    },
    /// The ids Add a model can offer for `provider`, without the ids the config already offers.
    /// Each passes `models::addable_id`.
    ModelList {
        provider: AddProvider,
        source: ListSource,
        models: Vec<String>,
    },
    Busy,
    Unavailable,
    Unsupported,
}

impl Reply {
    /// The fixed word logged for this reply.
    fn code(&self) -> &'static str {
        match self {
            Self::Capability { .. } => "capability",
            Self::Status { .. } => "status",
            Self::Saved { .. } => "saved",
            Self::Removed { .. } => "removed",
            Self::Tested { result, .. } => result.code(),
            Self::Refused { reason } => reason.code(),
            Self::ModelSaved { .. } => "model_saved",
            Self::ModelRefused { .. } => "model_refused",
            Self::ModelList { source, .. } => match source {
                ListSource::Live => "list_live",
                ListSource::Bundled => "list_bundled",
            },
            Self::Busy => "busy",
            Self::Unavailable => "unavailable",
            Self::Unsupported => "unsupported",
        }
    }
}

/// The log line for one request: the action and the outcome word, both fixed.
fn log_line(action: &'static str, code: &'static str) -> String {
    format!("chela-app: ai_services {action} {code}\n")
}

/// Who holds the probe slot.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Holder {
    Idle,
    /// A status read (`auth status`): short, and not a Test.
    Status,
    Test,
}

/// The one probe slot: a status read or a Test, one at a time. A Test never loses to a status read
/// (it waits for it, event-driven); only a real concurrent Test makes it busy.
pub(crate) struct ProbeSlot {
    holder: std::sync::Mutex<Holder>,
    freed: std::sync::Condvar,
    /// How many callers are waiting for it now (tests wait on this, never on time).
    waiting: std::sync::atomic::AtomicUsize,
}

impl ProbeSlot {
    pub(crate) const fn new() -> Self {
        ProbeSlot {
            holder: std::sync::Mutex::new(Holder::Idle),
            freed: std::sync::Condvar::new(),
            waiting: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    #[cfg(test)]
    pub(crate) fn waiting(&self) -> usize {
        self.waiting.load(std::sync::atomic::Ordering::Acquire)
    }

    fn test_holds(&self) -> bool {
        *self.lock() == Holder::Test
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Holder> {
        self.holder.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// A held probe slot; released (and waiters woken) on drop.
pub(crate) struct Slot<'a>(&'a ProbeSlot);

impl<'a> Slot<'a> {
    fn claim(slot: &'a ProbeSlot, holder: Holder) -> Option<Self> {
        let mut now = slot.lock();
        (*now == Holder::Idle).then(|| {
            *now = holder;
            Slot(slot)
        })
    }

    /// A Test's slot, at once: `None` while anything holds it.
    pub(crate) fn take(slot: &'a ProbeSlot) -> Option<Self> {
        Self::claim(slot, Holder::Test)
    }

    /// A status read's slot, at once: `None` while anything holds it.
    pub(crate) fn take_status(slot: &'a ProbeSlot) -> Option<Self> {
        Self::claim(slot, Holder::Status)
    }

    /// Waits until the slot is free (or, for a Test, until it is held by a Test), then takes it as
    /// `holder`. `None` after `limit`, when `cancel` stops it, or (`only_status`) when a Test holds it.
    fn wait_as(
        slot: &'a ProbeSlot,
        holder: Holder,
        only_status: bool,
        limit: Duration,
        cancel: &crate::connectors::run::Cancel,
    ) -> Option<Self> {
        let end = std::time::Instant::now() + limit;
        let mut now = slot.lock();
        slot.waiting
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        let out = loop {
            if *now == Holder::Idle {
                *now = holder;
                break Some(Slot(slot));
            }
            if only_status && *now == Holder::Test {
                break None;
            }
            let left = end.saturating_duration_since(std::time::Instant::now());
            if cancel.stopped() || left.is_zero() {
                break None;
            }
            // Woken by the release; the slice only lets a cancel be seen.
            now = slot
                .freed
                .wait_timeout(now, left.min(Duration::from_millis(250)))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        };
        slot.waiting
            .fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
        out
    }

    /// A status read waiting for a probe in flight (a Test or another read).
    pub(crate) fn wait(
        slot: &'a ProbeSlot,
        limit: Duration,
        cancel: &crate::connectors::run::Cancel,
    ) -> Option<Self> {
        Self::wait_as(slot, Holder::Status, false, limit, cancel)
    }

    /// A Test waiting for a status read in flight: a read is not a Test, so it never makes the Test
    /// busy. A Test that holds the slot still does (`None` at once).
    fn wait_for_status(
        slot: &'a ProbeSlot,
        limit: Duration,
        cancel: &crate::connectors::run::Cancel,
    ) -> Option<Self> {
        Self::wait_as(slot, Holder::Test, true, limit, cancel)
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        *self.0.lock() = Holder::Idle;
        self.0.freed.notify_all();
    }
}

static RUNNING: ProbeSlot = ProbeSlot::new();

/// Everything a request needs, so tests drive it with a fake chela, a memory store and short waits.
pub(crate) struct Ctx<'a> {
    /// This build offers keys (macOS). `false`: nothing is stored, probed or shown.
    pub keys_on: bool,
    /// What the Keychain move left (see `keys::notice`).
    pub notice: Option<KeyNotice>,
    pub store: &'a dyn SecretStore,
    pub slot: &'a ProbeSlot,
    /// The resolved chela; `None` when this session has none.
    pub chela: Option<&'a Path>,
    pub in_catalog: &'a dyn Fn(&str) -> bool,
    /// The models turned on from a card, and the config models (#486).
    pub added: &'a dyn Fn() -> Vec<String>,
    /// The key is set in the host's environment (#486). Saved keys come from the one key-file read
    /// of the status, so the page's `saved` and `key_present` always agree.
    pub env_key: &'a dyn Fn(KeyProvider) -> bool,
    /// Model choice is on (false when a legacy default turned it off).
    pub model_choice: &'a dyn Fn() -> bool,
    pub config_ids: &'a dyn Fn() -> Vec<String>,
    /// Turns one model on or off in the menu (#486).
    pub set_model: &'a dyn Fn(Provider, &str, bool) -> ModelSave,
    /// Fetches the provider's live list (#491). Called only for OpenCode with a key set; any
    /// failure is a bare `Err` and the bundled list is shown.
    pub list: &'a dyn Fn(AddProvider) -> Result<Vec<String>, ()>,
    /// How long a status request waits for a Test in flight before answering without a live check.
    pub slot_wait: Duration,
    pub status_wait: Duration,
    pub test_wait: Duration,
    pub version_wait: Duration,
    pub cancel: &'a crate::connectors::run::Cancel,
}

/// Runs one request. The key in a `Save` is cleared as soon as it is parsed.
pub(crate) fn handle(ctx: &Ctx<'_>, request: Request) -> Reply {
    match request {
        Request::Save { provider, mut key } => {
            let parsed = if key.len() > keys::REQUEST_MAX {
                Err(KeyError::Invalid)
            } else {
                ApiKey::parse(&key)
            };
            key.clear();
            save(ctx, provider, parsed)
        }
        Request::Remove { provider } => remove(ctx, provider),
        Request::Status { wait } => status(ctx, wait),
        Request::Capability => Reply::Capability { keys: ctx.keys_on },
        Request::Test { model } => test(ctx, &model),
        Request::Model {
            provider,
            model,
            on,
        } => set_model(ctx, provider, &model, on),
        Request::List { provider } => list(ctx, provider),
    }
}

/// The ids Add a model can offer (#491). Only OpenCode with a key set is fetched: the public list
/// is not asked for before the person has set the service up. Whatever comes back is checked again
/// against the one id rule, and ids the config already offers are left out.
fn list(ctx: &Ctx<'_>, provider: AddProvider) -> Reply {
    if !ctx.keys_on {
        return Reply::Unsupported;
    }
    if !(ctx.model_choice)() {
        return Reply::ModelRefused {
            reason: ModelProblem::NotAvailable,
        };
    }
    let service = provider.service();
    let has_key = provider == AddProvider::Opencode
        && (matches!(ctx.store.get(KeyProvider::Opencode), Ok(Some(_)))
            || (ctx.env_key)(KeyProvider::Opencode));
    let live = if has_key {
        (ctx.list)(provider).ok()
    } else {
        None
    };
    let (source, ids) = match live {
        Some(ids) => (ListSource::Live, ids),
        None => (
            ListSource::Bundled,
            models::suggested(service)
                .iter()
                .map(|id| (*id).to_owned())
                .collect(),
        ),
    };
    let config = (ctx.config_ids)();
    let mut models: Vec<String> = Vec::new();
    for id in ids {
        if models::addable_id(service, &id) && !config.contains(&id) && !models.contains(&id) {
            models.push(id);
        }
    }
    Reply::ModelList {
        provider,
        source,
        models,
    }
}

fn set_model(ctx: &Ctx<'_>, provider: AddProvider, model: &str, on: bool) -> Reply {
    if !ctx.keys_on {
        return Reply::Unsupported;
    }
    if model.len() > keys::REQUEST_MAX {
        return Reply::Refused {
            reason: KeyError::Invalid,
        };
    }
    // A legacy default turned model choice off: a fixed refusal, before anything else is looked at.
    if !(ctx.model_choice)() {
        return Reply::ModelRefused {
            reason: ModelProblem::NotAvailable,
        };
    }
    let service = provider.service();
    // The one id rule, in the host: nothing is written for an id that fails it (#491).
    if !models::addable_id(service, model) {
        return Reply::ModelRefused {
            reason: ModelProblem::InvalidId,
        };
    }
    match (ctx.set_model)(service, model, on) {
        ModelSave::Saved(added) => Reply::ModelSaved {
            provider,
            added: only_service(added, service),
            configured: false,
        },
        ModelSave::Configured(added) => Reply::ModelSaved {
            provider,
            added: only_service(added, service),
            configured: true,
        },
        ModelSave::NotOffered => Reply::ModelRefused {
            reason: ModelProblem::NotOffered,
        },
        ModelSave::Full => Reply::ModelRefused {
            reason: ModelProblem::Full,
        },
        ModelSave::NotSaved => Reply::ModelRefused {
            reason: ModelProblem::NotSaved,
        },
        ModelSave::Unavailable => Reply::ModelRefused {
            reason: ModelProblem::NotAvailable,
        },
    }
}

fn only_service(ids: Vec<String>, service: Provider) -> Vec<String> {
    ids.into_iter()
        .filter(|id| Provider::for_id(id) == service)
        .collect()
}

/// The cards' switches: each provider with an Add a model control, minus the ids the config
/// offers.
fn addable_models(ctx: &Ctx<'_>, snapshot: &keys::Snapshot) -> Vec<AddableModels> {
    // No menu to add to: no rows (the page shows nothing).
    if !(ctx.model_choice)() {
        return Vec::new();
    }
    let added = (ctx.added)();
    let config = (ctx.config_ids)();
    AddProvider::ALL
        .into_iter()
        .map(|provider| {
            let service = provider.service();
            let addable: Vec<&'static str> = models::suggested(service)
                .iter()
                .copied()
                .filter(|id| !config.iter().any(|known| known == id))
                .collect();
            let key_present = match provider {
                AddProvider::Opencode => {
                    snapshot.has(KeyProvider::Opencode) || (ctx.env_key)(KeyProvider::Opencode)
                }
                // No key exists for the subscription services: the host has no sign-in signal of its own
                // here, so the page gates Grok and ChatGPT on the status's signed-in state. Not a capability claim.
                AddProvider::ClaudeCode | AddProvider::Grok | AddProvider::Chatgpt => true,
            };
            // Always a row, even with nothing left to suggest: `added` and the key state still show.
            AddableModels {
                provider,
                key_present,
                added: added
                    .iter()
                    .filter(|id| Provider::for_id(id) == service)
                    .cloned()
                    .collect(),
                addable,
            }
        })
        .collect()
}

fn save(ctx: &Ctx<'_>, provider: KeyProvider, parsed: Result<ApiKey, KeyError>) -> Reply {
    let refused = |reason| Reply::Refused { reason };
    if !ctx.keys_on {
        return refused(KeyError::Unsupported);
    }
    let key = match parsed {
        Ok(key) => key,
        Err(reason) => return refused(reason),
    };
    // The file is replaced atomically, so a failed save leaves the old keys as they were.
    if let Err(reason) = ctx.store.set(provider, &key) {
        return refused(reason);
    }
    Reply::Saved {
        provider,
        last4: key.last4(),
    }
}

fn remove(ctx: &Ctx<'_>, provider: KeyProvider) -> Reply {
    if !ctx.keys_on {
        return Reply::Refused {
            reason: KeyError::Unsupported,
        };
    }
    // A missing key is success; on any other error the file still has the key.
    match ctx.store.delete(provider) {
        Ok(()) => Reply::Removed { provider },
        Err(reason) => Reply::Refused { reason },
    }
}

/// `chela --version` says it has `auth status --json` and `--self-test` with `CHELA_MODEL`.
fn checkable(chela: &Path, wait: Duration) -> bool {
    crate::setup_cmd::version_output(chela, wait)
        .as_deref()
        .and_then(crate::setup_cmd::parse_version)
        .is_some_and(chela_bridge::wire::supports_ai_services)
}

fn status(ctx: &Ctx<'_>, wait: bool) -> Reply {
    let keys_on = ctx.keys_on;
    // Everything the page shows about keys comes from this one read of the key file, taken after
    // the probe: `saved`, the masks and each service's `key_saved` agree with each other.
    let reply = |checkable, live, rows: Option<&[AuthRow]>| {
        let snapshot = if keys_on {
            keys::snapshot(ctx.store)
        } else {
            keys::Snapshot {
                saved: Vec::new(),
                problem: None,
            }
        };
        let services = if checkable {
            services(rows, &snapshot)
        } else {
            Vec::new()
        };
        // From the same key-file read as `saved`, so the two always agree (one read per status).
        let models = if keys_on {
            addable_models(ctx, &snapshot)
        } else {
            Vec::new()
        };
        Reply::Status {
            keys: keys_on,
            checkable,
            live,
            services,
            saved: snapshot
                .saved
                .into_iter()
                .map(|(provider, last4)| SavedKey { provider, last4 })
                .collect(),
            problem: snapshot.problem,
            notice: ctx.notice,
            models,
        }
    };
    // Off macOS nothing is offered, so nothing is run.
    let Some(chela) = ctx.chela.filter(|_| keys_on) else {
        return reply(false, true, None);
    };
    // What this chela can do never waits for a Test: it does not use the slot.
    if !checkable(chela, ctx.version_wait) {
        return reply(false, true, None);
    }
    // One probe at a time. With `wait` the live check waits for a Test in flight, then runs;
    // without it a busy slot is answered at once, from the key file alone.
    let slot = if wait {
        Slot::wait(ctx.slot, ctx.slot_wait, ctx.cancel)
    } else {
        Slot::take_status(ctx.slot)
    };
    let Some(slot) = slot else {
        return reply(true, false, None);
    };
    // No keys: `auth status` needs none (a saved key is reported from the key file), and a probe is not a task.
    let ran = probe::run(
        chela,
        &["auth", "status", "--json"],
        &[],
        ctx.status_wait,
        ctx.cancel,
    );
    drop(slot);
    let rows = match ran {
        probe::Ran::Exited {
            code: Some(0),
            stdout,
            ..
        } => parse_status(&stdout),
        _ => None,
    };
    reply(true, true, rows.as_deref())
}

/// One row of `chela auth status --json`.
#[derive(Deserialize)]
struct AuthRow {
    provider: String,
    signed_in: Option<bool>,
    source: String,
}

#[derive(Deserialize)]
struct AuthStatus {
    providers: Vec<AuthRow>,
}

fn parse_status(stdout: &[u8]) -> Option<Vec<AuthRow>> {
    serde_json::from_slice::<AuthStatus>(stdout)
        .ok()
        .map(|parsed| parsed.providers)
}

/// chela's label for a provider, as in `auth status --json`.
fn label(provider: Provider) -> Option<&'static str> {
    Some(match provider {
        Provider::Anthropic => "anthropic",
        Provider::Chatgpt => "codex",
        Provider::Grok => "grok",
        Provider::Openai => "openai",
        Provider::Deepseek => "deepseek",
        Provider::Zai => "zai",
        Provider::Opencode => "opencode",
        Provider::ClaudeCode => "claude_code",
    })
}

const LISTED: [Provider; 8] = [
    Provider::Anthropic,
    Provider::Chatgpt,
    Provider::Grok,
    Provider::Openai,
    Provider::Deepseek,
    Provider::Zai,
    Provider::Opencode,
    Provider::ClaudeCode,
];

fn key_provider(provider: Provider) -> Option<KeyProvider> {
    match provider {
        Provider::Anthropic => Some(KeyProvider::Anthropic),
        Provider::Openai => Some(KeyProvider::Openai),
        Provider::Deepseek => Some(KeyProvider::Deepseek),
        Provider::Opencode => Some(KeyProvider::Opencode),
        _ => None,
    }
}

/// The state per service. A saved key wins; then chela's report. `rows == None` (the probe failed
/// or answered something else) leaves every unsaved service `Unknown`. Claude Code has no key and no
/// OAuth file: only chela's own `claude_cli` answer (it ran `claude auth status`) is a state; a
/// missing, timed-out, unparsable or unknown answer, a `null`, or a row an older chela lacks stays
/// `Unknown` (#512).
fn services(rows: Option<&[AuthRow]>, snapshot: &keys::Snapshot) -> Vec<ServiceStatus> {
    LISTED
        .into_iter()
        .map(|provider| {
            let saved = key_provider(provider).is_some_and(|k| snapshot.has(k));
            let row = rows.and_then(|rows| {
                let want = label(provider)?;
                rows.iter().find(|r| r.provider == want)
            });
            let state = if saved {
                ServiceState::KeySaved
            } else {
                row.map_or(ServiceState::Unknown, |r| {
                    row_state(provider, r.signed_in, r.source.as_str())
                })
            };
            ServiceStatus { provider, state }
        })
        .collect()
}

/// One chela row as a state. Claude Code answers only with `claude_cli` (#512); every other
/// service never does, so a source from the other family is `Unknown`, not borrowed.
fn row_state(provider: Provider, signed_in: Option<bool>, source: &str) -> ServiceState {
    if provider == Provider::ClaudeCode {
        return match (signed_in, source) {
            (Some(true), "claude_cli") => ServiceState::SignedIn,
            (Some(false), "claude_cli") => ServiceState::NeedsSignIn,
            _ => ServiceState::Unknown,
        };
    }
    match (signed_in, source) {
        (Some(true), "oauth" | "device_auth") => ServiceState::SignedIn,
        (Some(true), "env") => ServiceState::SetOutside,
        (Some(false), "oauth_expired" | "device_auth_expired") => ServiceState::NeedsSignIn,
        (Some(false), "none") => ServiceState::NotSetUp,
        _ => ServiceState::Unknown,
    }
}

fn test(ctx: &Ctx<'_>, model: &str) -> Reply {
    let refused = Reply::Refused {
        reason: KeyError::Invalid,
    };
    // Claude Code ids are refused first (chela's self-test cannot run them). Only a model that is in
    // the menu can be tested: the page tests from a model's own row, never an id not yet added.
    if model.len() > keys::REQUEST_MAX
        || Provider::for_id(model) == Provider::ClaudeCode
        || !(ctx.in_catalog)(model)
    {
        return refused;
    }
    let Some(chela) = ctx.chela else {
        return Reply::Unavailable;
    };
    if !cfg!(unix) || !ctx.keys_on {
        return Reply::Unsupported;
    }
    // A status read in flight never makes a Test busy: the Test waits for it (a read ends within the
    // status bound) and then runs. Only another Test is "busy"; a read that outlasts its bound
    // (or a cancel) is the fixed "couldn't start", never a false "still running".
    let _slot = match Slot::take(ctx.slot) {
        Some(slot) => slot,
        None => match Slot::wait_for_status(ctx.slot, ctx.status_wait, ctx.cancel) {
            Some(slot) => slot,
            None if ctx.slot.test_holds() => return Reply::Busy,
            None => return Reply::Unavailable,
        },
    };
    if !checkable(chela, ctx.version_wait) {
        return Reply::Unsupported;
    }
    // Only this model's own provider key (a Grok or ChatGPT test gets none), read from the key file
    // now: a deleted or unreadable item gives the child no key. The result says which key it was.
    let provider = KeyProvider::of_model(model);
    let key = match provider.map(|p| ctx.store.get(p)).transpose() {
        Ok(key) => key.flatten(),
        Err(reason) => return Reply::Refused { reason },
    };
    let last4 = key.as_ref().and_then(ApiKey::last4);
    let app_key = key.is_some();
    let mut env: Vec<(&'static str, String)> = provider
        .zip(key.as_ref())
        .map(|(p, k)| (p.env(), k.expose().to_owned()))
        .into_iter()
        .collect();
    env.push(("CHELA_MODEL", model.to_owned()));
    let ran = probe::run(chela, &["--self-test"], &env, ctx.test_wait, ctx.cancel);
    // `env` and `key` held the key: gone before anything is classified or returned.
    drop(env);
    drop(key);
    Reply::Tested {
        result: classify(&ran, app_key, model),
        provider,
        app_key,
        last4,
    }
}

/// Whether the output has a complete line (ends in a newline) that is chela's retry notice for exactly this model,
/// `[chela] auth failed on <model> (...)`, carrying the invalid-credential response it saw (`401 Unauthorized`).
/// Only these fixed parts are matched; the rest of the line is never read.
fn auth_rejected_line(stderr: &[u8], model: &str) -> bool {
    let head = format!("[chela] auth failed on {model} ");
    stderr.split_inclusive(|b| *b == b'\n').any(|line| {
        line.ends_with(b"\n")
            && line.starts_with(head.as_bytes())
            && line.windows(16).any(|w| w == b"401 Unauthorized")
    })
}

/// Maps a self-test run to a fixed result. Only fixed tokens are matched; the text is then dropped.
fn classify(ran: &probe::Ran, own_key: bool, model: &str) -> TestResult {
    // The provider rejected the credential. A run that only ends in a timeout is read as that rejection
    // only when chela had already printed its retry notice for this model with the 401 (gobikom/chela#383).
    let rejected = || {
        if own_key {
            TestResult::KeyRejected
        } else {
            TestResult::NotSignedIn
        }
    };
    let (code, stdout, stderr) = match ran {
        probe::Ran::Exited {
            code,
            stdout,
            stderr,
        } => (*code, stdout, stderr),
        probe::Ran::TimedOut { stderr } => {
            return if auth_rejected_line(stderr, model) {
                rejected()
            } else {
                TestResult::Timeout
            };
        }
        probe::Ran::NotRun => return TestResult::NotRun,
    };
    if code == Some(0) {
        return TestResult::Works;
    }
    let seen = |needle: &[u8]| {
        [stderr, stdout]
            .into_iter()
            .any(|text| text.windows(needle.len()).any(|w| w == needle))
    };
    if code != Some(1) {
        return TestResult::ServiceError;
    }
    // chela 1.56.0 `self_test.rs` prints `self-test: FAIL <check>: <detail>`. The checks the host can
    // tell apart: `startup` with a `provider unavailable (<code>)` detail (the credential was not
    // usable), `echo task` with `echo task failed:` (the request was sent and failed, such as an
    // HTTP rejection), and `self-test` with `timed out after` (chela's own 25 s limit, which exits
    // 1 before the host's wait). Everything else is the generic result until chela reports a
    // structured result (gobikom/chela#383).
    if seen(b"agent/ models are not supported") {
        TestResult::ModelNotTestable
    } else if seen(b"provider unavailable (provider_auth)") {
        rejected()
    } else if seen(b"provider unavailable (provider_unreachable)") {
        TestResult::Unreachable
    } else if seen(b"provider unavailable (credential_unreadable)") {
        TestResult::CredentialUnreadable
    } else if seen(b"FAIL self-test: timed out after") {
        // chela retries a rejected credential past its own 25 s limit (gobikom/chela#383).
        if auth_rejected_line(stderr, model) {
            rejected()
        } else {
            TestResult::Timeout
        }
    } else if seen(b"FAIL echo task: echo task failed:") {
        TestResult::ServiceRejected
    } else {
        TestResult::ServiceError
    }
}

fn gate(window: &WebviewWindow) -> Result<(), &'static str> {
    let url = window.url().ok();
    if let Err(why) = picker::authorize(window.label(), url.as_ref(), picker::granted()) {
        crate::stop_log::warning(format!("chela-app: ai_services refused ({why:?})\n"));
        return Err(FAILED);
    }
    Ok(())
}

/// Reads the page's request. A fixed refusal for anything that is not one: serde's text (field
/// names, values) is dropped here and never reaches the reply or the log.
fn decode(value: serde_json::Value) -> Result<Request, Reply> {
    serde_json::from_value::<Request>(value).map_err(|_| Reply::Refused {
        reason: KeyError::Invalid,
    })
}

/// The command behind Settings › AI services. The page sends a closed request and gets a closed
/// reply. The request arrives as plain JSON and is read only after the window is authorised, so a
/// malformed one from an unauthorised page gets the same fixed refusal as any other call.
#[tauri::command]
pub(crate) async fn ai_services(
    window: WebviewWindow,
    request: serde_json::Value,
) -> Result<Reply, &'static str> {
    gate(&window)?;
    let request = match decode(request) {
        Ok(request) => request,
        Err(reply) => {
            crate::stop_log::warning(log_line("request", reply.code()));
            return Ok(reply);
        }
    };
    let action = request.action();
    let handle = window.app_handle().clone();
    let done = tauri::async_runtime::spawn_blocking(move || {
        let managed = crate::run::managed(&handle);
        let chela = managed
            .chela_path()
            .and_then(|p| chela_bridge::wire::resolve_chela(&p));
        let store = keys::default_store();
        let in_catalog = |id: &str| managed.catalog_has(id);
        let added = || managed.added_models();
        let env_key = keys::env_present;
        let model_choice = || managed.model_choice_on();
        let config_ids = || managed.config_models();
        let set_model = |provider: Provider, id: &str, on: bool| {
            managed.set_added_model(provider, id, on, &keys::key_present)
        };
        let list = |provider: AddProvider| match provider {
            AddProvider::Opencode => live::base_url()
                .and_then(|base| live::list_cached(&base, || live::key_usable(store.as_ref()))),
            AddProvider::ClaudeCode | AddProvider::Grok | AddProvider::Chatgpt => Err(()),
        };
        let ctx = Ctx {
            keys_on: keys::supported(),
            notice: keys::notice(),
            store: store.as_ref(),
            slot: &RUNNING,
            chela: chela.as_deref(),
            in_catalog: &in_catalog,
            added: &added,
            env_key: &env_key,
            model_choice: &model_choice,
            config_ids: &config_ids,
            set_model: &set_model,
            list: &list,
            slot_wait: TEST_WAIT + STATUS_WAIT,
            status_wait: STATUS_WAIT,
            test_wait: TEST_WAIT,
            version_wait: crate::setup_cmd::VERSION_WAIT,
            cancel: &crate::connectors::run::Cancel::default(),
        };
        let reply = handle_logged(&ctx, request);
        // A key saved or removed changes which added models the menu offers; an added or removed
        // model changes the menu itself. Publish so the open chat windows see it (#486).
        let changed = match reply {
            Reply::Saved { .. } | Reply::Removed { .. } => {
                managed.refresh_catalog(&keys::key_present)
            }
            Reply::ModelSaved { configured, .. } => !configured,
            _ => false,
        };
        if changed {
            managed.publish(crate::run::life(&handle));
        }
        reply
    })
    .await;
    Ok(done.unwrap_or_else(|_| {
        crate::stop_log::warning(log_line(action, "failed"));
        Reply::Refused {
            reason: KeyError::StoreFailed,
        }
    }))
}

/// [`handle`], then the one fixed log line.
fn handle_logged(ctx: &Ctx<'_>, request: Request) -> Reply {
    let action = request.action();
    let reply = handle(ctx, request);
    crate::stop_log::warning(log_line(action, reply.code()));
    reply
}

/// App shutdown: stops any probe in flight and every later one, and waits (bounded) until each has
/// signalled and reaped its group.
pub(crate) fn shutdown() {
    probe::shutdown();
    probe::wait_idle(Duration::from_secs(3));
}

#[cfg(test)]
mod tests;
