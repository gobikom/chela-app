//! axum front: `/ws` (guarded, one controller), `/healthz`, static UI fallback.
use crate::{
    Result,
    auth::Guard,
    changes::ChangedFiles,
    child_owner::Watched,
    error,
    lifecycle::{Handle, SANDBOX_NOTICE},
    preview::Refusal,
    protocol::{
        ActivityCategory, CompactCode, CompactResult, GoalResult, GoalResultCode, MAX_TEXT,
        ModelSwitchCode, SafetyLevel, SteerCode, SteerResult, SteerText, Ticket, UiCommand,
        UiEvent, goal_args, parse_command, valid_skill_prompt,
    },
};
use axum::{
    Router,
    extract::{
        Request, State,
        ws::{CloseFrame, Message, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{FutureExt, Sink, SinkExt, Stream, StreamExt};
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{broadcast, mpsc, watch};
use tokio::time::Instant;
use tower_http::services::ServeDir;

struct App {
    guard: Arc<Guard>,
    controller: Arc<Controller>,
}

pub(crate) struct Controller {
    child: Watched,
    busy: AtomicBool,
    commands: mpsc::Sender<UiCommand>,
    events: broadcast::Sender<UiEvent>,
    stopped: watch::Sender<Option<crate::protocol::StopReason>>,
    approval: watch::Sender<bool>,
    sandbox_unavailable: watch::Sender<bool>,
    changes: watch::Sender<ChangedFiles>,
    usage: watch::Sender<crate::usage::Usage>,
    turn: watch::Sender<crate::turn_view::TurnView>,
    /// The `task_info` frame and what goes with it, sent on attach and again when a Safety change
    /// gave the task a new chela.
    published: watch::Receiver<crate::lifecycle::Published>,
    /// The Safety state (#559), for a task that has something to say about it.
    safety: watch::Receiver<Option<UiEvent>>,
    /// The host's catalog; with a model to switch from, the model can be changed during the task.
    offered: Option<crate::models::Offered>,
    closing: Arc<AtomicBool>,
    prompt_admission: Arc<std::sync::Mutex<bool>>,
    managed_close_by: std::sync::OnceLock<Instant>,
    managed_active: watch::Sender<bool>,
}

impl Controller {
    /// `offered`: the host's catalog; `None` on a host without one (the single-task bridge),
    /// where no switch is accepted.
    pub(crate) fn new(handle: &Handle, offered: Option<crate::models::Offered>) -> Arc<Self> {
        Arc::new(Self {
            offered,
            child: handle.child_observer(),
            busy: AtomicBool::new(false),
            commands: handle.commands.clone(),
            events: handle.events.clone(),
            stopped: handle.stopped.clone(),
            approval: handle.approval.clone(),
            sandbox_unavailable: handle.sandbox_unavailable.clone(),
            changes: handle.changes.clone(),
            usage: handle.usage.clone(),
            turn: handle.turn.clone(),
            published: handle.published.subscribe(),
            safety: handle.safety.subscribe(),
            closing: handle.closing.clone(),
            prompt_admission: handle.prompt_admission.clone(),
            managed_close_by: std::sync::OnceLock::new(),
            managed_active: watch::channel(false).0,
        })
    }

    /// The model chela was started with and the host's catalog, when the model can be changed.
    fn switch(&self) -> Option<(String, &crate::models::Offered)> {
        let start = self.published.borrow().switch_from.clone();
        start.zip(self.offered.as_ref())
    }

    /// The host's own check of a `set_model`, whatever the page showed. `Err`: the code to
    /// answer with; nothing is written to chela.
    fn may_switch(&self, model: &str) -> std::result::Result<(), ModelSwitchCode> {
        let Some((start, offered)) = self.switch() else {
            return Err(ModelSwitchCode::Refused);
        };
        let start = &start;
        // The model in use is always accepted (it undoes a queued change), even one turned off
        // in Settings since.
        if self
            .turn
            .borrow()
            .model
            .as_ref()
            .is_some_and(|(used, _)| used == model)
        {
            return Ok(());
        }
        // The start model is always a way back, even when the menu no longer lists it.
        if model != start && !offered(model) {
            return Err(ModelSwitchCode::InvalidModel);
        }
        if !crate::models::switchable(start, model) {
            return Err(ModelSwitchCode::RestartRequired);
        }
        Ok(())
    }

    /// The reply to a `set_model` the host will not send.
    fn switch_refusal(&self, command: &UiCommand) -> Option<String> {
        let UiCommand::SetModel { model, request } = command else {
            return None;
        };
        let code = self.may_switch(model).err()?;
        Some(to_json(&UiEvent::ModelSwitchResult {
            code,
            request: request.clone(),
            pictures: None,
        }))
    }

    fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Relaxed)
    }

    fn managed_closed(&self) -> bool {
        self.is_closing()
            || self.managed_close_by.get().is_some()
            || self.commands.is_closed()
            || self.stopped.borrow().is_some()
            || self.child.claim_command().is_none()
    }

    /// Legacy admission: the retired owner is observable, so a new command must not queue.
    /// Unlike `managed_closed`, this leaves the socket's read side (stop replay) alone.
    fn retired_for_commands(&self) -> bool {
        self.commands.is_closed()
            || self.stopped.borrow().is_some()
            || self.child.claim_command().is_none()
            || self.child.try_terminal().is_some()
    }

    /// Preview admission: a read-only `preview` survives chela's stop and ends only when the
    /// task closes (close, quit, bridge stop), so it ignores `stopped` and the owner's retirement.
    fn closed_for_preview(&self) -> bool {
        self.is_closing() || self.managed_close_by.get().is_some() || self.commands.is_closed()
    }

    /// Test-only: the terminal frame was flushed (the tail signal), as opposed to the drain deadline passing.
    #[cfg(test)]
    pub(crate) fn managed_tail_flushed(&self) -> bool {
        !*self.managed_active.borrow()
    }

    pub(crate) fn begin_managed_close(&self) {
        // Leave a bounded output-only window for the driver, including a pipe write that was
        // already claimed when close arrived. OS cleanup does not wait for the socket.
        self.managed_close_by.get_or_init(|| {
            Instant::now() + crate::wire::CLOSING_WRITE_LIMIT + Duration::from_millis(500)
        });
    }

    pub(crate) async fn wait_for_managed_close(&self) {
        let Some(&deadline) = self.managed_close_by.get() else {
            return;
        };
        // Unlike the natural-exit tail, this waits for the socket itself to finish, even if
        // it already flushed `agent_stopped` and is still serving previews.
        let _ = tokio::time::timeout_at(deadline, async {
            while self.busy.load(Ordering::SeqCst) {
                tokio::time::sleep(FENCE_POLL).await;
            }
        })
        .await;
    }

    fn drain_deadline(&self) -> Option<Instant> {
        const DRAIN_BUDGET: Duration = Duration::from_millis(500);
        self.child
            .natural_exit_at()
            .map(|at| Instant::from_std(at + DRAIN_BUDGET))
    }

    pub(crate) async fn wait_for_managed_output(&self) {
        let Some(deadline) = self.drain_deadline() else {
            return;
        };
        let mut active = self.managed_active.subscribe();
        let _ = tokio::time::timeout_at(deadline, async {
            while *active.borrow_and_update() {
                if active.changed().await.is_err() {
                    break;
                }
            }
        })
        .await;
    }
}

/// B18: only `127.0.0.1` may be bound. Other loopback addresses (`::1`, `127.0.0.2`)
/// are refused too: the Host/Origin guard and the printed URL name `127.0.0.1` only.
pub fn check_bind_addr(addr: &str) -> Result<IpAddr> {
    let ip: IpAddr = addr
        .parse()
        .map_err(|_| error(&format!("invalid bind address {addr:?}")))?;
    if ip != IpAddr::V4(Ipv4Addr::LOCALHOST) {
        return Err(error(&format!(
            "refusing non-loopback bind address {ip} (only 127.0.0.1 is accepted)"
        ))
        .into());
    }
    Ok(ip)
}

pub fn bind(addr: &str, port: u16) -> Result<std::net::TcpListener> {
    let ip = check_bind_addr(addr)?;
    let listener = std::net::TcpListener::bind(SocketAddr::new(ip, port))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

pub fn router(handle: &Handle, guard: Guard, ui_dir: Option<PathBuf>) -> Router {
    let app = Arc::new(App {
        guard: Arc::new(guard),
        // No catalog on the single-task host, so it accepts no model switch.
        controller: Controller::new(handle, None),
    });
    if let Some(dir) = &ui_dir
        && !dir.is_dir()
    {
        tracing::warn!(dir = %dir.display(), "--ui-dir is not a directory; static UI will 404");
    }
    let router = Router::new()
        .route("/ws", get(ws))
        .route("/healthz", get(healthz))
        .with_state(app.clone());
    let router = match ui_dir {
        Some(dir) => router.fallback_service(ServeDir::new(dir)),
        None => router,
    };
    // After the fallback, so it wraps every route including the static files.
    guard_host(router, app.guard.clone())
}

/// Every route answers only a loopback Host (DNS rebinding); `/ws` re-checks it in `Guard`.
/// Every response, the static UI and a refused Host included, carries the security headers
/// (CSP, nosniff, no-referrer; #231).
pub(crate) fn guard_host(router: Router, guard: Arc<Guard>) -> Router {
    let headers = headers::SecurityHeaders::new(guard.port());
    router
        .layer(middleware::from_fn_with_state(guard, host_only))
        .layer(middleware::from_fn_with_state(headers, headers::add))
}

async fn host_only(State(guard): State<Arc<Guard>>, req: Request, next: Next) -> Response {
    if !guard.host_ok(req.headers()) {
        tracing::warn!("rejected request: bad Host");
        return StatusCode::MISDIRECTED_REQUEST.into_response();
    }
    next.run(req).await
}

async fn healthz(State(app): State<Arc<App>>) -> Response {
    if app.controller.is_closing() || app.controller.stopped.borrow().is_some() {
        (StatusCode::SERVICE_UNAVAILABLE, "stopped").into_response()
    } else {
        (StatusCode::OK, "ok").into_response()
    }
}

/// Releases the single controller slot when the socket task ends.
struct Slot(Arc<Controller>, bool);

impl Slot {
    fn new(controller: Arc<Controller>, managed: bool) -> Self {
        if managed {
            controller.managed_active.send_replace(true);
        }
        Self(controller, managed)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        if self.1 {
            self.0.managed_active.send_replace(false);
        }
        self.0.busy.store(false, Ordering::SeqCst);
    }
}

/// Widest frame that can still decode to a `MAX_TEXT` prompt: JSON escaping grows a
/// character up to six bytes (`\u00XX`), so a smaller cap would close the socket on a
/// legitimate prompt before `parse_command` could answer `bad_command`.
const MAX_FRAME: usize = MAX_TEXT * 6 + 1024;
const FENCE_POLL: Duration = Duration::from_millis(20);
// Private to the managed task socket, mirrored by ui/src/bridge/client.ts.
const MANAGED_TERMINAL_CLOSE: u16 = 4001;

fn managed_terminal_close() -> Message {
    Message::Close(Some(CloseFrame {
        code: MANAGED_TERMINAL_CLOSE,
        reason: "".into(),
    }))
}

enum ControlRoute {
    Legacy,
    Managed(Arc<AtomicBool>),
}

impl ControlRoute {
    fn managed(&self) -> bool {
        matches!(self, Self::Managed(_))
    }

    fn rejects(&self, controller: &Controller) -> bool {
        match self {
            Self::Legacy => controller.is_closing(),
            Self::Managed(listener_closed) => {
                listener_closed.load(Ordering::Relaxed) || controller.managed_closed()
            }
        }
    }

    /// Like [`Self::rejects`], for the read-only `preview`: chela's stop does not refuse it.
    fn rejects_preview(&self, controller: &Controller) -> bool {
        match self {
            Self::Legacy => controller.closed_for_preview(),
            Self::Managed(listener_closed) => {
                listener_closed.load(Ordering::Relaxed) || controller.closed_for_preview()
            }
        }
    }

    /// Ends when the task closes. A managed socket outlives chela's stop (a preview may still
    /// be read); the desktop's tail-delivered signal is raised at the tail flush, not here.
    async fn wait_for_end(&self, controller: &Controller) {
        loop {
            if controller.is_closing() {
                return;
            }
            // The driver ending (no receiver left) also ends the socket: nothing can answer on it.
            if let Self::Managed(listener_closed) = self
                && (listener_closed.load(Ordering::Relaxed)
                    || controller
                        .managed_close_by
                        .get()
                        .is_some_and(|by| Instant::now() >= *by)
                    || (controller.managed_close_by.get().is_none()
                        && controller.commands.is_closed()))
            {
                return;
            }
            tokio::time::sleep(FENCE_POLL).await;
        }
    }
}

async fn ws(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let protocol = match app.guard.check(&headers) {
        Ok(protocol) => protocol,
        Err(status) => {
            tracing::warn!(%status, "rejected /ws upgrade");
            return status.into_response();
        }
    };
    controller_upgrade(
        app.controller.clone(),
        protocol,
        upgrade,
        ControlRoute::Legacy,
    )
}

fn controller_upgrade(
    controller: Arc<Controller>,
    protocol: String,
    upgrade: WebSocketUpgrade,
    route: ControlRoute,
) -> Response {
    if route.rejects(&controller) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if controller.busy.swap(true, Ordering::SeqCst) {
        tracing::warn!("rejected /ws upgrade: a controller is already connected");
        return StatusCode::CONFLICT.into_response(); // B4: one controller
    }
    let slot = Slot::new(controller, route.managed());
    // Register the slot before the final check. After observing OS retirement
    // a waiter either sees the slot or this upgrade cannot attach.
    if route.managed() && route.rejects(&slot.0) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    upgrade
        .protocols([protocol])
        .max_message_size(MAX_FRAME)
        .on_upgrade(move |socket| control(socket, slot, route))
}

/// The stop frame for a controller that missed the live `agent_stopped` event.
fn stop_frame(app: &Controller) -> Option<String> {
    let reason = (*app.stopped.borrow())?;
    Some(to_json(&UiEvent::AgentStopped { reason }))
}

/// The approval status as the latest value, read at send time (so a burst of changes coalesces
/// and a buffered older event can never put an older value after a newer one).
fn approval_frame(approval: &mut watch::Receiver<bool>) -> String {
    to_json(&UiEvent::ApprovalStatus {
        waiting: *approval.borrow_and_update(),
    })
}

/// The current model, unanswered model switches, and running and last settled summaries and goal changes.
fn info_frame(info: &str, turn: &crate::turn_view::TurnView) -> String {
    if turn.model.is_none()
        && turn.pictures.is_none()
        && turn.switches.is_empty()
        && turn.compact_request.is_none()
        && turn.compact_result.is_none()
        && turn.steer_request.is_none()
        && turn.steer_result.is_none()
        && turn.goal.is_none()
        && turn.goal_request.is_none()
        && turn.goal_result.is_none()
        && turn.background.is_none()
    {
        return info.to_owned();
    }
    let Ok(mut frame) = serde_json::from_str::<serde_json::Value>(info) else {
        return info.to_owned();
    };
    if let Some(map) = frame.as_object_mut() {
        if let Some(pictures) = turn.pictures {
            map.insert("pictures".into(), pictures.into());
        }
        if let Some((model, provider)) = &turn.model {
            map.insert("model".into(), model.clone().into());
            if let Ok(p) = serde_json::to_value(provider) {
                map.insert("provider".into(), p);
            }
        }
        if let Some(request) = &turn.compact_request {
            map.insert("compact_request".into(), request.clone().into());
        }
        if let Some(result) = &turn.compact_result
            && let Ok(result) = serde_json::to_value(result)
        {
            map.insert("compact_result".into(), result);
        }
        if let Some(request) = &turn.steer_request {
            map.insert("steer_request".into(), request.clone().into());
        }
        if let Some(result) = &turn.steer_result
            && let Ok(result) = serde_json::to_value(result)
        {
            map.insert("steer_result".into(), result);
        }
        if let Some(goal) = &turn.goal
            && let Ok(goal) = serde_json::to_value(goal)
        {
            map.insert("goal".into(), goal);
        }
        if let Some(request) = &turn.goal_request {
            map.insert("goal_request".into(), request.clone().into());
        }
        if let Some(result) = &turn.goal_result
            && let Ok(result) = serde_json::to_value(result)
        {
            map.insert("goal_result".into(), result);
        }
        if let Some(background) = &turn.background
            && let Ok(background) = serde_json::to_value(background)
        {
            map.insert("background".into(), background);
        }
        if !turn.switches.is_empty()
            && let Ok(pending) = serde_json::to_value(&turn.switches)
        {
            map.insert("switch_pending".into(), pending);
        }
    }
    frame.to_string()
}

/// The changed-files snapshot as the latest value, read at send time (like [`approval_frame`]).
fn changes_frame(changes: &mut watch::Receiver<ChangedFiles>) -> String {
    to_json(&changes.borrow_and_update().event())
}

fn usage_frame(usage: &mut watch::Receiver<crate::usage::Usage>) -> Option<String> {
    usage.borrow_and_update().event().as_ref().map(to_json)
}

async fn wait_for_admission_end(controller: &Controller, route: &ControlRoute, preview: bool) {
    while !(if preview {
        route.rejects_preview(controller)
    } else {
        route.rejects(controller)
    }) {
        tokio::time::sleep(FENCE_POLL).await;
    }
}

async fn admit_compact(
    controller: &Controller,
    route: &ControlRoute,
    request: String,
) -> Vec<String> {
    let duplicate = |view: &crate::turn_view::TurnView, request: &str| {
        view.compact_request.as_deref() == Some(request)
            || view
                .compact_result
                .as_ref()
                .is_some_and(|result| result.request == request)
    };
    if duplicate(&controller.turn.borrow(), &request) {
        return vec![];
    }
    let refuse = |request: String, code| {
        let result = CompactResult::new(request, code);
        let recorded = controller.turn.send_if_modified(|view| {
            if duplicate(view, &result.request) {
                return false;
            }
            view.compact_result = Some(result.clone());
            true
        });
        if recorded {
            vec![to_json(&result.event())]
        } else {
            vec![]
        }
    };
    let (supported, generation) = {
        let facts = controller.published.borrow();
        (facts.can_compact, facts.compact_generation)
    };
    if route.rejects(controller) || controller.retired_for_commands() || !supported {
        return refuse(request, CompactCode::Unavailable);
    }
    if matches!(
        controller.safety.borrow().as_ref(),
        Some(
            UiEvent::Safety {
                changing: Some(_),
                ..
            } | UiEvent::Safety {
                pending: Some(_),
                ..
            }
        )
    ) {
        return refuse(request, CompactCode::Busy);
    }
    let permit = tokio::select! {
        biased;
        () = wait_for_admission_end(controller, route, false) => None,
        permit = controller.commands.reserve() => permit.ok(),
    };
    // Serialize against the driver's terminal drain, even if capacity was reserved first.
    if let Some(permit) = permit {
        let sealed = controller
            .prompt_admission
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !*sealed && !route.rejects(controller) && !controller.retired_for_commands() {
            permit.send(UiCommand::Compact {
                request,
                generation,
            });
            return vec![];
        }
    }
    refuse(request, CompactCode::Unavailable)
}

async fn admit_goal(
    controller: &Controller,
    route: &ControlRoute,
    request: String,
    text: crate::protocol::GoalText,
) -> Vec<String> {
    let duplicate = |view: &crate::turn_view::TurnView, request: &str| {
        view.goal_request.as_deref() == Some(request)
            || view
                .goal_result
                .as_ref()
                .is_some_and(|result| result.request == request)
    };
    if duplicate(&controller.turn.borrow(), &request) {
        return vec![];
    }
    let refuse = |request: String, code| {
        let result = GoalResult { request, code };
        let recorded = controller.turn.send_if_modified(|view| {
            if duplicate(view, &result.request) {
                return false;
            }
            view.goal_result = Some(result.clone());
            true
        });
        if recorded {
            vec![to_json(&result.event())]
        } else {
            vec![]
        }
    };
    if goal_args(&text.0).is_none() {
        return refuse(request, GoalResultCode::Refused);
    }
    let (supported, generation) = {
        let facts = controller.published.borrow();
        (facts.can_goal, facts.compact_generation)
    };
    if route.rejects(controller) || controller.retired_for_commands() || !supported {
        return refuse(request, GoalResultCode::Unavailable);
    }
    if matches!(
        controller.safety.borrow().as_ref(),
        Some(
            UiEvent::Safety {
                changing: Some(_),
                ..
            } | UiEvent::Safety {
                pending: Some(_),
                ..
            }
        )
    ) {
        return refuse(request, GoalResultCode::Busy);
    }
    let permit = tokio::select! {
        biased;
        () = wait_for_admission_end(controller, route, false) => None,
        permit = controller.commands.reserve() => permit.ok(),
    };
    // Serialize against the driver's terminal drain, even if capacity was reserved first.
    if let Some(permit) = permit {
        let sealed = controller
            .prompt_admission
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !*sealed && !route.rejects(controller) && !controller.retired_for_commands() {
            permit.send(UiCommand::SetGoal {
                request,
                text,
                generation,
            });
            return vec![];
        }
    }
    refuse(request, GoalResultCode::Unavailable)
}

async fn admit_steer(
    controller: &Controller,
    route: &ControlRoute,
    request: String,
    text: SteerText,
    limit: Option<SafetyLevel>,
) -> Vec<String> {
    let refuse = |request: String| {
        let result = SteerResult {
            request,
            code: SteerCode::Returned,
        };
        let recorded = controller.turn.send_if_modified(|view| {
            view.steer_request.as_ref() != Some(&result.request) && view.record_steer(&result)
        });
        if recorded {
            vec![to_json(&result.event())]
        } else {
            vec![]
        }
    };
    let (supported, generation) = {
        let facts = controller.published.borrow();
        (facts.can_steer, facts.compact_generation)
    };
    let reply = {
        let turn = controller.turn.borrow();
        if turn.steer_request.as_ref() == Some(&request) || turn.steer_settled(&request) {
            return vec![];
        }
        (turn.active && !turn.steer_at_capacity()).then_some(turn.reply)
    };
    let Some(reply) = reply
        .filter(|_| supported && !route.rejects(controller) && !controller.retired_for_commands())
    else {
        return refuse(request);
    };
    if matches!(
        controller.safety.borrow().as_ref(),
        Some(
            UiEvent::Safety {
                changing: Some(_),
                ..
            } | UiEvent::Safety {
                pending: Some(_),
                ..
            }
        )
    ) {
        return refuse(request);
    }
    let permit = tokio::select! {
        biased;
        () = wait_for_admission_end(controller, route, false) => None,
        permit = controller.commands.reserve() => permit.ok(),
    };
    if let Some(permit) = permit {
        let sealed = controller
            .prompt_admission
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !*sealed && !route.rejects(controller) && !controller.retired_for_commands() {
            permit.send(UiCommand::Steer {
                request,
                text,
                limit,
                generation,
                reply,
            });
            return vec![];
        }
    }
    refuse(request)
}

// Managed task sockets alone accept correlation. The driver still receives an ordinary prompt.
#[derive(serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum ManagedCommand {
    ManagedPrompt {
        id: std::num::NonZeroU32,
        #[serde(default)]
        prompt_id: Option<String>,
        text: String,
        #[serde(default)]
        skill: Option<String>,
        /// What the bubble shows when it differs from `text` (#488); for the host's journal only.
        #[serde(default)]
        shown: Option<crate::journal::Shown>,
        #[serde(default)]
        file_ids: Vec<String>,
        /// The loosest Safety level this prompt may be written at (#568).
        #[serde(default)]
        limit: Option<SafetyLevel>,
    },
}

fn parse_controller_command(
    raw: &str,
    route: &ControlRoute,
) -> std::result::Result<(UiCommand, Option<std::num::NonZeroU32>), &'static str> {
    if route.managed()
        && let Ok(ManagedCommand::ManagedPrompt {
            id,
            prompt_id,
            text,
            skill,
            shown,
            limit,
            file_ids,
        }) = serde_json::from_str(raw)
    {
        let prompt_id = prompt_id
            .map(|id| {
                let bytes: [u8; 32] = id.into_bytes().try_into().map_err(|_| "bad_command")?;
                bytes
                    .iter()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
                    .then_some(bytes)
                    .ok_or("bad_command")
            })
            .transpose()?;
        return (valid_skill_prompt(&text, skill.as_deref())
            && file_ids.len() <= 10
            && file_ids.iter().all(|id| crate::prompt_file_protocol::hex_id(id, 32))
            && (file_ids.is_empty() || prompt_id.is_some())
            && shown
                .as_ref()
                .is_none_or(|s| s.text.len() <= crate::journal::SHOWN_MAX)
            // The level the app never offers cannot be a limit either.
            && limit.is_none_or(|l| l.sandbox != crate::wire::SandboxPreset::DangerFullAccess))
        .then_some((
            UiCommand::Prompt {
                text,
                skill,
                shown,
                limit,
                file_ids,
                // The socket is filled in by the loop that read it.
                ticket: Some(Ticket {
                    socket: 0,
                    id: id.get(),
                    prompt_id,
                }),
            },
            Some(id),
        ))
        .ok_or("bad_command");
    }
    parse_command(raw).map(|command| (command, None))
}

async fn control<S, E>(mut socket: S, slot: Slot, route: ControlRoute)
where
    S: Stream<Item = std::result::Result<Message, E>> + Sink<Message, Error = E> + Unpin,
    E: std::fmt::Display,
{
    let events = slot.0.events.subscribe();
    // A handshake which finished after retirement cannot join the drain.
    if route.managed() && route.rejects(&slot.0) {
        let _ = socket.send(managed_terminal_close()).now_or_never();
        return;
    }
    let fenced = tokio::select! {
        biased;
        () = route.wait_for_end(&slot.0) => true,
        () = serve_controller(&mut socket, &slot, &route, events) => false,
    };
    if fenced && route.managed() {
        // Signal retirement on a writable transport without extending the
        // drain deadline for a peer that cannot receive any more data.
        let _ = socket.send(managed_terminal_close()).now_or_never();
    }
}

async fn serve_controller<S, E>(
    socket: &mut S,
    slot: &Slot,
    route: &ControlRoute,
    mut events: broadcast::Receiver<UiEvent>,
) where
    S: Stream<Item = std::result::Result<Message, E>> + Sink<Message, Error = E> + Unpin,
    E: std::fmt::Display,
{
    // Tells this socket's own prompts from another's in what the task broadcasts (#559).
    static SOCKETS: AtomicU64 = AtomicU64::new(1);
    let socket_id = SOCKETS.fetch_add(1, Ordering::Relaxed);
    // A legacy socket attached after chela's stop (a re-attach) is not offered a preview (#268, S15);
    // only the socket that was open at the stop keeps one. A managed generation cannot re-attach at all.
    // The child may be OS-retired before the driver has published `stopped`: that window counts too.
    let attached_after_stop = !route.managed() && slot.0.retired_for_commands();
    let mut approval = slot.0.approval.subscribe();
    let mut changes = slot.0.changes.subscribe();
    let mut usage = slot.0.usage.subscribe();
    // Subscribe first, then read the state: a stop is seen either way (a duplicate
    // `agent_stopped` is harmless, a missing one is not).
    if !route.managed()
        && let Some(json) = stop_frame(&slot.0)
        && socket.send(Message::text(json)).await.is_err()
    {
        return;
    }
    if socket
        .send(Message::text(approval_frame(&mut approval)))
        .await
        .is_err()
    {
        return;
    }
    // The task's folder never changes; its Safety level does only with a new chela (#559), and
    // then this is sent again. The model is the one that is current (a switch is mirrored here),
    // with its provider (#467).
    let mut published = slot.0.published.clone();
    let info = published.borrow_and_update().clone();
    // Mark the publication seen before cloning the turn, so a compact starting during attach
    // is either in the snapshot or wakes the socket again.
    let turn = slot.0.turn.borrow().clone();
    if socket
        .send(Message::text(info_frame(&info.info, &turn)))
        .await
        .is_err()
    {
        return;
    }
    // A refusal may have happened while the page was disconnected. Replay just its fixed
    // outcome, before any turn replay can change the page's pending-prompt state.
    if route.managed() {
        for event in turn.file_refusals() {
            if socket.send(Message::text(to_json(&event))).await.is_err() {
                return;
            }
        }
    }
    // A socket that attaches mid-turn (a reconnect) is brought to it: the turn and its steps so far.
    // Never reply text: the UI shows whole messages only, so it cannot show a half one as final.
    for event in turn.replay() {
        if socket.send(Message::text(to_json(&event))).await.is_err() {
            return;
        }
    }
    drop(turn); // it holds command output, which must not live as long as the socket
    let mut safety = slot.0.safety.clone();
    let state = safety.borrow_and_update().as_ref().map(to_json);
    if let Some(state) = state
        && socket.send(Message::text(state)).await.is_err()
    {
        return;
    }
    // The changed-files list (item 5): the current snapshot on attach, then on every change.
    if socket
        .send(Message::text(changes_frame(&mut changes)))
        .await
        .is_err()
    {
        return;
    }
    // Without its approval channel (chela#1008): tell each socket once,
    // on attach only (Activity is not cleared on lag, so a resend there would duplicate it).
    if info.no_approval_notice
        && socket
            .send(Message::text(to_json(&UiEvent::Activity {
                category: ActivityCategory::ApprovalChannelUnavailable,
            })))
            .await
            .is_err()
    {
        return;
    }
    // The sandbox notice reaches each socket once: on attach if chela already reported it
    // (startup, before any socket), otherwise live. Its broadcast may also be queued for this
    // socket (it is published to the flag first), so the live copy is skipped once sent.
    let mut sandbox_sent = *slot.0.sandbox_unavailable.borrow();
    if sandbox_sent
        && socket
            .send(Message::text(to_json(&SANDBOX_NOTICE)))
            .await
            .is_err()
    {
        return;
    }
    if let Some(frame) = usage_frame(&mut usage)
        && socket.send(Message::text(frame)).await.is_err()
    {
        return;
    }
    loop {
        let mut final_event = false;
        let mut prompt_tail = false;
        // The id and listed path of a preview reply that carries file text: rechecked at the write.
        let mut content_of: Option<(String, String)> = None;
        // The id of a `skill_info` reply that carries a description: rechecked at the write.
        let mut skill_of: Option<String> = None;
        let replies: Vec<String> = tokio::select! {
            frame = socket.next() => match frame {
                Some(Ok(Message::Binary(_))) if route.managed() && route.rejects(&slot.0) => vec![],
                Some(Ok(Message::Text(raw))) => match parse_controller_command(raw.as_str(), route) {
                    Ok((UiCommand::Compact { request, .. }, _)) => {
                        admit_compact(&slot.0, route, request).await
                    }
                    Ok((UiCommand::SetGoal { request, text, .. }, _)) => {
                        admit_goal(&slot.0, route, request, text).await
                    }
                    Ok((UiCommand::Steer { request, text, limit, .. }, _)) => {
                        admit_steer(&slot.0, route, request, text, limit).await
                    }
                    // After a stop the managed route drops everything except an admissible preview.
                    Ok((command, _)) if route.managed()
                        && route.rejects(&slot.0)
                        && !(command.read_only_id().is_some()
                            && !route.rejects_preview(&slot.0)) => vec![],
                    Err(_) if route.managed() && route.rejects(&slot.0) => vec![],
                    Ok((command, _)) if attached_after_stop && command.read_only_id().is_some() => {
                        vec![error_json_for("agent_stopped", command.read_only_id())]
                    }
                    Ok((command, _)) if slot.0.switch_refusal(&command).is_some() => {
                        slot.0.switch_refusal(&command).into_iter().collect()
                    }
                    Ok((mut command, receipt)) => {
                        if let UiCommand::Prompt { ticket: Some(ticket), .. } = &mut command {
                            ticket.socket = socket_id;
                        }
                        // A `preview` or `skill_info` carries its own id: an error that answers it echoes it.
                        let tie = command.read_only_id();
                        let preview = tie.is_some();
                        let permit = tokio::select! {
                            biased;
                            () = wait_for_admission_end(&slot.0, route, preview), if route.managed() => continue,
                            permit = slot.0.commands.reserve() => permit,
                        };
                        match permit {
                            // `preview` is read-only: only the task's close refuses it.
                            Ok(permit) if preview && !route.rejects_preview(&slot.0) => {
                                permit.send(command);
                                vec![]
                            }
                            _ if preview => vec![error_json_for("agent_stopped", tie)],
                            Ok(_) if !route.managed()
                                && !route.rejects(&slot.0)
                                && slot.0.retired_for_commands() =>
                                vec![error_json_for("agent_stopped", tie)],
                            Ok(permit) if !route.rejects(&slot.0) => {
                                // Serialize managed admission against the terminal queue drain.
                                // No await while locked. The receipt below is flushed before the
                                // same socket can read a fate from the broadcast.
                                if receipt.is_some() {
                                    let sealed = slot.0.prompt_admission.lock().unwrap_or_else(|e| e.into_inner());
                                    if *sealed {
                                        continue;
                                    }
                                    permit.send(command);
                                } else {
                                    permit.send(command);
                                }
                                receipt.into_iter().map(|id|
                                    serde_json::json!({"type":"managed_prompt_queued","id":id}).to_string()
                                ).collect()
                            },
                            _ if route.managed() => vec![],
                            Ok(_) => break,
                            Err(_) => vec![error_json_for("agent_stopped", tie)], // the driver is gone
                        }
                    }
                    Err(code) => vec![error_json_for(code, preview_id_of(raw.as_str()).as_deref())],
                },
                Some(Ok(Message::Binary(_))) => vec![error_json("bad_command")],
                Some(Ok(Message::Close(_))) | None => break,
                Some(Err(e)) => {
                    tracing::warn!("control socket error: {e}");
                    break;
                }
                Some(Ok(_)) => vec![], // ping/pong are answered by axum
            },
            changed = approval.changed() => match changed {
                Ok(()) => vec![approval_frame(&mut approval)],
                Err(_) => break, // the bridge is gone
            },
            // These two senders live in the task's handle: once it is gone there is nothing
            // more to say, and the branches below still deliver how the task ended.
            Ok(()) = published.changed() => {
                let info = published.borrow_and_update().info.clone();
                vec![info_frame(&info, &slot.0.turn.borrow())]
            },
            Ok(()) = safety.changed() => {
                safety.borrow_and_update().as_ref().map(to_json).into_iter().collect()
            },
            changed = changes.changed() => match changed {
                Ok(()) => vec![changes_frame(&mut changes)],
                Err(_) => break, // the bridge is gone
            },
            Ok(()) = usage.changed() => usage_frame(&mut usage).into_iter().collect(),
            event = events.recv() => match event {
                Ok(event) if event == SANDBOX_NOTICE && std::mem::replace(&mut sandbox_sent, true) => vec![],
                Ok(UiEvent::ManagedPromptState { socket: owner, .. }) if owner != socket_id => vec![],
                // Replies on the task-wide broadcast answer the old socket's requests: this one asked for none.
                Ok(UiEvent::Preview { .. } | UiEvent::SkillInfo { .. }) if attached_after_stop => vec![],
                Ok(UiEvent::ManagedPromptTail) if !route.managed() => vec![],
                Ok(event) => {
                    prompt_tail = matches!(event, UiEvent::ManagedPromptTail);
                    if let UiEvent::Preview { id, path, text: Some(_), .. } = &event {
                        content_of = Some((id.clone(), path.clone()));
                    }
                    if let UiEvent::SkillInfo { id, description: Some(_), .. } = &event {
                        skill_of = Some(id.clone());
                    }
                    final_event = route.managed() && matches!(event, UiEvent::AgentStopped { .. });
                    vec![to_json(&event)]
                },
                Err(broadcast::error::RecvError::Lagged(lost)) => {
                    tracing::warn!(lost, "controller lagged; events dropped");
                    let mut replies = vec![error_json("events_lost")];
                    // Only the legacy route replays a stop ahead of the retained tail.
                    if !route.managed() {
                        replies.extend(stop_frame(&slot.0));
                    }
                    replies.push(approval_frame(&mut approval));
                    replies.push(changes_frame(&mut changes));
                    // A lag may have dropped the live sandbox notice: replay it once from the flag.
                    if !sandbox_sent && *slot.0.sandbox_unavailable.borrow() {
                        sandbox_sent = true;
                        replies.push(to_json(&SANDBOX_NOTICE));
                    }
                    // After a gap, report the model and pending requests, not guesses at missed results.
                    let turn = slot.0.turn.borrow();
                    let info = published.borrow();
                    if route.managed() {
                        replies.extend(turn.file_refusals().map(|event| to_json(&event)));
                    }
                    if (info.switch_from.is_some() && slot.0.offered.is_some())
                        || turn.model.is_some()
                        || turn.pictures.is_some()
                        || info.can_compact
                        || info.can_goal
                        || info.can_bg
                        || turn.compact_request.is_some()
                        || turn.compact_result.is_some()
                        || info.can_steer
                        || turn.steer_request.is_some()
                        || turn.steer_result.is_some()
                        || turn.goal.is_some()
                        || turn.goal_request.is_some()
                        || turn.goal_result.is_some()
                        || turn.background.is_some()
                    {
                        replies.push(info_frame(&info.info, &turn));
                    }
                    replies
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
        };
        for json in replies {
            // Checked at the write itself: once the close begins, no file text goes out (an id-tied
            // refusal does instead).
            let json = match &content_of {
                _ if skill_of.is_some() && slot.0.closed_for_preview() => {
                    withheld_skill(skill_of.as_deref().unwrap_or_default())
                }
                Some((id, _)) if slot.0.closed_for_preview() => withheld(id, Refusal::Unavailable),
                // The row may have been evicted while this reply waited in the queue (#286): the
                // ChangeSet is read again here, at the write, and nothing is held across the send.
                Some((id, path)) if !slot.0.changes.borrow().files.contains(path) => {
                    withheld(id, Refusal::NotListed)
                }
                _ => json,
            };
            if socket.send(Message::text(json)).await.is_err() {
                return;
            }
        }
        if prompt_tail {
            let _ = socket.send(managed_terminal_close()).now_or_never();
            return;
        }
        if final_event {
            // The terminal frame is flushed: the desktop's tail wait may resolve. The socket
            // stays open (read-only: `preview` only) until the task closes.
            slot.0.managed_active.send_replace(false);
        }
    }
}

pub(crate) fn to_json(event: &UiEvent) -> String {
    serde_json::to_string(event).unwrap_or_else(|e| {
        tracing::error!("cannot serialize a UI event: {e}");
        error_json("serialize_failed")
    })
}

fn error_json(code: &str) -> String {
    serde_json::json!({"type":"error","code":code}).to_string()
}

/// An error that answers a `preview` command carries that command's id.
fn error_json_for(code: &str, id: Option<&str>) -> String {
    match id {
        Some(id) => serde_json::json!({"type":"error","code":code,"id":id}).to_string(),
        None => error_json(code),
    }
}

/// A preview reply withheld at the write: id-tied, no path, no text.
fn withheld(id: &str, refusal: crate::preview::Refusal) -> String {
    to_json(&UiEvent::Preview {
        id: id.to_owned(),
        path: String::new(),
        text: None,
        refused: Some(refusal.as_str()),
    })
}

/// A `skill_info` reply withheld at the write: id-tied, no description.
fn withheld_skill(id: &str) -> String {
    to_json(&UiEvent::SkillInfo {
        id: id.to_owned(),
        status: "unavailable",
        description: None,
    })
}

/// The id of a frame that is a `preview` or `skill_info` command whose id is valid, for tying a refusal to it
/// (for example its path was refused). Nothing else of the frame is read or echoed.
fn preview_id_of(raw: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    if !matches!(value.get("type")?.as_str()?, "preview" | "skill_info") {
        return None;
    }
    let id = value.get("id")?.as_str()?;
    crate::protocol::valid_preview_id(id).then(|| id.to_owned())
}

mod headers;
pub(crate) mod prompt_pictures;
/// The CSP hash of the inline style in `ui/index.html`; exported for the integration tests only.
#[doc(hidden)]
pub use headers::INLINE_STYLE_HASH;
pub(crate) mod task_routes;

#[cfg(test)]
mod info_frame_tests {
    use super::info_frame;
    use crate::{models::Provider, protocol::PendingSwitch, turn_view::TurnView};

    #[cfg(unix)]
    #[tokio::test]
    async fn compact_admission_refuses_with_its_id_after_reserving_or_losing_queue_capacity() {
        use super::{CompactCode, CompactResult, ControlRoute, Controller, admit_compact, to_json};
        use crate::{child_owner, lifecycle::Handle, protocol::UiCommand};
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        use tokio::sync::mpsc;

        let (owner, child) = child_owner::pair(child_owner::Policy::default()).unwrap();
        assert!(child.publish(child_owner::State::Running { stop: None }));
        let task = tokio::spawn(std::future::pending());
        let abort = task.abort_handle();
        let mut handle = Handle::with_test_owner(owner, task);
        handle
            .published
            .send_modify(|facts| facts.can_compact = true);
        let (commands, mut queue) = mpsc::channel(1);
        handle.commands = commands;
        let controller = Controller::new(&handle, None);
        let expected = |id: &str| {
            vec![to_json(
                &CompactResult::new(id.into(), CompactCode::Unavailable).event(),
            )]
        };

        for (id, managed) in [("sealed", false), ("retired", true), ("driver-gone", false)] {
            let retired = Arc::new(AtomicBool::new(false));
            let route = if managed {
                ControlRoute::Managed(retired.clone())
            } else {
                ControlRoute::Legacy
            };
            handle.commands.try_send(UiCommand::Interrupt {}).unwrap();
            let mut reply = std::pin::pin!(admit_compact(&controller, &route, id.into()));
            assert!(futures_util::poll!(&mut reply).is_pending());
            match id {
                "sealed" => *controller.prompt_admission.lock().unwrap() = true,
                "retired" => retired.store(true, Ordering::Relaxed),
                _ => queue.close(),
            }
            assert_eq!(queue.try_recv().unwrap(), UiCommand::Interrupt {});
            assert_eq!(reply.await, expected(id));
            *controller.prompt_admission.lock().unwrap() = false;
            assert!(queue.try_recv().is_err());
        }
        abort.abort();
    }

    #[test]
    fn reattach_uses_current_picture_capability() {
        let info = r#"{"type":"task_info","model":"m1"}"#;
        for pictures in [false, true] {
            let turn = TurnView {
                pictures: Some(pictures),
                ..Default::default()
            };
            let frame: serde_json::Value = serde_json::from_str(&info_frame(info, &turn)).unwrap();
            assert_eq!(frame["pictures"], pictures);
        }
    }

    /// A socket that attaches after a change (a reload) is told the model in use, still the one
    /// the task started with, and what is still unanswered.
    #[test]
    fn a_reattach_after_a_switch_names_the_model_in_use_and_the_pending_request() {
        let info = r#"{"type":"task_info","model":"chatgpt-codex/gpt-6.2","provider":"chatgpt","switch_from":"chatgpt-codex/gpt-6.2"}"#;
        assert_eq!(info_frame(info, &TurnView::default()), info);
        let turn = TurnView {
            model: Some(("grok-sub/grok-4.7".to_owned(), Provider::Grok)),
            switches: vec![PendingSwitch {
                request: "r2".into(),
                model: "chatgpt-codex/gpt-6.2".into(),
            }],
            ..TurnView::default()
        };
        let frame: serde_json::Value = serde_json::from_str(&info_frame(info, &turn)).unwrap();
        assert_eq!(frame["model"], "grok-sub/grok-4.7");
        assert_eq!(frame["provider"], "grok");
        assert_eq!(frame["switch_from"], "chatgpt-codex/gpt-6.2");
        assert_eq!(
            frame["switch_pending"],
            serde_json::json!([{"request":"r2","model":"chatgpt-codex/gpt-6.2"}])
        );
    }
}
