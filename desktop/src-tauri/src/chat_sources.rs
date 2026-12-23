//! Finding the chats Claude Code and Codex keep on this Mac (#492, PR 1: discovery only).
//!
//! Invariant: no source path, folder name or file name ever leaves this process (not to the page, a log
//! line, an error text, `Debug` output or any stored file), and only regular, non-link files at the fixed
//! depth and name shape under the two fixed roots are read, within the count, size and time caps. The page
//! gets fixed metadata only: an opaque id (a small number from the table of the latest scan), a title, a
//! date, a size, the source and whether the chat is already imported.
//!
//! Every step of the walk uses `symlink_metadata`, so a link (a root, a folder or a file) is never followed.
//! A title is read from the first [`HEAD_MAX`] bytes of a file opened `O_NOFOLLOW | O_NONBLOCK` whose
//! `(dev, ino)` must be the one the walk saw. The scan runs without the history store's lock; only the
//! short read of the already-imported keys takes it.
use crate::chat_history::command::Reply;
use crate::import_chat::{Identity, identity_of, open, same_file};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};

/// The most chats one scan lists (the newest by modified time).
pub(crate) const LIST_MAX: usize = 1_000;
/// The most directory entries one scan reads.
pub(crate) const VISIT_MAX: usize = 20_000;
/// The time the walk may take.
const SCAN_BUDGET: Duration = Duration::from_secs(2);
/// The time the title reads may take, after the walk.
const TITLE_BUDGET: Duration = Duration::from_secs(2);
/// The most bytes of a file read to find its title.
const HEAD_MAX: u64 = 1024 * 1024;
/// A line longer than this is skipped, not parsed.
const LINE_MAX: usize = 256 * 1024;
/// The most characters of a title.
const TITLE_CHARS: usize = 80;
/// The latest time a JavaScript `Date` can hold (ms), as in the history store.
const TIME_MAX: i64 = 8_640_000_000_000_000;

/// Where a chat came from. These are the wire words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Source {
    ClaudeCode,
    Codex,
}

/// Both sources, in the order a reply lists them.
const SOURCES: [Source; 2] = [Source::ClaudeCode, Source::Codex];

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
    bytes: u64,
    source: Source,
    imported: bool,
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

/// One chat file the walk found. Holds the path: no `Debug`, no `Serialize`.
#[derive(Clone)]
struct Found {
    path: PathBuf,
    identity: Identity,
    modified: i64,
    bytes: u64,
    source: Source,
    /// The session id from the file name (a uuid): the key for "already imported".
    origin: String,
}

fn roots(home: &Path) -> [(Source, PathBuf); 2] {
    [
        (Source::ClaudeCode, home.join(".claude").join("projects")),
        (Source::Codex, home.join(".codex").join("sessions")),
    ]
}

fn real_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

/// A root is there only when it and its parent (`.claude`, `.codex`) are real folders, not links.
fn root_status(root: &Path) -> Status {
    if root.parent().is_some_and(real_dir) && real_dir(root) {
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
    partial: bool,
}

impl Budget<'_> {
    /// Counts one directory entry; false once a cap is hit (and from then on).
    fn step(&mut self) -> bool {
        if self.partial {
            return false;
        }
        self.visited += 1;
        if self.visited > self.visit_max || (self.over)() {
            self.partial = true;
            return false;
        }
        true
    }
}

/// The entries of `dir` (at most what the budget allows), each with its own `lstat`.
fn entries(dir: &Path, budget: &mut Budget) -> Vec<(OsString, PathBuf, std::fs::Metadata)> {
    let Ok(read) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in read.flatten() {
        if !budget.step() {
            break;
        }
        let path = entry.path();
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            out.push((entry.file_name(), path, meta));
        }
    }
    out
}

fn uuid_shaped(text: &str) -> bool {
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
        path,
        identity: identity_of(meta),
        modified: modified_ms(meta),
        bytes: meta.len(),
        source,
        origin,
    }
}

/// `projects/<dir>/<uuid>.jsonl`: depth exactly 2. Folders inside `<dir>` (sub-agent logs) are never entered.
fn walk_claude(root: &Path, budget: &mut Budget) -> Vec<Found> {
    let mut out = Vec::new();
    for (_, project, meta) in entries(root, budget) {
        if !meta.is_dir() {
            continue;
        }
        for (name, path, meta) in entries(&project, budget) {
            if let (true, Some(origin)) = (meta.is_file(), claude_origin(&name)) {
                out.push(found(Source::ClaudeCode, origin, path, &meta));
            }
        }
    }
    out
}

/// `sessions/YYYY/MM/DD/rollout-…-<uuid>.jsonl`: depth exactly 4, digit folders only.
fn walk_codex(root: &Path, budget: &mut Budget) -> Vec<Found> {
    let mut out = Vec::new();
    for (year, year_path, meta) in entries(root, budget) {
        if !(meta.is_dir() && digits(&year, 4)) {
            continue;
        }
        for (month, month_path, meta) in entries(&year_path, budget) {
            if !(meta.is_dir() && digits(&month, 2)) {
                continue;
            }
            for (day, day_path, meta) in entries(&month_path, budget) {
                if !(meta.is_dir() && digits(&day, 2)) {
                    continue;
                }
                for (name, path, meta) in entries(&day_path, budget) {
                    if let (true, Some(origin)) = (meta.is_file(), codex_origin(&name)) {
                        out.push(found(Source::Codex, origin, path, &meta));
                    }
                }
            }
        }
    }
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
        partial: false,
    };
    let mut statuses = Vec::new();
    let mut items = Vec::new();
    for (source, root) in roots(home) {
        let status = root_status(&root);
        statuses.push((source, status));
        if status == Status::Missing || !wanted.contains(&source) {
            continue;
        }
        items.extend(match source {
            Source::ClaudeCode => walk_claude(&root, &mut budget),
            Source::Codex => walk_codex(&root, &mut budget),
        });
    }
    // `read_dir` order is arbitrary: newest first, ties by origin then source, so the cut is stable.
    items.sort_by(|a, b| (b.modified, &a.origin, a.source).cmp(&(a.modified, &b.origin, b.source)));
    let mut partial = budget.partial;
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

/// JavaScript's `\s` and `trim()` set (not Rust's: U+FEFF is in, U+0085 is out).
fn js_ws(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}'
}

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

/// Characters a title never keeps: controls, bidi controls and zero-width ones.
fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
        || matches!(c, '\u{200B}'..='\u{200D}' | '\u{FEFF}')
}

/// The title rule: trim, first line, whitespace runs to one space, hidden characters dropped, trim,
/// the first [`TITLE_CHARS`] characters, trim the end. `None` when nothing is left.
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
    let shown: String = collapsed.chars().filter(|c| !hidden(*c)).collect();
    let title: String = shown
        .trim_matches(js_ws)
        .chars()
        .take(TITLE_CHARS)
        .collect();
    let title = title.trim_end_matches(js_ws);
    (!title.is_empty()).then(|| title.to_owned())
}

/// The title of a chat given its first bytes: the first typed user text, cleaned. A line over
/// [`LINE_MAX`] or that is not JSON is skipped; text that is not UTF-8 ends the search.
fn title_from<R: BufRead>(mut reader: R, source: Source) -> Option<String> {
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => return None,
            Ok(_) => {}
        }
        if line.len() > LINE_MAX {
            continue;
        }
        let Ok(text) = std::str::from_utf8(&line) else {
            return None;
        };
        let Ok(Value::Object(record)) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        if let Some(typed) = typed_in(&record, source) {
            return clean(&typed);
        }
    }
}

/// A chat's title from its file: opened without following a link, and it must be the file the walk saw.
/// Any failure is `None` (the row is still listed).
fn title_of(item: &Found) -> Option<String> {
    let file = open(&item.path, false).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || !same_file(item.identity, identity_of(&meta)) {
        return None;
    }
    title_from(BufReader::new(file.take(HEAD_MAX)), item.source)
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
    scanning: AtomicBool,
}

impl Registry {
    pub(crate) const fn new() -> Self {
        Self {
            table: Mutex::new(Table {
                scan: 0,
                items: Vec::new(),
            }),
            scanning: AtomicBool::new(false),
        }
    }

    /// Claims the one running scan; `None` when another is running.
    fn claim(&self) -> Option<Running<'_>> {
        // Lazy: `then_some` would build (and drop, clearing the flag) a guard that was never granted.
        (!self.scanning.swap(true, Ordering::AcqRel)).then(|| Running(&self.scanning))
    }

    /// Replaces the table whole; returns the new scan number.
    fn replace(&self, items: Vec<Found>) -> u32 {
        let mut table = self
            .table
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        table.scan = table.scan.wrapping_add(1).max(1);
        table.items.clear();
        table
            .items
            .extend(items.into_iter().zip(1u32..).map(|(item, id)| (id, item)));
        table.scan
    }
}

struct Running<'a>(&'a AtomicBool);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub(crate) static REGISTRY: Registry = Registry::new();

/// The scan the command runs: the real caps and clocks.
pub(crate) fn sources(
    home: &Path,
    wanted: &[Source],
    imported: impl FnOnce() -> BTreeSet<(Source, String)>,
) -> Reply {
    let start = Instant::now();
    run(
        &REGISTRY,
        home,
        wanted,
        Limits::DEFAULT,
        &|| start.elapsed() > SCAN_BUDGET,
        &|| start.elapsed() > SCAN_BUDGET + TITLE_BUDGET,
        imported,
    )
}

/// One `sources` request. A source may be asked for once; none at all is invalid. `walk_over` and
/// `title_over` say when the walk and the title reads are out of time; past `title_over` a row has no title.
fn run(
    registry: &Registry,
    home: &Path,
    wanted: &[Source],
    limits: Limits,
    walk_over: &dyn Fn() -> bool,
    title_over: &dyn Fn() -> bool,
    imported: impl FnOnce() -> BTreeSet<(Source, String)>,
) -> Reply {
    let distinct: BTreeSet<Source> = wanted.iter().copied().collect();
    if wanted.is_empty() || distinct.len() != wanted.len() {
        return Reply::Invalid;
    }
    let Some(_running) = registry.claim() else {
        return Reply::Busy;
    };
    let Scan {
        partial,
        statuses,
        items,
    } = scan(home, wanted, limits, walk_over);
    let titles: Vec<Option<String>> = items
        .iter()
        .map(|item| if title_over() { None } else { title_of(item) })
        .collect();
    let imported = imported();
    let rows: Vec<Row> = items
        .iter()
        .zip(titles)
        .zip(1u32..)
        .map(|((item, title), id)| Row {
            id,
            title,
            modified: item.modified,
            bytes: item.bytes,
            source: item.source,
            imported: imported.contains(&(item.source, item.origin.clone())),
        })
        .collect();
    let states = SOURCES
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
    let scan = registry.replace(items);
    Reply::Sources {
        scan,
        partial,
        sources: states,
        rows,
    }
}

#[cfg(test)]
mod tests;
