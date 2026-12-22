---
status: pending
runner: cargo (bridge, desktop/src-tauri) + pnpm (ui)
mode: full
issue: gobikom/chela-app#476
branch: fix/476-qa-followups (from origin/main 54cdc3d = 0.16.0)
---

# Plan: 0.16.0 QA follow-ups (#476): real tool names, command rows, failure reasons, provider chip, signed-in card, nonfatal-error noise, API keys in a per-user file

> Plans are written by the orchestrator (psak) and peer-reviewed before implementation; implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.

## 1. Summary

One PR (owner asked for one, even past 800 lines) that:

1. Maps chela's **real** tool names (chela-pub `crates/chela-tools/src`) in `bridge/src/tool_detail.rs`, so rows stop reading "Used a tool"; chela bookkeeping tools are not shown at all; structured subjects for `read_files` (count / basename), `http_fetch` (host), `skill` (skill name), `x_search` (fixed "X").
2. Command rows say **"Ran <program>"** and expand on click to show the full command, carried in a separate bounded optional wire field that is never logged or written anywhere.
3. Failed rows say **why** with fixed codes: "Command failed (exit 2)", "Command timed out", "Blocked by Safety", "Tool failed".
4. #476 items: composer model chip uses the Settings provider letters (ChatGPT = "G"); a "Signed in" subscription card hides the Terminal how-to behind a "Sign in again" disclosure; model-facing chela notes no longer show as "chela reported a nonfatal error"; "Jump to latest" never wraps.
5. API keys move from the macOS Keychain to `api-keys.json` in the app's per-user data dir (0600 file / 0700 dir on Unix, per-user `%APPDATA%` ACL on Windows), atomic replace, one-time best-effort Keychain migration on macOS.

## 2. User Story

As a person using chela app on my own computer,
I want each step row to say what chela actually did (and why it failed), the chip and cards to look like Settings, no scary notices on a good turn, and my API key to save reliably,
so that I can follow and trust what chela did without reading logs, and saving a key works even where the Keychain is unavailable.

## 3. Problem / Solution Statements

| # | Problem (testable) | Solution (testable) |
|---|---|---|
| P1 | `kind_of("grep_search")`, `("glob_search")`, `("http_fetch")`, `("read_files")`, `("report_phase")`… → `Other` (bridge/src/tool_detail.rs:60-74) so rows read "Used a tool". | Every name in chela-tools' registry maps to a non-`Other` kind or to the quiet list; a test fails when a registry name is unmapped. |
| P2 | A command row says only "Ran a command" and nothing opens (TurnSteps.tsx:36 "nothing in it opens"). | Row says "Ran git"; click expands the full command (≤2,000 chars + "…"), app-only. |
| P3 | A failed row says "Command failed"/"Tool failed" with no reason; `tool_finished.code` is only ok/error/blocked. | Fixed reason codes (`exit` + number, `timeout`, `interrupted`, `blocked`) → "Command failed (exit 2)", "Command timed out", "Blocked by Safety". |
| P4a | Composer chip tile = `t("ai.provider.chatgpt").charAt(0)` (ModelChip.tsx:55-72) ≠ Settings mark "G" (AiServices.tsx:100). | One exported provider-letter map used by both. |
| P4b | Signed-in ChatGPT/Grok card still shows `DeviceSteps` (AiServices.tsx:247-248). | When live state is `signed_in`, steps sit inside a closed `Disclosure` "Sign in again". |
| P4c | Bridge turns every non-fatal chela `error` into Activity `upstream_warning` (session.rs:488-492), incl. chela kernel notes `goal_nudge` / `unplanned_edit_warning` that are addressed to the model (chela-kernel conversation.rs:7434-7472) and `provider_warning` (transient provider diagnostics). | Those codes are quiet: no Activity row; the fixed code is logged at debug level only. Other non-fatal codes keep the Activity row. |
| P4d | "Jump to latest" wraps to 3 lines (Chat.tsx:505). | `Button` base gets `whitespace-nowrap` (primitive fix, not a className hack). |
| P5 | Keys live only in the macOS Keychain; under a HOME without a default keychain, Save fails (issue item 4). | Keys in `<app_data_dir>/api-keys.json`, owner-only, atomic; old Keychain item migrated once. |

## 4. Invariant

Invariant (secrets + rule #21): **a saved API key value and a full command text never appear in a log line, a `Debug` rendering, an error text, argv, `config.json`/`preferences.json`, or any file the app writes other than `api-keys.json` (keys) — and nothing at all is written in the user's project folder.**

Verified by:
- `keys::tests::debug_redacts` (existing) + new `file_store_debug_and_errors_hold_no_value` (format `{:?}` of store, errors, Snapshot; assert no key substring).
- New `tool_detail::tests::command_text_debug_is_redacted` (`format!("{:?}", UiEvent::ToolStarted{..})` has no command text).
- New `session::tests::quiet_nonfatal_codes_log_only_the_code` (tracing capture via existing test pattern, or assert no Activity and no Diagnostic event).
- New `keys::tests::file_lives_in_the_given_dir_only` (temp dir as app data dir; after save/delete only `api-keys.json` exists there; project dir untouched).
- `rule21_markers` contract fixture (existing) extended with a bash command containing the marker → marker appears only in the `command` field of `tool_started`, never in `detail.subject` unless it is the program token.

Invariant coverage table (advisory):

| Arm | Expected | Test id | Mutation that turns it red |
|---|---|---|---|
| key in Debug | `ApiKey(****)` | `debug_redacts` | derive Debug on ApiKey |
| key in file store errors | fixed `KeyError` only | `file_store_debug_and_errors_hold_no_value` | put io::Error text into KeyError |
| command in Debug | `CommandText(..)` | `command_text_debug_is_redacted` | `#[derive(Debug)]` on CommandText |
| command in subject | program token only | `command_subject_is_the_program_only` | return first 40 chars of command |
| quiet notice | no Activity | `quiet_nonfatal_codes_make_no_activity` | drop the quiet arm |
| file mode | 0600 / 0700 | `file_and_dir_are_owner_only` | remove set_permissions |

## 5. Design Alternatives

Trigger: the task changes security/secret-storage behaviour (`keys.rs`) — Design-first.

Boundary cases (all designs evaluated against THIS table):

| # | Boundary case |
|---|---|
| B1 | First save: data dir missing → created 0700, file 0600 |
| B2 | Dir exists with 0755 / file exists with 0644 → repaired to 0700 / 0600 on write |
| B3 | Crash/failure between write and rename → old file whole, no temp file left |
| B4 | Corrupt / oversized / non-object file → reads fail closed (no key, `store_unreadable`), a Save replaces it with a fresh record |
| B5 | Two saves for different providers at the same time → both keys present afterwards |
| B6 | `api-keys.json` is a symlink or not a regular file → not followed for reading; Save replaces the link itself |
| B7 | Old Keychain item exists, file has no key for that provider → copied, Keychain item deleted |
| B8 | Old Keychain item exists AND file already has a key → file wins, Keychain item deleted |
| B9 | Keychain read/delete fails (locked/no keychain/denied) → nothing lost, fixed status `keychain_move_failed`, no dialog, retried next launch |
| B10 | Reads take no lock and see either the old or the new whole file |
| B11 | Windows: no Unix mode bits; per-user ACL of `%APPDATA%\<id>` |

### D1: File store behind `SecretStore`, process write-mutex, `tempfile` atomic persist (mirrors preferences.rs)
Invariant: (as section 4)
| Boundary case | Handled how | Test |
|---|---|---|
| B1 | `create_folder` with `DirBuilderExt::mode(0o700)` (preferences.rs:287-293) then `set_permissions(0o700)` | `first_save_creates_owner_only_dir_and_file` |
| B2 | on every write: `set_permissions(dir,0o700)` and after persist `set_permissions(file,0o600)` | `write_repairs_loose_modes` |
| B3 | `NamedTempFile::new_in(dir)` + `sync_all` + `persist` (preferences.rs:270-284); `discard` on failure | `failed_persist_keeps_old_file_and_no_temp` (inject persist failure like `save_with`) |
| B4 | size cap 64 KiB, `serde_json` object with `version:1`, `keys` map of known providers; else `StoreUnreadable`; `set` on unreadable starts from empty record | `corrupt_file_reads_fail_closed_and_save_replaces_it` |
| B5 | `static WRITE: Mutex<()>` around read-modify-write | `concurrent_saves_keep_both_keys` (2 threads, Barrier, join — no sleeps) |
| B6 | `symlink_metadata().file_type().is_file()` before read; `persist` renames over the link | `symlink_is_not_followed` (unix) |
| B7/B8/B9 | `migrate_from_keychain(file, keychain)` generic over two `SecretStore`s | `migration_copies_then_deletes`, `migration_keeps_file_key`, `migration_failure_is_a_status` (two `MemoryStore`s) |
| B10 | no lock on `get`; rename is atomic | `reads_see_whole_records` (reader thread loops over N saves; every read parses) |
| B11 | documented; mode code `#[cfg(unix)]` | doc + `#[cfg(windows)]` compile only |
Est. changed lines: ~520 (keys.rs ~+200/-60, keys/tests.rs ~+220, ai_services.rs ~+30, run.rs/lib.rs ~+25, UI/i18n/docs ~+60) · Files: keys.rs, keys/tests.rs, ai_services.rs, ai_services/tests.rs, run.rs, lib.rs, Cargo.toml(no change), ai-services.ts, AiLive.tsx, AiServices.tsx, 4 i18n, AGENTS.md, README.md
Covers all boundary cases: yes
Channels trusted: file on disk (`api-keys.json`), OS user account (dir ACL)

### D2: One file per provider (`keys/anthropic`, …), no read-modify-write
Same modes/atomic rename per file.
Covers all boundary cases: yes (B5 trivially, no mutex)
Est. changed lines: ~560 (directory listing, per-file corrupt handling, snapshot reads 3 files, migration per file) · Files: same set
Channels trusted: files on disk (3 files + dir), OS user account

### D3: Keep Keychain primary, fall back to file only when Keychain fails
Covers all boundary cases: no (missing: "file is the single authority" — two authorities break B10/B4 semantics and the owner decision)
Channels trusted: Keychain, file on disk

SELECTED: D1 — rule step 2 decided (D1 and D2 both cover all cases; D1 trusts fewer channels: one file vs three files + listing). Also mirrors preferences.rs (rule 5).
REJECTED: D2 — step 2 (more trusted files) and step 3 (larger). D3 — step 1 (does not satisfy the single-authority invariant).

Tool-detail / command-text design (also security-adjacent, recorded briefly):
- **Wire shape chosen**: `tool_started` gets an optional top-level `command` (string, ≤2,000 chars + "…"), separate from `detail`, only for kind `command`. Not inside `ToolDetail`, so `detail` keeps its "structured fields only" rule and the UI's `readToolDetail` stays strict.
- **Rejected**: sending the command only on demand (a new `command` request): needs a new request type, the bridge would have to keep inputs keyed by id across turns; more code, same exposure.
- **Exit code**: chela's wire `tool_result` has no structured exit code (chela-transport lib.rs:193-198: `id, output, is_error`). The bash output is `serde_json::to_string_pretty(BashCommandOutput)` (chela-context render.rs:125-131) whose `returnCodeInterpretation` is `exit_code:N` / `signal:N` / `timeout` / `interrupted` / `output_limit` / … (chela-tools bash.rs:1470-1489, 1674-1678). The bridge parses `output` **only for `bash`, only when ≤ 64 KiB and it parses whole as a JSON object**, reads ONLY that one key and maps it to a closed set; anything else → plain `error`. No output text crosses. A chela issue should ask for a structured status on `tool_result` (follow-up, not in this PR).

## 6. Metadata

| Field | Value |
|---|---|
| Type | BUG_FIX + ENHANCEMENT |
| Complexity | HIGH (3 packages, wire change, secret storage change) |
| Systems | bridge (Rust), desktop/src-tauri (Rust/Tauri 2), ui (React 18 + Vite + vitest + Playwright), contract fixtures, docs |
| Tasks | 16 |
| Runner | cargo (Rust) / pnpm (ui; pnpm-lock.yaml) |
| Type Check | `cd ui && pnpm tsc --noEmit` |
| Lint | `cd bridge && cargo clippy --locked --all-targets -- -D warnings`; `cd desktop/src-tauri && cargo clippy --locked --all-targets -- -D warnings`; `cd ui && pnpm lint` |
| Test | `cd bridge && cargo test --locked`; `cd desktop/src-tauri && cargo test --locked`; `cd ui && NODE_OPTIONS=--no-experimental-webstorage node node_modules/vitest/vitest.mjs run --configLoader runner` |
| Build/E2E | `cd ui && pnpm e2e` (playwright webServer builds + `vite preview` on 127.0.0.1:4173, ui/playwright.config.ts:13-18) |
| Tier | gate — touches secret storage (keys.rs), the rule-#21 wire allowlist (tool_detail.rs) and a parser of chela output |
| Monorepo | no pnpm workspace; three independent packages |
| Size | estimate ~1,700 counted lines → over 800; ONE PR by owner decision (see §25) |

Local note: Node v26 on this Mac breaks jsdom `localStorage` (624 failures); CI uses Node 22 (.github/workflows/ui.yml:132). Run vitest with `NODE_OPTIONS=--no-experimental-webstorage` locally (verified: 3164/3164 pass). `cargo` is at `~/.cargo/bin` (not on the default PATH of agent shells): `export PATH=$HOME/.cargo/bin:$PATH`.

## 7. UX Design

```
BEFORE (turn done, expanded)                 AFTER
✓ ⌕ Searched the folder                      ✓ ⌕ Searched files
✓ ⚙ Used a tool        (read_files)          ✓ 📄 Read 3 files
✓ ⚙ Used a tool        (http_fetch)          ✓ ⌕ Fetched example.com
✓ ⚙ Used a tool        (report_phase)        (not shown, not counted)
✗ $ Command failed                           ✗ $ Command failed (exit 2): git   ▸
✓ $ Ran a command                            ✓ $ Ran npm  ▸   (click) ▾
                                                 ┌─────────────────────────────┐
                                                 │ npm run build -- --mode=dev │  (mono, wraps)
                                                 └─────────────────────────────┘
Worked for 12s · 6 steps · 1 failed          Worked for 12s · 5 steps · 1 failed

Composer chip: [c] gpt-5 · ChatGPT           [G] gpt-5 · ChatGPT
ChatGPT card (Signed in):                    ChatGPT card (Signed in):
  Open Terminal and run … [chela login codex]   ▸ Sign in again          (closed)
Activity: "chela reported a nonfatal error"  (nothing, on a good turn)
[Jump / to / latest]                         [Jump to latest]
AI services key note:                        "Saved on this computer in chela app's own
 "Saved in your Mac's Keychain. …"            settings folder, readable only by your
                                              user account. …"
```

| Location | Before | After | User action | Impact |
|---|---|---|---|---|
| Chat steps | "Used a tool" for most tools | Real verbs + subjects; bookkeeping hidden | none | Can follow the work |
| Command row | static | button row, `aria-expanded`, shows full command | click / Enter / Space | Can see exactly what ran |
| Failed row | "Command failed" | "Command failed (exit 2)" / "timed out" / "Blocked by Safety" | none | Knows why |
| Composer chip | lowercase "c" | "G" (Settings letters) | none | Consistent |
| Account card | how-to always shown | collapsed "Sign in again" when signed in | expand | Less noise |
| Activity | nonfatal note on good turn | hidden for model-facing codes | none | No false alarm |
| Key note | Keychain copy | per-user file copy (4 languages) | none | Honest |

## 8. Mandatory Reading

| P | File | Why |
|---|---|---|
| P0 | AGENTS.md (whole, 30 lines) | primitives/tokens, rule #21, Secrets section to rewrite |
| P0 | DESIGN.md rows for `Disclosure`, `RowButton`, `Button` (lines ~60-70) | primitives used |
| P0 | bridge/src/tool_detail.rs (all) | module to rewrite |
| P0 | bridge/src/session.rs:348-495 | `tool_call`/`tool_result`/`policy_block`/non-fatal `error` handling |
| P0 | bridge/src/protocol.rs:250-290 | `ToolStarted`/`ToolFinished` |
| P0 | bridge/src/turn_view.rs (all, 90 lines) | replay must carry the new fields |
| P0 | desktop/src-tauri/src/keys.rs (all) + keys/tests.rs | store to replace |
| P0 | desktop/src-tauri/src/preferences.rs:225-300 | atomic-write pattern to mirror |
| P1 | desktop/src-tauri/src/ai_services.rs:134-330, 590-625 | Reply/Status/save/remove, store construction |
| P1 | desktop/src-tauri/src/run.rs:570-595, 825-850 | `start_after_keys`, `stage_for` |
| P1 | desktop/src-tauri/src/lib.rs:44-70 | `app.path()` use at setup |
| P1 | ui/src/protocol.ts:86-110, 206-310 | `ToolDetail`, `SHAPE`, `readToolDetail` |
| P1 | ui/src/bridge/store.ts:100-110, 535-560 | `Step`, `tool_started`/`tool_finished` reducers |
| P1 | ui/src/chat/tool-labels.ts, TurnSteps.tsx, TurnSteps.test.tsx | labels + rows |
| P1 | ui/src/layout/AiServices.tsx:20-30, 92-175, 226-250; ModelChip.tsx:50-120; AiLive.tsx:70-95, 230-240 | chip/card/key UI |
| P1 | ui/src/bridge/ai-services.ts:15-110 | `KEY_PROBLEMS`, status parsing |
| P2 | chela-pub crates/chela-tools/src/lib.rs:105-700, 2935-3030; x_search.rs:40-70; bash.rs:195-235, 1470-1489 | real names + input schemas + return code strings |
| P2 | chela-pub crates/chela-kernel/src/conversation.rs:7434-7472; crates/chela/src/main.rs:3228-3240, 3850-3860 | non-fatal codes on good turns |
| P2 | contract/fixtures/synthetic/tool_detail.jsonl + .expected.jsonl, README.md | fixture to update |

External docs: `tempfile` 3 `NamedTempFile::persist` (atomic rename; on Windows uses `MoveFileExW(MOVEFILE_REPLACE_EXISTING)`), `security-framework` 3 `passwords::{get,delete}_generic_password`, Tauri 2 `PathResolver::app_data_dir` (macOS `~/Library/Application Support/<identifier>`, Windows `%APPDATA%\<identifier>`, Linux `$XDG_DATA_HOME/<identifier>`).

## 9. Patterns to Mirror

| Category | SOURCE | Snippet |
|---|---|---|
| Allowlisted subject | codebase bridge/src/tool_detail.rs:84-92 | `fn plain_word(text: &str) -> Option<String> { let ok = !text.is_empty() && text.chars().count() <= WORD_MAX && text.chars().all(\|c\| c.is_ascii_alphanumeric() \|\| matches!(c, '.' \| '_' \| '+' \| '-')); ok.then(\|\| text.to_owned()) }` |
| Basename | tool_detail.rs:95-107 | `fn basename(path: &str) -> Option<String>` |
| Fixed-code tool result | session.rs:399-412 | `let code = if ok { "ok" } else { "error" }; self.finish_step(&id, ok, code); out.push(UiEvent::ToolFinished { id, ok, code: code.to_owned() });` |
| Fixed-code log only | session.rs:476 | `tracing::info!(reason = ?reason, "turn failed"); // the enum only, never the message` |
| Atomic write | desktop preferences.rs:270-284 | `let mut staged = NamedTempFile::new_in(dir)...; if write(...).is_err() { return Err(discard(staged, SaveError::Write)); } if sync(...)... persist(staged, &self.0)` |
| Owner-only dir | preferences.rs:287-293; setup_cmd.rs:1406-1414 | `DirBuilderExt::mode(&mut builder, 0o700)`; `fs::set_permissions(dir, fs::Permissions::from_mode(0o700))` |
| 0600 file | profile_lock.rs:61; run.rs:1714 | `.mode(0o600)` |
| Fixed error enum | keys.rs:66-96 | `#[serde(rename_all = "snake_case")] pub(crate) enum KeyError {..} fn code(self) -> &'static str` |
| Memory test store | keys/tests.rs:9-47 | `MemoryStore` with `failing(Some(KeyError::..))` |
| Fixed reply log | ai_services.rs:614-620 | `crate::stop_log::warning(log_line(action, reply.code()));` |
| UI step words | tool-labels.ts:39-46 | ``t(`chat.step.${kind}.${state}_with`, { subject })`` |
| UI disclosure | TurnSteps.tsx:95-104 | `<Disclosure open={open} onToggle={() => setOpen(!open)} label={...}>` |
| Mirror lists (TS↔Rust) | ui/src/protocol.test.ts:109-114 | test reads `bridge/src/codes.rs` and compares lists |
| i18n parity | ui/src/i18n/i18n.test.ts | every key in en/th/ja/zh-Hans |

## 10. Files to Change

| Action | File | Insert At / What |
|---|---|---|
| UPDATE | bridge/src/tool_detail.rs | rewrite `kind_of` (l.60-74); add `quiet(name)`, `program(command)`, `CommandText`, `command_text(name,input)`, `count` field, `WebSearch` kind, `failure(name, output)`; module doc l.1-14 |
| UPDATE | bridge/src/protocol.rs | `ToolStarted` (l.266-270) + `command: Option<CommandText>`; `ToolFinished` (l.278-282) + `exit: Option<u8>`; doc |
| UPDATE | bridge/src/turn_view.rs | `StepView` + `command`, `done: Option<(bool, String, Option<u8>)>`; replay l.45-58 |
| UPDATE | bridge/src/session.rs | l.376-430 (quiet set, command, failure reason), l.488-492 (quiet nonfatal codes); `finish_step`; tests (~l.800-1220) |
| UPDATE | bridge/src/codes.rs | `ERROR_CODES` l.10-47 add `goal_nudge`, `unplanned_edit_warning` (sorted) |
| UPDATE | contract/fixtures/synthetic/tool_detail.jsonl + .expected.jsonl, rule21_markers.jsonl + .expected.jsonl, tool_turn.* if they use `grep` | real names, new fields |
| UPDATE | ui/src/protocol.ts | `TOOL_KINDS` + `web_search`; `ToolDetail.count`; `tool_started.command` / `tool_finished.exit` in `SHAPE` + readers; `CHELA_ERROR_CODES` mirror |
| UPDATE | ui/src/bridge/store.ts | `Step` + `command?`, `reason?`; reducers l.541-557 |
| UPDATE | ui/src/chat/tool-labels.ts | NAMES fallback to real names; `SUBJECT_KINDS` + skill, web_search; count label; failure reason; `STEP_KEYS` |
| UPDATE | ui/src/chat/TurnSteps.tsx | `StepRow` expandable when `step.command` |
| UPDATE | ui/src/ui/Button.tsx | `base` + `whitespace-nowrap` (l.16-19) |
| UPDATE | ui/src/ui/ProviderTile.tsx | export `PROVIDER_LETTER: Record<Provider,string>` |
| UPDATE | ui/src/layout/AiServices.tsx | `MARK[*].text` from `PROVIDER_LETTER`; signed-in Disclosure around `DeviceSteps` |
| UPDATE | ui/src/layout/ModelChip.tsx | l.59, 72, 115 use `PROVIDER_LETTER[provider]` |
| UPDATE | ui/src/bridge/ai-services.ts, ui/src/layout/AiLive.tsx | `KEY_PROBLEMS` new codes; `notice` status; fallback code |
| UPDATE | ui/src/i18n/{en,th,ja,zh-Hans}.json | new step keys, key note/problem keys, sign_in_again, migration notice |
| UPDATE | tests: ui/src/chat/TurnSteps.test.tsx, tool-labels.test.ts, protocol.test.ts, bridge/store.test.ts, layout/AiServices.test.tsx, layout/ModelChip test (where it lives), ai-services.test.ts, a11y.test.tsx | |
| UPDATE | ui/e2e/fake-bridge.ts, chat-stream.spec.ts, ai-services.spec.ts | e2e for expand/exit/chip/disclosure |
| UPDATE | desktop/src-tauri/src/keys.rs (+ keys/tests.rs) | `FileStore`, `init(dir)`, migration; Keychain kept only for migration |
| UPDATE | desktop/src-tauri/src/ai_services.rs (+ tests) | `Status.notice`; doc wording; `keys_on` |
| UPDATE | desktop/src-tauri/src/lib.rs, run.rs | `keys::init(app_data_dir)` at setup; migration before `stage_for` |
| UPDATE | AGENTS.md (Secrets), README.md (l.5, l.116) | wording |

## 11. Integration Points

- `session.rs:376-398` `tool_call` → `tool_detail::detail(&name, input)` + new `tool_detail::command_text(&name, input)`; skip emit when `tool_detail::quiet(&name)` (insert id into `self.quiet_ids`, bounded `MAX_STEPS*4`, cleared with `steps` at `turn_start`/`turn_end`).
- `session.rs:399-412` `tool_result` → if id in `quiet_ids`: remove, still call `self.changes.on_result` (unchanged tracking), emit nothing. Else reason = `tool_detail::failure(&step_name, output)` when `!ok`.
- `session.rs:413-430` `policy_block` → quiet ids emit nothing; else code `blocked` as today.
- `session.rs:488-492` → new arm before it: `"error" if v["fatal"] == false && QUIET_NOTES.contains(code)` → `tracing::debug!(code = codes::error_code(..), "chela note")`, no event.
- `turn_view.rs:45-58` replay → carry `command` and `exit`.
- UI `protocol.ts` `SHAPE.tool_started` / `tool_finished` + new field kinds `command?` / `exit?`.
- UI `store.ts:541-557` copies `command`, sets `reason`.
- desktop `lib.rs` setup (next to `take_profile_lock`, l.44-70) → `keys::init(app.path().app_data_dir())`.
- desktop `run.rs:578-595` `start_after_keys` → in the `spawn_blocking`, first `keys::migrate_once()` (macOS), then `stage_for`.
- desktop `ai_services.rs:598-601` → `keys::default_store()` now returns the file store; `keys_on: keys::supported()` = path resolved.

## 12. NOT Building

- No live command output / tool output in the UI (deferred to gobikom/chela#386; unchanged).
- No structured exit code in chela (file a chela issue: "tool_result: add structured status/exit"); bridge parse is best-effort.
- No encryption of `api-keys.json` (owner decision: plain file, OS account boundary).
- No per-service brand colours in the composer tile: `ProviderTile` is token-only by design (ProviderTile.tsx:1-5, AGENTS "no new colour"); only the **letters** are unified. (The Settings `MARK` raw hex colours are pre-existing and untouched.)
- No change to `.github/workflows`, Safety presets, or the design-guard baselines.
- Not stripping keys from chela's tool environments (chela's issue, unchanged in AGENTS).

## 13. Step-by-Step Tasks

### Task 1 — bridge: real tool-name map + quiet list (UPDATE bridge/src/tool_detail.rs)
- IMPLEMENT `kind_of` exactly:
  | chela name | kind | subject |
  |---|---|---|
  | `bash`, `monitor_start` | Command | `program(command)` |
  | `read_file` | Read | basename(`path`) |
  | `read_files` | Read | 1 file → basename(`files[0].path`); n>1 → `count = n` (cap 1,000), no subject |
  | `edit_file`, `write_file` | Edit | basename(`path`) (+ line counts as today; note chela uses `path`, already handled) |
  | `grep_search`, `glob_search` | Search | none (pattern is free text) |
  | `http_fetch` | Web | host(`url`) |
  | `web_search` | WebSearch (new) | none |
  | `x_search`, `x_keyword_search` | WebSearch | fixed `"X"` |
  | `skill` | Skill | `plain_word(skill)` |
  | `agent`, `agent_send`, `await_reply`, `ping_reply` | Agent | none |
  | `mcp__chela__*` | Other | none |
  | `mcp__<name>__*` | Connector | name |
  | anything else | Other | none |
  Quiet (never shown, never counted): `report_phase`, `content_store`, `content_peek`, `content_load`, `wake_after`, `monitor_check`, `monitor_stop`, `agent_list`, `agent_status`. Justification: chela's own bookkeeping (phase reporting, its scratch store, timers, polling); the person did not ask for it, it carries no subject worth showing, and counting it inflated "N steps" with "Used a tool". A failure of one is handled by the model itself and is not a failure of the person's task.
  Drop guessed names (`shell`, `run_command`, `list_dir`, `read`, `apply_patch`, `edit`, `write`, `grep`, `glob`, `web_fetch`, `fetch`, `task`, `subagent`, `starts_with("search")`) — they are not chela names.
- Add `const CHELA_TOOLS: &[&str]` in tests (copied from chela-pub `crates/chela-tools/src/lib.rs` `chela_tool_specs()` + `skill_tool_spec`/`agent_tool_spec`/`wake_after` + `x_search.rs`; comment: "source of truth: gobikom/chela crates/chela-tools/src — grep `name: \"` ; update when chela adds a tool") and test `every_chela_tool_is_mapped_or_quiet`: each is `quiet(n) || kind_of(n) != Other`.
- MIRROR tool_detail.rs:60-74 match style.
- GOTCHA: `x_keyword_search` appears in chela only as an xAI server-side call name in a test fixture (x_search.rs:546); map it anyway (harmless), but say so in the comment.
- VALIDATE: `cd bridge && cargo test --locked tool_detail`

### Task 2 — bridge: program subject + `CommandText`
- `fn program(command: &str) -> Option<String>`: trim; loop at most 8 times: strip one leading `NAME=value` token (NAME `[A-Za-z_][A-Za-z0-9_]*`, value up to the next ASCII whitespace; if the value starts with a quote → return None), strip a leading wrapper word in `["sudo","env","command","exec","nohup","time"]`, strip `cd <arg> &&` (head before the first `&&` starts with `cd `). Then the first whitespace token; if it contains `/` take the part after the last `/`; return `plain_word(token)` (`[A-Za-z0-9._+-]{1,40}`), else None.
- `pub struct CommandText(String)` with `Serialize` (transparent), manual `Debug` → `"CommandText(..)"`, `PartialEq/Eq/Clone`. `pub fn command_text(name, input) -> Option<CommandText>`: only for kind Command; input ≤ `INPUT_MAX`; JSON `command` string; remove control chars except `\n`/`\t`; keep first 2,000 chars, append `…` when cut; empty → None.
- Rewrite `a_shell_command_carries_no_subject_at_all` → `command_subject_is_the_program_only`: `API_KEY=sk-test-SECRET ls`→`ls`; `/usr/bin/curl -H 'Authorization: sk-test-SECRET' https://x`→`curl`; `APP_CONTEXT=prefix/opaque-value some-command`→`some-command`; `cd sub && cargo test`→`cargo`; `sudo -n x`→None? (after `sudo` the token is `-n` → `plain_word("-n")` passes!) → rule: a token starting with `-` → None. `FOO=bar`→None; `$(evil)`/`` `x` ``/`'ls'`/`(cd a)`/`""`→None; `a`×41→None; and assert no subject ever contains `SECRET`.
- Tests: `command_text_is_bounded_and_clean` (2,500 chars → 2,000 + `…`; `\u{1b}` removed; newline kept), `command_text_debug_is_redacted`, `no_command_text_for_other_kinds`.
- Module doc (l.1-14) rewritten honestly: "shell: the program name only (first word, after env assignments, sudo/env/exec wrappers and `cd … &&`, if it is a plain word). The full command text is sent separately, bounded, only for the UI to show on request; it is never logged (CommandText's Debug hides it), never put in a subject and never written by the app."
- VALIDATE: `cd bridge && cargo test --locked tool_detail`

### Task 3 — bridge: failure reason from bash output (tool_detail.rs)
- `pub enum Failure { Error, Exit(u8), Timeout, Interrupted, Signal, OutputLimit }` with `code(&self) -> &'static str` = `error|exit|timeout|interrupted|signal|output_limit` and `exit() -> Option<u8>`.
- `pub fn failure(name: &str, output: &str) -> Failure`: only when `kind_of(name) == Command && name == "bash"`, `output.len() <= 64 * 1024`, `serde_json::from_str::<Value>(output)` is an object; read only `returnCodeInterpretation` string: `exit_code:N` with N in 1..=255 → `Exit(N)`; `timeout`; `interrupted`; `signal:*` → `Signal`; `output_limit` → `OutputLimit`; else `Error`.
- Tests: table incl. truncated JSON → Error, 2 MB output → Error, `exit_code:0` with is_error → Error, `exit_code:999` → Error, non-bash name → Error, and the returned code never contains output text.
- GOTCHA: chela's pretty JSON is truncated head+tail above its ceiling (chela-context render.rs:133+) — a truncated body does not parse; that is the intended fallback.
- VALIDATE: `cd bridge && cargo test --locked tool_detail`

### Task 4 — bridge: wire + session + replay
- protocol.rs `ToolStarted { id, name, detail, #[serde(skip_serializing_if = "Option::is_none")] command: Option<CommandText> }`; `ToolFinished { id, ok, code, #[serde(skip_serializing_if = "Option::is_none")] exit: Option<u8> }`; update doc comments (code set now `ok|error|blocked|exit|timeout|interrupted|signal|output_limit`).
- turn_view.rs: `StepView.command: Option<CommandText>`, `done: Option<(bool, String, Option<u8>)>`; replay emits both.
- session.rs: new field `quiet_ids: HashSet<String>` (cleared where `steps.clear()` is, and on `turn_end`/stop); `tool_call`: if `quiet(&name)` → `changes.on_call` as today, insert id (only if `len < 4 * MAX_STEPS`), `last_tool = id`, emit nothing. `tool_result`: if `quiet_ids.remove(&id)` → `changes.on_result` only. Else `let f = if ok { None } else { Some(failure(&name_of(id), v["output"].as_str().unwrap_or_default())) }` (name from the `steps` entry); code/exit from it. `policy_block` on a quiet id → nothing.
- `finish_step(id, ok, code, exit)`.
- Tests in session.rs: `quiet_tools_never_reach_the_ui` (report_phase call+result → no events, `earlier` unchanged), `bash_failure_carries_exit_code` (synthetic output `{"stdout":"","stderr":"","interrupted":false,"returnCodeInterpretation":"exit_code:2"}` with is_error → `ToolFinished{ok:false, code:"exit", exit:Some(2)}`), `command_text_rides_tool_started_and_replay`.
- VALIDATE: `cd bridge && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked`

### Task 5 — bridge: quiet non-fatal notes (#476 item 3)
- codes.rs `ERROR_CODES` add `goal_nudge`, `unplanned_edit_warning` (keep sorted; the UI mirror test reads this list).
- session.rs before l.488: `const QUIET_NOTES: &[&str] = &["goal_nudge", "unplanned_edit_warning", "provider_warning"];` arm `"error" if v["fatal"] == false && QUIET_NOTES.contains(&v["code"].as_str().unwrap_or_default()) => tracing::debug!(code = codes::error_code(v["code"].as_str()), "chela note not shown")`.
- Justification (put in a comment): `goal_nudge`/`unplanned_edit_warning` are chela#1192 K4 kernel notes addressed to the model ("call set_task_goal…", chela-kernel conversation.rs:7434-7438), emitted on healthy turns once a task runs a few turns without `set_task_goal` — the app never uses task goals, so every multi-turn task triggers one. `provider_warning` is a transient provider diagnostic (retry, dropped delta; chela main.rs:3228-3232, 3850-3858); a real failure still arrives as `turn_error`/`turn_failed`. None is actionable by the person. All other non-fatal codes keep the Activity row.
- Undetermined: which code fired in the QA run (no log of it). The debug line now records the fixed code, so the next QA can confirm.
- Tests: `model_facing_notes_make_no_activity` (each of the three → `on_event` returns empty), `other_nonfatal_errors_still_show` (e.g. `mcp_init_failed` → Activity UpstreamWarning).
- VALIDATE: `cd bridge && cargo test --locked session`

### Task 6 — contract fixtures
- tool_detail.jsonl/.expected.jsonl: `grep`→`grep_search`; add `read_files` (3 files → `{"kind":"read","count":3}`), `http_fetch` with credentials+query URL → host only, `report_phase` call+result → absent in expected, bash `API_KEY=sk-test-SECRET git status` → `detail.subject:"git"` + `command` (fixture asserts the command field is present only on `tool_started`), failed bash with exit 2 → `{"type":"tool_finished",...,"code":"exit","exit":2}`.
- rule21_markers: add a bash call whose command contains `ac21_marker_7f3e` in an env value; expected shows the marker only inside `command`. If the rule21 harness asserts the marker is absent from every UI event, scope that assertion to exclude the `command` field and document the owner decision in fixtures README.
- Check `grep -rn '"grep"\|"web_fetch"\|"glob"' contract/` and update every hit.
- VALIDATE: `cd bridge && cargo test --locked contract` (or the full `cargo test --locked`)

### Task 7 — UI protocol + store
- protocol.ts: `TOOL_KINDS` add `"web_search"`; `ToolDetail` add `count?: number` (read via the existing `count` helper, ≤ 1,000); `tool_started` type + `command?: string`; `tool_finished` + `exit?: number`; `SHAPE` field kinds `"command?"` (string, 1..=2,001 chars, no `\p{Cc}` other than `\n\t`; a bad one is dropped, not the event) and `"exit?"` (integer 1..=255 or undefined); `FAILURE_CODES = ["ok","error","blocked","exit","timeout","interrupted","signal","output_limit"]` — an unknown `code` reads as `error`. `CHELA_ERROR_CODES` add the two codes.
- store.ts `Step` add `command?: string; reason?: { code: FailureCode; exit?: number }`; `tool_started` copies `command`; `tool_finished` sets `reason` when `!ok`.
- Tests: protocol.test.ts (shape, bad command dropped, exit range, mirror list), store.test.ts (command kept, reason set, unknown code → error).
- VALIDATE: `cd ui && pnpm tsc --noEmit && NODE_OPTIONS=--no-experimental-webstorage node node_modules/vitest/vitest.mjs run --configLoader runner src/protocol.test.ts src/bridge/store.test.ts`

### Task 8 — UI labels
- tool-labels.ts: `SUBJECT_KINDS` = read, edit, web, web_search, connector, skill, command. `NAMES` fallback updated to the real names (same table as Task 1; quiet names → return `"other"` and are never received from a new bridge). Count: `read` with `detail.count` → ``t(`chat.step.read.${state}_count`, { count })``. Failed: command + `reason.code === "exit"` → `chat.step.command.failed_exit` `{ exit, subject? }`; `timeout` → `chat.step.failed_timeout`; `interrupted` → `chat.step.failed_interrupted`; `blocked` (any kind) → `chat.step.failed_blocked` `{ step }` wrapping the kind's failed words. `STEP_KEYS` lists every new key.
- New EN keys (TH/JA/ZH translated, plain words, no jargon): 
  - `chat.step.command.running_with` "Running {{subject}}", `done_with` "Ran {{subject}}", `failed_with` "{{subject}} failed", `failed_exit` "Command failed (exit {{exit}})", `failed_exit_with` "{{subject}} failed (exit {{exit}})"
  - `chat.step.web.running` "Fetching a web page", `done` "Fetched a web page", `failed` "Couldn't fetch the page", `*_with` "Fetching / Fetched {{subject}}", "Couldn't fetch {{subject}}"
  - `chat.step.web_search.running|done|failed` "Searching the web" / "Searched the web" / "Web search failed", `*_with` "Searching {{subject}}" / "Searched {{subject}}" / "Couldn't search {{subject}}"
  - `chat.step.search.done` "Searched files" (running "Searching files")
  - `chat.step.read.running_count_one/other`, `done_count_*` "Read {{count}} files", `failed_count_*` "Couldn't read {{count}} files"
  - `chat.step.skill.*_with` "Using the {{subject}} skill" / "Used the {{subject}} skill" / "The {{subject}} skill failed"
  - `chat.step.agent.*` "Asking a helper" / "Asked a helper" / "Helper request failed"
  - `chat.step.failed_timeout` "{{step}} (timed out)", `chat.step.failed_interrupted` "{{step}} (stopped)", `chat.step.failed_blocked` "{{step}} · blocked by Safety"
  - `chat.step.show_command` "Show command", `chat.step.hide_command` "Hide command" (accessible names only)
- Tests: tool-labels.test.ts table for every kind/state + i18n parity (existing i18n.test.ts uses STEP_KEYS).
- VALIDATE: `cd ui && NODE_OPTIONS=--no-experimental-webstorage node node_modules/vitest/vitest.mjs run --configLoader runner src/chat/tool-labels.test.ts src/i18n`

### Task 9 — UI expandable command row (TurnSteps.tsx)
- `StepRow`: when `step.command` is a non-empty string, the row content is a native `<button type="button" aria-expanded={open} aria-controls={id}>` with the same `ROW` classes plus `FOCUS_INSET` (import from `../ui/Button`, as Disclosure.tsx:3 does) and `hover:bg-ctl-h`, a trailing chevron `Icon name="chevron"` rotated when open (copy Disclosure.tsx:30). Accessible name = label (visible text) — no extra aria-label (WCAG 2.5.3). When open: `<pre id={id} className="ms-9 mt-0.5 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-md bg-raised px-2 py-1 font-mono text-12.5 text-text2"><bdi dir="ltr">{step.command}</bdi></pre>` — text node only, never `dangerouslySetInnerHTML`. Tokens only (`bg-raised`, `text-text2` exist in DESIGN.md; verify; no new colour).
- Prefer extending a primitive if review insists (AGENTS: "missing primitive?"): the row is a variant of `Disclosure` (header + body). If the design guard flags a hand-rolled button, add `variant="row"` to `Disclosure` (`ui/src/ui/Disclosure.tsx`) + gallery entry (`ui/gallery/`) light/dark + DESIGN.md row, and use it here. ⭐ Recommended: add `Disclosure variant="row"` from the start (it keeps "no hand-rolled button" true).
- Update the component doc (l.36 "nothing in it opens") → "a command row opens to show the command text (from the bridge's bounded `command` field); tool output never reaches the page".
- Tests (TurnSteps.test.tsx): row with command is a button collapsed by default; click → command visible; Enter toggles; row without command is not a button; label is "Ran git"; failed exit row reads "git failed (exit 2)"; long command shows ellipsis as received.
- AGENTS rule: visual change needs a mockup + contrast check approved by the owner before code — §7 ASCII is the mockup; contrast: reuse existing token pairs (`text-text2` on `bg-raised`, already contrast-tested in contrast.test.ts — verify the pair is listed; if not, add it to contrast.test.ts).
- VALIDATE: `cd ui && NODE_OPTIONS=--no-experimental-webstorage node node_modules/vitest/vitest.mjs run --configLoader runner src/chat src/design-guard.test.ts src/contrast.test.ts src/a11y.test.tsx`

### Task 10 — UI provider letters (#476 item 1)
- ProviderTile.tsx: `export const PROVIDER_LETTER: Record<Provider, string> = { claude_code: "C", chatgpt: "G", grok: "X", anthropic: "A", openai: "O", zai: "Z", deepseek: "D", opencode: "Oc", other: "+" };` (values copied from AiServices.tsx:99-108 `MARK.text`).
- AiServices.tsx `MARK`: `text: PROVIDER_LETTER.<p>` (colours untouched). ModelChip.tsx l.59, 72, 115: `<ProviderTile letter={PROVIDER_LETTER[selected.provider]} />` / `info.provider`.
- Leave the older `INITIAL` (AiServices.tsx:26-28, used by the non-live account list) unless it is the same surface; note: it uses "Cl"/"An" — align to `PROVIDER_LETTER` too for one mapping (single source), update its tests.
- Undetermined: why QA saw a lowercase "c" (with EN, `t("ai.provider.chatgpt").charAt(0)` is "C"); the shared map removes the dependency on translated names either way.
- Tests: ModelChip test asserts `data-letter="G"` for a chatgpt model; AiServices test asserts the same letter.
- VALIDATE: `cd ui && NODE_OPTIONS=--no-experimental-webstorage node node_modules/vitest/vitest.mjs run --configLoader runner src/layout`

### Task 11 — UI signed-in card (#476 item 2)
- AiServices.tsx l.247-248: wrap `DeviceSteps` (+ chatgpt_alt line) in a component `SignInSteps({ provider, live, children })`: when `live?.state(provider) === "signed_in"` → `<Disclosure open={open} onToggle=… label={t("ai.signin.again")}>{children}</Disclosure>` (closed by default); otherwise children as today.
- New key `ai.signin.again` "Sign in again" (EN/TH/JA/ZH).
- Tests: signed_in → steps hidden, button "Sign in again" `aria-expanded=false`; click → `chela login codex` visible; needs_sign_in → steps visible.
- VALIDATE: same as Task 10.

### Task 12 — UI "Jump to latest" nowrap (#476 / screenshot)
- Button.tsx `base` (l.16-19): add `whitespace-nowrap` (a Button label is one line in every use; check `grep -rn "<Button" ui/src | wc -l` for any multi-line label use — none expected; Badge/Segmented already do this, Badge.tsx:8, Segmented.tsx:27).
- Update Button.test.tsx class expectations if it snapshots the base classes.
- e2e: in chat-stream.spec.ts, after scrolling up, the Jump button's `boundingBox().height` ≤ 36 (sm = 32).
- VALIDATE: `cd ui && NODE_OPTIONS=--no-experimental-webstorage node node_modules/vitest/vitest.mjs run --configLoader runner src/ui`

### Task 13 — desktop: file key store (keys.rs)
- Module doc rewrite: invariant now "(a) `api-keys.json` in the app's per-user data dir, (b) a Stage ticket, (c) chela env. The file is the single authority: every read opens it fresh, off-lock; writes are serialized by one process mutex and replace the file atomically. Unix: dir 0700, file 0600, set on create and repaired on every write. Windows: the file sits under `%APPDATA%\<identifier>`, whose default ACL gives access to the user, SYSTEM and Administrators only; the app sets no ACL itself."
- `static KEYS_FILE: OnceLock<PathBuf>`; `pub(crate) fn init(dir: PathBuf)` sets `dir.join("api-keys.json")`; `supported()` = `KEYS_FILE.get().is_some()` (all desktop platforms; see Assumptions A3).
- `pub(crate) struct FileStore { path: PathBuf }` implementing `SecretStore`:
  - `read_record(&self) -> Result<Record, KeyError>`: `symlink_metadata` → NotFound → empty record; not a regular file → `StoreUnreadable`; open, `take(64 KiB + 1)`; > 64 KiB → `StoreUnreadable`; parse `{"version":1,"keys":{"anthropic":"…"}}`, unknown providers ignored, each value via `ApiKey::parse` (an invalid value → that provider absent, not an error? ⭐ fail closed for the whole file: `StoreUnreadable`, simpler and honest); other io → `StoreFailed`.
  - `get`: `read_record()?.get(provider)`.
  - `set`/`delete`: lock `WRITE` mutex (poison → `StoreFailed`); record = `read_record()` or, on `StoreUnreadable`, empty (Save replaces a corrupt file — B4); modify; `write_record` = mirror preferences.rs `save_with` (create dir 0700 → `set_permissions(dir, 0o700)` → `NamedTempFile::new_in(dir)` (0600 by tempfile on Unix) → write → `sync_all` → `persist(path)` → `set_permissions(path, 0o600)` (repair) → best-effort fsync of the dir on Unix). Delete of the last key writes an empty `keys` map (keeps one code path) — or removes the file; ⭐ write empty map.
  - Serialization of the record: a private `struct Record(BTreeMap<KeyProvider, ApiKey>)` with a hand-written `serde_json::json!` build using `expose()`; the `Vec<u8>` buffer is cleared after write (best effort, like `ApiKey::drop`).
- `KeyError`: replace `KeychainLocked|KeychainDenied|KeychainFailed` with `StoreFailed` (`store_failed`), `StoreUnreadable` (`store_unreadable`); keep `Invalid`, `Unsupported`. Keep `from_status` only under `#[cfg(target_os = "macos")]` for migration mapping → returns a `MigrationStatus`.
- Migration (macOS only, `#[cfg(target_os = "macos")]`): keep `MacKeychain` as `LegacyKeychain` (get + delete only; `set` returns `Unsupported`), `pub(crate) fn migrate(file: &dyn SecretStore, legacy: &dyn SecretStore) -> Option<KeyNotice>` — for each provider: legacy `get` → `Ok(None)` skip; `Ok(Some(k))` → if file has none, `file.set(k)`; then `legacy.delete` (only after the file holds a key for that provider); any error → stop, return `Some(KeyNotice::KeychainMoveFailed)` (nothing deleted that is not in the file). `pub(crate) fn migrate_once()` runs it at most once per launch (`static DONE: OnceLock<Option<KeyNotice>>`), `notice()` reads it. Non-macOS: `migrate_once` is a no-op.
  - Keep `security-framework` (already `[target.'cfg(target_os = "macos")'.dependencies]`, Cargo.toml:23-24) **only for migration**: without it, keys saved by 0.16.0 would silently disappear for every Mac user who saved one; the dependency is already vendored/locked, so no new supply-chain surface. Add a `// TODO(remove after 0.18): legacy Keychain migration` and open a follow-up issue to drop it.
  - GOTCHA: a Keychain read on a locked keychain can show a system prompt — it runs in `start_after_keys`' `spawn_blocking` (run.rs:581), off the main thread, once per launch; after a successful move the item is gone, so no later prompt.
- Tests (keys/tests.rs; temp dirs via `tempfile::tempdir()`, no sleeps): B1-B10 from §5 (`first_save_creates_owner_only_dir_and_file`, `write_repairs_loose_modes`, `failed_persist_keeps_old_file_and_no_temp` (add a `write_record_with(persist: impl FnOnce…)` seam exactly like preferences.rs `save_with`), `corrupt_file_reads_fail_closed_and_save_replaces_it` (garbage, `[]`, 70 KiB, `{"version":1,"keys":{"openai":"has space"}}`), `concurrent_saves_keep_both_keys` (`std::sync::Barrier`, two threads, join), `reads_see_whole_records` (reader thread runs until an `AtomicBool` set after N writes; every get is Ok), `symlink_is_not_followed` (unix), `migration_copies_then_deletes`, `migration_keeps_file_key`, `migration_failure_is_a_status` (two `MemoryStore`s; legacy `failing(Some(StoreFailed))`), `file_store_debug_and_errors_hold_no_value`, `file_lives_in_the_given_dir_only`). Replace `real_keychain_round_trip` (#[ignore]) by `real_keychain_migration_round_trip` (#[ignore], throwaway service name, macOS) or delete it. Update `supported_follows_the_platform` → `supported_once_initialised`.
- VALIDATE: `cd desktop/src-tauri && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked keys`

### Task 14 — desktop wiring (ai_services.rs, run.rs, lib.rs)
- lib.rs setup (beside `take_profile_lock`, l.44-70): `if let Ok(dir) = app.path().app_data_dir() { keys::init(dir) }` (no path in any log).
- run.rs `start_after_keys` (l.578-595): inside `spawn_blocking`, call `crate::keys::migrate_once()` before `stage_for`. Comments at l.572-577 updated ("from the key file").
- ai_services.rs: `Reply::Status` add `notice: Option<KeyNotice>` (`keychain_move_failed`); fill from `keys::notice()`; `default_store()` returns `FileStore` (or `Unsupported` when not initialised); all "Keychain" doc comments → "key file"; `save` comment l.276 → "the file is replaced atomically, so a failed save leaves the old keys as they were"; fallback `Reply::Refused { reason: KeyError::StoreFailed }` (l.607-611).
- ai_services/tests.rs: rename any `KeychainFailed` → `StoreFailed`; add `status_reports_a_failed_keychain_move` (inject notice via a test seam).
- VALIDATE: `cd desktop/src-tauri && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked`

### Task 15 — UI key copy + codes
- ai-services.ts: `KEY_PROBLEMS = ["invalid", "store_failed", "store_unreadable", "unsupported"]`; fallback `"store_failed"` (l.97, 107); `AiStatus.notice: "keychain_move_failed" | null`; doc comments (l.6, 28, 36) "key file".
- AiLive.tsx l.78, 88 fallback `store_failed`; show `ai.key.notice.keychain_move_failed` as a `Notice` (existing primitive, tone `warn`) at the top of the API-key group when present.
- AiServices.tsx l.235 comment.
- i18n (EN; TH/JA/ZH translated):
  - `ai.key.storage_note` (replaces `ai.key.keychain_note`): "Saved on this computer, in chela app's own settings, where only your user account can read it. chela app passes it only to chela — it never shows it again or writes it to a log."
  - `ai.key.problem.store_failed`: "The key couldn't be saved. Try again."
  - `ai.key.problem.store_unreadable`: "chela app couldn't read its saved keys. Save your key again to replace them."
  - `ai.key.notice.keychain_move_failed`: "chela app couldn't move a key saved by an earlier version out of your Mac's Keychain. Paste the key again to save it."
  - remove `ai.key.problem.keychain_*`, `ai.key.keychain_note`.
- Tests: ai-services.test.ts, AiServices.test.tsx, a11y.test.tsx references to `keychain_*` updated; e2e ai-services.spec.ts copy assertion.
- VALIDATE: `cd ui && pnpm tsc --noEmit && NODE_OPTIONS=--no-experimental-webstorage node node_modules/vitest/vitest.mjs run --configLoader runner`

### Task 16 — docs + e2e
- AGENTS.md "Secrets": title `(owner decisions 2026-12-22 #469, 2026-12-23 #476)`; "The app stores no secrets, except provider API keys in one file, `api-keys.json`, in the app's per-user data folder (Unix: folder 0700, file 0600; Windows: the per-user %APPDATA% folder's ACL). It is never in the project folder. A key goes only into the env …(unchanged)… read from the file when the task starts (a removed or unreadable file gives it nothing) …". Add: "Command rows: the full command text may be shown in the UI on request (bounded, 2,000 chars); it is never logged and never written by the app."
- README.md l.5 and l.116: replace Keychain wording; state the file location per OS (`~/Library/Application Support/<identifier>/api-keys.json`, `%APPDATA%\<identifier>\api-keys.json`, `~/.local/share/<identifier>/api-keys.json`) — read the identifier from `desktop/src-tauri/tauri.conf.json`; say keys from 0.16.0's Keychain move over once; remove "On Linux, Windows … unchanged" if A3 is taken; l.5 "commands just say 'Ran a command'" → "commands show the program name and open to show the command".
- e2e (fake-bridge.ts frames): chat-stream.spec.ts — `tool_started` bash with `command`, row "Ran git", click → command visible, axe clean; failed with `exit:2` → "git failed (exit 2)"; Jump button single line. ai-services.spec.ts — signed_in card shows "Sign in again" collapsed; key note copy.
- VALIDATE: `cd ui && pnpm e2e`

## 14. Testing Strategy

| Layer | Tests |
|---|---|
| bridge unit | Tasks 1-5 named tests; `every_chela_tool_is_mapped_or_quiet` is the drift guard |
| contract | tool_detail + rule21_markers fixtures (Task 6) |
| desktop unit | Task 13 B1-B10 + migration + redaction; ai_services status notice |
| ui unit | protocol/store/labels/TurnSteps/ModelChip/AiServices/i18n parity/design-guard/contrast/a11y |
| e2e | chat-stream (expand, exit, nowrap), ai-services (disclosure, copy) |

Edge cases checklist: empty command; command only `FOO=bar`; quoted program; `sudo -n`; 41-char program; unicode program (`ไฟล์`) → None; read_files with 0 files → kind only; 5,000 files → count capped; `http_fetch` URL with credentials; quiet tool that fails; policy_block on a quiet id; replay mid-turn with command and exit; old bridge (no `command`/`exit`) with new UI → as before; corrupt key file; 0644 file; symlink; two saves at once; Keychain locked during migration; app data dir unresolvable → keys unsupported (no fake UI).

Tests wait on events (Barrier/join/AtomicBool, `expect.poll`/locators in Playwright), never on time.

## 15. Docs Impact

AGENTS.md Secrets; README.md l.5 + l.116 (Task 16); DESIGN.md row for `Disclosure variant="row"` if added (Task 9) + gallery. No `packages/docs/` in this repo (N/A for the 13-locale docs rule — this repo's UI strings are EN/TH/JA/ZH i18n JSON, all updated).

## 16. Gate Compliance

Classification: user-facing desktop app change, no server endpoints, no DB schema, no feature flags, no billing.
- New UI surfaces: expandable command row, Sign-in-again disclosure, key notices → covered by unit + e2e (Tasks 9, 11, 15, 16).
- New persisted file `api-keys.json` (owner decision 2026-12-23) → Tasks 13-14 tests + AGENTS/README.
- Wire change (`tool_started.command`, `tool_finished.exit`, `ToolKind::web_search`, `ToolDetail.count`) → contract fixtures (Task 6) + UI tolerant reader (old bridge/new UI both ways).
- Post-ship: version bump/release notes are a separate release PR (repo convention: `chore(release)` commits, e.g. 54cdc3d); owner usability test of key save on a normal login session (issue item 4) after merge.
- No `/gate` skill in this repo: N/A.

## 17. Validation Commands

```bash
export PATH=$HOME/.cargo/bin:$PATH
# L1 static
cd /Users/620655/Documents/GitHub/chela-app-wt-476/bridge && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings
cd /Users/620655/Documents/GitHub/chela-app-wt-476/desktop/src-tauri && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings
cd /Users/620655/Documents/GitHub/chela-app-wt-476/ui && pnpm tsc --noEmit && pnpm lint
# L2 unit
cd /Users/620655/Documents/GitHub/chela-app-wt-476/bridge && cargo test --locked
cd /Users/620655/Documents/GitHub/chela-app-wt-476/desktop/src-tauri && cargo test --locked
cd /Users/620655/Documents/GitHub/chela-app-wt-476/ui && NODE_OPTIONS=--no-experimental-webstorage node node_modules/vitest/vitest.mjs run --configLoader runner
# L3 full suite = L1 + L2 + e2e
cd /Users/620655/Documents/GitHub/chela-app-wt-476/ui && pnpm e2e
# L4 database: N/A (no DB)
# L5 browser: pnpm e2e above (vite preview 127.0.0.1:4173, axe checks in specs)
# L6 manual (owner, Mac): save a key in Settings › AI services → ls -l "~/Library/Application Support/<identifier>/api-keys.json" shows -rw-------, dir drwx------; a key saved by 0.16.0 appears after upgrade and is gone from Keychain Access; run a turn with a failing command → row "… failed (exit N)", click shows the command; ChatGPT chip shows G.
```

## 18. Confidence Score

8/10 — Patterns 2 (all mirrors found with file:line) · Gotchas 2 (output truncation, Keychain prompt, Node 26, symlinks) · Integration 2 · Validation 1 (e2e for the desktop key file is not possible in vite preview; unit-level only) · Testing 1 (exit-code parse depends on chela's output format; guarded by fallback).

## 19. Acceptance Criteria

- [ ] Every chela-tools registry name is mapped or quiet (test).
- [ ] Rows: "Read 3 files", "Fetched example.com", "Ran git", bookkeeping hidden and not counted.
- [ ] Command row expands to the bounded command; no command text in any `tracing` call, `Debug`, or file (tests).
- [ ] Failed rows show exit/timeout/blocked reasons from fixed codes only.
- [ ] Composer chip letter == Settings letter for every provider.
- [ ] Signed-in subscription card: how-to collapsed behind "Sign in again".
- [ ] `goal_nudge`, `unplanned_edit_warning`, `provider_warning` make no Activity row; others still do.
- [ ] "Jump to latest" single line.
- [ ] Keys in `api-keys.json` (0600/0700 Unix), atomic, migration from Keychain once, fixed statuses; UI copy updated in 4 languages; AGENTS + README updated.
- [ ] Unit tests cover ≥ 90% of new code; all validation levels green.

## 20. Completion Checklist

- [ ] L1 static (fmt, clippy ×2, tsc, eslint)
- [ ] L2 unit (bridge, desktop, ui)
- [ ] L3 full (incl. e2e)
- [ ] L4 N/A
- [ ] L5 Playwright + axe
- [ ] L6 manual owner check listed in PR body

## 21. Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| chela changes bash output format → exit codes vanish | M | L | Fallback to plain "Command failed"; follow-up chela issue for a structured status |
| A program token is itself sensitive (e.g. a command that starts with a token-like word) | L | M | Only `[A-Za-z0-9._+-]{1,40}`, no leading `-`; env assignments stripped; full text only on explicit expand, never logged |
| Plain-file keys readable by other processes of the same user | — (accepted) | M | Owner decision; documented; 0600/0700; never in project folder |
| Windows ACL relies on default `%APPDATA%` inheritance | L | M | Documented; no custom ACL code in this PR |
| Enabling keys on Linux/Windows (A3) changes those screens | M | L | Behind `supported()`; README updated; owner can veto → keep `cfg!(target_os="macos")` gate (one-line change) |
| Keychain prompt during migration | L | L | Off main thread, once; failure is a status |
| Hiding `provider_warning` hides a useful signal | L | L | Debug log keeps the fixed code; real failures still arrive as `turn_failed` |
| PR size (~1,700 lines) slows review | H | M | One PR by owner request; commits per area (bridge / ui steps / ui settings / desktop keys / docs) for reviewable history |
| Removing guessed tool names breaks an older chela that used them | L | L | chela never used them (grep of chela-tools shows none); unknown → "Used a tool" as before |

## 22. Technical Design

Wire (bridge → UI, JSON):
```
{"type":"tool_started","id":"a","name":"bash","detail":{"kind":"command","subject":"git"},"command":"API_KEY=… git status"}
{"type":"tool_started","id":"b","name":"read_files","detail":{"kind":"read","count":3}}
{"type":"tool_finished","id":"a","ok":false,"code":"exit","exit":2}
```
Desktop file:
```
<app_data_dir>/api-keys.json   (0600; dir 0700)
{"version":1,"keys":{"anthropic":"sk-ant-…","openai":"sk-…"}}
```
Sequence (launch): setup → `keys::init(app_data_dir)` → `start_after_keys` spawn_blocking → `migrate_once()` (macOS: Keychain get → file set → Keychain delete) → `stage_for(ALL)` → start bridge.
Rollback: reverting the PR returns to Keychain reads; keys moved to the file would then not be found (users re-paste). Documented in PR body.

## 23. Threat model / Out of scope

Who controls inputs:
- chela (child process): `tool_call.name/input`, `tool_result.output/is_error`, `error.code/fatal` — untrusted; bridge reduces to allowlisted kinds, plain words, host, count, bounded command text, closed failure codes.
- The model (through chela): the command text and tool inputs — may contain secrets the person exported; shown only on explicit expand, never logged.
- The person: API key paste (validated by `ApiKey::parse`), UI clicks.
- The OS user account / other processes of the same user: can read `api-keys.json` (accepted by owner decision), can replace the file (→ corrupt/oversized handling, symlink not followed for reads).
- Legacy Keychain item: read once, trusted only after `ApiKey::parse`.
Out of scope (not defended): another process running as the same OS user; an administrator/root; backups of the user's home folder (Time Machine etc. will include the file — note in README); a machine without a resolvable app data dir (keys feature off).
CI and self-hosted runners are in scope for tests (temp dirs only; the #[ignore] Keychain test never runs in CI).

## 24. Baseline

Measured on 54cdc3d in this worktree, 2026-12-22:
- `cd bridge && cargo test --locked` → **628 passed, 0 failed, 0 ignored**.
- `cd desktop/src-tauri && cargo test --locked` → **395 passed, 0 failed, 1 ignored** (the real-Keychain K8 test).
- `cd ui && NODE_OPTIONS=--no-experimental-webstorage node node_modules/vitest/vitest.mjs run --configLoader runner` → **112 files, 3164 passed**. Without the flag on Node v26: 624 failed (jsdom `localStorage` undefined) — environment only; CI is Node 22.
- e2e: not run for the baseline.

Callers / stubs of changed symbols (`grep -rn`):
- `tool_detail::detail` → session.rs:383, session.rs:911 (test); `ToolDetail` → protocol.rs:1,269; turn_view.rs:6,15. `kind_of` (tool_detail) has no external caller (start_lists.rs:40 is a different fn).
- `UiEvent::ToolFinished` → session.rs:406, 425, 822, 1218; turn_view.rs:51. `StepView {` → session.rs:390.
- `KeyError::Keychain*` / `keychain_*` → desktop keys.rs, ai_services.rs, ai_services/tests.rs, keys/tests.rs; ui ai-services.ts, AiLive.tsx, AiServices.test.tsx, ai-services.test.ts, a11y.test.tsx, i18n/{en,th,ja,zh-Hans}.json.
- `keys::default_store / supported / stage_for / launch_env` → ai_services.rs:598-601; run.rs:431, 448, 579-588, 831-846.
- `ProviderTile letter=` → ModelChip.tsx:59, 72, 115. `chat.jump_latest` → Chat.tsx:505.
- `upstream_warning` → session.rs:491; ui store.ts:569; Workspace.test.tsx:30; ManagedDeck.test.tsx:127,156; Chat.test.tsx:705.

## 25. PR stack

Owner asked for ONE PR despite the estimate; the table records the size and the commit order inside that one PR.

| PR | Scope | Est. lines | Depends on |
|---|---|---|---|
| #A (single PR) — commit 1 | bridge tool map, command text, failure reason, quiet notes, fixtures (Tasks 1-6) | ~620 | — |
| — commit 2 | UI protocol/store/labels/steps row (Tasks 7-9) + i18n | ~480 | commit 1 |
| — commit 3 | UI chip/card/nowrap (Tasks 10-12) | ~120 | — |
| — commit 4 | desktop key file + migration + UI key copy (Tasks 13-15) | ~520 | — |
| — commit 5 | docs + e2e (Task 16) | ~110 | 1-4 |
Total ≈ 1,850 counted lines (> 800: noted; one PR per owner).

## Assumptions (--no-interact)

- A1: "Hidden from the count" for bookkeeping tools (chosen over a quiet label) — see Task 1 justification.
- A2: `provider_warning` is treated as noise along with the two kernel notes; if the owner wants it visible, drop it from `QUIET_NOTES` (one line).
- A3: The key file works on every desktop OS, so `supported()` becomes "data dir resolved" (macOS, Windows, Linux) instead of macOS-only — the owner's Windows ACL instruction implies this. If the owner wants macOS-only for now, keep `cfg!(target_os = "macos")` in `supported()`.
- A4: Composer chip keeps token colours; only letters are unified (no raw colours rule).
- A5: A key file with any invalid value is unreadable as a whole (fail closed) and a Save replaces it.
- A6: `app_data_dir` (owner wording) rather than `app_config_dir` (where preferences.json lives); identical on macOS.
