//! #215: files changed by commands (not by chela's file tools) are listed, from an in-process
//! comparison of the task folder before a prompt and after its turn. The folder is the rig's
//! own temp dir, never a shared one.
#![cfg(unix)]
mod support;
use chela_bridge::{changes::ChangedFiles, wire};
use std::time::Duration;
use support::{Rig, next_any, rig_task, rig_task_between, send};

const PROMPT: &str = r#"{"type":"prompt","text":"go"}"#;

/// The walks are capped process-wide, so these tests take turns.
static TURNS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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
        "W={work}\nread -r go\nprintf '%s\\n' {}\n{commands}\nprintf '%s\\n' {}\ncat >> \"$REC\"",
        quote(&lines),
        quote(&end)
    )
}

/// Sends the prompt, waits for the turn's end, then for the list to stop changing.
async fn run(rig: &Rig) -> ChangedFiles {
    let mut ws = rig.connect().await;
    send(&mut ws, PROMPT).await;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), next_any(&mut ws))
            .await
            .expect("the turn never ended");
        if frame["type"] == "turn_ended" {
            break;
        }
    }
    // The comparison lands just after the turn: wait until the list holds still.
    let mut last = rig.changes().borrow().clone();
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let now = rig.changes().borrow().clone();
        if now == last && now.unlisted {
            break;
        }
        last = now;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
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

#[tokio::test]
async fn an_unconfined_task_lists_the_names_but_keeps_the_unlisted_line() {
    let _turn = TURNS.lock().await;
    let rig = rig_task(
        &turn(SHELL),
        wire::WRITE_TIMEOUT,
        None,
        Some(wire::SandboxPreset::DangerFullAccess),
    )
    .await;
    std::fs::write(rig.work().join("b.txt"), "b").unwrap();
    std::fs::write(rig.work().join("c.txt"), "c").unwrap();
    let changed = run(&rig).await;
    assert_eq!(
        sorted(changed.files),
        ["a.txt", "b.txt", "c.txt", "sub/d.txt"]
    );
    assert!(changed.unlisted, "commands could change files elsewhere");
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
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let changed = rig.changes().borrow().clone();
    assert!(changed.files.is_empty(), "{changed:?}");
}
