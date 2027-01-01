//! The request and reply of the `chat_history` command: a closed set in, a closed set of fixed words out.
//! Nothing of a chat (text, name, folder, id) is ever part of a reply code, a log line or a `Debug` text.
use super::resume::{ContinueState, PagePart, Written};
use super::{
    Entry, HistoryError, NAME_MAX, NUMBER_MAX, Notice, State, Store, Summary, journal, quit,
    valid_id,
};
use crate::chat_sources::{Item, Row, Source, SourceState};
use serde::{Deserialize, Serialize};

/// The closed request. No `Debug` derive: `Put` holds chat content, so `Debug` is written by hand.
#[derive(Deserialize, Clone, PartialEq, Eq)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    List {},
    Put {
        entry: Entry,
        generation: u64,
        /// For the chat of a task that was open (`resume`); absent for an imported or refreshed one.
        #[serde(default)]
        part: Option<PagePart>,
    },
    Remove {
        id: String,
    },
    /// One stored chat whole, when the page opens it (#511). The list carries no message text.
    Get {
        id: String,
    },
    Clear {},
    DismissNotice {},
    /// The page has told the person about the chats restored at this launch (#488); not said again. With an `id`, only that
    /// chat leaves the list (the person opened it); without, all of them.
    DismissRestored {
        #[serde(default)]
        id: Option<String>,
    },
    /// The page names or renumbers an open task, for its safety copy (#488). Best effort; no chat text.
    Label {
        id: String,
        number: u32,
        name: Option<String>,
    },
    /// The page has closed every open task and its chats are written (or it gave up): Quit may go on.
    QuitReady {},
    /// Find the chats Claude Code and Codex keep on this Mac (#492). Answered before the store lock is taken.
    Sources {
        sources: Vec<Source>,
    },
    /// The folder Continue may start in for a chat's stored work folder, or none (answered before the store lock).
    ContinueFolder {
        folder: String,
    },
    /// Whether chela can carry this kept chat on (`resume`).
    ContinueInfo {
        id: String,
    },
    /// Read ticked chats of the latest scan, by their ids (#492). At most `chat_sources::IMPORT_MAX`.
    ImportSources {
        scan: u32,
        ids: Vec<u32>,
        #[serde(default)]
        generation: Option<u64>,
        #[serde(default)]
        stamp: Option<i64>,
    },
}

impl std::fmt::Debug for Request {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::List { .. } => "Request::List",
            Self::Put { .. } => "Request::Put(****)",
            Self::Remove { .. } => "Request::Remove",
            Self::Get { .. } => "Request::Get",
            Self::Clear { .. } => "Request::Clear",
            Self::DismissNotice { .. } => "Request::DismissNotice",
            Self::DismissRestored { .. } => "Request::DismissRestored",
            Self::Label { .. } => "Request::Label",
            Self::QuitReady { .. } => "Request::QuitReady",
            Self::Sources { .. } => "Request::Sources",
            Self::ImportSources { .. } => "Request::ImportSources",
            Self::ContinueFolder { .. } => "Request::ContinueFolder",
            Self::ContinueInfo { .. } => "Request::ContinueInfo",
        })
    }
}

impl Request {
    pub(crate) fn action(&self) -> &'static str {
        match self {
            Self::List { .. } => "list",
            Self::Put { .. } => "put",
            Self::Remove { .. } => "remove",
            Self::Get { .. } => "get",
            Self::Clear { .. } => "clear",
            Self::DismissNotice { .. } => "dismiss_notice",
            Self::DismissRestored { .. } => "dismiss_restored",
            Self::Label { .. } => "label",
            Self::QuitReady { .. } => "quit_ready",
            Self::Sources { .. } => "sources",
            Self::ImportSources { .. } => "import_sources",
            Self::ContinueFolder { .. } => "continue_folder",
            Self::ContinueInfo { .. } => "continue_info",
        }
    }
}

/// The page's answer. `Ok` carries the listing; every other variant is one fixed word.
/// `Debug` is written by hand: it prints the fixed word and counts, never a row, title or entry.
#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub(crate) enum Reply {
    Ok {
        entries: Vec<Summary>,
        notice: &'static str,
        generation: u64,
        /// Ids of the chats restored at this launch from the open-chat journal that are still kept (#488).
        restored: Vec<String>,
    },
    /// One stored chat with its messages (answer to `get`). No text ever reaches a log or `Debug`.
    Chat {
        entry: Box<Entry>,
    },
    Saved,
    /// The actual row written for a journaled close, or none for an empty task.
    #[serde(rename = "saved_part")]
    SavedPart {
        entry: Option<Box<Summary>>,
    },
    /// Written, as a row of its own beside the chat (`resume::Written::Apart`).
    SavedApart,
    /// The write was dropped on purpose (removed, cleared or from before a Clear): not a failure.
    Stale,
    Removed,
    Cleared {
        generation: u64,
    },
    /// A Clear that could not delete everything: the generation is still new, so older writes stay dropped.
    NotCleared {
        generation: u64,
    },
    Dismissed,
    Ready,
    NotOffered,
    Unavailable,
    NotSaved,
    /// A Remove that could not delete the chat: nothing is recorded, the chat can still be written.
    NotRemoved,
    Invalid,
    /// The chats found: fixed metadata only (an opaque id, a title, a date, a size), never a path.
    Sources {
        scan: u32,
        partial: bool,
        sources: Vec<SourceState>,
        rows: Vec<Row>,
    },
    /// The chats of an import request, each with its own fixed outcome (text only for the ones read).
    Imported {
        items: Vec<Item>,
    },
    /// The answer to `continue_folder`: the display form of a folder that is safe to prefill (`~/Work/shop`), or none.
    ContinueFolder {
        folder: Option<String>,
    },
    /// The answer to `continue_info`: a fixed word and the folder's short name, never chela's id or a full path.
    ContinueInfo {
        state: ContinueState,
        folder: Option<String>,
        /// What the copy box's folder chip may start on (`~/Work/shop`), as `continue_folder` answers.
        chip: Option<String>,
        /// A verified, existing folder outside home cannot be prefilled. No full path is sent.
        outside_home: bool,
    },
    /// More chats than one import request takes: none was read.
    TooMany,
    /// A scan or an import is already running.
    Busy,
}

impl std::fmt::Debug for Reply {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Ok { entries, .. } => write!(f, "Reply::Ok {{ entries: {} }}", entries.len()),
            Self::Sources {
                partial,
                sources,
                rows,
                ..
            } => write!(
                f,
                "Reply::Sources {{ partial: {partial}, sources: {}, rows: {} }}",
                sources.len(),
                rows.len()
            ),
            Self::Imported { items } => write!(f, "Reply::Imported {{ items: {} }}", items.len()),
            other => write!(f, "Reply::{}", other.code()),
        }
    }
}

impl Reply {
    pub(crate) fn code(&self) -> &'static str {
        match self {
            Self::Ok { .. } => "ok",
            Self::Chat { .. } => "chat",
            Self::Saved | Self::SavedPart { .. } => "saved",
            Self::SavedApart => "saved_apart",
            Self::Stale => "stale",
            Self::Removed => "removed",
            Self::Cleared { .. } => "cleared",
            Self::NotCleared { .. } => "not_cleared",
            Self::Dismissed => "dismissed",
            Self::Ready => "ready",
            Self::NotOffered => "not_offered",
            Self::Unavailable => "unavailable",
            Self::NotSaved => "not_saved",
            Self::NotRemoved => "not_removed",
            Self::Invalid => "invalid",
            Self::Sources { .. } => "sources",
            Self::Busy => "busy",
            Self::Imported { .. } => "imported",
            Self::ContinueFolder { .. } => "continue_folder",
            Self::ContinueInfo { .. } => "continue_info",
            Self::TooMany => "too_many",
        }
    }

    /// Only these are worth a log line: the ones that say something went wrong.
    pub(crate) fn is_failure(&self) -> bool {
        matches!(
            self,
            Self::Unavailable
                | Self::NotSaved
                | Self::NotRemoved
                | Self::NotCleared { .. }
                | Self::TooMany
                | Self::Invalid
        )
    }

    #[cfg(test)]
    pub(crate) fn all_failures() -> Vec<Self> {
        vec![
            Self::Unavailable,
            Self::NotSaved,
            Self::NotRemoved,
            Self::Invalid,
            Self::NotOffered,
            Self::Stale,
        ]
    }
}

pub(crate) fn failed(error: HistoryError) -> Reply {
    match error {
        HistoryError::Unavailable => Reply::Unavailable,
        HistoryError::NotSaved => Reply::NotSaved,
        HistoryError::NotRemoved => Reply::NotRemoved,
        HistoryError::Invalid => Reply::Invalid,
        HistoryError::Stale => Reply::Stale,
    }
}

/// Reads the page's request. serde's text (field names, values) is dropped here and never reaches the
/// reply or the log.
pub(crate) fn decode(value: serde_json::Value) -> Result<Request, Reply> {
    serde_json::from_value::<Request>(value).map_err(|_| Reply::Invalid)
}

/// One request against the store. The caller holds the process-wide lock.
pub(crate) fn handle(store: &Store, st: &mut State, request: Request) -> Reply {
    match request {
        Request::List { .. } => match store.list(st) {
            Ok(listing) => Reply::Ok {
                entries: listing
                    .entries
                    .iter()
                    .map(|entry| {
                        let mut summary = Entry::summary(entry);
                        summary.cut = store.cut(&summary.id);
                        summary
                    })
                    .collect(),
                notice: Notice::word(st.notice()),
                generation: st.generation(),
                restored: st.restored(),
            },
            Err(e) => failed(e),
        },
        Request::Put {
            entry,
            generation,
            part,
        } => {
            // The host is the one authority: a write from before the last Clear is dropped here.
            if generation != st.generation() {
                return Reply::Stale;
            }
            match part {
                Some(part) => store
                    .put_part(st, &entry, &part, journal::flush)
                    .map_or_else(failed, |written| match written {
                        Written::Chat => Reply::SavedPart {
                            entry: store.get(&entry.id).ok().map(|saved| {
                                let mut summary = saved.summary();
                                summary.cut = store.cut(&entry.id);
                                Box::new(summary)
                            }),
                        },
                        Written::Apart => Reply::SavedApart,
                    }),
                None => store.put(st, &entry).map_or_else(failed, |()| Reply::Saved),
            }
        }
        Request::Remove { id } => store
            .remove(st, &id)
            .map_or_else(failed, |()| Reply::Removed),
        Request::Get { id } => store.get(&id).map_or_else(failed, |entry| Reply::Chat {
            entry: Box::new(entry),
        }),
        Request::Clear { .. } => {
            let outcome = store.clear(st);
            let generation = st.generation();
            match outcome {
                Ok(()) => Reply::Cleared { generation },
                Err(_) => Reply::NotCleared { generation },
            }
        }
        Request::ContinueInfo { id } => {
            let (state, folder) = store.continue_state(&id);
            // The chip needs the home folder and the folder policy: the command adds it, off this lock.
            Reply::ContinueInfo {
                state,
                folder,
                chip: None,
                outside_home: false,
            }
        }
        Request::QuitReady { .. } => {
            quit::ready();
            Reply::Ready
        }
        Request::DismissNotice { .. } => {
            st.dismiss();
            Reply::Dismissed
        }
        Request::DismissRestored { id } => {
            if id.as_deref().is_some_and(|id| !valid_id(id)) {
                return Reply::Invalid;
            }
            st.dismiss_restored(id.as_deref());
            Reply::Dismissed
        }
        Request::Label { id, number, name } => {
            if !valid_id(&id)
                || number > NUMBER_MAX
                || name.as_ref().is_some_and(|n| n.len() > NAME_MAX)
            {
                return Reply::Invalid;
            }
            journal::label(&id, number, name);
            Reply::Saved
        }
        // Dispatched before the store lock is taken (see `chat_history()`); never reaches here.
        Request::Sources { .. }
        | Request::ImportSources { .. }
        | Request::ContinueFolder { .. } => Reply::Invalid,
    }
}

/// The one fixed log line. Both words come from closed sets.
pub(crate) fn log_line(action: &'static str, code: &'static str) -> String {
    format!("chela-app: chat history {action} {code}\n")
}
