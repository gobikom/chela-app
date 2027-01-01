//! Model choice in the managed session (plan item 2, D2 tests): the catalog published in the
//! snapshot, the `apply` re-check, and the chosen id reaching chela as `$7`.
use super::*;
use crate::life::Life;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{fs, os::unix::fs::PermissionsExt, path::Path, time::Duration};
use tokio::time::timeout;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

pub(super) type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
pub(super) const LIMIT: Duration = Duration::from_secs(5);

pub(super) async fn manage(managed: &Managed) -> Socket {
    let (launch, _) = managed.launch().unwrap();
    let launch = url::Url::parse(&launch).unwrap();
    let token = launch.fragment().unwrap().strip_prefix("t=").unwrap();
    let mut request = format!("ws://127.0.0.1:{}/manage", launch.port().unwrap())
        .into_client_request()
        .unwrap();
    let headers = request.headers_mut();
    headers.insert(
        "origin",
        launch.origin().ascii_serialization().parse().unwrap(),
    );
    headers.insert(
        "sec-websocket-protocol",
        format!("chela.v1.{token}").parse().unwrap(),
    );
    timeout(LIMIT, connect_async(request))
        .await
        .unwrap()
        .unwrap()
        .0
}

pub(super) async fn receive(socket: &mut Socket, matches: impl Fn(&Value) -> bool) -> Value {
    timeout(LIMIT, async {
        while let Some(frame) = socket.next().await {
            let frame = frame.unwrap();
            if frame.is_text() {
                let value: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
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

/// A fake chela that records its argv `$7` (the model) and then idles. It does not answer
/// `doctor`, the capability probe a task start runs first.
pub(super) fn fixture(dir: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let record = dir.join("model.rec");
    let exe = dir.join("fixture");
    fs::write(
        &exe,
        format!(
            r#"#!/bin/sh
[ "$1" = doctor ] && exit 2
printf '%s\n' "$7" >> '{}'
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
    (exe, record)
}

pub(super) fn config(dir: &Path, exe: &Path, model: &str) -> Config {
    let assets = dir.join("assets");
    fs::create_dir_all(&assets).unwrap();
    let work = dir.join("work");
    fs::create_dir_all(&work).unwrap();
    Config {
        chela: exe.to_owned(),
        cwd: work,
        model: model.into(),
        port: 0,
        ui_dir: Some(assets),
        launch_env: None,
    }
}

pub(super) fn life() -> Life<Startup, TaskDriver, ChildObservation> {
    Life::new(Startup::child_observation, ChildObservation::confirmed_gone)
}

#[test]
fn the_session_catalog_needs_valid_extras_and_tolerates_a_legacy_default() {
    let config = |model: &str| Config {
        chela: "/c".into(),
        cwd: "/w".into(),
        model: model.into(),
        port: 0,
        ui_dir: None,
        launch_env: None,
    };
    let silent = |line: &str| panic!("unexpected warning: {line}");
    let extras = vec!["chatgpt-codex/gpt-6.2".to_owned()];
    let offered = catalog(&config("agent/claude-sonnet-5"), &extras, &[], &[], silent).unwrap();
    assert_eq!(offered.len(), 2);
    assert_eq!(
        catalog(&config("glm-5.2"), &[], &[], &[], silent)
            .unwrap()
            .len(),
        1
    );
    // Legacy: a default the stricter id rule refuses still launches, with no choice, and says
    // so once in fixed text that never names the id.
    let mut warned = Vec::new();
    let legacy = catalog(&config("my secret-model"), &[], &[], &[], |line| {
        warned.push(line)
    })
    .unwrap();
    assert!(legacy.is_empty());
    assert_eq!(
        warned,
        ["chela-app: config.json model is not a catalog id; model choice is off\n"]
    );
    assert!(!warned[0].contains("secret"));
    // With extras, nothing is dropped silently: the start fails instead, in fixed text.
    let err = catalog(&config("my secret-model"), &extras, &[], &[], silent).unwrap_err();
    assert!(!err.to_string().contains("secret"), "{err}");
    assert!(catalog(&config("m"), &["-x".to_owned()], &[], &[], silent).is_err());
    let eight: Vec<String> = (0..8).map(|i| format!("m{i}")).collect();
    assert!(catalog(&config("m"), &eight, &[], &[], silent).is_err());
}

/// The snapshot lists the catalog; a create naming an offered model spawns chela with it as
/// `$7`; an id outside the session's catalog fails the `apply` re-check (D2, AC4, AC6, AC7).
#[tokio::test(flavor = "current_thread")]
async fn an_offered_model_is_published_rechecked_and_spawned() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, record) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(
            config(dir.path(), &exe, "agent/claude-sonnet-5"),
            &["glm-5.2".to_owned()],
            None,
        )
        .unwrap();
    let life = life();
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| {
        v["type"] == "snapshot" && v["default_model"].is_string()
    })
    .await;
    assert_eq!(
        snapshot["models"],
        json!([{"id":"agent/claude-sonnet-5","provider":"claude_code"},
               {"id":"glm-5.2","provider":"zai"}])
    );
    assert_eq!(snapshot["default_model"], "agent/claude-sonnet-5");

    let create = json!({"type":"create","request":"0000000000000007","model":"glm-5.2"});
    socket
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
    let model = start.model.clone().expect("an offered model");
    assert!(managed.offers(&model));
    // An id from another catalog is not this session's: `apply` denies it.
    let foreign = Catalog::new("glm-6", &[]).unwrap();
    assert!(!managed.offers(foreign.default_model().unwrap()));
    let pending = life
        .prepare(|| managed.prepare(start.clone()))
        .unwrap()
        .unwrap();
    let _ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
    assert!(dispatch.complete(Disposition::Accepted));
    // The launch task (none here) keeps `config.model`; this one got the chosen id.
    assert_eq!(fs::read_to_string(&record).unwrap(), "glm-5.2\n");
    managed.close_listener();
}

/// A legacy `model` gives an empty list and `default_model: null`; any chosen model is refused
/// by the carrier before it reaches the application (D2.4).
#[tokio::test(flavor = "current_thread")]
async fn a_legacy_default_offers_no_models() {
    let dir = tempfile::tempdir().unwrap();
    let (exe, _) = fixture(dir.path());
    let managed = Managed::default();
    managed
        .start(config(dir.path(), &exe, "legacy model"), &[], None)
        .unwrap();
    let life = life();
    let mut socket = manage(&managed).await;
    managed.publish(&life);
    let snapshot = receive(&mut socket, |v| v["type"] == "snapshot").await;
    assert_eq!(snapshot["models"], json!([]));
    assert_eq!(snapshot["default_model"], Value::Null);
    let create = json!({"type":"create","request":"0000000000000007","model":"legacy"});
    socket
        .send(Message::text(create.to_string()))
        .await
        .unwrap();
    let rejected = receive(&mut socket, |v| v["type"] == "rejected").await;
    assert_eq!(rejected["reason"], "model_not_offered");
    assert_eq!(managed.has_queued(), Some(false));
    managed.close_listener();
}

/// One start runs `chela doctor` once, before the lifecycle lock: with its answer (or none, from
/// a doctor that never ends) in [`TaskStart::checked`], `prepare` does not run it again. A lack
/// of an answer is not remembered, so without `checked` the second case would count two runs.
#[tokio::test(flavor = "current_thread")]
async fn a_start_runs_doctor_once_and_not_again_under_the_lock() {
    for (doctor, answered, wait) in [
        (r#"printf '{"allow_set_model":true}'; exit 0"#, true, LIMIT),
        // Long enough for the script to write its line first, also on a busy machine.
        ("exec sleep 30", false, LIMIT),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (exe, _record) = fixture(dir.path());
        let runs = dir.path().join("doctor.rec");
        let script = fs::read_to_string(&exe).unwrap().replace(
            r#"[ "$1" = doctor ] && exit 2"#,
            &format!(
                "if [ \"$1\" = doctor ]; then echo run >> '{}'; {doctor}; fi",
                runs.display()
            ),
        );
        fs::write(&exe, script).unwrap();
        let managed = Managed::default();
        managed
            .start(config(dir.path(), &exe, "agent/claude-sonnet-5"), &[], None)
            .unwrap();
        let checked = managed.check_chela(wait);
        assert_eq!(
            checked.as_ref().map(ChelaCheck::answered),
            Some(answered),
            "{doctor}"
        );
        let start = TaskStart {
            checked: checked.clone(),
            ..managed.launch_start_checked(checked)
        };
        let life = life();
        let pending = life
            .prepare(|| managed.prepare(start.clone()))
            .unwrap()
            .unwrap();
        let _ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
        let ran = fs::read_to_string(&runs)
            .unwrap_or_else(|e| panic!("doctor did not run at all ({doctor}): {e}"));
        assert_eq!(ran, "run\n", "doctor must run once ({doctor})");
    }
}
