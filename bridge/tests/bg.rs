//! Page socket to signed child stdin and back for background lists and stops.
#![cfg(unix)]
mod support;

use serde_json::{Value, json};
use std::time::Duration;
use support::{Rig, Ws, frame_until, next, next_any_until, rig_with_start_poll, send, wait_until};
use tokio::time::Instant;

const START: &str = r#"{"type":"process_start","seq":0,"version":"1.65.0","commands":["bg"]}"#;
const STOP_START: &str =
    r#"{"type":"process_start","seq":0,"version":"1.65.0","commands":["bg","bg_stop"]}"#;
#[cfg(target_os = "macos")]
const SAFETY_START: &str = r#"{"type":"process_start","seq":0,"version":"1.65.0","commands":["bg","bg_stop"],"sandbox":"workspace-write","policy":"headless","confinement_active":true}"#;

const TARGET: &str = "monitor:session:m1:100";
const LONG: Duration = Duration::from_secs(3600);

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

async fn bg_rig(body: &str, start: &str, poll: Duration, stop: Duration) -> Rig {
    rig_with_start_poll(&format!("{HELPERS}\n{body}"), start, poll, stop).await
}

async fn info(socket: &mut Ws) -> Value {
    frame_until(socket, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "task_info"
    })
    .await
    .expect("task_info was not sent")
}

/// Read frames until `done`, returning all of them including the last.
async fn frames_until(
    socket: &mut Ws,
    deadline: Instant,
    done: impl Fn(&Value) -> bool,
) -> Vec<Value> {
    let mut out = Vec::new();
    loop {
        let frame = next_any_until(socket, deadline)
            .await
            .expect("timed out waiting for a UI frame");
        out.push(frame.clone());
        if done(&frame) {
            return out;
        }
    }
}

fn commands_named(rig: &Rig, name: &str) -> Vec<Value> {
    rig.recorded()
        .into_iter()
        .filter(|frame| frame["type"] == "command" && frame["name"] == name)
        .collect()
}

fn monitor_state(target: &str, label: &str) -> String {
    format!(
        r#"{{"type":"bg_state","input_id":"%s","state":"ok","items":[{{"kind":"monitor","id":"m1","label":"{label}","age_secs":10,"source":"session","target":"{target}"}}],"queued":0,"omitted":0}}\n"#
    )
}

#[tokio::test]
async fn asks_at_start_and_when_a_reply_starts_and_ends() {
    let rig = bg_rig(
        r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg"'*)
              gate answer
              printf '{"type":"bg_state","input_id":"%s","state":"ok","items":[{"kind":"monitor","id":"m1","label":"Watch files","age_secs":10,"source":"session","target":"monitor:session:m1:100"}],"queued":0,"omitted":0}\n' "$id"
              printf '%s\n' '{"type":"command_reply","command":"bg","code":"ok"}' ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{"type":"turn_start"}'
              ( gate end; printf '%s\n' '{"type":"turn_end","stop_reason":"done"}' ) & ;;
          esac
        done
        "#,
        START,
        LONG,
        LONG,
    )
    .await;
    let mut ws = rig.connect().await;
    let first = info(&mut ws).await;
    assert!(
        first.get("background").is_none(),
        "nothing known before the first answer"
    );
    let recorded = rig.recorded_count(1).await;
    let mut signed = recorded[0].clone();
    let map = signed.as_object_mut().unwrap();
    assert_eq!(map.remove("epoch"), Some(json!(0)));
    assert_eq!(map.remove("n"), Some(json!(2)));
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
            .starts_with("bridge-bg-")
    );
    assert_eq!(signed, json!({"type":"command","name":"bg","args":""}));
    rig.release("answer");

    let event = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background"
    })
    .await
    .expect("the first background list");
    assert_eq!(event["state"], "ok");
    assert_eq!(event["items"][0]["label"], "Watch files");
    assert_eq!(event["items"][0]["kind"], "monitor");
    assert!(event["items"][0]["started_ms"].is_u64());
    assert!(
        event["items"][0].get("target").is_none(),
        "no bg_stop in commands means no target reaches the page"
    );

    // A reply starts: the list is asked back at once.
    send(&mut ws, r#"{"type":"prompt","text":"work"}"#).await;
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    let recorded = rig.recorded_count(3).await;
    assert_eq!(recorded.len(), 3, "{recorded:?}");
    assert_eq!(recorded[1]["type"], "prompt");
    assert_eq!(recorded[2]["name"], "bg");

    // A reply ends: asked back again.
    rig.release("end");
    assert_eq!(
        frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
            frame["type"] == "turn_ended"
        })
        .await
        .expect("the reply ended"),
        json!({"type":"turn_ended","stop_reason":"done"})
    );
    let recorded = rig.recorded_count(4).await;
    assert_eq!(recorded.len(), 4, "{recorded:?}");
    assert_eq!(recorded[3]["name"], "bg");
}

#[tokio::test]
async fn asks_every_interval_while_a_reply_runs_even_with_an_empty_list() {
    let rig = bg_rig(
        r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg"'*)
              gate answer
              printf '{"type":"bg_state","input_id":"%s","state":"ok","items":[],"queued":0,"omitted":0}\n' "$id"
              printf '%s\n' '{"type":"command_reply","command":"bg","code":"ok"}' ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{"type":"turn_start"}'
              ( gate end; printf '%s\n' '{"type":"turn_end","stop_reason":"done"}' ) & ;;
          esac
        done
        "#,
        START,
        Duration::from_millis(60),
        LONG,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(rig.recorded_count(1).await.len(), 1);
    rig.release("answer");
    let event = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background"
    })
    .await
    .expect("the empty background list");
    assert_eq!(
        event,
        json!({"type":"background","state":"ok","items":[],"queued":0,"omitted":0})
    );

    send(&mut ws, r#"{"type":"prompt","text":"work"}"#).await;
    // The reply starts (one ask) and stays held; the interval asks again while it runs.
    let recorded = rig.recorded_count(4).await;
    assert_eq!(recorded[1]["type"], "prompt", "{recorded:?}");
    assert_eq!(recorded[2]["name"], "bg");
    assert_eq!(recorded[3]["name"], "bg");
    rig.release("end");
    drop(ws);
}

#[tokio::test]
async fn stop_during_a_reply_marks_stopping_and_a_second_stop_is_not_written() {
    let rig = bg_rig(
        &format!(
            r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg_stop"'*)
              args=$(printf '%s' "$line" | sed 's/.*"args":"\([^"]*\)".*/\1/')
              printf '{{"type":"bg_stopped","input_id":"%s","target":"%s","outcome":"stopping"}}\n' "$id" "$args"
              printf '%s\n' '{{"type":"command_reply","command":"bg_stop","code":"ok"}}' ;;
            *'"name":"bg"'*)
              gate answer
              printf '{}' "$id"
              printf '%s\n' '{{"type":"command_reply","command":"bg","code":"ok"}}' ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{{"type":"turn_start"}}'
              ( gate end; printf '%s\n' '{{"type":"turn_end","stop_reason":"done"}}' ) & ;;
          esac
        done
        "#,
            monitor_state(TARGET, "Preview")
        ),
        STOP_START,
        LONG,
        LONG,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.release("answer");
    let event = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background"
    })
    .await
    .expect("the monitor list");
    assert_eq!(event["items"][0]["target"], TARGET);

    // Hold a reply, so the stop is taken while it runs.
    send(&mut ws, r#"{"type":"prompt","text":"work"}"#).await;
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    wait_until("the reply-start list ask", || {
        commands_named(&rig, "bg").len() >= 2
    })
    .await;

    let before = commands_named(&rig, "bg").len();
    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r1","target":TARGET}).to_string(),
    )
    .await;
    let frames = frames_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background_stop"
    })
    .await;
    assert!(
        frames.iter().any(|frame| {
            frame["type"] == "background"
                && frame["state"] == "ok"
                && frame["items"][0]["stopping"] == true
        }),
        "the row says stopping before the answer: {frames:?}"
    );
    assert_eq!(
        frames.last().unwrap(),
        &json!({"type":"background_stop","request":"r1","target":TARGET,"code":"stopping"})
    );
    let stops = commands_named(&rig, "bg_stop");
    assert_eq!(stops.len(), 1, "{stops:?}");
    assert_eq!(stops[0]["args"], TARGET);
    assert!(
        stops[0]["id"]
            .as_str()
            .unwrap()
            .starts_with("bridge-bg-stop-")
    );
    // After the outcome the list is asked at once.
    wait_until("the list ask after the stop outcome", || {
        commands_named(&rig, "bg").len() > before
    })
    .await;

    // A second request for the target already stopping answers `stopping` without a write.
    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r2","target":TARGET}).to_string(),
    )
    .await;
    let second = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background_stop" && frame["request"] == "r2"
    })
    .await
    .expect("the second stop answer");
    assert_eq!(
        second,
        json!({"type":"background_stop","request":"r2","target":TARGET,"code":"stopping"})
    );
    assert_eq!(commands_named(&rig, "bg_stop").len(), 1);
    rig.release("end");
    drop(ws);
}

#[tokio::test]
async fn a_target_is_not_forwarded_when_bg_stop_is_not_listed() {
    let rig = bg_rig(
        &format!(
            r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg"'*)
              gate answer
              printf '{}' "$id"
              printf '%s\n' '{{"type":"command_reply","command":"bg","code":"ok"}}' ;;
          esac
        done
        "#,
            monitor_state(TARGET, "Preview")
        ),
        START,
        LONG,
        LONG,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.release("answer");
    let event = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background"
    })
    .await
    .expect("the monitor list");
    assert!(event["items"][0].get("target").is_none());

    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r1","target":TARGET}).to_string(),
    )
    .await;
    let answer = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background_stop"
    })
    .await
    .expect("a stop answer");
    assert_eq!(
        answer,
        json!({"type":"background_stop","request":"r1","target":TARGET,"code":"not_found"})
    );
    assert!(commands_named(&rig, "bg_stop").is_empty());
}

#[tokio::test]
async fn an_unknown_target_is_answered_without_a_write() {
    let rig = bg_rig(
        &format!(
            r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg"'*)
              gate answer
              printf '{}' "$id"
              printf '%s\n' '{{"type":"command_reply","command":"bg","code":"ok"}}' ;;
          esac
        done
        "#,
            monitor_state(TARGET, "Preview")
        ),
        STOP_START,
        LONG,
        LONG,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.release("answer");
    frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background"
    })
    .await
    .expect("the monitor list");
    let other = "monitor:session:m1:999";
    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r1","target":other}).to_string(),
    )
    .await;
    let answer = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background_stop"
    })
    .await
    .expect("a stop answer");
    assert_eq!(
        answer,
        json!({"type":"background_stop","request":"r1","target":other,"code":"not_found"})
    );
    assert!(commands_named(&rig, "bg_stop").is_empty());
}

#[tokio::test]
async fn prompts_are_not_held_while_a_bg_command_waits() {
    let rig = bg_rig(
        &format!(
            r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg"'*)
              ( gate answer
                printf '{}' "$id"
                printf '%s\n' '{{"type":"command_reply","command":"bg","code":"ok"}}' ) & ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{{"type":"turn_start"}}' '{{"type":"turn_end","stop_reason":"done"}}' ;;
          esac
        done
        "#,
            monitor_state(TARGET, "Preview")
        ),
        START,
        LONG,
        LONG,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    assert_eq!(rig.recorded_count(1).await.len(), 1);
    send(&mut ws, r#"{"type":"prompt","text":"work"}"#).await;
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    assert_eq!(
        next(&mut ws).await,
        json!({"type":"turn_ended","stop_reason":"done"})
    );
    let recorded = rig.recorded_count(2).await;
    assert_eq!(
        recorded[1]["type"], "prompt",
        "the prompt was written at once: {recorded:?}"
    );
}

#[tokio::test]
async fn process_end_settles_an_outstanding_stop_as_unknown() {
    let rig = bg_rig(
        &format!(
            r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg"'*)
              gate answer
              printf '{}' "$id"
              printf '%s\n' '{{"type":"command_reply","command":"bg","code":"ok"}}' ;;
            *'"name":"bg_stop"'*)
              printf '%s\n' '{{"type":"process_end"}}'
              exit 0 ;;
          esac
        done
        "#,
            monitor_state(TARGET, "Preview")
        ),
        STOP_START,
        LONG,
        LONG,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.release("answer");
    frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background"
    })
    .await
    .expect("the monitor list");
    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r1","target":TARGET}).to_string(),
    )
    .await;
    let frames = frames_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "agent_stopped"
    })
    .await;
    let stop_at = frames
        .iter()
        .position(|frame| frame["type"] == "background_stop")
        .expect("a stop result before agent_stopped");
    assert_eq!(
        frames[stop_at],
        json!({"type":"background_stop","request":"r1","target":TARGET,"code":"unknown"})
    );
    assert_eq!(
        frames.last().unwrap(),
        &json!({"type":"agent_stopped","reason":"chela_ended"})
    );
    assert!(stop_at < frames.len() - 1);
}

#[tokio::test]
async fn two_requests_for_one_target_share_one_bg_stop_and_both_are_answered() {
    let rig = bg_rig(
        &format!(
            r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg_stop"'*)
              gate stopanswer
              printf '{{"type":"bg_stopped","input_id":"%s","target":"{TARGET}","outcome":"stopping"}}\n' "$id"
              printf '%s\n' '{{"type":"command_reply","command":"bg_stop","code":"ok"}}' ;;
            *'"name":"bg"'*)
              gate answer
              printf '{{"type":"bg_state","input_id":"%s","state":"ok","items":[{{"kind":"monitor","id":"m1","label":"Preview","age_secs":10,"source":"session","target":"{TARGET}"}}],"queued":0,"omitted":0}}\n' "$id"
              printf '%s\n' '{{"type":"command_reply","command":"bg","code":"ok"}}' ;;
          esac
        done
        "#
        ),
        STOP_START,
        LONG,
        LONG,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.release("answer");
    frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background"
    })
    .await
    .expect("the monitor list");

    // Both stops for the same target, then a read-only request that proves both are in
    // before chela answers: the driver handles commands from one socket in order.
    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r1","target":TARGET}).to_string(),
    )
    .await;
    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r2","target":TARGET}).to_string(),
    )
    .await;
    send(
        &mut ws,
        &json!({"type":"preview","id":"p1","path":"x"}).to_string(),
    )
    .await;
    frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "preview"
    })
    .await
    .expect("the preview answer after both stops were taken in");

    rig.release("stopanswer");
    let mut answers = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while answers.len() < 2 {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("two stop answers");
        if frame["type"] == "background_stop" {
            answers.push(frame);
        }
    }
    assert_eq!(
        answers,
        [
            json!({"type":"background_stop","request":"r1","target":TARGET,"code":"stopping"}),
            json!({"type":"background_stop","request":"r2","target":TARGET,"code":"stopping"}),
        ]
    );
    assert_eq!(
        commands_named(&rig, "bg_stop").len(),
        1,
        "exactly one bg_stop line was recorded"
    );
    drop(ws);
}

#[tokio::test]
async fn a_failed_bg_show_write_is_not_a_task_write_failure() {
    let rig = bg_rig(
        r#"
        exec 0<&-
# then start
        while [ ! -f "$REC.go" ]; do sleep 0.02; done
        printf '%s\n' '{"type":"error","fatal":true,"code":"server_error"}'
        printf '%s\n' '{"type":"process_end"}'
        exit 0
        "#,
        START,
        LONG,
        LONG,
    )
    .await;
    let mut ws = rig.connect().await;
    rig.release("go");
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut seen = Vec::new();
    loop {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("the fatal error and the stop");
        seen.push(frame.clone());
        if frame["type"] == "agent_stopped" {
            break;
        }
    }
    let errors: Vec<&Value> = seen
        .iter()
        .filter(|frame| frame["type"] == "error")
        .collect();
    assert_eq!(errors, [&json!({"type":"error","code":"server_error"})]);
    assert_eq!(seen.last().unwrap()["reason"], "chela_ended");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_waiting_safety_change_is_not_blocked_and_the_replacement_child_is_asked_again() {
    use chela_bridge::protocol::UiCommand;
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
            *'"name":"bg"'*)
              gate answer
              if [ -n "$second" ]; then
                printf '{"type":"bg_state","input_id":"%s","state":"ok","items":[{"kind":"monitor","id":"m2","label":"Second","age_secs":1,"source":"session","target":"monitor:session:m2:200"}],"queued":0,"omitted":0}\n' "$id"
              else
                printf '{"type":"bg_state","input_id":"%s","state":"ok","items":[{"kind":"monitor","id":"m1","label":"First","age_secs":1,"source":"session","target":"monitor:session:m1:100"}],"queued":0,"omitted":0}\n' "$id"
              fi
              printf '%s\n' '{"type":"command_reply","command":"bg","code":"ok"}' ;;
            *'"name":"bg_stop"'*)
              : ;; # never answers: the stop stays outstanding
            *'"type":"prompt"'*)
              printf '%s\n' '{"type":"turn_start"}'
              ( gate end; printf '%s\n' '{"type":"turn_end","stop_reason":"done"}' ) & ;;
          esac
        done
        "#
        ),
        SAFETY_START,
    )
    .await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.release("answer");
    let event = frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background"
    })
    .await
    .expect("the first child's monitor list");
    assert_eq!(event["items"][0]["label"], "First");

    // Hold a reply so the Safety change waits.
    send(&mut ws, r#"{"type":"prompt","text":"work"}"#).await;
    assert_eq!(next(&mut ws).await, json!({"type":"turn_started"}));
    rig.driver_command(UiCommand::SetSafety {
        sandbox: ReadOnly,
        ask: false,
        confirm_allow_all: false,
        tighten: false,
        id: Some(1),
    })
    .await;
    // A stop is allowed while the Safety change waits (stopping a monitor may let it go on).
    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r1","target":TARGET}).to_string(),
    )
    .await;
    wait_until("the stop written while Safety waits", || {
        commands_named(&rig, "bg_stop").len() == 1
    })
    .await;

    rig.release("end");
    let deadline = Instant::now() + Duration::from_secs(10);
    let (mut settled, mut changed, mut second) = (false, false, None::<Value>);
    loop {
        let frame = next_any_until(&mut ws, deadline)
            .await
            .expect("the replacement and the new child's list");
        if frame["type"] == "background_stop" && frame["request"] == "r1" {
            assert_eq!(
                frame,
                json!({"type":"background_stop","request":"r1","target":TARGET,"code":"unknown"})
            );
            settled = true;
        }
        if frame["type"] == "safety_changed" {
            changed = true;
        }
        if frame["type"] == "background" && frame["items"][0]["label"] == "Second" {
            second = Some(frame);
        }
        if settled && changed && second.is_some() {
            break;
        }
    }
    assert_eq!(
        second.unwrap()["items"][0]["target"],
        "monitor:session:m2:200"
    );
}

/// Two whole replies, one after the other, and what the child was sent meanwhile.
async fn sent_over_two_replies(answer_bg: &str) -> Vec<Value> {
    let body = r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg"'*) ANSWER ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{"type":"turn_start"}' '{"type":"turn_end","stop_reason":"done"}' ;;
          esac
        done
        "#
    .replace("ANSWER", answer_bg);
    let rig = bg_rig(&body, START, LONG, LONG).await;
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.recorded_count(1).await;
    for text in ["one", "two"] {
        send(&mut ws, &json!({"type":"prompt","text":text}).to_string()).await;
        frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
            frame["type"] == "turn_ended"
        })
        .await
        .expect("the reply ended");
    }
    rig.recorded_count(3).await
}

#[tokio::test]
async fn a_chela_that_only_replies_to_bg_is_not_asked_again() {
    let sent = sent_over_two_replies(
        r#"printf '%s\n' '{"type":"command_reply","command":"bg","code":"ok"}'"#,
    )
    .await;
    assert_eq!(sent[0]["name"], "bg");
    assert_eq!(sent[1]["type"], "prompt", "{sent:?}");
    assert_eq!(sent[2]["type"], "prompt", "{sent:?}");
}

#[tokio::test]
async fn only_one_list_is_asked_for_at_a_time() {
    let sent = sent_over_two_replies(":").await;
    assert_eq!(sent[0]["name"], "bg");
    assert_eq!(sent[1]["type"], "prompt", "{sent:?}");
    assert_eq!(sent[2]["type"], "prompt", "{sent:?}");
}

/// A stand-in that answers every `bg` with `state` once the test lets it, and holds a reply until `end`.
fn listing(state: &str) -> String {
    format!(
        r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg_stop"'*)
              args=$(printf '%s' "$line" | sed 's/.*"args":"\([^"]*\)".*/\1/')
              printf '{{"type":"bg_stopped","input_id":"%s","target":"%s","outcome":"stopping"}}\n' "$id" "$args"
              printf '%s\n' '{{"type":"command_reply","command":"bg_stop","code":"ok"}}' ;;
            *'"name":"bg"'*)
              gate answer
              printf '{state}' "$id"
              printf '%s\n' '{{"type":"command_reply","command":"bg","code":"ok"}}' ;;
            *'"type":"prompt"'*)
              printf '%s\n' '{{"type":"turn_start"}}'
              ( while [ ! -f "$REC.end" ]; do
                  printf '%s\n' '{{"type":"text","text":"x"}}'
                  i=0; while [ $i -lt 500 ]; do i=$((i+1)); done # a pause that starts no program
                done
                printf '%s\n' '{{"type":"turn_end","stop_reason":"done"}}' ) & ;;
          esac
        done
        "#
    )
}

async fn first_list(rig: &Rig) -> Ws {
    let mut ws = rig.connect().await;
    info(&mut ws).await;
    rig.release("answer");
    frame_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "background"
    })
    .await
    .expect("the first list");
    ws
}

#[tokio::test]
async fn an_idle_chat_with_a_monitor_is_asked_every_interval() {
    let rig = bg_rig(
        &listing(&monitor_state(TARGET, "Preview")),
        START,
        Duration::from_millis(20),
        LONG,
    )
    .await;
    let _ws = first_list(&rig).await;
    wait_until("asks with no reply running", || {
        commands_named(&rig, "bg").len() >= 4
    })
    .await;
}

#[tokio::test]
async fn a_page_opened_again_is_told_what_runs_in_the_background() {
    let rig = bg_rig(
        &listing(&monitor_state(TARGET, "Preview")),
        START,
        LONG,
        LONG,
    )
    .await;
    let first = first_list(&rig).await;
    drop(first);
    let mut again = rig.connect().await;
    let info = info(&mut again).await;
    assert_eq!(info["background"]["items"][0]["label"], "Preview", "{info}");
}

#[tokio::test]
async fn a_stop_under_way_is_followed_at_the_faster_interval() {
    let rig = bg_rig(
        &listing(&monitor_state(TARGET, "Preview")),
        STOP_START,
        LONG,
        Duration::from_millis(20),
    )
    .await;
    let mut ws = first_list(&rig).await;
    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r1","target":TARGET}).to_string(),
    )
    .await;
    // One at the start and one after the outcome come without the interval.
    wait_until("asks while the monitor is stopping", || {
        commands_named(&rig, "bg").len() >= 5
    })
    .await;
}

#[tokio::test]
async fn a_reply_that_never_pauses_does_not_put_off_the_next_ask() {
    let empty =
        r#"{"type":"bg_state","input_id":"%s","state":"ok","items":[],"queued":0,"omitted":0}\n"#;
    let rig = bg_rig(&listing(empty), START, Duration::from_millis(300), LONG).await;
    let mut ws = first_list(&rig).await;
    send(&mut ws, r#"{"type":"prompt","text":"work"}"#).await;
    // A few at the start and as the reply starts come without the interval.
    wait_until("asks during an unbroken reply", || {
        commands_named(&rig, "bg").len() >= 8
    })
    .await;
    rig.release("end");
}

#[tokio::test]
async fn chela_going_away_without_a_last_word_settles_an_outstanding_stop() {
    let rig = bg_rig(
        &format!(
            r#"
        while :; do
          record
          case "$line" in
            *'"name":"bg"'*)
              gate answer
              printf '{}' "$id"
              printf '%s\n' '{{"type":"command_reply","command":"bg","code":"ok"}}' ;;
            *'"name":"bg_stop"'*) exit 0 ;;
          esac
        done
        "#,
            monitor_state(TARGET, "Preview")
        ),
        STOP_START,
        LONG,
        LONG,
    )
    .await;
    let mut ws = first_list(&rig).await;
    send(
        &mut ws,
        &json!({"type":"stop_background","request":"r1","target":TARGET}).to_string(),
    )
    .await;
    let frames = frames_until(&mut ws, Instant::now() + Duration::from_secs(5), |frame| {
        frame["type"] == "agent_stopped"
    })
    .await;
    assert!(
        frames.contains(
            &json!({"type":"background_stop","request":"r1","target":TARGET,"code":"unknown"})
        ),
        "{frames:?}"
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn the_replacement_of_an_idle_chela_is_asked_at_once() {
    use chela_bridge::protocol::UiCommand;
    use chela_bridge::wire::SandboxPreset::ReadOnly;

    let empty =
        r#"{"type":"bg_state","input_id":"%s","state":"ok","items":[],"queued":0,"omitted":0}\n"#;
    let rig =
        support::rig_with_safety_start(&format!("{HELPERS}\n{}", listing(empty)), SAFETY_START)
            .await;
    let mut ws = first_list(&rig).await;
    rig.driver_command(UiCommand::SetSafety {
        sandbox: ReadOnly,
        ask: false,
        confirm_allow_all: false,
        tighten: false,
        id: Some(1),
    })
    .await;
    frame_until(&mut ws, Instant::now() + Duration::from_secs(10), |frame| {
        frame["type"] == "safety_changed"
    })
    .await
    .expect("the safety change");
    wait_until("the ask of the replacement", || {
        commands_named(&rig, "bg").len() >= 2
    })
    .await;
}
