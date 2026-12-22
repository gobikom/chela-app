//! A bounded, display-only summary of one chela tool call (#467): the kind of tool, the one thing
//! it acts on (a command, a path, a pattern, a url, a query) and, for edits, how many lines go in
//! and out. It is built from chela's `input` so the chat can say "Read sales.xlsx", and crosses to
//! the UI only inside `tool_started.detail`. Rule #21: it is never logged, so nothing here uses
//! `tracing`, and no event carrying a detail is ever formatted into a log line (`UiEvent`'s `Debug` is for tests). The raw `input` never crosses.
use serde::Serialize;
use serde_json::Value;

/// The longest subject sent, in characters.
const SUBJECT_MAX: usize = 200;
/// An input longer than this (bytes) is not parsed: the kind alone is sent.
const INPUT_MAX: usize = 1024 * 1024;
/// The input keys read for the subject, in order (same set chela-tui summarises).
const SUBJECT_KEYS: [&str; 6] = ["command", "file_path", "path", "pattern", "url", "query"];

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
    pub more_lines: Option<u32>,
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
            more_lines: None,
            added: None,
            removed: None,
        }
    }
}

fn kind_of(name: &str) -> ToolKind {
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

/// The display summary of the call `name(input)`. `input` is chela's JSON text.
pub fn detail(name: &str, input: &str) -> ToolDetail {
    let kind = kind_of(name);
    let mut out = ToolDetail::kind_only(kind);
    if input.len() > INPUT_MAX {
        return out;
    }
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(input) else {
        return out;
    };
    // A connector's subject would be a raw third-party tool argument: kind only.
    if kind != ToolKind::Connector
        && let Some(text) = SUBJECT_KEYS
            .iter()
            .find_map(|k| map.get(*k).and_then(Value::as_str))
    {
        let clean: String = text
            .chars()
            .filter(|c| *c == '\n' || !c.is_control())
            .collect();
        let mut rest = clean.lines();
        let first = rest.next().unwrap_or_default();
        let more = u32::try_from(rest.count()).unwrap_or(u32::MAX);
        let subject: String = first.chars().take(SUBJECT_MAX).collect();
        if !subject.is_empty() {
            out.subject = Some(subject);
            out.more_lines = (more > 0).then_some(more);
        }
    }
    if kind == ToolKind::Edit {
        let text = |k: &str| map.get(k).and_then(Value::as_str);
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
    fn multiline_command_keeps_first_line_and_counts_the_rest() {
        let x = d("bash", json!({"command": "ls\npwd\ncat a"}));
        assert_eq!(x.kind, ToolKind::Command);
        assert_eq!(x.subject.as_deref(), Some("ls"));
        assert_eq!(x.more_lines, Some(2));
    }

    #[test]
    fn long_subject_is_cut_on_a_char_boundary() {
        let path = "é".repeat(10_000);
        let x = d("read_file", json!({"path": path}));
        assert_eq!(x.subject.unwrap().chars().count(), SUBJECT_MAX);
    }

    #[test]
    fn control_characters_are_removed() {
        let x = d("read_file", json!({"path": "a\u{1b}[31mb\u{0}c\td"}));
        assert_eq!(x.subject.as_deref(), Some("a[31mbcd"));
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
    fn edits_count_lines_in_and_out() {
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
    fn connectors_never_carry_a_subject() {
        let x = d("mcp__crm__lookup", json!({"query": "secret"}));
        assert_eq!((x.kind, x.subject), (ToolKind::Connector, None));
        assert_eq!(kind_of("mcp__chela__x"), ToolKind::Other);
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
