//! A bounded, display-only summary of one chela tool call (#467), built from an ALLOWLIST of
//! per-tool metadata so the chat can say "Read sales.xlsx" without carrying what the tool was
//! given or returned:
//!   read / edit / write  the file's basename (edits also `+added -removed` line counts); several
//!                        files at once (`read_files`) only a count
//!   shell                the program name only (first word, after env assignments, sudo/env/exec
//!                        wrappers and `cd ... &&`, if it is a plain word). The full command text
//!                        is sent separately (#476), bounded, only for the UI to show on request;
//!                        it is never logged (`CommandText`'s `Debug` hides it), never put in a
//!                        subject and never written by the app.
//!   web                  the host only (parsed from the URL)
//!   skill                the skill's name, if a plain word
//!   connector            the connector's name only (never the tool or its arguments)
//!   search / other       no subject
//! The rule: a subject comes only from a structured field (a path, a URL parsed to its host, the
//! connector's name) or a plain word, never from free text. Nothing else from `input` crosses here.
//! Tool results are reduced to a fixed code; live shell progress is cleaned separately below.
//! Rule #21: nothing here uses `tracing`, and no event carrying a detail is formatted into a
//! log line (`UiEvent`'s `Debug` is for tests).
use crate::protocol::TurnPhase;
use serde::Serialize;
use serde_json::Value;

/// The longest file name sent, in characters.
const NAME_MAX: usize = 120;
/// The longest host or connector name sent, in characters.
const WORD_MAX: usize = 40;
/// An input longer than this (bytes) is not parsed: the kind alone is sent.
const INPUT_MAX: usize = 1024 * 1024;
/// The most files a `read_files` count reports.
const COUNT_MAX: usize = 1000;
/// The longest command text sent, in characters (then `…`).
const COMMAND_MAX: usize = 2000;
/// Env-assignment / wrapper words skipped before the program name, at most this many.
const PROGRAM_SKIPS: usize = 8;
/// A tool output longer than this (bytes) is not parsed for a failure reason.
const OUTPUT_MAX: usize = 64 * 1024;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Search,
    Read,
    Edit,
    Command,
    Web,
    WebSearch,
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
    /// How many files one call read (`read_files` with several), capped at [`COUNT_MAX`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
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
            count: None,
            added: None,
            removed: None,
        }
    }
}

/// chela's own bookkeeping tools (phase reports, its scratch store, timers, polling): the person
/// did not ask for them and they carry no subject worth showing, so they are never shown or
/// counted. A failure of one is handled by the model itself.
pub fn quiet(name: &str) -> bool {
    // In bridge mode chela's own tools arrive as `mcp__chela__<name>` (chela-kernel `strip_mcp_prefix`).
    let name = name.strip_prefix("mcp__chela__").unwrap_or(name);
    matches!(
        name,
        "report_phase"
            | "content_store"
            | "content_peek"
            | "content_load"
            | "wake_after"
            | "monitor_check"
            | "monitor_stop"
            | "agent_list"
            | "agent_status"
            | "set_task_goal"
            | "update_task_ac"
            | "task_phase"
            | "get_goal"
            | "set_goal"
            | "goal_status"
            | "done"
    )
}

/// chela's own phase name from a validated `phase_change` event (`to`, #481): `plan` or `planning` is
/// `Plan`, any other string `Other`. The text itself is never kept.
pub fn phase(to: &str) -> TurnPhase {
    if matches!(to, "plan" | "planning") {
        TurnPhase::Plan
    } else {
        TurnPhase::Other
    }
}

/// The kind of chela tool `name`. The names are chela's own (gobikom/chela `crates/chela-tools`).
pub fn kind_of(name: &str) -> ToolKind {
    match name {
        "bash" | "mcp__chela__bash" | "monitor_start" => ToolKind::Command,
        "read_file" | "read_files" => ToolKind::Read,
        "edit_file" | "write_file" => ToolKind::Edit,
        "grep_search" | "glob_search" => ToolKind::Search,
        "http_fetch" => ToolKind::Web,
        "web_search" => ToolKind::WebSearch,
        // `x_keyword_search` is only seen as an xAI server-side call name in chela's tests;
        // mapped anyway, it is harmless.
        "x_search" | "x_keyword_search" => ToolKind::WebSearch,
        "skill" => ToolKind::Skill,
        "agent" | "agent_send" | "await_reply" | "ping_reply" => ToolKind::Agent,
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

/// The program a shell command runs, if it is a plain word (`[A-Za-z0-9._+-]{1,40}`, not starting
/// with `-`): after env assignments, a `sudo`/`env`/`command`/`exec`/`nohup` wrapper and a
/// `cd <dir> &&` prefix. Shell keywords and groups do not name a program. Anything quoted,
/// substituted or odd gives nothing.
fn program(command: &str) -> Option<String> {
    let mut rest = command.trim();
    for _ in 0..PROGRAM_SKIPS {
        let token = rest.split_ascii_whitespace().next()?;
        let after = rest[token.len()..].trim_start();
        if let Some((name, value)) = token.split_once('=') {
            let name_ok = name
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            if name_ok {
                if value.chars().any(shell_special) {
                    return None;
                }
                rest = after;
                continue;
            }
        }
        if matches!(
            token,
            "for" | "while" | "until" | "if" | "case" | "select" | "function" | "time"
        ) || token.starts_with(['{', '(', '!'])
            || token.starts_with("[[")
        {
            return None;
        }
        if matches!(token, "sudo" | "env" | "command" | "exec" | "nohup") {
            rest = after;
            continue;
        }
        if token == "cd" {
            // Only `cd <unquoted word> && ...`: a quote, escape, expansion or operator anywhere in
            // the directory means the `&&` cannot be trusted to be a separator, so no subject.
            let dir_and_tail = after;
            let dir = dir_and_tail.split_ascii_whitespace().next()?;
            if dir == "&&" || dir.starts_with('-') || dir.chars().any(shell_special) {
                return None;
            }
            let tail = dir_and_tail[dir.len()..].trim_start().strip_prefix("&&")?;
            rest = tail.trim_start();
            continue;
        }
        let name = token.rsplit('/').next()?;
        if name.starts_with('-') {
            return None;
        }
        return plain_word(name);
    }
    None
}

/// A character that can change what a shell word means (quotes, escapes, expansion, operators, globs).
fn shell_special(c: char) -> bool {
    matches!(
        c,
        '\'' | '"'
            | '\\'
            | '`'
            | '$'
            | ';'
            | '|'
            | '&'
            | '<'
            | '>'
            | '('
            | ')'
            | '{'
            | '}'
            | '*'
            | '?'
            | '['
            | ']'
            | '~'
            | '!'
            | '#'
    )
}

/// The full text of a shell command, for the UI to show on request (#476): control characters
/// other than newline and tab removed, cut to [`COMMAND_MAX`] characters plus `…`. It rides the
/// `tool_started` event in its own field, never inside a [`ToolDetail`]. Its `Debug` hides the
/// text so no `{:?}` of an event can put it in a log (rule #21).
#[derive(Serialize, Clone, PartialEq, Eq)]
#[serde(transparent)]
pub struct CommandText(String);

impl std::fmt::Debug for CommandText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CommandText(..)")
    }
}

/// The command text of a shell call, or nothing for any other tool or an unusable input.
pub fn command_text(name: &str, input: &str) -> Option<CommandText> {
    if kind_of(name) != ToolKind::Command || input.len() > INPUT_MAX {
        return None;
    }
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(input) else {
        return None;
    };
    let clean: String = map
        .get("command")?
        .as_str()?
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    if clean.trim().is_empty() {
        return None;
    }
    // The page gets the masked text only: assignment values, secret flags and token shapes.
    let clean = crate::command_mask::mask_command(&clean);
    if clean.chars().count() <= COMMAND_MAX {
        return Some(CommandText(clean));
    }
    let mut cut: String = clean.chars().take(COMMAND_MAX).collect();
    cut.push('…');
    Some(CommandText(cut))
}

fn output_display_char(c: char) -> bool {
    c == '\t'
        || (!c.is_control()
            && !crate::name_chars::invisible(c)
            && !matches!(c,
                '\u{600}'..='\u{605}' | '\u{6dd}' | '\u{70f}' | '\u{890}'..='\u{891}'
                | '\u{8e2}' | '\u{2028}' | '\u{2029}' | '\u{fff9}'..='\u{fffb}'
                | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}'))
}

/// An output line is only for rendering, and is never printed by `Debug`.
#[derive(Serialize, Clone, PartialEq, Eq)]
#[serde(transparent)]
pub struct OutputLine(String);

impl std::fmt::Debug for OutputLine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OutputLine(..)")
    }
}

pub(crate) const OUTPUT_LINES: usize = 3;
const OUTPUT_CHUNK_MAX: usize = 1024;
const OUTPUT_LINE_MAX: usize = 300;

/// chela has already masked the chunk. Reject an oversized chunk before cleaning it.
pub(crate) fn output_lines(chunk: &str) -> std::vec::IntoIter<OutputLine> {
    if chunk.len() > OUTPUT_CHUNK_MAX {
        return Vec::new().into_iter();
    }
    let plain = strip_terminal_escapes(chunk);
    // Work on at most one bounded chunk. Strip escapes before splitting: OSC and other
    // terminal strings can contain newlines, and their payload is not display text.
    let mut tail = plain
        .lines()
        .rev()
        .filter_map(|line| {
            // A return starts a replacement progress line. A trailing return (including
            // CRLF) by itself does not erase the text that was just written.
            let last = line.trim_end_matches('\r').rsplit('\r').next()?;
            if last.trim().is_empty() {
                return None;
            }
            let mut chars = last.chars();
            let mut cut: String = chars.by_ref().take(OUTPUT_LINE_MAX).collect();
            if chars.next().is_some() {
                cut.push('…');
            }
            Some(OutputLine(cut))
        })
        .take(OUTPUT_LINES)
        .collect::<Vec<_>>();
    tail.reverse();
    tail.into_iter()
}

/// Remove whole CSI, OSC and other ANSI control sequences, including 8-bit C1 forms.
/// An unterminated control string eats the rest of this chunk, never exposing its payload.
fn strip_terminal_escapes(chunk: &str) -> String {
    let mut chars = chunk.chars().peekable();
    let mut plain = String::new();
    while let Some(c) = chars.next() {
        let code = match c {
            '\x1b' => match chars.peek() {
                Some('[' | ']' | 'P' | 'X' | '^' | '_') => chars.next().unwrap_or_default(),
                _ => {
                    while chars.next_if(|c| (' '..='/').contains(c)).is_some() {}
                    chars.next_if(|c| ('0'..='~').contains(c));
                    continue;
                }
            },
            '\u{9b}' => '[',
            '\u{9d}' => ']',
            '\u{90}' | '\u{98}' | '\u{9e}' | '\u{9f}' => 'P',
            _ => {
                if matches!(c, '\r' | '\n') || output_display_char(c) {
                    plain.push(c);
                }
                continue;
            }
        };
        if code == '[' {
            // Parameter bytes, then intermediates, then a single final byte.
            while chars.next_if(|c| (' '..='?').contains(c)).is_some() {}
            chars.next_if(|c| ('@'..='~').contains(c));
        } else {
            while let Some(c) = chars.next() {
                if c == '\u{9c}'
                    || (code == ']' && c == '\x07')
                    || (c == '\x1b' && chars.next_if_eq(&'\\').is_some())
                {
                    break;
                }
            }
        }
    }
    plain
}

/// Why a tool call failed, as a closed set (never chela's output text).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    Error,
    Exit(u8),
    Timeout,
    Interrupted,
    Signal,
    OutputLimit,
    Blocked,
}

impl Failure {
    pub fn code(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Exit(_) => "exit",
            Self::Timeout => "timeout",
            Self::Interrupted => "interrupted",
            Self::Signal => "signal",
            Self::OutputLimit => "output_limit",
            Self::Blocked => "blocked",
        }
    }

    pub fn exit(self) -> Option<u8> {
        match self {
            Self::Exit(n) => Some(n),
            _ => None,
        }
    }
}

/// The reason a `bash` call the wire marks as an error failed, read ONLY from the `returnCodeInterpretation`
/// key of chela's JSON output (`exit_code:N`, `timeout`, `interrupted`, `signal:*`, `output_limit`). An error
/// the output does not explain (another tool, a truncated or unknown output) is plain `Error`.
pub fn failure(name: &str, output: &str) -> Failure {
    match shell_outcome(name, output) {
        Outcome::Failed(f) => f,
        _ => Failure::Error,
    }
}

/// What a shell result positively says about how the command ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Not a shell result, or a clean exit that was positively parsed.
    Clean,
    /// A nonzero exit, a stop or a limit that was positively parsed.
    Failed(Failure),
    /// The output could not be read or says something this parser does not know (chela cuts a result
    /// over its 50,000-character budget in the middle, which is no longer JSON). Neither a success nor a
    /// failure: shown without a mark and not counted as failed.
    Unknown,
}

/// How a `bash` result ended, from chela's JSON output when `is_error` is false (chela returns a command that
/// exited nonzero as a normal result). A step is a success only when a clean exit is positively parsed and a
/// failure only when a nonzero exit or a stop is: no guess in either direction. Any other tool is `Clean`.
///
/// This is the fallback for a chela that sends no typed `status` (before chela#408): see [`result_outcome`].
pub fn shell_outcome(name: &str, output: &str) -> Outcome {
    if name != "bash" {
        return Outcome::Clean;
    }
    if output.len() > OUTPUT_MAX {
        return Outcome::Unknown;
    }
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(output) else {
        return Outcome::Unknown;
    };
    // The struct always carries `interrupted` as a bool; without it this is not the result we know.
    let Some(Value::Bool(interrupted)) = map.get("interrupted") else {
        return Outcome::Unknown;
    };
    let truncated = map.get("outputTruncated") == Some(&Value::Bool(true));
    let how = match map.get("returnCodeInterpretation") {
        None | Some(Value::Null) => {
            return if *interrupted {
                Outcome::Failed(Failure::Interrupted)
            } else if truncated {
                Outcome::Unknown
            } else {
                Outcome::Clean
            };
        }
        Some(Value::String(how)) => how.as_str(),
        Some(_) => return Outcome::Unknown,
    };
    match how {
        "timeout" => Outcome::Failed(Failure::Timeout),
        "interrupted" => Outcome::Failed(Failure::Interrupted),
        "output_limit" => Outcome::Failed(Failure::OutputLimit),
        h if h.starts_with("signal:") => Outcome::Failed(Failure::Signal),
        h => match h
            .strip_prefix("exit_code:")
            .and_then(|n| n.parse::<u8>().ok())
        {
            Some(0) if !*interrupted && !truncated => Outcome::Clean,
            Some(0) => Outcome::Unknown,
            Some(n) => Outcome::Failed(Failure::Exit(n)),
            None => Outcome::Unknown,
        },
    }
}

/// The outcome of a `tool_result`: chela's typed `status` when it sent a usable one (chela#408), else the
/// text fallback an older chela needs. `status` is the event's `status` value as received.
pub fn result_outcome(name: &str, output: &str, is_error: bool, status: Option<&Value>) -> Outcome {
    if let Some(outcome) = status.and_then(|status| typed_outcome(status, is_error)) {
        return outcome;
    }
    if is_error {
        Outcome::Failed(failure(name, output))
    } else {
        shell_outcome(name, output)
    }
}

/// What chela's typed `status` (`{code}`, `exit` and `signal` add an integer) says, read only through its
/// fixed words and one bounded integer. `None` (use the text fallback) for anything it does not positively
/// say: a shape or word this reader does not know, an exit outside 1..=255, `error` (chela also uses it for
/// an incomplete capture, which the fallback reads as unknown and not as failed) and an `ok` that
/// contradicts `is_error`.
fn typed_outcome(status: &Value, is_error: bool) -> Option<Outcome> {
    let Value::Object(map) = status else {
        return None;
    };
    let Some(Value::String(code)) = map.get("code") else {
        return None;
    };
    match code.as_str() {
        "ok" if !is_error => Some(Outcome::Clean),
        "exit" => {
            let n = map.get("exit")?.as_i64()?;
            u8::try_from(n)
                .ok()
                .filter(|n| *n != 0)
                .map(|n| Outcome::Failed(Failure::Exit(n)))
        }
        "signal" => Some(Outcome::Failed(Failure::Signal)),
        "timeout" => Some(Outcome::Failed(Failure::Timeout)),
        "interrupted" => Some(Outcome::Failed(Failure::Interrupted)),
        "blocked" => Some(Outcome::Failed(Failure::Blocked)),
        _ => None,
    }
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
        ToolKind::Read | ToolKind::Edit if name == "read_files" => {
            let files = map.get("files").and_then(Value::as_array);
            match files.map_or(0, Vec::len) {
                0 => {}
                1 => {
                    out.subject = files
                        .and_then(|f| f[0].get("path"))
                        .and_then(Value::as_str)
                        .and_then(basename);
                }
                n => out.count = u32::try_from(n.min(COUNT_MAX)).ok(),
            }
        }
        ToolKind::Read | ToolKind::Edit => {
            out.subject = text("file_path")
                .or_else(|| text("path"))
                .and_then(basename);
        }
        ToolKind::Web => out.subject = text("url").and_then(host),
        ToolKind::WebSearch if name != "web_search" => out.subject = Some("X".to_owned()),
        ToolKind::Skill => out.subject = text("skill").and_then(plain_word),
        ToolKind::Command => out.subject = text("command").and_then(program),
        _ => {}
    }
    if kind == ToolKind::Edit {
        match name {
            "edit_file" => {
                out.removed = text("old_string").map(lines);
                out.added = text("new_string").map(lines);
            }
            "write_file" => out.added = text("content").map(lines),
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
    fn phase_is_a_closed_value() {
        use crate::protocol::TurnPhase::{Other, Plan};
        assert_eq!(super::phase("plan"), Plan);
        assert_eq!(super::phase("planning"), Plan);
        for other in ["implementing", "", "SYNTHETIC_TOKEN /Users/someone", "Plan"] {
            assert_eq!(super::phase(other), Other, "{other}");
        }
    }

    #[test]
    fn the_prefixed_bookkeeping_call_is_quiet_too() {
        assert!(quiet("mcp__chela__report_phase"));
        assert!(quiet("mcp__chela__content_store"));
        assert!(!quiet("mcp__chela__bash"));
        assert!(!quiet("mcp__other__report_phase"));
    }

    #[test]
    fn command_subject_is_the_program_only() {
        for (c, want) in [
            ("API_KEY=sk-test-SECRET ls", Some("ls")),
            (
                "/usr/bin/curl -H 'Authorization: sk-test-SECRET' https://x",
                Some("curl"),
            ),
            (
                "APP_CONTEXT=prefix/opaque-value some-command",
                Some("some-command"),
            ),
            ("cd sub && cargo test", Some("cargo")),
            ("cd 'drafts && PRIVATE tail' && git status", None),
            ("cd \"a && PRIVATE\" && git status", None),
            ("cd a\\ && PRIVATE && git status", None),
            ("cd $HOME && git status", None),
            ("cd a;b && git status", None),
            ("cd -P x && git status", None),
            ("cd a b && git status", None),
            ("FOO=a'b c' PRIVATE", None),
            ("FOO=$(x) ls", None),
            ("sudo -n x", None),
            ("sudo git status", Some("git")),
            ("env A=1 B=2 npm run build", Some("npm")),
            ("FOO=bar", None),
            ("FOO=\"a b\" ls", None),
            ("$(evil)", None),
            ("`x`", None),
            ("'ls'", None),
            ("for item in one two; do echo $item; done", None),
            ("while true; do break; done", None),
            ("until false; do break; done", None),
            ("if true; then echo yes; fi", None),
            ("case $n in a) echo a;; esac", None),
            ("select item in one two; do break; done", None),
            ("function show() { echo yes; }", None),
            ("{ echo yes; }", None),
            ("(cd a)", None),
            ("(( 1 + 1 ))", None),
            ("[[ -f example ]]", None),
            ("! true", None),
            ("!/bin/true", None),
            ("time git status", None),
            ("cd sub && time git status", None),
            ("./time git status", Some("time")),
            ("format --check", Some("format")),
            ("\"\"", None),
            ("ไฟล์ x", None),
            ("", None),
        ] {
            let x = d("bash", json!({ "command": c }));
            assert_eq!(x.kind, ToolKind::Command, "{c}");
            assert_eq!(x.subject.as_deref(), want, "{c}");
            assert!(!format!("{x:?}").contains("SECRET"), "{c}");
        }
        let long = "a".repeat(41);
        assert_eq!(d("bash", json!({ "command": long })).subject, None);
    }

    #[test]
    fn command_text_leaves_the_bridge_masked() {
        let t = command_text(
            "bash",
            &json!({ "command": "cd a && API_KEY=sk-test-SECRET curl --token T0K -H 'Authorization: Bearer B3ARER' u" })
                .to_string(),
        )
        .unwrap();
        let wire = serde_json::to_value(&t).unwrap();
        let text = wire.as_str().unwrap();
        for leaked in ["SECRET", "T0K", "B3ARER"] {
            assert!(!text.contains(leaked), "{text}");
        }
        assert!(
            text.starts_with("cd a && API_KEY=•••• curl --token ••••"),
            "{text}"
        );
    }

    #[test]
    fn output_keeps_only_clean_terminal_lines() {
        let long = "あ".repeat(301);
        let raw = format!(
            "0%\r10%\r\x1b[32m100%\x1b[0m\r\n\x1b]8;;hidden\naddress\x1b\\link\x1b]8;;\x07\t\u{202e}ok\u{200b}\x00\n \t\n{long}\n"
        );
        // Exercise the byte bound separately from the Unicode character limit.
        let plain = |chunk: &str| output_lines(chunk).map(|line| line.0).collect::<Vec<_>>();
        assert_eq!(
            plain(&raw),
            [
                "100%".to_owned(),
                "link\tok".to_owned(),
                format!("{}…", "あ".repeat(300))
            ]
        );
        assert_eq!(
            plain("before\u{9d}hidden\u{9c}\x1bPpayload\x1b\\after\x1b]truncated"),
            ["beforeafter"]
        );
        assert!(plain(&"é".repeat(513)).is_empty());
        assert_eq!(
            plain(&format!("{}x", "é".repeat(511))),
            [format!("{}…", "é".repeat(300))]
        );
    }

    #[test]
    fn command_text_is_bounded_and_clean() {
        let long = format!("echo {}", "x".repeat(2500));
        let t = command_text("bash", &json!({ "command": long }).to_string()).unwrap();
        let wire = serde_json::to_value(&t).unwrap();
        let text = wire.as_str().unwrap();
        assert_eq!(text.chars().count(), COMMAND_MAX + 1);
        assert!(text.ends_with('…'));
        let t = command_text("bash", &json!({ "command": "a\u{1b}b\nc\td" }).to_string());
        assert_eq!(serde_json::to_value(t).unwrap(), json!("ab\nc\td"));
        assert_eq!(
            command_text("bash", &json!({"command": "  "}).to_string()),
            None
        );
        assert_eq!(command_text("bash", "not json"), None);
    }

    #[test]
    fn command_text_debug_is_redacted() {
        let t = command_text(
            "bash",
            &json!({"command": "echo sk-test-SECRET"}).to_string(),
        )
        .unwrap();
        assert_eq!(format!("{t:?}"), "CommandText(..)");
        let ev = crate::protocol::UiEvent::ToolStarted {
            id: "a".into(),
            name: "bash".into(),
            detail: detail("bash", "{}"),
            command: Some(t),
        };
        assert!(!format!("{ev:?}").contains("SECRET"));
    }

    #[test]
    fn no_command_text_for_other_kinds() {
        for n in ["read_file", "grep_search", "http_fetch", "whatever"] {
            let input = json!({"command": "ls", "path": "a"}).to_string();
            assert_eq!(command_text(n, &input), None, "{n}");
        }
    }

    /// chela's bash executor returns a nonzero exit as a normal result (`is_error: false`).
    #[test]
    fn shell_outcome_needs_positive_evidence_either_way() {
        let out = |how: Option<&str>, interrupted: bool| {
            json!({"stdout": "", "stderr": "", "interrupted": interrupted, "returnCodeInterpretation": how})
                .to_string()
        };
        let o = |s: String| shell_outcome("bash", &s);
        assert_eq!(
            o(out(Some("exit_code:2"), false)),
            Outcome::Failed(Failure::Exit(2))
        );
        assert_eq!(o(out(None, false)), Outcome::Clean);
        assert_eq!(o(out(Some("exit_code:0"), false)), Outcome::Clean);
        assert_eq!(o(out(None, true)), Outcome::Failed(Failure::Interrupted));
        assert_eq!(
            o(out(Some("signal:9"), false)),
            Outcome::Failed(Failure::Signal)
        );
        assert_eq!(o(out(Some("whatever"), false)), Outcome::Unknown);
        assert_eq!(o(out(Some("exit_code:999"), false)), Outcome::Unknown);
        assert_eq!(
            shell_outcome("read_file", &out(Some("exit_code:2"), false)),
            Outcome::Clean
        );
        for unreadable in [
            "plain text",
            "[1]",
            "{}",
            r#"{"returnCodeInterpretation":null}"#,
            "{\"interrupted\":fal",
        ] {
            assert_eq!(
                shell_outcome("bash", unreadable),
                Outcome::Unknown,
                "{unreadable}"
            );
        }
        // A result cut for being over the budget is not read, even when it still names a clean exit.
        let truncated = json!({"stdout":"x","stderr":"","interrupted":false,"returnCodeInterpretation":null,"outputTruncated":true}).to_string();
        assert_eq!(o(truncated), Outcome::Unknown);
    }

    /// chela#408: the typed `status` decides when it is usable; an older chela (no field) is read from its text.
    #[test]
    fn a_typed_status_is_read_and_the_text_is_the_fallback() {
        let plain = "text no parser knows";
        let typed =
            |is_error: bool, status: Value| result_outcome("bash", plain, is_error, Some(&status));
        assert_eq!(typed(false, json!({"code": "ok"})), Outcome::Clean);
        assert_eq!(
            typed(false, json!({"code": "exit", "exit": 2})),
            Outcome::Failed(Failure::Exit(2))
        );
        for (code, want) in [
            ("signal", Failure::Signal),
            ("timeout", Failure::Timeout),
            ("interrupted", Failure::Interrupted),
            ("blocked", Failure::Blocked),
        ] {
            assert_eq!(
                typed(true, json!({"code": code, "signal": 9})),
                Outcome::Failed(want),
                "{code}"
            );
        }
        // `error`, an unknown word, a bad shape, an exit out of range or a contradiction: the text decides.
        for (is_error, status) in [
            (true, json!({"code": "error"})),
            (false, json!({"code": "error"})),
            (false, json!({"code": "newword"})),
            (false, json!("ok")),
            (false, json!({"code": 1})),
            (false, json!({"code": "exit"})),
            (false, json!({"code": "exit", "exit": 0})),
            (false, json!({"code": "exit", "exit": 256})),
            (false, json!({"code": "exit", "exit": -1})),
            (false, json!({"code": "exit", "exit": "2"})),
            (true, json!({"code": "ok"})),
        ] {
            let want = if is_error {
                Outcome::Failed(Failure::Error)
            } else {
                Outcome::Unknown
            };
            assert_eq!(typed(is_error, status.clone()), want, "{status}");
        }
        // An older chela: no field, so the output text is read exactly as before.
        let text = json!({"stdout": "", "stderr": "", "interrupted": false, "returnCodeInterpretation": "exit_code:3"})
            .to_string();
        assert_eq!(
            result_outcome("bash", &text, false, None),
            Outcome::Failed(Failure::Exit(3))
        );
        assert_eq!(result_outcome("bash", plain, false, None), Outcome::Unknown);
        assert_eq!(
            result_outcome("bash", plain, true, None),
            Outcome::Failed(Failure::Error)
        );
        // The typed field wins over a text that disagrees with it.
        assert_eq!(
            result_outcome("bash", &text, false, Some(&json!({"code": "timeout"}))),
            Outcome::Failed(Failure::Timeout)
        );
    }

    /// Output over chela's 50,000-character bash budget, cut the way `chela-context/src/render.rs`
    /// `truncate_output` cuts it (60% head, a notice, the tail): no longer JSON, so neither ok nor failed.
    #[test]
    fn a_result_cut_by_chela_is_unknown() {
        let full = json!({"stdout": "0".repeat(60_000), "stderr": "", "interrupted": false,
                          "returnCodeInterpretation": "exit_code:2"})
        .to_string();
        let total = full.chars().count();
        let max = 50_000;
        let reserve = 140;
        let available = max - reserve;
        let head: String = full.chars().take(available * 60 / 100).collect();
        let tail: String = full
            .chars()
            .skip(total - (available - head.chars().count()))
            .collect();
        let cut = format!(
            "{head}\n\n[chela: tool output truncated \u{2014} {} of {total} chars dropped from the middle; \
             what follows is the END of the output, not a continuation]\n\n{tail}",
            total - head.chars().count() - tail.chars().count()
        );
        assert!(cut.chars().count() <= max + 200 && serde_json::from_str::<Value>(&cut).is_err());
        assert_eq!(shell_outcome("bash", &cut), Outcome::Unknown);
        assert_eq!(failure("bash", &cut), Failure::Error);
    }

    #[test]
    fn failure_reads_the_interpretation_only() {
        let out = |how: &str| {
            json!({"stdout": "", "stderr": "boom sk-test-SECRET", "interrupted": false, "returnCodeInterpretation": how})
                .to_string()
        };
        for (how, want) in [
            ("exit_code:2", Failure::Exit(2)),
            ("exit_code:255", Failure::Exit(255)),
            ("exit_code:0", Failure::Error),
            ("exit_code:999", Failure::Error),
            ("exit_code:x", Failure::Error),
            ("timeout", Failure::Timeout),
            ("interrupted", Failure::Interrupted),
            ("signal:9", Failure::Signal),
            ("output_limit", Failure::OutputLimit),
            ("whatever", Failure::Error),
        ] {
            assert_eq!(failure("bash", &out(how)), want, "{how}");
        }
        assert_eq!(failure("read_file", &out("exit_code:2")), Failure::Error);
        assert_eq!(
            failure("bash", "{\"returnCodeInterpretation\":\"exit_c"),
            Failure::Error
        );
        assert_eq!(failure("bash", "[1]"), Failure::Error);
        let big = format!(
            "{{\"interrupted\":false,\"returnCodeInterpretation\":\"timeout\",\"x\":\"{}\"}}",
            "a".repeat(OUTPUT_MAX)
        );
        assert_eq!(failure("bash", &big), Failure::Error);
        for f in [
            Failure::Error,
            Failure::Exit(2),
            Failure::Signal,
            Failure::Timeout,
        ] {
            assert!(!f.code().contains("SECRET"));
        }
        assert_eq!(Failure::Exit(2).exit(), Some(2));
        assert_eq!(Failure::Timeout.exit(), None);
    }

    /// Source of truth: gobikom/chela `crates/chela-tools/src` (grep `name: "`); update when
    /// chela adds a tool.
    const CHELA_TOOLS: &[&str] = &[
        "bash",
        "monitor_start",
        "monitor_check",
        "monitor_stop",
        "read_file",
        "read_files",
        "edit_file",
        "grep_search",
        "write_file",
        "glob_search",
        "http_fetch",
        "web_search",
        "ping_reply",
        "agent_list",
        "agent_send",
        "await_reply",
        "report_phase",
        "set_task_goal",
        "update_task_ac",
        "task_phase",
        "get_goal",
        "set_goal",
        "goal_status",
        "done",
        "agent_status",
        "content_store",
        "content_peek",
        "content_load",
        "skill",
        "wake_after",
        "x_search",
        "agent",
    ];

    #[test]
    fn every_chela_tool_is_mapped_or_quiet() {
        for n in CHELA_TOOLS {
            assert!(quiet(n) || kind_of(n) != ToolKind::Other, "{n} is unmapped");
        }
    }

    #[test]
    fn read_files_gives_a_name_for_one_and_a_count_for_many() {
        let one = d("read_files", json!({"files": [{"path": "/a/b/c.md"}]}));
        assert_eq!((one.subject.as_deref(), one.count), (Some("c.md"), None));
        let many = d(
            "read_files",
            json!({"files": [{"path": "a"}, {"path": "b"}, {"path": "c"}]}),
        );
        assert_eq!((many.subject, many.count), (None, Some(3)));
        let files: Vec<Value> = (0..5000).map(|_| json!({"path": "a"})).collect();
        assert_eq!(d("read_files", json!({ "files": files })).count, Some(1000));
        let none = d("read_files", json!({"files": []}));
        assert_eq!(
            (none.kind, none.subject, none.count),
            (ToolKind::Read, None, None)
        );
    }

    #[test]
    fn skill_and_x_search_subjects() {
        assert_eq!(
            d("skill", json!({"skill": "deploy"})).subject.as_deref(),
            Some("deploy")
        );
        assert_eq!(d("skill", json!({"skill": "bad name!"})).subject, None);
        let x = d("x_search", json!({"query": "password=hunter2"}));
        assert_eq!(
            (x.kind, x.subject.as_deref()),
            (ToolKind::WebSearch, Some("X"))
        );
        assert_eq!(d("web_search", json!({"query": "q"})).subject, None);
    }

    #[test]
    fn bookkeeping_tools_are_quiet() {
        for n in [
            "report_phase",
            "content_store",
            "wake_after",
            "agent_status",
        ] {
            assert!(quiet(n), "{n}");
        }
        for n in ["bash", "read_file", "skill", "agent_send"] {
            assert!(!quiet(n), "{n}");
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
                d("http_fetch", json!({ "url": url })).subject.as_deref(),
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
                "grep_search",
                json!({"pattern": "password=hunter2", "path": "src"}),
            ),
            ("glob_search", json!({"pattern": "**/*.env"})),
            (
                "whatever",
                json!({"path": "a", "command": "ls", "url": "http://x"}),
            ),
            ("skill", json!({"name": "deploy"})),
            ("agent", json!({"prompt": "password=hunter2"})),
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
            ("grep_search", ToolKind::Search),
            ("http_fetch", ToolKind::Web),
            ("web_search", ToolKind::WebSearch),
            ("bash", ToolKind::Command),
            ("read_files", ToolKind::Read),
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
