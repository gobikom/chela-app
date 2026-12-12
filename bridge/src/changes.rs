//! Which files chela changed in one task, from its own file tools (item 5, plan D1-D3).
//!
//! Only `write_file` / `edit_file` calls whose `tool_result` reports success add a path. Any other
//! tool that finishes and is not on the read-only allowlist sets `unlisted`: it may have changed
//! files without naming them (fail closed). A `policy_block` (the tool never ran) adds nothing.
//!
//! A pending call that is dropped before its result (turn end, stop, a reused id, the pending
//! cap) also sets `unlisted` unless it was read-only: the tool may have run.
//!
//! Security (plan D2): paths are handled as text only. Nothing here opens, stats, resolves or
//! follows a user path, so this module never calls the filesystem (a test checks the source). Any
//! `..` component makes a path unshown: text cannot tell where `..` after a symlink leads. A
//! symlink inside the folder shows under its in-folder name; chela's own confinement stops a write
//! through it from leaving the folder. A path outside the work folder and a name that cannot be
//! shown safely are only counted; neither is stored. No path is ever logged (#21).
use crate::protocol::UiEvent;
use std::{
    borrow::Cow,
    collections::{HashSet, VecDeque},
    path::{Component, Path, PathBuf},
};

/// Longest accepted `path` in a file tool's input (bytes); a longer one is counted as unshown.
pub const MAX_INPUT_PATH: usize = 1024;
/// Longest relative path shown (characters); a longer one is counted as unshown.
pub const MAX_SHOWN_CHARS: usize = 300;
/// Most paths kept per task; older ones are dropped and counted in `more`.
pub const MAX_FILES: usize = 200;
/// Most tool calls awaiting their result. Evicting one sets `unlisted` (unless read-only), and its
/// result then reads as an unknown tool: the bound only makes the list more cautious.
const MAX_PENDING: usize = 256;
/// Longest tracked tool-call id (bytes). A longer id is not tracked, so its result reads as an
/// unknown tool and sets `unlisted` (fail closed).
pub const MAX_CALL_ID: usize = 256;
/// The prefix chela's own tools carry in bridge mode (chela-providers `agent_sdk.rs`,
/// chela-kernel `conversation.rs`: `mcp__chela__report_phase`). Only an allowlisted name behind
/// it is read-only; every other `mcp__*` tool is not.
const CHELA_MCP_PREFIX: &str = "mcp__chela__";

/// chela's file tools that name the one file they change (chela-tools `is_write_tool`).
pub const WRITE_TOOLS: [&str; 2] = ["write_file", "edit_file"];

/// Tools known not to change files. Every other tool that finishes sets `unlisted`.
///
/// Source: chela `crates/chela-tools/src/lib.rs` tool specs (and `x_search.rs`, `skill`,
/// `wake_after`) at chela 88d87654, checked against each tool's implementation. Deliberately NOT
/// here, so they count as tools that may change files:
/// - `content_store` reads a file into chela's store (WorkspaceWrite; writes outside the folder).
/// - `monitor_start` starts a long-running command (DangerFullAccess), like `bash`.
/// - `await_reply` writes a `.consumed` marker into a model-chosen directory (`await_reply.rs`).
/// - `ping_reply` writes `reply.md` (WorkspaceWrite).
/// - `agent_send`, `agent` (sub-agents), `monitor_stop`, `bash` and every unknown tool.
pub const READ_ONLY_TOOLS: [&str; 15] = [
    "read_file",
    "read_files",
    "grep_search",
    "glob_search",
    "web_search",
    "x_search",
    "http_fetch",
    "content_peek",
    "content_load",
    "report_phase",
    "skill",
    "monitor_check",
    "agent_list",
    "agent_status",
    "wake_after",
];

/// Whether `name` is a read-only tool, bare or as `mcp__chela__<name>`.
fn read_only(name: &str) -> bool {
    let bare = name.strip_prefix(CHELA_MCP_PREFIX).unwrap_or(name);
    READ_ONLY_TOOLS.contains(&bare)
}

/// The per-task snapshot the UI receives as `changed_files` (whole-state replace).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChangedFiles {
    /// Paths relative to the work folder, `/`-separated, most recent first, at most [`MAX_FILES`].
    pub files: Vec<String>,
    /// Changes to files that no longer fit in `files` (a path changed again after it was dropped
    /// counts again).
    pub more: u32,
    /// Successful file-tool changes outside the work folder (not shown).
    pub outside: u32,
    /// Successful file-tool changes whose name cannot be shown safely (not shown).
    pub unshown: u32,
    /// chela ran a tool that may change files without naming them.
    pub unlisted: bool,
}

impl ChangedFiles {
    pub fn event(&self) -> UiEvent {
        UiEvent::ChangedFiles {
            files: self.files.clone(),
            more: self.more,
            outside: self.outside,
            unshown: self.unshown,
            unlisted: self.unlisted,
        }
    }
}

/// How one file-tool path reads, decided from its text alone.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Classified {
    /// Inside the work folder: the relative display path.
    Shown(String),
    /// Outside the work folder (an absolute path elsewhere, a trusted root, or `..` above it).
    Outside,
    /// Missing, too long, invalid input, or a name a user could be misled by.
    Unshown,
}

#[derive(serde::Deserialize)]
struct FileArgs<'a> {
    #[serde(borrow, default)]
    path: Option<Cow<'a, str>>,
}

/// Classify a file tool's raw `input` (a JSON string) against the canonical work folder.
/// `root: None` (no known folder): an absolute path is outside, a relative one is read against
/// a virtual `/`. Text only: never touches the disk.
pub fn classify(root: Option<&Path>, input: &str) -> Classified {
    classify_keyed(root, input).0
}

/// [`classify`], plus (for a name that cannot be shown) a hash of the name, so the same unsafe
/// name is counted once however many rows name it. The name itself is never kept.
fn classify_keyed(root: Option<&Path>, input: &str) -> (Classified, Option<u64>) {
    // chela sends an object; serde would also read a struct from an array, so refuse that first.
    if !input.trim_start().starts_with('{') {
        return (Classified::Unshown, None);
    }
    let Ok(FileArgs { path: Some(raw) }) = serde_json::from_str::<FileArgs>(input) else {
        return (Classified::Unshown, None);
    };
    if raw.is_empty() || raw.len() > MAX_INPUT_PATH {
        return (Classified::Unshown, None);
    }
    // Windows (rule v2 item 7): a `:` anywhere but a leading `C:\` drive is an alternate data
    // stream (`a.txt:s`) or a drive-relative path (`a:b`). Checked on the raw text, before
    // `Path` reads `a:` as a drive prefix and the name comes out Outside instead.
    if cfg!(windows) && stream_colon(&raw) {
        return (Classified::Unshown, None);
    }
    let path = Path::new(raw.as_ref());
    if path.components().any(|c| c == Component::ParentDir) {
        return (Classified::Unshown, None); // text alone cannot tell where `..` leads past a symlink
    }
    let plain = root.map(strip_verbatim);
    let base = plain.as_deref().unwrap_or(Path::new("/"));
    let joined = if path.is_absolute() {
        if root.is_none() {
            return (Classified::Outside, None);
        }
        path.to_path_buf()
    } else {
        base.join(path)
    };
    let normal = normalize(&joined);
    let Ok(rel) = normal.strip_prefix(base) else {
        return (Classified::Outside, None);
    };
    let parts: Vec<_> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect();
    if parts.is_empty() {
        return (Classified::Unshown, None); // the work folder itself is not a file
    }
    let shown = parts.join("/");
    if unsafe_name(&parts) || shown.chars().count() > MAX_SHOWN_CHARS {
        let key = Some(name_key(&shown));
        return (Classified::Unshown, key);
    }
    (Classified::Shown(shown), None)
}

/// Whether a name cannot be drawn so that it reads as exactly itself: any part fails the shared
/// name rule ([`crate::name_chars::unsafe_part`], #247), or on Windows is a Win32 alias.
fn unsafe_name<S: AsRef<str>>(parts: &[S]) -> bool {
    parts
        .iter()
        .map(AsRef::as_ref)
        .any(|part| crate::name_chars::unsafe_part(part) || (cfg!(windows) && win32_alias(part)))
}

/// Rule v2 item 7: a `:` in the raw path text other than the drive of a rooted `C:\` or `C:/`
/// path. Text only, so it is tested on every platform; applied on Windows only.
fn stream_colon(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    let rest = if drive { &raw[3..] } else { raw };
    rest.contains(':')
}

/// Devices Win32 opens whatever the folder, with or without an extension, in any case.
const WIN32_DEVICES: [&str; 32] = [
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "CONIN$",
    "CONOUT$",
    "COM0",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "COM\u{B9}",
    "COM\u{B2}",
    "COM\u{B3}",
    "LPT0",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
    "LPT\u{B9}",
    "LPT\u{B2}",
    "LPT\u{B3}",
];

/// Rule v2 item 8: a part Win32 reads as another name. A trailing `.` or space is dropped
/// (`a.txt.` is `a.txt`); a reserved device name (`CON`, `nul.txt`, `Com1.log`) opens the device;
/// `~` and a digit may be an 8.3 short-name alias of another file (`PROGRA~1`). Text only, so it
/// is tested on every platform; applied on Windows only.
fn win32_alias(part: &str) -> bool {
    let base = part.split('.').next().unwrap_or(part).trim_end_matches(' ');
    part.ends_with('.')
        || part.ends_with(' ')
        || WIN32_DEVICES
            .iter()
            .any(|device| device.eq_ignore_ascii_case(base))
        || part
            .as_bytes()
            .windows(2)
            .any(|pair| pair[0] == b'~' && pair[1].is_ascii_digit())
}

/// The work folder without a Windows verbatim prefix: `\\?\C:\work` reads as `C:\work`, and
/// `\\?\UNC\srv\share` as `\\srv\share` (#211). The folder check's canonical root is verbatim on
/// Windows, but chela names files in the plain form, and a verbatim base only works by an
/// undocumented quirk of `PathBuf::push`. A root with a part ending in `.` or a space keeps its
/// verbatim form (rule v2 item 9): Win32 would trim it once the prefix is gone and name another
/// folder. Any other root (every macOS and Linux root starts with `/`) is returned unchanged.
/// Text only, so it is tested on every platform.
fn strip_verbatim(root: &Path) -> Cow<'_, Path> {
    let Some(text) = root.to_str() else {
        return Cow::Borrowed(root);
    };
    match verbatim_plain(text) {
        Some(plain) => Cow::Owned(PathBuf::from(plain)),
        None => Cow::Borrowed(root),
    }
}

/// The plain form of a verbatim disk (`\\?\C:\...`) or UNC (`\\?\UNC\...`) path; `None` for any
/// other text, including other verbatim forms (`\\?\Volume{...}`), which are kept as they are.
fn verbatim_plain(text: &str) -> Option<String> {
    let rest = text.strip_prefix(r"\\?\")?;
    if rest
        .split('\\')
        .any(|part| part.ends_with('.') || part.ends_with(' '))
    {
        return None;
    }
    if let Some(unc) = rest.strip_prefix(r"UNC\") {
        return (!unc.is_empty()).then(|| format!(r"\\{unc}"));
    }
    let bytes = rest.as_bytes();
    let disk = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    let rooted = bytes.get(2) == Some(&b'\\');
    (disk && rooted).then(|| rest.to_owned())
}

/// Lexical normalization: drops `.` components. `..` never reaches here ([`classify`] refuses
/// it); the root's own components are canonical.
fn normalize(path: &Path) -> PathBuf {
    path.components()
        .filter(|c| *c != Component::CurDir)
        .collect()
}

/// What a started tool call will mean once its result arrives.
#[derive(Debug)]
enum Call {
    /// The classified path, and for an unsafe name the hash of it ([`name_key`]).
    Write(Classified, Option<u64>),
    ReadOnly,
    Other,
}

/// The per-task change tracker: pending calls by id, and the published snapshot.
#[derive(Debug, Default)]
pub struct ChangeSet {
    root: Option<PathBuf>,
    pending: VecDeque<(String, Call)>,
    /// Calls a `policy_block` settled this turn: chela still sends their (error) result, which
    /// must not read as an unknown tool. At most [`MAX_PENDING`]; cleared at turn end.
    blocked: VecDeque<String>,
    snapshot: ChangedFiles,
    /// Hashes of the paths evicted into `more`, so a path counted once is never counted again
    /// (a tool row and the folder comparison name the same file). At most [`MAX_EVICTED`]; past
    /// that an evicted path is only counted, and may be counted again if it comes back.
    evicted: HashSet<u64>,
    /// Folded hashes of the rows in `snapshot.files` (at most [`MAX_FILES`]), so a name that is
    /// already listed, as written or as a case alias, is found in O(1) without folding the rows.
    listed: HashSet<u64>,
    /// The same hashes in row order (parallel to `snapshot.files`), so an evicted row is not
    /// folded again.
    row_keys: VecDeque<u64>,
    /// Hashes of the names counted in `unshown`, so one unsafe name is counted once across tool
    /// rows and folder rows. Never the name. At most [`MAX_EVICTED`]; past that a name is only
    /// counted.
    unshown_seen: HashSet<u64>,
}

/// Bound on the evicted-path memory: 8 bytes each, so at most about 160 KiB per task.
const MAX_EVICTED: usize = 20_000;

/// A name as the platform's file system compares it. macOS (case-insensitive APFS): `Notes.txt`
/// and `notes.txt` are one file, so NFC and simple case folding. Elsewhere the folder is not
/// compared and names are exact.
#[cfg(target_os = "macos")]
fn fold(name: &str) -> Cow<'_, str> {
    use unicode_normalization::UnicodeNormalization;
    if name.is_ascii() {
        // NFC changes nothing in ASCII: skip the normalizer (slow in a debug build).
        return Cow::Owned(name.to_ascii_lowercase());
    }
    Cow::Owned(name.nfc().collect::<String>().to_lowercase())
}

#[cfg(not(target_os = "macos"))]
fn fold(name: &str) -> Cow<'_, str> {
    Cow::Borrowed(name)
}

fn path_key(path: &str) -> u64 {
    use std::hash::BuildHasher;
    // One random state per process: the key never leaves memory.
    static STATE: std::sync::OnceLock<std::collections::hash_map::RandomState> =
        std::sync::OnceLock::new();
    STATE.get_or_init(Default::default).hash_one(&*fold(path))
}

/// The key of an unshown name: the same hash as a path, kept in its own set.
fn name_key(name: &str) -> u64 {
    path_key(name)
}

impl ChangeSet {
    /// `root` is the canonical work folder (text only; never read).
    pub fn new(root: Option<PathBuf>) -> Self {
        Self {
            root,
            ..Self::default()
        }
    }

    pub fn snapshot(&self) -> &ChangedFiles {
        &self.snapshot
    }

    /// One path from the folder comparison, as names relative to the work folder (#215). It
    /// goes through the same name rule and length cap as a file-tool path (it only adds a row, it never touches `unlisted`); one that fails is
    /// only counted in `unshown`, never stored. Text only, like the rest of this module.
    pub fn add_relative(&mut self, parts: &[String]) {
        if parts.is_empty() {
            return;
        }
        let shown = parts.join("/");
        if unsafe_name(parts) || shown.chars().count() > MAX_SHOWN_CHARS {
            self.add_keyed(Classified::Unshown, Some(name_key(&shown)));
            return;
        }
        // Already counted: an evicted path is in `more` (a case alias of it too: `path_key`
        // folds). A listed name or its alias only moves to the front, in `add_shown`.
        let key = path_key(&shown);
        if self.evicted.contains(&key) {
            return;
        }
        self.add_shown(shown, key);
    }

    /// A `tool_call`: classify now, so the raw input is never kept. An id over [`MAX_CALL_ID`]
    /// is not tracked (its result then reads as an unknown tool).
    pub fn on_call(&mut self, id: &str, name: &str, input: &str) {
        if id.len() > MAX_CALL_ID {
            return;
        }
        let call = if WRITE_TOOLS.contains(&name) {
            {
                let (classified, key) = classify_keyed(self.root.as_deref(), input);
                Call::Write(classified, key)
            }
        } else if read_only(name) {
            Call::ReadOnly
        } else {
            Call::Other
        };
        if let Some(replaced) = self.take(id) {
            self.dropped(&replaced); // a reused id: the earlier call's outcome is unknown
        }
        if self.pending.len() >= MAX_PENDING
            && let Some((_, evicted)) = self.pending.pop_front()
        {
            self.dropped(&evicted);
        }
        self.pending.push_back((id.to_owned(), call));
    }

    /// A `tool_result` with chela's `is_error` as sent (`None`: missing or not a boolean). A
    /// write is listed only for an explicit `is_error: false`; an unreadable flag on a write may
    /// hide a change, so it sets `unlisted`. A result for a call this tracker does not know is an
    /// unknown tool; the result of a blocked call is ignored.
    pub fn on_result(&mut self, id: &str, is_error: Option<bool>) {
        if let Some(at) = self.blocked.iter().position(|b| b == id) {
            self.blocked.remove(at);
            return;
        }
        match (self.take(id), is_error) {
            (Some(Call::Write(classified, key)), Some(false)) => self.add_keyed(classified, key),
            (Some(Call::Write(..)), Some(true)) | (Some(Call::ReadOnly), _) => {}
            (Some(Call::Write(..) | Call::Other), _) | (None, _) => self.snapshot.unlisted = true,
        }
    }

    /// A `policy_block`: the tool never ran, so it changes nothing, and its later result is
    /// ignored.
    pub fn on_blocked(&mut self, id: &str) {
        if self.take(id).is_some() {
            if self.blocked.len() >= MAX_PENDING {
                self.blocked.pop_front();
            }
            self.blocked.push_back(id.to_owned());
        }
    }

    /// The turn (or chela) ended: calls still awaiting a result are dropped, which sets
    /// `unlisted` unless they were read-only. A late result then reads as an unknown tool.
    pub fn end_turn(&mut self) {
        self.blocked.clear();
        for (_, call) in std::mem::take(&mut self.pending) {
            self.dropped(&call);
        }
    }

    /// A call that will never be settled may still have run: unless it was read-only, the list
    /// can no longer claim to be complete.
    fn dropped(&mut self, call: &Call) {
        if !matches!(call, Call::ReadOnly) {
            self.snapshot.unlisted = true;
        }
    }

    fn take(&mut self, id: &str) -> Option<Call> {
        let at = self.pending.iter().position(|(pending, _)| pending == id)?;
        self.pending.remove(at).map(|(_, call)| call)
    }

    /// `add`, counting an unsafe name (`key`) only the first time it is seen.
    fn add_keyed(&mut self, classified: Classified, key: Option<u64>) {
        if let (Classified::Unshown, Some(key)) = (&classified, key) {
            if self.unshown_seen.contains(&key) {
                return;
            }
            if self.unshown_seen.len() < MAX_EVICTED {
                self.unshown_seen.insert(key);
            }
        }
        self.add(classified);
    }

    fn add(&mut self, classified: Classified) {
        let snap = &mut self.snapshot;
        match classified {
            Classified::Outside => snap.outside = snap.outside.saturating_add(1),
            Classified::Unshown => snap.unshown = snap.unshown.saturating_add(1),
            Classified::Shown(path) => {
                let key = path_key(&path);
                self.add_shown(path, key);
            }
        }
    }

    /// List `path` (folded hash `key`) at the front. A listed row with the same folded name is
    /// the same file: that row keeps its spelling, moves to the front and counts nothing. Folding happens once
    /// per name; the rows are only walked when the name is already listed.
    fn add_shown(&mut self, path: String, key: u64) {
        let snap = &mut self.snapshot;
        let mut path = path;
        if self.listed.contains(&key) {
            let folded = fold(&path);
            if let Some(at) = snap
                .files
                .iter()
                .position(|f| *f == path || fold(f) == folded)
            {
                path = snap.files.remove(at);
                self.row_keys.remove(at);
            }
        } else if self.evicted.remove(&key) {
            // Listed again: it stops being part of `more`.
            snap.more = snap.more.saturating_sub(1);
        }
        self.listed.insert(key);
        snap.files.insert(0, path);
        self.row_keys.push_front(key);
        if snap.files.len() > MAX_FILES
            && snap.files.pop().is_some()
            && let Some(old_key) = self.row_keys.pop_back()
        {
            self.listed.remove(&old_key);
            snap.more = snap.more.saturating_add(1);
            if self.evicted.len() < MAX_EVICTED {
                self.evicted.insert(old_key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ROOT: &str = "/work";

    fn input(path: &str) -> String {
        json!({"path": path, "content": "x"}).to_string()
    }

    fn at_root(path: &str) -> Classified {
        classify(Some(Path::new(ROOT)), &input(path))
    }

    fn shown(path: &str) -> Classified {
        Classified::Shown(path.into())
    }

    /// The UI draws only what this verdict lets through and keeps no name rule of its own, so the
    /// platform-dependent cases live here: a backslash is an ordinary character on Unix (and the
    /// look-alike letter beside it hides the name) but a separator on Windows.
    #[test]
    fn backslash_names_follow_this_platforms_verdict() {
        if cfg!(unix) {
            assert_eq!(at_root("file\\ノート.txt"), Classified::Unshown);
            assert_eq!(at_root("dir\\NUL.txt"), shown("dir\\NUL.txt"));
        } else {
            assert_ne!(at_root("file\\ノート.txt"), shown("file\\ノート.txt"));
            assert_eq!(at_root("dir\\NUL.txt"), Classified::Unshown);
            assert_eq!(at_root("dir\\file.\\next"), Classified::Unshown);
        }
        assert_eq!(
            at_root(&"a".repeat(MAX_SHOWN_CHARS)),
            shown(&"a".repeat(MAX_SHOWN_CHARS))
        );
        assert_eq!(
            at_root(&"a".repeat(MAX_SHOWN_CHARS + 1)),
            Classified::Unshown
        );
    }

    #[test]
    fn path_table() {
        let long = "a".repeat(MAX_SHOWN_CHARS + 1);
        let fits = "a".repeat(MAX_SHOWN_CHARS);
        let cases: Vec<(&str, Classified)> = vec![
            ("a.txt", shown("a.txt")),
            // Any `..` is unshown, even one that stays inside or climbs out (GG decision, I1).
            ("./a/../b.txt", Classified::Unshown),
            ("/work/x/y.md", shown("x/y.md")),
            ("/work/./x//y.md", shown("x/y.md")),
            ("notes/../notes/todo.md", Classified::Unshown),
            ("../work/a.txt", Classified::Unshown),
            ("../escape", Classified::Unshown),
            ("/etc/passwd", Classified::Outside),
            ("/work-other/x", Classified::Outside),
            ("/work/../x", Classified::Unshown),
            ("/../../..", Classified::Unshown),
            ("a/../../../../x", Classified::Unshown),
            ("/work/a/..", Classified::Unshown),
            ("a..b/..c", shown("a..b/..c")),
            ("/WORK/a.txt", Classified::Outside),
            ("a\u{202e}txt.exe", Classified::Unshown),
            ("a\u{200b}.txt", Classified::Unshown),
            ("a\nb.txt", Classified::Unshown),
            ("a\u{0}b", Classified::Unshown),
            // Slash look-alikes (S1): `etc∕passwd` must not pass for `etc/passwd`.
            ("etc\u{2215}passwd", Classified::Unshown),
            ("a\u{2044}b", Classified::Unshown),
            ("a\u{FF0F}b", Classified::Unshown),
            ("a\u{29F8}b", Classified::Unshown),
            (long.as_str(), Classified::Unshown),
            (fits.as_str(), shown(&fits)),
            ("", Classified::Unshown),
            (".", Classified::Unshown),
            ("/work", Classified::Unshown),
            ("/work/", Classified::Unshown),
            ("a/..", Classified::Unshown),
        ];
        for (path, want) in cases {
            assert_eq!(at_root(path), want, "{path:?}");
        }
    }

    /// #247: the shared case table (testdata/name-cases.json), which the UI's `unsafeName()`
    /// test reads too. At least one case per rule v2 item 1-6, plus ordinary names.
    #[test]
    fn shared_name_cases() {
        #[derive(serde::Deserialize)]
        struct Case {
            name: String,
            shown: bool,
            rule: String,
        }
        #[derive(serde::Deserialize)]
        struct Cases {
            cases: Vec<Case>,
        }
        let Cases { cases } =
            serde_json::from_str(include_str!("../../testdata/name-cases.json")).unwrap();
        let mut rules = std::collections::BTreeSet::new();
        for case in &cases {
            let want = if case.shown {
                shown(&case.name)
            } else {
                Classified::Unshown
            };
            assert_eq!(at_root(&case.name), want, "{} {:?}", case.rule, case.name);
            rules.insert(case.rule.as_str());
        }
        for rule in [
            "ok",
            "1-allowed",
            "2-invisible",
            "3-spaces",
            "4-mark-policy",
            "5-lookalike",
            "6-nfc",
        ] {
            assert!(rules.contains(rule), "no case for {rule}");
        }
    }

    /// #211: the verbatim strip is text only, so it runs on every platform.
    #[test]
    fn verbatim_prefix_is_stripped_from_the_root_only() {
        for (root, want) in [
            (r"\\?\C:\work", Some(r"C:\work")),
            (r"\\?\c:\", Some(r"c:\")),
            (r"\\?\D:\a b\ไฟล์", Some(r"D:\a b\ไฟล์")),
            // Rule v2 item 9: Win32 would trim a trailing dot or space once the prefix is gone.
            (r"\\?\C:\work.", None),
            (r"\\?\C:\work \a", None),
            (r"\\?\C:\a.\b", None),
            (r"\\?\UNC\srv\share.\w", None),
            (r"\\?\UNC\srv\share\work", Some(r"\\srv\share\work")),
            (r"\\?\UNC\", None),
            (r"\\?\C:", None),
            (r"\\?\C:work", None),
            (r"\\?\Volume{1234}\work", None),
            // Other verbatim forms are left unchanged: GLOBALROOT and a lowercase `unc`.
            (r"\\?\GLOBALROOT\Device\HarddiskVolume1\work", None),
            (r"\\?\unc\srv\share\work", None),
            (r"\\?\", None),
            (r"C:\work", None),
            (r"\\srv\share", None),
            (r"\\.\C:\work", None),
            ("/work", None),
            ("/Users/me/\\\\?\\C:\\x", None),
        ] {
            assert_eq!(verbatim_plain(root).as_deref(), want, "{root:?}");
            let path = Path::new(root);
            let stripped = strip_verbatim(path);
            assert_eq!(stripped.as_ref(), want.map_or(path, Path::new), "{root:?}");
        }
    }

    /// Rule v2 item 7, text only: every `:` but the drive of a rooted path.
    #[test]
    fn stream_colon_table() {
        for (raw, want) in [
            ("a.txt", false),
            (r"C:\work\a.txt", false),
            ("C:/work/a.txt", false),
            ("z:/a", false),
            ("a.txt:stream", true),
            ("a:b", true),
            ("C:foo", true),
            (r"dir\a.txt:s:$DATA", true),
            (r"C:\work\a.txt:s", true),
            (r"\\?\C:\work\a", true),
            ("C:", true),
            ("1:/a", true),
            ("", false),
        ] {
            assert_eq!(stream_colon(raw), want, "{raw:?}");
        }
    }

    /// Rule v2 item 8, text only: names Win32 reads as another file or a device.
    #[test]
    fn win32_alias_table() {
        for (part, want) in [
            ("a.txt", false),
            ("console.txt", false),
            ("COM10", false),
            ("LPT", false),
            ("nul-file", false),
            ("my~file", false),
            ("a~b1", false),
            ("a.txt.", true),
            ("a.", true),
            ("...", true),
            ("a.txt ", true),
            ("CON", true),
            ("con", true),
            ("Nul.txt", true),
            ("aux.tar.gz", true),
            ("PRN", true),
            ("COM1", true),
            ("com9.log", true),
            ("COM0", true),
            ("LPT1", true),
            ("lpt9.txt", true),
            ("COM\u{B9}", true),
            ("CONIN$", true),
            ("conout$.x", true),
            ("NUL .txt", true),
            ("PROGRA~1", true),
            ("REPORT~12.DOC", true),
            ("a~0.txt", true),
        ] {
            assert_eq!(win32_alias(part), want, "{part:?}");
        }
    }

    /// #211: a canonical Windows root is verbatim. Every input from the issue, against both the
    /// verbatim root and the plain one: none may read as a wrong Shown.
    #[cfg(windows)]
    #[test]
    fn windows_verbatim_root_table() {
        let cases: Vec<(&str, Classified)> = vec![
            (r"../x", Classified::Unshown),
            (r"a/../../x", Classified::Unshown),
            (r"..\x", Classified::Unshown),
            (r"\Users\x", Classified::Outside),
            (r"/Users/x", Classified::Outside),
            // Item 7: a `:` other than a rooted drive is unshown, before `a:` reads as a drive.
            (r"C:foo", Classified::Unshown),
            (r"a:b", Classified::Unshown),
            (r"a.txt:stream", Classified::Unshown),
            (r"dir\a.txt:stream:$DATA", Classified::Unshown),
            (r"\\?\C:\work\a", Classified::Unshown),
            (r"C:/work/a", shown("a")),
            (r"C:\work\a", shown("a")),
            (r"C:\work-other\a", Classified::Outside),
            (r"D:\work\a", Classified::Outside),
            (r"C:\work", Classified::Unshown),
            (r"\\srv\share\x", Classified::Outside),
            (r"\\?\UNC\srv\share\x", Classified::Outside),
            // Item 8: Win32 aliases.
            (r"a.txt.", Classified::Unshown),
            (r"dir.\a.txt", Classified::Unshown),
            (r"CON", Classified::Unshown),
            (r"sub\nul.txt", Classified::Unshown),
            (r"Com1.log", Classified::Unshown),
            (r"PROGRA~1\a.txt", Classified::Unshown),
            // Mixed separators.
            (r"sub/dir\file.txt", shown("sub/dir/file.txt")),
            (r"C:\work/sub\a.txt", shown("sub/a.txt")),
            (r".\sub\\a.txt", shown("sub/a.txt")),
            (r"a.txt", shown("a.txt")),
        ];
        for root in [r"\\?\C:\work", r"C:\work"] {
            for (path, want) in &cases {
                assert_eq!(
                    classify(Some(Path::new(root)), &input(path)),
                    *want,
                    "{root:?} {path:?}"
                );
            }
        }
        // A verbatim UNC root reads as its plain `\\srv\share` form.
        let unc = Some(Path::new(r"\\?\UNC\srv\share\work"));
        assert_eq!(classify(unc, &input(r"\\srv\share\work\a")), shown("a"));
        assert_eq!(classify(unc, &input("a")), shown("a"));
        assert_eq!(classify(unc, &input(r"\\srv\other\a")), Classified::Outside);
        assert_eq!(classify(unc, &input("../a")), Classified::Unshown);
        // Item 9: a root whose part ends in a dot stays verbatim, and still classifies.
        let dotted = Some(Path::new(r"\\?\C:\work."));
        assert_eq!(classify(dotted, &input("a.txt")), shown("a.txt"));
        assert_eq!(
            classify(dotted, &input(r"C:\work\a.txt")),
            Classified::Outside
        );
    }

    #[test]
    fn unreadable_input_is_unshown() {
        let root = Some(Path::new(ROOT));
        let over = "a/".repeat(MAX_INPUT_PATH / 2 + 1);
        for raw in [
            "".to_owned(),
            "not json".to_owned(),
            "{}".to_owned(),
            r#"{"path":null}"#.to_owned(),
            r#"{"path":3}"#.to_owned(),
            r#"{"path":["a"]}"#.to_owned(),
            "[]".to_owned(),
            r#""a.txt""#.to_owned(),
            r#"["a.txt"]"#.to_owned(),
            r#"{"path":"a.txt","path":"b.txt"}"#.to_owned(),
            input(&over),
        ] {
            assert_eq!(classify(root, &raw), Classified::Unshown, "{raw:?}");
        }
        // Escaped JSON still reads as text; other fields are ignored.
        assert_eq!(
            classify(
                root,
                r#"{"old_string":"x","path":"a\/b.txt","new_string":"y"}"#
            ),
            shown("a/b.txt")
        );
    }

    #[test]
    fn without_a_root_absolute_is_outside_and_relative_is_kept() {
        // Windows reads `/work/a.txt` as drive-relative, not absolute: use a drive there.
        let absolute = if cfg!(windows) {
            r"C:\work\a.txt"
        } else {
            "/work/a.txt"
        };
        assert_eq!(classify(None, &input(absolute)), Classified::Outside);
        assert_eq!(classify(None, &input("a/./b.txt")), shown("a/b.txt"));
        assert_eq!(classify(None, &input("../a.txt")), Classified::Unshown);
    }

    fn set() -> ChangeSet {
        ChangeSet::new(Some(ROOT.into()))
    }

    fn write(set: &mut ChangeSet, id: &str, path: &str, ok: bool) {
        set.on_call(id, "write_file", &input(path));
        set.on_result(id, Some(!ok));
    }

    #[test]
    fn dedupe_keeps_most_recent_first() {
        let mut s = set();
        write(&mut s, "1", "a.txt", true);
        write(&mut s, "2", "b.txt", true);
        write(&mut s, "3", "./a.txt", true);
        assert_eq!(s.snapshot().files, ["a.txt", "b.txt"]);
        assert_eq!(s.snapshot().more, 0);
    }

    #[test]
    fn cap_drops_the_oldest_and_counts_more() {
        let mut s = set();
        for n in 0..MAX_FILES + 5 {
            write(&mut s, &n.to_string(), &format!("f{n}.txt"), true);
        }
        let snap = s.snapshot();
        assert_eq!(snap.files.len(), MAX_FILES);
        assert_eq!(snap.more, 5);
        assert_eq!(snap.files[0], format!("f{}.txt", MAX_FILES + 4));
        assert_eq!(snap.files[MAX_FILES - 1], "f5.txt");
        // A listed path changed again moves to the front and counts nothing.
        write(&mut s, "x", "f5.txt", true);
        assert_eq!(s.snapshot().files[0], "f5.txt");
        assert_eq!(s.snapshot().more, 5);
    }

    #[test]
    fn only_successful_write_tools_add_paths() {
        let mut s = set();
        write(&mut s, "1", "err.txt", false);
        s.on_call("2", "edit_file", &input("blocked.txt"));
        s.on_blocked("2");
        s.on_result("2", Some(false)); // the blocked call's paired result is ignored
        assert!(s.snapshot().files.is_empty());
        assert!(!s.snapshot().unlisted, "a blocked call never ran");
        s.on_result("never-called", Some(false));
        assert!(s.snapshot().unlisted, "unknown result id fails closed");
        let mut s = set();
        s.on_call("1", "edit_file", &input("e.md"));
        s.on_result("1", Some(false));
        write(&mut s, "2", "/etc/hosts", true);
        write(&mut s, "3", "x\u{202e}y", true);
        write(&mut s, "4", "/etc/hosts", false);
        assert_eq!(
            *s.snapshot(),
            ChangedFiles {
                files: vec!["e.md".into()],
                more: 0,
                outside: 1,
                unshown: 1,
                unlisted: false,
            }
        );
    }

    #[test]
    fn allowlist_and_unlisted() {
        for tool in READ_ONLY_TOOLS {
            for ok in [true, false] {
                let mut s = set();
                s.on_call("1", tool, "{}");
                s.on_result("1", Some(!ok));
                assert!(!s.snapshot().unlisted, "{tool}");
            }
        }
        for tool in [
            "bash",
            "monitor_start",
            "agent",
            "mcp__x__y",
            "future_tool",
            "",
        ] {
            for ok in [true, false] {
                let mut s = set();
                s.on_call("1", tool, "{}");
                assert!(!s.snapshot().unlisted, "{tool}: not before it finishes");
                s.on_result("1", Some(!ok));
                assert!(s.snapshot().unlisted, "{tool} ok={ok}");
            }
        }
        // A blocked tool never ran.
        let mut s = set();
        s.on_call("1", "bash", "{}");
        s.on_blocked("1");
        assert!(!s.snapshot().unlisted);
    }

    #[test]
    fn interleaved_ids_and_turn_end() {
        let mut s = set();
        s.on_call("a", "write_file", &input("a.txt"));
        s.on_call("b", "read_file", &input("secret.txt"));
        s.on_call("c", "edit_file", &input("c.txt"));
        s.on_result("c", Some(false));
        s.on_result("b", Some(false));
        s.on_result("a", Some(false));
        assert_eq!(s.snapshot().files, ["a.txt", "c.txt"]);
        s.on_call("d", "write_file", &input("d.txt"));
        s.end_turn();
        s.on_result("d", Some(false));
        assert_eq!(s.snapshot().files, ["a.txt", "c.txt"]);
        assert!(s.snapshot().unlisted, "a result after the turn is unknown");
    }

    #[test]
    fn pending_is_bounded_and_eviction_fails_closed() {
        let mut s = set();
        for n in 0..MAX_PENDING {
            s.on_call(&n.to_string(), "write_file", &input("a.txt"));
        }
        assert!(!s.snapshot().unlisted);
        s.on_call(&MAX_PENDING.to_string(), "write_file", &input("a.txt"));
        assert_eq!(s.pending.len(), MAX_PENDING);
        assert!(s.snapshot().unlisted, "evicting a write sets unlisted");
        s.on_result("0", Some(false));
        assert!(s.snapshot().files.is_empty());
        s.on_result(&MAX_PENDING.to_string(), Some(false));
        assert_eq!(s.snapshot().files, ["a.txt"]);
    }

    #[test]
    fn dropped_calls_set_unlisted_unless_read_only() {
        // An interrupted bash: no result before the turn ended.
        let mut s = set();
        s.on_call("1", "bash", "{}");
        s.end_turn();
        assert!(s.snapshot().unlisted, "interrupted bash");
        // An interrupted write.
        let mut s = set();
        s.on_call("1", "write_file", &input("a.txt"));
        s.end_turn();
        assert!(s.snapshot().files.is_empty());
        assert!(s.snapshot().unlisted, "interrupted write");
        // Interrupted reads change nothing.
        let mut s = set();
        s.on_call("1", "read_file", &input("a.txt"));
        s.on_call("2", "mcp__chela__report_phase", "{}");
        s.end_turn();
        assert!(!s.snapshot().unlisted);
        // A reused id replaces a write or other call (its outcome is unknown), not a read.
        let mut s = set();
        s.on_call("1", "read_file", "{}");
        s.on_call("1", "read_file", "{}");
        assert!(!s.snapshot().unlisted);
        s.on_call("1", "edit_file", &input("a.txt"));
        s.on_call("1", "read_file", "{}");
        assert!(s.snapshot().unlisted, "replaced write");
        // Evicting a read changes nothing.
        let mut s = set();
        for n in 0..=MAX_PENDING {
            s.on_call(&n.to_string(), "glob_search", "{}");
        }
        assert!(!s.snapshot().unlisted);
    }

    #[test]
    fn a_long_call_id_is_not_tracked_and_fails_closed() {
        let fits = "i".repeat(MAX_CALL_ID);
        let mut s = set();
        write(&mut s, &fits, "a.txt", true);
        assert_eq!(s.snapshot().files, ["a.txt"]);
        assert!(!s.snapshot().unlisted);
        let long = "i".repeat(MAX_CALL_ID + 1);
        for tool in ["write_file", "read_file", "bash"] {
            let mut s = set();
            s.on_call(&long, tool, &input("b.txt"));
            assert!(s.pending.is_empty(), "{tool}: never kept");
            s.on_result(&long, Some(false));
            assert!(s.snapshot().files.is_empty(), "{tool}");
            assert!(
                s.snapshot().unlisted,
                "{tool}: its result is an unknown tool"
            );
        }
    }

    #[test]
    fn chela_mcp_prefix_is_read_only_only_for_allowlisted_names() {
        for (tool, read) in [
            ("mcp__chela__report_phase", true),
            ("mcp__chela__skill", true),
            ("mcp__chela__read_file", true),
            ("mcp__chela__bash", false),
            ("mcp__chela__write_file", false),
            ("mcp__other__report_phase", false),
            ("mcp__report_phase", false),
            ("mcp__chela__", false),
            ("x_mcp__chela__read_file", false),
            ("content_store", false),
            ("monitor_start", false),
            ("await_reply", false),
            ("ping_reply", false),
        ] {
            let mut s = set();
            s.on_call("1", tool, "{}");
            s.on_result("1", Some(false));
            assert_eq!(!s.snapshot().unlisted, read, "{tool}");
        }
    }

    #[test]
    fn a_write_is_listed_only_for_an_explicit_success() {
        for flag in [None, Some(true)] {
            let mut s = set();
            s.on_call("1", "write_file", &input("a.txt"));
            s.on_result("1", flag);
            assert!(s.snapshot().files.is_empty(), "{flag:?}");
            assert_eq!(s.snapshot().unlisted, flag.is_none(), "{flag:?}");
        }
        // A read with an unreadable flag changes nothing.
        let mut s = set();
        s.on_call("1", "read_file", "{}");
        s.on_result("1", None);
        assert!(!s.snapshot().unlisted);
    }

    #[test]
    fn a_blocked_call_ignores_its_paired_error_result() {
        // chela's real order: tool_call, policy_block, then the call's error tool_result.
        for tool in ["bash", "write_file"] {
            let mut s = set();
            s.on_call("1", tool, &input("a.txt"));
            s.on_blocked("1");
            s.on_result("1", Some(true));
            assert_eq!(*s.snapshot(), ChangedFiles::default(), "{tool}");
            // Only once: a second result with that id is unknown again.
            s.on_result("1", Some(true));
            assert!(s.snapshot().unlisted, "{tool}");
        }
        // The blocked set ends with the turn, and is bounded.
        let mut s = set();
        s.on_call("1", "bash", "{}");
        s.on_blocked("1");
        s.end_turn();
        assert!(!s.snapshot().unlisted);
        s.on_result("1", Some(true));
        assert!(s.snapshot().unlisted, "a result after the turn is unknown");
        let mut s = set();
        for n in 0..=MAX_PENDING {
            s.on_call(&n.to_string(), "bash", "{}");
            s.on_blocked(&n.to_string());
        }
        assert_eq!(s.blocked.len(), MAX_PENDING);
        // A block for a call never seen is not remembered.
        s.on_blocked("unseen");
        assert!(!s.blocked.contains(&"unseen".to_owned()));
    }

    fn parts(path: &str) -> Vec<String> {
        path.split('/').map(str::to_owned).collect()
    }

    #[test]
    fn add_relative_lists_through_the_name_rule() {
        let mut s = ChangeSet::new(Some(PathBuf::from(ROOT)));
        s.add_relative(&parts("a/b.txt"));
        s.add_relative(&parts("c.txt"));
        s.add_relative(&parts("a/b.txt")); // a repeat moves to the front, once
        s.add_relative(&[]); // nothing to show
        let snap = s.snapshot();
        assert_eq!(snap.files, ["a/b.txt", "c.txt"]);
        assert_eq!((snap.unshown, snap.outside, snap.more), (0, 0, 0));
    }

    #[test]
    fn unsafe_names_counted_not_shown() {
        let mut s = ChangeSet::new(Some(PathBuf::from(ROOT)));
        s.add_relative(&parts("ok/\u{202e}gpj.exe")); // a bidi override
        s.add_relative(&parts("tab\there.txt"));
        s.add_relative(&[format!("{}.txt", "x".repeat(MAX_SHOWN_CHARS))]); // too long
        let snap = s.snapshot();
        assert!(snap.files.is_empty());
        assert_eq!(snap.unshown, 3);
    }

    #[test]
    fn add_relative_respects_the_file_cap() {
        let mut s = ChangeSet::new(None);
        for i in 0..MAX_FILES + 3 {
            s.add_relative(&[format!("f{i}.txt")]);
        }
        assert_eq!(s.snapshot().files.len(), MAX_FILES);
        assert_eq!(s.snapshot().more, 3);
    }

    #[test]
    fn a_snapshot_of_evicted_tool_rows_counts_nothing_again() {
        let mut s = set();
        let total = MAX_FILES + 1;
        for n in 0..total {
            write(&mut s, &n.to_string(), &format!("f{n}.txt"), true);
        }
        assert_eq!(
            (s.snapshot().files.len(), s.snapshot().more),
            (MAX_FILES, 1)
        );
        for n in 0..total {
            s.add_relative(&[format!("f{n}.txt")]);
        }
        let snap = s.snapshot();
        assert_eq!(
            snap.files.len() + snap.more as usize,
            total,
            "distinct files"
        );
        // A tool row for an evicted path lists it again without a second count.
        write(&mut s, "again", "f0.txt", true);
        let snap = s.snapshot();
        assert_eq!(snap.files.len() + snap.more as usize, total);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_case_alias_of_a_tool_row_is_one_file() {
        let mut s = set();
        write(&mut s, "1", "notes.txt", true);
        s.add_relative(&parts("Notes.txt"));
        let snap = s.snapshot();
        assert_eq!(snap.files, ["notes.txt"]);
        assert_eq!(snap.files.len() + snap.more as usize, 1);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_case_alias_of_an_evicted_tool_row_is_not_counted_again() {
        let mut s = set();
        let total = MAX_FILES + 1;
        for n in 0..total {
            write(&mut s, &n.to_string(), &format!("f{n}.txt"), true);
        }
        s.add_relative(&[String::from("F0.txt")]);
        let snap = s.snapshot();
        assert_eq!(snap.files.len() + snap.more as usize, total);
    }

    #[test]
    fn a_large_snapshot_is_applied_quickly() {
        // No wall-clock bound (flaky on a slow runner): a quadratic regression would make
        // this loop crawl and the test run visibly long, which is what catches it.
        let mut s = set();
        for i in 0..MAX_EVICTED {
            s.add_relative(&[format!("{i:0>200}.txt")]);
        }
        let snap = s.snapshot();
        assert_eq!(snap.files.len() + snap.more as usize, MAX_EVICTED);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn case_aliases_are_one_file_in_either_order() {
        for order in [["Notes.txt", "notes.txt"], ["notes.txt", "Notes.txt"]] {
            // Snapshot row first, then a tool row, and the reverse.
            let mut s = set();
            s.add_relative(&parts(order[0]));
            write(&mut s, "1", order[1], true);
            let snap = s.snapshot();
            assert_eq!(snap.files.len(), 1, "{order:?}");
            assert_eq!(snap.files.len() + snap.more as usize, 1);
            let mut s = set();
            write(&mut s, "1", order[0], true);
            s.add_relative(&parts(order[1]));
            assert_eq!(s.snapshot().files.len(), 1, "{order:?}");
            assert_eq!(s.snapshot().more, 0);
        }
    }

    #[test]
    fn an_unsafe_name_is_counted_once_across_tool_and_folder_rows() {
        let mut s = set();
        write(&mut s, "1", " notes.txt", true);
        s.add_relative(&parts(" notes.txt"));
        assert_eq!(s.snapshot().unshown, 1);
        // A different unsafe name still counts.
        s.add_relative(&parts("tab\there.txt"));
        assert_eq!(s.snapshot().unshown, 2);
    }

    #[test]
    fn add_relative_never_touches_unlisted() {
        let mut s = ChangeSet::new(Some(PathBuf::from(ROOT)));
        s.on_call("1", "bash", "{}");
        s.on_result("1", Some(false)); // a command ran: unlisted
        s.add_relative(&parts("a.txt"));
        assert!(s.snapshot().unlisted, "adding rows never clears it");
        let mut quiet = ChangeSet::new(Some(PathBuf::from(ROOT)));
        quiet.add_relative(&parts("a.txt"));
        assert!(!quiet.snapshot().unlisted, "and never sets it");
    }

    #[test]
    fn module_never_touches_the_filesystem() {
        let source = include_str!("changes.rs");
        let code = source.split("#[cfg(test)]").next().unwrap();
        for banned in [
            "std::fs",
            "tokio::fs",
            "fs::",
            "canonicalize",
            "metadata(",
            "read_link",
            "File::",
            "exists(",
            "is_dir(",
            "is_file(",
        ] {
            assert!(
                !code.contains(banned),
                "changes.rs must stay text-only: {banned}"
            );
        }
        for banned in ["tracing::", "println!", "eprintln!", "dbg!"] {
            assert!(!code.contains(banned), "changes.rs must not log: {banned}");
        }
    }
}
