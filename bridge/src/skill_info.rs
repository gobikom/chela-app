//! The description of one skill, read from its own file for the details view (D2).
//!
//! Where chela finds a skill is fixed (chela `crates/chela-kernel/src/skills.rs`, `discover_in_dir`):
//! `project_skills` is `.claude/skills/<name>/SKILL.md`; `project_commands` is
//! `.claude/commands/<name>.md`, or `.claude/commands/<ns>/<stem>.md` for the name `<ns>:<stem>`.
//! Only the task's launch-pinned folder is read (a skill chela found in a parent folder is not
//! reachable from the pin, so it has no description here). The UI sends a skill name that must be
//! in the list chela reported; this module builds the paths from that name, so no path ever comes
//! from the UI and none goes back.
//!
//! Every file read goes through [`crate::preview::read`]: a descent from the pin that follows no
//! link, only a regular file, at most 64 KiB of UTF-8 text. What leaves is the `description:` line
//! of the frontmatter, reduced to characters that draw as themselves and cut to
//! [`MAX_DESCRIPTION_CHARS`]. Nothing is logged here (rule #21).
use crate::{preview::Refusal, protocol::SkillSource, snapshot::Pin};

/// The most characters of a description kept.
pub(crate) const MAX_DESCRIPTION_CHARS: usize = 500;

/// The relative paths chela may have loaded `name` from, most likely first. `Other` has none.
pub(crate) fn candidates(name: &str, source: SkillSource) -> Vec<String> {
    match source {
        SkillSource::ProjectSkills => vec![format!(".claude/skills/{name}/SKILL.md")],
        SkillSource::ProjectCommands => {
            let mut paths = vec![format!(".claude/commands/{name}.md")];
            // `<ns>:<stem>`: the name has a `:` only where the folder ends (a folder or a file
            // name may hold a `:` itself, so every split is a candidate).
            for (at, _) in name.match_indices(':') {
                let (ns, stem) = (&name[..at], &name[at + 1..]);
                if !ns.is_empty() && !stem.is_empty() {
                    paths.push(format!(".claude/commands/{ns}/{stem}.md"));
                }
            }
            paths
        }
        SkillSource::Other => Vec::new(),
    }
}

/// The `description:` of the `---` frontmatter, as chela reads it (`parse_frontmatter`): one line,
/// optional matching quotes. A block scalar (`>`, `|`) or an empty value is no description.
pub(crate) fn description_of(content: &str) -> Option<String> {
    let trimmed = content.trim_start_matches(['\u{feff}', ' ', '\t', '\r', '\n']);
    let after_open = trimmed.strip_prefix("---")?;
    let after_open = after_open
        .strip_prefix("\r\n")
        .or_else(|| after_open.strip_prefix('\n'))
        .unwrap_or(after_open);
    let end = after_open.find("\n---")?;
    let value = after_open[..end]
        .lines()
        .find_map(|line| line.trim().strip_prefix("description:"))?
        .trim();
    let value = value
        .strip_prefix('"')
        .and_then(|v| v.strip_suffix('"'))
        .or_else(|| value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')))
        .unwrap_or(value);
    if value.is_empty() || matches!(value.chars().next(), Some('>' | '|')) {
        return None;
    }
    clean(value)
}

/// Keeps only characters that draw as themselves (no control, bidi or invisible character), folds
/// runs of spaces, and cuts at [`MAX_DESCRIPTION_CHARS`] (an ellipsis marks a cut).
fn clean(text: &str) -> Option<String> {
    let mut out = String::new();
    let mut count = 0usize;
    let mut cut = false;
    for c in text.chars().filter(|c| crate::name_chars::drawable(*c)) {
        if c == ' ' && out.ends_with(' ') {
            continue;
        }
        if count == MAX_DESCRIPTION_CHARS {
            cut = true;
            break;
        }
        out.push(c);
        count += 1;
    }
    let mut out = out.trim().to_owned();
    if out.is_empty() {
        return None;
    }
    if cut {
        out.push('…');
    }
    Some(out)
}

/// Blocking: the description of `name` below the pinned folder. `Ok` is the text; `NotFound` is
/// "no description" (no file, a file that is too large, binary, or has no description);
/// `Unavailable` is a read that could not be made.
#[cfg(unix)]
pub(crate) fn read_description(
    pin: &Pin,
    name: &str,
    source: SkillSource,
) -> Result<String, Refusal> {
    for rel in candidates(name, source) {
        #[cfg(test)]
        crate::preview::stall(&rel);
        match crate::preview::read(pin, &rel) {
            Ok(text) => return description_of(&text).ok_or(Refusal::NotFound),
            Err(Refusal::NotFound) => {}
            Err(Refusal::Unavailable | Refusal::Busy) => return Err(Refusal::Unavailable),
            // This file exists but cannot be read as text: it is the skill's file all the same.
            Err(_) => return Err(Refusal::NotFound),
        }
    }
    Err(Refusal::NotFound)
}

#[cfg(not(unix))]
pub(crate) fn read_description(_: &Pin, _: &str, _: SkillSource) -> Result<String, Refusal> {
    Err(Refusal::Unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_follow_chelas_layout() {
        assert_eq!(
            candidates("format", SkillSource::ProjectSkills),
            [".claude/skills/format/SKILL.md"]
        );
        assert_eq!(
            candidates("recap", SkillSource::ProjectCommands),
            [".claude/commands/recap.md"]
        );
        assert_eq!(
            candidates("prp-core:prp-plan", SkillSource::ProjectCommands),
            [
                ".claude/commands/prp-core:prp-plan.md",
                ".claude/commands/prp-core/prp-plan.md"
            ]
        );
        assert!(candidates("x", SkillSource::Other).is_empty());
        // A leading or trailing colon never makes an empty folder or file name.
        for path in candidates("a:", SkillSource::ProjectCommands) {
            assert!(!path.contains("//") && !path.contains("/.md"), "{path}");
        }
    }

    #[test]
    fn frontmatter_description_forms() {
        let d = |s: &str| description_of(s);
        assert_eq!(
            d("---\ndescription: Does it\n---\nbody"),
            Some("Does it".into())
        );
        assert_eq!(
            d("---\nname: x\ndescription: \"Quoted one\"\n---\n"),
            Some("Quoted one".into())
        );
        assert_eq!(
            d("---\ndescription: 'Single'\n---\n"),
            Some("Single".into())
        );
        assert_eq!(
            d("\n  ---\r\ndescription: Crlf\r\n---\r\n"),
            Some("Crlf".into())
        );
        assert_eq!(
            d("\u{feff}---\ndescription: Bom\n---\n"),
            Some("Bom".into())
        );
        assert_eq!(
            d("---\ndescription: ไทย 日本語\n---\n"),
            Some("ไทย 日本語".into())
        );
        for none in [
            "no frontmatter\ndescription: x",
            "---\nname: x\n---\n",
            "---\ndescription:\n---\n",
            "---\ndescription: >\n  folded\n---\n",
            "---\ndescription: |\n  literal\n---\n",
            "---\ndescription: x\nno closing fence",
            "",
        ] {
            assert_eq!(d(none), None, "{none:?}");
        }
        // A `description:` after the closing fence is body text.
        assert_eq!(d("---\nname: x\n---\ndescription: body\n"), None);
    }

    #[test]
    fn control_bidi_and_invisible_characters_are_dropped() {
        let raw = "---\ndescription: a\u{202e}b\u{200b}c\u{0007}d\te\u{2066}f  g\u{feff}h\n---\n";
        assert_eq!(description_of(raw), Some("abcdef gh".to_owned()));
        assert_eq!(
            description_of("---\ndescription: \u{202e}\u{0000}\n---\n"),
            None
        );
    }

    #[test]
    fn long_descriptions_are_cut_with_a_marker() {
        let at = "x".repeat(MAX_DESCRIPTION_CHARS);
        assert_eq!(
            description_of(&format!("---\ndescription: {at}\n---\n")),
            Some(at)
        );
        let over = "ก".repeat(MAX_DESCRIPTION_CHARS + 40);
        let got = description_of(&format!("---\ndescription: {over}\n---\n")).unwrap();
        assert_eq!(got.chars().count(), MAX_DESCRIPTION_CHARS + 1);
        assert!(got.ends_with('…'));
    }

    #[cfg(unix)]
    mod read {
        use super::*;
        use std::{fs, os::unix::fs::symlink, path::Path};

        fn put(root: &Path, rel: &str, body: &[u8]) {
            let path = root.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }

        fn ask(root: &Path, name: &str, source: SkillSource) -> Result<String, Refusal> {
            read_description(&Pin::at(root).unwrap(), name, source)
        }

        #[test]
        fn each_source_reads_its_own_file() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            put(
                r,
                ".claude/skills/format/SKILL.md",
                b"---\ndescription: Formats code\n---\n# x",
            );
            put(
                r,
                ".claude/commands/recap.md",
                b"---\ndescription: Recaps\n---\n",
            );
            put(
                r,
                ".claude/commands/ns/check.md",
                b"---\ndescription: Checks\n---\n",
            );
            assert_eq!(
                ask(r, "format", SkillSource::ProjectSkills),
                Ok("Formats code".into())
            );
            assert_eq!(
                ask(r, "recap", SkillSource::ProjectCommands),
                Ok("Recaps".into())
            );
            assert_eq!(
                ask(r, "ns:check", SkillSource::ProjectCommands),
                Ok("Checks".into())
            );
            // The wrong source finds nothing, and `other` never reads a file.
            assert_eq!(
                ask(r, "format", SkillSource::ProjectCommands),
                Err(Refusal::NotFound)
            );
            assert_eq!(ask(r, "format", SkillSource::Other), Err(Refusal::NotFound));
            assert_eq!(
                ask(r, "missing", SkillSource::ProjectSkills),
                Err(Refusal::NotFound)
            );
        }

        #[test]
        fn a_file_without_a_description_or_text_is_none() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            put(r, ".claude/skills/plain/SKILL.md", b"# just a heading\n");
            put(
                r,
                ".claude/skills/bin/SKILL.md",
                b"---\ndescription: x\n---\n\0",
            );
            put(r, ".claude/skills/bad/SKILL.md", &[0xff, 0xfe, 0x41]);
            for name in ["plain", "bin", "bad"] {
                assert_eq!(
                    ask(r, name, SkillSource::ProjectSkills),
                    Err(Refusal::NotFound),
                    "{name}"
                );
            }
        }

        #[test]
        fn the_size_cap_holds() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            let head = b"---\ndescription: Big\n---\n";
            let mut at = head.to_vec();
            at.resize(crate::preview::MAX_PREVIEW_BYTES, b'x');
            put(r, ".claude/skills/at/SKILL.md", &at);
            let mut over = at.clone();
            over.push(b'x');
            put(r, ".claude/skills/over/SKILL.md", &over);
            assert_eq!(ask(r, "at", SkillSource::ProjectSkills), Ok("Big".into()));
            assert_eq!(
                ask(r, "over", SkillSource::ProjectSkills),
                Err(Refusal::NotFound)
            );
        }

        #[test]
        fn a_link_is_never_followed() {
            let dir = tempfile::tempdir().unwrap();
            let outside = tempfile::tempdir().unwrap();
            let r = dir.path();
            put(
                outside.path(),
                "SKILL.md",
                b"---\ndescription: Outside\n---\n",
            );
            fs::create_dir_all(r.join(".claude/skills")).unwrap();
            // The skill folder is a link out; so is the file; so is `.claude` itself.
            symlink(outside.path(), r.join(".claude/skills/dirlink")).unwrap();
            put(r, ".claude/skills/filelink/.keep", b"");
            symlink(
                outside.path().join("SKILL.md"),
                r.join(".claude/skills/filelink/SKILL.md"),
            )
            .unwrap();
            assert_eq!(
                ask(r, "dirlink", SkillSource::ProjectSkills),
                Err(Refusal::NotFound)
            );
            assert_eq!(
                ask(r, "filelink", SkillSource::ProjectSkills),
                Err(Refusal::NotFound)
            );
            let other = tempfile::tempdir().unwrap();
            symlink(outside.path(), other.path().join(".claude")).unwrap();
            assert_eq!(
                ask(other.path(), "x", SkillSource::ProjectSkills),
                Err(Refusal::NotFound)
            );
        }

        #[test]
        fn a_name_cannot_walk_out_of_the_folder() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            put(r, "secret/SKILL.md", b"---\ndescription: Hidden\n---\n");
            // Names are checked on the wire (`name_ok`); the reader refuses a dot part anyway.
            for name in ["..", "../..", "a/../../secret", "."] {
                assert_eq!(
                    ask(r, name, SkillSource::ProjectSkills),
                    Err(Refusal::NotFound),
                    "{name}"
                );
            }
        }
    }
}
