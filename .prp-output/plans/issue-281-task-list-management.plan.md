---
status: pending-decision
runner: pnpm (ui/) [+ cargo only if Decision D-1 = B]
mode: full (--no-interact)
issue: gobikom/chela-app#281
base: main a6d8e3a
---

# Plan: #281 Local task list management (rename, pin, hide finished tasks)

> Plans are written by the orchestrator (GG) and peer-reviewed before implementation. Implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.
> **status: pending-decision.** Exploration found a conflict between the issue's storage requirement and how task ids work today (§5 D-1). The plan is written for the ⭐ default (A). Implementation waits for นุด to confirm or pick another option.

## 1. Summary
Let the person give an open task a **display name**, **pin** it to the top of Home's list and the tab strip, and **hide** a finished task, with a **"Show hidden"** toggle. All of it is local UI metadata keyed by task id. It never changes chela's data, the bridge's task list, or what the task does.

## 2. User Story
As a non-technical chela-app user with more than one task open,
I want to name, pin and tidy away my tasks,
so that I can tell them apart at a glance and keep finished work out of my way.

## 3. Problem / Solution
- **Problem:** every task is titled "Task N · folder" (`ui/src/layout/TaskStatus.tsx:136-140`). Two tasks in the same folder look identical, and a finished task stays in the list until it is closed.
- **Solution:** a small `TaskLabels` store (name / pinned / hidden per task id). A "More actions" menu on each Home row and in each task's header row (Rename…, Pin / Unpin, Hide / Show). `useTabTitle` takes the display name. Home and the tab strip sort pinned tasks first and filter hidden ones unless "Show hidden" is on.

## 4. Findings that change the issue's premise
1. **Task ids are not stable across launches.** `bridge/src/admission.rs:7` is `static LAST_GENERATION: AtomicU64 = AtomicU64::new(0)`, and each admit takes `previous + 1` (`admission.rs:103-115`). The first task of every launch is id `0000000000000001` again. Metadata saved in `preferences.json` keyed by task id would **re-attach a name, pin or hidden flag to an unrelated task on the next launch**. That is a correctness bug and a mild privacy one (an old name shows on new work).
2. **There is no task history.** At most **2** tasks are open (`admission.rs:6` `CAPACITY: usize = 2`). Closed tasks are not listed (`en.json` `home.history.soon`: "Task history is coming soon. Closed tasks are not listed here."). So "old tasks" today means "an open task that has finished", and nothing outlives the app session.
3. **A hidden task still uses a slot.** Hiding does not close it. Home's "Two tasks are open" refusal (`ManagedDeck.tsx:606` `full={tasks.length >= 2}`) would then look wrong unless it mentions the hidden one.

## 5. Decisions for นุด
| ID | Question | A | B | C | ⭐ Pick |
|----|----------|---|---|---|--------|
| **D-1 (Critical)** | Where does the metadata live, given finding 1? | **In-session only**: kept in UI memory, keyed by task id, dropped when the task closes or the app quits. No `preferences.json` change. | Persist in `preferences.json` under a **new stable per-task key** the desktop mints at create (random 128-bit). It needs bridge + desktop + contract changes, and every entry is an orphan after restart until task history exists. | **Park #281** until task history / resume exists, then persist properly. | ⭐ **A**: it delivers rename / pin / hide now, safely. Persisting by today's id is unsafe (finding 1), and B stores data nothing can use yet. Persistence becomes part of the task-history issue (Appendix A keeps the schema ready). |
| D-2 | Which tasks may be hidden? | Only tasks that are not working and not waiting for an OK (tab state `done` or `blocked`) | Any task | Only stopped tasks (chela process ended) | ⭐ **A**: you can never hide a task that needs you. A hidden task that starts needing an OK **unhides itself** |
| D-3 | What does a rename change? | The name replaces the folder part: "Task 1 · Invoices". The number stays (announcements say "Task 1") | The name replaces the whole title | The name is shown under the title | ⭐ **A**: attention announcements and the tab-number references keep working |

> If นุด picks **B**, Appendix A is the design. #281 then touches `preferences.rs` and conflicts with #282 (§25).

## 6. Assumptions (--no-interact, under D-1 = A)
- Managed mode (desktop) only. The CLI page has one fixed task and gets no menu.
- Pin = sort first. Among pinned (or unpinned) tasks the creation order stays. **The tab number stays tied to creation order** (`ManagedDeck.tsx:463,476` `index + 1` is computed on the unsorted `tasks` list), so pinning never renumbers.
- The name limit is **60 graphemes** (counted with `Intl.Segmenter`), plus `maxLength={200}` as a code-unit backstop.

## 7. Metadata
| Field | Value |
|---|---|
| Type | NEW_CAPABILITY |
| Complexity | **MEDIUM**: a new store, a menu-button pattern, ordering and filtering in two views, untrusted text input. No protocol or disk change under A. |
| Systems | `ui/` (layout, i18n, a11y tests) |
| Dependencies | none new |
| Tasks | 9 |
| Runner | `pnpm` (in `ui/`) |
| Type Check | `cd ui && pnpm typecheck` |
| Lint | `cd ui && pnpm lint` |
| Test | `cd ui && pnpm test` |
| Build | `cd ui && pnpm build` |
| Tier | normal: no gate, policy or security path. It does take user text input (handled in §23), so a security reviewer pass is recommended |
| Est. lines | ~700 counted (≈330 product + ≈370 tests). One PR. (B would add ≈450 Rust + contract lines → PR stack, Appendix A) |

## 8. UX Design
```
HOME: Open tasks                                    [🔍 Search open tasks] [☐ Show hidden (1)]
┌──────────────────────────────────────────────────────────────────────────────────┐
│ 📌 ● Task 2 · Invoices for March          Working          [Open]  [⋯]           │ ← pinned first
│    ✓ Task 1 · shop                         Done             [Open]  [⋯]           │
└──────────────────────────────────────────────────────────────────────────────────┘
  ⋯ menu (role=menu):  Rename…  ·  Pin to top / Unpin  ·  Hide (done / can't continue only)

Rename popover (non-modal dialog, ui/Popover.tsx):
┌ Rename Task 2 ─────────────────────────────┐
│ Name  [Invoices for March_______] 18/60    │
│ (error line: hidden/special characters)    │
│ [Save] [Use folder name]                   │
└────────────────────────────────────────────┘
Full + hidden:  "Two tasks are open (1 hidden). Close one to start another."
```
| Location | Before | After | User action | Impact |
|---|---|---|---|---|
| Home row | Open only | + `⋯` menu button | click / Enter / Space | Rename, pin, hide |
| Task header row (`ManagedDeck.tsx:119-125`) | Folder bar + Close | + `⋯` before Close | same | Same actions inside the task |
| Tab strip / palette / Changes titles | "Task N · folder" | "Task N · name" when renamed | none | Tasks are told apart |
| Home list header | Search | + "Show hidden (n)" checkbox (only when n > 0) | toggle | Hidden rows reappear with a "Hidden" badge + Show action |
| Hidden task | n/a | Gone from Home and the tab strip | none | It still counts toward 2; the full note says so |

## 9. Mandatory Reading
| P | File | Why |
|---|---|---|
| P0 | `ui/src/layout/ManagedDeck.tsx:430-500, 595-610` | Palette tasks, the tab strip (roving tabindex + arrows), Home wiring, `full` |
| P0 | `ui/src/layout/Home.tsx:128-195` | `OpenTasks`: search, rows, `<bdi>` folder, live count |
| P0 | `ui/src/layout/drawable.ts` | `unsafeName()`: the allowlist + invisible + blank rules (same as the file-name marks of #214/#269) |
| P0 | `ui/src/layout/TaskStatus.tsx:136-140` | `useTabTitle` |
| P1 | `ui/src/ui/Popover.tsx:20-70` | Non-modal popover: Esc + outside close, focus back to the anchor |
| P1 | `ui/src/layout/Changes.tsx:93-103, 167, 228` | Other title call sites |
| P1 | `ui/src/layout/Composer.tsx:79` | IME guard |
| P2 | `bridge/src/admission.rs:6-7, 100-116` | Finding 1 / 2 evidence |

## 10. Patterns to Mirror
| Category | Source | Snippet |
|---|---|---|
| Unsafe name | `ui/src/layout/drawable.ts:11-13` (codebase) | `return name === "" \|\| name !== name.trim() \|\| !ALLOWED.test(name) \|\| INVISIBLE.test(name) \|\| BLANK.test(name);` |
| Untrusted display | `ui/src/layout/Home.tsx:183` (codebase) | `<bdi dir="ltr" className="block min-w-0 overflow-hidden text-ellipsis" data-folder>{row.folder}</bdi>` + `title=` |
| Live count | `ui/src/layout/Home.tsx:166` (codebase) | `<p role="status" className="sr-only">{used ? t("home.tasks.shown", { count }) : ""}</p>`, always mounted |
| Popover | `ui/src/layout/FolderChip.tsx` (popover with input, IME-safe Enter at :188) (codebase) | `if (event.key !== "Enter" \|\| event.nativeEvent.isComposing \|\| event.keyCode === 229) return;` |
| Session store | `ui/src/layout/model-choice.tsx` (context provider + hook) (codebase) | context + `useMemo` value |
| Tests | `ui/src/layout/HomeTasks.test.tsx` (codebase) | Home rendered with `openTasks` fixtures, `userEvent`, `findBy*` |

## 11. Files to Change
| Action | File | Insert at / note |
|---|---|---|
| CREATE | `ui/src/layout/task-labels.tsx` | `TaskLabelsProvider`, `useTaskLabels()`, `checkName(raw)` → `{ok:true,name}\|{ok:false,reason:"unsafe"\|"too_long"}`, `orderTasks()`, auto-unhide rule, prune on close |
| CREATE | `ui/src/layout/task-labels.test.tsx` | Unit tests |
| CREATE | `ui/src/layout/TaskMenu.tsx` | Menu button (`aria-haspopup="menu"`, `aria-expanded`) + `role=menu` with `menuitem`s + `RenameDialog` (Popover) |
| UPDATE | `ui/src/layout/TaskStatus.tsx:136-140` | `useTabTitle()` → `(number, folder, name?: string \| null)`; name wins over folder; `unsafeName(name)` → ignore the name (defence in depth) |
| UPDATE | `ui/src/layout/ManagedDeck.tsx` | Wrap the deck in `TaskLabelsProvider`; the tab strip uses `orderTasks(tasks)` minus hidden (unless the task is selected); `⋯` in the header row at :119-125; palette titles at :463; Home props at :600-606 (`hiddenCount`, labels) |
| UPDATE | `ui/src/layout/Home.tsx` | `HomeTask` + `name`, `pinned`, `hidden`; the `OpenTasks` toggle, badge, `⋯`; the full note with the hidden count; the search matches the display name |
| UPDATE | `ui/src/layout/Changes.tsx:102-103, 228` | Pass the name to `tabTitle` |
| UPDATE | `ui/src/i18n/en.json`, `th.json` | Keys in T7 |
| UPDATE | `ui/src/layout/HomeTasks.test.tsx`, `ManagedDeck.test.tsx` | Behaviour |
| UPDATE | `ui/src/a11y.test.tsx` | New states |

## 12. Integration Points
- `ManagedDeck` owns `tasks` (from the snapshot). `TaskLabelsProvider` receives `tasks.map(t => t.task)` and **prunes** any label whose id is gone (an effect on that signature), so a closed task's name can never attach to a later task with a reused id in the same session. Ids only grow within a launch, so it cannot happen anyway, but the prune is defence in depth.
- Auto-unhide: the provider gets `reports[id].state`. If a hidden task's state becomes `need` (or anything not in D-2's set), clear `hidden`.
- The selected task is never filtered out of the tab strip (hiding the selected task first moves the selection to Home; see T4).

## 13. NOT Building
- Persisting anything across launches (D-1 = A). No `preferences.rs`, bridge, contract or desktop change.
- Task history, reopening closed tasks, renaming in the CLI page.
- Drag-to-reorder. More than one pin level.
- Changing the folder, model or anything chela sees. The name is **never** sent to the bridge or chela.

## 14. Step-by-Step Tasks

### T1: CREATE `task-labels.tsx`
- **IMPLEMENT:**
  - State `Record<TaskId, { name: string | null; pinned: boolean; hidden: boolean }>`.
  - `checkName(raw)`: `trim()` → empty → `{ok:true, name:null}` (back to the folder name). Count graphemes with `new Intl.Segmenter(undefined,{granularity:"grapheme"})`; over 60 → `too_long`. `unsafeName(trimmed)` → `unsafe` (refuses bidi controls U+202A-202E/2066-2069, zero-width characters, line separators, tag characters, padded spaces). NFC-normalise before storing.
  - `orderTasks(list, labels)` is a stable sort with pinned first.
  - `hideable(state)` = `state === "done" || state === "blocked"`.
- **MIRROR:** `ui/src/layout/model-choice.tsx` (provider shape), `drawable.ts`.
- **GOTCHA:** never `console.*` a name (Rule #21). The error lines are fixed i18n keys.
- **VALIDATE:** `cd ui && pnpm vitest run src/layout/task-labels.test.tsx`

### T2: UPDATE `TaskStatus.tsx` `useTabTitle`
- **IMPLEMENT:** `(number, folder, name = null) => name && !unsafeName(name) ? t("tabs.titled", { number, folder: name }) : folder ? … : t("tabs.named", …)`. Reusing `tabs.titled` keeps the EN/TH shape "Task N · X".
- **VALIDATE:** `cd ui && pnpm typecheck`

### T3: CREATE `TaskMenu.tsx`
- **IMPLEMENT:**
  - **ARIA menu button pattern**: `<button aria-haspopup="menu" aria-expanded aria-controls aria-label={t("tasks.menu.label",{title})}>`.
  - The menu `role="menu"` holds `role="menuitem"` buttons. ↑ / ↓ / Home / End move focus. Enter / Space activates. **Esc closes the menu and returns focus to the button.** The listener is on the menu element only, so the composer's #259 Esc behaviour is untouched. Tab closes the menu.
  - Items: "Rename…", "Pin to top" / "Unpin", "Hide" (rendered only when `hideable`) / "Show".
  - `RenameDialog` is a `Popover` with a `label` and `<input aria-describedby={counterId errorId} maxLength={200}>`. Enter (not during IME composition: `isComposing || keyCode===229`) = Save. "Use folder name" = clear. The error line is `role="alert"` only after a failed Save.
- **MIRROR:** `ui/src/ui/Popover.tsx`, `ui/src/layout/FolderChip.tsx:180-195`.
- **GOTCHA:** the Popover is a portal, and `otherModalOpen()` (`Palette.tsx:56`) sees `role="dialog"`, so ⌘K correctly does not open over the rename dialog. Keep it that way.
- **VALIDATE:** `cd ui && pnpm lint && pnpm typecheck`

### T4: UPDATE `ManagedDeck.tsx`
- **IMPLEMENT:**
  - Provider around the deck body.
  - Tab strip: render `orderTasks(tasks).filter(t => !hidden(t) || t.task === current?.task)`. Arrow-key navigation (`:483-500`) uses that **displayed** list, not `tasks`. The number comes from `tasks.indexOf(task) + 1`.
  - Header `⋯` next to Close (`:119-125`). Hiding the selected task → `show("home")` and focus Home's list heading.
  - Palette titles with names (`:459-467`). Hidden tasks stay in the palette, so they stay reachable by keyboard.
- **GOTCHA:** `usePaletteTasks` signature JSON (`Palette.tsx:66`) includes the title, so a rename re-registers. That is fine.
- **VALIDATE:** `cd ui && pnpm vitest run src/layout/ManagedDeck.test.tsx`

### T5: UPDATE `Home.tsx`
- **IMPLEMENT:**
  - `OpenTasks` gets `hiddenCount` and shows a native checkbox `"Show hidden ({{count}})"` only when > 0.
  - Hidden rows (when shown) get a "Hidden" text badge (not colour only).
  - Row = Open button + a sibling `TaskMenu` (do not nest the buttons). The name is drawn in `<bdi dir="auto">` with `title=` and the ellipsis box like `data-folder`.
  - The search matches the display name.
  - `full` note: when hidden > 0, use `home.full_hidden`.
- **VALIDATE:** `cd ui && pnpm vitest run src/layout/HomeTasks.test.tsx src/layout/Home.test.tsx`

### T6: UPDATE `Changes.tsx` titles (pass the name)
- **VALIDATE:** `cd ui && pnpm vitest run src/layout/Changes.test.tsx`

### T7: i18n (EN + TH, written natively)
| Key | EN | TH |
|---|---|---|
| `tasks.menu.label` | More actions for {{title}} | ตัวเลือกเพิ่มเติมของ {{title}} |
| `tasks.menu.rename` | Rename… | เปลี่ยนชื่อ… |
| `tasks.menu.pin` | Pin to top | ปักหมุดไว้บนสุด |
| `tasks.menu.unpin` | Unpin | เลิกปักหมุด |
| `tasks.menu.hide` | Hide | ซ่อน |
| `tasks.menu.show` | Show again | แสดงอีกครั้ง |
| `tasks.rename.title` | Rename {{title}} | เปลี่ยนชื่อ {{title}} |
| `tasks.rename.field` | Name | ชื่อ |
| `tasks.rename.count` | {{count}} of 60 | {{count}}/60 ตัวอักษร |
| `tasks.rename.save` | Save | บันทึก |
| `tasks.rename.reset` | Use folder name | ใช้ชื่อโฟลเดอร์ |
| `tasks.rename.too_long` | Use 60 characters or fewer. | ตั้งชื่อได้ไม่เกิน 60 ตัวอักษร |
| `tasks.rename.unsafe` | This name has hidden or special characters. Use letters, numbers and punctuation. | ชื่อนี้มีอักขระพิเศษหรืออักขระที่มองไม่เห็น ใช้ได้แค่ตัวอักษร ตัวเลข และเครื่องหมายวรรคตอน |
| `tasks.rename.session_note` | Names, pins and hidden tasks last until you close the app. | ชื่อ หมุด และงานที่ซ่อนไว้ จะหายไปเมื่อปิดแอป |
| `tasks.pinned` | Pinned | ปักหมุดแล้ว |
| `tasks.hidden_badge` | Hidden | ซ่อนอยู่ |
| `home.tasks.show_hidden` | Show hidden ({{count}}) | แสดงงานที่ซ่อนไว้ ({{count}}) |
| `home.full_hidden` | Two tasks are open ({{count}} hidden). Close one to start another. | เปิดงานไว้ 2 งานแล้ว (ซ่อนอยู่ {{count}} งาน) ปิดงานหนึ่งก่อนเริ่มงานใหม่ |
- `tasks.rename.session_note` is shown in the rename dialog, so A's limit is honest to users.
- **VALIDATE:** `cd ui && pnpm vitest run src/i18n/i18n.test.ts`

### T8: Tests (event-driven, no sleeps). See §15.
- **VALIDATE:** `cd ui && pnpm vitest run src/layout`

### T9: a11y + full gate
- **IMPLEMENT:** axe cases in EN and TH: the Home list with a pinned + renamed task, the menu open, the rename dialog with an error, "Show hidden" on with a hidden row, the full-with-hidden note. ARIA patterns: **menu button** (APG Menu Button), **non-modal dialog** (Popover), **checkbox**, **live region** (status count), **alert** (rename error).
- **VALIDATE:** `cd ui && pnpm lint && pnpm typecheck && pnpm test && pnpm build`

## 15. Testing Strategy
| # | Test | File |
|---|---|---|
| U1 | `checkName`: trims; empty → null; 60 Thai graphemes with tone marks accepted (61 refused) even though the code units are > 60 | task-labels.test.tsx |
| U2 | Refuses U+202E, U+2066-2069, U+200B, U+2028, U+E0041 (tag), a padded result, U+3164 | task-labels.test.tsx |
| U3 | `orderTasks` is stable, pinned first; numbers come from creation order | task-labels.test.tsx |
| U4 | Prune: a label for an id that left `tasks` is removed | task-labels.test.tsx |
| U5 | Auto-unhide: a hidden `done` task whose state becomes `need` is shown again | task-labels.test.tsx |
| B1 | Rename via the Home `⋯`; the tab strip, palette and Changes title show "Task 1 · Invoices" | ManagedDeck.test.tsx |
| B2 | Name `<img src=x onerror=alert(1)>` renders as literal text (no `img` element) | HomeTasks.test.tsx |
| B3 | Enter during IME composition (`isComposing`, keyCode 229) does not save | HomeTasks.test.tsx |
| B4 | Esc in the menu closes it and focuses the `⋯` button; Esc in a task composer does not interrupt a running turn (#259 regression) | ManagedDeck.test.tsx |
| B5 | Pin task 2 → it is first in Home and the tab strip; ArrowRight moves in displayed order; tab numbers unchanged | ManagedDeck.test.tsx |
| B6 | Hide is offered only for done / blocked; hiding the selected task goes Home; "Show hidden (1)" appears; the full note says "(1 hidden)" | ManagedDeck.test.tsx |
| B7 | Close a renamed task, then open a new one: the new task has no name | ManagedDeck.test.tsx |
| B8 | Nothing is sent on the management socket for any label action (`management().sent` unchanged) | ManagedDeck.test.tsx |
| B9 | No `console.*` call contains the name (spy) | task-labels.test.tsx |
| A1-A5 | axe EN + TH (T9) | a11y.test.tsx |

Edge cases checklist: both tasks hidden (Home shows only the toggle + the full note) · a rename while the palette is open (blocked by `otherModalOpen`) · a long Thai name truncating with an ellipsis without clipping upper vowels (the `:lang(th) .truncate` rule) · RTL-letter names (Hebrew / Arabic are allowed letters; `<bdi dir="auto">` isolates them) · 960×640 minimum width with the `⋯` added to the header row.

## 16. Docs Impact
N/A: no `packages/docs/`. `README.md` has no task-list section. The PR body notes "names last for the session" (D-1 = A).

## 17. Gate Compliance
Gate Compliance: N/A, for these reasons (under D-1 = A): no bridge protocol frames or contract fixtures, no `/api` routes, no desktop commands, no `preferences.json` schema change, no entities or enums, no feature flags, no billing. It is a UI-only session store. CI checks that apply: `ui-ok`. (Under D-1 = B, every item in Appendix A applies: `bridge-ok`, desktop `cargo test`, contract fixtures.)

## 18. Validation Commands
1. Static: `cd ui && pnpm lint && pnpm typecheck`
2. Unit: `cd ui && pnpm vitest run src/layout/task-labels.test.tsx`
3. Full suite: `cd ui && pnpm test` (on **Node 22**, see Baseline)
4. Database: N/A
5. Browser: `cd ui && pnpm e2e`
6. Manual: Pixel QA (§21) in `cd desktop && cargo tauri dev`

## 19. Confidence Score
**8/10** (Patterns 2 · Gotchas 2 · Integration 1.5 · Validation 1.5 · Testing 1). This depends on D-1. Under B it is 6/10 until a stable-key design is reviewed.

## 20. Acceptance Criteria
- Rename / pin / hide / show work from Home and from the task header. Names show in tabs, Home, the palette and Changes.
- A name is plain text only, ≤ 60 graphemes, refused if `unsafeName`. Never logged, never sent to the bridge or chela.
- Only done / blocked tasks can be hidden. A task needing an OK is never hidden. The full note counts hidden tasks.
- Esc (#259) is unchanged. No new global shortcuts. IME-safe Enter.
- EN/TH keys equal. axe clean. ≥ 90 % coverage of `task-labels.tsx` and `TaskMenu.tsx`.

## 21. Pixel QA checklist (EN and TH)
1. Home list: default, with one pinned (📌 + "Pinned" sr text), one renamed, both.
2. The `⋯` menu open from Home and from the task header (placement near the right edge, the 960×640 window).
3. The rename dialog: empty, typing (counter), the too-long error, the unsafe error, a long Thai name.
4. The tab strip with a long renamed title (`max-w-[230px]` truncation, the `title` tooltip).
5. "Show hidden (1)" off / on, the hidden badge row; the full note with hidden.
6. Both tasks hidden.
7. Focus rings: the `⋯` button, menu items, dialog fields.
8. If #282 merged first: repeat 1, 2 and 3 in the light theme and at text size L.

## 22. Risks and Mitigations
| Risk | L | I | Mitigation |
|---|---|---|---|
| นุด expects persistence (the issue text) | H | M | D-1 asks up front; the session note in the UI; Appendix A ready |
| Hidden task confusion with the 2-task cap | M | M | The full note counts hidden tasks; the palette still lists them |
| Hiding hides an approval | L | H | D-2 + the auto-unhide rule + test U5 |
| Tab-strip arrow-order bug after sorting | M | L | B5 |
| A name used to spoof UI text ("chela says: …") | L | M | Always prefixed "Task N ·"; `unsafeName` refuses invisible / bidi characters; `<bdi>` isolation |

## 23. Threat model / Out of scope
- **Inputs:** the task name is typed by the local user, but it is still handled as **untrusted text**. It can come from a paste (a web page, a chela reply). It is rendered only as React text inside `<bdi>`, never as HTML, an attribute-built URL or a link. `title=` attributes are set through React (escaped). The length is capped, and invisible / bidi / format characters are refused with the same allowlist as file and folder names (`drawable.ts`, #214/#269).
- **Storage:** memory only (A). Nothing on disk, nothing to the bridge, nothing in logs (Rule #21).
- **Out of scope:** a compromised WebView; screen-reader behaviour beyond macOS VoiceOver; persistence across launches (A).

## 24. Baseline
- Full suite at `a6d8e3a`, local Node v26.12.0: `pnpm test` → **942 passed / 257 failed (7 of 46 files)**. All failures are environmental (`TypeError: Cannot read properties of undefined (reading 'clear')` from Node ≥25's global `localStorage`, e.g. `preferences.test.tsx`). CI uses Node 22 (`.github/workflows/ui.yml`). Re-run on Node 22 and expect it all green first.
- Callers (`grep -rn`):
  - `useTabTitle` ← `Changes.tsx:93,167`, `Home.tsx:149`, `ManagedDeck.tsx:235`, `TaskTabs.tsx:25`.
  - `HomeTask` ← `Home.tsx:28,32`, `ManagedDeck.tsx:600`.
  - `unsafeName` ← `Home.tsx:151` (+ `drawable.ts`).
  - Tests: `HomeTasks.test.tsx`, `Home.test.tsx`, `ManagedDeck.test.tsx` (1007 lines), `TaskTabs.test.tsx`, `a11y.test.tsx`.

## 25. Cross-plan notes (batch 280/281/282)
- **Under ⭐ A, #281 does not touch `desktop/src-tauri/src/preferences.rs`, the bridge preferences types or the UI preferences plumbing**, so there is **no** merge conflict with #282 there.
- Under **B** it would: both #281 and #282 extend `Record` / `OnDisk` / `decode` / `encode` (desktop `preferences.rs`), the bridge `Preferences` + `WireCommand::Preferences` + `PreferencesEntry`, the contract fixtures and `ui/src/bridge/management.ts` `preferencesOf`. The **second to merge rebases**. Fields are additive, serde-defaulted, unknown or invalid → default (Appendix A).
- Shared touch points under A: `en.json` / `th.json` (new keys), `a11y.test.tsx`, `Home.tsx` (#282's text-size codemod rewrites `text-[13px]` classes in `Home.tsx`, `ManagedDeck.tsx` and `Changes.tsx`). Expect textual conflicts and keep both sides; the second to merge rebases.

## Appendix A: persistence design if D-1 = B (not built under A)
- **Stable key:** the desktop mints `task_key` = 128-bit random hex at accepted create. The bridge carries it in the snapshot task row (new optional field; contract fixture). Labels are keyed by `task_key`, **never** by `TaskId`.
- **Disk (`preferences.rs`):** `Record.task_labels: Vec<(String /*key*/, TaskLabel{ name: Option<String>, pinned: bool, hidden: bool })>`. Decode it as optional: missing / non-array → empty; each entry is checked on its own (key = 32 lowercase hex; name ≤ 240 bytes UTF-8 + ≤ 60 graphemes + `folder::spoofable(name) == false`, else the name is dropped). Keep at most 32 entries, most recent first, so the file stays far below `MAX_BYTES` (16 KiB): 32 × ~300 B ≈ 9.6 KiB worst case. Re-check the budget together with #282's fields. `OnDisk` gains `task_labels`, and the `VERSION` stays 1 (older apps ignore unknown keys; a downgrade then drops them on its next save; document that).
- **Wire:** a new `/manage` command `task_label {request, task_key, name, pinned, hidden}` (separate from `preferences`, so the full-set preferences save stays small). `deny_unknown_fields`, closed checks. The bridge never stores it.
- **PR stack (B):** PR1 bridge + contract + desktop (≈450) · PR2 UI (≈700, this plan). PR2 depends on PR1.


## Owner decisions (นุด, 2026-12-14) — these OVERRIDE anything above
- **D-1 = A:** labels are kept for the session only, in UI state. No persistence, no preferences.rs change. Keep the appendix for B, but do not implement it.
- **Hide:** only for done or can't-continue tasks. A hidden task that starts waiting for an OK reappears automatically.
- **Rename:** the name replaces only the folder part ('Task 1 · name').
