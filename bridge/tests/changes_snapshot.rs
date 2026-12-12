//! #215: files changed by commands (not by chela's file tools) are listed, from an in-process
//! comparison of the task folder before a prompt and after its turn. The folder is the rig's
//! own temp dir, never a shared one. Compared only where the task's commands are confined to
//! the folder (macOS) and only for prompts sent while chela is idle.
#![cfg(target_os = "macos")]
mod support;
use chela_bridge::{changes::ChangedFiles, wire};
use std::time::Duration;
use support::{Rig, next_any, rig_task, rig_task_between, send};

const PROMPT: &str = r#"{"type":"prompt","text":"go"}"#;

/// The walks are capped process-wide, so these tests take turns.
static TURNS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Shell that holds a fake chela until the test releases its `n`th prompt ([`release`]): the
/// fixture then never writes while that prompt's baseline walk may still be reading.
fn wait_go(n: u32) -> String {
    format!("until [ -e \"$(dirname \"$REC\")/go{n}\" ]; do sleep 0.01; done")
}

/// Waits for the task's `n`th baseline to resolve, then lets the fake chela go on.
async fn release(rig: &Rig, n: u32) {
    rig.baseline_resolved(n.into()).await;
    std::fs::write(rig.work().with_file_name(format!("go{n}")), "").unwrap();
}

/// A fake chela whose one turn runs `commands` in the task folder (`$W`) and reports a bash call.
fn turn(commands: &str) -> String {
    turn_in("\"$(dirname \"$REC\")/work\"", commands)
}

/// [`turn`] with the shell expression for `$W` chosen.
fn turn_in(work: &str, commands: &str) -> String {
    let lines = [
        r#"{"type":"turn_start"}"#,
        r#"{"type":"tool_call","id":"b1","name":"bash","input":"{\"command\":\"x\"}"}"#,
    ];
    let end = [
        r#"{"type":"tool_result","id":"b1","output":"","is_error":false}"#,
        r#"{"type":"turn_end","stop_reason":"end_turn"}"#,
    ];
    let quote = |ls: &[&str]| {
        ls.iter()
            .map(|l| format!("'{l}'"))
            .collect::<Vec<_>>()
            .join(" ")
    };
    format!(
        "W={work}\nread -r go\n{}\nprintf '%s\\n' {}\n{commands}\nprintf '%s\\n' {}\ncat >> \"$REC\"",
        wait_go(1),
        quote(&lines),
        quote(&end)
    )
}

/// Sends the prompt, waits for the turn's end, then for the list to stop changing.
async fn run(rig: &Rig) -> ChangedFiles {
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    release(rig, 1).await;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), next_any(&mut ws))
            .await
            .expect("the turn never ended");
        if frame["type"] == "turn_ended" {
            break;
        }
    }
    // The comparison lands just after the turn: wait for the driver to take it in. Where no
    // folder is compared there is none; the bash call's `unlisted` line is the signal then.
    rig.compared(1).await;
    let end = tokio::time::Instant::now() + Duration::from_secs(10);
    while !rig.changes().borrow().unlisted {
        assert!(
            tokio::time::Instant::now() < end,
            "the bash call never listed"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    rig.changes().borrow().clone()
}

fn sorted(mut files: Vec<String>) -> Vec<String> {
    files.sort();
    files
}

const SHELL: &str = "echo new > \"$W/a.txt\"\necho edited-and-longer >> \"$W/b.txt\"\nrm \"$W/c.txt\"\nmkdir -p \"$W/sub\"\necho deep > \"$W/sub/d.txt\"";

#[tokio::test]
async fn commands_that_create_edit_and_delete_files_are_listed() {
    let _turn = TURNS.lock().await;
    let rig = rig_task(
        &turn(SHELL),
        wire::WRITE_TIMEOUT,
        None,
        wire::DEFAULT_SANDBOX,
    )
    .await;
    std::fs::write(rig.work().join("b.txt"), "b").unwrap();
    std::fs::write(rig.work().join("c.txt"), "c").unwrap();
    let changed = run(&rig).await;
    assert_eq!(
        sorted(changed.files),
        ["a.txt", "b.txt", "c.txt", "sub/d.txt"]
    );
    assert_eq!((changed.more, changed.outside, changed.unshown), (0, 0, 0));
    // The comparison only adds rows: the bash call's `unlisted` line stays, even though the walk
    // was complete.
    assert!(changed.unlisted);
}

/// Off the confined presets bash may move a folder out mid-walk, so nothing is compared: the
/// list is what it was before #215 (no rows from commands, the unlisted line stays).
#[tokio::test]
async fn an_unconfined_task_takes_no_snapshot() {
    let _turn = TURNS.lock().await;
    for sandbox in [None, Some(wire::SandboxPreset::DangerFullAccess)] {
        let rig = rig_task(&turn(SHELL), wire::WRITE_TIMEOUT, None, sandbox).await;
        std::fs::write(rig.work().join("b.txt"), "b").unwrap();
        std::fs::write(rig.work().join("c.txt"), "c").unwrap();
        let changed = run(&rig).await;
        assert!(changed.files.is_empty(), "{changed:?}");
        assert!(changed.unlisted, "commands could change files elsewhere");
    }
}

#[tokio::test]
async fn a_read_only_task_takes_no_snapshot() {
    let _turn = TURNS.lock().await;
    let rig = rig_task(
        &turn(SHELL),
        wire::WRITE_TIMEOUT,
        None,
        Some(wire::SandboxPreset::ReadOnly),
    )
    .await;
    let changed = run(&rig).await;
    assert!(changed.files.is_empty(), "{changed:?}");
    assert!(changed.unlisted);
}

#[tokio::test]
async fn a_link_is_listed_as_itself_and_never_followed() {
    let _turn = TURNS.lock().await;
    let outside = tempfile::tempdir().unwrap();
    let commands = format!(
        "ln -s '{0}' \"$W/link\"\necho x > '{0}/secret.txt'\necho y > \"$W/real.txt\"",
        outside.path().display()
    );
    let rig = rig_task(
        &turn(&commands),
        wire::WRITE_TIMEOUT,
        None,
        wire::DEFAULT_SANDBOX,
    )
    .await;
    let changed = run(&rig).await;
    assert_eq!(sorted(changed.files), ["link", "real.txt"]);
}

/// The folder is swapped between chela's start and the bridge taking over: the comparison is of
/// the directory chela runs in (here the moved one, where the command writes through `.`), not of whatever
/// now has the old name.
#[tokio::test]
async fn a_folder_swapped_after_the_start_is_not_what_is_compared() {
    let _turn = TURNS.lock().await;
    let rig = rig_task_between(
        &turn_in(".", "echo new > \"$W/a.txt\""),
        wire::WRITE_TIMEOUT,
        None,
        wire::DEFAULT_SANDBOX,
        |work| {
            let moved = work.with_file_name("moved");
            std::fs::rename(work, &moved).unwrap();
            std::fs::create_dir(work).unwrap();
            std::fs::write(work.join("intruder.txt"), "x").unwrap();
        },
    )
    .await;
    let changed = run(&rig).await;
    // Compared against the new folder, `a.txt` (written in the moved one) would be invisible.
    assert_eq!(changed.files, ["a.txt"]);
}

/// A prompt chela refuses starts no turn: its "before" must not be what a later turn is
/// compared against.
#[tokio::test]
async fn a_rejected_prompt_leaves_no_stale_baseline() {
    let _turn = TURNS.lock().await;
    let body = [
        "read -r first",
        "printf '%s\\n' '{\"type\":\"input_rejected\"}'",
        "read -r second",
        "printf '%s\\n' '{\"type\":\"turn_start\"}' '{\"type\":\"turn_end\",\"stop_reason\":\"end_turn\"}'",
        "cat >> \"$REC\"",
    ]
    .join("\n");
    let rig = rig_task(&body, wire::WRITE_TIMEOUT, None, wire::DEFAULT_SANDBOX).await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), next_any(&mut ws))
            .await
            .expect("the rejection never arrived");
        if frame["code"] == "input_rejected" {
            break;
        }
    }
    // The folder changes while no turn runs, then a turn that changes nothing runs.
    std::fs::write(rig.work().join("between.txt"), "x").unwrap();
    send(&mut ws, PROMPT).await;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), next_any(&mut ws))
            .await
            .expect("the turn never ended");
        if frame["type"] == "turn_ended" {
            break;
        }
    }
    let changed = settled(&rig, 1).await;
    assert!(changed.files.is_empty(), "{changed:?}");
}

// ---- prompts bound to their own baseline (#215, R3) ----

const START: &str = r#"'{"type":"turn_start"}'"#;
const BASH: &str = r#"'{"type":"tool_call","id":"b1","name":"bash","input":"{\"command\":\"x\"}"}' '{"type":"tool_result","id":"b1","output":"","is_error":false}'"#;
const END: &str = r#"'{"type":"turn_end","stop_reason":"end_turn"}'"#;
/// Reads a line and sets `$ID` to its frame id.
const READ: &str =
    "read -r LINE; ID=$(printf '%s' \"$LINE\" | sed 's/.*\"id\":\"\\([^\"]*\\)\".*/\\1/')";

fn emit(frames: &str) -> String {
    format!("printf '%s\\n' {frames}")
}

fn script(parts: &[String]) -> String {
    format!(
        "W=\"$(dirname \"$REC\")/work\"\n{}\ncat >> \"$REC\"",
        parts.join("\n")
    )
}

async fn until(ws: &mut support::Ws, kind: &str, nth: usize) {
    let mut seen = 0;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), next_any(ws))
            .await
            .unwrap_or_else(|_| panic!("no {kind} #{nth}"));
        if frame["type"] == kind {
            seen += 1;
            if seen == nth {
                return;
            }
        }
    }
}

/// Waits until `n` turns in all have been decided (compared, or given no rows), then reads the
/// list. A turn that is to get no rows is decided by a positive event, never by a quiet period.
async fn settled(rig: &Rig, n: u64) -> ChangedFiles {
    rig.decided(n).await;
    rig.changes().borrow().clone()
}

/// A prompt sent while a turn runs is not compared, and neither is the turn it was sent
/// during: both would list what changed while chela was idle as the turn's own.
#[tokio::test]
async fn a_queued_prompt_and_the_turn_it_waited_behind_get_no_rows() {
    let _turn = TURNS.lock().await;
    let body = script(&[
        READ.into(),
        emit(START),
        READ.into(), // the queued prompt
        "echo x > \"$W/a.txt\"".into(),
        emit(BASH),
        emit(END),
        "sleep 0.5".into(),
        emit(START),
        "echo x > \"$W/b.txt\"".into(),
        emit(BASH),
        emit(END),
    ]);
    let rig = rig_task(&body, wire::WRITE_TIMEOUT, None, wire::DEFAULT_SANDBOX).await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    until(&mut ws, "turn_started", 1).await;
    send(&mut ws, PROMPT).await;
    until(&mut ws, "turn_ended", 2).await;
    let changed = settled(&rig, 2).await;
    assert!(changed.files.is_empty(), "{changed:?}");
    assert!(changed.unlisted);
    // Both turns were decided to have no rows: no comparison ever landed.
    assert_eq!(rig.compared_so_far(), Some(0));
}

/// What changes while chela is idle is never listed: each idle-sent prompt takes a fresh
/// baseline, so the next turn is not charged with it.
#[tokio::test]
async fn an_edit_made_while_idle_between_turns_is_never_listed() {
    let _turn = TURNS.lock().await;
    let turn_of = |name: &str, n: u32| {
        vec![
            READ.to_string(),
            wait_go(n),
            emit(START),
            format!("echo x > \"$W/{name}\""),
            emit(BASH),
            emit(END),
        ]
    };
    let mut parts = turn_of("a.txt", 1);
    parts.extend(turn_of("c.txt", 2));
    let rig = rig_task(
        &script(&parts),
        wire::WRITE_TIMEOUT,
        None,
        wire::DEFAULT_SANDBOX,
    )
    .await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    release(&rig, 1).await;
    until(&mut ws, "turn_ended", 1).await;
    assert_eq!(settled(&rig, 1).await.files, ["a.txt"]);
    std::fs::write(rig.work().join("between.txt"), "x").unwrap();
    send(&mut ws, PROMPT).await;
    release(&rig, 2).await;
    until(&mut ws, "turn_ended", 1).await;
    assert_eq!(sorted(settled(&rig, 2).await.files), ["a.txt", "c.txt"]);
}

/// An interrupt's rejected ack, arriving after the next prompt was sent, does not touch that
/// prompt's baseline.
#[tokio::test]
async fn another_inputs_rejected_ack_leaves_the_prompts_baseline() {
    let _turn = TURNS.lock().await;
    let ack = r#"printf '%s\n' "{\"type\":\"input_ack\",\"input_id\":\"$IID\",\"status\":\"rejected\",\"reason\":\"no_turn_running\"}""#;
    let body = script(&[
        READ.into(),
        "IID=$ID".into(),
        READ.into(), // the prompt
        wait_go(1),
        ack.into(),
        emit(START),
        "echo x > \"$W/c.txt\"".into(),
        emit(BASH),
        emit(END),
    ]);
    let rig = rig_task(&body, wire::WRITE_TIMEOUT, None, wire::DEFAULT_SANDBOX).await;
    let mut ws = rig.connect().await;
    send(&mut ws, r#"{"type":"interrupt"}"#).await;
    send(&mut ws, PROMPT).await;
    release(&rig, 1).await;
    until(&mut ws, "turn_ended", 1).await;
    assert_eq!(settled(&rig, 1).await.files, ["c.txt"]);
}

/// A rejected ack for the prompt's own id drops its baseline: the next prompt takes a fresh one,
/// so what changed in between is not listed.
#[tokio::test]
async fn a_rejected_ack_for_the_prompt_drops_its_baseline() {
    let _turn = TURNS.lock().await;
    let ack = r#"printf '%s\n' "{\"type\":\"input_ack\",\"input_id\":\"$ID\",\"status\":\"rejected\",\"reason\":\"busy\"}""#;
    let body = script(&[
        READ.into(),
        ack.into(),
        READ.into(),
        wait_go(2),
        emit(START),
        "echo x > \"$W/c.txt\"".into(),
        emit(BASH),
        emit(END),
    ]);
    let rig = rig_task(&body, wire::WRITE_TIMEOUT, None, wire::DEFAULT_SANDBOX).await;
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    // The ack is answered at once; wait for the bridge to take it in.
    rig.dropped(1).await;
    std::fs::write(rig.work().join("between.txt"), "x").unwrap();
    send(&mut ws, PROMPT).await;
    release(&rig, 2).await;
    until(&mut ws, "turn_ended", 1).await;
    assert_eq!(settled(&rig, 1).await.files, ["c.txt"]);
}
