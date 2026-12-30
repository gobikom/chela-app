//! Finding the Terminal, Claude Code and Codex chats kept on this Mac.
//!
//! Invariant: no source path or file name ever leaves this process (not to the page, a log line, an error
//! text, `Debug` output or any stored file), and only regular, non-link files at the fixed
//! depth and name shape under the two fixed roots are read, within the count, size and time caps. The page
//! gets fixed metadata only: an opaque id (a small number from the table of the latest scan), a title, a
//! date, a size, the source, whether the chat is already imported and, for the folder chip and filter (#510), the
//! last part of its work folder (`folder_name`: a name such as `shop`, never a path). One more value leaves, by owner
//! decision (2026-12-24), and only in the import reply of a chat the person ticked, never in the scan: the chat's own
//! whole work folder (`cwd` in the session file), checked by [`clean_folder`] and only if it is still a folder. It is
//! the work folder the person chose, never where the session file is kept, and like the title it is shown on a row and
//! never logged. Continue re-checks it when it is used ([`continue_folder`]).
//!
//! Links: every ancestor is looked up by path with `symlink_metadata`, and a root, folder or file that is
//! itself a link is skipped. That is a check of the path at one moment, not a hold on it: a same-user process
//! swapping a folder between the check and the `read_dir` is out of scope (as for `keys.rs`). The one thing
//! that is held is the final file: it is opened `O_NOFOLLOW | O_NONBLOCK` and the type and `(dev, ino)` are
//! checked on the open descriptor, which must be the one the walk saw.
//!
//! Links in a parent folder are not a hole: a folder above a file may be a link (or be swapped by a same-user
//! process), but the file is then opened on its final component with `O_NOFOLLOW` and its `(dev, ino)` must
//! equal what the scan admitted, so what is read is exactly the file that was listed and its content cannot be
//! another's; moving folders of the user's own home is outside the plan's threat model.
//!
//! Codex files are listed only when their first line is a `session_meta` record, read through the same
//! bounded, identity-checked reader as the title. Titles come from the first [`HEAD_MAX`] bytes.
//!
//! Time: one total budget ([`TOTAL_BUDGET`]). The walk (and the Codex header reads) may use the first
//! [`WALK_BUDGET`] of it; the title reads get what is left. The clock is checked before every directory is
//! opened, before every entry, and between every chunk read of a line; when it runs out the work stops at
//! once and the reply is `partial`. An I/O error other than "not found" also makes the reply `partial`.
//!
//! The command does not trust the walk to honour the clock: it runs the scan on its own detached thread and
//! waits at most [`TOTAL_BUDGET`] plus [`WAIT_MARGIN`] ([`bounded`], after `bridge/src/preview.rs`). When the
//! wait is over it answers `unavailable`; the thread keeps the "a scan is running" slot until it really ends
//! (a second request answers `busy`), and its late result is discarded (a per-scan ticket decides, under
//! lock, whether the scan may replace the table).
//!
//! The source reads hold no history lock. A brief store lookup supplies the already-imported flags;
//! Terminal uses the engine record of a kept or open chat instead of a file-source origin.
use crate::chat_history::command::Reply;
use crate::import_chat::{Identity, identity_of, open, same_file};
use chela_bridge::folder;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};
use unicode_segmentation::UnicodeSegmentation;

mod terminal;
pub(crate) use terminal::ReadChat;

/// The most chats one scan lists (the newest by modified time).
pub(crate) const LIST_MAX: usize = 1_000;
/// The most directory entries one scan reads.
pub(crate) const VISIT_MAX: usize = 20_000;
/// The whole scan (walk, headers and titles) must end within this.
const TOTAL_BUDGET: Duration = Duration::from_secs(3);
/// The part of [`TOTAL_BUDGET`] the walk may use; titles get the rest (at least one second).
const WALK_BUDGET: Duration = Duration::from_secs(2);
/// How long an import may take before the command gives up on it. A request reads at most
/// [`IMPORT_MAX`] files of at most 64 MiB each (a larger file is read from its tail), one at a time: at
/// 20 x 64 MiB that is 1280 MiB, which a disk giving even 64 MiB/s reads in 20 s. Reads have no clock inside
/// them (the byte caps are their bound), so this wait, plus [`WAIT_MARGIN`], is the one authority.
const IMPORT_BUDGET: Duration = Duration::from_secs(20);
/// The wait of [`import_sources`].
pub(crate) const IMPORT_WAIT: Duration = IMPORT_BUDGET.saturating_add(WAIT_MARGIN);
/// A Refresh read takes one file of at most 64 MiB, which the old 10 s bound still covers.
const REFRESH_BUDGET: Duration = Duration::from_secs(10);
/// The wait of a Refresh read.
pub(crate) const REFRESH_WAIT: Duration = REFRESH_BUDGET.saturating_add(WAIT_MARGIN);
/// How long past [`TOTAL_BUDGET`] the command waits for the scan thread before it gives up on it.
const WAIT_MARGIN: Duration = Duration::from_millis(500);
/// The most bytes of a file read to find its title.
const HEAD_MAX: u64 = 1024 * 1024;
/// A line longer than this is skipped, not parsed.
const LINE_MAX: usize = 256 * 1024;
/// The most chats one import REQUEST takes, i.e. one batch (owner decision #492 Q1): more is `too_many` and nothing is read. The page
/// imports a larger selection (up to 50, #502) as several requests of at most this many, so the per-request memory, wire and time
/// caps below are unchanged. Never above what Refresh remembers.
pub(crate) const IMPORT_MAX: usize = 20;
const _: () = assert!(IMPORT_MAX <= crate::import_chat::MAX_KEPT);
/// The most chat text one import request returns, over all its chats.
const IMPORT_TEXT_MAX: u64 = crate::import_chat::MAX_BYTES;
/// The most bytes of one import reply as JSON. The text cap alone is not enough: JSON escapes control
/// characters to six bytes (`\u0001`), so 64 MiB of text could be several hundred MiB on the wire, which the
/// page's IPC and memory cannot take. An item that would pass this comes back `too_large`.
pub(crate) const IMPORT_WIRE_MAX: u64 = 96 * 1024 * 1024;
/// What the reply around its items takes (`{"outcome":"imported","items":[` and `]}`, with room to spare).
const REPLY_ENVELOPE: u64 = 64;
/// What the commit adds to an item (`import_id`) and the comma between items.
const ITEM_COMMIT_SLACK: u64 = 32;
/// The most characters of a title.
const TITLE_CHARS: usize = 80;
/// The latest time a JavaScript `Date` can hold (ms), as in the history store.
const TIME_MAX: i64 = 8_640_000_000_000_000;

/// Where a chat came from. These are the wire words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Source {
    Terminal,
    ClaudeCode,
    Codex,
}

/// Sources in picker order. The two file sources are walked separately from Terminal.
const SOURCES: [Source; 3] = [Source::Terminal, Source::ClaudeCode, Source::Codex];

/// Whether a source's folder is there.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    Found,
    Missing,
}

/// One source in a reply: its status and how many chats are listed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(crate) struct SourceState {
    source: Source,
    status: Status,
    count: usize,
}

/// One chat in a reply. Fixed metadata only; never a path or a file name. `Debug` prints nothing of it.
#[derive(Serialize, Clone, PartialEq, Eq)]
pub(crate) struct Row {
    id: u32,
    title: Option<String>,
    modified: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    bytes: Option<u64>,
    source: Source,
    imported: bool,
    /// The last part of the chat's work folder (never the whole path), when it has a usable one.
    #[serde(skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
}

impl std::fmt::Debug for Row {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Row")
    }
}

/// The count and time caps of one scan. Tests pass smaller ones.
#[derive(Clone, Copy)]
pub(crate) struct Limits {
    pub(crate) list_max: usize,
    pub(crate) visit_max: usize,
}

impl Limits {
    pub(crate) const DEFAULT: Self = Self {
        list_max: LIST_MAX,
        visit_max: VISIT_MAX,
    };
}

#[derive(Clone)]
enum Location {
    File {
        path: PathBuf,
        identity: Identity,
        bytes: u64,
    },
    Terminal(terminal::Session),
}

/// A chat found by the walk or by chela. Holds private data: no `Debug` or `Serialize`.
#[derive(Clone)]
struct Found {
    location: Location,
    modified: i64,
    source: Source,
    /// The session id from the file name (a uuid): the key for "already imported".
    origin: String,
    /// What the scan read from the file's head ([`prepare`] sets them): the title and the usable work folder.
    title: Option<String>,
    folder: Option<String>,
}

fn roots(home: &Path) -> [(Source, PathBuf); 2] {
    [
        (Source::ClaudeCode, home.join(".claude").join("projects")),
        (Source::Codex, home.join(".codex").join("sessions")),
    ]
}

/// Whether `path` is a real folder (not a link). "Not there" is `false`; any other error also makes the
/// answer `false` and marks the scan incomplete.
fn real_dir(path: &Path, budget: &mut Budget) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => meta.is_dir(),
        Err(error) => {
            // A parent that is a file answers `NotADirectory`: the same as not being there.
            if error.kind() != std::io::ErrorKind::NotADirectory {
                budget.failed(&error);
            }
            false
        }
    }
}

/// A root is there only when it and its parent (`.claude`, `.codex`) are real folders, not links.
fn root_status(root: &Path, budget: &mut Budget) -> Status {
    if root.parent().is_some_and(|parent| real_dir(parent, budget)) && real_dir(root, budget) {
        Status::Found
    } else {
        Status::Missing
    }
}

/// The visit count and the clock of one walk.
struct Budget<'a> {
    visited: usize,
    visit_max: usize,
    over: &'a dyn Fn() -> bool,
    /// A cap or the clock ran out: the whole walk stops.
    stopped: bool,
    /// Something could not be read (an error other than "not found"): the result is not complete.
    incomplete: bool,
    /// Directories opened (tests check that none is opened after the budget ran out).
    #[cfg(test)]
    opens: usize,
}

impl Budget<'_> {
    /// Whether work may go on; asked before every directory or file is opened. Once false, always false.
    fn check(&mut self) -> bool {
        if self.stopped {
            return false;
        }
        if (self.over)() {
            self.stopped = true;
            return false;
        }
        true
    }

    /// Counts one entry against the visit cap (the clock is checked separately, before the iterator advances).
    fn count(&mut self) -> bool {
        if self.stopped {
            return false;
        }
        self.visited += 1;
        if self.visited > self.visit_max {
            self.stopped = true;
            return false;
        }
        true
    }

    /// An I/O error: silent when the thing just went away, otherwise the result is not complete.
    fn failed(&mut self, error: &std::io::Error) {
        if error.kind() != std::io::ErrorKind::NotFound {
            self.incomplete = true;
        }
    }

    fn partial(&self) -> bool {
        self.stopped || self.incomplete
    }
}

/// Calls `f` for each entry of `dir`, each with its own `lstat`, one at a time: what `f` admits is kept
/// even if the budget runs out on a later entry. Nothing is opened once the budget is spent; the clock is
/// checked before the directory is opened and before every advance of the iterator, and every entry, an
/// error one too, is counted. `f` may stop the walk (`budget.stopped`).
fn each(
    dir: &Path,
    budget: &mut Budget,
    f: &mut dyn FnMut(&mut Budget, OsString, PathBuf, std::fs::Metadata),
) {
    if !budget.check() {
        return;
    }
    #[cfg(test)]
    {
        budget.opens += 1;
    }
    let mut read = match std::fs::read_dir(dir) {
        Ok(read) => read,
        Err(error) => {
            budget.failed(&error);
            return;
        }
    };
    loop {
        if !budget.check() {
            return;
        }
        let Some(entry) = read.next() else {
            return;
        };
        if !budget.count() {
            return;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                budget.failed(&error);
                continue;
            }
        };
        let path = entry.path();
        match std::fs::symlink_metadata(&path) {
            Ok(meta) => f(budget, entry.file_name(), path, meta),
            Err(error) => budget.failed(&error),
        }
    }
}

pub(crate) fn uuid_shaped(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(at, b)| match at {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(b),
        })
}

fn digits(name: &OsString, len: usize) -> bool {
    name.to_str()
        .is_some_and(|n| n.len() == len && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Claude Code: `<uuid>.jsonl` exactly. The origin is the uuid.
fn claude_origin(name: &OsString) -> Option<String> {
    let stem = name.to_str()?.strip_suffix(".jsonl")?;
    uuid_shaped(stem).then(|| stem.to_owned())
}

/// Codex: `rollout-<anything>-<uuid>.jsonl`. The origin is the trailing uuid.
fn codex_origin(name: &OsString) -> Option<String> {
    let stem = name.to_str()?.strip_suffix(".jsonl")?;
    let at = stem.len().checked_sub(36)?;
    let (head, tail) = (stem.get(..at)?, stem.get(at..)?);
    let head = head.strip_suffix('-')?;
    (head.len() > "rollout-".len() && head.starts_with("rollout-") && uuid_shaped(tail))
        .then(|| tail.to_owned())
}

fn modified_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .map_or(0, |ms| ms.min(TIME_MAX))
}

fn found(source: Source, origin: String, path: PathBuf, meta: &std::fs::Metadata) -> Found {
    Found {
        location: Location::File {
            path,
            identity: identity_of(meta),
            bytes: meta.len(),
        },
        modified: modified_ms(meta),
        source,
        origin,
        title: None,
        folder: None,
    }
}

/// `projects/<dir>/<uuid>.jsonl`: depth exactly 2. Folders inside `<dir>` (sub-agent logs) are never entered.
fn walk_claude(root: &Path, budget: &mut Budget) -> Vec<Found> {
    let mut out = Vec::new();
    each(root, budget, &mut |budget, _, project, meta| {
        if !meta.is_dir() {
            return;
        }
        each(&project, budget, &mut |_, name, path, meta| {
            if let (true, Some(origin)) = (meta.is_file(), claude_origin(&name)) {
                out.push(found(Source::ClaudeCode, origin, path, &meta));
            }
        });
    });
    out
}

/// `sessions/YYYY/MM/DD/rollout-…-<uuid>.jsonl`: depth exactly 4, digit folders only, and a first line that
/// is a `session_meta` record. Each file is admitted (or not) as soon as it is seen.
fn walk_codex(root: &Path, budget: &mut Budget) -> Vec<Found> {
    let mut out = Vec::new();
    each(root, budget, &mut |budget, year, year_path, meta| {
        if !(meta.is_dir() && digits(&year, 4)) {
            return;
        }
        each(
            &year_path,
            budget,
            &mut |budget, month, month_path, meta| {
                if !(meta.is_dir() && digits(&month, 2)) {
                    return;
                }
                each(&month_path, budget, &mut |budget, day, day_path, meta| {
                    if !(meta.is_dir() && digits(&day, 2)) {
                        return;
                    }
                    each(&day_path, budget, &mut |budget, name, path, meta| {
                        let (true, Some(origin)) = (meta.is_file(), codex_origin(&name)) else {
                            return;
                        };
                        let item = found(Source::Codex, origin, path, &meta);
                        // A Codex session starts with a `session_meta` record; a file that does not is not one.
                        if !budget.check() {
                            return;
                        }
                        match check_header(&item, budget.over) {
                            Header::Yes => out.push(item),
                            Header::No => {}
                            Header::Unreadable => budget.incomplete = true,
                            Header::Expired => budget.stopped = true,
                        }
                    });
                });
            },
        );
    });
    out
}

/// What a walk found: the newest [`Limits::list_max`] chats, newest first.
struct Scan {
    partial: bool,
    statuses: Vec<(Source, Status)>,
    items: Vec<Found>,
}

/// Walks the ticked sources. An unticked one is only checked for being there.
fn scan(home: &Path, wanted: &[Source], limits: Limits, walk_over: &dyn Fn() -> bool) -> Scan {
    let mut budget = Budget {
        visited: 0,
        visit_max: limits.visit_max,
        over: walk_over,
        stopped: false,
        incomplete: false,
        #[cfg(test)]
        opens: 0,
    };
    let mut statuses = Vec::new();
    let mut items = Vec::new();
    for (source, root) in roots(home) {
        // Out of time before this root: it is not probed, and is reported as not found (the reply is partial).
        let status = if budget.check() {
            root_status(&root, &mut budget)
        } else {
            Status::Missing
        };
        statuses.push((source, status));
        if status == Status::Missing || !wanted.contains(&source) {
            continue;
        }
        items.extend(match source {
            Source::ClaudeCode => walk_claude(&root, &mut budget),
            Source::Codex => walk_codex(&root, &mut budget),
            Source::Terminal => unreachable!("not a file root"),
        });
    }
    // `read_dir` order is arbitrary: newest first, ties by origin then source, so the cut is stable.
    items.sort_by(|a, b| (b.modified, &a.origin, a.source).cmp(&(a.modified, &b.origin, b.source)));
    let mut partial = budget.partial();
    if items.len() > limits.list_max {
        items.truncate(limits.list_max);
        partial = true;
    }
    Scan {
        partial,
        statuses,
        items,
    }
}

// ---- title -----------------------------------------------------------------------------------------------

use folder::js_ws;

/// The wrappers and notices the tools inject into a user turn. Copied from `INJECTED` in
/// `ui/src/chat/import-chat.ts`; keep the two in step (the shared cases in `testdata/chat-title-cases.json`
/// run against both).
const INJECTED: [&str; 16] = [
    "<command-name>",
    "<command-message>",
    "<command-args>",
    "<local-command-stdout>",
    "<local-command-stderr>",
    "<local-command-caveat>",
    "<system-reminder>",
    "<environment_context>",
    "<user_instructions>",
    "<user-prompt-submit-hook>",
    "<bash-input>",
    "<bash-stdout>",
    "<bash-stderr>",
    "<task-notification>",
    "# AGENTS.md",
    "[Request interrupted by user",
];

/// `typedText` of the importer: not empty and not an injected wrapper.
fn typed_text(text: &str) -> bool {
    let t = text.trim_matches(js_ws);
    !t.is_empty() && !INJECTED.iter().any(|prefix| t.starts_with(prefix))
}

/// `codexTypedText` of the importer: any user text that opens with a tag is not typed. The pattern is
/// `^<[A-Za-z_][\w.:-]*[\s>/]`, written by hand.
fn codex_typed_text(text: &str) -> bool {
    if !typed_text(text) {
        return false;
    }
    let t = text.trim_matches(js_ws);
    let Some(rest) = t.strip_prefix('<') else {
        return true;
    };
    let mut chars = rest.chars();
    if !chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
    {
        return true;
    }
    let after = chars.find(|c| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-')));
    !after.is_some_and(|c| js_ws(c) || c == '>' || c == '/')
}

/// `codexRequest` of the importer: a prompt with attachments has a header; keep only the request.
fn codex_request(text: &str) -> &str {
    const FILES: &str = "# Files mentioned by the user:";
    const REQUEST: &str = "\n## My request:\n";
    match text.find(REQUEST) {
        Some(at) if text.trim_start_matches(js_ws).starts_with(FILES) => {
            &text[at + REQUEST.len()..]
        }
        _ => text,
    }
}

/// `blockTexts` of the importer.
fn block_texts<'a>(content: &'a Value, kind: &str) -> Vec<&'a str> {
    match content {
        Value::String(text) if kind == "text" => vec![text.as_str()],
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| {
                let block = block.as_object()?;
                (block.get("type")?.as_str()? == kind)
                    .then(|| block.get("text")?.as_str())
                    .flatten()
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// The first text a person typed in this record, by the importer's own rules.
fn typed_in(record: &Map<String, Value>, source: Source) -> Option<String> {
    match source {
        Source::Terminal => None,
        Source::ClaudeCode => {
            let kind = record.get("type")?.as_str()?;
            let message = record.get("message")?.as_object()?;
            if !matches!(kind, "user" | "assistant") || message.get("role")?.as_str()? != "user" {
                return None;
            }
            let flagged = |key: &str| record.get(key) == Some(&Value::Bool(true));
            if [
                "isSidechain",
                "isMeta",
                "isCompactSummary",
                "isVisibleInTranscriptOnly",
            ]
            .into_iter()
            .any(flagged)
            {
                return None;
            }
            block_texts(message.get("content")?, "text")
                .into_iter()
                .find(|t| typed_text(t))
                .map(str::to_owned)
        }
        Source::Codex => {
            if record.get("type")?.as_str()? != "response_item" {
                return None;
            }
            let payload = record.get("payload")?.as_object()?;
            if payload.get("type")?.as_str()? != "message"
                || payload.get("role")?.as_str()? != "user"
            {
                return None;
            }
            block_texts(payload.get("content")?, "input_text")
                .into_iter()
                .map(codex_request)
                .find(|t| codex_typed_text(t))
                .map(str::to_owned)
        }
    }
}

/// Characters a title never keeps: every control (Cc) and every format character (Cf: soft hyphen, bidi controls,
/// zero-width marks, invisible operators ...), by the bridge's own list (`folder::spoofable`), except the emoji tag
/// characters (U+E0020-U+E007F, flag subdivisions). A joiner (U+200D) is a format character too: [`clean`] keeps
/// it only between two characters that are not spaces or joiners. Variation selectors VS15/VS16 are not format
/// characters and stay. Mirrored by `titleChars` in `ui/src/chat/import-chat.ts`; the shared cases in
/// `testdata/chat-title-cases.json` pin both.
fn hidden(c: char) -> bool {
    !matches!(c, '\u{E0020}'..='\u{E007F}') && folder::spoofable(c.encode_utf8(&mut [0; 4]))
}

/// The title rule: trim, first line, whitespace runs to one space, hidden characters dropped, trim,
/// the whole graphemes that fit in [`TITLE_CHARS`] code points, trim the end. `None` when nothing is left.
fn clean(text: &str) -> Option<String> {
    let line = text.trim_matches(js_ws).split('\n').next().unwrap_or("");
    let mut collapsed = String::with_capacity(line.len());
    let mut space = false;
    for c in line.chars() {
        if js_ws(c) {
            space = true;
            continue;
        }
        if space {
            collapsed.push(' ');
            space = false;
        }
        collapsed.push(c);
    }
    if space {
        collapsed.push(' ');
    }
    let visible: Vec<char> = collapsed
        .chars()
        .filter(|c| *c == '\u{200D}' || !hidden(*c))
        .collect();
    // A joiner (U+200D) stays only between two other characters that are not spaces or joiners (inside an emoji
    // sequence or a script that needs it); one at an edge or beside a space says nothing and goes.
    let shown: String = visible
        .iter()
        .enumerate()
        .filter(|(i, c)| {
            **c != '\u{200D}'
                || (*i > 0
                    && visible
                        .get(i + 1)
                        .is_some_and(|n| !matches!(n, ' ' | '\u{200D}'))
                    && !matches!(visible[i - 1], ' ' | '\u{200D}'))
        })
        .map(|(_, c)| *c)
        .collect();
    // The cut falls after the last whole grapheme that fits in TITLE_CHARS code points: never inside a combining
    // mark, a joiner sequence (a family), a flag or a variation selector.
    let mut title = String::new();
    let mut used = 0;
    for grapheme in shown.trim_matches(js_ws).graphemes(true) {
        used += grapheme.chars().count();
        if used > TITLE_CHARS {
            break;
        }
        title.push_str(grapheme);
    }
    let title = title.trim_end_matches(js_ws);
    (!title.is_empty()).then(|| title.to_owned())
}

/// The work folder a record names: a Claude Code record's `cwd`, or a Codex `session_meta` / `turn_context`
/// payload's `cwd`. As written; [`clean_folder`] decides whether it can be kept.
fn cwd_in(record: &Map<String, Value>, source: Source) -> Option<&str> {
    match source {
        Source::Terminal => None,
        Source::ClaudeCode => record.get("cwd")?.as_str(),
        Source::Codex => {
            if !matches!(
                record.get("type")?.as_str()?,
                "session_meta" | "turn_context"
            ) {
                return None;
            }
            record.get("payload")?.as_object()?.get("cwd")?.as_str()
        }
    }
}

/// The last part of an already cleaned work folder ([`clean_folder`]): all a row shows of it. A Windows path (a drive or
/// two backslashes at the start) splits on both separators; elsewhere only `/` does (a backslash is a letter). Mirrors
/// `basename` in the page.
fn folder_name(path: &str) -> Option<String> {
    let bytes = path.as_bytes();
    let windows = path.starts_with("\\\\")
        || (bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/'));
    let last = if windows {
        path.rsplit(['\\', '/']).find(|part| !part.is_empty())
    } else {
        path.rsplit('/').find(|part| !part.is_empty())
    };
    last.map(str::to_owned)
}

/// The folder rule: the original text is checked as written, never trimmed, stripped or otherwise changed (a
/// changed path can be another folder), and refused when it does not pass (a path with leading or trailing
/// whitespace included). It must be an absolute local path in
/// this platform's spelling (macOS and Linux: `/a/b`, only `/` separates, a backslash is an ordinary letter; Windows:
/// `C:\a` or `C:/a`), of at most [`folder::MAX_FOLDER`] bytes, with no control or format character
/// (`folder::spoofable`), no empty, `.` or `..` part (so no trailing separator) and not a root.
/// Mirrored by `cleanFolder` in `ui/src/chat/import-chat.ts`.
pub(crate) fn clean_folder(raw: &str) -> Option<String> {
    folder::clean_folder(raw)
}

/// [`clean_folder`], and it must still be a folder that is not the home folder (a home folder is refused as a
/// work folder, so Continue would only meet that refusal). One `stat`, no listing: nothing here can ask macOS for
/// access to a folder.
fn usable_folder(raw: &str, home: &Path) -> Option<String> {
    let text = clean_folder(raw)?;
    let path = Path::new(&text);
    (path != home && path.is_dir()).then_some(text)
}

/// How a bounded line read ended.
enum Line {
    /// Nothing more to read.
    Eof,
    /// A whole line (with its newline, unless it is the last one) of at most `max` bytes is in the buffer.
    Whole,
    /// The line was longer than `max`: it was drained in chunks and not kept (the buffer is empty).
    Oversized,
    /// The clock ran out before the line ended.
    Expired,
    /// The file could not be read (an I/O error, not the end of it).
    Failed,
}

/// Reads one line into `line`, never holding more than `max` bytes. The clock is checked before every chunk
/// (the reader's buffer size), so even one huge line cannot run past the budget.
fn read_line<R: BufRead>(
    reader: &mut R,
    line: &mut Vec<u8>,
    max: usize,
    over: &dyn Fn() -> bool,
) -> Line {
    line.clear();
    let (mut any, mut oversized) = (false, false);
    loop {
        if over() {
            return Line::Expired;
        }
        let chunk = match reader.fill_buf() {
            Ok(chunk) => chunk,
            Err(_) => return Line::Failed,
        };
        if chunk.is_empty() {
            return match (any, oversized) {
                (false, _) => Line::Eof,
                (true, true) => Line::Oversized,
                (true, false) => Line::Whole,
            };
        }
        any = true;
        let (take, done) = match chunk.iter().position(|b| *b == b'\n') {
            Some(at) => (at + 1, true),
            None => (chunk.len(), false),
        };
        if !oversized {
            if line.len() + take > max {
                oversized = true;
                line.clear();
            } else {
                line.extend_from_slice(&chunk[..take]);
            }
        }
        reader.consume(take);
        if done {
            return if oversized {
                Line::Oversized
            } else {
                Line::Whole
            };
        }
    }
}

/// What a title read gave. `expired`: the clock cut it short.
struct Titled {
    title: Option<String>,
    /// The first `cwd` the file's head names that passes [`clean_folder`].
    cwd: Option<String>,
    expired: bool,
    /// A read error: the result is not complete.
    failed: bool,
}

/// The title of a chat given its first bytes: the first typed user text, cleaned. A line over
/// [`LINE_MAX`] or that is not JSON is skipped; text that is not UTF-8 ends the search. The clock is checked
/// between chunk reads and between parses.
fn title_from<R: BufRead>(mut reader: R, source: Source, over: &dyn Fn() -> bool) -> Titled {
    let mut line = Vec::new();
    let mut cwd: Option<String> = None;
    // The title is the first typed text; the folder is the first `cwd` that passes the folder rule. Reading goes on
    // after the title until both are known or the head ends (the page's parser takes the same two values).
    let mut found: Option<Option<String>> = None;
    let done = |found: Option<Option<String>>, cwd, expired, failed| Titled {
        title: found.flatten(),
        cwd,
        expired,
        failed,
    };
    loop {
        match read_line(&mut reader, &mut line, LINE_MAX, over) {
            Line::Eof => return done(found, cwd, false, false),
            Line::Expired => return done(found, cwd, true, false),
            Line::Failed => return done(found, cwd, false, true),
            Line::Oversized => continue,
            Line::Whole => {}
        }
        if over() {
            return done(found, cwd, true, false);
        }
        let Ok(text) = std::str::from_utf8(&line) else {
            return done(found, cwd, false, false);
        };
        let Ok(Value::Object(record)) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        if cwd.is_none() {
            cwd = cwd_in(&record, source).and_then(clean_folder);
        }
        if found.is_none()
            && let Some(typed) = typed_in(&record, source)
        {
            found = Some(clean(&typed));
        }
        if found.is_some() && cwd.is_some() {
            return done(found, cwd, false, false);
        }
    }
}

/// Opens a found file for reading: without following a link, and it must be a regular file with the
/// identity the walk saw (an `InvalidData` error otherwise).
fn open_found(item: &Found) -> std::io::Result<std::fs::File> {
    let Location::File { path, identity, .. } = &item.location else {
        return Err(std::io::ErrorKind::InvalidData.into());
    };
    let file = open(path, false)?;
    let meta = file.metadata()?;
    if !meta.is_file() || !same_file(*identity, identity_of(&meta)) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

/// A chat's title from its file. Any failure is no title (the row is still listed).
fn title_of(item: &Found, over: &dyn Fn() -> bool) -> Titled {
    match open_found(item) {
        Ok(file) => title_from(BufReader::new(file.take(HEAD_MAX)), item.source, over),
        // Cannot be opened (a permission error, a swap): the row is listed without a title.
        Err(_) => Titled {
            title: None,
            cwd: None,
            expired: false,
            failed: false,
        },
    }
}

/// What the first line of a Codex file said.
#[derive(Debug, PartialEq, Eq)]
enum Header {
    Yes,
    No,
    /// The file could not be opened or checked (not just gone).
    Unreadable,
    Expired,
}

/// Whether the first physical line is a `session_meta` record.
fn header_from<R: BufRead>(mut reader: R, over: &dyn Fn() -> bool) -> Header {
    let mut line = Vec::new();
    match read_line(&mut reader, &mut line, LINE_MAX, over) {
        Line::Expired => Header::Expired,
        Line::Failed => Header::Unreadable,
        Line::Eof | Line::Oversized => Header::No,
        Line::Whole => {
            let record = std::str::from_utf8(&line)
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(text).ok());
            match record {
                Some(Value::Object(record))
                    if record.get("type").and_then(Value::as_str) == Some("session_meta") =>
                {
                    Header::Yes
                }
                _ => Header::No,
            }
        }
    }
}

fn check_header(item: &Found, over: &dyn Fn() -> bool) -> Header {
    match open_found(item) {
        Ok(file) => header_from(BufReader::new(file.take(HEAD_MAX)), over),
        // Gone since the listing: nothing to report.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Header::No,
        Err(_) => Header::Unreadable,
    }
}

// ---- the table of the latest scan and the reply ---------------------------------------------------------

/// The ids of the latest scan. Holds paths: no `Debug`, no `Serialize`.
struct Table {
    /// The number of the latest scan (wraps, never 0). An id from an older scan is gone.
    scan: u32,
    items: Vec<(u32, Found)>,
}

/// The latest scan's table and the "a scan is running" flag. A process has one ([`REGISTRY`]); tests make their own.
pub(crate) struct Registry {
    table: Mutex<Table>,
    /// Whether a scan, import or read holds the slot, and the signal that it let go.
    scanning: Mutex<bool>,
    idle: std::sync::Condvar,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Registry {
    pub(crate) const fn new() -> Self {
        Self {
            table: Mutex::new(Table {
                scan: 0,
                items: Vec::new(),
            }),
            scanning: Mutex::new(false),
            idle: std::sync::Condvar::new(),
        }
    }

    /// Claims the one running scan; `None` when another is running. The slot is held until the guard drops.
    fn claim(&self) -> Option<Running<'_>> {
        let mut busy = locked(&self.scanning);
        if *busy {
            return None;
        }
        *busy = true;
        Some(Running(self))
    }

    /// Waits until the slot is free, at most `limit`: the worker-exit signal tests wait on (no polling, no
    /// sleeping). True when it is free.
    #[cfg(test)]
    fn wait_idle(&self, limit: Duration) -> bool {
        let busy = locked(&self.scanning);
        let (busy, _) = self
            .idle
            .wait_timeout_while(busy, limit, |busy| *busy)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        !*busy
    }

    /// Replaces the table whole; returns the new scan number.
    fn replace(&self, items: Vec<Found>) -> u32 {
        let mut table = locked(&self.table);
        table.scan = table.scan.wrapping_add(1).max(1);
        table.items.clear();
        table
            .items
            .extend(items.into_iter().zip(1u32..).map(|(item, id)| (id, item)));
        table.scan
    }
}

/// The slot of a running scan, import or read: it frees when the worker thread ends (it is moved into it).
struct Running<'a>(&'a Registry);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        *locked(&self.0.scanning) = false;
        self.0.idle.notify_all();
    }
}

pub(crate) static REGISTRY: Registry = Registry::new();

impl Registry {
    /// The files of the latest scan for `ids`; `None` for an id that is unknown or from an older scan.
    fn lookup(&self, scan: u32, ids: &[u32]) -> Vec<Option<Found>> {
        let table = locked(&self.table);
        ids.iter()
            .map(|id| {
                (table.scan == scan)
                    .then(|| table.items.iter().find(|(known, _)| known == id))
                    .flatten()
                    .map(|(_, item)| item.clone())
            })
            .collect()
    }
}

/// How one chat of an import request ended. These are the wire words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ItemOutcome {
    Picked,
    /// Unknown id, an id of an older scan, or a file that is no longer the one the scan saw.
    Gone,
    Failed,
    TooLarge,
    AlreadyImported,
    Saved,
}

/// One chat of an import reply: fixed words and the chat's text. The `origin` is a session id (a uuid made
/// by the tool), not a path; the page stores it with the chat so a later scan can mark it imported.
#[derive(Serialize)]
pub(crate) struct Item {
    id: u32,
    outcome: ItemOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    entry: Option<Box<crate::chat_history::Summary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    import_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<Source>,
    /// What the scan read from this chat's head: its title and its usable work folder (see [`clean_folder`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
    /// Only the end of a file over 64 MiB was read: "Older messages aren't shown".
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    tail: bool,
}

impl std::fmt::Debug for Item {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Item({:?})", self.outcome)
    }
}

impl Item {
    fn only(id: u32, outcome: ItemOutcome) -> Self {
        Self {
            id,
            outcome,
            entry: None,
            text: None,
            import_id: None,
            origin: None,
            source: None,
            title: None,
            folder: None,
            tail: false,
        }
    }
}

/// A chat read for an import: its reply item, and what to remember for Refresh once the read counts.
pub(crate) struct Fetched {
    item: Item,
    keep: Option<(PathBuf, Identity, bool)>,
    terminal: Option<ReadChat>,
}

/// Whether the file named by a found chat is gone: removed, not the same file any more, or (opened without
/// following a link) now a link.
fn is_gone(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::ELOOP) {
        return true;
    }
    matches!(
        error.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidData
    )
}

/// Counts the bytes a value serializes to, without keeping them.
struct Counter(u64);

impl std::io::Write for Counter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len() as u64;
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// How many bytes a value takes on the wire (JSON escapes make control-heavy text several times its size).
pub(crate) fn encoded_len<T: Serialize>(value: &T) -> u64 {
    let mut counter = Counter(0);
    if serde_json::to_writer(&mut counter, value).is_err() {
        return u64::MAX;
    }
    counter.0
}

/// What an import request still has room for: raw text (`text`), and bytes of the encoded reply (`wire`).
struct Room {
    text: u64,
    wire: u64,
}

/// Reads one found chat: the file must still be the one the scan saw (opened `O_NOFOLLOW`, same type and
/// `(dev, ino)`), else `gone`. It is read only as far as the request still has room for, so it never reads past
/// what could be accepted; what does not fit, in text or on the wire, is `too_large`.
fn import_one(id: u32, found: &Found, room: &mut Room) -> Fetched {
    use crate::import_chat::{ReadError, read_open_or_tail};
    let only = |outcome| Fetched {
        item: Item::only(id, outcome),
        keep: None,
        terminal: None,
    };
    let Location::File { path, identity, .. } = &found.location else {
        return only(ItemOutcome::Failed);
    };
    let file = match open_found(found) {
        Ok(file) => file,
        Err(error) if is_gone(&error) => return only(ItemOutcome::Gone),
        Err(_) => return only(ItemOutcome::Failed),
    };
    match read_open_or_tail(file, room.text) {
        Ok((text, tail)) => {
            // What the string really holds in memory, not just its length.
            let size = text.capacity() as u64;
            if size > room.text {
                return only(ItemOutcome::TooLarge);
            }
            let item = Item {
                id,
                outcome: ItemOutcome::Picked,
                entry: None,
                text: Some(text),
                import_id: None,
                origin: Some(found.origin.clone()),
                source: Some(found.source),
                title: found.title.clone(),
                folder: found.folder.clone(),
                tail,
            };
            // The item as it stands, plus what the commit adds to it (`,"import_id":4294967295`).
            let wire = encoded_len(&item) + ITEM_COMMIT_SLACK;
            if wire > room.wire {
                return only(ItemOutcome::TooLarge);
            }
            room.text -= size;
            room.wire -= wire;
            Fetched {
                item,
                keep: Some((path.clone(), *identity, tail)),
                terminal: None,
            }
        }
        Err(ReadError::TooLarge) => only(ItemOutcome::TooLarge),
        Err(ReadError::Failed) => only(ItemOutcome::Failed),
    }
}

/// The checks of an `import_sources` request that need no file: at most [`IMPORT_MAX`] distinct ids.
fn import_check(ids: &[u32]) -> Option<Reply> {
    // The length first: a long list is `too_many` whatever it holds, and is never deduplicated.
    if ids.len() > IMPORT_MAX {
        return Some(Reply::TooMany);
    }
    let distinct: BTreeSet<u32> = ids.iter().copied().collect();
    (ids.is_empty() || distinct.len() != ids.len()).then_some(Reply::Invalid)
}

/// Reads the ids of the latest scan, one at a time, within [`IMPORT_TEXT_MAX`] of text in all.
fn import_read(registry: &Registry, scan: u32, ids: &[u32]) -> Vec<Fetched> {
    let mut room = Room {
        text: IMPORT_TEXT_MAX,
        wire: IMPORT_WIRE_MAX - REPLY_ENVELOPE,
    };
    // Leave room to end a timed-out `sessions show` without losing the batch.
    let deadline = Instant::now() + IMPORT_BUDGET - WAIT_MARGIN;
    ids.iter()
        .zip(registry.lookup(scan, ids))
        .map(|(id, found)| {
            let no_chat = |outcome| Fetched {
                item: Item::only(*id, outcome),
                keep: None,
                terminal: None,
            };
            let Some(found) = found else {
                return no_chat(ItemOutcome::Gone);
            };
            match &found.location {
                Location::File { .. } => import_one(*id, &found, &mut room),
                Location::Terminal(session) => match session.read(found.title, deadline) {
                    Ok(chat) => Fetched {
                        terminal: Some(chat),
                        ..no_chat(ItemOutcome::Failed)
                    },
                    Err(outcome) => no_chat(outcome),
                },
            }
        })
        .collect()
}

/// Makes a finished read count: the paths of the chats read are remembered (for Refresh) and their handles
/// go into the reply. Only the waiting request calls this, with a result that arrived in time ([`bounded_with`]).
#[cfg(test)]
fn import_commit(
    reads: Vec<Fetched>,
    remember: impl FnMut(PathBuf, Identity, bool) -> u32,
) -> Reply {
    import_commit_with(reads, remember, |_, _| Err(ItemOutcome::Failed))
}

pub(crate) fn import_commit_with(
    reads: Vec<Fetched>,
    mut remember: impl FnMut(PathBuf, Identity, bool) -> u32,
    mut save: impl FnMut(usize, ReadChat) -> Result<crate::chat_history::Summary, ItemOutcome>,
) -> Reply {
    let items = reads
        .into_iter()
        .enumerate()
        .map(
            |(
                index,
                Fetched {
                    mut item,
                    keep,
                    terminal,
                },
            )| {
                if let Some(chat) = terminal {
                    match save(index, chat) {
                        Ok(entry) => {
                            item.outcome = ItemOutcome::Saved;
                            item.entry = Some(Box::new(entry));
                        }
                        Err(outcome) => item.outcome = outcome,
                    }
                }
                item.import_id = keep.map(|(path, identity, tail)| remember(path, identity, tail));
                item
            },
        )
        .collect();
    Reply::Imported { items }
}

/// The worker reads only. The waiting history command commits only an on-time answer.
pub(crate) async fn import_sources(scan: u32, ids: Vec<u32>) -> Result<Vec<Fetched>, Reply> {
    if let Some(reply) = import_check(&ids) {
        return Err(reply);
    }
    match bounded_with(
        &REGISTRY,
        IMPORT_WAIT,
        move || import_read(&REGISTRY, scan, &ids),
        |reads| reads,
    )
    .await
    {
        Bound::Done(reads) => Ok(reads),
        Bound::Busy => Err(Reply::Busy),
        Bound::Unavailable => Err(Reply::Unavailable),
    }
}

/// An `import_sources` request on a registry and a wait of the caller's. `before` runs first on the worker
/// thread (tests stall it); `remember` runs only if the run is still wanted when it ends.
#[cfg(test)]
async fn import_bounded(
    registry: &'static Registry,
    wait: Duration,
    scan: u32,
    ids: Vec<u32>,
    before: impl FnOnce() + Send + 'static,
    remember: impl FnMut(PathBuf, Identity, bool) -> u32 + Send,
) -> Reply {
    if let Some(reply) = import_check(&ids) {
        return reply;
    }
    let answer = bounded_with(
        registry,
        wait,
        move || {
            before();
            import_read(registry, scan, &ids)
        },
        move |reads| import_commit(reads, remember),
    )
    .await;
    match answer {
        Bound::Done(reply) => reply,
        Bound::Busy => Reply::Busy,
        Bound::Unavailable => Reply::Unavailable,
    }
}

/// A finished scan, before it has a scan number. Holds the found files (paths): no `Debug`.
struct Prepared {
    partial: bool,
    sources: Vec<SourceState>,
    rows: Vec<Row>,
    items: Vec<Found>,
}

impl Prepared {
    /// Replaces the registry's table with this scan's files and answers with its rows.
    fn commit(self, registry: &Registry) -> Reply {
        let scan = registry.replace(self.items);
        Reply::Sources {
            scan,
            partial: self.partial,
            sources: self.sources,
            rows: self.rows,
        }
    }
}

/// The scan the command runs: the real caps and clocks, on its own thread, waited for with a bound.
pub(crate) async fn sources(home: PathBuf, wanted: Vec<Source>, exe: Option<PathBuf>) -> Reply {
    bounded(&REGISTRY, TOTAL_BUDGET + WAIT_MARGIN, move || {
        let start = Instant::now();
        prepare_with_terminal(
            &home,
            &wanted,
            Limits::DEFAULT,
            &|| start.elapsed() > WALK_BUDGET,
            &|| start.elapsed() > TOTAL_BUDGET,
            || crate::chat_history::origins(wanted.contains(&Source::Terminal)),
            || terminal::list(exe.as_deref(), &home, start + TOTAL_BUDGET - WAIT_MARGIN),
        )
    })
    .await
}

/// How a bounded run ended when it did not give an answer of its own.
pub(crate) enum Bound<T> {
    Done(T),
    /// Another scan, import or read holds the slot.
    Busy,
    /// The wait was over, the thread could not start, or it died.
    Unavailable,
}

/// Runs `work` on its own detached thread and waits at most `wait` for its result: the one authority over how
/// long a scan, an import or a Refresh read may take, whatever the work does. One at a time: a request while
/// one is running (also one the command gave up on) is `Busy`; the slot is held by the thread and freed only
/// when it really ends.
///
/// The worker only computes: it sends its result back (with the slot) and does nothing else. `commit` (what makes a result
/// count: replacing the scan table, remembering paths for Refresh) runs here, in the waiting request, a short
/// step, and only for a result that arrived before the deadline. After the deadline, or when the request is
/// dropped, the receiver is gone, nobody commits and the late result is simply dropped by the worker, which
/// then frees the slot as its thread ends. A request that gets its result in time frees the slot itself right
/// after its commit, so the next request never meets a slot that is only still being let go of. There is no
/// state shared between the two to get wrong.
pub(crate) async fn bounded_with<R: Send + 'static, T>(
    registry: &'static Registry,
    wait: Duration,
    work: impl FnOnce() -> R + Send + 'static,
    commit: impl FnOnce(R) -> T,
) -> Bound<T> {
    let Some(running) = registry.claim() else {
        return Bound::Busy;
    };
    // The deadline is a point in time, checked again right before the commit: a result and the timer can both
    // be ready at one poll (the timeout polls the result first), and a result is never committed after it.
    let deadline = tokio::time::Instant::now() + wait;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let spawned = std::thread::Builder::new()
        .name("chat-sources".into())
        .spawn(move || {
            // The slot travels with the result: a request that stopped waiting leaves it with the thread, which
            // drops it when it ends (the failed send hands both back here).
            let result = work();
            let _ = tx.send((result, running));
        });
    if spawned.is_err() {
        return Bound::Unavailable;
    }
    match tokio::time::timeout(wait, rx).await {
        Ok(Ok((result, running))) => settle(
            result,
            running,
            tokio::time::Instant::now(),
            deadline,
            commit,
        ),
        Ok(Err(_)) | Err(_) => Bound::Unavailable,
    }
}

/// The last step of a request that got its result: commit it if `now` is before `deadline`, else drop it. The
/// slot is freed right after, so the next request never meets a slot that is only still being let go of.
fn settle<R, T>(
    result: R,
    running: Running<'static>,
    now: tokio::time::Instant,
    deadline: tokio::time::Instant,
    commit: impl FnOnce(R) -> T,
) -> Bound<T> {
    let answer = if now < deadline {
        Bound::Done(commit(result))
    } else {
        Bound::Unavailable
    };
    drop(running);
    answer
}

/// [`bounded_with`] for a scan: its commit replaces the table.
async fn bounded(
    registry: &'static Registry,
    wait: Duration,
    work: impl FnOnce() -> Result<Prepared, Reply> + Send + 'static,
) -> Reply {
    let answer = bounded_with(registry, wait, work, move |done| match done {
        Ok(prepared) => prepared.commit(registry),
        Err(reply) => reply,
    })
    .await;
    match answer {
        Bound::Done(reply) => reply,
        Bound::Busy => Reply::Busy,
        Bound::Unavailable => Reply::Unavailable,
    }
}

/// One `sources` request. A source may be asked for once; none at all is invalid. `walk_over` and
/// `title_over` say when the walk and the title reads are out of time; past `title_over` a row has no title
/// and the reply is `partial`. Does not touch the table: see [`Registry::replace`].
#[cfg(test)]
fn prepare(
    home: &Path,
    wanted: &[Source],
    limits: Limits,
    walk_over: &dyn Fn() -> bool,
    title_over: &dyn Fn() -> bool,
    imported: impl FnOnce() -> BTreeSet<(Source, String)>,
) -> Result<Prepared, Reply> {
    prepare_with_terminal(
        home,
        wanted,
        limits,
        walk_over,
        title_over,
        imported,
        || (Status::Missing, Vec::new(), false),
    )
}

fn prepare_with_terminal(
    home: &Path,
    wanted: &[Source],
    limits: Limits,
    walk_over: &dyn Fn() -> bool,
    title_over: &dyn Fn() -> bool,
    imported: impl FnOnce() -> BTreeSet<(Source, String)>,
    list_terminal: impl FnOnce() -> (Status, Vec<Found>, bool) + Send,
) -> Result<Prepared, Reply> {
    let distinct: BTreeSet<Source> = wanted.iter().copied().collect();
    if wanted.is_empty() || distinct.len() != wanted.len() {
        return Err(Reply::Invalid);
    }
    // Beside the walk, not after it, so a slow start of chela does not lose its chats.
    let (walked, listed) = std::thread::scope(|scope| {
        let listing = wanted
            .contains(&Source::Terminal)
            .then(|| scope.spawn(list_terminal));
        let walked = scan(home, wanted, limits, walk_over);
        let listed = listing.map(|run| run.join().unwrap_or((Status::Missing, Vec::new(), true)));
        (walked, listed)
    });
    let Scan {
        mut partial,
        mut statuses,
        mut items,
    } = walked;
    if let Some((status, terminal_items, incomplete)) = listed {
        statuses.push((Source::Terminal, status));
        items.extend(terminal_items);
        items.sort_by(|a, b| {
            (b.modified, &a.origin, a.source).cmp(&(a.modified, &b.origin, b.source))
        });
        partial |= incomplete || items.len() > limits.list_max;
        items.truncate(limits.list_max);
    }
    let imported = imported();
    let mut cut = false;
    for item in &mut items {
        if matches!(&item.location, Location::Terminal(_)) {
            continue;
        }
        if !cut && title_over() {
            cut = true;
        }
        if cut {
            continue;
        }
        let titled = title_of(item, title_over);
        cut = titled.expired;
        partial |= titled.failed;
        item.folder = titled.cwd.and_then(|cwd| usable_folder(&cwd, home));
        item.title = titled.title;
    }
    partial |= cut;
    let rows: Vec<Row> = items
        .iter()
        .zip(1u32..)
        .map(|(item, id)| Row {
            id,
            title: item.title.clone(),
            modified: item.modified,
            bytes: match &item.location {
                Location::File { bytes, .. } => Some(*bytes),
                Location::Terminal(_) => None,
            },
            source: item.source,
            imported: imported.contains(&(item.source, item.origin.clone())),
            folder: item.folder.as_deref().and_then(folder_name),
        })
        .collect();
    let sources = SOURCES
        .iter()
        .filter_map(|source| {
            let (_, status) = statuses.iter().find(|(s, _)| s == source)?;
            Some(SourceState {
                source: *source,
                status: *status,
                count: rows.iter().filter(|r| r.source == *source).count(),
            })
        })
        .collect();
    Ok(Prepared {
        partial,
        sources,
        rows,
        items,
    })
}

// ---- Continue: the folder to start in ---------------------------------------------------------------------

/// How long a Continue folder check may take before the page gets no folder.
const CONTINUE_WAIT: Duration = Duration::from_secs(2);
/// One check at a time: a slow or hung filesystem can never pile checks up.
static CONTINUE_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The folder Continue may prefill for a stored work folder, in display form (`~/Work/shop`), or `None` (Home's
/// folder is used then, exactly as for a chat with no folder). Only an ordinary folder passes, all of:
/// (a) the stored path is already canonical (no link anywhere in it), (b) it is inside `home` and not `home`, (c) no
/// part of it below `home` starts with a dot (`~/.ssh`, `~/.config`), (d) it still exists as a folder and (e) `policy`
/// (the bridge's folder policy in production) accepts it. The stored path itself is kept as it is.
#[cfg(test)]
pub(crate) fn continue_folder_in(
    raw: &str,
    home: &Path,
    policy: &dyn Fn(&Path) -> bool,
) -> Option<String> {
    folder::ordinary_in(raw, home, policy)
}

/// Checks the prefill under the real folder policy (workspace-write), off the async runtime and within
/// [`CONTINUE_WAIT`]. Callers that only want the chip discard the fixed refusal reason.
pub(crate) async fn continue_folder(home: PathBuf, raw: String) -> Option<String> {
    continue_folder_result(home, raw).await.ok()
}

pub(crate) async fn continue_folder_result(
    home: PathBuf,
    raw: String,
) -> Result<String, folder::OrdinaryFolderRefusal> {
    use folder::OrdinaryFolderRefusal::Unavailable;
    use std::sync::atomic::Ordering::AcqRel;
    if CONTINUE_BUSY.swap(true, AcqRel) {
        return Err(Unavailable);
    }
    let task = tokio::task::spawn_blocking(move || {
        struct Free;
        impl Drop for Free {
            fn drop(&mut self) {
                CONTINUE_BUSY.store(false, std::sync::atomic::Ordering::Release);
            }
        }
        let _free = Free;
        folder::ordinary_display(&raw, &home, &|folder| {
            folder::permit(
                folder,
                Some(chela_bridge::wire::SandboxPreset::WorkspaceWrite),
            )
            .is_ok()
        })
    });
    tokio::time::timeout(CONTINUE_WAIT, task)
        .await
        .map_err(|_| Unavailable)?
        .map_err(|_| Unavailable)?
}

#[cfg(all(test, unix))]
mod terminal_tests;
#[cfg(test)]
mod tests;
