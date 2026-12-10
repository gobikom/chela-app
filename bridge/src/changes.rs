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
    collections::VecDeque,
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
/// Characters that look like `/` but are not separators: a name holding one could pass for a
/// different path on screen.
const SLASH_LOOKALIKES: [char; 4] = ['\u{2215}', '\u{2044}', '\u{FF0F}', '\u{29F8}'];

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
    // chela sends an object; serde would also read a struct from an array, so refuse that first.
    if !input.trim_start().starts_with('{') {
        return Classified::Unshown;
    }
    let Ok(FileArgs { path: Some(raw) }) = serde_json::from_str::<FileArgs>(input) else {
        return Classified::Unshown;
    };
    if raw.is_empty() || raw.len() > MAX_INPUT_PATH {
        return Classified::Unshown;
    }
    let path = Path::new(raw.as_ref());
    if path.components().any(|c| c == Component::ParentDir) {
        return Classified::Unshown; // text alone cannot tell where `..` leads past a symlink
    }
    let plain = root.map(strip_verbatim);
    let base = plain.as_deref().unwrap_or(Path::new("/"));
    let joined = if path.is_absolute() {
        if root.is_none() {
            return Classified::Outside;
        }
        path.to_path_buf()
    } else {
        base.join(path)
    };
    let normal = normalize(&joined);
    let Ok(rel) = normal.strip_prefix(base) else {
        return Classified::Outside;
    };
    let parts: Vec<_> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect();
    if parts.is_empty() {
        return Classified::Unshown; // the work folder itself is not a file
    }
    // On Windows a `:` past the drive names an alternate data stream (`a.txt:stream`): the file
    // that changed is `a.txt`, not the name the text reads as.
    if cfg!(windows) && parts.iter().any(|part| part.contains(':')) {
        return Classified::Unshown;
    }
    let shown = parts.join("/");
    if unsafe_name(&parts) || shown.chars().count() > MAX_SHOWN_CHARS {
        return Classified::Unshown;
    }
    Classified::Shown(shown)
}

/// Whether a name cannot be drawn so that it reads as exactly itself (#247, the UI's
/// `unsafeName()`): a character outside the allowlist ([`crate::name_chars::drawable`]), a slash
/// look-alike, or a path part that starts or ends with a space (it would look like another name)
/// or is only spaces (it would look like nothing). Spaces inside a part are fine.
fn unsafe_name<S: AsRef<str>>(parts: &[S]) -> bool {
    parts.iter().map(AsRef::as_ref).any(|part| {
        part.starts_with(' ')
            || part.ends_with(' ')
            || part.contains(SLASH_LOOKALIKES)
            || !part.chars().all(crate::name_chars::drawable)
    })
}

/// The work folder without a Windows verbatim prefix: `\\?\C:\work` reads as `C:\work`, and
/// `\\?\UNC\srv\share` as `\\srv\share` (#211). The folder check's canonical root is verbatim on
/// Windows, but chela names files in the plain form, and a verbatim base only works by an
/// undocumented quirk of `PathBuf::push`. Any other root (every macOS and Linux root starts with
/// `/`) is returned unchanged. Text only, so it is tested on every platform.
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
    Write(Classified),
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

    /// A `tool_call`: classify now, so the raw input is never kept. An id over [`MAX_CALL_ID`]
    /// is not tracked (its result then reads as an unknown tool).
    pub fn on_call(&mut self, id: &str, name: &str, input: &str) {
        if id.len() > MAX_CALL_ID {
            return;
        }
        let call = if WRITE_TOOLS.contains(&name) {
            Call::Write(classify(self.root.as_deref(), input))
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
            (Some(Call::Write(classified)), Some(false)) => self.add(classified),
            (Some(Call::Write(_)), Some(true)) | (Some(Call::ReadOnly), _) => {}
            (Some(Call::Write(_) | Call::Other), _) | (None, _) => self.snapshot.unlisted = true,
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

    fn add(&mut self, classified: Classified) {
        let snap = &mut self.snapshot;
        match classified {
            Classified::Outside => snap.outside = snap.outside.saturating_add(1),
            Classified::Unshown => snap.unshown = snap.unshown.saturating_add(1),
            Classified::Shown(path) => {
                if let Some(at) = snap.files.iter().position(|f| *f == path) {
                    snap.files.remove(at);
                }
                snap.files.insert(0, path);
                if snap.files.len() > MAX_FILES {
                    snap.files.pop();
                    snap.more = snap.more.saturating_add(1);
                }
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
            ("a..b/c..", shown("a..b/c..")),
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

    /// #247: the allowlist, one case per code point class the UI's `unsafeName()` refuses.
    #[test]
    fn names_that_do_not_draw_as_themselves_are_unshown() {
        let cases: [(&str, &str); 28] = [
            // Default_Ignorable outside Cc/Cf (the #247 gap).
            ("combining grapheme joiner U+034F", "a\u{034F}b.txt"),
            ("Khmer inherent vowel U+17B4", "a\u{17B4}b.txt"),
            ("Hangul filler U+3164", "a\u{3164}b.txt"),
            ("Hangul choseong filler U+115F", "a\u{115F}b.txt"),
            ("Hangul jungseong filler U+1160", "a\u{1160}b.txt"),
            ("halfwidth Hangul filler U+FFA0", "a\u{FFA0}b.txt"),
            ("unassigned default ignorable U+FFF0", "a\u{FFF0}b.txt"),
            ("Default_Ignorable format U+2060", "a\u{2060}b.txt"),
            // Variation selectors.
            ("VS15 U+FE0E", "a\u{FE0E}b.txt"),
            ("VS16 after an emoji U+FE0F", "\u{2764}\u{FE0F}.txt"),
            ("VS17 U+E0100", "a\u{E0100}b.txt"),
            ("Mongolian FVS1 U+180B", "a\u{180B}b.txt"),
            // Blank-glyph letters and symbols.
            ("braille blank U+2800", "a\u{2800}b.txt"),
            ("Mongolian vowel separator U+180E", "a\u{180E}b.txt"),
            ("invisible times U+2062", "a\u{2062}b.txt"),
            ("invisible separator U+2063", "a\u{2063}b.txt"),
            ("invisible plus U+2064", "a\u{2064}b.txt"),
            // Outside L/M/N/P/S and U+0020.
            ("no-break space Zs", "a\u{00A0}b.txt"),
            ("ideographic space Zs", "a\u{3000}b.txt"),
            ("line separator Zl", "a\u{2028}b.txt"),
            ("paragraph separator Zp", "a\u{2029}b.txt"),
            ("tab Cc", "a\tb.txt"),
            ("private use Co", "a\u{E000}b.txt"),
            ("unassigned Cn", "a\u{0378}b.txt"),
            // Spaces at the edges of a part, or a part of only spaces.
            ("leading space", " a.txt"),
            ("trailing space", "dir/a.txt "),
            ("space before a slash", "dir /a.txt"),
            ("only spaces", "dir/   /a.txt"),
        ];
        for (what, path) in cases {
            assert_eq!(at_root(path), Classified::Unshown, "{what}");
        }
    }

    #[test]
    fn ordinary_names_stay_shown() {
        for path in [
            "รายงาน ประจำเดือน.md",
            "ไฟล์ทดสอบ/สรุปผล.txt",
            "報告書/会議メモ.docx",
            "보고서.pdf",
            "🐱 notes.md",
            "🚀/launch plan v2.txt",
            "my file (final) [2].txt",
            "a  b.txt",
            "café-ñ_ü.md",
            "€100 + £5 = ¥.csv",
        ] {
            assert_eq!(at_root(path), shown(path), "{path:?}");
        }
    }

    /// #211: the verbatim strip is text only, so it runs on every platform.
    #[test]
    fn verbatim_prefix_is_stripped_from_the_root_only() {
        for (root, want) in [
            (r"\\?\C:\work", Some(r"C:\work")),
            (r"\\?\c:\", Some(r"c:\")),
            (r"\\?\D:\a b\ไฟล์", Some(r"D:\a b\ไฟล์")),
            (r"\\?\UNC\srv\share\work", Some(r"\\srv\share\work")),
            (r"\\?\UNC\", None),
            (r"\\?\C:", None),
            (r"\\?\C:work", None),
            (r"\\?\Volume{1234}\work", None),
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
            (r"C:foo", Classified::Outside),
            (r"C:/work/a", shown("a")),
            (r"C:\work\a", shown("a")),
            (r"C:\work-other\a", Classified::Outside),
            (r"D:\work\a", Classified::Outside),
            (r"C:\work", Classified::Unshown),
            (r"\\srv\share\x", Classified::Outside),
            (r"\\?\C:\work\a", Classified::Outside),
            (r"\\?\UNC\srv\share\x", Classified::Outside),
            (r"a.txt:stream", Classified::Unshown),
            (r"dir\a.txt:stream:$DATA", Classified::Unshown),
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
        assert_eq!(classify(None, &input("/work/a.txt")), Classified::Outside);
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
