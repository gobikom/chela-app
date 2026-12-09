//! Which files chela changed in one task, from its own file tools (item 5, plan D1-D3).
//!
//! Only `write_file` / `edit_file` calls whose `tool_result` reports success add a path. Any other
//! tool that finishes and is not on the read-only allowlist sets `unlisted`: it may have changed
//! files without naming them (fail closed). A `policy_block` (the tool never ran) adds nothing.
//!
//! Security (plan D2): paths are handled as text only. Nothing here opens, stats, resolves or
//! follows a user path, so this module never calls the filesystem (a test checks the source). A
//! symlink inside the folder shows under its in-folder name; chela's own confinement stops a write
//! through it from leaving the folder. A path outside the work folder
//! and a name that cannot be shown safely are only counted; neither is stored. No path is ever
//! logged (#21).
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
/// Most tool calls awaiting their result. An evicted call's result reads as an unknown tool
/// (`unlisted`), so the bound can only make the list more cautious, never claim more.
const MAX_PENDING: usize = 256;

/// chela's file tools that name the one file they change (chela-tools `is_write_tool`).
pub const WRITE_TOOLS: [&str; 2] = ["write_file", "edit_file"];

/// Tools known not to change files. Every other tool that finishes sets `unlisted`.
pub const READ_ONLY_TOOLS: [&str; 9] = [
    "read_file",
    "read_files",
    "grep_search",
    "glob_search",
    "web_search",
    "x_search",
    "content_peek",
    "content_load",
    "report_phase",
];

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
    let base = root.unwrap_or(Path::new("/"));
    let joined = if path.is_absolute() {
        if root.is_none() {
            return Classified::Outside;
        }
        path.to_path_buf()
    } else {
        base.join(path)
    };
    let Some(normal) = normalize(&joined) else {
        return Classified::Outside; // `..` above the filesystem root
    };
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
    let shown = parts.join("/");
    if crate::folder::spoofable(&shown) || shown.chars().count() > MAX_SHOWN_CHARS {
        return Classified::Unshown;
    }
    Classified::Shown(shown)
}

/// Lexical normalization: drops `.` and resolves `..` against the preceding component.
/// `None` when `..` would climb above the start of the path.
fn normalize(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    let mut depth = 0usize;
    for component in path.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                depth = depth.checked_sub(1)?;
                out.pop();
            }
            Component::Normal(name) => {
                out.push(name);
                depth += 1;
            }
        }
    }
    Some(out)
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

    /// A `tool_call`: classify now, so the raw input is never kept.
    pub fn on_call(&mut self, id: &str, name: &str, input: &str) {
        let call = if WRITE_TOOLS.contains(&name) {
            Call::Write(classify(self.root.as_deref(), input))
        } else if READ_ONLY_TOOLS.contains(&name) {
            Call::ReadOnly
        } else {
            Call::Other
        };
        self.take(id);
        if self.pending.len() >= MAX_PENDING {
            self.pending.pop_front();
        }
        self.pending.push_back((id.to_owned(), call));
    }

    /// A `tool_result`. A result for a call this tracker does not know is an unknown tool.
    pub fn on_result(&mut self, id: &str, ok: bool) {
        match self.take(id) {
            Some(Call::Write(classified)) if ok => self.add(classified),
            Some(Call::Write(_) | Call::ReadOnly) => {}
            Some(Call::Other) | None => self.snapshot.unlisted = true,
        }
    }

    /// A `policy_block`: the tool never ran, so it changes nothing.
    pub fn on_blocked(&mut self, id: &str) {
        self.take(id);
    }

    /// The turn (or chela) ended: calls still awaiting a result are dropped. A late result then
    /// reads as an unknown tool.
    pub fn end_turn(&mut self) {
        self.pending.clear();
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
            ("./a/../b.txt", shown("b.txt")),
            ("/work/x/y.md", shown("x/y.md")),
            ("/work/./x//y.md", shown("x/y.md")),
            ("notes/../notes/todo.md", shown("notes/todo.md")),
            ("../work/a.txt", shown("a.txt")),
            ("../escape", Classified::Outside),
            ("/etc/passwd", Classified::Outside),
            ("/work-other/x", Classified::Outside),
            ("/work/../x", Classified::Outside),
            ("/../../..", Classified::Outside),
            ("a/../../../../x", Classified::Outside),
            ("/WORK/a.txt", Classified::Outside),
            ("a\u{202e}txt.exe", Classified::Unshown),
            ("a\u{200b}.txt", Classified::Unshown),
            ("a\nb.txt", Classified::Unshown),
            ("a\u{0}b", Classified::Unshown),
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
        assert_eq!(classify(None, &input("../a.txt")), Classified::Outside);
    }

    fn set() -> ChangeSet {
        ChangeSet::new(Some(ROOT.into()))
    }

    fn write(set: &mut ChangeSet, id: &str, path: &str, ok: bool) {
        set.on_call(id, "write_file", &input(path));
        set.on_result(id, ok);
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
        s.on_result("2", true); // a result after the block: the call is gone, so unknown
        assert!(s.snapshot().files.is_empty());
        assert!(s.snapshot().unlisted, "unknown result id fails closed");
        let mut s = set();
        s.on_call("1", "edit_file", &input("e.md"));
        s.on_result("1", true);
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
                s.on_result("1", ok);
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
                s.on_result("1", ok);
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
        s.on_result("c", true);
        s.on_result("b", true);
        s.on_result("a", true);
        assert_eq!(s.snapshot().files, ["a.txt", "c.txt"]);
        s.on_call("d", "write_file", &input("d.txt"));
        s.end_turn();
        s.on_result("d", true);
        assert_eq!(s.snapshot().files, ["a.txt", "c.txt"]);
        assert!(s.snapshot().unlisted, "a result after the turn is unknown");
    }

    #[test]
    fn pending_is_bounded_and_eviction_fails_closed() {
        let mut s = set();
        for n in 0..MAX_PENDING + 1 {
            s.on_call(&n.to_string(), "write_file", &input("a.txt"));
        }
        assert_eq!(s.pending.len(), MAX_PENDING);
        s.on_result("0", true);
        assert!(s.snapshot().files.is_empty());
        assert!(s.snapshot().unlisted);
        s.on_result(&MAX_PENDING.to_string(), true);
        assert_eq!(s.snapshot().files, ["a.txt"]);
    }

    #[test]
    fn module_never_touches_the_filesystem() {
        let source = include_str!("changes.rs");
        let code = source.split("#[cfg(test)]").next().unwrap();
        for banned in [
            "std::fs",
            "fs::",
            "canonicalize",
            "metadata(",
            "read_link",
            "File::",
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
