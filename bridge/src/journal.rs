//! The producer-side hook for the host's open-chat journal (#488).
//!
//! The desktop may install one [`Sink`] (once, at startup; default: none, so plain web, the standalone bridge and
//! every other desktop keep today's behaviour). A task asks it for a journal when it starts; `drive()` then reports
//! what it already sees at the producer, never as a subscriber of the broadcast channel (a lagging subscriber loses
//! events, a journal with holes would be worse than none): the prompt after it was written to chela, each
//! authoritative reply segment (`UiEvent::Text`) and how each turn ended. Nothing else crosses: no streaming
//! previews, thinking, tool names or details, command text, approvals or changed files. The bridge never touches
//! the disk for this and never learns where the host keeps it.
use crate::protocol::UiEvent;
use serde::Deserialize;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

/// How a turn ended, as a fixed code (never chela's words).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnEnd {
    Clean,
    Interrupted,
    Failed,
}

/// The note an attached imported chat puts on the person's first prompt.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub enum Note {
    #[serde(rename = "claude-code")]
    ClaudeCode,
    #[serde(rename = "codex")]
    Codex,
}

/// What the person sees of a prompt when that differs from what chela is sent (an attached imported chat, a skill's
/// `/name`): the journal keeps this, never the attachment. Its `Debug` hides the text.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Shown {
    pub text: String,
    #[serde(default)]
    pub note: Option<Note>,
}

impl std::fmt::Debug for Shown {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Shown(****)")
    }
}

/// The most bytes of shown text accepted.
pub const SHOWN_MAX: usize = crate::protocol::MAX_TEXT;

/// The host's journal: one per process.
pub trait Sink: Send + Sync {
    /// A task started in `folder` (display form): its journal id (32 lowercase hex) and its writer, or `None` when
    /// this task is not journaled. Must not block on the disk.
    fn open(&self, folder: &str) -> Option<(String, Box<dyn Task>)>;
    /// What a new task needs to carry the kept chat `chat` on. `None`: it cannot be (also while another task has
    /// it). May read the disk, briefly.
    fn continuation(&self, _chat: &str) -> Option<Continuation> {
        None
    }
}

/// The host's hold on a kept chat that a new task carries on. Dropping it lets the chat go.
pub trait Continued: Send + Sync {
    /// The task started in `folder` (display form): the chat's id and the writer of what is said from now on.
    fn open(&self, folder: &str) -> Option<(String, Box<dyn Task>)>;
}

/// A kept chat to carry on: chela's id for it, the folder chela ran in, and the host's hold on it. Neither the id
/// nor the path may be logged or reach a page; `Debug` hides them.
#[derive(Clone)]
pub struct Continuation {
    session: String,
    folder: std::path::PathBuf,
    chat: Arc<dyn Continued>,
}

impl Continuation {
    pub fn new(session: &str, folder: std::path::PathBuf, chat: Arc<dyn Continued>) -> Self {
        Self {
            session: session.to_owned(),
            folder,
            chat,
        }
    }

    pub(crate) fn session(&self) -> &str {
        &self.session
    }

    pub(crate) fn folder(&self) -> &Path {
        &self.folder
    }
}

impl PartialEq for Continuation {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.chat, &other.chat)
    }
}

impl Eq for Continuation {}

impl std::fmt::Debug for Continuation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Continuation(****)")
    }
}

/// Asks the installed sink for [`Sink::continuation`].
pub(crate) fn continuation(chat: &str) -> Option<Continuation> {
    #[cfg(test)]
    if let Some(sink) = TEST_SINK.with_borrow(Clone::clone) {
        return sink.continuation(chat);
    }
    SINK.get()?.continuation(chat)
}

/// One task's writer. Every call is best effort and must not block on the disk.
pub trait Task: Send + Sync {
    fn user(&self, text: &str, note: Option<Note>, prompt_id: Option<&str>);
    /// An applied steer in the current turn, keyed by the page's request id. Must not block on the disk.
    fn steer(&self, _id: &str, _text: &str) {}
    fn reply(&self, text: &str);
    fn turn(&self, end: TurnEnd);
    /// The task's driver ended: nothing more will be written. The host closes its file, and drops it if it holds no text.
    fn close(&self);
    /// Chela's session id for this task and the real folder it runs in: what continuing the chat needs. Said when
    /// first known and again after a restart of chela (the last one holds). Neither may be logged or reach a page.
    fn engine(&self, _session: &str, _folder: &Path) {}
}

static SINK: OnceLock<Arc<dyn Sink>> = OnceLock::new();

#[cfg(test)]
thread_local! {
    /// A sink for the tasks one test starts, on its own thread: the installed one is the whole process's.
    pub(crate) static TEST_SINK: std::cell::RefCell<Option<Arc<dyn Sink>>> = const { std::cell::RefCell::new(None) };
}

/// Installs the process's sink, once. `false`: one was already installed.
pub fn install(sink: Arc<dyn Sink>) -> bool {
    SINK.set(sink).is_ok()
}

/// One task's journal, as `drive()` uses it.
pub(crate) struct Journal {
    task: Box<dyn Task>,
    id: String,
    /// A prompt was journaled and its turn has not ended yet.
    mid_turn: AtomicBool,
    /// `turn_failed` was seen since the last turn end.
    failed: AtomicBool,
    /// Kept for as long as the task: the kept chat it carries on.
    _continuation: Option<Continuation>,
}

impl Journal {
    /// The journal of a new task, if a sink is installed and keeps one for it.
    pub(crate) fn open(folder: &str) -> Option<Arc<Self>> {
        #[cfg(test)]
        if let Some(sink) = TEST_SINK.with_borrow(Clone::clone) {
            return Self::with(sink.as_ref(), folder);
        }
        Self::with(SINK.get()?.as_ref(), folder)
    }

    pub(crate) fn with(sink: &dyn Sink, folder: &str) -> Option<Arc<Self>> {
        let (id, task) = sink.open(folder)?;
        Some(Self::of(id, task, None))
    }

    /// The journal of a task that carries a kept chat on: it has that chat's id.
    pub(crate) fn continuing(continuation: Continuation, folder: &str) -> Option<Arc<Self>> {
        let (id, task) = continuation.chat.open(folder)?;
        Some(Self::of(id, task, Some(continuation)))
    }

    fn of(id: String, task: Box<dyn Task>, continuation: Option<Continuation>) -> Arc<Self> {
        Arc::new(Self {
            task,
            id,
            mid_turn: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            _continuation: continuation,
        })
    }

    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    /// The driver ended (every way out of `drive()`): the host may close this task's file.
    pub(crate) fn close(&self) {
        self.task.close();
    }

    pub(crate) fn engine(&self, session: &str, folder: &Path) {
        self.task.engine(session, folder);
    }

    /// The prompt chela was just sent: what the person sees of it.
    pub(crate) fn user(&self, text: &str, shown: Option<&Shown>, prompt_id: Option<&str>) {
        self.mid_turn.store(true, Ordering::Relaxed);
        match shown {
            Some(shown) => self.task.user(&shown.text, shown.note, prompt_id),
            None => self.task.user(text, None, prompt_id),
        }
    }

    /// Kept before this turn's reply; does not start a turn or change its failure state.
    pub(crate) fn steer(&self, id: &str, text: &str) {
        self.task.steer(id, text);
    }

    /// An event the driver is about to broadcast: only authoritative reply text and how a turn ended are kept.
    pub(crate) fn event(&self, event: &UiEvent) {
        match event {
            UiEvent::Text { text } if !text.is_empty() => self.task.reply(text),
            UiEvent::TurnFailed { .. } => self.failed.store(true, Ordering::Relaxed),
            UiEvent::TurnEnded { stop_reason } => {
                let failed = self.failed.swap(false, Ordering::Relaxed);
                self.mid_turn.store(false, Ordering::Relaxed);
                self.task.turn(if failed {
                    TurnEnd::Failed
                } else if matches!(
                    stop_reason.as_str(),
                    "done" | "assistant_stopped" | "end_turn"
                ) {
                    TurnEnd::Clean
                } else {
                    TurnEnd::Interrupted
                });
            }
            UiEvent::AgentStopped { .. } if self.mid_turn.swap(false, Ordering::Relaxed) => {
                self.task
                    .turn(if self.failed.swap(false, Ordering::Relaxed) {
                        TurnEnd::Failed
                    } else {
                        TurnEnd::Interrupted
                    });
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::UiEvent;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Log(Mutex<Vec<String>>);
    struct Spy(Arc<Log>);
    impl Task for Spy {
        fn user(&self, text: &str, note: Option<Note>, _prompt_id: Option<&str>) {
            self.0
                .0
                .lock()
                .unwrap()
                .push(format!("user:{text}:{note:?}"));
        }
        fn steer(&self, id: &str, text: &str) {
            self.0.0.lock().unwrap().push(format!("steer:{id}:{text}"));
        }
        fn reply(&self, text: &str) {
            self.0.0.lock().unwrap().push(format!("reply:{text}"));
        }
        fn turn(&self, end: TurnEnd) {
            self.0.0.lock().unwrap().push(format!("turn:{end:?}"));
        }
        fn close(&self) {
            self.0.0.lock().unwrap().push("close".into());
        }
    }
    struct Host(Arc<Log>);
    impl Sink for Host {
        fn open(&self, _folder: &str) -> Option<(String, Box<dyn Task>)> {
            Some(("a".repeat(32), Box::new(Spy(self.0.clone()))))
        }
    }

    fn seen(events: &[UiEvent], prompt: Option<(&str, Option<Shown>)>) -> Vec<String> {
        let log = Arc::new(Log::default());
        let journal = Journal::with(&Host(log.clone()), "~/w").unwrap();
        if let Some((text, shown)) = prompt {
            journal.user(text, shown.as_ref(), None);
        }
        for event in events {
            journal.event(event);
        }
        log.0.lock().unwrap().clone()
    }

    fn ended(reason: &str) -> UiEvent {
        UiEvent::TurnEnded {
            stop_reason: reason.into(),
        }
    }

    /// Only the person's prompt, authoritative reply text and how turns end are journaled: a preview, thinking, a
    /// tool call and its command, and an approval never reach the sink.
    #[test]
    fn only_prompts_reply_text_and_turn_ends_reach_the_sink() {
        let events = [
            UiEvent::TurnStarted,
            UiEvent::TextDelta { text: "pre".into() },
            UiEvent::Thinking { text: "hmm".into() },
            UiEvent::ToolFinished {
                id: "t".into(),
                ok: true,
                code: "ok".into(),
                exit: None,
            },
            UiEvent::ApprovalAsked {
                id: "a".into(),
                nonce: "n".into(),
                tool: "bash".into(),
                action: "rm -rf".into(),
                action_masked: false,
                reason: "r".into(),
            },
            UiEvent::Text { text: "one".into() },
            UiEvent::Text {
                text: String::new(),
            },
            UiEvent::Text { text: "two".into() },
            ended("done"),
        ];
        assert_eq!(
            seen(&events, Some(("hello", None))),
            ["user:hello:None", "reply:one", "reply:two", "turn:Clean"]
        );
    }

    #[test]
    fn a_shown_prompt_replaces_the_text_sent_to_chela() {
        let shown = Shown {
            text: "typed".into(),
            note: Some(Note::Codex),
        };
        assert_eq!(
            seen(&[], Some(("ATTACHED CHAT + typed", Some(shown)))),
            ["user:typed:Some(Codex)"]
        );
    }

    #[test]
    fn an_applied_steer_reaches_the_task_writer_with_its_request_id() {
        let log = Arc::new(Log::default());
        let journal = Journal::with(&Host(log.clone()), "~/w").unwrap();
        journal.steer("r1", "addition");
        assert_eq!(log.0.lock().unwrap().clone(), ["steer:r1:addition"]);
    }

    #[test]
    fn a_turn_ends_clean_failed_or_interrupted() {
        let failed = [
            UiEvent::TurnFailed {
                reason: crate::protocol::TurnFailureReason::Unknown,
                detail: None,
            },
            ended("error"),
        ];
        assert_eq!(seen(&failed, None), ["turn:Failed"]);
        assert_eq!(seen(&[ended("interrupted")], None), ["turn:Interrupted"]);
        assert_eq!(seen(&[ended("done_failure")], None), ["turn:Interrupted"]);
        assert_eq!(seen(&[ended("end_turn")], None), ["turn:Clean"]);
    }

    /// The agent stopping mid-turn ends that turn as interrupted; a stop after a finished turn adds nothing, so a
    /// clean reply is never marked incomplete by a later stop.
    #[test]
    fn an_agent_stop_ends_only_a_turn_that_is_open() {
        let stop = UiEvent::AgentStopped {
            reason: crate::protocol::StopReason::ChelaEnded,
        };
        assert_eq!(
            seen(std::slice::from_ref(&stop), Some(("hi", None))),
            ["user:hi:None", "turn:Interrupted"]
        );
        assert_eq!(
            seen(&[ended("done"), stop], Some(("hi", None))),
            ["user:hi:None", "turn:Clean"]
        );
    }
}
