---
status: pending-signoff
runner: cargo + pnpm
mode: full (Design-first, --alternatives 2)
depends_on: PR #264 (folder snapshot pin) merged
---

# Plan — #214 Changed files: preview a file's current content ("Now view")

> This plan was written by the orchestrator (GG) for นุด's security sign-off. **No code before sign-off.**
> Implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.

## 1. Summary
The Changed files panel lists the files that chela changed in the task folder. Today the preview pane is a "Coming soon" placeholder (`ui/src/layout/Changes.tsx:189-196`). This plan adds a read-only **plain-text preview of a file's current content**. The user clicks a listed file, the bridge reads that one file through the folder handle that was pinned when the task launched, and the UI shows it as inert monospace text.

## 2. User Story
As a non-technical chela-app user,
I want to see what is in a file chela just created or changed,
so that I can check the result without opening a terminal or an editor.

## 3. Problem / Solution
- **Problem:** the panel shows names only. To see content, the user must leave the app, and the bridge has no safe read path at all (there is no file-content read code anywhere in `bridge/` today).
- **Solution:** add one new, narrow read path. It is reachable only from the task's own authenticated socket. It reads only a file that is currently listed in that task's ChangeSet. The read is handle-relative, never follows symlinks, refuses anything that is not a regular file, is capped in size, refuses binary content and secret-like names, and the result is rendered as plain text.

## 4. Invariant
**Invariant:** a preview reply contains bytes only from a regular file that meets all of the following:
- (a) at the moment of the read, the file sits inside the task's launch-pinned folder, reached by NOFOLLOW component-by-component descent from the pin;
- (b) its relative path exactly equals an entry of the same task's current `ChangedFiles.files`;
- (c) its name passes the secret-name denylist;
- (d) its content is ≤ `MAX_PREVIEW_BYTES` and is valid UTF-8 text with no NUL.

Every other case returns a fixed refusal code and no content. Nothing about the path or the content is ever logged.

**Verified by:**
- **Bridge integration tests:** `bridge/tests/preview.rs` has one test per boundary-case row in §5.
- **Source-scan test:** in `bridge/src/preview.rs`. It bans `std::fs`, `canonicalize`, `read_link`, `Command`, `process::`, `tracing::` and `println!`.
- **Log-capture test:** `lifecycle::warnings::during` asserts that refusals log fixed strings only.
- **UI tests:**
  - a test that the preview renders as a text node only, with no HTML, plus an axe check;
  - an e2e test with `ui/e2e/fake-bridge.ts` preview frames.

**Invariant coverage table**

| Arm | Expected result | Test row | Mutation that turns it red |
|---|---|---|---|
| (a) confinement | `refused: not_found` | B1–B6 | drop `NOFOLLOW` or the identity re-check |
| (b) listed-only | `refused: not_listed` | B7, B8 | skip the `files` membership check |
| (c) secret names | `refused: secret` | B9 | remove a denylist entry |
| (d) size / text | `refused: too_large` / `binary` | B10–B12 | raise the cap, skip the NUL check |

## 5. Design Alternatives

### Boundary cases (shared by all designs)

| # | Boundary case | Required outcome |
|---|---|---|
| B1 | The listed path's final component is a symlink (to inside or outside the folder) | refused, nothing read |
| B2 | An intermediate directory is a symlink | refused |
| B3 | A directory is swapped for a symlink, or moved outside the folder, between list and read (TOCTOU) | refused (NOFOLLOW + identity checks on open and on the post-read re-walk). Clarified 2026-12-13 after codex R5: an in-folder directory replaced by another in-folder directory is not refused. The preview shows the current content at the listed path, the same as an edited file, and nothing outside the folder can be reached. |
| B4 | The final component is a FIFO, socket or device | refused without blocking (O_NONBLOCK + fstat type check) |
| B5 | The file was replaced by a directory, or was deleted | refused (`not_found`) |
| B6 | Hard link to a file outside the folder | allowed only as content of an in-folder regular file. Documented as an accepted residual: the agent could already read the file, and the user sees what chela put in its folder. |
| B7 | A request for a path not in the current `files` list (including `..`, absolute paths, `outside` or `unshown` entries) | refused (`not_listed`) |
| B8 | A request on task A's socket for task B's file | impossible by construction: the request is bound to its socket. Tested anyway. |
| B9 | Secret-like name: `.env*`, `*.pem`, `*.key`, `id_rsa*`/`id_ed25519*`/`id_ecdsa*`, `*.p12`, `*.pfx`, `credentials*`, `.netrc`, `.npmrc`, `.pypirc`, `*.kdbx`, `.git-credentials`, `.aws/credentials`, `.ssh/*` | refused (`secret`), name shown, content never read |
| B10 | Size above `MAX_PREVIEW_BYTES` (64 KiB) | refused (`too_large`). The file is never read past the cap (bounded read of cap+1). |
| B11 | NUL byte, or invalid UTF-8 | refused (`binary`) |
| B12 | The file grows between fstat and read | the read stops at cap+1, so the result is `too_large` |
| B13 | Read-only task, Windows, or no pin | the preview is not offered (`unavailable`) |
| B14 | Request flood or concurrent reads | one read in flight per task, plus a global slot (2) and a timeout of 2 s. Extra requests are refused with `busy`. |
| B15 | Content containing bidi/control characters, HTML, or very long lines | rendered as a text node only. Control and bidi characters are made visible (replaced with `\u{FFFD}` or shown escaped). Lines are wrapped. |
| B16 | Logs | the fixed refusal code plus counts only. Never a path or content (Rule #21). |

### D1: Request/response over the task socket (closed `UiCommand::Preview{path}` → `UiEvent::Preview{path, result}`)
Invariant: (as §4)

| Boundary case | Handled how | Test |
|---|---|---|
| B1–B5 | new `preview::read(pin, rel)`, which mirrors the snapshot.rs descent: `statat(NOFOLLOW)` → `openat(DIRECTORY\|NOFOLLOW\|CLOEXEC)` → `fstat` identity check per component; the final component is opened with `RDONLY\|NOFOLLOW\|CLOEXEC\|NONBLOCK`, `fstat` must be `RegularFile` and must match the statted id | `preview_refuses_symlink_final`, `_symlink_dir`, `_swap_between_list_and_read` (via a test hook), `_fifo_does_not_block`, `_deleted_or_dir` |
| B6 | documented residual; test that the content of an in-folder hard link is returned | `preview_hardlink_reads_in_folder_name_only` |
| B7, B8 | membership check against the task's `watch::Receiver<ChangedFiles>` current `files` (exact string match) before any fs call | `preview_refuses_unlisted`, `_refuses_dotdot`, `_other_task_socket` |
| B9 | `preview::secret_name(rel)`, a pure function with a table test; checked before the open | `secret_names_table`, `preview_refuses_env` |
| B10–B12 | `fstat` size check plus a bounded `read` loop to cap+1; NUL and UTF-8 validation | `preview_too_large`, `_binary_nul`, `_invalid_utf8`, `_grows_after_fstat` |
| B13 | `FolderWatch` is `None` for read-only, and `Pin::of` is `None` off unix, so the reply is `unavailable` | `preview_read_only_unavailable` (unix); Windows is covered by `cfg` and a unit test |
| B14 | per-task `AtomicBool` in-flight flag, a global `MAX_PREVIEWS = 2` slot moved into `spawn_blocking`, and a 2 s timeout | `preview_busy_when_in_flight` |
| B15 | UI: `<pre>` with `{text}` children only, a `visible()` mapper for control/bidi characters, `whitespace-pre-wrap [overflow-wrap:anywhere]` | `Changes.test.tsx` "renders preview as inert text", e2e axe |
| B16 | no `tracing` in `preview.rs` (scan test); the driver logs `preview refused: <code>` (a fixed enum) | `preview_logs_fixed_text_only` |

- **Est. changed lines:** ~650, of which tests are ~350.
- **Files:**
  - `bridge/src/preview.rs` (new)
  - `bridge/src/lib.rs`
  - `bridge/src/protocol.rs`
  - `bridge/src/lifecycle.rs`
  - `bridge/src/server.rs`
  - `bridge/tests/preview.rs` (new)
  - `contract/fixtures/task/preview_*.json` (new)
  - `ui/src/protocol.ts`
  - `ui/src/layout/Changes.tsx`
  - `ui/src/layout/changes-data.ts`
  - `ui/src/i18n/en.json`
  - `ui/src/i18n/th.json`
  - `ui/src/layout/Changes.test.tsx`
  - `ui/e2e/fake-bridge.ts`
  - `ui/e2e/smoke.spec.ts`
  - `README.md`
- **Covers all boundary cases:** yes
- **Channels trusted:** task WS socket (auth: Host + Origin + token, `bridge/src/auth.rs:36-55`), the bridge's own ChangeSet, the launch pin fd

### D2: Separate HTTP GET `/task/{id}/preview?path=` endpoint
Invariant: (as §4)

| Boundary case | Handled how | Test |
|---|---|---|
| B1–B6, B9–B12, B16 | same `preview::read` as D1 | same as D1 |
| B7, B8 | the handler must look up the controller by `{id}` and its ChangeSet | as D1, plus `preview_wrong_task_id` |
| B13, B14 | as D1 | as D1 |
| B15 | as D1 | as D1 |
| Extra | a new HTTP surface needs its own auth. The token is in the WS subprotocol today, so HTTP would need a header token, a CORS stance and a cache-control stance. `/healthz` is the only HTTP route. | `preview_http_requires_token`, `_no_cors`, `_no_store` |

- **Est. changed lines:** ~800.
- **Files:** as D1, plus `server/task_routes.rs`, `auth.rs` and `server/headers.rs`.
- **Covers all boundary cases:** yes, only if the new HTTP auth is built correctly.
- **Channels trusted:** task WS for the listing, a **new** HTTP channel (header token, query string), the ChangeSet, and the pin fd.

### Selection record
- **SELECTED:** D1, decided at rule step 2: fewer trusted channels. D1 reuses the already-authenticated task socket and the closed `UiCommand` enum; D2 adds a new HTTP auth surface.
- **REJECTED:** D2. Rule 1 is tied (both cover every case), and D2 loses at step 2: one extra input channel to trust (HTTP query + header token). It would also lose at step 3 (~800 vs ~650 lines).

## 6. Metadata
- **Type:** NEW_CAPABILITY
- **Complexity:** HIGH (new fs read path, wire protocol, UI)
- **Systems:** bridge (Rust), contract fixtures, UI (React)
- **Runner:**
  - **Bridge:** `cd bridge && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked`
  - **UI:** `cd ui && npx pnpm@10.34.3 lint && npx pnpm@10.34.3 typecheck && NODE_OPTIONS=--no-experimental-webstorage npx pnpm@10.34.3 test && npx pnpm@10.34.3 build && npx pnpm@10.34.3 e2e`
- **Tier:** gate. A new filesystem read path in an attacker-controlled folder, whose content crosses to the remote-origin chat window.

## 7. UX Design
```
BEFORE                                   AFTER
Changed files                            Changed files
  3 files changed                          3 files changed
  report.md                                report.md        ← click / Enter
  data.csv                                 data.csv
  .env                                     .env  (no preview: may hold secrets)
[Preview: Coming soon]                   [Preview — report.md]
                                           # Summary …  (plain text, monospace, wraps)
                                           Showing the file as it is now.
```

| Location | Before | After | User action | Impact |
|---|---|---|---|---|
| Changes row | static text | button (`role=button`, keyboard Enter/Space) | click a row | the preview loads |
| Preview pane | "Coming soon" | text, or a fixed reason line | — | the user sees content safely |
| Secret file | listed | listed, with a "hidden for safety" note | — | no content shown |

**Fixed reason lines (EN / TH)**, to be reviewed with the ux-writing skill before implementation:
- `too_large`: "This file is too big to preview." / "ไฟล์นี้ใหญ่เกินกว่าจะแสดงตัวอย่าง"
- `binary`: "This file isn't text, so it can't be previewed." / "ไฟล์นี้ไม่ใช่ข้อความ จึงแสดงตัวอย่างไม่ได้"
- `secret`: "Hidden for safety. This file may contain passwords or keys." / "ซ่อนไว้เพื่อความปลอดภัย ไฟล์นี้อาจมีรหัสผ่านหรือกุญแจ"
- `not_found`: "This file has moved or was deleted." / "ไฟล์นี้ถูกย้ายหรือลบไปแล้ว"
- `busy`: "Still loading the last preview. Try again in a moment." / "กำลังโหลดตัวอย่างก่อนหน้าอยู่ ลองใหม่อีกสักครู่"
- `unavailable`: "Preview isn't available for this task." / "งานนี้แสดงตัวอย่างไฟล์ไม่ได้"
- Header note: "Showing the file as it is now." / "แสดงไฟล์ตามที่เป็นอยู่ตอนนี้"

## 8. Mandatory Reading
- **P0:**
  - `bridge/src/snapshot.rs` (#264): `Pin`, `dir_flags`, the descent at ~:278-309, the slot and `take_bounded` at ~:335-378, and the scan test at ~:790-818.
  - `bridge/src/changes.rs:79-181`.
  - `bridge/src/protocol.rs:13-27` and `:118-223`.
  - `bridge/src/auth.rs:36-55`.
- **P1:**
  - `bridge/src/lifecycle.rs`: `FolderWatch` at ~:360-388, and the driver command loop.
  - `bridge/src/server.rs:469-509`.
  - `ui/src/layout/Changes.tsx`.
  - `ui/src/protocol.ts:96-245`.
  - `ui/src/bridge/management.ts:110-127` (`spoofable`).
- **P2:**
  - `bridge/tests/support/mod.rs` (`rig_task_between`).
  - `ui/e2e/fake-bridge.ts`.
  - `contract/fixtures/task/changed_files.json`.
  - `.prp-output/plans/item5-changed-files.plan.md:91,206` (I-2).

## 9. Patterns to Mirror
- **Handle-relative descent:** SOURCE `chela-app-wt-215/bridge/src/snapshot.rs:278-309`.
  ```rust
  let Ok(st) = statat(fd, raw, AtFlags::SYMLINK_NOFOLLOW) else { return self.fail(); };
  let Ok(child) = openat(fd, raw, dir_flags(), Mode::empty()) else { return self.fail(); };
  match fstat(&child) { Ok(opened) if ids(&opened) == ids(&st) => {} _ => return self.fail() }
  ```
- **Bounded blocking work:** SOURCE `snapshot.rs:335-378`. A `Slot` RAII guard is moved into `spawn_blocking` and `tokio::time::timeout` wraps the call.
- **Closed protocol enums:** SOURCE `protocol.rs:13-27`, `#[serde(deny_unknown_fields)]`.
- **Text-only rendering:** SOURCE `ui/src/chat/Chat.tsx:60-62` (`whitespace-pre-wrap [overflow-wrap:anywhere]`) and `ApprovalCard.tsx:66` (`pre` block).
- **Fixed-string logging test:** SOURCE `lifecycle.rs:587-627` (`warnings::during`) and `session.rs:676-699`.

## 10. Files to Change
| File | Action | Insert at / why |
|---|---|---|
| `bridge/src/preview.rs` | CREATE | `read(pin, rel) -> Result<String, Refusal>`, `secret_name()`, `Refusal` enum, `MAX_PREVIEW_BYTES`, slot, scan test |
| `bridge/src/lib.rs` | UPDATE | `mod preview;` next to `mod snapshot;` |
| `bridge/src/protocol.rs` | UPDATE | `UiCommand::Preview{ path: String }` (path ≤ `MAX_INPUT_PATH`), and `UiEvent::Preview{ path, text: Option<String>, refused: Option<&'static str> }` |
| `bridge/src/lifecycle.rs` | UPDATE | the driver handles `Preview`: check membership against the current `ChangedFiles`, take the `FolderWatch` pin, run `spawn_blocking` with a timeout, reply |
| `bridge/src/server.rs` | UPDATE | route the new command; enforce the frame cap on the outbound preview (64 KiB × UTF-8 JSON escaping stays under `MAX_FRAME`; assert it) |
| `bridge/tests/preview.rs` | CREATE | B1–B16 |
| `contract/fixtures/task/preview_ok.json`, `preview_refused.json` | CREATE | contract replay |
| `ui/src/protocol.ts` | UPDATE | mirror the command and event; project to fixed fields |
| `ui/src/layout/Changes.tsx`, `changes-data.ts` | UPDATE | selectable rows, preview pane, `visible()` mapper |
| `ui/src/i18n/en.json`, `th.json` | UPDATE | `changes.preview.*` keys; remove `preview_needs_update` / `preview_why` |
| `ui/src/layout/Changes.test.tsx`, `ui/e2e/*` | UPDATE | tests; replace the "needs a chela update" assertion at :133 |
| `README.md` | UPDATE | preview behaviour, limits, accepted residuals |

## 11. Integration Points
- **Command path:** `server.rs` `serve_controller` → `lifecycle.rs` driver command `match`. Add an arm next to `Interrupt`.
- **Pin:** the pin comes from `FolderWatch.pin: Arc<snapshot::Pin>`. Add `pub(crate) fn fresh_root()` reuse, or a `preview_root()` that duplicates it.
- **Membership:** membership is checked against the session's `watch::Sender<ChangedFiles>` value (`borrow()`).

## 12. NOT Building
- Editing, saving, downloading, "open in editor", or a reveal-in-Finder action.
- Diffs (before/after). There is no stored "before" content; that is a separate design.
- Syntax highlighting or markdown rendering (no renderer, by Rule #21 / CSP stance).
- Preview of unlisted, outside or unshown entries, or of folders.
- Windows support (the pin is unix-only).
- Images and other binary formats.

## 13. Step-by-Step Tasks
1. **CREATE `bridge/src/preview.rs`.**
   - Write `secret_name()` with a table test, and `Refusal` with fixed `as_str()` codes.
   - Write `read()`, mirroring the snapshot descent.
   - Final open uses `RDONLY|NOFOLLOW|CLOEXEC|NONBLOCK`. Require `fstat` to report a regular file whose id matches the statted one.
   - Read in a bounded loop up to cap+1. Refuse on NUL or invalid UTF-8.
   - Add the scan test.
   - **GOTCHA:** never read through `Dir`. Read with rustix `read`. Hold one fd per level.
   - **VALIDATE:** `cd bridge && cargo test --locked preview`
2. **UPDATE `protocol.rs` and the contract fixtures.** Add the closed variants and length caps, then add the fixtures.
   - **VALIDATE:** `cd bridge && cargo test --locked --test contract`
3. **UPDATE `lifecycle.rs` and `server.rs`.**
   - Wire in the command, the membership check, the per-task in-flight flag, the global slot and the 2 s timeout.
   - Read-only tasks and a missing pin return `unavailable`.
   - Log fixed refusal codes only.
   - **VALIDATE:** `cd bridge && cargo test --locked --test preview`
4. **UPDATE the UI.**
   - `protocol.ts` mirror.
   - In `Changes.tsx`, rows become buttons: keyboard support, `aria-selected`, focus ring.
   - The pane is a `<pre>` holding text children only. Apply the `visible()` mapper (control and bidi characters become `�`, keeping `\n` and `\t`).
   - Add the EN/TH keys.
   - **VALIDATE:** `cd ui && NODE_OPTIONS=--no-experimental-webstorage npx pnpm@10.34.3 test && npx pnpm@10.34.3 typecheck && npx pnpm@10.34.3 lint`
5. **e2e, README and real-app QA.**
   - Add the fake-bridge preview frames, a smoke test and an axe check, then update the README.
   - Real-app QA: chela creates `notes.md` via bash, then the user clicks it and sees the content. A `.env` row shows "hidden for safety". A 70 KB file shows `too_large`. A symlink row is refused.
   - **VALIDATE:** `cd ui && npx pnpm@10.34.3 e2e`

## 14. Testing Strategy
- **Unit:** the `secret_name` table (positive and negative cases, case-insensitive on macOS), the `Refusal` codes, `visible()` in the UI.
- **Integration:** `bridge/tests/preview.rs`. One test per B1–B16, using `rig_task_between` for TOCTOU and a `mkfifo` fixture for B4.
- **Edge cases:** a 0-byte file shows an empty preview; a file exactly at 64 KiB is allowed; 64 KiB+1 returns `too_large`; a UTF-8 BOM is kept; CRLF is preserved as-is; NFD names follow the existing name rule (an unshown name is never listed, so never previewed).
- **Perf:** a 64 KiB read is far below the 2 s timeout. Each preview takes one slot. No benchmark is needed.

## 15. Docs Impact
`README.md` gets a "Changed files" section covering what the preview shows, the limits, and the hidden secret names. N/A for `packages/docs/`, because this repo has no docs site.

## 16. Gate Compliance
User-facing feature, with no endpoints (the WS command set grows), no schema, no flags and no billing.
- Smoke: real-app QA (Task 5).
- Post-ship: version bump batch, branch cleanup.
- No feature flag. The pane appears only for listed files on unix tasks that are not read-only.

## 17. Validation Commands
1. **Static:** `cd bridge && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings`; `cd ui && npx pnpm@10.34.3 lint && npx pnpm@10.34.3 typecheck`
2. **Unit:** `cd bridge && cargo test --locked preview`; `cd ui && NODE_OPTIONS=--no-experimental-webstorage npx pnpm@10.34.3 test`
3. **Full suite:** `cd bridge && cargo test --locked`; `cd desktop/src-tauri && cargo test --locked`
4. **Database:** N/A, there is no database.
5. **Browser:** `cd ui && npx pnpm@10.34.3 e2e`
6. **Manual:** a real-app dmg (`scripts/build-dmg.sh`), with the QA script from Task 5.

## 18. Confidence Score
8/10:
- Patterns: 2
- Gotchas: 2
- Integration: 1, because the driver command plumbing is unverified until #264 lands
- Validation: 2
- Testing: 1, because the FIFO and TOCTOU tests need hooks

## 19. Acceptance Criteria
- All B1–B16 tests pass, and the scan test and the log test pass.
- Unit tests cover ≥ 90% of `preview.rs`.
- The UI renders the preview as text nodes only: no `dangerouslySetInnerHTML`, and axe is clean.
- Codex review and the security review both report no Medium or higher.
- Real-app QA passes with screenshots.

## 20. Completion Checklist
- [ ] Static
- [ ] Unit
- [ ] Full suite
- [ ] Browser
- [ ] Manual QA
- [ ] Reviews (codex + security)

## 21. Risks and Mitigations
| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Secret content leaks via a name the denylist misses | M | H | Conservative denylist; content never leaves the machine (local socket); the user already owns these files; the residual is documented |
| The content crosses to the remote-origin chat window | certain | M | Plain text only; CSP `default-src 'none'`; no HTML or markdown; the frame cap |
| TOCTOU or symlink escape | L | H | Handle-relative NOFOLLOW + an identity check per component (the proven #264 pattern) |
| Blocking on special files | L | M | `O_NONBLOCK` + a regular-file type check before any read; timeout + slot |
| #264 changes shape before landing | M | M | Implement only after #264 merges; re-read `snapshot.rs` then |

## 22. Technical Design
- **Wire:**
  - Command: `{"type":"preview","path":"<listed relative path>"}`.
  - Reply: `{"type":"preview","path":"…","text":"…"}` or `{"type":"preview","path":"…","refused":"too_large|binary|secret|not_found|not_listed|busy|unavailable"}`.
  - The `path` is echoed only if it is listed, i.e. it already passed the name rule.
- **Sequence:** UI click → WS `preview` → driver checks membership → `spawn_blocking(preview::read(pin_dup, rel))` within 2 s → `UiEvent::Preview` → the UI renders.
- **NFRs:** one in flight per task; at most 2 globally; reads ≤ 64 KiB; no caching (each click reads fresh: "as it is now").

## 23. Threat model / Out of scope
- **Who controls which inputs:**
  - The agent and its commands control the folder contents, names, types and timing (races).
  - The UI controls the `path` string in the request. It is treated as untrusted and checked against the bridge's own ChangeSet.
  - The token holder controls the socket. That is the user's own app, and the auth is unchanged.
- **Defended:** symlink, hardlink-to-directory and swap escapes; special files; oversized or binary files; secret names; log leakage; markup injection in the UI.
- **Not defended (out of scope):**
  - A secret stored under an innocuous name. The content is the user's own file, shown locally.
  - A malicious same-user process with ptrace or debugger access.
  - Windows, where the preview is disabled.
  - Root-owned mount tricks; a stuck mount is bounded by the timeout only.
- **Hard link to a file outside the folder:** the content of an in-folder name that hard-links to an outside file is shown (B6). The agent could already read that file, and showing it to the user discloses nothing new to the agent.

## 24. Baseline
- **Before Task 1:** after #264 merges, record `cd bridge && cargo test --locked` and `cd ui && NODE_OPTIONS=--no-experimental-webstorage npx pnpm@10.34.3 test`. The last known counts are from the #264 worktree: bridge 454 tests across suites, UI 1109.
- **Changed symbols and callers:** `UiCommand`/`UiEvent` (`protocol.rs`), with callers in `server.rs:469-497`, the `lifecycle.rs` driver, `ui/src/protocol.ts`, `ui/src/bridge/client.ts:234-236`, and the contract tests `bridge/tests/contract.rs` and `ui/e2e/fake-bridge.ts`.

## 25. PR stack
| PR | Scope | Est. lines | Depends on |
|---|---|---|---|
| 1 | `bridge/preview.rs` + protocol + driver + bridge tests + fixtures | ~450 | #264 merged |
| 2 | UI pane + i18n + UI tests + e2e + README | ~350 | PR 1 |

## Decisions (นุด sign-off, 2026-12-12)
1. Size cap: **64 KiB** (A).
2. Secret files: **stay in the list, with content hidden** (A).
3. Hard-link residual (B6): **accepted** (A).

Status: design signed off. Implementation starts after PR #264 merges.
