//! axum front: `/ws` (guarded, one controller), `/healthz`, static UI fallback.
use crate::{
    Result,
    auth::Guard,
    error,
    lifecycle::Handle,
    protocol::{MAX_TEXT, parse_command},
};
use axum::{
    Router,
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use std::{
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::{broadcast, mpsc};
use tower_http::services::ServeDir;

struct App {
    guard: Guard,
    busy: AtomicBool,
    commands: mpsc::Sender<crate::protocol::UiCommand>,
    events: broadcast::Sender<crate::protocol::UiEvent>,
}

/// B18: only a loopback address may be bound.
pub fn bind(addr: &str, port: u16) -> Result<std::net::TcpListener> {
    let ip: IpAddr = addr
        .parse()
        .map_err(|_| error(&format!("invalid bind address {addr:?}")))?;
    if !ip.is_loopback() {
        return Err(error(&format!("refusing non-loopback bind address {ip}")).into());
    }
    let listener = std::net::TcpListener::bind(SocketAddr::new(ip, port))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

pub fn router(handle: &Handle, guard: Guard, ui_dir: Option<PathBuf>) -> Router {
    let app = Arc::new(App {
        guard,
        busy: AtomicBool::new(false),
        commands: handle.commands.clone(),
        events: handle.events.clone(),
    });
    let router = Router::new()
        .route("/ws", get(ws))
        .route("/healthz", get(|| async { "ok" }))
        .with_state(app);
    match ui_dir {
        Some(dir) => router.fallback_service(ServeDir::new(dir)),
        None => router,
    }
}

/// Releases the single controller slot when the socket task ends.
struct Slot(Arc<App>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::SeqCst);
    }
}

async fn ws(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let protocol = match app.guard.check(&headers) {
        Ok(protocol) => protocol,
        Err(status) => return status.into_response(),
    };
    if app.busy.swap(true, Ordering::SeqCst) {
        return StatusCode::CONFLICT.into_response(); // B4: one controller
    }
    let slot = Slot(app.clone());
    upgrade
        .protocols([protocol])
        .max_message_size(MAX_TEXT + 1024)
        .on_upgrade(move |socket| control(socket, slot))
}

async fn control(mut socket: WebSocket, slot: Slot) {
    let mut events = slot.0.events.subscribe();
    loop {
        // Every arm yields at most one frame for this socket; `None` means nothing to send.
        let reply = tokio::select! {
            frame = socket.recv() => match frame {
                Some(Ok(Message::Text(raw))) => match parse_command(raw.as_str()) {
                    Ok(command) => match slot.0.commands.send(command).await {
                        Ok(()) => None,
                        Err(_) => break,
                    },
                    Err(code) => Some(error_json(code)),
                },
                Some(Ok(Message::Binary(_))) => Some(error_json("bad_command")),
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => None, // ping/pong are answered by axum
            },
            event = events.recv() => match event {
                Ok(event) => Some(serde_json::to_string(&event).unwrap_or_default()),
                Err(broadcast::error::RecvError::Lagged(_)) => Some(error_json("events_lost")),
                Err(broadcast::error::RecvError::Closed) => break,
            },
        };
        if let Some(json) = reply
            && socket.send(Message::text(json)).await.is_err()
        {
            break;
        }
    }
}

fn error_json(code: &str) -> String {
    serde_json::json!({"type":"error","code":code}).to_string()
}
