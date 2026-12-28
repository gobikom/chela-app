//! Changing a task's Safety level while it runs (#559), behind the real driver: a fake chela
//! that is started again with other flags, on the only platform where the level can be chosen.
//! Every wait is for an event; the time limit only turns a hang into a failure.

use super::*;
use crate::{
    folder::TaskStart,
    lifecycle::Handle,
    protocol::{SafetyOutcome, UiCommand, UiEvent},
    wire::SandboxPreset::{self, AllowAll, ReadOnly, WorkspaceWrite},
};
use serde_json::Value;
use std::{os::unix::fs::PermissionsExt, path::PathBuf, time::Duration};
use tokio::sync::broadcast;

/// What the fake chela does is steered by files in its folder (`fail-<level>`, `lie-<level>`,
/// `no-id`) and by words in a prompt. It records its starts and what it was sent.
const FAKE: &str = r#"#!/bin/sh
[ "$1" = doctor ] && exit 2
D='@DIR@'
level=workspace-write
model=
session=-
while [ $# -gt 0 ]; do
    case "$1" in
        --sandbox) level=$2; shift ;;
        --policy) level=$2; shift ;;
        --model) model=$2; shift ;;
        --continue) session=$2; shift ;;
    esac
    shift
done
printf '%s %s %s\n' "$model" "$level" "$session" >> "$D/starts"
[ ! -e "$D/fail-$level" ] || exit 1
[ ! -e "$D/pid" ] || ! kill -0 "$(cat "$D/pid")" 2>/dev/null || echo two >> "$D/overlap"
echo $$ > "$D/pid"
if [ -n "$CHELA_SESSION_ID_FILE" ]; then
    printf '%s\n' "$CHELA_SESSION_ID_FILE" >> "$D/id-paths"
    [ -e "$D/no-id" ] || (umask 077; printf session-1 > "$CHELA_SESSION_ID_FILE")
fi
read -r init || exit 1
read -r probe || exit 1
said=$level
[ ! -e "$D/lie-$level" ] || said=workspace-write
if [ "$level" = allow-all ]; then
    facts='"policy":"allow-all","confinement_active":false'
else
    facts="\"sandbox\":\"$said\",\"policy\":\"headless\",\"confinement_active\":true"
fi
printf '{"type":"process_start","seq":0,"version":"1.64.0",%s}\n' "$facts"
echo '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
seq=0
say() { seq=$((seq+1)); printf '{"seq":%s,%s}\n' "$seq" "$1"; }
while IFS= read -r line; do
    printf '%s %s\n' "$level" "$line" >> "$D/received"
    case "$line" in
        *'"interrupt"'*) say '"type":"turn_end","stop_reason":"interrupted"' ;;
        *'"set_model"'*) id=$(printf '%s' "$line" | sed 's/.*"\(bridge-model-[^"]*\)".*/\1/')
            say '"type":"model_switch","to":"m2"'
            say "\"type\":\"model_switch_result\",\"id\":\"$id\",\"code\":\"switched\"" ;;
        *HOLD*) say '"type":"turn_start"' ;;
        *APPROVE*) say '"type":"turn_start"'
            say '"type":"approval_request","id":"a1","action_hash":"h","tool":"bash","action":"ls"' ;;
        *HELPER*) say '"type":"turn_start"'
            say '"type":"subagent_start","call_id":"c1","agent":"general"'
            say '"type":"turn_end","stop_reason":"done"' ;;
        *DONE*) say '"type":"turn_start"'
            say '"type":"subagent_end","call_id":"c1","status":"ok"'
            say '"type":"turn_end","stop_reason":"done"' ;;
        *) say '"type":"turn_start"'; say '"type":"turn_end","stop_reason":"done"' ;;
    esac
done
"#;

struct Task {
    handle: Handle,
    events: broadcast::Receiver<UiEvent>,
    seen: Vec<UiEvent>,
    dir: tempfile::TempDir,
}

impl Task {
    async fn start(flags: &[&str], bot: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        for flag in flags {
            std::fs::write(dir.path().join(flag), "").unwrap();
        }
        let work = dir.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let script = dir.path().join("chela");
        std::fs::write(&script, FAKE.replace("@DIR@", dir.path().to_str().unwrap())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
        let config = Config {
            chela: script,
            cwd: work.canonicalize().unwrap(),
            model: "m1".into(),
            port: 0,
            ui_dir: None,
            launch_env: None,
        };
        let start = TaskStart {
            bot,
            ..TaskStart::default()
        };
        let (startup, pending) = prepare_driver(&config, &start, None).unwrap();
        let ready = pending.ready().await.unwrap();
        startup.check_ready(&ready).unwrap();
        let handle = startup.into_handle(ready);
        let events = handle.events.subscribe();
        Self {
            handle,
            events,
            seen: Vec::new(),
            dir,
        }
    }

    async fn send(&self, command: UiCommand) {
        self.handle.commands.send(command).await.unwrap();
    }

    async fn prompt(&self, text: &str) {
        self.send(UiCommand::Prompt {
            text: text.into(),
            skill: None,
            shown: None,
        })
        .await;
    }

    async fn pick(&self, sandbox: SandboxPreset) {
        self.send(UiCommand::SetSafety {
            sandbox,
            ask: false,
            confirm_allow_all: sandbox == AllowAll,
        })
        .await;
    }

    /// The next event `want` accepts; every event up to it is kept.
    async fn until(&mut self, what: &str, want: impl Fn(&UiEvent) -> bool) -> UiEvent {
        loop {
            let event = tokio::time::timeout(Duration::from_secs(20), self.events.recv())
                .await
                .unwrap_or_else(|_| panic!("never came: {what}; seen {:?}", self.seen))
                .unwrap();
            self.seen.push(event.clone());
            if want(&event) {
                return event;
            }
        }
    }

    async fn turn_ends(&mut self) {
        self.until("turn end", |e| frame(e)["type"] == "turn_ended")
            .await;
    }

    async fn error(&mut self) -> String {
        let event = self
            .until("an error", |e| matches!(e, UiEvent::Error { .. }))
            .await;
        frame(&event)["code"].as_str().unwrap().to_owned()
    }

    /// The Safety state as a window that attaches now is told it, once `want` accepts it.
    async fn state(&self, what: &str, want: impl Fn(&Value) -> bool) -> Value {
        let mut state = self.handle.safety.subscribe();
        let found = tokio::time::timeout(
            Duration::from_secs(20),
            state.wait_for(|s| s.as_ref().is_some_and(|s| want(&frame(s)))),
        )
        .await
        .unwrap_or_else(|_| panic!("never true: {what}; is {:?}", *self.handle.safety.borrow()))
        .unwrap();
        frame(found.as_ref().unwrap())
    }

    fn lines(&self, name: &str) -> Vec<String> {
        std::fs::read_to_string(self.dir.path().join(name))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    /// The level of the process each recorded line containing `word` went to.
    fn sent_to(&self, word: &str) -> Vec<String> {
        self.lines("received")
            .iter()
            .filter(|line| line.contains(word))
            .map(|line| line.split(' ').next().unwrap().to_owned())
            .collect()
    }

    fn one_at_a_time(&self) {
        assert_eq!(self.lines("overlap"), Vec::<String>::new());
    }
}

fn frame(event: &UiEvent) -> Value {
    serde_json::to_value(event).unwrap()
}

#[tokio::test]
async fn a_change_starts_the_same_chat_again_with_the_model_in_use_and_one_process() {
    let mut task = Task::start(&[], false).await;
    task.prompt("first").await;
    task.turn_ends().await;
    task.send(UiCommand::SetModel {
        model: "m2".into(),
        request: "r1".into(),
    })
    .await;
    task.until("the switch", |e| matches!(e, UiEvent::ModelSwitched { .. }))
        .await;

    task.pick(AllowAll).await;
    task.until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
        .await;
    let state = task.state("allow all", |s| s["changing"].is_null()).await;
    assert_eq!(state["level"]["sandbox"], "allow-all");
    assert_eq!(state["changeable"], true);
    assert_eq!(
        task.lines("starts"),
        ["m1 workspace-write -", "m2 allow-all session-1"]
    );
    let info: Value = serde_json::from_str(&task.handle.published.borrow().info).unwrap();
    assert_eq!(info["sandbox"], "allow-all");
    assert_eq!(info["model"], "m2");

    // The new chela numbers its events from the start again: its turn still arrives.
    task.prompt("second").await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("second"), ["allow-all"]);
    task.one_at_a_time();

    // The files chela wrote its id to are gone with their directories.
    let ids = task.lines("id-paths");
    assert_eq!(ids.len(), 2);
    for path in ids {
        assert!(!PathBuf::from(&path).parent().unwrap().exists(), "{path}");
    }
}

#[tokio::test]
async fn allow_all_without_its_confirmation_is_refused_and_a_bot_has_no_change() {
    let mut task = Task::start(&[], false).await;
    task.send(UiCommand::SetSafety {
        sandbox: AllowAll,
        ask: false,
        confirm_allow_all: false,
    })
    .await;
    assert_eq!(task.error().await, "confirm_required");
    let state = task.state("unchanged", |_| true).await;
    assert!(state["pending"].is_null() && state["changing"].is_null());

    let mut bot = Task::start(&[], true).await;
    bot.pick(ReadOnly).await;
    assert_eq!(bot.error().await, "safety_unavailable");
    assert!(bot.handle.safety.borrow().is_none());
    assert_eq!(bot.lines("id-paths"), Vec::<String>::new());
    assert_eq!(bot.lines("starts").len(), 1);
}

#[tokio::test]
async fn without_a_session_id_there_is_no_change() {
    let mut task = Task::start(&["no-id"], false).await;
    task.pick(ReadOnly).await;
    assert_eq!(task.error().await, "safety_unavailable");
    assert!(task.handle.safety.borrow().is_none());
    assert_eq!(task.lines("starts").len(), 1);
}

#[tokio::test]
async fn a_change_waits_for_the_reply_and_goes_before_the_waiting_message() {
    let mut task = Task::start(&[], false).await;
    task.prompt("HOLD").await;
    task.until("turn", |e| frame(e)["type"] == "turn_started")
        .await;

    task.pick(ReadOnly).await;
    task.state("read only waits", |s| {
        s["pending"]["sandbox"] == "read-only"
    })
    .await;
    task.pick(AllowAll).await;
    task.state("replaced", |s| s["pending"]["sandbox"] == "allow-all")
        .await;
    task.pick(WorkspaceWrite).await;
    task.state("the level in use cancels", |s| s["pending"].is_null())
        .await;
    task.pick(AllowAll).await;
    task.send(UiCommand::CancelSafety {}).await;
    task.state("cancelled", |s| s["pending"].is_null()).await;

    task.pick(ReadOnly).await;
    task.prompt("after").await;
    // The composer's Stop: the reply ends, then the change is made, then the message goes.
    task.send(UiCommand::Interrupt {}).await;
    task.turn_ends().await;
    task.until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
        .await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("after"), ["read-only"]);
    assert_eq!(
        task.lines("starts"),
        ["m1 workspace-write -", "m1 read-only session-1"]
    );
    task.one_at_a_time();
}

#[tokio::test]
async fn an_open_approval_is_never_answered_and_change_now_ends_the_turn() {
    let mut task = Task::start(&[], false).await;
    task.prompt("APPROVE").await;
    task.until("the card", |e| frame(e)["type"] == "approval_asked")
        .await;
    task.pick(AllowAll).await;
    task.state("waits", |s| s["pending"]["sandbox"] == "allow-all")
        .await;
    task.send(UiCommand::SafetyNow {}).await;
    task.until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
        .await;
    assert_eq!(task.sent_to("\"interrupt\""), ["workspace-write"]);
    assert_eq!(task.sent_to("approval_answer"), Vec::<String>::new());
    assert!(!*task.handle.approval.borrow());
    task.one_at_a_time();
}

#[tokio::test]
async fn a_helper_still_running_keeps_the_change_waiting() {
    let mut task = Task::start(&[], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick(ReadOnly).await;
    // Reaches the old process: the change has not been made while the helper ran.
    task.prompt("DONE").await;
    task.until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
        .await;
    assert_eq!(task.sent_to("DONE"), ["workspace-write"]);
    task.one_at_a_time();
}

#[tokio::test]
async fn a_level_that_does_not_start_or_is_not_borne_out_leaves_the_old_one() {
    for (flag, wanted, name) in [
        ("fail-read-only", ReadOnly, "read-only"),
        ("lie-read-only", ReadOnly, "read-only"),
        ("fail-allow-all", AllowAll, "allow-all"),
    ] {
        let mut task = Task::start(&[flag], false).await;
        task.pick(wanted).await;
        let state = task.state(flag, |s| !s["failed"].is_null()).await;
        assert_eq!(state["failed"]["outcome"], "kept", "{flag}");
        assert_eq!(state["failed"]["level"]["sandbox"], name);
        assert_eq!(state["level"]["sandbox"], "workspace-write");
        assert_eq!(state["changeable"], true);
        assert_eq!(
            task.lines("starts"),
            [
                "m1 workspace-write -".to_owned(),
                format!("m1 {name} session-1"),
                "m1 workspace-write session-1".to_owned(),
            ]
        );
        task.prompt("still here").await;
        task.turn_ends().await;
        assert_eq!(task.sent_to("still here"), ["workspace-write"]);
        assert!(
            !task
                .seen
                .iter()
                .any(|e| matches!(e, UiEvent::SafetyChanged { .. }))
        );
        task.send(UiCommand::DismissSafety {}).await;
        task.state("dismissed", |s| s["failed"].is_null()).await;
        task.one_at_a_time();
    }
}

#[tokio::test]
async fn when_the_old_level_does_not_start_either_the_task_ends_and_says_so_first() {
    let mut task = Task::start(&[], false).await;
    for flag in ["fail-read-only", "fail-workspace-write"] {
        std::fs::write(task.dir.path().join(flag), "").unwrap();
    }
    task.pick(ReadOnly).await;
    task.until("the outcome", |e| {
        matches!(e, UiEvent::Safety { failed: Some(f), .. } if f.outcome == SafetyOutcome::Lost)
    })
    .await;
    task.until("the stop", |e| matches!(e, UiEvent::AgentStopped { .. }))
        .await;
    let state = task.state("lost", |s| !s["failed"].is_null()).await;
    assert_eq!(state["changeable"], false);
    assert_eq!(task.lines("starts").len(), 3);
    task.one_at_a_time();
}
