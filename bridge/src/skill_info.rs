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
use crate::{
    preview::{FileStamp, Refusal},
    protocol::SkillSource,
    snapshot::Pin,
};

/// The most characters of a description kept.
pub(crate) const MAX_DESCRIPTION_CHARS: usize = 500;

/// Every spelling of the `md` extension chela accepts (`eq_ignore_ascii_case("md")`, skills.rs
/// `has_md_extension`): a case-sensitive disk can hold any of them.
const MD: [&str; 4] = ["md", "mD", "Md", "MD"];

/// Every relative path chela's `discover_in_dir` (chela-kernel skills.rs) could have loaded `name`
/// from, below the one folder the task was started in. `project_skills` is
/// `.claude/skills/<name>/SKILL.md` (the file name is exact). `project_commands` is a flat
/// `.claude/commands/<name>.<md>` (the stem is the whole name, a `:` included) or
/// `.claude/commands/<ns>/<stem>.<md>` for the name `<ns>:<stem>`, one candidate per `:` in the
/// name (a folder or a stem may hold a `:` itself). `Other` has none.
///
/// More than one existing file can map to a name (`a:b.md` and `a/b.md`, or `x.md` and `x.MD`):
/// chela keeps whichever its directory listing met first, and the app cannot know which, so
/// [`read_description`] answers "no description" for that name rather than guess.
///
/// chela also walks up to the nearest `.git`; the folder it starts in comes first and a closer
/// folder shadows a parent (`discover_in_dir`, `entry().or_insert`). The app reads only the launch
/// folder, so what it shows must be what chela loaded: [`snapshot_launch`] records, when the task
/// starts, which candidate files existed (identity, modified time, size), and a description is
/// returned only for a file that is still exactly that one. A skill chela got from a parent
/// folder had no candidate at launch, and a file added or changed since is not trusted: both read
/// as "no description", with the details view's fixed hint.
pub(crate) fn candidates(name: &str, source: SkillSource) -> Vec<String> {
    match source {
        SkillSource::ProjectSkills => vec![format!(".claude/skills/{name}/SKILL.md")],
        SkillSource::ProjectCommands => {
            let mut stems = vec![(String::new(), name.to_owned())];
            for (at, _) in name.match_indices(':') {
                let (ns, stem) = (&name[..at], &name[at + 1..]);
                if !ns.is_empty() && !stem.is_empty() {
                    stems.push((format!("{ns}/"), stem.to_owned()));
                }
            }
            stems
                .iter()
                .flat_map(|(dir, stem)| {
                    MD.iter()
                        .map(move |ext| format!(".claude/commands/{dir}{stem}.{ext}"))
                })
                .collect()
        }
        SkillSource::Other => Vec::new(),
    }
}

/// chela's `strip_yaml_quotes`: one matching pair of quotes.
fn strip_quotes(value: &str) -> (&str, bool) {
    value
        .strip_prefix('"')
        .and_then(|v| v.strip_suffix('"'))
        .or_else(|| value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')))
        .map_or((value, false), |v| (v, true))
}

/// The `description:` of the `---` frontmatter, selected exactly as chela's `parse_frontmatter`
/// does: the file must start (after leading whitespace) with `---`, the block ends at the first
/// `\n---`, and of the `description:` lines the last non-empty value wins. One difference, on
/// purpose: an unquoted lone YAML block indicator (`>`, `|`, `>-`, ...) is not a description, it
/// only introduces lines the one-line reader never sees; a quoted `"> note"` is kept.
pub(crate) fn description_of(content: &str) -> Option<String> {
    let trimmed = content.trim_start();
    if !trimmed.starts_with("---") {
        return None;
    }
    let after_open = &trimmed[3..];
    let after_open = after_open.strip_prefix('\n').unwrap_or(after_open);
    let closing = after_open.find("\n---")?;
    let mut found = None;
    for line in after_open[..closing].lines() {
        let Some(rest) = line.trim().strip_prefix("description:") else {
            continue;
        };
        let (value, quoted) = strip_quotes(rest.trim());
        let indicator = !quoted && matches!(value, ">" | "|" | ">-" | "|-" | ">+" | "|+");
        if !value.is_empty() && !indicator {
            found = Some(value);
        }
    }
    clean(found?)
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

/// What the launch folder held for each listed skill when the task started: the distinct files
/// (by identity) among its candidates, with their stamps. An empty entry: no candidate, so chela
/// loaded the skill from elsewhere (a parent folder).
pub(crate) type Launch = std::collections::HashMap<String, Vec<FileStamp>>;

/// The distinct files among `name`'s candidates, as they are now (stat only, no content). Case-
/// insensitive disks give one file for every spelling of `md`: one identity, one entry.
#[cfg(unix)]
fn stamps(pin: &Pin, name: &str, source: SkillSource) -> Result<Vec<(String, FileStamp)>, Refusal> {
    let mut out: Vec<(String, FileStamp)> = Vec::new();
    for rel in candidates(name, source) {
        match crate::preview::stamp(pin, &rel) {
            Ok(stamp) if out.iter().all(|(_, seen)| seen.id != stamp.id) => out.push((rel, stamp)),
            Ok(_) | Err(Refusal::NotFound) => {}
            Err(other) => return Err(other),
        }
    }
    Ok(out)
}

/// Called once when the task starts, on the listed skills (at most [`crate::start_lists::MAX_SKILLS`]).
/// A pin that cannot be walked gives an empty snapshot: every skill then reads as no description.
pub(crate) fn snapshot_launch(pin: &Pin, items: &[crate::protocol::SkillItem]) -> Launch {
    #[cfg(unix)]
    {
        items
            .iter()
            .take(crate::start_lists::MAX_SKILLS)
            .filter(|item| item.source != SkillSource::Other)
            .filter_map(|item| {
                let found = stamps(pin, &item.name, item.source).ok()?;
                Some((
                    item.name.clone(),
                    found.into_iter().map(|(_, s)| s).collect(),
                ))
            })
            .collect()
    }
    #[cfg(not(unix))]
    {
        let _ = (pin, items);
        Launch::new()
    }
}

/// Blocking: the description of `name` below the pinned folder. `Ok` is the text; `NotFound` is
/// "no description": no candidate file at launch (the skill came from a parent folder), a file
/// added, replaced or modified since launch, several different files that could be the skill, or a
/// file that is too large, binary, or without a description; `Unavailable` is a read that could not
/// be made.
#[cfg(unix)]
pub(crate) fn read_description(
    pin: &Pin,
    name: &str,
    source: SkillSource,
    launch: &Launch,
) -> Result<String, Refusal> {
    // Exactly one file could be the skill at launch; anything else is no description.
    let [at_launch] = launch.get(name).map(Vec::as_slice).unwrap_or_default() else {
        return Err(Refusal::NotFound);
    };
    let mut found: Vec<(String, FileStamp)> = Vec::new();
    for rel in candidates(name, source) {
        #[cfg(test)]
        crate::preview::stall(&rel);
        match crate::preview::read_stamped(pin, &rel) {
            Err(Refusal::NotFound) => {}
            Err(Refusal::Unavailable | Refusal::Busy) => return Err(Refusal::Unavailable),
            // A file that exists but cannot be read as text is still a candidate (and not the skill's text).
            Err(_) => return Err(Refusal::NotFound),
            Ok((text, stamp)) => {
                if found.iter().all(|(_, seen)| seen.id != stamp.id) {
                    found.push((text, stamp));
                }
            }
        }
    }
    match found.as_slice() {
        // The one file, exactly as it was when the task started.
        [(text, stamp)] if stamp == at_launch => description_of(text).ok_or(Refusal::NotFound),
        _ => Err(Refusal::NotFound),
    }
}

#[cfg(not(unix))]
pub(crate) fn read_description(
    _: &Pin,
    _: &str,
    _: SkillSource,
    _: &Launch,
) -> Result<String, Refusal> {
    Err(Refusal::Unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_follow_chelas_layout() {
        let ext = |stem: &str| -> Vec<String> {
            ["md", "mD", "Md", "MD"]
                .iter()
                .map(|e| format!("{stem}.{e}"))
                .collect()
        };
        assert_eq!(
            candidates("format", SkillSource::ProjectSkills),
            [".claude/skills/format/SKILL.md"]
        );
        assert_eq!(
            candidates("recap", SkillSource::ProjectCommands),
            ext(".claude/commands/recap")
        );
        let mut want = ext(".claude/commands/prp-core:prp-plan");
        want.extend(ext(".claude/commands/prp-core/prp-plan"));
        assert_eq!(
            candidates("prp-core:prp-plan", SkillSource::ProjectCommands),
            want
        );
        // Two colons: every split is a folder / stem pair.
        let two = candidates("a:b:c", SkillSource::ProjectCommands);
        for path in ["a:b:c.md", "a/b:c.md", "a:b/c.MD"] {
            assert!(two.contains(&format!(".claude/commands/{path}")), "{path}");
        }
        assert!(candidates("x", SkillSource::Other).is_empty());
        // A leading or trailing colon never makes an empty folder or file name.
        for path in candidates("a:", SkillSource::ProjectCommands) {
            assert!(
                !path.contains("//") && !path.contains("/.m") && !path.contains("/."),
                "{path}"
            );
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
            d("---\ndescription: ไทย 日本語\n---\n"),
            Some("ไทย 日本語".into())
        );
        for none in [
            "no frontmatter\ndescription: x",
            "---\nname: x\n---\n",
            "---\ndescription:\n---\n",
            "---\ndescription: >\n  folded\n---\n",
            "---\ndescription: |-\n  literal\n---\n",
            "---\ndescription: x\nno closing fence",
            // chela does not strip a byte-order mark, so it sees no frontmatter either.
            "\u{feff}---\ndescription: Bom\n---\n",
            "",
        ] {
            assert_eq!(d(none), None, "{none:?}");
        }
        // A `description:` after the closing fence is body text.
        assert_eq!(d("---\nname: x\n---\ndescription: body\n"), None);
    }

    /// Parity with chela's `parse_frontmatter`: the last non-empty value wins, an empty one never
    /// replaces it, and a quoted value that starts with `>` or `|` is text.
    #[test]
    fn frontmatter_selection_matches_chela() {
        let d = |s: &str| description_of(s);
        assert_eq!(
            d("---\ndescription: First\ndescription: Second\n---\n"),
            Some("Second".into())
        );
        assert_eq!(
            d("---\ndescription: Real\ndescription:\n---\n"),
            Some("Real".into())
        );
        assert_eq!(
            d("---\ndescription:\ndescription: Later\n---\n"),
            Some("Later".into())
        );
        assert_eq!(
            d("---\ndescription: \"> quoted\"\n---\n"),
            Some("> quoted".into())
        );
        assert_eq!(
            d("---\ndescription: '| pipe'\n---\n"),
            Some("| pipe".into())
        );
        assert_eq!(d("---\ndescription: > note\n---\n"), Some("> note".into()));
        assert_eq!(
            d("---\ndescription: Real\ndescription: >\n---\n"),
            Some("Real".into())
        );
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

        fn item(name: &str, source: SkillSource) -> crate::protocol::SkillItem {
            crate::protocol::SkillItem {
                name: name.into(),
                source,
            }
        }

        /// The launch snapshot of `root` as it is now, for the listed skill `name`.
        fn launch(root: &Path, name: &str, source: SkillSource) -> Launch {
            snapshot_launch(&Pin::at(root).unwrap(), &[item(name, source)])
        }

        /// A task that starts now and is asked at once: nothing changed since launch.
        fn ask(root: &Path, name: &str, source: SkillSource) -> Result<String, Refusal> {
            let at_launch = launch(root, name, source);
            read_description(&Pin::at(root).unwrap(), name, source, &at_launch)
        }

        fn ask_later(
            root: &Path,
            name: &str,
            source: SkillSource,
            at_launch: &Launch,
        ) -> Result<String, Refusal> {
            read_description(&Pin::at(root).unwrap(), name, source, at_launch)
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
        fn several_files_that_could_be_the_skill_are_ambiguous() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            let body = |d: &str| format!("---\ndescription: {d}\n---\n");
            // A flat `a:b.md` and a namespaced `a/b.md`.
            put(r, ".claude/commands/a:b.md", body("flat").as_bytes());
            put(r, ".claude/commands/a/b.md", body("namespaced").as_bytes());
            // `x.md` and `x.MD` (two files on a case-sensitive disk).
            put(r, ".claude/commands/x.md", body("lower").as_bytes());
            let upper = r.join(".claude/commands/x.MD");
            fs::write(&upper, body("upper")).unwrap();
            let case_sensitive = fs::read_dir(r.join(".claude/commands"))
                .unwrap()
                .filter(|e| {
                    e.as_ref()
                        .unwrap()
                        .file_name()
                        .to_string_lossy()
                        .starts_with("x.")
                })
                .count()
                == 2;
            assert_eq!(
                ask(r, "a:b", SkillSource::ProjectCommands),
                Err(Refusal::NotFound)
            );
            if case_sensitive {
                assert_eq!(
                    ask(r, "x", SkillSource::ProjectCommands),
                    Err(Refusal::NotFound)
                );
            }
            // The unambiguous spellings read: `.MD` alone, and a namespaced file alone.
            put(r, ".claude/commands/only.MD", body("shouting").as_bytes());
            put(r, ".claude/commands/ns/solo.md", body("alone").as_bytes());
            assert_eq!(
                ask(r, "only", SkillSource::ProjectCommands),
                Ok("shouting".into())
            );
            assert_eq!(
                ask(r, "ns:solo", SkillSource::ProjectCommands),
                Ok("alone".into())
            );
            // Two spellings: one file on a case-insensitive disk (reads), two files on a case-sensitive one (ambiguous).
            put(r, ".claude/commands/same.md", body("one").as_bytes());
            fs::write(r.join(".claude/commands/same.Md"), body("one")).unwrap();
            let one_file = {
                use std::os::unix::fs::MetadataExt;
                let (a, b) = (
                    fs::metadata(r.join(".claude/commands/same.md")).unwrap(),
                    fs::metadata(r.join(".claude/commands/same.Md")).unwrap(),
                );
                (a.dev(), a.ino()) == (b.dev(), b.ino())
            };
            let want = if one_file {
                Ok("one".into())
            } else {
                Err(Refusal::NotFound)
            };
            assert_eq!(ask(r, "same", SkillSource::ProjectCommands), want);
        }

        const SKILL: SkillSource = SkillSource::ProjectSkills;
        const DOC: &[u8] = b"---\ndescription: Original\n---\n";

        #[test]
        fn an_unchanged_file_keeps_its_description() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            put(r, ".claude/skills/format/SKILL.md", DOC);
            let at_launch = launch(r, "format", SKILL);
            assert_eq!(
                ask_later(r, "format", SKILL, &at_launch),
                Ok("Original".into())
            );
        }

        #[test]
        fn a_file_added_after_launch_is_not_trusted() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            // At launch the folder held nothing for `format`: chela got it from a parent folder.
            let at_launch = launch(r, "format", SKILL);
            put(r, ".claude/skills/format/SKILL.md", DOC);
            assert_eq!(
                ask_later(r, "format", SKILL, &at_launch),
                Err(Refusal::NotFound)
            );
            // The same for a command, and for a skill the snapshot never heard of.
            let cmd = launch(r, "recap", SkillSource::ProjectCommands);
            put(r, ".claude/commands/recap.md", DOC);
            assert_eq!(
                ask_later(r, "recap", SkillSource::ProjectCommands, &cmd),
                Err(Refusal::NotFound)
            );
            assert_eq!(
                ask_later(r, "format", SKILL, &Launch::new()),
                Err(Refusal::NotFound)
            );
        }

        #[test]
        fn a_file_modified_or_replaced_after_launch_is_not_trusted() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            put(r, ".claude/skills/format/SKILL.md", DOC);
            put(r, ".claude/skills/swap/SKILL.md", DOC);
            let at_launch = launch(r, "format", SKILL);
            let swap = launch(r, "swap", SKILL);
            // A different size is a different file state, whatever the clock says.
            fs::write(
                r.join(".claude/skills/format/SKILL.md"),
                b"---\ndescription: Edited later\n---\n",
            )
            .unwrap();
            assert_eq!(
                ask_later(r, "format", SKILL, &at_launch),
                Err(Refusal::NotFound)
            );
            // Replaced by another file (a new inode) with the same size.
            let path = r.join(".claude/skills/swap/SKILL.md");
            fs::remove_file(&path).unwrap();
            fs::write(&path, DOC).unwrap();
            assert_eq!(ask_later(r, "swap", SKILL, &swap), Err(Refusal::NotFound));
        }

        #[test]
        fn a_launch_with_several_files_is_ambiguous() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            put(r, ".claude/commands/a:b.md", DOC);
            put(r, ".claude/commands/a/b.md", DOC);
            let both = launch(r, "a:b", SkillSource::ProjectCommands);
            assert_eq!(both["a:b"].len(), 2);
            assert_eq!(
                ask_later(r, "a:b", SkillSource::ProjectCommands, &both),
                Err(Refusal::NotFound)
            );
        }

        #[test]
        fn the_snapshot_is_capped_and_skips_other() {
            let dir = tempfile::tempdir().unwrap();
            let r = dir.path();
            let items: Vec<_> = (0..crate::start_lists::MAX_SKILLS + 20)
                .map(|n| item(&format!("s{n}"), SKILL))
                .chain([item("o", SkillSource::Other)])
                .collect();
            let at_launch = snapshot_launch(&Pin::at(r).unwrap(), &items);
            assert_eq!(at_launch.len(), crate::start_lists::MAX_SKILLS);
            assert!(!at_launch.contains_key("o"));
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
