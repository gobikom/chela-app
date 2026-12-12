//! #215: files changed by commands (not by chela's file tools) are listed, from an in-process
//! comparison of the task folder before a prompt and after its turn. The folder is the rig's
//! own temp dir, never a shared one.
#![cfg(unix)]
mod support;
use chela_bridge::{changes::ChangedFiles, wire};
use std::time::Duration;
use support::{Rig, next_any, rig_task, send};

const PROMPT: &str = r#"{"type":"prompt","text":"go"}"#;

/// The walks are capped process-wide, so these tests take turns.
static TURNS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A fake chela whose one turn runs `commands` in the task folder (`$W`) and reports a bash call.
fn turn(commands: &str) -> String {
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
        "W=\"$(dirname \"$REC\")/work\"\nread -r go\nprintf '%s\\n' {}\n{commands}\nprintf '%s\\n' {}\ncat >> \"$REC\"",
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
        if now == last && now.unlisted == !wire::folder_confined() {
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
    // The bash call left `unlisted`; a complete comparison clears it only where commands are
    // confined to the folder.
    assert_eq!(changed.unlisted, !wire::folder_confined());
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
