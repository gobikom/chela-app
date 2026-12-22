# Plan: Customize > Skills: grouping (G-A) and details (D2)

Approved mockup: `m-skills-connectors.html` (owner picked G-A grouping and D2 details).

## What chela does (source of truth: chela `crates/chela-kernel/src/skills.rs`)

`SkillRegistry::discover(cwd)` walks from the task folder up to the nearest `.git`, per directory:

| `source` | File | Name |
|---|---|---|
| `project_commands` | `.claude/commands/<stem>.md` (skills.rs:188-209) | `<stem>` |
| `project_commands` | `.claude/commands/<ns>/<stem>.md` (skills.rs:210-246) | `<ns>:<stem>` |
| `project_skills` | `.claude/skills/<dir>/SKILL.md` (skills.rs:260-290) | `<dir>` |

The description is the `description:` line of the `---` frontmatter, one line, optional matching quotes
(`parse_frontmatter`, skills.rs:329-367). A closer folder shadows a parent. `other` has no known file.

## Design

1. **Grouping (UI, no wire change).** `Skills.tsx` groups `skillList.items` by `source` (order: project_skills,
   project_commands, other; empty groups left out). Each group is a disclosure button (`aria-expanded`) with a neutral
   `Badge` count; "other" starts collapsed. Names in `<bdi dir="ltr">`. `SHOW_SKILL_NAMES = true`.
2. **Details (D2).** A row is a button that opens an in-panel details view (Back = ghost Button; focus to the name on
   open, back to the row on close; Esc = Back). Shows name, source, fixed "where it comes from" text, and the description.
3. **Wire.** New command `skill_info {id, name}` and event `skill_info {id, status: ok|none|unavailable, description?}`.
   The UI sends only a name; the bridge looks the name up in the list chela sent at `process_start` (so it knows the
   source), and builds the candidate paths itself. No path ever comes from the UI and none goes back.
4. **Bridge read (`bridge/src/skill_info.rs`).** Reuses `preview::read` (handle-based descent from the launch-pinned
   folder, no link followed, 64 KiB cap, NUL/UTF-8 check, still-there recheck) on its own bounded thread
   (`preview::start_job`, one in flight per task, 2 overall, wait bound). Parses the frontmatter like chela, strips
   everything that is not `name_chars::drawable`, caps at 500 chars. Only the description text leaves. `other`, an
   unlisted name, a missing file or a missing description -> `none`. Busy / pin missing / timeout -> `unavailable`.
   Read-only like `preview`: chela's stop does not refuse it; the task's close does (also withheld at the socket write).
   Logs: fixed lines only (`tracing::debug!("skill info refused")` with a fixed code), never name, path or text.
5. **Limit.** A skill that chela found in a parent folder of the task folder (chela walks up to `.git`) is not under the
   pinned folder, so it reads as `none` ("No description"). Stated honestly in the details text.
6. **UI state.** Per-task store fields `skillDetail` and `skillOut`; `skillAsk(name)` sets loading; the client subscribes
   to the store and sends the one request when a socket is open (else `unavailable`); a reply with the request's id
   settles it. Unreadable `skill_info` frames carrying the id settle as `unavailable`.
7. **i18n.** en / th / ja / zh-Hans for every new string.

## Tests

- Rust unit: candidates, frontmatter parse, sanitise + cap, read (inside ok, traversal refused, symlink refused,
  size cap, missing), command parse, wire fixtures, lifecycle request (ok / none / unavailable / closing).
- UI unit: grouping, details states (loaded / none / error / loading), protocol classify, store, i18n parity.
- Contract fixtures: `skill_info_command.json`, `skill_info_ok.json`, `skill_info_none.json`.
- e2e `ui/e2e/skills.spec.ts`: keyboard open details, Back, Esc; axe clean; light and dark. Waits on events only.
