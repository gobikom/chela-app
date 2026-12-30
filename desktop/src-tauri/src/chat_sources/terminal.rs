//! Read-only access to chela's own session store through its public CLI, never through SQLite.
use super::{Found, Location, Source, Status, TIME_MAX, clean, clean_folder};
use crate::chat_history::{Role, StoredMessage, engine::Engine};
use crate::connectors::run::{Cancel, Ran, run_capped};
use serde::Deserialize;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const LIST_CAP: usize = 50; // chela's own newest-first limit
const LIST_STDOUT: u64 = 4 * 1024 * 1024;
const SHOW_STDOUT: u64 = 8 * 1024 * 1024;
const SHOW_WAIT: Duration = Duration::from_secs(3);

/// Kept only in the host's latest scan table. Neither value is returned to the picker.
#[derive(Clone)]
pub(super) struct Session {
    exe: PathBuf,
    engine: Engine,
}

/// Only the fields used by the app. In particular, model, status, tools and task data are not kept.
#[derive(Deserialize)]
struct Listed {
    id: String,
    cwd: String,
    updated_at: String,
    first_prompt: Option<String>,
    dir_missing: bool,
}

fn listed(row: Listed, exe: &Path, home: &Path) -> Option<Found> {
    let modified = OffsetDateTime::parse(&row.updated_at, &Rfc3339)
        .ok()?
        .unix_timestamp_nanos()
        / 1_000_000;
    let modified = i64::try_from(modified)
        .ok()
        .filter(|ms| (0..=TIME_MAX).contains(ms))?;
    let cwd = clean_folder(&row.cwd)?;
    let engine = Engine::new(&row.id, &cwd)?;
    Some(Found {
        location: Location::Terminal(Session {
            exe: exe.to_owned(),
            engine,
        }),
        modified,
        source: Source::Terminal,
        origin: row.id,
        title: row
            .first_prompt
            .as_deref()
            .filter(|text| super::typed_text(text))
            .and_then(clean),
        folder: (!row.dir_missing && Path::new(&cwd) != home).then_some(cwd),
    })
}

/// No executable or an unsupported/unavailable session store must not block the file sources.
pub(super) fn list(
    exe: Option<&Path>,
    home: &Path,
    deadline: Instant,
) -> (Status, Vec<Found>, bool) {
    let Some(exe) = exe.and_then(chela_bridge::wire::resolve_chela) else {
        return (Status::Missing, Vec::new(), false);
    };
    let wait = deadline.saturating_duration_since(Instant::now());
    if wait.is_zero() {
        return (Status::Missing, Vec::new(), true);
    }
    let args = ["sessions", "list", "--all-cwd", "--json"].map(OsString::from);
    match run_capped(&exe, &args, wait, &Cancel::default(), None, LIST_STDOUT) {
        Ran::Exited {
            code: Some(0),
            stdout,
        } => parse_list(&stdout, &exe, home),
        Ran::Exited { code: Some(_), .. } => (Status::Missing, Vec::new(), false),
        _ => (Status::Missing, Vec::new(), true),
    }
}

fn parse_list(stdout: &[u8], exe: &Path, home: &Path) -> (Status, Vec<Found>, bool) {
    let Ok(raw) = serde_json::from_slice::<Vec<serde_json::Value>>(stdout) else {
        return (Status::Missing, Vec::new(), true);
    };
    let mut partial = raw.len() >= LIST_CAP;
    let mut seen = std::collections::BTreeSet::new();
    let rows: Vec<_> = raw
        .into_iter()
        .take(LIST_CAP)
        .filter_map(|value| {
            let row = serde_json::from_value(value)
                .ok()
                .and_then(|row| listed(row, exe, home));
            partial |= row.is_none();
            row.filter(|row| seen.insert(row.origin.clone()))
        })
        .collect();
    (Status::Found, rows, partial)
}

#[derive(Deserialize)]
struct Transcript {
    id: String,
    cwd: String,
    messages: Vec<Line>,
    compacted: bool,
    omitted_messages: usize,
}

#[derive(Deserialize)]
struct Line {
    role: Role,
    text: String,
    truncated: bool,
}

/// Worker-only result. The engine and transcript stay in the history store, not the import reply.
pub(crate) struct ReadChat {
    pub(crate) engine: Engine,
    pub(crate) title: Option<String>,
    pub(crate) messages: Vec<StoredMessage>,
    pub(crate) truncated: bool,
    pub(crate) cut: bool,
}

impl Session {
    pub(super) fn read(
        &self,
        title: Option<String>,
        deadline: Instant,
    ) -> Result<ReadChat, super::ItemOutcome> {
        use super::ItemOutcome;
        let wait = SHOW_WAIT.min(deadline.saturating_duration_since(Instant::now()));
        if wait.is_zero() {
            return Err(ItemOutcome::Failed);
        }
        let args = [
            "sessions",
            "show",
            self.engine.session(),
            "--all-cwd",
            "--json",
        ]
        .map(OsString::from);
        match run_capped(
            &self.exe,
            &args,
            wait,
            &Cancel::default(),
            None,
            SHOW_STDOUT,
        ) {
            Ran::Exited {
                code: Some(0),
                stdout,
            } => parse_show(&stdout, &self.engine, title),
            _ => Err(ItemOutcome::Failed),
        }
    }
}

fn parse_show(
    stdout: &[u8],
    engine: &Engine,
    title: Option<String>,
) -> Result<ReadChat, super::ItemOutcome> {
    use super::ItemOutcome;
    let shown: Transcript = serde_json::from_slice(stdout).map_err(|_| ItemOutcome::Failed)?;
    if shown.id != engine.session() || shown.cwd != engine.folder() {
        return Err(ItemOutcome::Gone);
    }
    if shown.messages.len() > 1_000
        || shown.messages.iter().map(|m| m.text.len()).sum::<usize>() > 1024 * 1024
        || shown.messages.iter().any(|m| m.text.len() > 64 * 1024)
    {
        return Err(ItemOutcome::TooLarge);
    }
    let cut = shown.messages.iter().any(|line| line.truncated);
    let messages: Vec<_> = shown
        .messages
        .into_iter()
        .filter(|line| !line.text.trim().is_empty())
        .map(|line| StoredMessage::from_terminal(line.role, line.text, line.truncated))
        .collect();
    if messages.is_empty() {
        return Err(ItemOutcome::Failed);
    }
    Ok(ReadChat {
        engine: engine.clone(),
        title,
        messages,
        truncated: shown.compacted || shown.omitted_messages > 0,
        cut,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn list_uses_metadata_only_and_validation_is_per_row() {
        let data = json!([
            {
                "id": "session-1", "cwd": "/home/me/work", "updated_at": "2026-12-28T10:00:00Z",
                "first_prompt": "Hello\nPrivate second line", "dir_missing": false
            },
            {
                "id": "at-home", "cwd": "/home/me", "updated_at": "2026-12-28T10:00:00Z",
                "first_prompt": null, "dir_missing": false
            },
            {
                "id": "--json", "cwd": "/home/me/work", "updated_at": "2026-12-28T10:00:00Z",
                "first_prompt": null, "dir_missing": false
            },
            {
                "id": "bad-date", "cwd": "/home/me/work", "updated_at": "not a date",
                "first_prompt": null, "dir_missing": false
            }
        ]);
        let (status, items, partial) = parse_list(
            &serde_json::to_vec(&data).unwrap(),
            Path::new("/chela"),
            Path::new("/home/me"),
        );
        assert_eq!(status, Status::Found);
        assert!(partial);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title.as_deref(), Some("Hello"));
        assert_eq!(items[0].modified, 1_798_452_000_000);
        assert_eq!(items[0].folder.as_deref(), Some("/home/me/work"));
        assert!(items[1].folder.is_none());
    }

    #[test]
    fn show_uses_only_text_and_checks_identity() {
        let engine = Engine::new("session-1", "/home/me/work").unwrap();
        let mut data = json!({
            "id": "session-1", "cwd": "/home/me/work", "compacted": true, "omitted_messages": 0,
            "messages": [
                {"role": "user", "text": "Hello", "truncated": false},
                {
                    "role": "assistant", "text": "Answer", "truncated": true,
                    "tools": ["private-tool"]
                },
                {"role": "assistant", "text": "", "truncated": false, "tools": ["private-tool"]}
            ]
        });
        let chat = parse_show(&serde_json::to_vec(&data).unwrap(), &engine, None)
            .ok()
            .unwrap();
        assert!(chat.cut && chat.truncated);
        assert!(serde_json::to_value(&chat.messages[1]).unwrap()["incomplete"] == true);
        let saved = serde_json::to_string(&chat.messages).unwrap();
        assert!(!saved.contains("private-tool"));
        assert_eq!(chat.messages.len(), 2);
        data["compacted"] = json!(false);
        data["omitted_messages"] = json!(1);
        data["messages"][1]["truncated"] = json!(false);
        let chat = parse_show(&serde_json::to_vec(&data).unwrap(), &engine, None)
            .ok()
            .unwrap();
        assert!(chat.truncated && !chat.cut);
        data["cwd"] = json!("/home/me/another");
        assert_eq!(
            parse_show(&serde_json::to_vec(&data).unwrap(), &engine, None).err(),
            Some(super::super::ItemOutcome::Gone)
        );
    }
}
