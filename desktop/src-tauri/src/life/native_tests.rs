use super::{Activated, Life, Stop, TaskAdmission, drain_stops};
use chela_bridge::app::{ChildObservation, Config, Startup, TaskServer, TaskStart, Teardown};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::Path,
    time::{Duration, Instant},
};

#[tokio::test]
async fn quit_can_stop_a_live_peer_and_observe_a_detached_close() {
    let scratch = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let fixture = scratch.path().join("fixture-chela");
    fs::write(
        &fixture,
        r#"#!/bin/sh
for directory do :; done
cd "$directory" || exit 1
IFS= read -r _init && IFS= read -r _probe || exit 1
printf '%s\n' "$$" >> owned-pids
printf '%s\n' '{"type":"process_start","seq":0,"version":"1.50.0"}'
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
while IFS= read -r _command; do :; done
"#,
    )
    .unwrap();
    fs::set_permissions(&fixture, fs::Permissions::from_mode(0o700)).unwrap();
    let ui = scratch.path().join("ui");
    fs::create_dir(&ui).unwrap();
    let config = Config {
        chela: fixture,
        cwd: scratch.path().into(),
        model: "fixture".into(),
        port: 0,
        ui_dir: Some(ui.clone()),
        launch_env: None,
    };
    let (server, owner) = TaskServer::bind(ui).unwrap();
    let life = Life::new(Startup::child_observation, ChildObservation::confirmed_gone);
    let first = life
        .prepare(|| server.prepare(&config, TaskStart::default()))
        .unwrap()
        .unwrap();
    let first_id = life.initial_id().unwrap();
    let ready = first.ready().await.unwrap();
    assert!(matches!(
        life.activate(|start| {
            server
                .attach(first_id.value(), true, start, ready)
                .map_err(|refused| Box::new((refused.startup, refused.error.to_string())))
        }),
        Activated::Published
    ));
    assert!(life.revealed());
    let TaskAdmission::Started(second_id, second) = life
        .prepare_task(7, || server.prepare(&config, TaskStart::default()))
        .unwrap()
    else {
        panic!("no second child");
    };
    let ready = second.ready().await.unwrap();
    assert!(matches!(
        life.activate_task(second_id, |start| {
            server
                .attach(second_id.value(), false, start, ready)
                .map_err(|refused| Box::new((refused.startup, refused.error.to_string())))
        }),
        Activated::Published
    ));
    let pids = fs::read_to_string(scratch.path().join("owned-pids")).unwrap();
    let pids: Vec<u32> = pids.lines().map(|pid| pid.parse().unwrap()).collect();
    assert_eq!(pids.len(), 2);
    assert_ne!(pids[0], pids[1]);
    assert!(
        pids.iter()
            .all(|pid| Path::new(&format!("/proc/{pid}")).exists())
    );

    let (_, Stop::Running(closing_driver)) = life.close_task(first_id.value()).unwrap() else {
        panic!("Close did not detach the first running child");
    };
    let (stops, closing) = life.quit_with_detached();
    let [detached] = closing.as_slice() else {
        panic!("Quit did not retain only the detached child");
    };
    assert!(matches!(
        detached.observe_until(Instant::now()),
        Teardown::TimedOut
    ));
    closing_driver.request_child_stop();
    let deadline = Instant::now() + Duration::from_secs(4);
    let outcomes = drain_stops(
        stops,
        deadline,
        |stop| match stop {
            Stop::Running(driver) => driver.request_child_stop(),
            _ => panic!("expected the second running child"),
        },
        || {
            owner.close();
            server.shutdown_blocking();
        },
        |stop, deadline| match stop {
            Stop::Running(driver) => driver.stop_until(deadline),
            _ => panic!("expected the second running child"),
        },
    );
    assert!(matches!(outcomes.as_slice(), [Teardown::Exited(_)]));
    assert!(matches!(
        detached.observe_until(deadline),
        Teardown::Exited(_)
    ));
    assert!(
        pids.iter()
            .all(|pid| !Path::new(&format!("/proc/{pid}")).exists())
    );
    let (stops, closing) = life.quit_with_detached();
    assert!(stops.is_empty() && closing.is_empty());
}
