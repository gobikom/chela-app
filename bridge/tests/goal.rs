//! Page socket to signed child stdin and back for chat goals.
#![cfg(unix)]
mod support;

use chela_bridge::protocol::{UiCommand, UiEvent};
use serde_json::{Value, json};
use std::time::Duration;
use support::{
    Rig, Ws, ask, attach_when_free, frame_until, next, next_until, rig_with_start, send,
};
use tokio::time::Instant;

const START: &str =
    r#"{"type":"process_start","seq":0,"version":"1.65.0","commands":["compact","goal"]}"#;

/// A child whose level can be changed: it reports what it was started with.
#[cfg(target_os = "macos")]
const SAFETY_START: &str = r#"{"type":"process_start","seq":0,"version":"1.65.0","commands":["goal"],"sandbox":"workspace-write","policy":"headless","confinement_active":true}"#;

const HELPERS: &str = r#"
    gate() {
        while [ ! -f "$REC.$1" ]; do sleep 0.02; done
    }
    record() {
        IFS= read -r line || exit 0
        printf '%s\n' "$line" >> "$REC"
        id=$(printf '%s' "$line" | sed 's/.*"id":"\([^"]*\)".*/\1/')
    }
"#;

async fn capable(body: &str) -> Rig {
    rig_with_start(&format!("{HELPERS}\n{body}"), START).await
}

async fn info(socket: &mut Ws) -> Value {
    frame_until(socket, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "task_info"
    })
    .await
    .expect("task_info was not sent")
}

fn result(request: &str, code: &str) -> Value {
    json!({"type":"goal_result","request":request,"code":code})
}

fn goal(text: &str) -> Value {
    json!({"type":"goal","state":"set","text":text,"saved":true})
}

fn no_goal() -> Value {
    json!({"type":"goal","state":"none"})
}

#[tokio::test]
async fn asks_at_start_and_after_a_reply_with_a_signed_show_command() {
    let rig = capable(
        r#"
        while :; do
          record
          case "$line" in
            *'"name":"goal"'*)
              gate answer
              printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
              printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}' ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{"type":"turn_start"}' '{"type":"text","text":"ok"}' '{"type":"turn_end","stop_reason":"done"}' ;;
          esac
        done
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    let first = info(&mut ws).await;
    assert!(
        first.get("goal").is_none(),
        "nothing known before the first answer"
    );
    assert_eq!(rig.recorded_count(1).await.len(), 1);
    rig.release("answer");
    assert_eq!(next(&mut ws).await, no_goal());

    let recorded = rig.recorded().clone();
    let mut signed = recorded[0].clone();
    let map = signed.as_object_mut().unwrap();
    assert_eq!(map.remove("epoch"), Some(json!(0)));
    assert_eq!(map.remove("n"), Some(json!(2))); // after the readiness probe
    assert!(
        map.remove("mac")
            .unwrap()
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(
        map.remove("id")
            .unwrap()
            .as_str()
            .unwrap()
            .starts_with("bridge-goal-")
    );
    assert_eq!(signed, json!({"type":"command","name":"goal","args":""}));

    send(&mut ws, r#"{"type":"prompt","text":"go"}"#).await;
    let recorded = rig.recorded_count(3).await;
    assert_eq!(recorded[1]["type"], "prompt");
    assert_eq!(recorded[2]["name"], "goal");
    assert_eq!(recorded[2]["args"], "");
    assert_eq!(recorded[2]["type"], "command");
}

#[tokio::test]
async fn only_one_show_command_waits_for_its_answer() {
    let rig = capable(
        r#"
        while :; do
          record
          case "$line" in
            *'"type":"prompt"'*)
              printf '%s\n' '{"type":"turn_start"}' '{"type":"turn_end","stop_reason":"done"}' ;;
          esac
        done
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    assert_eq!(rig.recorded_count(1).await[0]["name"], "goal");
    // Two replies end while the first show is unanswered. Each prompt is read after the reply before it, so
    // a second show would stand before the last prompt.
    for text in ["one", "two", "three"] {
        send(&mut ws, &json!({"type":"prompt","text":text}).to_string()).await;
        frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
            frame["type"] == "turn_ended"
        })
        .await
        .expect("the reply did not end");
    }
    let names: Vec<Value> = rig
        .recorded_count(4)
        .await
        .iter()
        .map(|frame| frame["type"].clone())
        .collect();
    assert_eq!(names, ["command", "prompt", "prompt", "prompt"]);
}

#[tokio::test]
async fn a_goal_change_is_trimmed_checked_holds_prompts_and_removes_with_clear() {
    let rig = capable(
        r#"
        goal_set=0
        while :; do
          record
          case "$line" in
            *'"name":"goal"'*)
              args=$(printf '%s' "$line" | sed 's/.*"args":"\([^"]*\)".*/\1/')
              case "$args" in
                "")
                  gate start
                  if [ "$goal_set" = 1 ]; then
                    printf '{"type":"goal_state","input_id":"%s","state":"set","text":"Sort photos","saved":true}\n' "$id"
                  else
                    printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
                  fi
                  printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}' ;;
                clear)
                  goal_set=0
                  printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
                  printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}' ;;
                *)
                  ( gate finish
                    printf '{"type":"goal_state","input_id":"%s","state":"set","text":"Sort photos","saved":true}\n' "$id"
                    printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}' ) &
                  goal_set=1 ;;
              esac ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{"type":"turn_start"}' '{"type":"turn_end","stop_reason":"done"}' ;;
          esac
        done
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    let before = info(&mut ws).await;
    assert!(before.get("goal").is_none());
    assert_eq!(rig.recorded_count(1).await.len(), 1);
    rig.release("start");
    assert_eq!(next(&mut ws).await, no_goal());

    send(
        &mut ws,
        r#"{"type":"set_goal","request":"r1","text":"  Sort photos  "}"#,
    )
    .await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded[1]["name"], "goal");
    assert_eq!(recorded[1]["args"], "Sort photos");
    assert_eq!(recorded[1]["type"], "command");
    // A live snapshot reports the outstanding change (and the goal last shown).
    let pending = info(&mut ws).await;
    assert_eq!(pending["goal_request"], "r1");
    assert_eq!(pending["goal"]["state"], "none");
    // A summary would answer with the same uncorrelated reply, so it is refused, before anything else waits.
    assert_eq!(
        ask(&mut ws, r#"{"type":"compact","request":"c1"}"#).await,
        json!({"type":"compact_result","request":"c1","code":"busy"})
    );
    // A second change is busy while the first waits, also when nothing else does.
    assert_eq!(
        ask(
            &mut ws,
            r#"{"type":"set_goal","request":"r2","text":"Other"}"#
        )
        .await,
        result("r2", "busy")
    );
    // Prompts are held while the change is outstanding; an interrupt still goes straight out.
    send(&mut ws, r#"{"type":"prompt","text":"held"}"#).await;
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    let recorded = rig.recorded_count(3).await;
    assert_eq!(recorded[2]["type"], "interrupt", "{recorded:?}");
    assert!(recorded.iter().all(|line| line["type"] != "prompt"));

    let mut events = rig.events().subscribe();
    rig.release("finish");
    assert_eq!(
        frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
            frame["type"] == "goal"
        })
        .await
        .expect("goal event"),
        goal("Sort photos")
    );
    assert_eq!(next(&mut ws).await, result("r1", "done"));
    let recorded = rig.recorded_count(4).await;
    assert_eq!(recorded[3]["type"], "prompt");
    assert_eq!(recorded[3]["text"], "held");
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"done"})
    );
    let mut got_end = false;
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Ok(event) = events.recv().await {
            if matches!(event, UiEvent::TurnEnded { .. }) {
                got_end = true;
                break;
            }
        }
    })
    .await
    .expect("the held prompt's turn ended");
    assert!(got_end);
    // The end of a reply asks again; the set goal comes back unchanged, so the UI gets no new event.
    let recorded = rig.recorded_count(5).await;
    assert_eq!(recorded[4]["name"], "goal");
    assert_eq!(recorded[4]["args"], "");
    assert_eq!(recorded.len(), 5);

    // Invalid texts are refused without another command reaching the child.
    for (request, text) in [
        ("blank", "   ".to_owned()),
        ("long", "a".repeat(2_001)),
        ("clear-word", "CLEAR".to_owned()),
    ] {
        let frame = json!({"type":"set_goal","request":request,"text":text}).to_string();
        assert_eq!(ask(&mut ws, &frame).await, result(request, "refused"));
    }
    assert_eq!(rig.recorded().len(), 5);

    // Remove sends "clear" and settles with the empty state.
    send(
        &mut ws,
        r#"{"type":"set_goal","request":"remove","text":""}"#,
    )
    .await;
    let deadline = Instant::now() + Duration::from_secs(5);
    assert_eq!(
        frame_until(&mut ws, deadline, |frame| frame["type"] == "goal")
            .await
            .expect("goal event"),
        no_goal()
    );
    assert_eq!(
        frame_until(&mut ws, deadline, |frame| frame["type"] == "goal_result")
            .await
            .expect("goal_result"),
        result("remove", "done")
    );
    let recorded = rig.recorded_count(6).await;
    assert_eq!(recorded[5]["args"], "clear");
}

#[tokio::test]
async fn a_change_is_busy_while_a_reply_runs_and_an_older_chela_offers_nothing() {
    let busy = capable(
        r#"
        while :; do
          record
          case "$line" in
            *'"name":"goal"'*)
              gate start
              printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
              printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}' ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{"type":"turn_start"}'
              gate end
              printf '%s\n' '{"type":"turn_end","stop_reason":"done"}' ;;
          esac
        done
        "#,
    )
    .await;
    let mut ws = busy.connect().await;
    info(&mut ws).await;
    assert_eq!(busy.recorded_count(1).await.len(), 1);
    busy.release("start");
    assert_eq!(next(&mut ws).await, no_goal());
    send(&mut ws, r#"{"type":"prompt","text":"work"}"#).await;
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    assert_eq!(
        ask(
            &mut ws,
            r#"{"type":"set_goal","request":"busy","text":"Sort photos"}"#
        )
        .await,
        result("busy", "busy")
    );
    assert_eq!(busy.recorded().len(), 2);
    busy.release("end");

    // An older chela lists goal, but answers without goal_state: no goal state, no second ask, unavailable.
    let old = rig_with_start(
        &format!(
            "{HELPERS}\n{}",
            r#"
        while :; do
          record
          case "$line" in
            *'"name":"goal"'*)
              printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}' ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{"type":"turn_start"}' '{"type":"turn_end","stop_reason":"done"}' ;;
          esac
        done
        "#
        ),
        START,
    )
    .await;
    let mut ws = old.connect().await;
    let first = info(&mut ws).await;
    assert!(first.get("goal").is_none());
    assert_eq!(old.recorded_count(1).await.len(), 1);
    send(&mut ws, r#"{"type":"prompt","text":"work"}"#).await;
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"done"})
    );
    assert_eq!(
        ask(
            &mut ws,
            r#"{"type":"set_goal","request":"old","text":"Sort photos"}"#
        )
        .await,
        result("old", "unavailable")
    );
    // Only the start show and that prompt reached the older child.
    let recorded = old.recorded().clone();
    assert_eq!(recorded.len(), 2, "{recorded:?}");
    assert_eq!(recorded[0]["name"], "goal");
    assert_eq!(recorded[1]["type"], "prompt");
    drop(ws);
    let mut ws = attach_when_free(&old).await;
    assert!(info(&mut ws).await.get("goal").is_none());
}

/// The page's gate hides these from the driver, so they are given to it directly.
#[tokio::test]
async fn the_driver_itself_refuses_a_stale_change_and_answers_a_repeated_one_once() {
    let rig = capable(
        r#"
        record
        printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
        printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}'
        record
        gate finish
        printf '{"type":"goal_state","input_id":"%s","state":"set","text":"Sort photos","saved":true}\n' "$id"
        printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(next(&mut ws).await, no_goal());
    let change = |request: &str, generation| UiCommand::SetGoal {
        request: request.into(),
        text: serde_json::from_value(json!("Sort photos")).unwrap(),
        generation,
    };
    rig.driver_command(change("stale", 1)).await;
    assert_eq!(next(&mut ws).await, result("stale", "busy"));

    rig.driver_command(change("twin", 0)).await;
    rig.driver_command(change("twin", 0)).await;
    assert_eq!(info(&mut ws).await["goal_request"], "twin");
    // The second copy got no answer of its own: the next one is for the change after it.
    rig.driver_command(change("barrier", 0)).await;
    assert_eq!(next(&mut ws).await, result("barrier", "busy"));
    rig.release("finish");
    assert_eq!(next(&mut ws).await, goal("Sort photos"));
    assert_eq!(next(&mut ws).await, result("twin", "done"));

    rig.driver_command(change("twin", 0)).await;
    send(&mut ws, r#"{"type":"prompt","text":"control"}"#).await;
    let recorded = rig.recorded_count(3).await;
    assert_eq!(recorded[1]["args"], "Sort photos");
    assert_eq!(recorded[2]["type"], "prompt");
}

#[tokio::test]
async fn a_change_is_busy_from_the_moment_a_prompt_is_written() {
    let rig = capable(
        r#"
        record
        printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
        printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}'
        cat >> "$REC"
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(next(&mut ws).await, no_goal());
    // chela has the prompt but has not said that a reply began.
    send(&mut ws, r#"{"type":"prompt","text":"go"}"#).await;
    assert_eq!(rig.recorded_count(2).await[1]["type"], "prompt");
    assert_eq!(
        ask(
            &mut ws,
            r#"{"type":"set_goal","request":"early","text":"Sort photos"}"#
        )
        .await,
        result("early", "busy")
    );
}

#[tokio::test]
async fn a_process_end_settles_an_outstanding_change_as_unknown_before_stopping() {
    let rig = capable(
        r#"
        while :; do
          record
          case "$line" in
            *'"name":"goal"'*)
              args=$(printf '%s' "$line" | sed 's/.*"args":"\([^"]*\)".*/\1/')
              if [ -z "$args" ]; then
                gate start
                printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
                printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}'
              else
                printf '%s\n' '{"type":"process_end"}'
                exit 0
              fi ;;
          esac
        done
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(rig.recorded_count(1).await.len(), 1);
    rig.release("start");
    assert_eq!(next(&mut ws).await, no_goal());
    send(
        &mut ws,
        r#"{"type":"set_goal","request":"lost","text":"Sort photos"}"#,
    )
    .await;
    let deadline = Instant::now() + Duration::from_secs(5);
    assert_eq!(
        frame_until(&mut ws, deadline, |frame| frame["type"] == "goal_result")
            .await
            .expect("goal_result"),
        result("lost", "unknown")
    );
    assert_eq!(
        frame_until(&mut ws, deadline, |frame| frame["type"] == "agent_stopped")
            .await
            .expect("agent_stopped"),
        json!({"type":"agent_stopped","reason":"chela_ended"})
    );
    assert!(rig.recorded().len() >= 2);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_replacement_child_starts_from_nothing_known_and_is_asked_again() {
    use chela_bridge::wire::SandboxPreset::ReadOnly;
    use support::rig_with_safety_start;

    let rig = rig_with_safety_start(
        &format!(
            "{HELPERS}\n{}",
            r#"
        second=
        for a in "$@"; do [ "$a" = read-only ] && second=1; done
        while :; do
            record
            case "$line" in
              *'"name":"goal"'*)
                if [ -n "$second" ]; then
                    gate second
                    printf '{"type":"goal_state","input_id":"%s","state":"set","text":"Second goal","saved":true}\n' "$id"
                else
                    gate first
                    printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
                fi
                printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}' ;;
            esac
        done
        "#
        ),
        SAFETY_START,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(rig.recorded_count(1).await.len(), 1);
    rig.release("first");
    assert_eq!(
        frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
            frame["type"] == "goal"
        })
        .await
        .expect("goal event"),
        no_goal()
    );

    rig.driver_command(UiCommand::SetSafety {
        sandbox: ReadOnly,
        ask: false,
        confirm_allow_all: false,
        tighten: false,
        id: Some(1),
    })
    .await;
    // The second child's show is recorded, and its answer waits on the gate.
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded.len(), 2, "{recorded:?}");
    assert_eq!(recorded[1]["name"], "goal");
    assert_eq!(recorded[1]["args"], "");
    // Nothing is known about the replacement child until it answers.
    let snapshot = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "task_info" && frame.get("goal").is_none()
    })
    .await
    .expect("replacement task_info without a goal");
    assert!(snapshot.get("goal").is_none());
    assert!(snapshot.get("goal_request").is_none());

    rig.release("second");
    let event = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "goal"
    })
    .await
    .expect("goal event from the replacement");
    assert_eq!(event["state"], "set");
    assert_eq!(event["text"], "Second goal");
    assert_eq!(event["saved"], true);
    assert_eq!(rig.recorded().len(), 2);
}

#[tokio::test]
async fn a_failed_goal_show_write_is_not_a_task_write_failure() {
    // Its stdin is closed before the bridge hears of the start, so the show cannot be written.
    let rig = rig_with_start(
        r#"
        exec 0<&-
# then start
        while [ ! -f "$REC.go" ]; do sleep 0.02; done
        printf '%s\n' '{"type":"error","fatal":true,"code":"server_error"}'
        printf '%s\n' '{"type":"process_end"}'
        exit 0
        "#,
        START,
    )
    .await;
    let mut ws = rig.connect().await;
    rig.release("go");
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut seen = Vec::new();
    loop {
        let frame = next_until(&mut ws, deadline)
            .await
            .expect("the fatal error and the stop");
        seen.push(frame.clone());
        if frame["type"] == "agent_stopped" {
            break;
        }
    }
    let errors: Vec<&Value> = seen.iter().filter(|f| f["type"] == "error").collect();
    assert_eq!(errors, [&json!({"type":"error","code":"server_error"})]);
    assert_eq!(seen.last().unwrap()["reason"], "chela_ended");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_hurried_safety_change_replaces_the_child_and_settles_the_goal_change_once() {
    use chela_bridge::wire::SandboxPreset::ReadOnly;
    use support::rig_with_safety_start;

    let rig = rig_with_safety_start(
        &format!(
            "{HELPERS}\n{}",
            r#"
        second=
        for a in "$@"; do [ "$a" = read-only ] && second=1; done
        while :; do
          record
          case "$line" in
            *'"name":"goal"'*)
              args=$(printf '%s' "$line" | sed 's/.*"args":"\([^"]*\)".*/\1/')
              if [ -n "$second" ]; then
                printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
                printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}'
              elif [ -n "$args" ]; then
                : # never answers a goal change
              else
                gate first
                printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
                printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}'
              fi ;;
          esac
        done
        "#
        ),
        SAFETY_START,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(rig.recorded_count(1).await.len(), 1);
    rig.release("first");
    let deadline = Instant::now() + Duration::from_secs(5);
    assert_eq!(
        frame_until(&mut ws, deadline, |frame| frame["type"] == "goal")
            .await
            .expect("goal event"),
        no_goal()
    );

    send(
        &mut ws,
        r#"{"type":"set_goal","request":"r1","text":"Sort photos"}"#,
    )
    .await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded.len(), 2, "{recorded:?}");
    assert_eq!(recorded[1]["args"], "Sort photos");
    let deadline = Instant::now() + Duration::from_secs(5);

    rig.driver_command(UiCommand::SetSafety {
        sandbox: ReadOnly,
        ask: false,
        confirm_allow_all: false,
        tighten: false,
        id: Some(1),
    })
    .await;
    rig.driver_command(UiCommand::SafetyNow {}).await;

    let mut results = Vec::new();
    loop {
        let frame = next_until(&mut ws, deadline)
            .await
            .expect("the safety change");
        if frame["type"] == "safety_changed" {
            break;
        }
        if frame["type"] == "goal_result" {
            results.push(frame);
        }
    }
    assert_eq!(results, [result("r1", "unknown")]);
    // The replacement child was started and asked for its own goal.
    let recorded = rig.recorded_count(3).await;
    assert_eq!(recorded.len(), 3, "{recorded:?}");
    assert_eq!(recorded[2]["name"], "goal");
    assert_eq!(recorded[2]["args"], "");
}

/// Without "change now" a new level waits for the goal change, which is answered first.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_safety_change_waits_for_an_open_goal_change() {
    use chela_bridge::wire::SandboxPreset::ReadOnly;
    use support::rig_with_safety_start;

    let rig = rig_with_safety_start(
        &format!(
            "{HELPERS}\n{}",
            r#"
        second=
        for a in "$@"; do [ "$a" = read-only ] && second=1; done
        while :; do
          record
          case "$line" in
            *'"args":""'*)
              [ "$second" = 1 ] || gate start
              printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id" ;;
            *'"name":"goal"'*)
              gate answer
              printf '{"type":"goal_state","input_id":"%s","state":"set","text":"Sort photos","saved":true}\n' "$id" ;;
          esac
          printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}'
        done
        "#
        ),
        SAFETY_START,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(rig.recorded_count(1).await.len(), 1);
    rig.release("start");
    let deadline = Instant::now() + Duration::from_secs(10);
    assert_eq!(
        frame_until(&mut ws, deadline, |frame| frame["type"] == "goal")
            .await
            .expect("goal event"),
        no_goal()
    );
    send(
        &mut ws,
        r#"{"type":"set_goal","request":"r1","text":"Sort photos"}"#,
    )
    .await;
    let recorded = rig.recorded_count(2).await;
    assert_eq!(recorded.len(), 2, "{recorded:?}");
    assert_eq!(recorded[1]["args"], "Sort photos");

    rig.driver_command(UiCommand::SetSafety {
        sandbox: ReadOnly,
        ask: false,
        confirm_allow_all: false,
        tighten: false,
        id: Some(1),
    })
    .await;
    // Its answer proves the driver has already dealt with the safety change before it.
    rig.driver_command(UiCommand::SetGoal {
        request: "r2".into(),
        text: serde_json::from_value(json!("Sort music")).unwrap(),
        generation: 0,
    })
    .await;

    let mut results = Vec::new();
    loop {
        let frame = next_until(&mut ws, deadline)
            .await
            .expect("the safety change");
        if frame["type"] == "safety_changed" {
            break;
        }
        if frame["type"] == "goal_result" {
            if frame["request"] == "r2" {
                rig.release("answer");
            }
            results.push(frame);
        }
    }
    assert_eq!(results.len(), 2, "{results:?}");
    assert_eq!(results[0]["request"], "r2");
    assert_eq!(results[1], result("r1", "done"));
}

#[tokio::test]
async fn closing_the_task_settles_an_open_goal_change_as_unknown() {
    let rig = capable(
        r#"
        while :; do
          record
          case "$line" in
            *'"args":""'*)
              gate start
              printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id"
              printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}' ;;
          esac
        done
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.release("start");
    assert_eq!(next(&mut ws).await, no_goal());
    send(
        &mut ws,
        r#"{"type":"set_goal","request":"open","text":"Sort photos"}"#,
    )
    .await;
    assert_eq!(rig.recorded_count(2).await.len(), 2);

    let mut events = rig.events().subscribe();
    rig.finish().await;
    let mut results = Vec::new();
    while let Ok(event) = events.try_recv() {
        let event = serde_json::to_value(event).unwrap();
        if event["type"] == "goal_result" {
            results.push(event);
        }
    }
    assert_eq!(results, [result("open", "unknown")]);
}

#[tokio::test]
async fn a_page_that_attaches_later_is_told_how_the_last_change_ended() {
    let rig = capable(
        r#"
        while :; do
          record
          case "$line" in
            *'"args":""'*)
              gate start
              printf '{"type":"goal_state","input_id":"%s","state":"none"}\n' "$id" ;;
            *)
              printf '{"type":"goal_state","input_id":"%s","state":"set","text":"Sort photos","saved":true}\n' "$id" ;;
          esac
          printf '%s\n' '{"type":"command_reply","command":"goal","code":"ok"}'
        done
        "#,
    )
    .await;
    let mut ws = rig.connect().await;
    assert!(info(&mut ws).await.get("goal_result").is_none());
    rig.release("start");
    assert_eq!(next(&mut ws).await, no_goal());
    send(
        &mut ws,
        r#"{"type":"set_goal","request":"r1","text":"Sort photos"}"#,
    )
    .await;
    let deadline = Instant::now() + Duration::from_secs(5);
    assert_eq!(
        frame_until(&mut ws, deadline, |frame| frame["type"] == "goal_result")
            .await
            .expect("goal_result"),
        result("r1", "done")
    );
    drop(ws);
    let mut ws = attach_when_free(&rig).await;
    assert_eq!(
        info(&mut ws).await["goal_result"],
        json!({"request":"r1","code":"done"})
    );
}
