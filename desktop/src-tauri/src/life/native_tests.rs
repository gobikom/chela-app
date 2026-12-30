use super::{Activated, Life, Stop, TaskAdmission, drain_stops, native_fixture};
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
    let ui = scratch.path().join("ui");
    fs::create_dir(&ui).unwrap();
    let config = Config {
        chela: native_fixture(),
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
    let (stops, mut closing) = life.quit_with_detached();
    assert_eq!(
        closing.len(),
        1,
        "Quit did not retain only the detached child"
    );
    let detached = closing.remove(0);
    assert!(matches!(
        detached.observe_until(Instant::now()),
        Teardown::TimedOut
    ));
    let (outcomes, detached_end) = tokio::task::spawn_blocking(move || {
        // The blocking Quit wait must not take the runtime off the drivers that
        // deliver end/interrupt and EOF to these cooperative children.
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
        (outcomes, detached.observe_until(deadline))
    })
    .await
    .unwrap();
    assert!(matches!(outcomes.as_slice(), [Teardown::Exited(status)] if status.success()));
    assert!(matches!(detached_end, Teardown::Exited(status) if status.success()));
    assert!(
        pids.iter()
            .all(|pid| !Path::new(&format!("/proc/{pid}")).exists())
    );
    let (stops, closing) = life.quit_with_detached();
    assert!(stops.is_empty() && closing.is_empty());
}
