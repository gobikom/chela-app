//! Changing a task's Safety level while it runs (#559), behind the real driver: a fake chela
//! that is started again with other flags, on the only platform where the level can be chosen.
//! Every wait is for an event; the time limit only turns a hang into a failure.

use super::*;

mod held_pick;
use crate::{
    folder::TaskStart,
    lifecycle::Handle,
    protocol::{PromptFate, SafetyOutcome, Ticket, UiCommand, UiEvent},
    wire::SandboxPreset::{self, AllowAll, ReadOnly, WorkspaceWrite},
};
use serde_json::Value;
use std::{os::unix::fs::PermissionsExt, path::PathBuf, time::Duration};
use tokio::sync::broadcast;

/// What the fake chela does is steered by files in its folder (`fail-<level>`, `lie-<level>`,
/// `slow-<level>`, `no-id`, `end-helper`, `crash`) and by words in a prompt. It records its starts and what it was sent.
use crate::folder::AskCommands;

const FAKE: &str = r#"#!/bin/sh
D='@DIR@'
if [ "$1" = doctor ]; then
    # No report and not the way a chela without `doctor` answers: no answer.
    [ ! -e "$D/no-answer" ] || exit 1
    if [ -e "$D/can-ask" ]; then
        echo '{"allow_set_model":true,"approval_channel":{"available":true}}'
        exit 0
    fi
    if [ -e "$D/chat-commands" ]; then
        echo '{"allow_chat_commands":true}'
        exit 0
    elif [ -e "$D/chat-commands-string" ]; then
        echo '{"allow_chat_commands":"true"}'
        exit 0
    fi
    [ -e "$D/can-switch" ] || exit 2
    echo '{"allow_set_model":true}'
    exit 0
fi
level=workspace-write
model=
session=-
while [ $# -gt 0 ]; do
    case "$1" in
        --sandbox) level=$2; shift ;;
        --policy) level=$2; shift ;;
        --model) model=$2; shift ;;
        --approval-commands) echo "$level" >> "$D/asking" ;;
        --allow-chat-commands) echo "$level" >> "$D/chat-command-argv" ;;
        --continue) session=$2; shift ;;
    esac
    shift
done
printf '%s %s %s\n' "$model" "$level" "$session" >> "$D/starts"
[ ! -e "$D/slow-$level" ] || sleep 1
[ ! -e "$D/fail-$level" ] || exit 1
[ ! -e "$D/pid" ] || ! kill -0 "$(cat "$D/pid")" 2>/dev/null || echo two >> "$D/overlap"
echo $$ > "$D/pid"
if [ -n "$CHELA_SESSION_ID_FILE" ]; then
    printf '%s\n' "$CHELA_SESSION_ID_FILE" >> "$D/id-paths"
    n=1
    [ ! -e "$D/new-id" ] || n=$(($(wc -l < "$D/starts")))
    [ -e "$D/no-id" ] || (umask 077; printf 'session-%s' "$n" > "$CHELA_SESSION_ID_FILE")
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
if [ -e "$D/compact-$level" ]; then facts="$facts,\"commands\":[\"compact\"]"; fi
if [ -e "$D/steers" ]; then facts="$facts,\"steer\":true,\"steer_outcomes\":true"; fi
printf '{"type":"process_start","seq":0,"version":"1.64.0",%s}\n' "$facts"
# `--continue` refused, as chela words it: the reason is in the file `refuse`.
if [ "$session" != - ] && [ -e "$D/refuse" ]; then
    printf '{"type":"error","code":"session-select-failed","fatal":true,"message":"--continue: session %s %s"}\n' "$session" "$(cat "$D/refuse")"
    echo '{"type":"process_end","exit_code":2,"reason":"startup_failed"}'
    exit 2
fi
echo '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
seq=0
say() { seq=$((seq+1)); printf '{"seq":%s,%s}\n' "$seq" "$1"; }
while IFS= read -r line; do
    printf '%s %s\n' "$level" "$line" >> "$D/received"
    case "$line" in
        *STOP-READING*) touch "$D/stopped-reading"; exec sleep 60 ;;
        *SHUT-INPUT*) exec 0<&-; touch "$D/input-shut"; exec sleep 60 ;;
        *'"type":"steer"'*) ;; # taken in, never answered
        *'"name":"compact"'*) id=$(printf '%s' "$line" | sed 's/.*"\(bridge-compact-[^"]*\)".*/\1/')
            say "\"type\":\"input_ack\",\"input_id\":\"$id\",\"status\":\"accepted\""
            compact_running=1 ;;
        *'"type":"end"'*)
            if [ -z "$compact_running" ]; then
                say '"type":"turn_start"'; say '"type":"turn_end","stop_reason":"done"'
            fi ;;
        *'"interrupt"'*)
            if [ -n "$compact_running" ]; then
                say '"type":"command_reply","command":"compact","code":"interrupted"'
                compact_running=
            else
                say '"type":"turn_end","stop_reason":"interrupted"'
            fi ;;
        *'"set_model"'*) id=$(printf '%s' "$line" | sed 's/.*"\(bridge-model-[^"]*\)".*/\1/')
            to=$(printf '%s' "$line" | sed 's/.*"model":"\([^"]*\)".*/\1/')
            if [ -e "$D/refuse-switch-$level" ]; then
                say "\"type\":\"model_switch_result\",\"id\":\"$id\",\"code\":\"restart_required\""
            else
                say "\"type\":\"model_switch\",\"to\":\"$to\""
                say "\"type\":\"model_switch_result\",\"id\":\"$id\",\"code\":\"switched\""
            fi ;;
        *MONITOR*) say '"type":"turn_start"'
            say '"type":"tool_call","id":"subprocess","name":"mcp__chela__monitor_start","input":"{\"command\":\"@DIR@\"}"'
            # A command in a session of its own, as chela starts them: it ends once the test lets
            # it. The shell around it reaps it, as chela does.
            ( /usr/bin/perl -e 'use POSIX; POSIX::setsid(); open F, ">", "$ARGV[0]/command-pid"; print F $$; close F; for (1..1200) { last if -e "$ARGV[0]/end-command"; select undef, undef, undef, 0.05 }' "$D"
              exec sleep 30 ) </dev/null >/dev/null 2>&1 &
            while [ ! -s "$D/command-pid" ]; do sleep 0.05; done
            say '"type":"turn_end","stop_reason":"done"' ;;
        *ENDS*) say '"type":"turn_start"'
            # A command that is over before chela says it was called, as with an `agent/` model.
            ( /usr/bin/perl -e 'use POSIX; POSIX::setsid(); open F, ">", "$ARGV[0]/command-pid"; print F $$; close F; for (1..1200) { last if -e "$ARGV[0]/end-command"; select undef, undef, undef, 0.05 }' "$D" ) </dev/null >/dev/null 2>&1 &
            while [ ! -s "$D/command-pid" ]; do sleep 0.05; done
            # Any other call: once the bridge tells of it, it has looked at what runs.
            say '"type":"tool_call","id":"b1","name":"bash","input":"{}"'
            wait $!
            say '"type":"tool_call","id":"subprocess","name":"mcp__chela__monitor_start","input":"{\"command\":\"@DIR@\"}"'
            say '"type":"turn_end","stop_reason":"done"' ;;
        *QUIET*) say '"type":"turn_start"'
            # Run and over with chela saying nothing meanwhile, so only the timed looks see it.
            /usr/bin/perl -e 'use POSIX; if (fork() == 0) { POSIX::setsid(); select undef, undef, undef, 1.0; exit } wait' "$D" </dev/null >/dev/null 2>&1
            say '"type":"tool_call","id":"subprocess","name":"mcp__chela__monitor_start","input":"{\"command\":\"@DIR@\"}"'
            say '"type":"turn_end","stop_reason":"done"' ;;
        *UNSEEN*) say '"type":"turn_start"'
            # `server & echo started`: its shell is gone before anything could look.
            say '"type":"tool_call","id":"subprocess","name":"mcp__chela__monitor_start","input":"{\"command\":\"server & echo started\"}"'
            say '"type":"turn_end","stop_reason":"done"' ;;
        *ORPHAN*) say '"type":"turn_start"'
            say '"type":"tool_call","id":"subprocess","name":"mcp__chela__monitor_start","input":"{\"command\":\"@DIR@\"}"'
            # The leader of a session, as above, with a member of its group that goes on after
            # it: each ends once the test lets it.
            ( /usr/bin/perl -e 'use POSIX; POSIX::setsid();
                sub until_there { for (1..1200) { last if -e $_[0]; select undef, undef, undef, 0.05 } }
                if (fork() == 0) { until_there("$ARGV[0]/end-command"); exit }
                open F, ">", "$ARGV[0]/leader-pid"; print F $$; close F;
                until_there("$ARGV[0]/end-leader")' "$D"
              exec sleep 30 ) </dev/null >/dev/null 2>&1 &
            # As chela: the command runs before the reply ends.
            while [ ! -s "$D/leader-pid" ]; do sleep 0.05; done
            say '"type":"turn_end","stop_reason":"done"' ;;
        *HOLD*) say '"type":"turn_start"' ;;
        *APPROVE*) say '"type":"turn_start"'
            say '"type":"approval_request","id":"a1","action_hash":"h","tool":"bash","action":"ls"' ;;
        *CLAUDE-CLI*) say '"type":"turn_start"'
            /usr/bin/perl -e 'use POSIX; POSIX::setsid(); exec @ARGV' -- /bin/sh -c \
                'echo $$ > "$1/claude-pid"; sleep 60; true' claude "$D" \
                --output-format stream-json --input-format stream-json --strict-mcp-config \
                --mcp-config '{"mcpServers":{"chela":{"type":"sdk"}}}' </dev/null >/dev/null 2>&1 &
            claude_pid=$!
            while [ ! -s "$D/claude-pid" ]; do sleep 0.05; done
            say '"type":"turn_end","stop_reason":"done"' ;;
        *HELPER*) say '"type":"turn_start"'
            say '"type":"subagent_start","call_id":"c1","agent":"general"'
            say '"type":"turn_end","stop_reason":"done"'
            # The helper ends by itself once the test lets it.
            seq=$((seq+1))
            ( i=0; while [ ! -e "$D/end-helper" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done
              printf '{"seq":%s,"type":"subagent_end","call_id":"c1","status":"ok"}\n' "$seq" ) & ;;
        *STRAY*) say '"type":"turn_start"'
            say '"type":"subagent_start","call_id":"c1","agent":"general"'
            say '"type":"turn_end","stop_reason":"done"'
            say '"type":"approval_request","id":"a1","action_hash":"h","tool":"bash","action":"ls"' ;;
        *CRASHY*) say '"type":"turn_start"'
            say '"type":"subagent_start","call_id":"c1","agent":"general"'
            say '"type":"turn_end","stop_reason":"done"'
            # chela exits by itself, unasked, once the test lets it.
            ( i=0; while [ ! -e "$D/crash" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done
              kill -9 $$ ) & ;;
        *QUEUED*) : ;;
        *TOKEN-USAGE*) say '"type":"turn_start"'
            say '"type":"provider_usage","iteration":1,"input_tokens":10,"output_tokens":2'
            say '"type":"turn_end","stop_reason":"done","input_tokens":10,"output_tokens":2' ;;
        *AGAIN*) say '"type":"turn_end","stop_reason":"duplicate_skipped"' ;;
        *) say '"type":"turn_start"'; say '"type":"turn_end","stop_reason":"done"' ;;
    esac
done
# A side call may finish after turn_end, in the old process's drain.
if [ "$level" = workspace-write ] && [ -e "$D/token-tail" ]; then
    say '"type":"provider_usage","side_call":true,"input_tokens":3,"output_tokens":1'
    say '"type":"subagent_start","call_id":"late"'
fi
echo $$ >> "$D/eof"
if [ -p "$D/release-eof" ]; then
    # This usage event is emitted only after stdin closes, with the child still alive.
    say '"type":"provider_usage","side_call":true,"input_tokens":1'
    IFS= read -r release < "$D/release-eof" || exit 2
fi
# A chela that ends by itself, but later than the bridge first waits (5 s, then 5 s more).
[ ! -e "$D/slow" ] || sleep 6
# A chela that does not end when its input does.
[ ! -e "$D/deaf" ] || exec sleep 60
if [ -n "$claude_pid" ]; then
    kill -KILL -- "-$claude_pid" 2>/dev/null
    wait "$claude_pid" 2>/dev/null
fi
# Closed while its command was still running.
if [ -s "$D/command-pid" ] && kill -0 "$(cat "$D/command-pid")" 2>/dev/null; then echo "$level" >> "$D/cut-off"; fi
"#;

struct Task {
    handle: Handle,
    events: broadcast::Receiver<UiEvent>,
    seen: Vec<UiEvent>,
    dir: tempfile::TempDir,
}

impl Task {
    async fn start(flags: &[&str], bot: bool) -> Self {
        Self::start_with(flags, bot, AskCommands::Off).await
    }

    async fn start_with(flags: &[&str], bot: bool, ask: AskCommands) -> Self {
        let start = TaskStart {
            bot,
            ask,
            ..TaskStart::default()
        };
        Self::begin(flags, start).await
    }

    async fn begin(flags: &[&str], start: TaskStart) -> Self {
        Self::begin_with_relaunch(flags, start, None).await
    }

    async fn begin_with_relaunch(
        flags: &[&str],
        start: TaskStart,
        relaunch: Option<&LaunchEnv>,
    ) -> Self {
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
        let (startup, pending) = prepare_driver(&config, &start, relaunch).unwrap();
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

    /// A task that starts at `sandbox`.
    async fn start_at(sandbox: SandboxPreset) -> Self {
        let start = TaskStart {
            sandbox: Some(sandbox),
            ..TaskStart::default()
        };
        Self::begin(&[], start).await
    }

    async fn send(&self, command: UiCommand) {
        self.handle.commands.send(command).await.unwrap();
    }

    async fn prompt(&self, text: &str) {
        self.send(UiCommand::Prompt {
            ticket: None,
            text: text.into(),
            skill: None,
            shown: None,
            file_ids: vec![],
            limit: None,
        })
        .await;
    }

    /// A window's prompt, numbered `id`: the bridge says what became of it.
    async fn managed(&self, id: u32, text: &str) {
        self.send(UiCommand::Prompt {
            ticket: Some(Ticket {
                socket: 7,
                id,
                prompt_id: None,
            }),
            text: text.into(),
            skill: None,
            shown: None,
            file_ids: vec![],
            limit: None,
        })
        .await;
    }

    async fn fate(&mut self, number: u32, want: PromptFate) {
        self.until(&format!("prompt {number} {want:?}"), |e| {
            matches!(e, UiEvent::ManagedPromptState { socket: 7, id, state, .. }
                if *id == number && *state == want)
        })
        .await;
    }

    fn fates(&self) -> Vec<(u32, PromptFate)> {
        self.seen
            .iter()
            .filter_map(|e| match e {
                UiEvent::ManagedPromptState { id, state, .. } => Some((*id, *state)),
                _ => None,
            })
            .collect()
    }

    fn touch(&self, name: &str) {
        std::fs::write(self.dir.path().join(name), "").unwrap();
    }

    async fn starts(&self, count: usize) {
        tokio::time::timeout(Duration::from_secs(20), async {
            while self.lines("starts").len() < count {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("chela was not started again");
    }

    async fn pick_asking(&self, sandbox: SandboxPreset, ask: bool) {
        self.send(UiCommand::SetSafety {
            sandbox,
            ask,
            confirm_allow_all: sandbox == AllowAll,
            tighten: false,
            id: None,
        })
        .await;
    }

    /// What a window is told about asking: whether the task asks, and whether it was to and cannot.
    fn asking(&self) -> (bool, bool) {
        let info: Value = serde_json::from_str(&self.handle.published.borrow().info).unwrap();
        (info["ask_commands"] == true, info["ask_unmet"] == true)
    }

    /// The line for the transcript that says the level is now `sandbox`.
    async fn changed_to(&mut self, sandbox: &str) -> Value {
        let event = self
            .until(sandbox, |e| {
                let e = frame(e);
                e["type"] == "safety_changed" && e["level"]["sandbox"] == sandbox
            })
            .await;
        self.state("done", |s| s["changing"].is_null()).await;
        frame(&event)
    }

    /// Whether this task is said to have been able to write before.
    fn was_writable(&self) -> bool {
        let info: Value = serde_json::from_str(&self.handle.published.borrow().info).unwrap();
        info["was_writable"] == true
    }

    async fn pick(&self, sandbox: SandboxPreset) {
        self.send(UiCommand::SetSafety {
            sandbox,
            ask: false,
            confirm_allow_all: sandbox == AllowAll,
            tighten: false,
            id: None,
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
async fn token_totals_survive_a_safety_restart_without_counting_turn_end() {
    let mut task = Task::start(&["token-tail"], false).await;
    assert_eq!(task.handle.usage.borrow().event(), None);
    let expected = |read, written, helpers| {
        Some(UiEvent::TaskUsage {
            read,
            written,
            missing: false,
            helpers,
            continued: false,
        })
    };
    task.prompt("TOKEN-USAGE").await;
    task.turn_ends().await;
    assert_eq!(task.handle.usage.borrow().event(), expected(10, 2, false));
    task.pick(AllowAll).await;
    task.changed_to("allow-all").await;
    assert_eq!(task.handle.usage.borrow().event(), expected(13, 3, true));
    task.prompt("TOKEN-USAGE again").await;
    task.turn_ends().await;
    assert_eq!(task.handle.usage.borrow().event(), expected(23, 5, true));
}

/// Closed before its output ended: a call it never got to tell of may be missing.
#[tokio::test]
async fn token_totals_say_so_when_the_old_chela_had_to_be_killed() {
    let mut task = Task::start(&["deaf"], false).await;
    task.prompt("TOKEN-USAGE").await;
    task.turn_ends().await;
    let missing =
        |task: &Task| frame(&task.handle.usage.borrow().event().unwrap())["missing"] == true;
    assert!(!missing(&task));
    task.pick(AllowAll).await;
    task.changed_to("allow-all").await;
    assert!(missing(&task));
}

/// It took its time, but its output was read to the end: nothing is missing.
#[tokio::test]
async fn token_totals_stay_exact_when_the_old_chela_was_only_slow_to_end() {
    let mut task = Task::start(&["slow", "token-tail"], false).await;
    task.prompt("TOKEN-USAGE").await;
    task.turn_ends().await;
    task.pick(AllowAll).await;
    task.changed_to("allow-all").await;
    let usage = frame(&task.handle.usage.borrow().event().unwrap());
    assert_eq!(
        (&usage["read"], &usage["missing"]),
        (&13.into(), &false.into())
    );
}

#[tokio::test]
async fn a_change_starts_the_same_chat_again_with_the_model_in_use_and_one_process() {
    let mut task = Task::start(&["can-switch"], false).await;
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
        ["m1 workspace-write -", "m1 allow-all session-1"]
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
        tighten: false,
        id: None,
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
    task.send(UiCommand::CancelSafety { id: None }).await;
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
async fn messages_wait_while_a_helper_keeps_the_change_waiting_and_go_after_it_in_order() {
    let mut task = Task::start(&[], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick(ReadOnly).await;
    task.managed(1, "first meanwhile").await;
    task.managed(2, "second meanwhile").await;
    task.fate(1, PromptFate::Held).await;
    task.fate(2, PromptFate::Held).await;
    // The reply is over, yet nothing reached the old process.
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());

    task.touch("end-helper");
    task.until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
        .await;
    task.fate(1, PromptFate::Sent).await;
    task.fate(2, PromptFate::Sent).await;
    task.turn_ends().await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), ["read-only", "read-only"]);
    let received = task.lines("received");
    let at = |word: &str| received.iter().position(|line| line.contains(word));
    assert!(at("first meanwhile") < at("second meanwhile"));
    task.one_at_a_time();
}

#[tokio::test]
async fn a_cancelled_change_lets_the_waiting_message_go_at_the_level_in_use() {
    let mut task = Task::start(&[], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick(ReadOnly).await;
    task.managed(1, "meanwhile").await;
    task.fate(1, PromptFate::Held).await;
    task.send(UiCommand::CancelSafety { id: None }).await;
    task.fate(1, PromptFate::Sent).await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), ["workspace-write"]);
    assert_eq!(task.lines("starts").len(), 1);
}

#[tokio::test]
async fn a_failed_change_to_a_stricter_level_gives_the_waiting_messages_back() {
    let mut task = Task::start(&["fail-read-only", "slow-read-only"], false).await;
    task.prompt("HOLD").await;
    task.until("turn", |e| frame(e)["type"] == "turn_started")
        .await;
    task.pick(ReadOnly).await;
    task.managed(1, "held meanwhile").await;
    task.fate(1, PromptFate::Held).await;
    task.send(UiCommand::Interrupt {}).await;
    // Sent while chela is being started again: it waits in the channel, not behind the change.
    task.starts(2).await;
    task.managed(2, "during meanwhile").await;
    task.fate(1, PromptFate::NotSent).await;
    task.fate(2, PromptFate::NotSent).await;
    let state = task.state("kept", |s| !s["failed"].is_null()).await;
    assert_eq!(state["failed"]["outcome"], "kept");

    // A new one, sent knowing the level, goes.
    task.prompt("after").await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
    assert_eq!(task.sent_to("after"), ["workspace-write"]);
}

#[tokio::test]
async fn a_failed_change_to_a_looser_level_sends_the_waiting_message_at_the_stricter_one() {
    let mut task = Task::start(&["fail-allow-all"], false).await;
    task.prompt("HOLD").await;
    task.until("turn", |e| frame(e)["type"] == "turn_started")
        .await;
    task.pick(AllowAll).await;
    task.managed(1, "meanwhile").await;
    task.fate(1, PromptFate::Held).await;
    task.send(UiCommand::Interrupt {}).await;
    task.fate(1, PromptFate::Sent).await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), ["workspace-write"]);
}

#[tokio::test]
async fn a_lost_chat_gives_the_waiting_message_back_before_it_stops() {
    let mut task = Task::start(&[], false).await;
    for flag in ["fail-read-only", "fail-workspace-write"] {
        task.touch(flag);
    }
    task.prompt("HOLD").await;
    task.until("turn", |e| frame(e)["type"] == "turn_started")
        .await;
    task.pick(ReadOnly).await;
    task.managed(1, "meanwhile").await;
    task.fate(1, PromptFate::Held).await;
    task.send(UiCommand::Interrupt {}).await;
    task.until("the stop", |e| matches!(e, UiEvent::AgentStopped { .. }))
        .await;
    assert_eq!(
        task.fates(),
        [(1, PromptFate::Held), (1, PromptFate::NotSent)]
    );
}

#[tokio::test]
async fn a_natural_exit_keeps_successful_writes_sent_even_without_a_turn() {
    let mut task = Task::start(&[], false).await;
    task.managed(1, "CRASHY").await;
    task.turn_ends().await;
    task.managed(2, "QUEUED earlier").await;
    task.fate(2, PromptFate::Sent).await;
    task.touch("crash");
    task.until("the stop", |e| matches!(e, UiEvent::AgentStopped { .. }))
        .await;
    assert_eq!(task.fates(), [(1, PromptFate::Sent), (2, PromptFate::Sent)]);
}

#[tokio::test]
async fn a_message_after_chela_exited_with_a_change_waiting_is_given_back_not_held() {
    let mut task = Task::start(&[], false).await;
    task.prompt("CRASHY").await;
    task.turn_ends().await;
    task.pick(ReadOnly).await;
    task.managed(1, "before").await;
    task.fate(1, PromptFate::Held).await;
    task.touch("crash");
    task.until("the stop", |e| matches!(e, UiEvent::AgentStopped { .. }))
        .await;
    task.managed(2, "after").await;
    task.until("an answer for the late message", |e| {
        matches!(e, UiEvent::ManagedPromptState { id: 2, .. })
    })
    .await;
    assert_eq!(
        task.fates(),
        [
            (1, PromptFate::Held),
            (1, PromptFate::NotSent),
            (2, PromptFate::NotSent)
        ]
    );
}

#[tokio::test]
async fn a_message_chela_had_not_started_is_not_dropped_silently_by_change_now() {
    let mut task = Task::start(&[], false).await;
    task.prompt("HOLD").await;
    task.until("turn", |e| frame(e)["type"] == "turn_started")
        .await;
    // chela takes it and queues it behind the running turn.
    task.managed(1, "QUEUED one").await;
    task.pick(ReadOnly).await;
    task.send(UiCommand::SafetyNow {}).await;
    task.fate(1, PromptFate::Unsure).await;
    task.until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
        .await;
    // Never sent again by itself: chela may have acted on it.
    assert_eq!(task.sent_to("QUEUED"), ["workspace-write"]);
}

#[tokio::test]
async fn an_approval_a_helper_opened_outside_a_turn_is_closed_by_change_now() {
    let mut task = Task::start(&[], false).await;
    task.prompt("STRAY").await;
    task.until("the card", |e| frame(e)["type"] == "approval_asked")
        .await;
    task.pick(ReadOnly).await;
    task.send(UiCommand::SafetyNow {}).await;
    let resolved = task
        .until("the card closes", |e| {
            matches!(e, UiEvent::ApprovalResolved { .. })
        })
        .await;
    assert_eq!(frame(&resolved)["decision"], "reject");
    task.until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
        .await;
    assert_eq!(task.sent_to("approval_answer"), Vec::<String>::new());
    assert!(!*task.handle.approval.borrow());
}

#[tokio::test]
async fn a_prompt_chela_skipped_as_repeated_does_not_keep_a_change_waiting() {
    let mut task = Task::start(&[], false).await;
    task.prompt("AGAIN").await;
    task.pick(ReadOnly).await;
    task.until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
        .await;
}

#[tokio::test]
async fn only_leaving_allow_all_says_a_started_command_may_still_run() {
    let mut task = Task::start(&[], false).await;
    for (to, left) in [(ReadOnly, false), (AllowAll, false), (ReadOnly, true)] {
        task.pick(to).await;
        let changed = task
            .until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
            .await;
        assert_eq!(frame(&changed)["left_allow_all"], left);
        assert_eq!(frame(&changed)["may_run"], false, "no background command");
        task.state("done", |s| s["changing"].is_null()).await;
    }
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

/// Sends a message that starts a background command and waits for its reply to end.
#[cfg(target_os = "macos")]
async fn with_a_command(task: &mut Task) {
    task.prompt("MONITOR").await;
    task.turn_ends().await;
    task.pick(ReadOnly).await;
    task.state("waits for the command", |s| {
        s["pending"]["sandbox"] == "read-only" && s["on_command"] == true
    })
    .await;
    assert_eq!(task.lines("starts").len(), 1);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_change_waits_for_a_background_command_and_is_made_when_it_ends() {
    let mut task = Task::start(&[], false).await;
    with_a_command(&mut task).await;
    task.touch("end-command");
    // Its time limit is ten minutes: the change comes from seeing it gone.
    let changed = task.changed_to("read-only").await;
    assert_eq!(changed["may_run"], false, "it was seen to end");
    assert_eq!(task.lines("cut-off"), Vec::<String>::new());
    task.one_at_a_time();
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_running_claude_cli_does_not_hold_a_picked_change() {
    let mut task = Task::start(&[], false).await;
    task.prompt("CLAUDE-CLI").await;
    task.turn_ends().await;
    let pid = task.lines("claude-pid")[0].parse().unwrap();
    assert!(crate::descendants::leads(pid));
    task.pick(ReadOnly).await;
    assert_eq!(task.changed_to("read-only").await["may_run"], false);
    assert_eq!(
        task.lines("starts"),
        ["m1 workspace-write -", "m1 read-only session-1"]
    );
    task.one_at_a_time();
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn change_now_stops_a_background_command() {
    let mut task = Task::start(&[], false).await;
    with_a_command(&mut task).await;
    task.send(UiCommand::SafetyNow {}).await;
    // The stand-in chela does not stop it as it closes.
    let changed = task.changed_to("read-only").await;
    assert_eq!(changed["may_run"], true);
    // No reply was running, so there was nothing to interrupt.
    assert_eq!(task.sent_to("\"interrupt\""), Vec::<String>::new());
    task.touch("end-command");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_command_over_before_chela_says_it_was_called_holds_no_change() {
    let mut task = Task::start(&[], false).await;
    task.prompt("ENDS").await;
    task.until("looked", |e| frame(e)["type"] == "tool_started")
        .await;
    task.pick(ReadOnly).await;
    task.touch("end-command");
    // Its time limit is ten minutes.
    let changed = task.changed_to("read-only").await;
    assert_eq!(changed["may_run"], false, "it was seen, and seen to end");
    assert_eq!(task.lines("cut-off"), Vec::<String>::new());
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_command_seen_only_while_the_reply_was_silent_is_not_said_to_maybe_run() {
    let mut task = Task::start(&[], false).await;
    task.prompt("QUIET").await;
    task.turn_ends().await;
    task.pick(ReadOnly).await;
    assert_eq!(task.changed_to("read-only").await["may_run"], false);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_command_never_seen_holds_no_change_and_is_said_to_maybe_run_from_then_on() {
    let mut task = Task::start(&[], false).await;
    task.prompt("UNSEEN").await;
    task.turn_ends().await;
    for to in [ReadOnly, WorkspaceWrite] {
        task.pick(to).await;
        let changed = task.changed_to(to.as_arg()).await;
        assert_eq!(changed["may_run"], true);
    }
}

/// The actual start gets the flag only following a literal doctor `true` and without a channel.
#[tokio::test]
async fn doctor_chat_commands_fact_reaches_the_actual_start_argv() {
    for (flag, allowed) in [
        ("chat-commands", true),
        ("chat-commands-string", false),
        ("can-switch", false),
    ] {
        let start = TaskStart {
            sandbox: Some(AllowAll),
            ..TaskStart::default()
        };
        let task = Task::begin(&[flag], start).await;
        assert_eq!(
            task.lines("chat-command-argv").len(),
            if allowed { 1 } else { 0 }
        );
        let info: Value = serde_json::from_str(&task.handle.published.borrow().info).unwrap();
        assert!(
            info.get("can_compact").is_none(),
            "doctor alone never advertises compaction"
        );
    }
}

#[tokio::test]
async fn safety_now_interrupts_compaction_before_restarting_and_refreshes_capability() {
    let mut task = Task::start(&["compact-workspace-write"], false).await;
    task.send(UiCommand::Compact {
        generation: 0,
        request: "first".into(),
    })
    .await;
    task.pick(ReadOnly).await;
    task.managed(1, "after").await;
    task.fate(1, PromptFate::Held).await;
    task.send(UiCommand::Compact {
        generation: 0,
        request: "second".into(),
    })
    .await;
    task.until("busy", |e| matches!(e, UiEvent::CompactResult {request, code: crate::protocol::CompactCode::Busy, ..} if request == "second")).await;
    assert_eq!(task.lines("starts").len(), 1);
    task.send(UiCommand::SafetyNow {}).await;
    task.until("interrupted", |e| matches!(e, UiEvent::CompactResult {request, code: crate::protocol::CompactCode::Interrupted, ..} if request == "first")).await;
    task.changed_to("read-only").await;
    task.fate(1, PromptFate::Sent).await;
    let info: Value = serde_json::from_str(&task.handle.published.borrow().info).unwrap();
    assert!(info.get("can_compact").is_none());
    assert!(task.handle.turn.borrow().compact_request.is_none());
    assert_eq!(task.sent_to("\"type\":\"interrupt\"").len(), 1);
}

#[tokio::test]
async fn safety_reports_a_background_command_even_while_a_summary_blocks_it() {
    use crate::protocol::CompactCode;

    let mut task = Task::start(&["compact-workspace-write"], false).await;
    // Start a real background process group before requesting a summary.
    task.prompt("ORPHAN").await;
    task.turn_ends().await;
    task.send(UiCommand::Compact {
        generation: 0,
        request: "summary".into(),
    })
    .await;
    task.pick(ReadOnly).await;
    task.state("change waits for the command", |s| {
        s["pending"]["sandbox"] == "read-only" && s["on_command"] == true
    })
    .await;
    // Let the leader exit, but keep its group alive: closing chela may now leave it running.
    task.touch("end-leader");
    let waiting = task
        .state("change waits with a command that may outlive it", |s| {
            s["pending"]["sandbox"] == "read-only" && s["command_left"] == true
        })
        .await;
    assert_eq!(waiting["on_command"], true);
    assert_eq!(
        task.handle.turn.borrow().compact_request.as_deref(),
        Some("summary")
    );
    assert_eq!(task.lines("starts").len(), 1);

    // Stopping just the summary must not remove the command blocker.
    task.send(UiCommand::StopCompact {
        request: "summary".into(),
    })
    .await;
    task.until("summary interrupted", |e| {
        matches!(e, UiEvent::CompactResult { request, code: CompactCode::Interrupted, .. } if request == "summary")
    })
    .await;
    let waiting = task
        .state("the command still blocks the change", |s| {
            s["pending"]["sandbox"] == "read-only" && s["on_command"] == true
        })
        .await;
    assert_eq!(waiting["command_left"], true);
    assert!(task.handle.turn.borrow().compact_request.is_none());
    task.send(UiCommand::SafetyNow {}).await;
    assert_eq!(task.changed_to("read-only").await["may_run"], true);
    task.touch("end-command");
}

#[tokio::test(flavor = "current_thread")]
async fn compact_admitted_before_a_safety_pick_is_not_sent_to_the_replacement() {
    use crate::protocol::CompactCode;

    let mut task = Task::start(&["compact-workspace-write", "compact-read-only"], false).await;
    let generation = task.handle.published.borrow().compact_generation;
    // Model the socket admitting both commands before the driver sees either. No yield
    // between sampling the current generation and enqueuing the two commands.
    task.handle
        .commands
        .try_send(UiCommand::SetSafety {
            sandbox: ReadOnly,
            ask: false,
            confirm_allow_all: false,
            tighten: false,
            id: None,
        })
        .unwrap();
    task.handle
        .commands
        .try_send(UiCommand::Compact {
            request: "old".into(),
            generation,
        })
        .unwrap();
    task.until("stale compact refusal", |e| {
        matches!(e, UiEvent::CompactResult { request, code: CompactCode::Busy, .. } if request == "old")
    })
    .await;
    task.state("replacement ready", |s| {
        s["level"]["sandbox"] == "read-only" && s["changing"].is_null()
    })
    .await;

    let fresh = task.handle.published.borrow().clone();
    assert!(fresh.can_compact);
    assert_ne!(fresh.compact_generation, generation);
    // A request admitted at the new generation does reach the new child.
    task.send(UiCommand::Compact {
        request: "fresh".into(),
        generation: fresh.compact_generation,
    })
    .await;
    task.send(UiCommand::StopCompact {
        request: "fresh".into(),
    })
    .await;
    task.until("fresh compact interrupted", |e| {
        matches!(e, UiEvent::CompactResult { request, code: CompactCode::Interrupted, .. } if request == "fresh")
    })
    .await;
    assert_eq!(task.sent_to("\"name\":\"compact\""), ["read-only"]);
}

#[tokio::test]
async fn closing_returns_the_open_steer_and_a_queued_one_once_before_the_tail() {
    let steer = |request: &str, reply: u64| {
        let mut command: UiCommand = serde_json::from_value(serde_json::json!({
            "type":"steer", "request":request, "text":"added"
        }))
        .unwrap();
        if let UiCommand::Steer { reply: of, .. } = &mut command {
            *of = reply;
        }
        command
    };
    let mut task = Task::start(&["steers"], false).await;
    task.prompt("HOLD").await;
    task.until("the reply", |e| matches!(e, UiEvent::TurnStarted))
        .await;
    task.send(steer("first", 1)).await;
    let mut turn = task.handle.turn.subscribe();
    tokio::time::timeout(
        Duration::from_secs(20),
        turn.wait_for(|view| view.steer_request.as_deref() == Some("first")),
    )
    .await
    .expect("the first steer was not sent")
    .unwrap();
    // Enqueue and close with no yield on this current-thread runtime, so this request is
    // settled without writing it to the child.
    task.handle.commands.try_send(steer("queued", 1)).unwrap();
    task.handle.request_child_stop();
    task.until("the tail", |e| matches!(e, UiEvent::ManagedPromptTail))
        .await;
    let results = |task: &Task| -> Vec<_> {
        let mut all: Vec<_> = task
            .seen
            .iter()
            .map(frame)
            .filter(|e| e["type"] == "steer_result")
            .map(|e| (e["request"].to_string(), e["code"].to_string()))
            .collect();
        all.sort();
        all
    };
    let returned = |request: &str| (format!("\"{request}\""), "\"returned\"".to_owned());
    assert_eq!(results(&task), [returned("first"), returned("queued")]);
    task.until("stopped", |e| matches!(e, UiEvent::AgentStopped { .. }))
        .await;
    assert_eq!(results(&task).len(), 2);
    assert_eq!(task.sent_to("\"type\":\"steer\"").len(), 1);
}

#[tokio::test]
async fn closing_ends_an_unanswered_compact_once_before_the_tail() {
    let mut task = Task::start(&["compact-workspace-write"], false).await;
    task.send(UiCommand::Compact {
        generation: 0,
        request: "first".into(),
    })
    .await;
    task.managed(1, "held").await;
    task.fate(1, PromptFate::Held).await;
    // Enqueue and close with no yield on this current-thread runtime, so this request
    // must be settled without writing it to the child.
    task.handle
        .commands
        .try_send(UiCommand::Compact {
            generation: 0,
            request: "queued".into(),
        })
        .unwrap();
    task.handle.request_child_stop();
    task.fate(1, PromptFate::NotSent).await;
    task.until("the tail", |e| matches!(e, UiEvent::ManagedPromptTail))
        .await;
    let results: Vec<_> = task
        .seen
        .iter()
        .filter(|e| matches!(e, UiEvent::CompactResult { .. }))
        .map(frame)
        .collect();
    assert_eq!(results.len(), 2);
    assert!(results.contains(&serde_json::json!({
        "type":"compact_result", "request":"queued", "code":"unavailable"
    })));
    assert!(results.contains(&serde_json::json!({
        "type":"compact_result", "request":"first", "code":"unknown"
    })));
    task.until("stopped", |e| matches!(e, UiEvent::AgentStopped { .. }))
        .await;
    assert_eq!(
        task.seen
            .iter()
            .filter(|e| matches!(e, UiEvent::CompactResult { .. }))
            .count(),
        2
    );
    assert_eq!(task.sent_to("\"name\":\"compact\"").len(), 1);
    assert!(task.handle.turn.borrow().compact_request.is_none());
    assert_eq!(task.sent_to("\"type\":\"end\"").len(), 1);
    assert_eq!(task.sent_to("\"type\":\"interrupt\"").len(), 1);
}

/// A chat on `m1` switched to `m2`, then its level changed.
async fn switched_then_changed(flags: &[&str]) -> Task {
    let mut task = Task::start(&[&["can-switch"], flags].concat(), false).await;
    task.send(UiCommand::SetModel {
        model: "m2".into(),
        request: "r1".into(),
    })
    .await;
    task.until("switched", |e| {
        matches!(e, UiEvent::ModelSwitchResult { .. })
    })
    .await;
    task.pick(ReadOnly).await;
    task.prompt("after").await;
    task.until("changed", |e| matches!(e, UiEvent::SafetyChanged { .. }))
        .await;
    task.turn_ends().await;
    task
}

/// The model of the chat and the one it can switch back from, as a window that attaches is told.
fn told(task: &Task) -> (Value, Option<String>) {
    let published = task.handle.published.borrow();
    let info: Value = serde_json::from_str(&published.info).unwrap();
    (info["model"].clone(), published.switch_from.clone())
}

#[tokio::test]
async fn a_change_keeps_the_model_the_chat_started_on_and_goes_back_to_its_model_first() {
    let task = switched_then_changed(&[]).await;
    assert_eq!(
        task.lines("starts"),
        ["m1 workspace-write -", "m1 read-only session-1"]
    );
    let new: Vec<String> = task
        .lines("received")
        .into_iter()
        .filter(|line| line.starts_with("read-only "))
        .collect();
    assert!(
        new[0].contains("\"set_model\"") && new[0].contains("\"m2\""),
        "{new:?}"
    );
    assert!(new[1].contains("after"), "{new:?}");
    assert_eq!(told(&task), (Value::from("m2"), Some("m1".to_owned())));
    // One switch, the person's own: going back to it is not news.
    let results = task.seen.iter().filter(|e| {
        matches!(
            e,
            UiEvent::ModelSwitched { .. } | UiEvent::ModelSwitchResult { .. }
        )
    });
    assert_eq!(results.count(), 2, "{:?}", task.seen);
    task.one_at_a_time();
}

#[tokio::test]
async fn a_switch_back_that_is_refused_starts_chela_on_the_chats_model_instead() {
    let task = switched_then_changed(&["refuse-switch-read-only"]).await;
    assert_eq!(
        task.lines("starts"),
        [
            "m1 workspace-write -",
            "m1 read-only session-1",
            "m2 read-only session-1"
        ]
    );
    // The message ran once, on the chela started on the chat's model.
    assert_eq!(task.sent_to("after"), ["read-only"]);
    assert_eq!(told(&task), (Value::from("m2"), Some("m2".to_owned())));
    task.one_at_a_time();
}

/// A task that was to ask and could not (the launch check got no answer). Linux always asks.
/// A change sent without asking is the person's choice for this chat (#564).
#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_change_made_without_asking_ends_the_chats_unmet_wish() {
    let mut task = Task::start_with(&[], false, AskCommands::Unmet).await;
    assert_eq!(task.asking(), (false, true));
    task.pick(ReadOnly).await;
    task.changed_to("read-only").await;
    assert_eq!(task.asking(), (false, false));
    // So Allow all has no asking to remember.
    task.pick(AllowAll).await;
    let state = task
        .state("allow all", |s| s["level"]["sandbox"] == "allow-all")
        .await;
    assert_eq!(state["ask_before"], false);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_change_that_is_to_ask_is_refused_where_chela_cannot_and_the_wish_stays_unmet() {
    let task = Task::start_with(&[], false, AskCommands::Unmet).await;
    task.pick_asking(ReadOnly, true).await;
    let state = task.state("refused", |s| !s["failed"].is_null()).await;
    assert_eq!(state["failed"]["outcome"], "cannot_ask");
    assert_eq!(state["failed"]["level"]["ask"], true);
    assert_eq!(state["level"]["sandbox"], "workspace-write");
    assert_eq!(state["changeable"], true);
    assert_eq!(task.asking(), (false, true));
    // chela was never started at the level asked for without its asking.
    assert_eq!(
        task.lines("starts"),
        ["m1 workspace-write -", "m1 workspace-write session-1"]
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn leaving_allow_all_to_ask_is_refused_where_chela_cannot_and_stays_on_allow_all() {
    let mut task = Task::start(&[], false).await;
    task.pick(AllowAll).await;
    task.changed_to("allow-all").await;
    task.pick_asking(ReadOnly, true).await;
    let state = task.state("refused", |s| !s["failed"].is_null()).await;
    assert_eq!(state["failed"]["outcome"], "cannot_ask");
    assert_eq!(state["level"]["sandbox"], "allow-all");
    // The way on: without the asking, as the person chooses.
    task.pick(ReadOnly).await;
    task.changed_to("read-only").await;
    assert_eq!(task.asking(), (false, false));
}

/// A command that leaves something running (`server & echo started`): its shell ends, and what it
/// started is still in its process group.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_change_waits_for_what_a_command_left_running_after_its_shell_ended() {
    let mut task = Task::start(&[], false).await;
    task.prompt("ORPHAN").await;
    task.turn_ends().await;
    task.pick(ReadOnly).await;
    // Found: closing chela would stop it.
    task.state("found", |s| {
        s["on_command"] == true && s["command_left"] == false
    })
    .await;
    task.touch("end-leader");
    // Closing chela would no longer stop what is left, and the change still waits for it.
    let state = task
        .state("left behind", |s| s["command_left"] == true)
        .await;
    assert_eq!(state["on_command"], true);
    assert_eq!(state["pending"]["sandbox"], "read-only");
    assert_eq!(task.lines("starts").len(), 1);
    task.touch("end-command");
    task.state("changed", |s| {
        s["level"]["sandbox"] == "read-only" && s["pending"].is_null()
    })
    .await;
    task.one_at_a_time();
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_command_that_ended_since_the_reply_is_not_said_to_be_waited_for() {
    let mut task = Task::start(&[], false).await;
    task.prompt("ORPHAN").await;
    task.turn_ends().await;
    let leader: i32 = task.lines("leader-pid").concat().parse().unwrap();
    task.touch("end-leader");
    task.touch("end-command");
    tokio::time::timeout(Duration::from_secs(20), async {
        while !crate::descendants::group_empty(leader) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the command ends");
    task.pick(ReadOnly).await;
    let state = task
        .state("taken", |s| {
            !s["pending"].is_null() || s["level"]["sandbox"] == "read-only"
        })
        .await;
    assert_eq!(state["on_command"], false);
    task.changed_to("read-only").await;
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn change_now_with_a_leftover_says_it_until_it_is_known_to_be_gone() {
    let mut task = Task::start(&[], false).await;
    task.prompt("ORPHAN").await;
    task.turn_ends().await;
    task.touch("end-leader");
    task.prompt("HOLD").await;
    task.until("working", |e| frame(e)["type"] == "turn_started")
        .await;
    task.pick(ReadOnly).await;
    task.send(UiCommand::SafetyNow {}).await;
    assert_eq!(task.changed_to("read-only").await["may_run"], true);
    // It holds no later change, and a change does not clear the line.
    task.pick(WorkspaceWrite).await;
    assert_eq!(task.changed_to("workspace-write").await["may_run"], true);
    task.touch("end-command");
    // The line goes with a change made after its group is empty.
    let mut to = ReadOnly;
    while {
        task.pick(to).await;
        task.changed_to(to.as_arg()).await["may_run"] == true
    } {
        to = if to == ReadOnly {
            WorkspaceWrite
        } else {
            ReadOnly
        };
    }
}

#[tokio::test]
async fn a_task_says_it_could_write_only_once_it_has_been_able_to() {
    let mut task = Task::start_at(ReadOnly).await;
    assert!(!task.was_writable());
    task.pick(WorkspaceWrite).await;
    task.changed_to("workspace-write").await;
    assert!(!task.was_writable(), "Read only until now");
    task.pick(ReadOnly).await;
    task.changed_to("read-only").await;
    assert!(task.was_writable());

    let mut task = Task::start(&[], false).await;
    task.pick(ReadOnly).await;
    task.changed_to("read-only").await;
    assert!(task.was_writable());
}

/// A chat that can ask, at `ask`.
#[cfg(target_os = "macos")]
async fn asking_task(ask: AskCommands) -> Task {
    Task::start_with(&["can-ask"], false, ask).await
}

/// Changes to `sandbox`, asking or not, and gives what a window is then told.
#[cfg(target_os = "macos")]
async fn moved(task: &mut Task, sandbox: SandboxPreset, ask: bool) -> Value {
    task.pick_asking(sandbox, ask).await;
    let name = sandbox.as_arg();
    task.state(name, |s| {
        s["level"]["sandbox"] == name
            && s["level"]["ask"] == ask
            && s["pending"].is_null()
            && s["changing"].is_null()
    })
    .await
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn allow_all_remembers_whether_this_chat_was_asking_through_round_trips() {
    let mut task = asking_task(AskCommands::Off).await;
    // Asking is turned on in this chat only, after it started.
    let state = moved(&mut task, WorkspaceWrite, true).await;
    assert_eq!(state["ask_before"], true);
    for sandbox in [ReadOnly, WorkspaceWrite] {
        let state = moved(&mut task, AllowAll, false).await;
        assert_eq!(state["ask_before"], true, "asking was on when it was left");
        let state = moved(&mut task, sandbox, true).await;
        assert_eq!(state["ask_before"], true);
        assert_eq!(task.asking(), (true, false));
    }
    // Turned off on purpose, before Allow all: it stays off.
    moved(&mut task, WorkspaceWrite, false).await;
    for _ in 0..2 {
        let state = moved(&mut task, AllowAll, false).await;
        assert_eq!(state["ask_before"], false);
        let state = moved(&mut task, WorkspaceWrite, false).await;
        assert_eq!(state["ask_before"], false);
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_wish_to_ask_still_waiting_when_allow_all_is_picked_is_remembered() {
    let mut task = asking_task(AskCommands::Off).await;
    task.prompt("HOLD").await;
    task.until("working", |e| frame(e)["type"] == "turn_started")
        .await;
    // Both picks wait for the reply: the second replaces the first before it was made.
    task.pick_asking(WorkspaceWrite, true).await;
    task.pick(AllowAll).await;
    task.state("allow all waits", |s| {
        s["pending"]["sandbox"] == "allow-all"
    })
    .await;
    task.send(UiCommand::SafetyNow {}).await;
    let state = task
        .state("allow all", |s| s["level"]["sandbox"] == "allow-all")
        .await;
    assert_eq!(state["ask_before"], true);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn allow_all_remembers_an_unmet_wish_to_ask() {
    let mut task = Task::start_with(&[], false, AskCommands::Unmet).await;
    task.state("told", |s| s["ask_before"] == true).await;
    task.pick(AllowAll).await;
    task.changed_to("allow-all").await;
    let state = task
        .state("allow all", |s| s["level"]["sandbox"] == "allow-all")
        .await;
    assert_eq!(state["ask_before"], true);
    assert_eq!(task.asking(), (false, false));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn turning_asking_off_at_the_level_in_use_ends_the_unmet_wish_without_a_restart() {
    let task = Task::start_with(&[], false, AskCommands::Unmet).await;
    let starts = task.lines("starts").len();
    task.pick(WorkspaceWrite).await;
    let state = task.state("over", |s| s["ask_before"] == false).await;
    assert_eq!(state["level"]["sandbox"], "workspace-write");
    assert_eq!(task.asking(), (false, false));
    assert_eq!(task.lines("starts").len(), starts);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_chat_that_started_in_allow_all_has_no_asking_to_go_back_to() {
    let task = Task::start_at(AllowAll).await;
    let state = task.state("told", |s| s["changeable"] == true).await;
    assert_eq!(state["level"]["sandbox"], "allow-all");
    assert!(state["ask_before"].is_null());
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_check_that_gives_no_answer_is_not_told_as_a_chela_that_cannot_ask() {
    let task = Task::start_with(&["no-answer"], false, AskCommands::Unmet).await;
    task.pick_asking(ReadOnly, true).await;
    let state = task.state("refused", |s| !s["failed"].is_null()).await;
    assert_eq!(state["failed"]["outcome"], "ask_unanswered");
    assert_eq!(state["level"]["sandbox"], "workspace-write");
    assert_eq!(state["changeable"], true);
    assert_eq!(task.asking(), (false, true));
    // Asked again once chela answers: the change is made, asking.
    std::fs::remove_file(task.dir.path().join("no-answer")).unwrap();
    task.touch("can-ask");
    task.pick_asking(ReadOnly, true).await;
    task.state("changed", |s| {
        s["level"]["sandbox"] == "read-only" && s["level"]["ask"] == true
    })
    .await;
    assert_eq!(task.lines("asking"), ["read-only"]);
}

/// A report that said "cannot" is not remembered as such, but what it said about the model is.
/// A later check with no answer is still no answer about asking.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn no_answer_after_an_earlier_report_is_still_no_answer_about_asking() {
    let task = Task::start_with(&["can-switch"], false, AskCommands::Unmet).await;
    task.pick_asking(ReadOnly, true).await;
    let state = task.state("refused", |s| !s["failed"].is_null()).await;
    assert_eq!(state["failed"]["outcome"], "cannot_ask");
    task.touch("no-answer");
    task.pick_asking(ReadOnly, true).await;
    let state = task
        .state("no answer", |s| s["failed"]["outcome"] == "ask_unanswered")
        .await;
    assert_eq!(state["level"]["sandbox"], "workspace-write");
}

// Closing a task lets chela end by itself (so it releases its session), and the host is told that session.

use crate::child_owner::Terminal;
use crate::journal::{Note, Sink, TEST_SINK, TurnEnd};
use std::os::unix::process::ExitStatusExt;
use std::sync::{Arc, Mutex};

#[derive(Default, Clone)]
struct Engines(Arc<Mutex<Vec<(String, PathBuf)>>>);
impl crate::journal::Task for Engines {
    fn user(&self, _text: &str, _note: Option<Note>, _prompt_id: Option<&str>) {}
    fn reply(&self, _text: &str) {}
    fn turn(&self, _end: TurnEnd) {}
    fn close(&self) {}
    fn engine(&self, session: &str, folder: &std::path::Path) {
        self.0.lock().unwrap().push((session.into(), folder.into()));
    }
}
impl Sink for Engines {
    fn open(&self, _folder: &str) -> Option<(String, Box<dyn crate::journal::Task>)> {
        Some(("c".repeat(32), Box::new(self.clone())))
    }
}

async fn journaled(flags: &[&str], bot: bool) -> (Task, Engines) {
    let engines = Engines::default();
    TEST_SINK.set(Some(Arc::new(engines.clone())));
    let task = Task::start(flags, bot).await;
    TEST_SINK.set(None);
    (task, engines)
}

impl Engines {
    fn told(&self) -> Vec<(String, PathBuf)> {
        self.0.lock().unwrap().clone()
    }
}

async fn ended(handle: &Handle) -> std::process::ExitStatus {
    let child = handle.child_observer();
    let end = tokio::time::timeout(Duration::from_secs(40), child.terminal())
        .await
        .expect("chela's end was never observed");
    let Terminal::Exited { status, .. } = end else {
        panic!("{end:?}");
    };
    status
}

#[tokio::test]
async fn the_host_is_told_the_session_and_real_folder_and_again_after_a_change() {
    let (mut task, engines) = journaled(&["new-id"], false).await;
    let work = task.dir.path().join("work").canonicalize().unwrap();
    assert_eq!(engines.told(), [("session-1".to_owned(), work.clone())]);
    task.pick(ReadOnly).await;
    task.changed_to("read-only").await;
    assert_eq!(
        engines.told(),
        [
            ("session-1".to_owned(), work.clone()),
            ("session-2".to_owned(), work)
        ]
    );
}

#[tokio::test]
async fn a_bot_is_asked_for_no_session_and_a_chela_that_says_none_reports_none() {
    let (task, engines) = journaled(&[], true).await;
    assert!(engines.told().is_empty());
    assert!(task.lines("id-paths").is_empty());
    let (task, engines) = journaled(&["no-id"], false).await;
    assert!(engines.told().is_empty());
    assert_eq!(task.lines("id-paths").len(), 1);
}

/// A close during a reply: chela is told to run nothing more and to stop the reply, its input closes, and it ends by
/// itself. The message the bridge was holding is never sent and chela is not started again for the waiting change.
#[tokio::test]
async fn a_close_during_a_reply_ends_chela_by_itself_and_sends_nothing_that_waited() {
    let mut task = Task::start(&[], false).await;
    task.managed(1, "HOLD").await;
    task.until("the reply", |e| matches!(e, UiEvent::TurnStarted))
        .await;
    // A completed write stays sent even when no matching turn has started.
    task.managed(4, "QUEUED earlier").await;
    task.fate(4, PromptFate::Sent).await;
    task.pick(ReadOnly).await;
    task.managed(2, "NEXT-WAITING").await;
    task.fate(2, PromptFate::Held).await;
    // No yield between accepting the queued prompt and fencing dispatch.
    task.handle
        .commands
        .try_send(UiCommand::Prompt {
            ticket: Some(Ticket {
                socket: 7,
                id: 3,
                prompt_id: Some(*b"00000000000000000000000000000003"),
            }),
            text: "NEXT-QUEUED".into(),
            skill: None,
            shown: None,
            file_ids: vec![],
            limit: None,
        })
        .unwrap();
    task.handle.request_child_stop();
    task.until("the prompt tail", |e| {
        matches!(e, UiEvent::ManagedPromptTail)
    })
    .await;
    assert_eq!(
        task.fates(),
        [
            (1, PromptFate::Sent),
            (4, PromptFate::Sent),
            (2, PromptFate::Held),
            (2, PromptFate::NotSent),
            (3, PromptFate::NotSent),
        ]
    );
    assert!(task.seen.iter().any(|event| matches!(event,
        UiEvent::ManagedPromptState { id: 3, prompt_id: Some(id), .. }
        if id == "00000000000000000000000000000003"
    )));
    assert!(ended(&task.handle).await.success(), "chela was killed");
    let received = task.lines("received");
    let at = |word: &str| received.iter().position(|l| l.contains(word));
    let end = at(r#""type":"end""#).expect("no end frame");
    let interrupt = at(r#""type":"interrupt""#).expect("no interrupt");
    assert!(end < interrupt, "{received:?}");
    assert!(at("NEXT-").is_none(), "{received:?}");
    assert_eq!(task.lines("starts").len(), 1);
    let end = task.handle.child_observer().terminal().await;
    assert!(
        matches!(
            end,
            Terminal::Exited {
                stop: Some(crate::child_owner::StopCause::Requested),
                ..
            }
        ),
        "{end:?}"
    );
}

async fn prompt_tail(task: &mut Task) {
    tokio::time::timeout(
        AT_ONCE,
        task.until("the prompt tail", |e| {
            matches!(e, UiEvent::ManagedPromptTail)
        }),
    )
    .await
    .expect("prompt tail waited for chela");
}

// Wait for an event the fake emits only after EOF, and hold its exit until the test releases it.
async fn replacement_at_eof(task: &Task, command: UiCommand) -> std::fs::File {
    let gate = task.dir.path().join("release-eof");
    assert!(
        std::process::Command::new("mkfifo")
            .arg(&gate)
            .status()
            .unwrap()
            .success()
    );
    let release = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(gate)
        .unwrap();
    task.send(command).await;
    let mut usage = task.handle.usage.subscribe();
    tokio::time::timeout(
        AT_ONCE,
        usage.wait_for(|u| matches!(u.event(), Some(UiEvent::TaskUsage { read: 1, .. }))),
    )
    .await
    .expect("old chela did not observe EOF")
    .unwrap();
    release
}

#[tokio::test]
async fn close_does_not_kill_the_old_chela_already_draining_after_eof() {
    use std::io::Write;

    let mut task = Task::start(&[], false).await;
    let mut release = replacement_at_eof(
        &task,
        UiCommand::SetSafety {
            sandbox: ReadOnly,
            ask: false,
            confirm_allow_all: false,
            tighten: false,
            id: None,
        },
    )
    .await;
    task.handle.request_child_stop();
    prompt_tail(&mut task).await;
    // On this current-thread runtime, the driver has polled its close path before we resume.
    assert!(!task.handle.child_stop_requested());
    release.write_all(b"go\n").unwrap();
    assert!(ended(&task.handle).await.success());
    assert_eq!(task.lines("starts").len(), 1);
}

#[tokio::test]
async fn close_reports_replacement_prompt_fates_and_tail_before_the_old_chela_exits() {
    use std::io::Write;

    let mut task = Task::start(&[], false).await;
    task.managed(1, "HOLD").await;
    task.until("the reply", |e| matches!(e, UiEvent::TurnStarted))
        .await;
    // The fixture has consumed HOLD's turn_start; QUEUED emits no turn_start or rejection.
    task.managed(2, "QUEUED").await;
    task.fate(2, PromptFate::Sent).await;
    task.pick(ReadOnly).await;
    task.managed(3, "waiting behind Safety").await;
    task.fate(3, PromptFate::Held).await;
    // SafetyNow sends interrupt, whose turn_end finishes HOLD before the bridge closes stdin.
    let mut release = replacement_at_eof(&task, UiCommand::SafetyNow {}).await;
    task.managed(4, "waiting in the driver queue").await;
    task.handle.request_child_stop();
    prompt_tail(&mut task).await;
    assert_eq!(
        task.fates(),
        [
            (1, PromptFate::Sent),
            (2, PromptFate::Sent),
            (3, PromptFate::Held),
            (2, PromptFate::Unsure),
            (3, PromptFate::NotSent),
            (4, PromptFate::NotSent),
        ]
    );
    assert!(task.handle.child_observer().try_terminal().is_none());
    release.write_all(b"go\n").unwrap();
    assert!(ended(&task.handle).await.success());
}

#[tokio::test]
async fn close_reports_the_tail_and_still_observes_a_replacement_installed_late() {
    let (entered, entering) = tokio::sync::oneshot::channel();
    let (release, released) = std::sync::mpsc::channel();
    let gate = std::sync::Mutex::new(Some((entered, released)));
    let relaunch: LaunchEnv = Arc::new(move |_| {
        if let Some((entered, released)) = gate.lock().unwrap().take() {
            let _ = entered.send(());
            let _ = released.recv_timeout(AT_ONCE * 2);
        }
        Vec::new()
    });
    let mut task = Task::begin_with_relaunch(&[], TaskStart::default(), Some(&relaunch)).await;
    task.pick(ReadOnly).await;
    tokio::time::timeout(AT_ONCE, entering)
        .await
        .expect("replacement did not reach the spawn gate")
        .unwrap();
    task.handle.request_child_stop();
    prompt_tail(&mut task).await;
    // The predecessor has already exited. Its terminal state must not settle the slot while
    // the blocking spawn still owns the replacement guard.
    assert!(task.handle.child_observer().try_terminal().is_none());
    release.send(()).unwrap();
    assert!(
        !ended(&task.handle).await.success(),
        "observed the predecessor"
    );
}

#[tokio::test]
async fn a_close_waited_for_on_a_thread_returns_once_chela_has_ended() {
    let task = Task::start(&[], false).await;
    let Task { handle, dir, .. } = task;
    let end = tokio::task::spawn_blocking(move || {
        handle.stop_until(std::time::Instant::now() + Duration::from_secs(30))
    })
    .await
    .unwrap();
    assert!(
        matches!(end, crate::lifecycle::Teardown::Exited(status) if status.success()),
        "{end:?}"
    );
    assert!(dir.path().join("eof").exists());
}

/// Each is asked to end at once, not one after another: all have seen their input close while all still run. None
/// ends by itself, so each is killed.
#[tokio::test]
async fn several_chelas_that_ignore_eof_are_closed_together_and_all_killed() {
    let mut tasks = Vec::new();
    for _ in 0..3 {
        tasks.push(Task::start(&["deaf"], false).await);
    }
    for task in &tasks {
        task.handle.request_child_stop();
    }
    tokio::time::timeout(Duration::from_secs(20), async {
        while tasks.iter().any(|t| t.lines("eof").is_empty()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("a chela's input was not closed");
    for task in &tasks {
        let pid = task.lines("pid")[0].clone();
        let alive = std::process::Command::new("/bin/kill")
            .args(["-0", &pid])
            .status()
            .unwrap();
        assert!(alive.success(), "one was ended before another was asked");
    }
    for task in &tasks {
        assert_eq!(ended(&task.handle).await.signal(), Some(9));
    }
}

/// A caller with less time than the usual grace: the kill comes early enough to be seen in it.
#[tokio::test]
async fn a_short_deadline_shortens_the_wait_for_a_deaf_chela() {
    let task = Task::start(&["deaf"], false).await;
    let Task {
        handle, dir: _dir, ..
    } = task;
    let end = tokio::task::spawn_blocking(move || {
        handle.stop_until(std::time::Instant::now() + Duration::from_secs(3))
    })
    .await
    .unwrap();
    assert!(
        matches!(end, crate::lifecycle::Teardown::Exited(status) if status.signal() == Some(9)),
        "{end:?}"
    );
}

/// Waits until `done`; the limit only turns a hang into a failure.
async fn waited(what: &str, mut done: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(20), async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{what} never happened"));
}

/// Well inside the time a chela that can be told gets to end.
const AT_ONCE: Duration = Duration::from_secs(4);

/// chela stops reading and a write is stuck on the full pipe: a close does not wait for that write, or for a chela it
/// cannot tell anything.
#[tokio::test]
async fn a_close_during_a_blocked_write_kills_chela_at_once() {
    crate::wire::WRITE_WAITING.set(false);
    let task = Task::start(&[], false).await;
    task.managed(1, "STOP-READING").await;
    waited("the stop", || {
        task.dir.path().join("stopped-reading").exists()
    })
    .await;
    // Two of the largest prompts are more than a pipe holds.
    let big = "a".repeat(crate::protocol::MAX_TEXT);
    task.managed(2, &big).await;
    task.managed(3, &big).await;
    waited("a blocked write", || crate::wire::WRITE_WAITING.get()).await;
    task.handle.request_child_stop();
    let status = tokio::time::timeout(AT_ONCE, ended(&task.handle))
        .await
        .expect("chela was left running");
    assert_eq!(status.signal(), Some(9));
}

/// The close itself cannot be written: chela is not left to go on for the grace time.
#[tokio::test]
async fn a_close_that_cannot_be_written_kills_chela_at_once() {
    let task = Task::start(&[], false).await;
    task.managed(1, "SHUT-INPUT").await;
    waited("the closed pipe", || {
        task.dir.path().join("input-shut").exists()
    })
    .await;
    task.handle.request_child_stop();
    let status = tokio::time::timeout(AT_ONCE, ended(&task.handle))
        .await
        .expect("chela was left running");
    assert_eq!(status.signal(), Some(9));
}

/// The host's side of a chat carried on: what it was told, and whether it is still held.
struct Held(Engines, Arc<Mutex<Vec<String>>>);
impl crate::journal::Continued for Held {
    fn open(&self, folder: &str) -> Option<(String, Box<dyn crate::journal::Task>)> {
        self.1.lock().unwrap().push(folder.to_owned());
        Some(("d".repeat(32), Box::new(self.0.clone())))
    }
}

struct Continuing {
    dir: tempfile::TempDir,
    config: Config,
    start: TaskStart,
    engines: Engines,
    opened: Arc<Mutex<Vec<String>>>,
    held: std::sync::Weak<Held>,
}

/// A start that carries the conversation `sess-9` on in the fake chela's folder.
fn continuing(files: &[(&str, &str)]) -> Continuing {
    let dir = tempfile::tempdir().unwrap();
    for (name, text) in files {
        std::fs::write(dir.path().join(name), text).unwrap();
    }
    let work = dir.path().join("work");
    std::fs::create_dir(&work).unwrap();
    let work = work.canonicalize().unwrap();
    let script = dir.path().join("chela");
    std::fs::write(&script, FAKE.replace("@DIR@", dir.path().to_str().unwrap())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    let engines = Engines::default();
    let opened = Arc::new(Mutex::new(Vec::new()));
    let host = Arc::new(Held(engines.clone(), opened.clone()));
    let held = Arc::downgrade(&host);
    let start = TaskStart {
        folder: Some(crate::folder::resolve(work.to_str().unwrap()).unwrap()),
        continuing: Some(crate::journal::Continuation::new(
            "sess-9",
            work.clone(),
            host,
        )),
        ..TaskStart::default()
    };
    let config = Config {
        chela: script,
        cwd: work,
        model: "m1".into(),
        port: 0,
        ui_dir: None,
        launch_env: None,
    };
    Continuing {
        dir,
        config,
        start,
        engines,
        opened,
        held,
    }
}

#[tokio::test]
async fn a_continuing_start_runs_chela_with_continue_and_keeps_the_chat_until_it_ends() {
    let c = continuing(&[("no-id", "")]);
    let (startup, pending) = prepare_driver(&c.config, &c.start, None).unwrap();
    let ready = pending.ready().await.unwrap();
    startup.check_ready(&ready).unwrap();
    let handle = startup.into_handle(ready);
    drop(c.start);
    let starts = std::fs::read_to_string(c.dir.path().join("starts")).unwrap();
    assert_eq!(starts, "m1 workspace-write sess-9\n");
    assert_eq!(c.opened.lock().unwrap().len(), 1);
    // chela wrote no id file: the conversation it was told to continue is still the one.
    let work = c.config.cwd.clone();
    assert_eq!(c.engines.told(), [("sess-9".to_owned(), work)]);
    assert!(c.held.upgrade().is_some(), "held while the task runs");
    handle.shutdown().await;
    for _ in 0..1000 {
        if c.held.upgrade().is_none() {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(c.held.upgrade().is_none(), "let go once the task ended");
}

#[tokio::test]
async fn token_totals_of_a_continued_chat_say_that_they_start_there() {
    let c = continuing(&[]);
    let (startup, pending) = prepare_driver(&c.config, &c.start, None).unwrap();
    let handle = startup.into_handle(pending.ready().await.unwrap());
    let mut task = Task {
        events: handle.events.subscribe(),
        handle,
        seen: Vec::new(),
        dir: c.dir,
    };
    task.prompt("TOKEN-USAGE").await;
    task.turn_ends().await;
    let event = task.handle.usage.borrow().event().unwrap();
    assert_eq!(frame(&event)["continued"], true);
}

#[tokio::test]
async fn chelas_refusals_are_told_apart_by_their_exact_words_and_let_the_chat_go() {
    use crate::wire::{CONTINUE_IN_USE, CONTINUE_UNKNOWN};
    for (words, expected) in [
        (
            "does not exist for this working directory",
            Some(CONTINUE_UNKNOWN),
        ),
        (
            "is in use by another live chela process",
            Some(CONTINUE_IN_USE),
        ),
        ("cannot be read", None),
        ("does not exist for this working directory.", None),
    ] {
        let c = continuing(&[("refuse", words)]);
        let (startup, pending) = prepare_driver(&c.config, &c.start, None).unwrap();
        let error = pending.ready().await.err().expect(words).to_string();
        match expected {
            Some(expected) => assert!(error.starts_with(expected), "{words}: {error}"),
            None => assert!(
                !error.starts_with(CONTINUE_UNKNOWN) && !error.starts_with(CONTINUE_IN_USE),
                "{words}: {error}"
            ),
        }
        assert!(!error.contains("sess-9"), "{error}");
        drop(startup);
        drop(c.start);
        assert!(c.opened.lock().unwrap().is_empty(), "no journal: {words}");
        for _ in 0..1000 {
            if c.held.upgrade().is_none() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(c.held.upgrade().is_none(), "{words}");
    }
}

#[tokio::test]
async fn a_continuation_is_never_started_for_a_bot_or_in_another_folder() {
    let mut c = continuing(&[]);
    c.start.bot = true;
    assert!(prepare_driver(&c.config, &c.start, None).is_err());
    c.start.bot = false;
    c.start.folder = None;
    assert!(prepare_driver(&c.config, &c.start, None).is_err());
    assert!(!c.dir.path().join("starts").exists());
}
