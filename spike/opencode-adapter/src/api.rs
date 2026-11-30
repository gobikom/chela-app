use crate::sse;
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{Method, StatusCode, header},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use opencode_adapter::auth::{self, Auth};
use opencode_adapter::{
    map::{Frame, Map, SID, now, tokens},
    wire::{Input, Wire},
};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::{Mutex, broadcast};
use tower_http::cors::CorsLayer;

struct Session {
    map: Map,
    input: Input,
    sent: u64,
}
struct Api {
    session: Mutex<Session>,
    tx: broadcast::Sender<Value>,
    location: Value,
    version: String,
    created: u64,
}

pub fn router(wire: Wire, cwd: &str, auth: Arc<Auth>) -> (Router, tokio::task::JoinHandle<()>) {
    let Wire {
        mut child,
        mut events,
        start,
        input,
    } = wire;
    let mut map = Map::default();
    map.model = start["model"].as_str().unwrap_or("unknown").into();
    let state = Arc::new(Api {
        session: Mutex::new(Session {
            map,
            input,
            sent: 0,
        }),
        tx: broadcast::channel(256).0,
        location: json!({"directory":cwd,"project":{"id":"chela","directory":cwd,"canonical":cwd}}),
        version: format!("chela {}", start["version"].as_str().unwrap_or("unknown")),
        created: now(),
    });
    let reader = state.clone();
    tracing::info!("chela readiness confirmed");
    let worker = tokio::spawn(async move {
        while let Some(event) = events.next_event().await {
            let mut session = reader.session.lock().await;
            session.map.on_event(&event, &reader.tx);
            if session.map.gone {
                break;
            }
        }
        let status = tokio::time::timeout(Duration::from_secs(1), child.wait())
            .await
            .ok();
        let status = match status {
            Some(result) => result,
            None => {
                tracing::error!("stopping chela after transport failure or exit wait timeout");
                child.kill().await.and_then(|()| {
                    child.try_wait().and_then(|s| {
                        s.ok_or_else(|| std::io::Error::other("missing chela exit status"))
                    })
                })
            }
        };
        match status {
            Ok(status) => tracing::error!(%status, "chela child stopped"),
            Err(err) => tracing::error!(%err, "could not reap chela child"),
        }
    });
    let cors = CorsLayer::new()
        .allow_origin(auth::ORIGINS.map(|v| v.parse().unwrap()))
        .allow_methods([Method::GET, Method::HEAD, Method::POST])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);
    let app = Router::new()
        .route(
            "/api/event",
            get(|State(s): State<Arc<Api>>| async move { sse::stream(s.tx.subscribe()) }),
        )
        .route("/api/session/{sid}/permission/{request}/reply", post(reply))
        .route("/api/session/{sid}/interrupt", post(interrupt))
        .route("/api/session/{sid}/prompt", post(prompt))
        .route(
            "/api/session/{sid}/model",
            post(|| async { StatusCode::NOT_IMPLEMENTED }),
        )
        .route("/api/{*path}", get(read))
        .layer(cors)
        .layer(middleware::from_fn_with_state(auth, auth::guard))
        .with_state(state);
    (app, worker)
}

async fn read(State(s): State<Arc<Api>>, Path(path): Path<String>) -> Response {
    let map = &s.session.lock().await.map;
    let dir = &s.location["directory"];
    let session = || json!({"id":SID,"projectID":"chela","title":"Chela spike","location":{"directory":dir},"time":{"created":s.created,"updated":s.created},"agent":"chela","model":map.model_ref(),"cost":0,"tokens":tokens(&Value::Null)});
    let located = |data| json!({"location":s.location,"data":data});
    let model = || json!({"id":map.model,"modelID":map.model,"providerID":"chela","name":map.model,"capabilities":{"tools":true,"input":["text"],"output":["text"]},"variants":[],"time":{"released":0},"cost":[],"status":"active","enabled":true,"limit":{"context":0,"output":0}});
    let value = match path.as_str() {
        "info" if map.gone => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        "info" => {
            json!({"version":s.version,"hostname":"chela","pid":std::process::id(),"urls":[],"paths":{"tmp":"/tmp"}})
        }
        "location" => s.location.clone(),
        "project" => {
            json!([{"id":"chela","canonical":dir,"name":"Chela spike","time":{"created":s.created},"sandboxes":[]}])
        }
        "config" | "config/shell" | "worktree" => json!([]),
        "session" => json!({"data":[session()],"cursor":{}}),
        "session/active" => {
            if map.active {
                json!({"data":{SID:{"type":"running"}}})
            } else {
                json!({"data":{}})
            }
        }
        "session/ses_chela" => json!({"data":session()}),
        "session/ses_chela/message" => json!({"data":map.messages(),"cursor":{}}),
        "session/ses_chela/inbox" | "session/ses_chela/form" => json!({"data":[]}),
        "session/ses_chela/permission" => json!({"data":map.pending()}),
        "permission/request" => located(json!(map.pending())),
        "model" => located(json!([model()])),
        "model/default" => located(model()),
        "provider" => {
            located(json!([{"id":"chela","name":"Chela","package":"chela","activation":"enabled"}]))
        }
        "agent" => located(
            json!([{"id":"chela","name":"Chela","mode":"primary","hidden":false,"request":{"settings":{},"headers":{},"body":{}},"permissions":[]}]),
        ),
        "mcp/resource" => located(json!({"resources":[],"templates":[]})),
        "vcs" => located(json!({})),
        "command"
        | "skill"
        | "reference"
        | "integration"
        | "mcp"
        | "plugin"
        | "experimental/flag"
        | "experimental/usage/limits"
        | "websearch/provider"
        | "experimental/job"
        | "experimental/automation"
        | "form"
        | "inbox"
        | "shell" => located(json!([])),
        _ => {
            tracing::warn!("unsupported OpenCode GET route");
            return StatusCode::NOT_FOUND.into_response();
        }
    };
    Json(value).into_response()
}

async fn send(
    s: &mut Session,
    tx: &broadcast::Sender<Value>,
    frame: Frame,
    body: Value,
) -> Result<(), StatusCode> {
    if s.map.gone {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    s.map
        .send(frame, body, tx, &mut s.input)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)
}
async fn prompt(
    State(s): State<Arc<Api>>,
    Path(sid): Path<String>,
    Json(value): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    if sid != SID {
        return Err(StatusCode::NOT_FOUND);
    }
    let text = value["text"]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .ok_or(StatusCode::BAD_REQUEST)?;
    let mut session = s.session.lock().await;
    let id = value["id"]
        .as_str()
        .filter(|id| id.starts_with("msg_"))
        .map(str::to_owned)
        .unwrap_or_else(|| format!("msg_chela_user_{}", session.sent + 1));
    if session.map.history.iter().any(|m| m["id"] == id) {
        return Err(StatusCode::CONFLICT);
    }
    session.sent += 1;
    send(
        &mut session,
        &s.tx,
        Frame::Prompt { inbox: id.clone() },
        json!({"text":text}),
    )
    .await?;
    let time = json!({"created":now()});
    session
        .map
        .history
        .push(json!({"id":id,"time":time,"type":"user","text":text}));
    Ok(Json(
        json!({"data":{"id":id,"sessionID":SID,"time":time,"type":"user","payload":{"text":text},"delivery":"queue"}}),
    ))
}
async fn interrupt(
    State(s): State<Arc<Api>>,
    Path(sid): Path<String>,
) -> Result<StatusCode, StatusCode> {
    if sid != SID {
        return Err(StatusCode::NOT_FOUND);
    }
    let mut session = s.session.lock().await;
    send(&mut session, &s.tx, Frame::Interrupt, json!({})).await?;
    Ok(StatusCode::NO_CONTENT)
}
async fn reply(
    State(s): State<Arc<Api>>,
    Path((sid, request)): Path<(String, String)>,
    Json(value): Json<Value>,
) -> Result<StatusCode, StatusCode> {
    if sid != SID {
        return Err(StatusCode::NOT_FOUND);
    }
    let mut session = s.session.lock().await;
    let (body, valid, decision) = session
        .map
        .reply(&request, value["decision"].as_str().unwrap_or_default())
        .ok_or(StatusCode::NOT_FOUND)?;
    send(
        &mut session,
        &s.tx,
        Frame::Approval {
            request,
            reply: decision,
        },
        body,
    )
    .await?;
    Ok(if valid {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::BAD_REQUEST
    })
}
