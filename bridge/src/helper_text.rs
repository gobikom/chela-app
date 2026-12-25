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
/// The most agent names kept from `process_start.agents` (chela lists at most 200).
const MAX_AGENTS: usize = 200;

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

impl HelperText {
    /// `raw` cleaned and cut to `max` characters; nothing when it is empty after cleaning.
    pub fn new(raw: &str, max: usize) -> Option<Self> {
        let clean: String = raw
            .chars()
            .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
            .collect();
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
    /// chela's raw `subagent_type`: only ever compared with the agent names it listed itself.
    pub subagent_type: Option<String>,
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
            subagent_type: map
                .get("subagent_type")
                .and_then(Value::as_str)
                .map(str::to_owned),
            background: map.get("run_in_background") == Some(&Value::Bool(true)),
        }
    }
}

/// The final answer of a finished helper: its `agent` call's result text.
pub fn answer(output: &str) -> Option<HelperText> {
    if output.len() > RAW_MAX {
        return None;
    }
    HelperText::new(output, ANSWER_MAX)
}

/// `^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$`: chela's own rule for an agent name it lists.
pub fn agent_name_ok(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b":._-".contains(b))
}

/// The agent names in chela's `process_start.agents` that pass [`agent_name_ok`], at most
/// [`MAX_AGENTS`], without repeats. Only names are read: no description, source or anything else.
pub fn agent_names_from_start(start: &Value) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    let Some(entries) = start.get("agents").and_then(Value::as_array) else {
        return names;
    };
    for entry in entries {
        if let Some(name) = entry.get("name").and_then(Value::as_str)
            && agent_name_ok(name)
            && names.len() < MAX_AGENTS
            && !names.iter().any(|n| n == name)
        {
            names.push(name.to_owned());
        }
    }
    names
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
    fn an_agent_call_is_read_from_its_input() {
        let input =
            json!({"subagent_type":"rev","description":"d","prompt":"p","run_in_background":true})
                .to_string();
        let call = AgentCall::from_input(&input);
        assert_eq!(call.description.unwrap().as_str(), "d");
        assert_eq!(call.prompt.unwrap().as_str(), "p");
        assert_eq!(call.subagent_type.as_deref(), Some("rev"));
        assert!(call.background);
        let bad = AgentCall::from_input("not json");
        assert!(bad.description.is_none() && bad.prompt.is_none() && !bad.background);
        assert_eq!(
            format!("{:?}", AgentCall::from_input(&input)),
            "AgentCall(..)"
        );
    }

    #[test]
    fn agent_names_pass_chelas_rule_only() {
        let start = json!({"agents":[
            {"name":"code-reviewer","description":"x","source":"project"},
            {"name":"code-reviewer"},
            {"name":"bad name"},
            {"name":"-x"},
            {"name":"Explore"},
            {"name":7},
            {"description":"no name"}
        ]});
        assert_eq!(agent_names_from_start(&start), ["code-reviewer", "Explore"]);
        assert!(agent_names_from_start(&json!({})).is_empty());
        assert!(!agent_name_ok(&"a".repeat(65)));
    }
}
