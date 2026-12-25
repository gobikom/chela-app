//! What a helper's details may carry to the page (owner decision 2026-12-25, replacing part of rule
//! #21 for this data only): the model's own `description` and `prompt` for a helper (its `agent`
//! tool call input), the helper's final answer (that call's result) and the name of a custom agent
//! that chela itself listed in `process_start.agents`.
//!
//! All of it is for the person's own screen: it rides three fields of three events only, is held in
//! memory for the open chat, and is NEVER logged (`HelperText`'s `Debug` hides the text, nothing
//! here uses `tracing`), never put in a `Diagnostic`, an `Activity` or the replay, and never written
//! by the bridge. A cost and the child log path are still never read.
use serde::Serialize;
use serde_json::Value;

/// The longest description kept, in characters (then `…`).
pub const DESCRIPTION_MAX: usize = 300;
/// The longest prompt kept, in characters (then `…`).
pub const PROMPT_MAX: usize = 20_000;
/// The longest answer kept, in characters (then `…`).
pub const ANSWER_MAX: usize = 50_000;
/// A tool input or output longer than this (bytes) is not parsed or kept.
const RAW_MAX: usize = 1024 * 1024;

/// Text of a helper, for the UI only: control characters other than newline and tab removed, cut to
/// a bound. Its `Debug` hides the text so no `{:?}` of an event can put it in a log.
#[derive(Serialize, Clone, PartialEq, Eq)]
#[serde(transparent)]
pub struct HelperText(String);

impl std::fmt::Debug for HelperText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HelperText(..)")
    }
}

/// Whether a character may stay in a helper's text: newline, tab, and any character that is not a control,
/// a format character (bidi marks, zero-width spaces) or a line/paragraph separator, except the joiners
/// U+200C / U+200D that Thai, Persian and emoji text needs. The page applies the same rule.
fn keep(c: char) -> bool {
    match c {
        '\n' | '\t' | '\u{200C}' | '\u{200D}' => true,
        '\u{2028}' | '\u{2029}' | '\u{FEFF}' => false,
        // Cf: soft hyphen, Arabic number signs, bidi controls, zero-width space/word joiner, invisible operators, tag characters.
        '\u{00AD}'
        | '\u{061C}'
        | '\u{06DD}'
        | '\u{070F}'
        | '\u{180E}'
        | '\u{200B}'..='\u{200F}'
        | '\u{202A}'..='\u{202E}'
        | '\u{2060}'..='\u{2064}'
        | '\u{2066}'..='\u{206F}'
        | '\u{E0001}'
        | '\u{E0020}'..='\u{E007F}' => false,
        _ => !c.is_control(),
    }
}

/// A custom agent's name, only ever one chela listed itself. `Debug` hides it.
#[derive(Serialize, Clone, PartialEq, Eq)]
#[serde(transparent)]
pub struct AgentName(String);

impl std::fmt::Debug for AgentName {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AgentName(..)")
    }
}

impl AgentName {
    pub fn new(name: &str) -> Self {
        Self(name.to_owned())
    }

    #[cfg(test)]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl HelperText {
    /// `raw` cleaned and cut to `max` characters; nothing when it is empty after cleaning.
    pub fn new(raw: &str, max: usize) -> Option<Self> {
        let clean: String = raw.chars().filter(|c| keep(*c)).collect();
        if clean.trim().is_empty() {
            return None;
        }
        if clean.chars().count() <= max {
            return Some(Self(clean));
        }
        let mut cut: String = clean.chars().take(max).collect();
        cut.push('…');
        Some(Self(cut))
    }

    #[cfg(test)]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// What the model asked an `agent` tool call to do. Held until the helper's start (and its result)
/// in the session, in memory only; `Debug` hides everything.
#[derive(Clone, Default)]
pub struct AgentCall {
    pub description: Option<HelperText>,
    pub prompt: Option<HelperText>,
    /// The call runs in the background: its result is an acknowledgement, not an answer.
    pub background: bool,
}

impl std::fmt::Debug for AgentCall {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AgentCall(..)")
    }
}

impl AgentCall {
    /// Reads the `agent` tool's JSON input; an unusable input gives an empty call.
    pub fn from_input(input: &str) -> Self {
        if input.len() > RAW_MAX {
            return Self::default();
        }
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(input) else {
            return Self::default();
        };
        let text = |key: &str, max| {
            map.get(key)
                .and_then(Value::as_str)
                .and_then(|t| HelperText::new(t, max))
        };
        Self {
            description: text("description", DESCRIPTION_MAX),
            prompt: text("prompt", PROMPT_MAX),
            background: map.get("run_in_background") == Some(&Value::Bool(true)),
        }
    }
}

/// The final answer of a finished helper, from its `agent` call's result. chela's result starts with a header
/// line `[subagent <name> · <model> · log <path>]`, then optional `[warning: …]` lines, then the answer. The
/// header and the warnings carry a log path, a raw model and name and read errors, so they are cut off and never
/// sent. Fails closed: a result whose first line lacks the `[subagent <name> · ` prefix and the closing `]`
/// gives no answer at all.
pub fn answer(output: &str) -> Option<HelperText> {
    if output.len() > RAW_MAX {
        return None;
    }
    let (header, mut rest) = output.split_once('\n').unwrap_or((output, ""));
    if !header_ok(header.trim_end()) {
        return None;
    }
    // chela's real fallback warnings end with more text after the `]` (`(no cause recorded)`, a path and a
    // read error), so every line that opens a warning is dropped, whatever it ends with.
    while rest.trim_start().starts_with("[warning:") {
        rest = rest.split_once('\n').map_or("", |(_, tail)| tail);
    }
    HelperText::new(rest, ANSWER_MAX)
}

/// `[subagent <name> · <rest>]`: the prefix, a name that passes chela's own rule, the ` · ` separator, the closing `]`.
fn header_ok(header: &str) -> bool {
    let Some(inner) = header
        .strip_prefix("[subagent ")
        .and_then(|h| h.strip_suffix(']'))
    else {
        return false;
    };
    inner
        .split_once(" · ")
        .is_some_and(|(name, _)| crate::start_lists::agent_name_ok(name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn text_is_cleaned_and_cut() {
        assert!(HelperText::new("  \n ", 10).is_none());
        assert_eq!(
            HelperText::new("a\u{7}b\nc\td", 10).unwrap().as_str(),
            "ab\nc\td"
        );
        assert_eq!(HelperText::new("abcdef", 3).unwrap().as_str(), "abc…");
        assert_eq!(
            format!("{:?}", HelperText::new("secret", 10).unwrap()),
            "HelperText(..)"
        );
    }

    #[test]
    fn the_answer_loses_chelas_header_and_warnings_and_fails_closed() {
        const REAL: &str = "[subagent ac21_name · ac21_model · log /ac21_log/child.jsonl]\n[warning: tools not available to this subagent and dropped: web]\n[warning: the subagent's result was truncated]\nFound 5 TODOs.\n- a.ts:1";
        assert_eq!(answer(REAL).unwrap().as_str(), "Found 5 TODOs.\n- a.ts:1");
        let plain = "[subagent rev · m1]\nDone.";
        assert_eq!(answer(plain).unwrap().as_str(), "Done.");
        // Not the header, a header without the name and separator, nothing after the header: no answer.
        assert!(answer("Found it.").is_none());
        assert!(answer("  [subagent rev · m1]\nDone.").is_none());
        assert!(answer("[subagent rev · m1\nDone.").is_none());
        assert!(answer("[subagent rev m1]\nDone.").is_none());
        assert!(answer("[subagent bad name · m1]\nDone.").is_none());
        assert!(answer("[subagent  · m1]\nDone.").is_none());
        assert!(answer("[subagent rev · m1]").is_none());
        assert!(answer("[subagent rev · m1]\n[warning: x]\n  \n").is_none());
        // A line that merely looks like a warning inside the answer stays.
        assert_eq!(
            answer("[subagent rev · m1]\nDone.\n[warning: kept]")
                .unwrap()
                .as_str(),
            "Done.\n[warning: kept]"
        );
        // chela's real fallback warnings carry text after the `]`; they go, the answer stays, no path leaks.
        for warning in [
            "[warning: the subagent gave no final text, showing the summary] (no cause recorded)",
            "[warning: the subagent gave no final text, showing the summary] (subagent full-text not saved to /ac21_dir/full.txt: ac21_err)",
        ] {
            let out = format!(
                "[subagent rev · m1 · log /ac21_log/c.jsonl]\n{warning}\nDone.\nSecond line."
            );
            let got = answer(&out).unwrap();
            assert_eq!(got.as_str(), "Done.\nSecond line.");
            for marker in ["ac21_dir", "ac21_err", "ac21_log", "warning"] {
                assert!(!got.as_str().contains(marker));
            }
        }
        // Several warning lines in a row all go.
        let two = answer("[subagent rev · m1]\n[warning: a] (b)\n[warning: c] (d)\nAnswer\nmore")
            .unwrap();
        assert_eq!(two.as_str(), "Answer\nmore");
        let all = answer(REAL).unwrap();
        for marker in ["ac21_name", "ac21_model", "ac21_log"] {
            assert!(!all.as_str().contains(marker));
        }
    }

    #[test]
    fn joiners_stay_and_bidi_and_zero_width_marks_go() {
        let t =
            HelperText::new("ก\u{200D}ข\u{200C}ค\u{202E}x\u{200B}y\u{2028}z\u{FEFF}", 50).unwrap();
        assert_eq!(t.as_str(), "ก\u{200D}ข\u{200C}คxyz");
    }

    #[test]
    fn an_agent_call_is_read_from_its_input() {
        let input =
            json!({"subagent_type":"rev","description":"d","prompt":"p","run_in_background":true})
                .to_string();
        let call = AgentCall::from_input(&input);
        assert_eq!(call.description.unwrap().as_str(), "d");
        assert_eq!(call.prompt.unwrap().as_str(), "p");
        assert!(call.background);
        let bad = AgentCall::from_input("not json");
        assert!(bad.description.is_none() && bad.prompt.is_none() && !bad.background);
        assert_eq!(
            format!("{:?}", AgentCall::from_input(&input)),
            "AgentCall(..)"
        );
    }
}
