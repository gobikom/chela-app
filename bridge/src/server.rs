//! axum front: `/ws` (guarded, one controller), `/healthz`, static UI fallback.
use crate::{
    Result,
    auth::Guard,
    child_owner::Observer,
    error,
    lifecycle::Handle,
    protocol::{MAX_TEXT, UiCommand, UiEvent, parse_command},
};
use axum::{
    Router,
    extract::{
        Request, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::{broadcast, mpsc, watch};
use tower_http::services::ServeDir;

struct App {
    guard: Arc<Guard>,
    controller: Arc<Controller>,
}

pub(crate) struct Controller {
    child: Observer,
    busy: AtomicBool,
    commands: mpsc::Sender<UiCommand>,
    events: broadcast::Sender<UiEvent>,
    stopped: watch::Sender<Option<String>>,
    approval: watch::Sender<bool>,
    closing: Arc<AtomicBool>,
}

impl Controller {
    pub(crate) fn new(handle: &Handle) -> Arc<Self> {
        Arc::new(Self {
            child: handle.child_observer(),
            busy: AtomicBool::new(false),
            commands: handle.commands.clone(),
            events: handle.events.clone(),
            stopped: handle.stopped.clone(),
            approval: handle.approval.clone(),
            closing: handle.closing.clone(),
        })
    }

    fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Relaxed)
    }

    fn managed_closed(&self) -> bool {
        self.is_closing()
            || self.commands.is_closed()
            || self.stopped.borrow().is_some()
            || self.child.claim_command().is_none()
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
        controller: Controller::new(handle),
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
pub(crate) fn guard_host(router: Router, guard: Arc<Guard>) -> Router {
    router.layer(middleware::from_fn_with_state(guard, host_only))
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
struct Slot(Arc<Controller>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::SeqCst);
    }
}

/// Widest frame that can still decode to a `MAX_TEXT` prompt: JSON escaping grows a
/// character up to six bytes (`\u00XX`), so a smaller cap would close the socket on a
/// legitimate prompt before `parse_command` could answer `bad_command`.
const MAX_FRAME: usize = MAX_TEXT * 6 + 1024;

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
        Controller::is_closing,
    )
}

fn controller_upgrade(
    controller: Arc<Controller>,
    protocol: String,
    upgrade: WebSocketUpgrade,
    closed: fn(&Controller) -> bool,
) -> Response {
    if closed(&controller) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if controller.busy.swap(true, Ordering::SeqCst) {
        tracing::warn!("rejected /ws upgrade: a controller is already connected");
        return StatusCode::CONFLICT.into_response(); // B4: one controller
    }
    let slot = Slot(controller);
    upgrade
        .protocols([protocol])
        .max_message_size(MAX_FRAME)
        .on_upgrade(move |socket| control(socket, slot, closed))
}

/// The stop frame for a controller that missed the live `agent_stopped` event.
fn stop_frame(app: &Controller) -> Option<String> {
    let reason = app.stopped.borrow().clone()?;
    Some(to_json(&UiEvent::AgentStopped { reason }))
}

/// The approval status as the latest value, read at send time (so a burst of changes coalesces
/// and a buffered older event can never put an older value after a newer one).
fn approval_frame(approval: &mut watch::Receiver<bool>) -> String {
    to_json(&UiEvent::ApprovalStatus {
        waiting: *approval.borrow_and_update(),
    })
}

async fn wait_for_close(controller: &Controller, closed: fn(&Controller) -> bool) {
    while !closed(controller) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn control(socket: WebSocket, slot: Slot, closed: fn(&Controller) -> bool) {
    // Close fences the whole controller, including initial or backpressured I/O.
    tokio::select! {
        biased;
        () = wait_for_close(&slot.0, closed) => {},
        () = serve_controller(socket, &slot, closed) => {},
    }
}

async fn serve_controller(mut socket: WebSocket, slot: &Slot, closed: fn(&Controller) -> bool) {
    let mut events = slot.0.events.subscribe();
    let mut approval = slot.0.approval.subscribe();
    // Subscribe first, then read the state: a stop is seen either way (a duplicate
    // `agent_stopped` is harmless, a missing one is not).
    if let Some(json) = stop_frame(&slot.0)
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
    loop {
        let replies: Vec<String> = tokio::select! {
            frame = socket.recv() => match frame {
                Some(Ok(Message::Text(raw))) => match parse_command(raw.as_str()) {
                    Ok(command) => match slot.0.commands.reserve().await {
                        Ok(permit) if !closed(&slot.0) => { permit.send(command); vec![] },
                        Ok(_) => break,
                        Err(_) => vec![error_json("agent_stopped")], // the driver is gone
                    },
                    Err(code) => vec![error_json(code)],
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
            event = events.recv() => match event {
                Ok(event) => vec![to_json(&event)],
                Err(broadcast::error::RecvError::Lagged(lost)) => {
                    tracing::warn!(lost, "controller lagged; events dropped");
                    // The dropped events may have held the stop: resend it from state.
                    let mut replies = vec![error_json("events_lost")];
                    replies.extend(stop_frame(&slot.0));
                    replies.push(approval_frame(&mut approval));
                    replies
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
        };
        for json in replies {
            if socket.send(Message::text(json)).await.is_err() {
                return;
            }
        }
    }
}

fn to_json(event: &UiEvent) -> String {
    serde_json::to_string(event).unwrap_or_else(|e| {
        tracing::error!("cannot serialize a UI event: {e}");
        error_json("serialize_failed")
    })
}

fn error_json(code: &str) -> String {
    serde_json::json!({"type":"error","code":code}).to_string()
}

pub(crate) mod task_routes;
