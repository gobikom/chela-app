//! The optional skill names and instruction summary in chela's `process_start` (chela main, after
//! 1.55; #222, #224). Both are read by presence: an older chela that omits them gives `None`, and
//! nothing is invented. Only checked, closed data survives: a skill name that passes
//! [`name_ok`], a source and instruction kind from a closed set, and small counts. A path, file
//! content or any other string in the frame is never read, kept or logged (rule #21).
use crate::{
    lifecycle::MAX_COUNT,
    protocol::{
        AgentItem, AgentList, AgentSource, InstructionKind, InstructionRow, SkillItem, SkillList,
        SkillSource,
    },
};
use serde_json::Value;

/// The most skill names kept; the rest count as hidden.
pub const MAX_SKILLS: usize = 200;

/// The most agents kept; the rest count as hidden (chela itself lists at most 200).
pub const MAX_AGENTS: usize = 200;

/// The most characters of an agent description kept (chela cuts at 200 and may add a marker).
const MAX_AGENT_DESCRIPTION: usize = 240;

/// What `process_start` listed beyond the counts. Only [`lists_from_start`] makes one.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Lists {
    pub(crate) skills: Option<SkillList>,
    pub(crate) agents: Option<AgentList>,
    pub(crate) instructions: Option<Vec<InstructionRow>>,
    /// This chela loads a skill named in a prompt's `skill` (from its `process_start.version`); false when
    /// the version is missing, odd or older. Only a yes/no leaves `process_start`, never the version text.
    pub(crate) skill_prompts: bool,
    /// This chela also loads a per-turn skill on a Claude Code model (chela >= 1.64.0, chela#536); same rule as above.
    pub(crate) skills_on_claude_code: bool,
    /// The start model, when the model can be changed during the task (set by the lifecycle,
    /// not read from `process_start`).
    pub(crate) switch_from: Option<String>,
    /// This chela cannot change the model during a task.
    pub(crate) switch_unmet: bool,
    /// The `doctor` check did not work.
    pub(crate) switch_unchecked: bool,
    /// The id the host's open-chat journal keeps this task under (#488); set by `spawn`, never read from chela.
    pub(crate) history_id: Option<String>,
    /// The current chela confirms manual compaction support.
    pub(crate) can_compact: bool,
    /// The current chela lists `goal` in `process_start.commands` (support is proven by its first answer).
    pub(crate) can_goal: bool,
    /// The current chela lists `bg` in `process_start.commands` (support is proven by its first answer).
    pub(crate) can_bg: bool,
    /// The current chela lists `bg_stop` in `process_start.commands`.
    pub(crate) can_bg_stop: bool,
    /// The current chela confirms reply-only steering and its outcomes.
    pub(crate) can_steer: bool,
    /// The task has been at a level that could write (set by the lifecycle at a change).
    pub(crate) was_writable: bool,
}

/// `^[a-z0-9][a-z0-9:_-]{0,63}$`
pub(crate) fn name_ok(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=64).contains(&bytes.len())
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b":_-".contains(b))
}

/// `^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$` (chela's own rule for an agent name).
pub(crate) fn agent_name_ok(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b":._-".contains(b))
}

fn source_of(value: Option<&Value>) -> SkillSource {
    match value.and_then(Value::as_str) {
        Some("project_commands") => SkillSource::ProjectCommands,
        Some("project_skills") => SkillSource::ProjectSkills,
        _ => SkillSource::Other,
    }
}

fn kind_of(value: Option<&Value>) -> Option<InstructionKind> {
    match value.and_then(Value::as_str)? {
        "claude" => Some(InstructionKind::Claude),
        "codex" => Some(InstructionKind::Codex),
        "chela" => Some(InstructionKind::Chela),
        "folder" => Some(InstructionKind::Folder),
        _ => None,
    }
}

fn skills(start: &Value) -> Option<SkillList> {
    let entries = start.get("skills")?.as_array()?;
    let mut items: Vec<SkillItem> = Vec::new();
    let mut hidden = 0usize;
    for entry in entries {
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| name_ok(name));
        match name {
            Some(name) if items.len() < MAX_SKILLS && !items.iter().any(|i| i.name == name) => {
                items.push(SkillItem {
                    name: name.to_owned(),
                    source: source_of(entry.get("source")),
                });
            }
            _ => hidden += 1,
        }
    }
    // An empty list says nothing (chela omits it); a list of only unusable names still says how many.
    (!items.is_empty() || hidden > 0).then(|| SkillList {
        items,
        hidden: u16::try_from(hidden.min(usize::from(MAX_COUNT))).unwrap_or(MAX_COUNT),
    })
}

fn agent_source(value: Option<&Value>) -> Option<AgentSource> {
    match value.and_then(Value::as_str)? {
        "project" => Some(AgentSource::Project),
        "user" => Some(AgentSource::User),
        "built-in" => Some(AgentSource::BuiltIn),
        _ => None,
    }
}

/// Format characters dropped from a description: zero-width space, direction marks and overrides,
/// invisible operators, deprecated format characters, the soft hyphen and the byte-order mark. The joiners
/// U+200C and U+200D stay (Thai, Persian and emoji need them). `ui/src/protocol.ts` `HIDDEN_FORMAT` is the same list.
const HIDDEN_FORMAT: &[char] = &[
    '\u{00AD}', '\u{061C}', '\u{180E}', '\u{200B}', '\u{200E}', '\u{200F}', '\u{202A}', '\u{202B}',
    '\u{202C}', '\u{202D}', '\u{202E}', '\u{2060}', '\u{2061}', '\u{2062}', '\u{2063}', '\u{2064}',
    '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}', '\u{206A}', '\u{206B}', '\u{206C}', '\u{206D}',
    '\u{206E}', '\u{206F}', '\u{FEFF}',
];

/// One line of text: control and format characters dropped, runs of spaces folded, trimmed, cut at
/// [`MAX_AGENT_DESCRIPTION`] characters. `None` when nothing is left.
fn clean_description(value: Option<&Value>) -> Option<String> {
    let text: String = value?
        .as_str()?
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| !c.is_control() && !HIDDEN_FORMAT.contains(c))
        .collect();
    let mut folded = String::new();
    for word in text.split(' ').filter(|w| !w.is_empty()) {
        if !folded.is_empty() {
            folded.push(' ');
        }
        folded.push_str(word);
    }
    let cut: String = folded.chars().take(MAX_AGENT_DESCRIPTION).collect();
    let cut = cut.trim_end().to_owned();
    (!cut.is_empty()).then_some(cut)
}

fn agents(start: &Value) -> Option<AgentList> {
    let entries = start.get("agents")?.as_array()?;
    let mut items: Vec<AgentItem> = Vec::new();
    let mut hidden = 0usize;
    for entry in entries {
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| agent_name_ok(name));
        let source = agent_source(entry.get("source"));
        match (name, source) {
            (Some(name), Some(source))
                if items.len() < MAX_AGENTS && !items.iter().any(|i| i.name == name) =>
            {
                items.push(AgentItem {
                    name: name.to_owned(),
                    source,
                    description: clean_description(entry.get("description")),
                });
            }
            _ => hidden += 1,
        }
    }
    (!items.is_empty() || hidden > 0).then(|| AgentList {
        items,
        hidden: u16::try_from(hidden.min(usize::from(MAX_COUNT))).unwrap_or(MAX_COUNT),
    })
}

fn instructions(start: &Value) -> Option<Vec<InstructionRow>> {
    let entries = start.get("instructions")?.as_array()?;
    let mut rows: Vec<InstructionRow> = Vec::new();
    for entry in entries {
        let (Some(kind), Some(loaded)) = (
            kind_of(entry.get("kind")),
            entry.get("loaded").and_then(Value::as_bool),
        ) else {
            continue;
        };
        if rows.iter().any(|row| row.kind == kind) {
            continue;
        }
        let files = entry
            .get("file_count")
            .and_then(Value::as_u64)
            .map_or(0, |n| {
                u16::try_from(n.min(u64::from(MAX_COUNT))).unwrap_or(MAX_COUNT)
            });
        rows.push(InstructionRow {
            kind,
            loaded,
            file_count: files,
            deduplicated: entry.get("deduplicated").and_then(Value::as_bool) == Some(true),
        });
    }
    (!rows.is_empty()).then_some(rows)
}

pub(crate) fn can_compact(start: &Value) -> bool {
    start["commands"].as_array().is_some_and(|commands| {
        commands
            .iter()
            .any(|command| command.as_str() == Some("compact"))
    })
}

pub(crate) fn can_goal(start: &Value) -> bool {
    start["commands"].as_array().is_some_and(|commands| {
        commands
            .iter()
            .any(|command| command.as_str() == Some("goal"))
    })
}

pub(crate) fn can_bg(start: &Value) -> bool {
    start["commands"].as_array().is_some_and(|commands| {
        commands
            .iter()
            .any(|command| command.as_str() == Some("bg"))
    })
}

pub(crate) fn can_bg_stop(start: &Value) -> bool {
    start["commands"].as_array().is_some_and(|commands| {
        commands
            .iter()
            .any(|command| command.as_str() == Some("bg_stop"))
    })
}

pub(crate) fn can_steer(start: &Value) -> bool {
    start["steer"].as_bool() == Some(true) && start["steer_outcomes"].as_bool() == Some(true)
}

/// The [`Lists`] in chela's `process_start`; both `None` for a chela that sends neither.
pub(crate) fn lists_from_start(start: &Value) -> Lists {
    Lists {
        skills: skills(start),
        agents: agents(start),
        instructions: instructions(start),
        skill_prompts: start["version"]
            .as_str()
            .is_some_and(crate::wire::supports_skill_prompts),
        skills_on_claude_code: start["version"]
            .as_str()
            .is_some_and(crate::wire::supports_skills_on_claude_code),
        can_compact: can_compact(start),
        can_goal: can_goal(start),
        can_bg: can_bg(start),
        can_bg_stop: can_bg_stop(start),
        can_steer: can_steer(start),
        history_id: None,
        switch_from: None,
        switch_unmet: false,
        switch_unchecked: false,
        was_writable: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compaction_is_advertised_only_by_a_literal_command_name_in_the_start_array() {
        for start in [
            json!({"version":"1.99.0","can_compact":true}),
            json!({"commands":"compact"}),
            json!({"commands":[{"name":"compact"},"Compact","/compact"]}),
        ] {
            assert!(!lists_from_start(&start).can_compact);
        }
        assert!(lists_from_start(&json!({"commands":["help", "compact"]})).can_compact);
    }

    #[test]
    fn steering_needs_both_literal_start_facts() {
        for start in [
            json!({"steer":true}),
            json!({"steer_outcomes":true}),
            json!({"steer":"true","steer_outcomes":true}),
            json!({"steer":true,"steer_outcomes":"true"}),
            json!({"steer":true,"steer_outcomes":false}),
        ] {
            assert!(!lists_from_start(&start).can_steer, "{start}");
        }
        assert!(lists_from_start(&json!({"steer":true,"steer_outcomes":true})).can_steer);
    }

    #[test]
    fn skill_prompts_follow_the_start_version_and_only_a_yes_no_is_kept() {
        let at =
            |v: Value| lists_from_start(&json!({"type":"process_start","version":v})).skill_prompts;
        assert!(at(json!("1.62.0")));
        assert!(at(json!("1.70.0")));
        for v in [
            json!("1.61.0"),
            json!("1.56.0"),
            json!("junk"),
            json!(162),
            json!(null),
        ] {
            assert!(!at(v.clone()), "{v}");
        }
        assert!(!lists_from_start(&json!({"type":"process_start"})).skill_prompts);
    }

    #[test]
    fn skills_on_claude_code_follow_the_start_version() {
        let at = |v: Value| {
            lists_from_start(&json!({"type":"process_start","version":v})).skills_on_claude_code
        };
        assert!(at(json!("1.64.0")));
        assert!(at(json!("1.70.0")));
        for v in [
            json!("1.63.9"),
            json!("1.63.0"),
            json!("1.62.0"),
            json!("junk"),
            json!(164),
            json!(null),
        ] {
            assert!(!at(v.clone()), "{v}");
        }
        assert!(!lists_from_start(&json!({"type":"process_start"})).skills_on_claude_code);
    }

    #[test]
    fn an_older_chela_gives_nothing() {
        let start = json!({"type":"process_start","skill_count":2,"mcp_server_count":1});
        assert_eq!(lists_from_start(&start), Lists::default());
        assert_eq!(lists_from_start(&json!([1])), Lists::default());
        let odd = json!({"skills":"x","instructions":{"kind":"folder"}});
        assert_eq!(lists_from_start(&odd), Lists::default());
        assert_eq!(
            lists_from_start(&json!({"skills":[],"instructions":[]})),
            Lists::default()
        );
    }

    #[test]
    fn skill_names_pass_the_charset_or_count_as_hidden() {
        let long = "a".repeat(65);
        let ok64 = "a".repeat(64);
        let start = json!({"skills":[
            {"name":"review:quick","source":"project_commands"},
            {"name":"format","source":"project_skills"},
            {"name":"odd","source":"somewhere/else"},
            {"name":"Upper","source":"project_skills"},
            {"name":"-lead","source":"project_skills"},
            {"name":"has space","source":"project_skills"},
            {"name":"../etc","source":"project_skills"},
            {"name":"tab\tname","source":"project_skills"},
            {"name":"ünï","source":"project_skills"},
            {"name":"","source":"project_skills"},
            {"name": long, "source":"project_skills"},
            {"name": ok64, "source":"project_skills"},
            {"name":"format","source":"project_skills"},
            {"source":"project_skills"},
            {"name":7},
        ]});
        let list = lists_from_start(&start).skills.unwrap();
        let names: Vec<_> = list.items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, ["review:quick", "format", "odd", ok64.as_str()]);
        assert_eq!(list.items[0].source, SkillSource::ProjectCommands);
        assert_eq!(list.items[2].source, SkillSource::Other);
        assert_eq!(list.hidden, 11);
    }

    #[test]
    fn skills_are_capped() {
        let many: Vec<_> = (0..MAX_SKILLS + 5)
            .map(|i| json!({"name": format!("s{i}"), "source": "project_skills"}))
            .collect();
        let list = lists_from_start(&json!({ "skills": many })).skills.unwrap();
        assert_eq!((list.items.len(), list.hidden), (MAX_SKILLS, 5));
    }

    #[test]
    fn instruction_rows_keep_only_known_kinds_and_numbers() {
        let start = json!({"instructions":[
            {"kind":"codex","loaded":false,"file_count":0,"deduplicated":true,"path":"/secret/x"},
            {"kind":"folder","loaded":true,"file_count":2},
            {"kind":"folder","loaded":false,"file_count":9},
            {"kind":"weird","loaded":true,"file_count":1},
            {"kind":"claude","loaded":"yes","file_count":1},
            {"kind":"chela","loaded":true,"file_count":70000},
            {"kind":"claude","loaded":true},
        ]});
        let rows = lists_from_start(&start).instructions.unwrap();
        let want = [
            (InstructionKind::Codex, false, 0, true),
            (InstructionKind::Folder, true, 2, false),
            (InstructionKind::Chela, true, MAX_COUNT, false),
            (InstructionKind::Claude, true, 0, false),
        ];
        let got: Vec<_> = rows
            .iter()
            .map(|r| (r.kind, r.loaded, r.file_count, r.deduplicated))
            .collect();
        assert_eq!(got, want);
    }

    #[test]
    fn the_wire_form_carries_no_extra_text() {
        let start = json!({"skills":[{"name":"a","source":"project_skills","path":"/p"}],
            "instructions":[{"kind":"folder","loaded":true,"file_count":1,"path":"/p"}]});
        let lists = lists_from_start(&start);
        let text = serde_json::to_string(&lists.skills).unwrap()
            + &serde_json::to_string(&lists.instructions).unwrap();
        assert!(!text.contains("/p"), "{text}");
        assert_eq!(
            text,
            r#"{"items":[{"name":"a","source":"project_skills"}],"hidden":0}[{"kind":"folder","loaded":true,"file_count":1}]"#
        );
    }

    #[test]
    fn agent_names_sources_and_descriptions_are_checked() {
        let long = "a".repeat(65);
        let start = json!({"agents":[
            {"name":"code-reviewer","source":"project","description":"  Reviews\ta change.\n\u{202E}Never edits.\u{200C}\u{200D}  ","path":"/secret"},
            {"name":"My.Agent_2:x","source":"user"},
            {"name":"general","source":"built-in","description":""},
            {"name":"code-reviewer","source":"user"},
            {"name":"odd","source":"somewhere"},
            {"name":"-lead","source":"project"},
            {"name":"has space","source":"project"},
            {"name":"../etc","source":"project"},
            {"name":"ünï","source":"project"},
            {"name": long, "source":"project"},
            {"source":"project"},
            {"name":7,"source":"project"},
        ]});
        let list = lists_from_start(&start).agents.unwrap();
        let got: Vec<_> = list
            .items
            .iter()
            .map(|i| (i.name.as_str(), i.source, i.description.as_deref()))
            .collect();
        assert_eq!(
            got,
            [
                (
                    "code-reviewer",
                    AgentSource::Project,
                    Some("Reviews a change. Never edits.\u{200C}\u{200D}")
                ),
                ("My.Agent_2:x", AgentSource::User, None),
                ("general", AgentSource::BuiltIn, None),
            ]
        );
        assert_eq!(list.hidden, 9);
        let text = serde_json::to_string(&list).unwrap();
        assert!(
            !text.contains("secret") && !text.contains('\u{202E}'),
            "{text}"
        );
    }

    #[test]
    fn agents_are_capped_and_descriptions_cut() {
        let many: Vec<_> = (0..MAX_AGENTS + 5)
            .map(|i| json!({"name": format!("a{i}"), "source": "project", "description": "d".repeat(500)}))
            .collect();
        let list = lists_from_start(&json!({ "agents": many })).agents.unwrap();
        assert_eq!((list.items.len(), list.hidden), (MAX_AGENTS, 5));
        assert_eq!(
            list.items[0]
                .description
                .as_deref()
                .map(|d| d.chars().count()),
            Some(MAX_AGENT_DESCRIPTION)
        );
        assert_eq!(lists_from_start(&json!({"agents":[]})).agents, None);
        assert_eq!(lists_from_start(&json!({"agents":"x"})).agents, None);
    }

    #[test]
    fn an_agent_description_never_reaches_debug_output() {
        let start = json!({"agents":[{"name":"a","source":"user","description":"secret words"}]});
        let lists = lists_from_start(&start);
        let shown = format!("{lists:?}");
        assert!(
            !shown.contains("secret words") && !shown.contains("\"a\""),
            "{shown}"
        );
    }
}
