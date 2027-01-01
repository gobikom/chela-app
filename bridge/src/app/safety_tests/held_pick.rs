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
            ticket: Some(Ticket {
                socket: 7,
                id,
                prompt_id: None,
            }),
            text: text.into(),
            skill: None,
            shown: None,
            file_ids: vec![],
            limit,
        })
        .await;
    }

    async fn pick_without_asking(&self, sandbox: SandboxPreset) {
        self.send(UiCommand::SetSafety {
            sandbox,
            ask: false,
            confirm_allow_all: sandbox == AllowAll,
            tighten: false,
            id: None,
        })
        .await;
    }
}

impl Task {
    /// Waits until each of these prompts is written, or is said to have been kept back.
    async fn settled(&mut self, prompts: &[(u32, usize)]) {
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                while let Ok(event) = self.events.try_recv() {
                    self.seen.push(event);
                }
                let fates = self.fates();
                let done = |step: u32| {
                    !self.sent_to(&format!("msg-{step}-x")).is_empty()
                        || fates.iter().any(|(id, fate)| {
                            *id == step + 1
                                && matches!(fate, PromptFate::OverLimit | PromptFate::NotSent)
                        })
                };
                if prompts.iter().all(|(step, _)| done(*step)) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("a prompt was neither written nor kept back");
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

#[tokio::test]
async fn a_command_that_may_only_tighten_goes_no_looser_than_where_the_chat_is_heading() {
    let task = waiting(ReadOnly).await;
    for (id, sandbox) in [(5, AllowAll), (6, WorkspaceWrite)] {
        task.send(UiCommand::SetSafety {
            sandbox,
            ask: false,
            confirm_allow_all: false,
            tighten: true,
            id: Some(id),
        })
        .await;
        let state = task.state("heard", |s| s["heard"] == id).await;
        assert_eq!(state["pending"]["sandbox"], "read-only", "{state}");
    }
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
        tighten: false,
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
        tighten: false,
        id: Some(4),
    })
    .await;
    assert_eq!(task.error().await, "confirm_required");
    task.send(UiCommand::SetSafety {
        sandbox: ReadOnly,
        ask: false,
        confirm_allow_all: false,
        tighten: false,
        id: Some(5),
    })
    .await;
    // The refused one was never "heard".
    task.state("heard", |s| s["heard"] == 5).await;
    task.send(UiCommand::CancelSafety { id: Some(6) }).await;
    task.state("cancelled", |s| s["heard"] == 6 && s["pending"].is_null())
        .await;
}

/// Random picks, cancels and limited prompts against the real driver: it only refuses or lowers.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_random_walk_never_writes_a_prompt_over_its_limit() {
    let levels = [
        (ReadOnly, false),
        (WorkspaceWrite, false),
        (AllowAll, false),
    ];
    let rank = |s: &str| match s {
        "read-only" => 0,
        "workspace-write" => 1,
        _ => 2,
    };
    let (mut ran, mut over, mut back) = (0, 0, 0);
    for seed in 1u64..=40 {
        let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut next = move |n: u64| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 11) % n
        };
        let flags: &[&str] = match seed % 4 {
            0 => &[],
            1 => &["fail-read-only"],
            2 => &["fail-allow-all"],
            _ => &["slow-allow-all"],
        };
        let mut task = Task::start(flags, false).await;
        let helper = next(2) == 0;
        if helper {
            task.prompt("HELPER").await;
            task.turn_ends().await;
        }
        let mut limits: Vec<(u32, usize)> = Vec::new();
        for step in 0..14u32 {
            match next(10) {
                0..=3 => {
                    let at = next(3) as usize;
                    let (s, _) = levels[at];
                    // A later stricter pick lowers what is held; one already written is past it. The first limit is the ceiling.
                    task.limited(step + 1, &format!("msg-{step}-x"), limit(s, false))
                        .await;
                    limits.push((step, at));
                }
                4..=7 => {
                    let (s, _) = levels[next(3) as usize];
                    task.pick(s).await;
                }
                8 => {
                    task.send(UiCommand::CancelSafety {
                        id: Some(step.into()),
                    })
                    .await
                }
                _ => tokio::time::sleep(Duration::from_millis(next(60))).await,
            }
        }
        task.touch("end-helper");
        task.send(UiCommand::CancelSafety { id: Some(999) }).await;
        task.state("rest", |s| {
            s["heard"] == 999 && s["pending"].is_null() && s["changing"].is_null()
        })
        .await;
        task.settled(&limits).await;
        let fates = task.fates();
        for (step, at) in limits {
            let got = task.sent_to(&format!("msg-{step}-x"));
            let end = fates
                .iter()
                .filter(|(id, f)| {
                    *id == step + 1 && matches!(f, PromptFate::OverLimit | PromptFate::NotSent)
                })
                .count();
            assert!(
                got.len() <= 1,
                "seed {seed} msg {step} written twice {got:?}"
            );
            assert_eq!(
                got.len() + end,
                1,
                "seed {seed} msg {step}: written {got:?}, fates {fates:?}"
            );
            if let Some(l) = got.first() {
                ran += 1;
                assert!(
                    rank(l) <= at,
                    "seed {seed} msg {step} limit {at} ran at {l}"
                );
            }
            over += fates
                .iter()
                .filter(|(id, f)| *id == step + 1 && *f == PromptFate::OverLimit)
                .count();
            back += fates
                .iter()
                .filter(|(id, f)| *id == step + 1 && *f == PromptFate::NotSent)
                .count();
        }
        task.one_at_a_time();
    }
    assert!(ran > 0 && over + back > 0, "{ran} {over} {back}");
}
