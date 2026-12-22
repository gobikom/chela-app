//! A bounded, display-only summary of one chela tool call (#467), built from an ALLOWLIST of
//! per-tool metadata so the chat can say "Read sales.xlsx" without carrying what the tool was
//! given or returned:
//!   read / edit / write  the file's basename (edits also `+added -removed` line counts)
//!   shell                nothing: a command line is free text (assignments, secrets), so it has no subject
//!   web                  the host only (parsed from the URL)
//!   connector            the connector's name only (never the tool or its arguments)
//!   search / other       no subject
//! The rule: a subject comes only from a structured field (a path, a URL parsed to its host, the
//! connector's name), never from free text. Nothing else from `input`, and nothing from a tool's
//! output, ever crosses (the output is reduced to a fixed code). Rule #21: nothing here uses
//! `tracing`, and no event carrying a detail is formatted into a log line (`UiEvent`'s `Debug` is
//! for tests).
use serde::Serialize;
use serde_json::Value;

/// The longest file name sent, in characters.
const NAME_MAX: usize = 120;
/// The longest host or connector name sent, in characters.
const WORD_MAX: usize = 40;
/// An input longer than this (bytes) is not parsed: the kind alone is sent.
const INPUT_MAX: usize = 1024 * 1024;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Search,
    Read,
    Edit,
    Command,
    Web,
    Connector,
    Skill,
    Agent,
    Other,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct ToolDetail {
    pub kind: ToolKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed: Option<u32>,
}

impl ToolDetail {
    fn kind_only(kind: ToolKind) -> Self {
        Self {
            kind,
            subject: None,
            added: None,
            removed: None,
        }
    }
}

pub fn kind_of(name: &str) -> ToolKind {
    match name {
        "bash" | "shell" | "run_command" => ToolKind::Command,
        "read_file" | "list_dir" | "read" => ToolKind::Read,
        "edit_file" | "write_file" | "apply_patch" | "edit" | "write" => ToolKind::Edit,
        "grep" | "glob" => ToolKind::Search,
        "web_fetch" | "web_search" | "fetch" => ToolKind::Web,
        "skill" => ToolKind::Skill,
        "task" | "agent" | "subagent" => ToolKind::Agent,
        n if n.starts_with("search") => ToolKind::Search,
        n if n.starts_with("mcp__chela__") => ToolKind::Other,
        n if n.starts_with("mcp__") => ToolKind::Connector,
        _ => ToolKind::Other,
    }
}

fn lines(text: &str) -> u32 {
    u32::try_from(text.lines().count()).unwrap_or(u32::MAX)
}

/// `text` if it is a plain word of `[A-Za-z0-9._+-]` at most `WORD_MAX` long, else nothing.
fn plain_word(text: &str) -> Option<String> {
    let ok = !text.is_empty()
        && text.chars().count() <= WORD_MAX
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'));
    ok.then(|| text.to_owned())
}

/// The last path component of a file path, control characters removed, cut to `NAME_MAX`.
fn basename(path: &str) -> Option<String> {
    let last = path
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()?;
    let clean: String = last
        .chars()
        .filter(|c| !c.is_control())
        .take(NAME_MAX)
        .collect();
    (!clean.is_empty()).then_some(clean)
}

/// The host of a URL: no scheme, credentials, port, path or query.
fn host(url: &str) -> Option<String> {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?;
    let host = host.split(':').next()?;
    plain_word(&host.to_ascii_lowercase())
}

/// The connector name in `mcp__<name>__<tool>`.
fn connector(tool: &str) -> Option<String> {
    let rest = tool.strip_prefix("mcp__")?;
    plain_word(rest.split("__").next()?)
}

/// The display summary of the call `name(input)`. `input` is chela's JSON text.
pub fn detail(name: &str, input: &str) -> ToolDetail {
    let kind = kind_of(name);
    let mut out = ToolDetail::kind_only(kind);
    if kind == ToolKind::Connector {
        out.subject = connector(name);
        return out;
    }
    if input.len() > INPUT_MAX {
        return out;
    }
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(input) else {
        return out;
    };
    let text = |k: &str| map.get(k).and_then(Value::as_str);
    match kind {
        ToolKind::Read | ToolKind::Edit => {
            out.subject = text("file_path")
                .or_else(|| text("path"))
                .and_then(basename);
        }
        ToolKind::Web => out.subject = text("url").and_then(host),
        _ => {}
    }
    if kind == ToolKind::Edit {
        match name {
            "edit_file" | "edit" => {
                out.removed = text("old_string").map(lines);
                out.added = text("new_string").map(lines);
            }
            "write_file" | "write" => out.added = text("content").map(lines),
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn d(name: &str, input: Value) -> ToolDetail {
        detail(name, &input.to_string())
    }

    #[test]
    fn a_shell_command_carries_no_subject_at_all() {
        for c in [
            "/usr/bin/curl -H 'Authorization: sk-test-SECRET' https://x",
            "API_KEY=sk-test-SECRET ls",
            "APP_CONTEXT=prefix/opaque-value some-command",
            "ls",
            "",
        ] {
            let x = d("bash", json!({ "command": c }));
            assert_eq!((x.kind, x.subject), (ToolKind::Command, None), "{c}");
        }
    }

    #[test]
    fn files_give_the_basename_only() {
        let x = d("read_file", json!({"path": "/home/u/secret-dir/notes.md"}));
        assert_eq!(x.subject.as_deref(), Some("notes.md"));
        let x = d("read_file", json!({"file_path": "C:\\Users\\u\\a.txt"}));
        assert_eq!(x.subject.as_deref(), Some("a.txt"));
        let x = d("read_file", json!({"path": "a\u{1b}[31mb\u{0}c\td"}));
        assert_eq!(x.subject.as_deref(), Some("a[31mbcd"));
        assert_eq!(
            d("read_file", json!({"path": "dir/"})).subject.as_deref(),
            Some("dir")
        );
        let x = d("read_file", json!({"path": "é".repeat(10_000)}));
        assert_eq!(x.subject.unwrap().chars().count(), NAME_MAX);
    }

    #[test]
    fn web_gives_the_host_only() {
        for (url, want) in [
            (
                "https://user:pw@Example.com:8443/a/b?token=sk-test-SECRET#x",
                Some("example.com"),
            ),
            ("example.org/path?q=1", Some("example.org")),
            ("https://", None),
            ("https://bad host/x", None),
        ] {
            assert_eq!(
                d("web_fetch", json!({ "url": url })).subject.as_deref(),
                want,
                "{url}"
            );
        }
    }

    #[test]
    fn a_connector_gives_its_name_and_nothing_else() {
        let x = d("mcp__crm__lookup", json!({"query": "password=hunter2"}));
        assert_eq!(
            (x.kind, x.subject.as_deref()),
            (ToolKind::Connector, Some("crm"))
        );
        assert_eq!(detail("mcp__bad name__t", "{}").subject, None);
        assert_eq!(kind_of("mcp__chela__x"), ToolKind::Other);
    }

    #[test]
    fn searches_and_unknown_tools_carry_no_subject() {
        for (name, input) in [
            (
                "grep",
                json!({"pattern": "password=hunter2", "path": "src"}),
            ),
            ("glob", json!({"pattern": "**/*.env"})),
            (
                "whatever",
                json!({"path": "a", "command": "ls", "url": "http://x"}),
            ),
            ("skill", json!({"name": "deploy"})),
        ] {
            assert_eq!(d(name, input).subject, None, "{name}");
        }
    }

    #[test]
    fn unusable_input_gives_the_kind_only() {
        for input in ["not json", "[1]", "{}", "{\"path\":5}", "{\"path\":\"\"}"] {
            let x = detail("read_file", input);
            assert_eq!((x.kind, x.subject), (ToolKind::Read, None), "{input}");
        }
        let big = format!("{{\"path\":\"{}\"}}", "a".repeat(INPUT_MAX));
        assert_eq!(detail("read_file", &big).subject, None);
    }

    #[test]
    fn edits_count_lines_in_and_out_and_never_carry_the_text() {
        let e = d(
            "edit_file",
            json!({"file_path":"a.md","old_string":"x","new_string":"a\nb\nc"}),
        );
        assert_eq!((e.added, e.removed), (Some(3), Some(1)));
        assert_eq!(e.subject.as_deref(), Some("a.md"));
        let w = d("write_file", json!({"path":"b","content":"1\n2"}));
        assert_eq!((w.added, w.removed), (Some(2), None));
    }

    #[test]
    fn kinds_follow_the_tool_name() {
        for (name, kind) in [
            ("grep", ToolKind::Search),
            ("web_fetch", ToolKind::Web),
            ("skill", ToolKind::Skill),
            ("whatever", ToolKind::Other),
        ] {
            assert_eq!(kind_of(name), kind, "{name}");
        }
    }

    #[test]
    fn serialises_without_empty_fields() {
        let x = d("read_file", json!({"path": "a"}));
        assert_eq!(
            serde_json::to_string(&x).unwrap(),
            r#"{"kind":"read","subject":"a"}"#
        );
    }
}
