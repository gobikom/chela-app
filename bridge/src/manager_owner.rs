//! Management mailbox behind the mounted `/manage` route. The native owner never registers or invokes
//! consumer callbacks: cross-boundary operations are synchronous state changes.

use crate::admission::StartupFailures;
use crate::bots::Bot;
use crate::folder::TaskStart;
pub use crate::manager_receipt::Disposition;
use crate::models::{Catalog, ModelId};
use crate::preferences::{Language, Preferences, SafetyPreference, TextSize, Theme};
use crate::setup_check::SetupCheck;
use crate::wire::SandboxPreset;
use serde::{Deserialize, Deserializer, Serialize, de};
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};

/// A wire selector, not proof that the native registry admits the task.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct WireId(String);

impl From<u64> for WireId {
    fn from(value: u64) -> Self {
        Self(format!("{value:016x}"))
    }
}

impl WireId {
    pub fn value(&self) -> u64 {
        u64::from_str_radix(&self.0, 16).expect("validated wire id")
    }
}

impl<'de> Deserialize<'de> for WireId {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        let text = String::deserialize(input)?;
        if text.len() == 16
            && text
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        {
            return Ok(Self(text));
        }
        Err(de::Error::custom("invalid task selector"))
    }
}

/// An opaque revision token of one host value (the preference fields, or the bot list). The host
/// increments it under its saving lock on every change; the UI only compares tokens for equality
/// (#369). Fixed 16 lowercase hex digits on the wire. Never logged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Revision(u64);

impl From<u64> for Revision {
    fn from(value: u64) -> Self {
        Self(value)
    }
}

impl Revision {
    pub fn value(self) -> u64 {
        self.0
    }
}

impl Serialize for Revision {
    fn serialize<S: serde::Serializer>(&self, out: S) -> Result<S::Ok, S::Error> {
        out.serialize_str(&format!("{:016x}", self.0))
    }
}

impl<'de> Deserialize<'de> for Revision {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        let text = String::deserialize(input)?;
        if text.len() == 16
            && text
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            && let Ok(value) = u64::from_str_radix(&text, 16)
        {
            return Ok(Self(value));
        }
        Err(de::Error::custom("invalid revision"))
    }
}

/// A `/manage` command as the UI sent it: closed set, unknown fields refused, folder text
/// unchecked. The carrier turns it into a [`Command`] only after validation (plan PR7 D3).
#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum WireCommand {
    Create {
        request: WireId,
        #[serde(default)]
        folder: Option<String>,
        #[serde(default)]
        sandbox: Option<SandboxPreset>,
        #[serde(default)]
        confirm_full_access: Option<bool>,
        /// The person confirmed Allow all for this very task. Required with `sandbox:
        /// "allow-all"` and refused with any other level.
        #[serde(default)]
        confirm_allow_all: Option<bool>,
        /// The task is a bot's. A bot task is never started with Allow all.
        #[serde(default)]
        bot: Option<bool>,
        /// A model id; the carrier accepts it only if the snapshot's catalog offers it.
        #[serde(default)]
        model: Option<String>,
        /// `true`: `folder` is the untouched prefill of an imported or closed chat (Continue). The carrier then
        /// also requires it to be an ordinary folder ([`crate::folder::ordinary_in`]), else `folder_not_ordinary`
        /// and no task. Absent or `false`: the normal check only (an older page behaves as before).
        #[serde(default)]
        folder_from_chat: Option<bool>,
        /// "Ask before running commands" for this task. Absent: the host's saved choice, so an
        /// omitted field never turns asking off.
        #[serde(default)]
        ask_commands: Option<bool>,
        /// The history id of a kept chat to carry on in chela. The host alone knows chela's id and the folder;
        /// refused with `folder` or for a bot.
        #[serde(default)]
        continue_chat: Option<String>,
        #[serde(default)]
        attachment_draft: Option<String>,
    },
    Close {
        task: WireId,
    },
    /// Replace the host's remembered choices (plan item 3, D3). Every key is required and nullable
    /// (null = back to the default); the full set is always sent, so a retry is safe.
    Preferences {
        request: WireId,
        /// The revision of the snapshot this full write was built from (required, not nullable).
        base: Revision,
        #[serde(deserialize_with = "required")]
        language: Option<Language>,
        /// No Full access variant: `"danger-full-access"` fails here.
        #[serde(deserialize_with = "required")]
        sandbox: Option<SafetyPreference>,
        /// A model id; the carrier accepts it only if the snapshot's catalog offers it.
        #[serde(deserialize_with = "required")]
        model: Option<String>,
        #[serde(deserialize_with = "required")]
        theme: Option<Theme>,
        #[serde(deserialize_with = "required")]
        text_size: Option<TextSize>,
        #[serde(deserialize_with = "required")]
        notifications: Option<bool>,
        #[serde(deserialize_with = "required")]
        sidebar_collapsed: Option<bool>,
        /// Optional, unlike the keys above: absent (or null) keeps the saved value, so a page that
        /// does not offer the switch cannot turn it off.
        #[serde(default)]
        ask_commands: Option<bool>,
    },
    /// Replace the stored bot profiles (#356). The full list is always sent, so a retry is safe.
    /// Every entry is validated by the carrier; one bad entry refuses the whole command.
    Bots {
        request: WireId,
        /// The bots revision of the snapshot this full list was built from.
        base: Revision,
        bots: Vec<Bot>,
    },
}

/// A nullable key that must still be present: serde otherwise reads a missing `Option` as `None`.
fn required<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    Option::<T>::deserialize(input)
}

/// A validated command. It cannot be deserialized: a [`TaskStart`] folder only comes from
/// `folder::resolve`.
#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Create {
        request: WireId,
        start: Box<TaskStart>,
    },
    Close {
        task: WireId,
    },
    /// Checked against closed sets, the host's Safety gate and the snapshot's catalog. Only sent when
    /// the host shows `Snapshot::preferences`.
    Preferences {
        request: WireId,
        /// Applied only if it equals the host's current preferences revision.
        base: Revision,
        language: Option<Language>,
        sandbox: Option<SafetyPreference>,
        model: Option<ModelId>,
        theme: Option<Theme>,
        text_size: Option<TextSize>,
        notifications: Option<bool>,
        sidebar_collapsed: Option<bool>,
        /// `None`: keep the saved value.
        ask_commands: Option<bool>,
    },
    /// A validated list (at most `MAX_BOTS`, unique ids). Only sent when the host shows
    /// `Snapshot::bots`.
    Bots {
        request: WireId,
        /// Applied only if it equals the host's current bots revision.
        base: Revision,
        bots: Vec<Bot>,
    },
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Starting,
    Ready,
    Stopped,
    Closing,
    Unconfirmed,
    Failed,
    FailedUnconfirmed,
}

#[derive(Clone, Debug, Serialize)]
pub struct Task {
    pub task: WireId,
    pub request: Option<WireId>,
    pub phase: Phase,
}

/// Why an Allow all start failed, where chela's answer tells: a fixed code, never its text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AllowAllFailure {
    /// It refused the flag, or does not report enough to confirm that nothing limits the task.
    TooOld,
    /// Its own settings confine the task or pick another policy.
    Limited,
}

impl AllowAllFailure {
    /// From a start's fixed error text (and whatever teardown note follows it).
    pub fn of(error: &str) -> Option<Self> {
        use crate::wire::{ALLOW_ALL_NOT_APPLIED, ALLOW_ALL_REFUSED, ALLOW_ALL_UNCONFIRMED};
        if error.starts_with(ALLOW_ALL_NOT_APPLIED) {
            Some(Self::Limited)
        } else if error.starts_with(ALLOW_ALL_REFUSED) || error.starts_with(ALLOW_ALL_UNCONFIRMED) {
            Some(Self::TooOld)
        } else {
            None
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct AllowAllFailed {
    pub task: WireId,
    pub reason: AllowAllFailure,
}

/// Why chela would not carry a conversation on: a fixed code, never its text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ContinueFailure {
    /// It does not have this conversation for this folder.
    Unknown,
    /// Another chela has it open.
    InUse,
}

impl ContinueFailure {
    /// From a start's fixed error text (and whatever teardown note follows it).
    pub fn of(error: &str) -> Option<Self> {
        if error.starts_with(crate::wire::CONTINUE_UNKNOWN) {
            Some(Self::Unknown)
        } else if error.starts_with(crate::wire::CONTINUE_IN_USE) {
            Some(Self::InUse)
        } else {
            None
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct ContinueFailed {
    pub task: WireId,
    pub reason: ContinueFailure,
}

#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub tasks: Vec<Task>,
    pub failed: StartupFailures<WireId>,
    /// The latest Allow all starts that failed for a known reason (at most 2); empty otherwise.
    pub allow_all_failed: Vec<AllowAllFailed>,
    /// The latest continuing starts chela refused for a known reason (at most 2); empty otherwise.
    pub continue_failed: Vec<ContinueFailed>,
    /// Display forms of recently used work folders, most recent first (at most 5).
    pub recent_folders: Vec<String>,
    /// Whether a new task may choose its sandbox preset on this host.
    pub sandbox_choice: bool,
    /// The models a new task may choose, default first. Empty: no choice (CLI, legacy config).
    pub models: Catalog,
    /// The host's remembered choices. `None`: the host cannot save them (CLI, or a desktop app that
    /// does not support it yet), the key is left out of the frame and a `preferences` command is
    /// `invalid`. A `Some` model must be one of `models`.
    pub preferences: Option<Preferences>,
    /// Present exactly when `preferences` is. Opaque: the UI compares it for equality only (#369).
    pub preferences_revision: Option<Revision>,
    /// The stored bot profiles (#356). `None`: the host cannot save them; the `bots` key is
    /// left out of the frame (the UI reads absent as no bots) and a `bots` command is `invalid`.
    pub bots: Option<Vec<Bot>>,
    /// Present exactly when `bots` is. Opaque, equality only.
    pub bots_revision: Option<Revision>,
    /// Read-only desktop launch diagnostics. Absent on hosts that do not gather them.
    pub setup_check: Option<SetupCheck>,
    /// Whether "Ask before running commands" can be offered (the engine was asked). `None`: not
    /// known or not this kind of host; the key is left out and the UI shows no switch.
    pub ask_available: Option<bool>,
}

pub struct View {
    pub closed: bool,
    pub snapshot: Arc<Snapshot>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum LeaseError {
    Closed,
    Busy,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SubmitError {
    Closed,
    Busy,
    Expired,
    Exhausted,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Receipt {
    Idle,
    Pending { deadline: Instant },
    Ready(Disposition),
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Ticket(u64);

struct Pending {
    ticket: Ticket,
    deadline: Instant,
    result: Option<Disposition>,
}

struct State {
    closed: bool,
    leased: bool,
    last_ticket: u64,
    queued: Option<(Ticket, Command)>,
    dispatched: Option<Ticket>,
    pending: Option<Pending>,
    snapshot: Arc<Snapshot>,
}

type Shared = Arc<Mutex<State>>;

/// The sole, non-cloneable native owner. Dropping it closes intake immediately.
pub struct Owner(Shared);

/// Holds no lease; it can read closure even after the owner has gone.
pub struct Transport(Shared);

/// The only connected reader. Dropping it abandons its receipt without replay.
pub struct Lease(Shared);

/// One native dispatch reservation. Completion and reservation release are separate.
pub struct Dispatch {
    state: Shared,
    ticket: Ticket,
    command: Command,
}

pub fn channel(initial: Snapshot) -> (Owner, Transport) {
    let state = Arc::new(Mutex::new(State {
        closed: false,
        leased: false,
        last_ticket: 0,
        queued: None,
        dispatched: None,
        pending: None,
        snapshot: Arc::new(initial),
    }));
    (Owner(state.clone()), Transport(state))
}

impl State {
    fn view(&self) -> View {
        View {
            closed: self.closed,
            snapshot: self.snapshot.clone(),
        }
    }

    fn expire(&mut self, now: Instant) {
        if let Some(pending) = &mut self.pending
            && pending.result.is_none()
            && now >= pending.deadline
        {
            pending.result = Some(Disposition::Unknown);
            self.queued = None;
        }
    }

    fn fence(&mut self) {
        self.queued = None;
        if let Some(pending) = &mut self.pending {
            pending.result.get_or_insert(Disposition::Unknown);
        }
    }
}

impl Owner {
    /// Reads the catalog of the latest published snapshot: the one list of models a task may be
    /// switched to.
    pub(crate) fn offered(&self) -> crate::models::Offered {
        let state = self.0.clone();
        Arc::new(move |model| {
            state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .snapshot
                .models
                .get(model)
                .is_some()
        })
    }
}

impl Transport {
    pub fn view(&self) -> View {
        self.0.lock().unwrap().view()
    }

    pub fn connect(&self) -> Result<Lease, LeaseError> {
        let mut state = self.0.lock().unwrap();
        if state.closed {
            return Err(LeaseError::Closed);
        }
        if state.leased {
            return Err(LeaseError::Busy);
        }
        state.leased = true;
        Ok(Lease(self.0.clone()))
    }
}

impl Owner {
    /// A scheduling hint. The native callback must still claim at execution, via `run_next`.
    pub fn has_queued(&self) -> bool {
        let mut state = self.0.lock().unwrap();
        state.expire(Instant::now());
        !state.closed && state.dispatched.is_none() && state.queued.is_some()
    }

    /// Reads the queued intent without claiming it, so a host can prepare for it off the acting
    /// thread (the claim, with its lease and deadline checks, still happens in `run_next`).
    pub fn peek_queued<R>(&self, read: impl FnOnce(&Command) -> R) -> Option<R> {
        let mut state = self.0.lock().unwrap();
        state.expire(Instant::now());
        if state.closed || state.dispatched.is_some() {
            return None;
        }
        state.queued.as_ref().map(|(_, command)| read(command))
    }

    /// Low-level claim for callers that must hold the reservation across steps; prefer
    /// `run_next`. Call at the native dispatch boundary, not from a cancelable observation.
    pub fn try_dispatch(&self) -> Option<Dispatch> {
        let mut state = self.0.lock().unwrap();
        if state.closed || state.dispatched.is_some() {
            return None;
        }
        state.expire(Instant::now());
        let (ticket, command) = state.queued.take()?;
        state.dispatched = Some(ticket);
        Some(Dispatch {
            state: self.0.clone(),
            ticket,
            command,
        })
    }

    /// Claim, apply and complete the next intent on the calling thread, so the
    /// reservation is never held across a thread hop. `None`: nothing was
    /// claimed (no lease, cancelled, deadline passed, closed, or one already
    /// dispatched) and `apply` did not run. `Some(true)`: the disposition was
    /// delivered; `Some(false)`: the lease or deadline was gone first and the
    /// result is dropped (never replayed to a later lease).
    pub fn run_next(&self, apply: impl FnOnce(&Command) -> Disposition) -> Option<bool> {
        let dispatch = self.try_dispatch()?;
        let result = apply(dispatch.command());
        Some(dispatch.complete(result))
    }

    pub fn publish(&self, snapshot: Snapshot) -> bool {
        let mut state = self.0.lock().unwrap();
        if state.closed {
            return false;
        }
        state.snapshot = Arc::new(snapshot);
        true
    }

    pub fn close(&self) {
        let mut state = self.0.lock().unwrap();
        state.closed = true;
        state.fence();
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        self.close();
    }
}

impl Lease {
    pub fn submit(&mut self, command: Command, deadline: Instant) -> Result<(), SubmitError> {
        let mut state = self.0.lock().unwrap();
        if state.closed {
            return Err(SubmitError::Closed);
        }
        if state.pending.is_some() {
            return Err(SubmitError::Busy);
        }
        if Instant::now() >= deadline {
            return Err(SubmitError::Expired);
        }
        let id = state
            .last_ticket
            .checked_add(1)
            .ok_or(SubmitError::Exhausted)?;
        state.last_ticket = id;
        let ticket = Ticket(id);
        state.queued = Some((ticket, command));
        state.pending = Some(Pending {
            ticket,
            deadline,
            result: None,
        });
        Ok(())
    }

    /// Coherent snapshot, close and receipt read. Observing never consumes a result.
    pub fn observe(&self) -> (View, Receipt) {
        self.observe_at(None)
    }

    fn observe_at(&self, sample: Option<Instant>) -> (View, Receipt) {
        let mut state = self.0.lock().unwrap();
        state.expire(sample.unwrap_or_else(Instant::now));
        let receipt = match &state.pending {
            Some(pending) => match pending.result {
                Some(value) => Receipt::Ready(value),
                None => Receipt::Pending {
                    deadline: pending.deadline,
                },
            },
            None => Receipt::Idle,
        };
        (state.view(), receipt)
    }

    /// Consume only a terminal receipt, once, after selection has committed.
    pub fn take_result(&mut self) -> Option<Disposition> {
        let mut state = self.0.lock().unwrap();
        state.expire(Instant::now());
        let result = state.pending.as_ref()?.result?;
        state.pending = None;
        Some(result)
    }

    /// Abandon this lease's outstanding receipt, including an unconsumed result.
    pub fn cancel(&mut self) {
        let mut state = self.0.lock().unwrap();
        state.queued = None;
        state.pending = None;
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut state = self.0.lock().unwrap();
        state.queued = None;
        state.pending = None;
        state.leased = false;
    }
}

impl Dispatch {
    pub fn command(&self) -> &Command {
        &self.command
    }

    pub fn complete(&self, result: Disposition) -> bool {
        self.complete_at(result, None)
    }

    fn complete_at(&self, result: Disposition, sample: Option<Instant>) -> bool {
        let mut state = self.state.lock().unwrap();
        let Some(pending) = &mut state.pending else {
            return false;
        };
        if pending.ticket != self.ticket || pending.result.is_some() {
            return false;
        }
        // The time sample belongs to the serialized state change, not the caller.
        if sample.unwrap_or_else(Instant::now) >= pending.deadline {
            pending.result = Some(Disposition::Unknown);
            return false;
        }
        pending.result = Some(result);
        true
    }
}

impl Drop for Dispatch {
    fn drop(&mut self) {
        let mut state = self.state.lock().unwrap();
        if state.dispatched == Some(self.ticket) {
            state.dispatched = None;
            if let Some(pending) = &mut state.pending
                && pending.ticket == self.ticket
            {
                pending.result.get_or_insert(Disposition::Unknown);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    impl Lease {
        // Drive the real expiry path without waiting for the owner's wall clock.
        pub(crate) fn receipt_at(&self, sample: Instant) -> Receipt {
            self.observe_at(Some(sample)).1
        }
    }

    fn create(id: u64) -> Command {
        Command::Create {
            request: id.into(),
            start: Box::default(),
        }
    }

    fn wire_create(id: u64) -> WireCommand {
        WireCommand::Create {
            attachment_draft: None,
            continue_chat: None,
            request: id.into(),
            folder: None,
            sandbox: None,
            confirm_full_access: None,
            confirm_allow_all: None,
            bot: None,
            model: None,
            folder_from_chat: None,
            ask_commands: None,
        }
    }

    fn deadline() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    #[test]
    fn wire_selectors_and_commands_keep_the_existing_vocabulary() {
        for id in [0, u64::MAX] {
            let wire = serde_json::to_string(&WireId::from(id)).unwrap();
            let decode = |kind, field| {
                serde_json::from_str::<WireCommand>(&format!(
                    r#"{{"type":"{kind}","{field}":{wire}}}"#
                ))
            };
            assert_eq!(decode("create", "request").unwrap(), wire_create(id));
            assert_eq!(
                decode("close", "task").unwrap(),
                WireCommand::Close { task: id.into() }
            );
            assert_eq!(serde_json::from_str::<WireId>(&wire).unwrap().value(), id);
            assert!(decode("close", "request").is_err());
            assert!(decode("create", "task").is_err());
        }
        for malformed in [
            r#""FFFFFFFFFFFFFFFF""#,
            r#""0000""#,
            r#""00000000000000000""#,
        ] {
            assert!(serde_json::from_str::<WireId>(malformed).is_err());
        }
        assert!(
            serde_json::from_str::<WireCommand>(
                r#"{"type":"create","request":"0000000000000000","extra":0}"#
            )
            .is_err()
        );
    }

    #[test]
    fn create_options_are_optional_typed_and_closed() {
        let decode = |json: &str| serde_json::from_str::<WireCommand>(json);
        assert_eq!(
            decode(
                r#"{"type":"create","request":"0000000000000001","folder":"~/a","sandbox":"danger-full-access","confirm_full_access":true}"#
            )
            .unwrap(),
            WireCommand::Create {
                attachment_draft: None,
                continue_chat: None,
                request: 1.into(),
                folder: Some("~/a".into()),
                sandbox: Some(SandboxPreset::DangerFullAccess),
                confirm_full_access: Some(true),
                confirm_allow_all: None,
                bot: None,
                model: None,
                folder_from_chat: None, ask_commands: None, }
        );
        assert_eq!(
            decode(r#"{"type":"create","request":"0000000000000001","model":"glm-5.2"}"#).unwrap(),
            WireCommand::Create {
                attachment_draft: None,
                continue_chat: None,
                request: 1.into(),
                folder: None,
                sandbox: None,
                confirm_full_access: None,
                confirm_allow_all: None,
                bot: None,
                model: Some("glm-5.2".into()),
                folder_from_chat: None,
                ask_commands: None,
            }
        );
        for bad in [
            r#"{"type":"create","request":"0000000000000001","model":7}"#,
            r#"{"type":"create","request":"0000000000000001","model":["glm-5.2"]}"#,
            r#"{"type":"create","request":"0000000000000001","models":"glm-5.2"}"#,
            r#"{"type":"create","request":"0000000000000001","sandbox":"full"}"#,
            r#"{"type":"create","request":"0000000000000001","sandbox":"workspace_write"}"#,
            r#"{"type":"create","request":"0000000000000001","folder":7}"#,
            r#"{"type":"create","request":"0000000000000001","folder":["/a"]}"#,
            r#"{"type":"create","request":"0000000000000001","confirm_full_access":"yes"}"#,
            r#"{"type":"create","request":"0000000000000001","cwd":"/a"}"#,
            r#"{"type":"close","task":"0000000000000001","folder":"/a"}"#,
        ] {
            assert!(decode(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn preferences_keys_are_required_nullable_and_closed() {
        let decode = |json: &str| serde_json::from_str::<WireCommand>(json);
        let defaults = serde_json::json!({"type":"preferences","request":"0000000000000001","base":"0000000000000001",
            "language":null,"sandbox":null,"model":null,"theme":null,"text_size":null,"notifications":null,"sidebar_collapsed":null});
        assert_eq!(
            decode(&defaults.to_string()).unwrap(),
            WireCommand::Preferences {
                request: 1.into(),
                base: Revision::from(1),
                language: None,
                sandbox: None,
                model: None,
                theme: None,
                text_size: None,
                notifications: None,
                sidebar_collapsed: None,
                ask_commands: None,
            }
        );
        assert_eq!(
            decode(r#"{"type":"preferences","request":"0000000000000001","base":"0000000000000001","language":"en","sandbox":"workspace-write","model":"glm-5.2","theme":"light","text_size":"l","notifications":true,"sidebar_collapsed":true}"#)
                .unwrap(),
            WireCommand::Preferences {
                request: 1.into(),
                base: Revision::from(1),
                language: Some(Language::En),
                sandbox: Some(SafetyPreference::WorkspaceWrite),
                model: Some("glm-5.2".into()),
                theme: Some(Theme::Light),
                text_size: Some(TextSize::L),
                notifications: Some(true),
                sidebar_collapsed: Some(true),
                ask_commands: None,
            }
        );
        // The one optional key: absent keeps the saved value, a boolean sets it.
        for on in [true, false] {
            let mut with = defaults.clone();
            with["ask_commands"] = serde_json::json!(on);
            assert!(matches!(
                decode(&with.to_string()),
                Ok(WireCommand::Preferences { ask_commands: Some(value), .. }) if value == on
            ));
        }
        let mut off = defaults.clone();
        off["notifications"] = serde_json::json!(false);
        assert!(matches!(
            decode(&off.to_string()),
            Ok(WireCommand::Preferences {
                notifications: Some(false),
                ..
            })
        ));
        for key in [
            "request",
            "language",
            "sandbox",
            "model",
            "theme",
            "text_size",
            "notifications",
            "sidebar_collapsed",
        ] {
            let mut bad = defaults.clone();
            bad.as_object_mut().unwrap().remove(key);
            assert!(decode(&bad.to_string()).is_err(), "missing {key}");
        }
        for (key, value) in [
            ("sandbox", serde_json::json!("danger-full-access")),
            ("language", serde_json::json!("fr")),
            ("model", serde_json::json!(7)),
            ("notifications", serde_json::json!("yes")),
            ("notifications", serde_json::json!(1)),
            ("notifications", serde_json::json!({})),
            ("sidebar_collapsed", serde_json::json!("yes")),
            ("sidebar_collapsed", serde_json::json!(1)),
            ("sidebar_collapsed", serde_json::json!({})),
            ("ask_commands", serde_json::json!("yes")),
            ("ask_commands", serde_json::json!(1)),
            ("model_reset", serde_json::json!(false)),
            ("theme", serde_json::json!("Light")),
            ("theme", serde_json::json!({"light": null})),
            ("text_size", serde_json::json!("xl")),
            ("text_size", serde_json::json!({"l": null})),
        ] {
            let mut bad = defaults.clone();
            bad[key] = value;
            assert!(decode(&bad.to_string()).is_err(), "invalid {key}");
        }
    }

    #[test]
    fn one_lease_one_receipt_and_one_reservation_bound_the_queue() {
        let (owner, transport) = channel(Snapshot::default());
        let mut lease = transport.connect().unwrap();
        assert!(matches!(transport.connect(), Err(LeaseError::Busy)));
        let by = deadline();
        assert_eq!(lease.submit(create(1), by), Ok(()));
        assert_eq!(lease.submit(create(9), by), Err(SubmitError::Busy));
        assert_eq!(lease.observe().1, Receipt::Pending { deadline: by });
        assert_eq!(lease.take_result(), None);
        let first = owner.try_dispatch().unwrap();
        assert_eq!(first.command(), &create(1));
        assert_eq!(lease.submit(create(9), by), Err(SubmitError::Busy));
        assert!(first.complete(Disposition::Accepted));
        assert!(!first.complete(Disposition::Denied));
        assert_eq!(lease.submit(create(9), by), Err(SubmitError::Busy));
        assert_eq!(lease.take_result(), Some(Disposition::Accepted));
        assert_eq!(lease.take_result(), None);
        lease.submit(create(2), by).unwrap();
        assert!(
            owner.try_dispatch().is_none(),
            "completion must not release dispatch"
        );
        assert_eq!(lease.submit(create(9), by), Err(SubmitError::Busy));
        drop(first);
        assert_eq!(lease.observe().1, Receipt::Pending { deadline: by });
        let next = owner.try_dispatch().unwrap();
        assert_eq!(next.command(), &create(2));
        drop(next);
        assert_eq!(lease.take_result(), Some(Disposition::Unknown));
        assert_eq!(lease.observe().1, Receipt::Idle);
    }

    #[test]
    fn abandoned_lease_cannot_report_to_same_id_replacement() {
        let (owner, transport) = channel(Snapshot::default());
        let by = deadline();
        let mut lease = transport.connect().unwrap();
        lease.submit(create(7), by).unwrap();
        let old = owner.try_dispatch().unwrap();
        drop(lease);
        let mut replacement = transport.connect().unwrap();
        assert_eq!(replacement.observe().1, Receipt::Idle);
        replacement.submit(create(7), by).unwrap();
        assert!(
            !old.complete(Disposition::Accepted),
            "old dispatch must not claim same-ID successor"
        );
        assert!(owner.try_dispatch().is_none());
        drop(old);
        assert_eq!(replacement.observe().1, Receipt::Pending { deadline: by });
        let current = owner.try_dispatch().unwrap();
        assert_eq!(current.command(), &create(7));
        assert!(current.complete(Disposition::Duplicate));
        drop(replacement); // earned but not sent: never replay on reconnect
        assert_eq!(transport.connect().unwrap().observe().1, Receipt::Idle);
    }

    #[test]
    fn elapsed_queued_work_and_cancelled_work_never_dispatch() {
        let (owner, transport) = channel(Snapshot::default());
        let mut lease = transport.connect().unwrap();
        let by = deadline();
        assert_eq!(
            lease.submit(create(0), Instant::now()),
            Err(SubmitError::Expired)
        );
        lease.submit(create(1), by).unwrap();
        lease.cancel();
        assert!(owner.try_dispatch().is_none());
        assert_eq!(lease.observe().1, Receipt::Idle);
        lease.submit(create(2), by).unwrap();
        assert_eq!(
            lease.observe_at(Some(by)).1,
            Receipt::Ready(Disposition::Unknown)
        );
        assert!(owner.try_dispatch().is_none());
        assert_eq!(lease.take_result(), Some(Disposition::Unknown));
        lease.submit(create(3), by).unwrap();
        // Force elapsed state without depending on wall-clock scheduling.
        owner.0.lock().unwrap().pending.as_mut().unwrap().deadline = Instant::now();
        assert!(owner.try_dispatch().is_none());
        assert_eq!(lease.take_result(), Some(Disposition::Unknown));
        lease.submit(create(4), by).unwrap();
        drop(lease);
        assert!(owner.try_dispatch().is_none());
    }

    #[test]
    fn peek_reads_the_queued_intent_without_claiming_it() {
        let (owner, transport) = channel(Snapshot::default());
        assert_eq!(owner.peek_queued(|_| ()), None, "nothing queued");
        let mut lease = transport.connect().unwrap();
        lease.submit(create(4), deadline()).unwrap();
        assert_eq!(
            owner.peek_queued(|command| command == &create(4)),
            Some(true)
        );
        assert_eq!(
            owner.peek_queued(|_| ()),
            Some(()),
            "peeking claims nothing"
        );
        let mut ran = false;
        assert_eq!(
            owner.run_next(|_| {
                ran = true;
                Disposition::Accepted
            }),
            Some(true)
        );
        assert!(ran);
        assert_eq!(owner.peek_queued(|_| ()), None);
    }

    #[test]
    fn run_next_skips_disconnected_intent() {
        let (owner, transport) = channel(Snapshot::default());
        let mut lease = transport.connect().unwrap();
        lease.submit(create(1), deadline()).unwrap();
        drop(lease);
        let mut applied = false;
        assert_eq!(
            owner.run_next(|_| {
                applied = true;
                Disposition::Accepted
            }),
            None
        );
        assert!(!applied, "a disconnected intent must never start");
    }

    #[test]
    fn run_next_skips_expired_intent() {
        let (owner, transport) = channel(Snapshot::default());
        let mut lease = transport.connect().unwrap();
        lease.submit(create(2), deadline()).unwrap();
        // Force elapsed state without depending on wall-clock scheduling.
        owner.0.lock().unwrap().pending.as_mut().unwrap().deadline = Instant::now();
        let mut applied = false;
        assert_eq!(
            owner.run_next(|_| {
                applied = true;
                Disposition::Accepted
            }),
            None
        );
        assert!(!applied, "an expired intent must never start");
        assert_eq!(lease.take_result(), Some(Disposition::Unknown));
    }

    #[test]
    fn run_next_completion_after_disconnect_is_dropped() {
        let (owner, transport) = channel(Snapshot::default());
        let mut lease = Some(transport.connect().unwrap());
        lease
            .as_mut()
            .unwrap()
            .submit(create(3), deadline())
            .unwrap();
        let mut runs = 0;
        let outcome = owner.run_next(|command| {
            runs += 1;
            assert_eq!(command, &create(3));
            drop(lease.take()); // the lease disconnects during the apply
            Disposition::Accepted
        });
        assert_eq!(outcome, Some(false), "result for a gone lease is dropped");
        assert_eq!(runs, 1, "the action ran exactly once");
        let mut next = transport.connect().unwrap();
        assert_eq!(next.observe().1, Receipt::Idle, "no replay to a new lease");
        assert_eq!(next.take_result(), None);
        assert_eq!(
            owner.run_next(|_| unreachable!("nothing left to claim")),
            None
        );
    }

    #[test]
    fn run_next_delivers_live_intent_once() {
        let (owner, transport) = channel(Snapshot::default());
        let mut lease = transport.connect().unwrap();
        lease.submit(create(4), deadline()).unwrap();
        assert_eq!(owner.run_next(|_| Disposition::Accepted), Some(true));
        assert_eq!(owner.run_next(|_| unreachable!("already claimed")), None);
        assert_eq!(lease.take_result(), Some(Disposition::Accepted));
    }

    #[test]
    fn run_next_releases_the_reservation_and_drops_a_late_deadline() {
        let (owner, transport) = channel(Snapshot::default());
        let mut lease = transport.connect().unwrap();
        lease.submit(create(5), deadline()).unwrap();
        assert_eq!(owner.run_next(|_| Disposition::Accepted), Some(true));
        assert_eq!(lease.take_result(), Some(Disposition::Accepted));
        lease.submit(create(6), deadline()).unwrap();
        let outcome = owner.run_next(|_| {
            // The deadline passes while the action runs.
            owner.0.lock().unwrap().pending.as_mut().unwrap().deadline = Instant::now();
            Disposition::Accepted
        });
        assert_eq!(outcome, Some(false), "a late result is dropped");
        assert_eq!(lease.take_result(), Some(Disposition::Unknown));
        lease.submit(create(7), deadline()).unwrap();
        assert_eq!(owner.run_next(|_| Disposition::Duplicate), Some(true));
    }

    #[test]
    fn completion_cutoff_is_strict_and_earned_results_survive_owned_close() {
        for (delta, steps, accepted) in [(false, 1, true), (true, 0, false), (true, 1, false)] {
            let (owner, transport) = channel(Snapshot::default());
            let mut reader = transport.connect().unwrap();
            let by = deadline();
            let dt = Duration::from_nanos(steps);
            let reported = if delta { by + dt } else { by - dt };
            reader.submit(create(4), by).unwrap();
            let dispatch = owner.try_dispatch().unwrap();
            assert_eq!(
                dispatch.complete_at(Disposition::Accepted, Some(reported)),
                accepted
            );
            let expected = if accepted {
                Disposition::Accepted
            } else {
                Disposition::Unknown
            };
            assert_eq!(
                reader.observe_at(Some(by + Duration::from_secs(1))).1,
                Receipt::Ready(expected)
            );
            assert!(std::thread::spawn(move || drop(owner)).join().is_ok());
            assert!(reader.observe().0.closed);
            assert!(!dispatch.complete(Disposition::Denied));
            assert_eq!(reader.take_result(), Some(expected));
            assert_eq!(reader.take_result(), None);
            assert!(matches!(transport.connect(), Err(LeaseError::Closed)));
        }
    }

    #[test]
    fn close_fences_unearned_queued_and_dispatched_work_without_runtime() {
        for dispatched in [false, true] {
            let (owner, transport) = channel(Snapshot::default());
            let mut reader = transport.connect().unwrap();
            reader.submit(create(1), deadline()).unwrap();
            let work = if dispatched {
                owner.try_dispatch()
            } else {
                None
            };
            assert_eq!(work.is_some(), dispatched);
            owner.close();
            owner.close();
            assert!(transport.view().closed);
            let (view, receipt) = reader.observe();
            assert!(view.closed);
            assert_eq!(receipt, Receipt::Ready(Disposition::Unknown));
            assert!(owner.try_dispatch().is_none());
            assert!(!owner.publish(Snapshot::default()));
            assert_eq!(
                reader.submit(create(2), deadline()),
                Err(SubmitError::Closed)
            );
            if let Some(work) = work {
                assert!(!work.complete(Disposition::Accepted));
            }
            assert_eq!(reader.take_result(), Some(Disposition::Unknown));
        }
    }

    #[test]
    fn snapshot_replacement_keeps_owned_reads_and_one_latest_value() {
        let (owner, transport) = channel(Snapshot::default());
        let old = transport.view().snapshot;
        let reference = Arc::downgrade(&old);
        assert!(owner.publish(Snapshot {
            failed: StartupFailures::One(9.into()),
            ..Snapshot::default()
        }));
        let current = transport.view().snapshot;
        assert!(Arc::ptr_eq(&current, &transport.view().snapshot));
        assert_eq!(old.failed, StartupFailures::None);
        assert_eq!(current.failed, StartupFailures::One(9.into()));
        drop(old);
        assert!(reference.upgrade().is_none());
        drop(owner);
        assert!(transport.view().closed);
        assert!(Arc::ptr_eq(&current, &transport.view().snapshot));
    }

    #[test]
    fn runtime_shutdown_drops_reader_without_closing_native_intake() {
        let (owner, transport) = channel(Snapshot::default());
        let mut lease = transport.connect().unwrap();
        lease.submit(create(1), deadline()).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let (ready, wait) = tokio::sync::oneshot::channel();
        let reader = runtime.spawn(async move {
            let _lease = lease;
            ready.send(()).unwrap();
            std::future::pending::<()>().await;
        });
        runtime.block_on(wait).unwrap();
        drop(runtime);
        assert!(reader.is_finished());
        assert!(owner.try_dispatch().is_none());
        assert!(!transport.view().closed);
        let successor = transport.connect().unwrap();
        assert_eq!(successor.observe().1, Receipt::Idle);
        drop(owner);
        assert!(successor.observe().0.closed);
    }

    #[test]
    fn tickets_fail_closed_at_saturation_without_wrapping() {
        let (owner, transport) = channel(Snapshot::default());
        owner.0.lock().unwrap().last_ticket = u64::MAX - 1;
        let mut reader = transport.connect().unwrap();
        reader.submit(create(1), deadline()).unwrap();
        let last = owner.try_dispatch().unwrap();
        assert_eq!(last.ticket.0, u64::MAX);
        reader.cancel();
        assert_eq!(
            reader.submit(create(1), deadline()),
            Err(SubmitError::Exhausted)
        );
        assert_eq!(reader.observe().1, Receipt::Idle);
        drop(reader);
        drop(last);
        let mut successor = transport.connect().unwrap();
        assert_eq!(
            successor.submit(create(1), deadline()),
            Err(SubmitError::Exhausted)
        );
        assert!(owner.try_dispatch().is_none());
    }
}
