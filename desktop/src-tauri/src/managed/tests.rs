use super::*;
use crate::life::{Activated, Stop, TaskAdmission};
use chela_bridge::app::{Disposition, TaskCommand};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    time::{Duration, Instant},
};
use tokio::time::timeout;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error, Message, client::IntoClientRequest},
};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
const LIMIT: Duration = Duration::from_secs(5);

async fn connect(launch: &url::Url, path: &str) -> Result<Socket, Error> {
    let origin = launch.origin().ascii_serialization();
    let token = launch.fragment().unwrap().strip_prefix("t=").unwrap();
    let mut request = format!("ws://127.0.0.1:{}{path}", launch.port().unwrap())
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("origin", origin.parse().unwrap());
    request.headers_mut().insert(
        "sec-websocket-protocol",
        format!("chela.v1.{token}").parse().unwrap(),
    );
    timeout(LIMIT, connect_async(request))
        .await
        .unwrap()
        .map(|(socket, _)| socket)
}

async fn receive(socket: &mut Socket, matches: impl Fn(&Value) -> bool) -> Value {
    timeout(LIMIT, async {
        while let Some(frame) = socket.next().await {
            let frame = frame.unwrap();
            if frame.is_text() {
                let value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if matches(&value) {
                    return value;
                }
            }
        }
        panic!("management socket closed before expected event");
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "current_thread")]
async fn watches_the_exact_natural_exit_and_keeps_the_peer_routed() {
    let dir = tempfile::tempdir().unwrap();
    let assets = dir.path().join("assets");
    fs::create_dir(&assets).unwrap();
    let exe = dir.path().join("fixture");
    fs::write(&exe, r#"#!/bin/sh
for cwd do :; done
cd "$cwd" || exit 1
read -r _init && read -r _probe || exit 1
printf '%s\n' '{"type":"process_start","seq":0,"version":"1.50.0"}'
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
# Atomically distinguish the first instance. It exits only when the test releases it.
if mkdir first 2>/dev/null; then
    while [ ! -f release ]; do sleep 0.02; done
    exit 0
fi
while read -r _; do :; done
"#).unwrap();
    fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
    let managed = Managed::default();
    let config = || Config {
        chela: exe.clone(),
        cwd: dir.path().into(),
        model: "fixture".into(),
        port: 0,
        ui_dir: Some(assets.clone()),
        launch_env: None,
    };
    assert!(managed.prepare(TaskStart::default()).is_err());
    managed.start(config(), &[], None).unwrap();
    assert!(managed.start(config(), &[], None).is_err());
    let (launch, port) = managed.launch().unwrap();
    let launch = url::Url::parse(&launch).unwrap();
    assert_eq!(launch.port(), Some(port));
    assert_eq!(launch.query(), Some("tasks=1"));
    let life = Life::new(Startup::child_observation, ChildObservation::confirmed_gone);
    let pending = life
        .prepare(|| managed.prepare(TaskStart::default()))
        .unwrap()
        .unwrap();
    let first = life.initial_id().unwrap();
    let ready = pending.ready().await.unwrap();
    assert!(matches!(
        life.activate(|start| managed.attach(first, start, ready)),
        Activated::Published
    ));
    assert!(life.revealed());
    assert!(matches!(connect(&launch, "/ws").await,
        Err(Error::Http(response)) if response.status() == 404));
    let mut manager = connect(&launch, "/manage").await.unwrap();
    receive(&mut manager, |v| v["type"] == "snapshot").await;
    let create = Message::text(r#"{"type":"create","request":"0000000000000007"}"#);
    manager.send(create).await.unwrap();
    let dispatch = timeout(LIMIT, async {
        loop {
            if managed.has_queued() == Some(true) {
                break managed.take_command().unwrap();
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert!(
        matches!(dispatch.command(), TaskCommand::Create { request, .. } if request.value() == 7)
    );
    let TaskAdmission::Started(peer, pending) = life
        .prepare_task(7, || managed.prepare(TaskStart::default()))
        .unwrap()
    else {
        panic!("peer not admitted")
    };
    let ready = pending.ready().await.unwrap();
    assert!(matches!(
        life.activate_task(peer, |start| managed.attach(peer, start, ready)),
        Activated::Published
    ));
    assert!(matches!(connect(&launch, "/ws").await,
        Err(Error::Http(response)) if response.status() == 404));
    assert!(dispatch.complete(Disposition::Accepted));
    receive(&mut manager, |v| {
        v["type"] == "result" && v["disposition"] == "accepted"
    })
    .await;
    assert_eq!(managed.has_queued(), Some(false));
    assert!(managed.take_command().is_none());
    managed.publish(&life);
    let first_id = format!("{:016x}", first.value());
    let peer_id = format!("{:016x}", peer.value());
    receive(&mut manager, |v| {
        v["tasks"][0]["phase"] == "ready" && v["tasks"][1]["phase"] == "ready"
    })
    .await;
    let mut first_socket = connect(&launch, &format!("/task/{first_id}/ws"))
        .await
        .unwrap();
    receive(&mut first_socket, |v| v["type"] == "approval_status").await;
    let first_child = life.observe_task(first).unwrap();
    let peer_child = life.observe_task(peer).unwrap();
    fs::write(dir.path().join("release"), b"").unwrap();
    // Reap on the OS owner thread while this runtime cannot drain the socket.
    assert!(matches!(
        first_child.observe_until(Instant::now() + LIMIT),
        Teardown::Exited(status) if status.success()
    ));
    let mut observed = std::pin::pin!(managed.observe_terminal(&life, first));
    assert!(
        futures_util::poll!(&mut observed).is_pending(),
        "the managed observer published before the attached socket could drain"
    );
    receive(&mut first_socket, |v| v["type"] == "agent_stopped").await;
    timeout(LIMIT, observed).await.unwrap();
    let view = receive(&mut manager, |v| v["tasks"][0]["phase"] == "stopped").await;
    assert_eq!(
        view["tasks"],
        json!([
            {"task": first_id, "request": null, "phase": "stopped"},
            {"task": peer_id, "request": "0000000000000007", "phase": "ready"}
        ])
    );
    assert!(
        matches!(connect(&launch, &format!("/task/{first_id}/ws")).await,
        Err(Error::Http(response)) if response.status() == 404)
    );
    let peer_socket = connect(&launch, &format!("/task/{peer_id}/ws"))
        .await
        .unwrap();
    drop(peer_socket);
    assert!(!peer_child.confirmed_gone());
    // Cancel a still-live watcher via the session fence, not by stopping its child.
    tokio::time::timeout(Duration::from_secs(4), async {
        tokio::join!(managed.observe_terminal(&life, peer), async {
            tokio::task::yield_now().await;
            managed.close_listener();
        });
    })
    .await
    .unwrap();
    assert!(managed.launch().is_none());
    assert!(managed.prepare(TaskStart::default()).is_err());
    assert!(!peer_child.confirmed_gone());
    let (live, detached) = life.quit_with_detached();
    assert!(detached.is_empty());
    for stop in live {
        let Stop::Running(driver) = stop else {
            panic!("expected a running owner")
        };
        assert!(matches!(driver.stop().await, Teardown::Exited(_)));
    }
    assert!(peer_child.confirmed_gone());
}

#[tokio::test(flavor = "current_thread")]
async fn run_next_applies_without_holding_the_session_lock() {
    let dir = tempfile::tempdir().unwrap();
    let assets = dir.path().join("assets");
    fs::create_dir(&assets).unwrap();
    let managed = std::sync::Arc::new(Managed::default());
    assert_eq!(managed.run_next(|_| unreachable!("no session")), None);
    managed
        .start(
            Config {
                chela: dir.path().join("unused"),
                cwd: dir.path().into(),
                model: "fixture".into(),
                port: 0,
                ui_dir: Some(assets),
                launch_env: None,
            },
            &[],
            None,
        )
        .unwrap();
    let (launch, _) = managed.launch().unwrap();
    let launch = url::Url::parse(&launch).unwrap();
    let mut manager = connect(&launch, "/manage").await.unwrap();
    receive(&mut manager, |v| v["type"] == "snapshot").await;
    let create = Message::text(r#"{"type":"create","request":"0000000000000009"}"#);
    manager.send(create).await.unwrap();
    // The production apply path re-enters `Managed` (prepare, publish); a held
    // session guard would deadlock the acting thread, so run it off-thread and bound it.
    let (done, wait) = tokio::sync::oneshot::channel();
    let acting = managed.clone();
    std::thread::spawn(move || {
        let outcome = loop {
            if acting.has_queued() == Some(true) {
                break acting.run_next(|command| {
                    assert!(
                        matches!(command, TaskCommand::Create { request, .. } if request.value() == 9)
                    );
                    assert_eq!(acting.has_queued(), Some(false), "claimed, not queued");
                    Disposition::Accepted
                });
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        let _ = done.send(outcome);
    });
    let outcome = timeout(LIMIT, wait)
        .await
        .expect("run_next deadlocked")
        .expect("acting thread panicked");
    assert_eq!(outcome, Some(true));
    receive(&mut manager, |v| {
        v["type"] == "result" && v["disposition"] == "accepted"
    })
    .await;
    managed.close_listener();
}

/// A create naming a folder spawns chela in that canonical folder (`--cwd .` last, #196),
/// and the next snapshot lists it first in `recent_folders`, ahead of the launch folder (AC9, AC11).
#[tokio::test(flavor = "current_thread")]
async fn a_create_with_a_folder_spawns_there_and_becomes_the_most_recent() {
    let dir = tempfile::tempdir().unwrap();
    let assets = dir.path().join("assets");
    fs::create_dir(&assets).unwrap();
    let launch_dir = dir.path().join("launch");
    fs::create_dir(&launch_dir).unwrap();
    let target = tempfile::tempdir().unwrap();
    let canonical = fs::canonicalize(target.path()).unwrap();
    let record = dir.path().join("cwd.rec");
    let exe = dir.path().join("fixture");
    fs::write(
        &exe,
        format!(
            r#"#!/bin/sh
for cwd do :; done
printf '%s %s\n' "$cwd" "$(cd "$cwd" && pwd -P)" >> '{}'
read -r _init && read -r _probe || exit 1
printf '%s\n' '{{"type":"process_start","seq":0,"version":"1.50.0"}}'
printf '%s\n' '{{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}}'
while read -r _; do :; done
"#,
            record.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
    let managed = Managed::default();
    managed
        .start(
            Config {
                chela: exe.clone(),
                cwd: launch_dir.clone(),
                model: "fixture".into(),
                port: 0,
                ui_dir: Some(assets),
                launch_env: None,
            },
            &[],
            None,
        )
        .unwrap();
    let (launch, _) = managed.launch().unwrap();
    let launch = url::Url::parse(&launch).unwrap();
    let life = Life::new(Startup::child_observation, ChildObservation::confirmed_gone);
    let mut manager = connect(&launch, "/manage").await.unwrap();
    let first = receive(&mut manager, |v| v["type"] == "snapshot").await;
    assert_eq!(
        first["sandbox_choice"],
        json!(false),
        "no preset choice on Linux"
    );
    let create = json!({"type":"create","request":"0000000000000007",
        "folder": target.path().to_str().unwrap()});
    manager
        .send(Message::text(create.to_string()))
        .await
        .unwrap();
    let dispatch = timeout(LIMIT, async {
        loop {
            if managed.has_queued() == Some(true) {
                break managed.take_command().unwrap();
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let TaskCommand::Create { start, .. } = dispatch.command() else {
        panic!("create expected")
    };
    let start = start.as_ref().clone();
    let folder = start.folder.clone().expect("validated folder");
    assert_eq!(folder.path(), canonical);
    let pending = life
        .prepare(|| managed.prepare(start.clone()))
        .unwrap()
        .unwrap();
    let _ready = pending.ready().await.unwrap();
    managed.note_accepted(&folder);
    assert!(dispatch.complete(Disposition::Accepted));
    let recorded = fs::read_to_string(&record).unwrap();
    let expected = format!(". {}", canonical.display());
    assert_eq!(recorded.lines().last(), Some(expected.as_str()));
    managed.publish(&life);
    let view = receive(&mut manager, |v| {
        v["type"] == "snapshot" && v["recent_folders"].as_array().is_some_and(|r| r.len() == 2)
    })
    .await;
    let launch_canonical = fs::canonicalize(&launch_dir).unwrap();
    assert_eq!(
        view["recent_folders"],
        json!([
            chela_bridge::folder::display_for(&canonical),
            chela_bridge::folder::display_for(&launch_canonical)
        ])
    );
    managed.close_listener();
}
