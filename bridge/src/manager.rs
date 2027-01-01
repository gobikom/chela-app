//! Desktop management carrier: the authenticated `/manage` WebSocket route. `app::TaskServer::bind`
//! mounts it on the shared listener. It never feeds child controller input.

#[cfg(test)]
pub(crate) mod tests;
use crate::journal::Continuation;
pub use crate::manager_owner::{
    AllowAllFailed, AllowAllFailure, Command, ContinueFailed, Disposition, Owner, Phase, Revision,
    Snapshot, Task, WireCommand, WireId,
};
use crate::{
    admission::StartupFailures,
    auth::Guard,
    bots::{self, Bot},
    folder::{self, AskCommands, FolderError, TaskStart, WorkFolder},
    manager_owner::{self, Lease, LeaseError, Receipt, SubmitError, Transport},
    models::{self, Catalog, MAX_MODELS, ModelId, Provider},
    preferences::{Language, Preferences, SafetyPreference, TextSize, Theme},
    setup_check::SetupCheck,
    wire::{DEFAULT_SANDBOX, SANDBOX_CHOICE, SandboxPreset},
};
use axum::{
    Router,
    extract::{
        State,
        ws::{Message, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{FutureExt, Sink, SinkExt, Stream, StreamExt};
use serde::Serialize;
use std::{
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::time::{self, MissedTickBehavior};

// A create carries a folder of up to `folder::MAX_FOLDER` bytes, which JSON escaping can
// double; a `bots` command carries up to `bots::MAX_BOTS` of them (~2.5 KiB each); everything else
// in a command is short and fixed.
const MAX_MESSAGE: usize = 20480;
// Tungstenite refuses a frame larger than this, so the snapshot budget below must fit it.
// Worst case: 32 tasks, 5 recent folders of `folder::MAX_FOLDER` bytes (escaping can double
// them), `MAX_MODELS` ids of `models::MAX_MODEL_BYTES` (their charset needs no escaping) and the
// preferences object with one more such id, and `bots::MAX_BOTS` bots with a maximal folder.
const MAX_WRITE_BUFFER: usize = 32768;
// Each task has two fixed-width IDs and a fixed phase. The native admission
// limit is smaller; this is the carrier's independent encoding budget.
const MAX_SNAPSHOT_TASKS: usize = 32;
/// Every `rejected` reason the carrier sends. Closed set, mirrored by the UI
/// (`REJECTED_REASONS` in ui/src/bridge/management.ts) through a shared fixture.
pub const REJECTED_REASONS: [&str; 12] = [
    "invalid",
    "busy",
    FolderError::Missing.as_code(),
    FolderError::NotAFolder.as_code(),
    FolderError::NotAllowed.as_code(),
    FolderError::Unavailable.as_code(),
    FolderError::Busy.as_code(),
    FolderError::Shared.as_code(),
    FolderError::NotOrdinary.as_code(),
    "sandbox_unavailable",
    "confirm_required",
    MODEL_NOT_OFFERED,
];
/// A syntactically valid `model` that the live snapshot's catalog does not offer.
const MODEL_NOT_OFFERED: &str = "model_not_offered";
/// At most this many recent folders, each at most `folder::MAX_FOLDER` bytes, cross.
pub const MAX_RECENT_FOLDERS: usize = 5;
const RECEIPT_WAIT: Duration = Duration::from_secs(2);
const WRITE_WAIT: Duration = Duration::from_secs(2);
const OBSERVE_EVERY: Duration = Duration::from_millis(20);
const OWNER_CLOSED: &str = "owner_closed";

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Create,
    Close,
    Preferences,
    Bots,
}

struct Pending {
    operation: Operation,
    id: WireId,
    deadline: Instant,
}

impl Pending {
    fn new(command: &Command, deadline: Instant) -> Self {
        let (operation, id) = match command {
            Command::Create { request, .. } => (Operation::Create, request),
            Command::Close { task } => (Operation::Close, task),
            Command::Preferences { request, .. } => (Operation::Preferences, request),
            Command::Bots { request, .. } => (Operation::Bots, request),
        };
        Self {
            operation,
            id: id.clone(),
            deadline,
        }
    }

    fn event(&self, disposition: Disposition) -> Event<'_> {
        Event::Result {
            operation: self.operation,
            id: &self.id,
            disposition: match disposition {
                Disposition::Accepted => "accepted",
                Disposition::Duplicate => "duplicate",
                Disposition::Denied => "denied",
                Disposition::Stale => "stale",
                Disposition::Unknown => "unknown",
            },
        }
    }
}

#[derive(Serialize)]
#[serde(untagged)]
enum FailureIds<'a> {
    One(&'a WireId),
    Two(&'a [WireId; 2]),
}

#[derive(Serialize)]
struct ModelEntry<'a> {
    id: &'a str,
    provider: Provider,
    #[serde(skip_serializing_if = "Option::is_none")]
    pictures: Option<bool>,
}

/// The snapshot's `preferences` object. The model is one of the snapshot's `models`.
#[derive(Serialize)]
struct PreferencesEntry<'a> {
    language: Option<Language>,
    sandbox: Option<SafetyPreference>,
    model: Option<&'a str>,
    theme: Option<Theme>,
    text_size: Option<TextSize>,
    notifications: Option<bool>,
    sidebar_collapsed: Option<bool>,
    /// Left out until the user has used the switch, so older frames are unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    ask_commands: Option<bool>,
    model_reset: bool,
    first_run: bool,
}

impl<'a> From<&'a Preferences> for PreferencesEntry<'a> {
    fn from(value: &'a Preferences) -> Self {
        Self {
            language: value.language,
            sandbox: value.sandbox,
            model: value.model.as_ref().map(ModelId::as_str),
            theme: value.theme,
            text_size: value.text_size,
            notifications: value.notifications,
            sidebar_collapsed: value.sidebar_collapsed,
            ask_commands: value.ask_commands,
            model_reset: value.model_reset,
            first_run: value.first_run,
        }
    }
}

/// The snapshot's preferences as the UI may see them. The UI refuses a remembered model it is
/// not offered, so such a model is shown as the default with `model_reset` set (plan D4), and a
/// Safety choice is never shown where it cannot be saved (`sandbox_unavailable`). The dropped id
/// is never logged (#21).
fn project_preferences<'a>(
    preferences: &'a Preferences,
    catalog: &Catalog,
    sandbox_choice: bool,
) -> PreferencesEntry<'a> {
    let mut entry = PreferencesEntry::from(preferences);
    if entry
        .model
        .is_some_and(|model| catalog.get(model).is_none())
    {
        tracing::warn!("management snapshot preferences model not offered: shown as the default");
        entry.model = None;
        entry.model_reset = true;
    }
    if !sandbox_choice {
        entry.sandbox = None;
    }
    entry
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Event<'a> {
    Snapshot {
        tasks: &'a [Task],
        #[serde(skip_serializing_if = "Option::is_none")]
        failed: Option<FailureIds<'a>>,
        #[serde(skip_serializing_if = "<[AllowAllFailed]>::is_empty")]
        allow_all_failed: &'a [AllowAllFailed],
        #[serde(skip_serializing_if = "<[ContinueFailed]>::is_empty")]
        continue_failed: &'a [ContinueFailed],
        recent_folders: &'a [String],
        sandbox_choice: bool,
        models: Vec<ModelEntry<'a>>,
        /// `None` (null) exactly when `models` is empty.
        default_model: Option<&'a str>,
        /// Absent when the host cannot save choices, so such a host's frame is unchanged.
        #[serde(skip_serializing_if = "Option::is_none")]
        preferences: Option<PreferencesEntry<'a>>,
        /// Opaque token of the preference fields; present exactly when `preferences` is.
        #[serde(skip_serializing_if = "Option::is_none")]
        preferences_revision: Option<Revision>,
        /// Absent when the host cannot save bots (the UI reads absent as no bots), so such a
        /// host's frame is unchanged.
        #[serde(skip_serializing_if = "Option::is_none")]
        bots: Option<&'a [Bot]>,
        /// Opaque token of the bot list; present exactly when `bots` is.
        #[serde(skip_serializing_if = "Option::is_none")]
        bots_revision: Option<Revision>,
        #[serde(skip_serializing_if = "Option::is_none")]
        setup_check: Option<&'a SetupCheck>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ask_available: Option<bool>,
    },
    Rejected {
        reason: &'static str,
    },
    Result {
        operation: Operation,
        id: &'a WireId,
        disposition: &'static str,
    },
}

struct Manager {
    guard: Arc<Guard>,
    transport: Transport,
    checks: Checks,
}

/// How the carrier validates a create's start options. Production is [`Checks::HOST`];
/// tests swap the folder check, its timeout and the host gate.
#[derive(Clone, Copy)]
pub(crate) struct Checks {
    pub(crate) resolve: fn(&str) -> Result<WorkFolder, FolderError>,
    /// The check of a folder that came from a chat (`folder_from_chat`): `resolve` and the ordinary-folder rule in one step.
    pub(crate) resolve_ordinary: fn(&str) -> Result<WorkFolder, FolderError>,
    pub(crate) timeout: Duration,
    pub(crate) sandbox_choice: bool,
}

impl Checks {
    pub(crate) const HOST: Self = Self {
        resolve: folder::resolve,
        resolve_ordinary: folder::resolve_ordinary,
        timeout: folder::CHECK_TIMEOUT,
        sandbox_choice: SANDBOX_CHOICE,
    };
}

/// A create whose folder is still being checked off the carrier's task.
struct Checking {
    request: WireId,
    sandbox: Option<SandboxPreset>,
    model: Option<ModelId>,
    ask: AskCommands,
    bot: bool,
    continuing: Option<Continuation>,
    attachment_draft: Option<String>,
    check: Pin<Box<dyn Future<Output = Result<WorkFolder, FolderError>> + Send>>,
}

enum Checked {
    Ready(Command),
    Folder {
        request: WireId,
        raw: String,
        from_chat: bool,
        sandbox: Option<SandboxPreset>,
        model: Option<ModelId>,
        ask: AskCommands,
        bot: bool,
        continuing: Option<Continuation>,
        attachment_draft: Option<String>,
    },
}

/// A chosen model must pass the id syntax (else `invalid`) and be offered by `catalog`, the
/// list the UI was shown (else `model_not_offered`). The refused id is never logged (#21).
fn resolve_model(raw: Option<String>, catalog: &Catalog) -> Result<Option<ModelId>, &'static str> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    models::check(&raw).map_err(|_| "invalid")?;
    catalog
        .get(&raw)
        .cloned()
        .map(Some)
        .ok_or(MODEL_NOT_OFFERED)
}

/// The synchronous rules of a command. A missing `sandbox` means `DEFAULT_SANDBOX`, a missing
/// `folder` the launch folder and a missing `model` the launch model, so an omitted field never
/// widens access or picks another model.
fn check(
    command: WireCommand,
    sandbox_choice: bool,
    snapshot: &Snapshot,
) -> Result<Checked, &'static str> {
    let catalog = &snapshot.models;
    let (
        request,
        folder,
        sandbox,
        confirm,
        (confirm_all, bot),
        model,
        from_chat,
        ask,
        chat,
        attachment_draft,
    ) = match command {
        WireCommand::Close { task } => return Ok(Checked::Ready(Command::Close { task })),
        WireCommand::Preferences {
            request,
            base,
            language,
            sandbox,
            model,
            theme,
            text_size,
            notifications,
            sidebar_collapsed,
            ask_commands,
        } => {
            // A host that shows no preferences cannot save them.
            if snapshot.preferences.is_none() || snapshot.preferences_revision.is_none() {
                return Err("invalid");
            }
            if sandbox.is_some() && !sandbox_choice {
                return Err("sandbox_unavailable");
            }
            let model = resolve_model(model, catalog)?;
            // No early `stale` here: the carrier's snapshot can be older than the host's state, so
            // the host is the single authority on `base` (#369).
            return Ok(Checked::Ready(Command::Preferences {
                request,
                base,
                language,
                sandbox,
                model,
                theme,
                text_size,
                notifications,
                sidebar_collapsed,
                ask_commands,
            }));
        }
        WireCommand::Bots {
            request,
            base,
            bots,
        } => {
            // A host that shows no bots cannot save them; a bad entry refuses the whole list.
            if snapshot.bots.is_none() || snapshot.bots_revision.is_none() || !bots::list_ok(&bots)
            {
                return Err("invalid");
            }
            return Ok(Checked::Ready(Command::Bots {
                request,
                base,
                bots,
            }));
        }
        WireCommand::Create {
            request,
            folder,
            sandbox,
            confirm_full_access,
            confirm_allow_all,
            bot,
            model,
            folder_from_chat,
            ask_commands,
            continue_chat,
            attachment_draft,
        } => (
            request,
            folder,
            sandbox,
            confirm_full_access,
            (confirm_allow_all, bot == Some(true)),
            model,
            folder_from_chat == Some(true),
            ask_commands,
            continue_chat,
            attachment_draft,
        ),
    };
    let saved = || snapshot.preferences.as_ref().and_then(|p| p.ask_commands);
    let all = sandbox == Some(SandboxPreset::AllowAll);
    // Allow all never asks: neither the switch nor the saved choice applies to it.
    let ask = if !all && ask.or_else(saved) == Some(true) {
        AskCommands::On
    } else {
        AskCommands::Off
    };
    let full = sandbox == Some(SandboxPreset::DangerFullAccess);
    if confirm.is_some() && !full {
        return Err("invalid"); // a confirm belongs to full access only
    }
    // Its confirm belongs to Allow all only, and no bot task has that level.
    if (confirm_all.is_some() && !all) || (all && bot) {
        return Err("invalid");
    }
    if sandbox.is_some() && !sandbox_choice {
        return Err("sandbox_unavailable");
    }
    if (full && confirm != Some(true)) || (all && confirm_all != Some(true)) {
        return Err("confirm_required");
    }
    // A flag about the folder with no folder would start the task in the launch folder, unchecked.
    if from_chat && folder.is_none() {
        return Err("invalid");
    }
    // A kept chat brings its own folder, and no bot's task carries one on.
    if chat.is_some() && (folder.is_some() || bot) {
        return Err("invalid");
    }
    if attachment_draft.as_deref().is_some_and(|draft| {
        !draft
            .strip_prefix("draft:")
            .is_some_and(|id| crate::prompt_file_protocol::hex_id(id, 32))
            || chat.is_some()
            || folder.is_none()
    }) {
        return Err("invalid");
    }
    let model = resolve_model(model, catalog)?;
    // Taken last: an earlier refusal must not hold the chat. The host answers with chela's id and folder; the
    // page sent neither.
    let continuing = match chat {
        None => None,
        Some(chat) => Some(crate::journal::continuation(&chat).ok_or("invalid")?),
    };
    let folder = match &continuing {
        Some(continuing) => Some(continuing.folder().to_str().ok_or("invalid")?.to_owned()),
        None => folder,
    };
    Ok(match folder {
        None => Checked::Ready(Command::Create {
            request,
            start: Box::new(TaskStart {
                checked: None,
                folder: None,
                sandbox,
                model,
                ask,
                bot,
                continuing: None,
                attachment_draft: None,
            }),
        }),
        Some(raw) => Checked::Folder {
            request,
            raw,
            from_chat,
            sandbox,
            model,
            ask,
            bot,
            continuing,
            attachment_draft,
        },
    })
}

/// Completes with the running folder check and clears it; pends forever when none runs.
/// Cancel safe: the check stays in `slot` until it completes.
async fn folder_check(slot: &mut Option<Checking>) -> (WireId, TaskStart, Result<(), FolderError>) {
    let Some(checking) = slot.as_mut() else {
        return std::future::pending().await;
    };
    let result = checking.check.as_mut().await;
    let Checking {
        request,
        sandbox,
        model,
        ask,
        bot,
        continuing,
        attachment_draft,
        ..
    } = slot.take().expect("a running folder check");
    // A link put where the folder was resolves elsewhere: that is not the folder chela ran in.
    let result = result.and_then(|folder| match &continuing {
        Some(continuing) if folder.path() != continuing.folder() => Err(FolderError::Missing),
        _ => Ok(folder),
    });
    let (folder, result) = match result {
        Ok(folder) => (Some(folder), Ok(())),
        Err(error) => (None, Err(error)),
    };
    let start = TaskStart {
        checked: None,
        folder,
        sandbox,
        model,
        ask,
        bot,
        continuing,
        attachment_draft,
    };
    (request, start, result)
}

/// Builds the authenticated `/manage` router. Mounting is the caller's choice; `app::TaskServer::bind`
/// merges it into the shared listener.
pub fn router(guard: Arc<Guard>, initial: Snapshot) -> (Router, Owner) {
    let (owner, transport) = manager_owner::channel(initial);
    let route = Router::new()
        .route("/manage", get(upgrade))
        .with_state(Arc::new(Manager {
            guard,
            transport,
            checks: Checks::HOST,
        }));
    (route, owner)
}

async fn upgrade(
    State(manager): State<Arc<Manager>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let protocol = match manager.guard.check(&headers) {
        Ok(protocol) => protocol,
        Err(status) => return status.into_response(),
    };
    // The mailbox lease is also the upgrade permit. There is no separate slot.
    let checks = manager.checks;
    let lease = match manager.transport.connect() {
        Ok(lease) => lease,
        Err(LeaseError::Busy) => return StatusCode::CONFLICT.into_response(),
        Err(LeaseError::Closed) => {
            tracing::debug!(reason = OWNER_CLOSED, "management upgrade unavailable");
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
    };
    upgrade
        .protocols([protocol])
        .max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_WRITE_BUFFER)
        .on_upgrade(move |socket| manage(socket, lease, checks))
}

async fn write_before_deadline<E>(
    write: impl Future<Output = Result<(), E>>,
    receipt: bool,
) -> bool {
    let failure = match time::timeout(WRITE_WAIT, write).await {
        Ok(Ok(())) => return true,
        Ok(Err(_)) => "socket write failed",
        Err(_) => "socket write deadline elapsed",
    };
    warn_failure(failure, receipt);
    false
}

fn warn_failure(failure: &'static str, receipt: bool) {
    let context = if receipt {
        "receipt outstanding"
    } else {
        "no receipt outstanding"
    };
    tracing::warn!("management {failure}: {context}");
}

async fn send_frame<S: Sink<Message> + Unpin>(
    socket: &mut S,
    event: Event<'_>,
    receipt: bool,
) -> bool {
    let Ok(event) = serde_json::to_string(&event) else {
        warn_failure("event encoding failed", receipt);
        return false;
    };
    write_before_deadline(socket.send(Message::text(event)), receipt).await
}

async fn wait_deadline(pending: Option<Instant>) {
    match pending {
        Some(deadline) => time::sleep_until(time::Instant::from_std(deadline)).await,
        None => std::future::pending().await,
    }
}

/// Submits a validated command. `Some(reason)` is a rejection to send.
fn admit(
    lease: &mut Lease,
    pending: &mut Option<Pending>,
    command: Command,
) -> Option<&'static str> {
    let admitted = Pending::new(&command, Instant::now() + RECEIPT_WAIT);
    match lease.submit(command, admitted.deadline) {
        Ok(()) => {
            *pending = Some(admitted);
            None
        }
        Err(SubmitError::Closed) => None,
        Err(SubmitError::Busy | SubmitError::Expired | SubmitError::Exhausted) => Some("busy"),
    }
}

async fn manage<S, E>(mut socket: S, mut lease: Lease, checks: Checks)
where
    S: Stream<Item = Result<Message, E>> + Sink<Message> + Unpin,
{
    let mut tick = time::interval_at(time::Instant::now() + OBSERVE_EVERY, OBSERVE_EVERY);
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut seen: Option<Arc<Snapshot>> = None;
    let mut pending: Option<Pending> = None;
    let mut checking: Option<Checking> = None;
    let mut rejection = None;
    let mut pong_queued = false;
    let mut peer_turn = false;
    loop {
        // The coherent observation commits the next application frame. A
        // receipt earned after this point waits for the bounded in-flight write.
        let (view, receipt) = lease.observe();
        if let Receipt::Ready(result) = receipt {
            // Only this lease can consume or cancel its terminal result.
            let Some(done) = pending.take() else {
                warn_failure("unexpected terminal receipt", false);
                return;
            };
            if lease.take_result() != Some(result) {
                warn_failure("terminal receipt changed", true);
                return;
            }
            let sent = send_frame(&mut socket, done.event(result), true).await;
            if view.closed && (!sent || result == Disposition::Unknown) {
                warn_failure(OWNER_CLOSED, true);
            }
            if !sent || view.closed {
                return;
            }
            // The application's send includes the transport flush, which also
            // drives any automatic Pong already queued by the read.
            pong_queued = false;
            // A result is always followed by a snapshot frame observed after it, so the UI builds
            // its next write from the post-write state (#369).
            seen = None;
            // The peer's read turn belongs to the snapshot written before this result. Taking it
            // now would read (and dispatch or reject) the next command ahead of this result's
            // snapshot, so the next result could overtake it (#369).
            peer_turn = false;
            // Refresh after an await before considering the snapshot.
            continue;
        }
        if view.closed {
            return;
        }
        if std::mem::take(&mut pong_queued) {
            if !write_before_deadline(socket.flush(), pending.is_some()).await {
                return;
            }
            continue;
        }
        if let Some(reason) = rejection.take() {
            debug_assert!(REJECTED_REASONS.contains(&reason), "{reason}");
            if !send_frame(&mut socket, Event::Rejected { reason }, pending.is_some()).await {
                return;
            }
            continue;
        }
        // After yielding from a snapshot write, give the peer one cooperative
        // read ahead of another snapshot. Refreshing above also services any
        // receipt earned while the write or the yield was pending.
        let ready_input = if std::mem::take(&mut peer_turn) {
            socket.next().now_or_never()
        } else {
            None
        };
        if ready_input.is_none()
            && seen
                .as_ref()
                .is_none_or(|old| !Arc::ptr_eq(old, &view.snapshot))
        {
            let recent = &view.snapshot.recent_folders;
            let catalog = &view.snapshot.models;
            let preferences = view.snapshot.preferences.as_ref();
            if view.snapshot.tasks.len() > MAX_SNAPSHOT_TASKS
                || recent.len() > MAX_RECENT_FOLDERS
                || recent
                    .iter()
                    .any(|f| f.len() > folder::MAX_FOLDER || folder::spoofable(f))
                || catalog.len() > MAX_MODELS
                || view
                    .snapshot
                    .bots
                    .as_deref()
                    .is_some_and(|b| !bots::list_ok(b))
            {
                warn_failure("snapshot exceeds the encoding budget", pending.is_some());
                return;
            }
            if view.snapshot.preferences.is_some() != view.snapshot.preferences_revision.is_some()
                || view.snapshot.bots.is_some() != view.snapshot.bots_revision.is_some()
            {
                warn_failure("snapshot revision missing", pending.is_some());
                return;
            }
            let preferences = preferences.map(|p| {
                project_preferences(
                    p,
                    catalog,
                    checks.sandbox_choice && view.snapshot.sandbox_choice,
                )
            });
            let event = Event::Snapshot {
                tasks: &view.snapshot.tasks,
                failed: match &view.snapshot.failed {
                    StartupFailures::None => None,
                    StartupFailures::One(id) => Some(FailureIds::One(id)),
                    StartupFailures::Two(ids) => Some(FailureIds::Two(ids)),
                },
                allow_all_failed: &view.snapshot.allow_all_failed,
                continue_failed: &view.snapshot.continue_failed,
                recent_folders: recent,
                sandbox_choice: view.snapshot.sandbox_choice,
                models: catalog
                    .entries()
                    .map(|(id, provider)| ModelEntry {
                        id: id.as_str(),
                        provider,
                        pictures: catalog.offers_pictures(id),
                    })
                    .collect(),
                default_model: catalog.default_model().map(ModelId::as_str),
                preferences,
                preferences_revision: view.snapshot.preferences_revision,
                bots: view.snapshot.bots.as_deref(),
                bots_revision: view.snapshot.bots_revision,
                setup_check: view.snapshot.setup_check.as_ref(),
                ask_available: view.snapshot.ask_available,
            };
            if !send_frame(&mut socket, event, pending.is_some()).await {
                return;
            }
            seen = Some(view.snapshot);
            peer_turn = true;
            // Let Tokio replenish the budget before giving the socket its
            // read turn. Keep the transport's cooperative work limit enabled.
            tokio::task::yield_now().await;
            continue;
        }
        let deadline = pending.as_ref().map(|p| p.deadline);
        let message = match ready_input {
            Some(message) => message,
            None => tokio::select! {
                biased;
                _ = wait_deadline(deadline) => continue,
                (request, start, checked) = folder_check(&mut checking) => {
                    rejection = match checked {
                        Ok(()) => {
                            admit(&mut lease, &mut pending, Command::Create { request, start: Box::new(start) })
                        }
                        // The code only: never the path or the OS error (#21).
                        Err(error) => Some(error.as_code()),
                    };
                    continue;
                }
                _ = tick.tick() => continue,
                message = socket.next() => message,
            },
        };
        let reason = match message {
            Some(Ok(Message::Text(text))) if text.len() <= MAX_MESSAGE => {
                match serde_json::from_str::<WireCommand>(text.as_str()) {
                    Ok(_) if pending.is_some() || checking.is_some() => "busy",
                    Ok(command) => {
                        match check(command, checks.sandbox_choice, &view.snapshot) {
                            Ok(Checked::Ready(command)) => {
                                match admit(&mut lease, &mut pending, command) {
                                    Some(reason) => reason,
                                    None => continue,
                                }
                            }
                            Ok(Checked::Folder {
                                request,
                                raw,
                                from_chat,
                                sandbox,
                                model,
                                ask,
                                bot,
                                continuing,
                                attachment_draft,
                            }) => {
                                // Off this task: the carrier keeps serving snapshots and pings.
                                let check = folder::resolve_bounded(
                                    raw,
                                    sandbox.or(DEFAULT_SANDBOX),
                                    checks.timeout,
                                    if from_chat {
                                        checks.resolve_ordinary
                                    } else {
                                        checks.resolve
                                    },
                                );
                                checking = Some(Checking {
                                    request,
                                    sandbox,
                                    model,
                                    ask,
                                    bot,
                                    continuing,
                                    attachment_draft,
                                    check: Box::pin(check),
                                });
                                continue;
                            }
                            Err(reason) => reason,
                        }
                    }
                    Err(_) => "invalid",
                }
            }
            Some(Ok(Message::Ping(_))) => {
                // Re-observe before choosing a standalone flush for the Pong
                // Tungstenite queued while reading Ping.
                pong_queued = true;
                continue;
            }
            Some(Ok(Message::Pong(_))) => continue,
            Some(Ok(Message::Binary(_) | Message::Text(_))) => "invalid",
            Some(Ok(Message::Close(_))) => {
                // Cancel queued work at disconnect, but hold the lease through the
                // bounded close handshake so a second session cannot overlap it.
                lease.cancel();
                write_before_deadline(socket.flush(), false).await;
                return;
            }
            Some(Err(_)) => {
                warn_failure("socket receive failed", pending.is_some());
                return;
            }
            None => return,
        };
        rejection = Some(reason);
    }
}
