//! Each prompt says the loosest level it may run at, and the bridge looks again right before it writes (#568).

use super::*;
use crate::protocol::SafetyLevel;

const fn limit(sandbox: SandboxPreset, ask: bool) -> Option<SafetyLevel> {
    Some(SafetyLevel { sandbox, ask })
}

impl Task {
    /// A window's prompt, numbered `id`, that may run at `limit` or anything stricter.
    async fn limited(&self, id: u32, text: &str, limit: Option<SafetyLevel>) {
        self.send(UiCommand::Prompt {
            ticket: Some(Ticket { socket: 7, id }),
            text: text.into(),
            skill: None,
            shown: None,
            limit,
        })
        .await;
    }

    async fn pick_without_asking(&self, sandbox: SandboxPreset) {
        self.send(UiCommand::SetSafety {
            sandbox,
            ask: false,
            confirm_allow_all: sandbox == AllowAll,
            id: None,
        })
        .await;
    }
}

/// A change to `to` that a helper keeps waiting.
async fn waiting(to: SandboxPreset) -> Task {
    let mut task = Task::start(&[], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick(to).await;
    task
}

/// A change to read only, with one prompt held behind it that may run no looser.
async fn held_for_read_only() -> Task {
    let mut task = waiting(ReadOnly).await;
    task.limited(1, "meanwhile", limit(ReadOnly, false)).await;
    task.fate(1, PromptFate::Held).await;
    task
}

#[tokio::test]
async fn a_prompt_is_written_only_at_a_level_its_limit_allows() {
    let mut task = Task::start(&[], false).await;
    task.limited(1, "too-strict", limit(ReadOnly, false)).await;
    task.fate(1, PromptFate::OverLimit).await;
    // Asking was promised and is not in effect.
    task.limited(2, "unasked", limit(WorkspaceWrite, true))
        .await;
    task.fate(2, PromptFate::OverLimit).await;
    task.limited(3, "as-is", limit(WorkspaceWrite, false)).await;
    task.turn_ends().await;
    // No limit: nothing is looked at.
    task.limited(4, "unmarked", None).await;
    task.turn_ends().await;
    task.limited(5, "looser", limit(AllowAll, false)).await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("too-strict"), Vec::<String>::new());
    assert_eq!(task.sent_to("unasked"), Vec::<String>::new());
    assert_eq!(task.sent_to("as-is"), ["workspace-write"]);
    assert_eq!(task.sent_to("unmarked"), ["workspace-write"]);
    assert_eq!(task.sent_to("looser"), ["workspace-write"]);
}

#[tokio::test]
async fn a_chela_started_again_at_another_level_is_judged_by_that_one() {
    let mut task = Task::start(&[], false).await;
    task.pick(ReadOnly).await;
    task.changed_to("read-only").await;
    task.limited(1, "first", limit(ReadOnly, false)).await;
    task.turn_ends().await;
    task.pick(AllowAll).await;
    task.changed_to("allow-all").await;
    task.limited(2, "second", limit(ReadOnly, false)).await;
    task.fate(2, PromptFate::OverLimit).await;
    assert_eq!(task.sent_to("first"), ["read-only"]);
    assert_eq!(task.sent_to("second"), Vec::<String>::new());
}

#[tokio::test]
async fn a_looser_pick_never_raises_a_held_prompts_limit() {
    let mut task = held_for_read_only().await;
    task.pick(AllowAll).await;
    task.state("replaced", |s| s["pending"]["sandbox"] == "allow-all")
        .await;
    task.touch("end-helper");
    task.changed_to("allow-all").await;
    task.fate(1, PromptFate::OverLimit).await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
}

#[tokio::test]
async fn a_stricter_pick_lowers_a_held_prompts_limit_and_keeps_it_when_it_fails() {
    let mut task = Task::start(&["fail-read-only"], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick(AllowAll).await;
    task.limited(1, "meanwhile", limit(AllowAll, false)).await;
    task.fate(1, PromptFate::Held).await;
    task.pick(ReadOnly).await;
    task.touch("end-helper");
    task.fate(1, PromptFate::NotSent).await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
}

#[tokio::test]
async fn a_stricter_pick_that_is_made_takes_the_held_prompt_with_it() {
    let mut task = waiting(AllowAll).await;
    task.limited(1, "meanwhile", limit(AllowAll, false)).await;
    task.fate(1, PromptFate::Held).await;
    task.pick(ReadOnly).await;
    task.touch("end-helper");
    task.fate(1, PromptFate::Sent).await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), ["read-only"]);
}

#[tokio::test]
async fn a_stricter_picks_limit_stays_on_a_held_prompt_when_the_change_is_cancelled() {
    let mut task = waiting(AllowAll).await;
    task.limited(1, "meanwhile", limit(AllowAll, false)).await;
    task.fate(1, PromptFate::Held).await;
    task.pick(ReadOnly).await;
    task.send(UiCommand::CancelSafety { id: None }).await;
    task.fate(1, PromptFate::OverLimit).await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
}

#[tokio::test]
async fn a_refused_pick_changes_no_limit() {
    let mut task = held_for_read_only().await;
    task.send(UiCommand::SetSafety {
        sandbox: AllowAll,
        ask: false,
        confirm_allow_all: false,
        id: None,
    })
    .await;
    assert_eq!(task.error().await, "confirm_required");
    task.touch("end-helper");
    task.fate(1, PromptFate::Sent).await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), ["read-only"]);
}

#[tokio::test]
async fn picking_the_level_in_use_takes_the_change_back_and_raises_no_limit() {
    let mut task = held_for_read_only().await;
    task.pick(WorkspaceWrite).await;
    task.fate(1, PromptFate::OverLimit).await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
}

#[tokio::test]
async fn cancelling_the_change_raises_no_limit() {
    let mut task = held_for_read_only().await;
    task.send(UiCommand::CancelSafety { id: None }).await;
    task.fate(1, PromptFate::OverLimit).await;
    // Where chela stands is told after it: the page sends again only once it has read that.
    task.until("where chela stands", |e| frame(e)["type"] == "safety")
        .await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
}

#[tokio::test]
async fn a_pick_without_asking_does_not_take_the_asking_from_a_held_prompt() {
    let mut task = Task::start(&[], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick_asking(ReadOnly, true).await;
    task.limited(1, "meanwhile", limit(ReadOnly, true)).await;
    task.fate(1, PromptFate::Held).await;
    task.pick_without_asking(ReadOnly).await;
    task.touch("end-helper");
    task.fate(1, PromptFate::OverLimit).await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
}

/// The same for the level in use: it is not the take-back that raises the sandbox.
#[tokio::test]
async fn without_asking_at_the_level_in_use_keeps_a_stricter_sandbox_limit() {
    let mut task = waiting(ReadOnly).await;
    task.limited(1, "meanwhile", limit(ReadOnly, true)).await;
    task.fate(1, PromptFate::Held).await;
    task.pick_without_asking(WorkspaceWrite).await;
    task.fate(1, PromptFate::OverLimit).await;
    assert_eq!(task.sent_to("meanwhile"), Vec::<String>::new());
}

#[tokio::test]
async fn a_stricter_pick_made_while_chela_starts_is_heard_before_the_held_prompt_goes() {
    let mut task = Task::start(&["slow-allow-all"], false).await;
    task.prompt("HELPER").await;
    task.turn_ends().await;
    task.pick(AllowAll).await;
    task.limited(1, "meanwhile", limit(AllowAll, false)).await;
    task.fate(1, PromptFate::Held).await;
    task.touch("end-helper");
    // chela takes a while to start at allow all; the pick arrives meanwhile.
    task.state("changing", |s| !s["changing"].is_null()).await;
    task.pick(ReadOnly).await;
    task.fate(1, PromptFate::Sent).await;
    task.turn_ends().await;
    assert_eq!(task.sent_to("meanwhile"), ["read-only"]);
}

#[tokio::test]
async fn the_report_names_the_last_pick_or_cancel_taken() {
    let mut task = waiting(ReadOnly).await;
    task.send(UiCommand::SetSafety {
        sandbox: AllowAll,
        ask: false,
        confirm_allow_all: false,
        id: Some(4),
    })
    .await;
    assert_eq!(task.error().await, "confirm_required");
    task.send(UiCommand::SetSafety {
        sandbox: ReadOnly,
        ask: false,
        confirm_allow_all: false,
        id: Some(5),
    })
    .await;
    // The refused one was never "heard".
    task.state("heard", |s| s["heard"] == 5).await;
    task.send(UiCommand::CancelSafety { id: Some(6) }).await;
    task.state("cancelled", |s| s["heard"] == 6 && s["pending"].is_null())
        .await;
}
