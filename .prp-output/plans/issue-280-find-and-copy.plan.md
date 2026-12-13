---
status: pending
runner: pnpm (ui/)
mode: full (--no-interact)
issue: gobikom/chela-app#280
base: main a6d8e3a
---

# Plan: #280 Find in conversation (⌘F) and copy buttons for replies and code blocks

> Plans are written by the orchestrator (GG) and peer-reviewed before implementation. Implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.

## 1. Summary
Add a **find bar** to a task's conversation. ⌘F (Ctrl+F off Apple) opens it. It highlights every match and shows "N of M" in a polite live region. Enter / Shift+Enter (and the ↓ / ↑ buttons) move between matches. Also add a **Copy** button to every chela reply, and to every fenced code block inside a reply. Copy writes plain text only and shows a short "Copied" toast. This is UI only. There is no bridge or desktop change, and no new dependency.

## 2. User Story
As a non-technical chela-app user reading a long task conversation,
I want to find a word in it and copy a reply or a block of code with one click,
so that I can reuse what chela wrote without scrolling or selecting text by hand.

## 3. Problem / Solution
- **Problem:** today a reply is one plain-text bubble (`ui/src/chat/Chat.tsx:60-63`, `whitespace-pre-wrap`). There is no way to search it, the WKWebView has no built-in find, and copying means dragging a selection. Fenced code (```) shows as raw backticks inside the bubble.
- **Solution:**
  - (a) A pure text module splits a message into prose and fenced-code segments, and finds case-insensitive, grapheme-safe matches.
  - (b) A custom `Text` part for `MessagePrimitive.Parts` renders those segments as plain text nodes plus `<mark>` and `<pre><code>`. It never uses `dangerouslySetInnerHTML`.
  - (c) A `FindBar` above the log owns the query and the active match.
  - (d) A `CopyButton` (mirrors `ui/src/ui/CopyCommand.tsx`) sits on each reply and each code block.

## 4. Assumptions (--no-interact)
- A1. "Code block" means a **fenced block** (a line starting with ``` up to the next line that is only ```). Replies have no markdown renderer, and we do not add one (same stance as #214: no renderer). An unclosed fence that is still streaming counts as a code block up to the end of the text. Inline `code` stays prose. → see Decision D-1.
- A2. Find searches the visible task's **user and chela messages** only. It does not search approval cards, status lines, the Thinking row or the Changes pane.
- A3. "Toast" = one small `role="status"` chip at the bottom of the chat pane. It also flips the button label to "Copied", and it clears after 2 s. There is no global toast system today. → see Decision D-2.
- A4. Copy reply = the message's stored text (`Message.text`), which is exactly what the bubble renders: plain text with the fences included. Copy code = the block's inner text without the fence lines or the language tag.
- A5. ⌘G / ⇧⌘G are **not** added (avoids new global keys). Enter / Shift+Enter inside the find field, plus the buttons, are enough.

## 5. Decisions for นุด (defaults applied, implementer proceeds unless overridden)
| ID | Question | A | B | C | ⭐ Pick |
|----|----------|---|---|---|--------|
| D-1 | What counts as a "code block"? | Fenced ``` blocks only, shown as monospace `<pre>` with Copy. Nothing else changes. | No block detection: only the per-reply Copy (does not meet the issue) | Add a markdown renderer | ⭐ **A**: it meets the issue with no new dependency, and no HTML from chela text |
| D-2 | What is the "Copied" feedback? | Button label flips + one per-chat `role=status` toast chip (2 s) | Label flip + sr-only live text (CopyCommand today), no visual toast | A new app-wide toast system | ⭐ **A**: the issue asks for a toast, and A keeps it local and small |

## 6. Metadata
| Field | Value |
|---|---|
| Type | NEW_CAPABILITY |
| Complexity | **MEDIUM**: a new keyboard shortcut over several mounted chats, grapheme-safe matching for Thai, a custom part renderer, a11y live regions. More than `--fast` covers, so the full plan is used. |
| Systems | `ui/` only (chat, i18n, a11y tests) |
| Dependencies | none new (`@assistant-ui/react` 0.15.38 `MessagePrimitive.Parts components={{ Text }}`, `Intl.Segmenter` built in) |
| Tasks | 8 |
| Runner | `pnpm` (in `ui/`) |
| Type Check | `cd ui && pnpm typecheck` |
| Lint | `cd ui && pnpm lint` |
| Test | `cd ui && pnpm test` |
| Build | `cd ui && pnpm build` |
| Tier | normal: UI-only, with no gate, policy, parser-of-untrusted-protocol or security path (Design-first not triggered; new file names avoid `pars`/`validat`) |
| Est. lines | ~620 counted (≈300 product + ≈320 tests). One PR, under 800. |

## 7. UX Design

```
BEFORE                                         AFTER
┌ Task tab ───────────────────────────┐        ┌ Task tab ───────────────────────────┐
│ ❯ chela                             │        │ [🔍 find…      ] 2 of 5  ↑ ↓  ×     │ ← ⌘F (role=search)
│ Here is the script:                 │        │ ❯ chela                     [Copy]  │
│ ```bash                             │        │ Here is the ▮script▮:               │ ← <mark>, active = ring
│ echo hi                             │        │ ┌ bash ─────────────── [Copy] ┐     │
│ ```                                 │        │ │ echo hi                      │     │ ← <pre><code> dir=ltr
│ (select by hand to copy)            │        │ └──────────────────────────────┘     │
│ [composer…]                         │        │                       ( Copied ✓ )  │ ← role=status toast
└─────────────────────────────────────┘        │ [composer…]                         │
                                               └─────────────────────────────────────┘
```

| Location | Before | After | User action | Impact |
|---|---|---|---|---|
| Task tab / CLI chat | No find | Find bar above the log | ⌘F / Ctrl+F | Highlights matches, "N of M" announced |
| Find field | n/a | Enter = next, Shift+Enter = previous, Esc = close the bar and return focus | keys | Moves the active match into view |
| chela reply header | Label only | + Copy button (`aria-label` "Copy reply") | click | Plain text on the clipboard + toast |
| Fenced code | Raw backticks in the prose | Monospace block + Copy (`aria-label` "Copy code") | click | The code only, without fences |
| Clipboard denied | n/a | Toast "Couldn't copy…" (warn) | click | Honest failure |

## 8. Mandatory Reading
| P | File | Why |
|---|---|---|
| P0 | `ui/src/chat/Chat.tsx:40-71, 126-129, 253-292` | Bubble, the components map, composer props (#259 `cancelOnEscape: false`), the log Viewport |
| P0 | `ui/src/ui/CopyCommand.tsx:1-49` | The copy pattern: clipboard try/catch, COPIED_MS, select-on-fail, live text |
| P0 | `ui/src/layout/Palette.tsx:38-58` | Global ⌘ shortcut: `code` fallback for the Thai layout, `otherModalOpen()` guard |
| P0 | `ui/src/layout/Composer.tsx:73-81` | IME guard `isComposing \|\| keyCode === 229` (WKWebView) |
| P1 | `ui/src/layout/ManagedDeck.tsx:108-150` | Every task tab mounts a `Chat`. Hidden ones carry `hidden` on the tabpanel |
| P1 | `ui/src/layout/Changes.tsx:120-150` | Untrusted text only as text children of `<pre dir="ltr">` |
| P1 | `ui/src/a11y.test.tsx:94-140` | How chat states get axe-checked in EN and TH |
| P2 | `ui/src/i18n/i18n.test.ts:7` | EN and TH key sets must be equal |

## 9. Patterns to Mirror
| Category | Source | Snippet |
|---|---|---|
| Copy | `ui/src/ui/CopyCommand.tsx:13-31` (codebase) | `try { await navigator.clipboard.writeText(command); } catch { setState("failed"); … return; } setState("copied"); timer.current = setTimeout(() => setState("idle"), COPIED_MS);` |
| Global shortcut | `ui/src/layout/Palette.tsx:39-46` (codebase) | `if (!(event.metaKey \|\| event.ctrlKey) \|\| event.altKey \|\| event.shiftKey) return; if (event.key.toLowerCase() !== "k" && event.code !== "KeyK") return; … if (otherModalOpen()) return;` |
| IME | `ui/src/layout/Composer.tsx:79` (codebase) | `event.nativeEvent.isComposing \|\| event.keyCode === 229` |
| Untrusted text | `ui/src/layout/Changes.tsx:145` (codebase) | `<pre dir="ltr" className="m-0 whitespace-pre-wrap font-mono text-xs [overflow-wrap:anywhere]">` |
| Live region | `ui/src/chat/Chat.tsx:337-342` (codebase) | `<div aria-live="polite" className="sr-only">{announce}</div>`, always mounted |
| Part renderer | `@assistant-ui/react` 0.15.38 `MessagePrimitive.Parts` (external) | `components={{ Text: (props) => … props.text … }}` |
| Tests | `ui/src/chat/Chat.test.tsx:14-25, 51-60` (codebase) | `TaskOwner` wrapper, `useStore.setState(getInitialState())`, `userEvent`, `findBy*`/`waitFor` (no sleeps) |

## 10. Files to Change
| Action | File | Insert at / note |
|---|---|---|
| CREATE | `ui/src/chat/find-text.ts` | Pure: `segments(text)` (prose/code), `findMatches(text, query)` → `{start,end}[]`, grapheme-expanded. No React. |
| CREATE | `ui/src/chat/find-text.test.ts` | Unit tests (table below) |
| CREATE | `ui/src/chat/FindBar.tsx` | `FindContext` (query, active `{messageId, index}`, register counts) + bar UI |
| CREATE | `ui/src/chat/CopyButton.tsx` | Takes a `getText()`, reports to `onResult("copied"\|"failed")`. Mirrors CopyCommand without rendering the text |
| UPDATE | `ui/src/chat/Chat.tsx` | (1) `MessageText` part with marks + fences + code Copy; (2) Bubble header Copy for `chat.chela`, after line 58; (3) `FindProvider` wrapping `ThreadPrimitive.Root` (line 267); (4) `FindBar` above the Viewport; (5) toast `role=status` next to the live regions at 337-342 |
| UPDATE | `ui/src/chat/Chat.test.tsx` | find + copy behaviour tests (append a `describe("find and copy")`) |
| UPDATE | `ui/src/a11y.test.tsx` | New cases in "CLI page" and "Managed": find bar open with matches / no match, toast shown, code block |
| UPDATE | `ui/src/i18n/en.json`, `ui/src/i18n/th.json` | New `find.*` and `copy.*` keys (below) |

## 11. Integration Points
- `Chat.tsx:62` `<MessagePrimitive.Parts />` → `<MessagePrimitive.Parts components={{ Text: MessageText }} />`. `MessageText` reads the message id via `useAuiState((s) => s.message.id)` and the query from `FindContext`.
- `Chat.tsx:267` wrap in `<FindProvider rootRef={conversation} composerId={composerId}>`. The keydown listener lives in the provider and acts **only if** `!rootRef.current?.closest("[hidden]")` (hidden task tabs), `!otherModalOpen()` (export it from `Palette.tsx` or copy the selector) and the palette is closed.
- Message order for "N of M" = `shown` order (`Chat.tsx:124`). The provider keeps a `Map<messageId, count>` that each `MessageText` registers in an effect. The global index = the sum of counts before the message, plus the local index.

## 12. NOT Building
- A markdown renderer, syntax highlighting, or inline-`code` copy (D-1).
- Search across tasks, or in the Changes / approval / status text (A2).
- Regex, whole-word or case-sensitive options. ⌘G / ⇧⌘G (A5).
- An app-wide toast system (D-2).
- Persisting the query across tab switches or restarts.

## 13. Step-by-Step Tasks

### T1: CREATE `find-text.ts`
- **IMPLEMENT:**
  - `segments(text): ({kind:"prose", text} | {kind:"code", lang:string, text:string, closed:boolean})[]`. Fences are matched line-based: ```` ^```([^\n`]*)$ ````. The language tag is trimmed, then cut to 20 characters (`[A-Za-z0-9+#._-]` only, else `""`). **Never build a RegExp from the query.**
  - `fold(ch)` = `ch.toLowerCase()` if it keeps the same length, else `ch`. This keeps index mapping 1:1 (no İ→i̇ drift).
  - `findMatches(text, query)` is a plain `indexOf` loop over the folded strings. It skips an empty or whitespace-only query and caps at 1 000 matches per message. Each match then **expands to grapheme boundaries** with `new Intl.Segmenter(undefined, {granularity:"grapheme"})`, so a Thai consonant + vowel/tone mark is never split across `<mark>`. Overlapping matches merge.
- **MIRROR:** `ui/src/layout/changes-data.ts:58-110` (`visible()`: a pure segmenter returning parts).
- **GOTCHA:** a query that is itself only a combining mark ("่") matches inside clusters. After expansion it highlights the whole cluster: acceptable and tested.
- **VALIDATE:** `cd ui && pnpm vitest run src/chat/find-text.test.ts`

### T2: CREATE `CopyButton.tsx`
- **IMPLEMENT:** `<button type="button" aria-label={label}>` with a copy icon from `ui/icons.tsx` (or text "Copy"). On click: `navigator.clipboard.writeText(getText())`, then `onResult`. The label flips to `copy.copied` for 2 s. **No text in any `console.*`** (Rule #21). The failure path does not select the text: the toast says to select it by hand.
- **MIRROR:** `ui/src/ui/CopyCommand.tsx:7-31`.
- **VALIDATE:** `cd ui && pnpm typecheck`

### T3: CREATE `FindBar.tsx` (provider + bar)
- **IMPLEMENT:**
  - State: `open`, `query`, `active` (global index), `counts: Map`.
  - ⌘F / Ctrl+F (`event.key.toLowerCase()==="f" || event.code==="KeyF"`, no Alt or Shift) → `preventDefault`, then open + focus + select the field. When the bar is already open, it just refocuses.
  - The bar is `<div role="search" aria-label={t("find.label")}>` with a `<input type="search" aria-label={t("find.input")}>`, buttons "Previous match" / "Next match" (`aria-controls` the log id), "Close find", and the count text. A separate always-mounted `<div aria-live="polite" className="sr-only">` carries `find.count` / `find.none`. The update is debounced to the query settle via `useDeferredValue`, not a timer.
  - The field's onKeyDown returns early on `isComposing || keyCode===229` (Thai IME). Enter → next, Shift+Enter → previous (wraps). **Esc → close the bar and focus the composer** (`document.getElementById(composerId)`). It stops propagation so nothing else sees this Esc. The composer's own Esc (#259, `cancelOnEscape:false`) is untouched because the listener is on the find input only.
  - The active `<mark data-active>` gets `scrollIntoView({block:"nearest"})` in an effect keyed on `active`.
- **GOTCHA:** messages stream. When counts change, clamp `active` to `total-1` and never jump to 0 unless the active match disappeared. Do not steal focus from the composer when counts change.
- **VALIDATE:** `cd ui && pnpm typecheck && pnpm lint`

### T4: UPDATE `Chat.tsx`: renderer and copy
- **IMPLEMENT:**
  - `MessageText({ text })`: `segments(text)` memoised. Prose renders as text nodes with `<mark className="rounded-sm bg-warn/30 text-fg">` around matches. The active match gets `outline outline-2 outline-accent` + `data-active`. Code renders as `<figure>` with a caption row (language tag as text + `CopyButton aria-label={t("copy.code_label")}`) and `<pre dir="ltr" tabIndex={0} className="… font-mono text-xs">` (focusable, so it scrolls by keyboard). Matches are highlighted in code too.
  - Bubble: for `chat.chela` with non-empty text, put a `CopyButton aria-label={t("copy.reply_label")}` in the header row (line 56-58). `getText` reads the latest text at click time via `useAuiState((s) => s.message.content)`.
  - The toast: `const [toast, setToast] = useState<"copied"|"failed"|null>(null)`, provided through context to CopyButtons. It renders inside an always-mounted `role="status"` element (visual chip when set, empty when not).
- **GOTCHA:** the user bubble keeps `whitespace-pre-wrap`. The code `<pre>` must not inherit `[overflow-wrap:anywhere]` sideways scroll issues: give it its own `overflow-x-auto`. Only `user` and `chela` bubbles get marks. The `chat.you` sr-only label must stay.
- **VALIDATE:** `cd ui && pnpm vitest run src/chat/Chat.test.tsx`

### T5: i18n keys (EN + TH, written natively)
| Key | EN | TH |
|---|---|---|
| `find.label` | Find in conversation | ค้นหาในบทสนทนา |
| `find.input` | Find text | คำที่ต้องการหา |
| `find.placeholder` | Find in this task… | หาในงานนี้… |
| `find.count` | {{current}} of {{total}} | {{current}} จาก {{total}} |
| `find.none` | No matches | ไม่เจอคำนี้ |
| `find.prev` | Previous match | ผลก่อนหน้า |
| `find.next` | Next match | ผลถัดไป |
| `find.close` | Close find | ปิดการค้นหา |
| `copy.reply_label` | Copy reply | คัดลอกคำตอบ |
| `copy.code_label` | Copy code | คัดลอกโค้ด |
| `copy.copy` | Copy | คัดลอก |
| `copy.copied` | Copied | คัดลอกแล้ว |
| `copy.failed` | Couldn't copy. Select the text and copy it yourself. | คัดลอกไม่ได้ ลองเลือกข้อความแล้วคัดลอกเอง |
- **VALIDATE:** `cd ui && pnpm vitest run src/i18n/i18n.test.ts`

### T6: Chat tests (event-driven, no sleeps)
- **IMPLEMENT:** see §14. Mock `navigator.clipboard.writeText` with `vi.fn().mockResolvedValue(undefined)` / `mockRejectedValue`. Wait with `await screen.findByRole("status")` / `waitFor`. For the 2 s clear, use `vi.useFakeTimers()` + `vi.advanceTimersByTime`, never real waits.
- **VALIDATE:** `cd ui && pnpm vitest run src/chat`

### T7: a11y tests
- **IMPLEMENT:** CLI page: "find bar with matches", "find bar no match", "reply with a code block and a Copied toast". Managed: "find bar on the visible task while a second task is hidden". Run in EN and TH like the existing cases. ARIA patterns: **search landmark** (`role=search`), **live region** (polite status), **button with accessible name**, **focusable scroll region** (`pre tabIndex=0`).
- **VALIDATE:** `cd ui && pnpm vitest run src/a11y.test.tsx`

### T8: Full gate
- **VALIDATE:** `cd ui && pnpm lint && pnpm typecheck && pnpm test && pnpm build`

## 14. Testing Strategy
| # | Test | File |
|---|---|---|
| U1 | Case-insensitive Latin ("Hello" finds "hello", "HELLO") | find-text.test.ts |
| U2 | Thai "ที่" in "ที่นี่ที่" → 2 matches, each boundary on a grapheme edge | find-text.test.ts |
| U3 | Query = consonant "ก" in "กี่" → the mark covers the full cluster "กี่" | find-text.test.ts |
| U4 | Regex metacharacters `.*(` are matched literally (no RegExp) | find-text.test.ts |
| U5 | Empty / whitespace query → 0 matches. The cap holds at 1 000 | find-text.test.ts |
| U6 | Fences: closed, unclosed (streaming), language tag cut and filtered, ``` inside prose mid-line ≠ fence | find-text.test.ts |
| U7 | `İ` and other length-changing folds keep indexes 1:1 | find-text.test.ts |
| C1 | ⌘F and Ctrl+F open + focus; `code:"KeyF"` with `key:"ด"` (Thai layout) opens | Chat.test.tsx |
| C2 | ⌘F does nothing while a `role=dialog` / `aria-modal` is open | Chat.test.tsx |
| C3 | Enter / Shift+Enter cycle and wrap; the live text says "2 of 3" | Chat.test.tsx |
| C4 | Enter with `isComposing:true` / `keyCode:229` does **not** move | Chat.test.tsx |
| C5 | Esc in the find field closes it and focuses the composer; a running turn is **not** interrupted (`client.send` not called with `interrupt`): #259 regression | Chat.test.tsx |
| C6 | A streamed chunk adding matches keeps the active match | Chat.test.tsx |
| C7 | Copy reply writes the exact stored text; Copy code writes the inner text without fences | Chat.test.tsx |
| C8 | Clipboard rejection → `copy.failed` toast; nothing logged (`vi.spyOn(console,"error")` not called with the text) | Chat.test.tsx |
| C9 | Managed: two tabs, ⌘F opens only on the selected tab's chat | Chat.test.tsx or ManagedDeck.test.tsx |
| C10 | Chela text `<img src=x onerror=…>` renders as literal text inside mark/pre (no element created) | Chat.test.tsx |
| A1-A4 | axe EN + TH for the states in T7 | a11y.test.tsx |

Edge cases checklist: bidi/RTL text inside a match (marks are inline, so no direction change) · a very long single-line code block (sideways scroll, not page growth) · 0 messages (the bar shows "No matches") · the task stops while the bar is open · offline · the CLI page (single Chat).

## 15. Docs Impact
`README.md` has no keyboard-shortcut list. N/A for docs pages (no `packages/docs/` in this repo). The release notes line goes in the PR body.

## 16. Gate Compliance
Gate Compliance: N/A, for these reasons: no bridge protocol frames, no `/api` routes, no desktop commands, no preferences schema, no entities or enums, no feature flags, no billing. It is a UI-only renderer + shortcut. CI checks that apply: `ui-ok` (lint, typecheck, test, build).

## 17. Validation Commands
1. Static: `cd ui && pnpm lint && pnpm typecheck`
2. Unit: `cd ui && pnpm vitest run src/chat/find-text.test.ts`
3. Full suite: `cd ui && pnpm test` (run on **Node 22** as CI does; see Baseline)
4. Database: N/A (no DB)
5. Browser: `cd ui && pnpm e2e` (existing smoke + thai specs must stay green)
6. Manual: Pixel QA checklist (§21) in the desktop app (`cd desktop && cargo tauri dev`) and `cd ui && pnpm dev`

## 18. Confidence Score
**8/10** (Patterns 2 · Gotchas 2 · Integration 1.5 · Validation 1.5 · Testing 1). The risk is the assistant-ui `Text` part re-render on stream and the per-message count registration.

## 19. Acceptance Criteria
- ⌘F / Ctrl+F opens find on the visible task only. Case-insensitive, Thai-safe highlighting. "N of M" is announced politely. Enter / Shift+Enter navigate. Esc closes and returns focus. Composer Esc behaviour (#259) is unchanged.
- Every chela reply and every fenced code block has a Copy button. The clipboard gets plain text only. A "Copied" / "Couldn't copy" toast shows.
- No chela text, query or copied text in logs (Rule #21). No `dangerouslySetInnerHTML`.
- EN + TH keys equal. axe has no new violations. Unit tests cover ≥ 90 % of `find-text.ts`, `FindBar.tsx`, `CopyButton.tsx`.

## 20. Completion Checklist
- [ ] L1 lint + typecheck · [ ] L2 unit · [ ] L3 full suite (Node 22) · [ ] L4 N/A · [ ] L5 e2e · [ ] L6 pixel QA screenshots attached to the PR

## 21. Pixel QA checklist (screens to screenshot, EN and TH)
1. Find bar closed vs open, empty field (task tab, 960×640 minimum and wide).
2. Matches highlighted, with the active match ring visible against the bubble and against the user bubble (`bg-raised`).
3. "No matches" state.
4. Thai query highlighting a word with an upper vowel + tone mark (no clipped or dotted-circle marks).
5. A reply with a code block: the language tag, Copy, a long line scrolling sideways.
6. Copy button hover / focus-visible ring, and the "Copied" toast; the "Couldn't copy" toast in warn colour.
7. Two task tabs: ⌘F on tab 2 does not show the bar on tab 1.
8. Narrow layout (≤720 px, stacked grid) with the bar open.
9. If #282 merged first: repeat 2, 5 and 6 in the light theme (contrast of `bg-warn/30` mark on the light surfaces).

## 22. Risks and Mitigations
| Risk | L | I | Mitigation |
|---|---|---|---|
| ⌘F handled by several mounted chats | M | M | `closest("[hidden]")` guard + C9 test |
| A Thai mark splitting a cluster (dotted circles) | M | M | Grapheme expansion (U2, U3) + pixel QA 4 |
| Re-render cost on long chats while streaming | L | M | memoise `segments`; the matches cap; `useDeferredValue` for the query |
| `<mark>` colour fails contrast in the future light theme (#282) | M | L | Use `bg-warn/30` + `text-fg`. #282's contrast test adds a mark-over-surface row (noted in the #282 plan) |
| Clipboard API refused in WKWebView | L | M | Failure toast; the already-shipped CopyCommand path proves the API works today |

## 23. Threat model / Out of scope
- **Inputs and who controls them:** reply text comes from chela (and so from the model and any file it read). It is untrusted, so it is rendered only as React text children (never HTML or links), inside `<pre dir="ltr">` for code. The find query is local user text, used only in `indexOf`, so there is no RegExp (no ReDoS or regex injection). The clipboard is write-only: we never read it.
- **Logging:** no `console.*` with message text, query or language tag (Rule #21).
- **Bidi / invisible characters:** reply text is shown as today (this change does not add the `⟨U+XXXX⟩` stand-ins for chat text; that is the Changes-preview policy). Copy writes the exact text, invisible characters included, so what the user pastes is what chela wrote.
- **Out of scope:** a compromised WebView or host, other apps reading the clipboard, and screen readers on platforms other than macOS VoiceOver (manual QA only on macOS).

## 24. Baseline
- Full suite at `a6d8e3a`, local Node v26.12.0: `pnpm test` → **942 passed / 257 failed (46 files, 7 failing)**. Every failure comes from the environment (`TypeError: Cannot read properties of undefined (reading 'clear')`, the Node ≥25 global `localStorage` shadowing jsdom), e.g. `preferences.test.tsx`. CI pins **Node 22** (`.github/workflows/ui.yml`). The implementer must run the suite on Node 22 (`nvm use 22`) and expect it all green before changing anything.
- Changed symbols and their callers (`grep -rn`):
  - `Chat` ← `ui/src/App.tsx:39`, `ui/src/layout/ManagedDeck.tsx:131`. Tests: `ui/src/chat/Chat.test.tsx` (1010 lines), `a11y.test.tsx`, `ManagedDeck.test.tsx`.
  - `Bubble` / `MessagePrimitive.Parts` are local to `Chat.tsx`.
  - `otherModalOpen` is local to `Palette.tsx:56`. If exported, its only caller stays `Palette.tsx:45`.
  - No existing `KeyF` / `"f"` shortcut anywhere in `ui/src` (`grep -rn "KeyF"` → none).

## 25. Cross-plan notes (batch 280/281/282)
- #280 does **not** touch `desktop/src-tauri/src/preferences.rs` or the preferences plumbing, so it has no conflict with #281/#282 there.
- Shared touch points: `en.json` / `th.json` (new keys only, so append conflicts are trivial) and `a11y.test.tsx` (new `it` blocks). Whoever merges second rebases and keeps both sides.
- If #282 (light theme) merges first, re-check the mark and toast colours against the light tokens (Pixel QA 9).


## Owner decisions (นุด, 2026-12-14) — these OVERRIDE anything above
- **Scope cut:** do NOT add fenced-code-block rendering or per-code-block Copy buttons. Those move to #285, which brings a full markdown renderer.
- This PR is ⌘F find-in-conversation plus a Copy button for each whole assistant reply. Copy gives plain text.
- Add the small 'Copied' toast inside the chat pane, as planned.
- Drop every task, test and file in this plan that exists only for code blocks.
