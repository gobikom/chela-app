//! A held prompt was sent for the change that waits: a looser pick never takes it along (#568).

use super::*;

/// A change to read only that a helper keeps waiting, with one prompt held behind it.
async fn held_for_read_only() -> Task {
    let mut task = Task::start(&[], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick(ReadOnly).await;
    task.managed(1, "meanwhile").await;
    task.fate(1, PromptFate::Held).await;
    task
}

#[tokio::test]
async fn a_looser_pick_gives_the_held_prompt_back_before_it_is_taken() {
    let mut task = held_for_read_only().await;
    task.pick(AllowAll).await;
    task.fate(1, PromptFate::NotSent).await;
    task.state("replaced", |s| s["pending"]["sandbox"] == "allow-all")
        .await;
    task.touch("end-helper");
    task.changed_to("allow-all").await;
    task.prompt("after").await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
    assert_eq!(task.sent_to("after"), ["allow-all"]);
}

#[tokio::test]
async fn a_pick_that_only_stops_asking_is_looser_too() {
    let mut task = Task::start(&[], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick_asking(ReadOnly, true).await;
    task.managed(1, "meanwhile").await;
    task.fate(1, PromptFate::Held).await;
    task.pick_asking(ReadOnly, false).await;
    task.fate(1, PromptFate::NotSent).await;
    task.touch("end-helper");
    task.changed_to("read-only").await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
}

#[tokio::test]
async fn a_refused_looser_pick_changes_nothing() {
    let mut task = held_for_read_only().await;
    task.send(UiCommand::SetSafety {
        sandbox: AllowAll,
        ask: false,
        confirm_allow_all: false,
    })
    .await;
    assert_eq!(task.error().await, "confirm_required");
    assert_eq!(task.fates(), [(1, PromptFate::Held)]);
    task.touch("end-helper");
    task.fate(1, PromptFate::Sent).await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), ["read-only"]);
}

#[tokio::test]
async fn a_stricter_pick_keeps_the_held_prompt() {
    let mut task = Task::start(&[], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick(AllowAll).await;
    task.managed(1, "meanwhile").await;
    task.fate(1, PromptFate::Held).await;
    task.pick(ReadOnly).await;
    task.touch("end-helper");
    task.fate(1, PromptFate::Sent).await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), ["read-only"]);
}

#[tokio::test]
async fn picking_the_level_in_use_takes_the_change_back_and_the_held_prompt_goes() {
    let mut task = held_for_read_only().await;
    task.pick(WorkspaceWrite).await;
    task.fate(1, PromptFate::Sent).await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), ["workspace-write"]);
}
