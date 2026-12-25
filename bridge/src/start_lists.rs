//! The optional skill names and instruction summary in chela's `process_start` (chela main, after
//! 1.55; #222, #224). Both are read by presence: an older chela that omits them gives `None`, and
//! nothing is invented. Only checked, closed data survives: a skill name that passes
//! [`name_ok`], a source and instruction kind from a closed set, and small counts. A path, file
//! content or any other string in the frame is never read, kept or logged (rule #21).
use crate::{
    lifecycle::MAX_COUNT,
    protocol::{InstructionKind, InstructionRow, SkillItem, SkillList, SkillSource},
};
use serde_json::Value;

/// The most skill names kept; the rest count as hidden.
pub const MAX_SKILLS: usize = 200;

/// What `process_start` listed beyond the counts. Only [`lists_from_start`] makes one.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Lists {
    pub(crate) skills: Option<SkillList>,
    pub(crate) instructions: Option<Vec<InstructionRow>>,
    /// This chela loads a skill named in a prompt's `skill` (from its `process_start.version`); false when
    /// the version is missing, odd or older. Only a yes/no leaves `process_start`, never the version text.
    pub(crate) skill_prompts: bool,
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

/// The [`Lists`] in chela's `process_start`; both `None` for a chela that sends neither.
pub(crate) fn lists_from_start(start: &Value) -> Lists {
    Lists {
        skills: skills(start),
        instructions: instructions(start),
        skill_prompts: start["version"]
            .as_str()
            .is_some_and(crate::wire::supports_skill_prompts),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
}
