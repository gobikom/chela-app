---
status: pending
runner: pnpm (ui/) · cargo (desktop/src-tauri, only if Option B is signed off)
mode: full (--no-interact --alternatives 2)
security_signoff: awaiting-owner
---

# Plan: render assistant replies as markdown (safe renderer, code-block Copy). chela-app#285

> Plans are written by the orchestrator (GG) and peer-reviewed before implementation. Implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.

> 🔒 **STATUS: AWAITING OWNER SECURITY SIGN-OFF (นุด).** Do not write code until นุด has approved **SD-1** (how links open) and **SD-2** (the dependency) in [Security decisions](#security-decisions-need-owner-sign-off). The rest of this plan assumes the ⭐ picks. If นุด picks differently, only Tasks 6 and 9 and the PR stack change.

> **Depends on:** PR #289 (#280 Find + whole-reply Copy) merged first. This plan builds on its `MessageText`, `FindBar.tsx`, `find-text.ts` and `CopyButton.tsx`. Theme tokens come from #282; PR #288 is plumbing only, and the light theme lands in #282 PR2.

## Summary
Today assistant replies render as plain text, through `MessagePartPrimitive.Text` or, after #289, through `MessageText` with Find highlighting. This plan renders **assistant** replies as markdown. User messages stay plain text. The parser is `marked`'s **lexer only**, at an exact pinned version. Its token tree is drawn by our own small React renderer (`ui/src/chat/Markdown.tsx`). The renderer never produces HTML strings, never uses `dangerouslySetInnerHTML`, and never draws `<img>` or `<a href>` in this PR (⭐ SD-1 Option A).

The renderer also builds a **plain-text projection** of what it draws. Each visible text leaf gets offsets in that projection. Find (#280) runs its existing `findMatches` over the projection instead of over the markdown source, so matches and counts follow the rendered text, and a match that spans formatting (`**bo**ld`) still highlights.

Each fenced code block gets the #289 `CopyButton`, which copies the exact code text. The whole-reply Copy keeps copying the markdown source. Neither copy ever produces HTML.

## User Story
As a person reading chela's replies in chela-app
I want headings, lists, emphasis, tables, inline code and code blocks drawn as formatted text, with a Copy button on each code block
So that I can read long answers and reuse code without picking characters out of raw markdown, and nothing in a reply can run, load or open anything without my say.

## Problem / Solution Statements
- **Problem:** replies are plain `white-space: pre-wrap` text. Markdown syntax (`**`, `|---|`, ```` ``` ````) shows literally, and code is hard to copy exactly.
- **Solution:** a lexer-only markdown parser plus an allowlist React renderer. Testable by: (1) every boundary case B1–B16 below has its own test; (2) an allowlist walker test fails if any element or attribute outside the allowlist appears; (3) the #289 Find and Copy tests stay green, and new tests cover Find over rendered markdown.

## Invariant
**Invariant:** text from an assistant reply can only become (a) React text nodes and (b) elements from a fixed allowlist: `p br h3 h4 h5 h6 ul ol li strong em del code pre bdi blockquote hr table thead tbody tr th td mark span button div`. No element loads a resource (`img`, `video`, `audio`, `iframe`, `object`, `embed`, `link`, `source`, `svg <image>`). Reply text never becomes an attribute value. The one exception is `start` on `<ol>`, which is parsed as an integer and clamped. Under SD-1 B this still holds: the URL goes to IPC as an argument and never becomes an `href`. Nothing the renderer does writes reply text to any log.

**Verified by:**
- `ui/src/chat/Markdown.test.tsx › allowlist walker`: renders the corpus `MD_CORPUS` (all B-cases plus the CommonMark and GFM spec examples that contain HTML, links or images) and walks the DOM. It fails on any tag outside the allowlist, any attribute other than `class`, `data-active`, `data-md`, `aria-*`, `type`, `scope`, `dir`, `start` or `role`, and any `href` or `src` at all.
- `grep -rn "dangerouslySetInnerHTML\|innerHTML\|insertAdjacentHTML" ui/src/chat` → no hits (a test greps it; see Task 8).
- `Markdown.test.tsx › no logging`: spies on `console.*` for the whole corpus plus a forced lexer throw, and expects 0 calls.
- Backstop, not relied on: the bridge CSP `img-src 'self'` (bridge/src/server/headers.rs:31-37) already blocks remote images.

### Invariant coverage table
| Arm | Expected result | Test row | Mutation that turns it red |
|---|---|---|---|
| raw HTML block/inline | literal text, no element | T-B1 | render `html` token via `dangerouslySetInnerHTML` |
| link of any scheme | text + visible URL, no `<a href>` | T-B2, T-B3 | render `<a href={token.href}>` |
| image of any URL | fixed "image not shown" + alt text, no `<img>` | T-B4, T-B5 | render `<img src>` |
| entity → control char | entity drawn literally, no U+202E in DOM | T-B6 | decode entities (`he`/DOMParser) |
| lexer failure | plain-text fallback, 0 console calls | T-B11 | `console.error(e)` in the catch |

## Design Alternatives

### Task boundary cases (both designs are judged against this table)
| # | Boundary case | Required outcome |
|---|---|---|
| B1 | Raw HTML, block (`<div onclick>`) and inline (`<b>`, `<script>`) | Drawn as literal source text; no element created |
| B2 | Links with `javascript:`, `data:`, `vbscript:`, `file:`, relative, protocol-relative `//x` | Never actionable; shown as plain text |
| B3 | Links `http:`, `https:`, `mailto:`, autolinks `<https://…>`, GFM bare URLs | Per SD-1. ⭐A: label plus the URL as visible LTR text, not actionable |
| B4 | Remote image `![a](https://t.example/p.gif)` | No `<img>`, no network request; fixed "Image not shown" plus alt text |
| B5 | Same-origin image `![a](/api/x)` (CSP `'self'` would allow it) | No `<img>` either |
| B6 | Character references `&#x202E;`, `&#8203;`, `&amp;` | Not decoded. Source drawn literally, so an entity can never produce a bidi or invisible char |
| B7 | Code (inline and fenced) containing bidi controls or RTL text | Wrapped in `<bdi dir="ltr">` like ApprovalCard.tsx:184; Copy gives exact bytes |
| B8 | Find query across formatting (`**bo**ld`, query `bold`) | 1 match, highlighted as 2 `<mark>` pieces sharing `data-active` |
| B9 | Find query equal to markdown syntax (`**`, `|---`) | 0 matches unless those chars are visibly drawn |
| B10 | Streaming: unclosed fence, half table, trailing `*` | Renders without throwing; re-lexed on each chunk; in-progress dot kept |
| B11 | Lexer throws or the input is huge (> `MD_MAX_CHARS` = 100 000) | Plain-text fallback (today's #289 path); 0 log calls |
| B12 | Copy | Code block → exact code text; whole reply → markdown source (#289 unchanged); never HTML |
| B13 | Thai: `**ตัวหนา**ต่อกัน`, Thai in table cells, Thai headings | Renders bold intraword (CommonMark `*` allows it); Noto Sans Thai; no clipping |
| B14 | GFM table | `<table>` with `<th scope="col">`; wide tables scroll horizontally in a focusable region; axe passes |
| B15 | Dependency | Permissive licence, recorded; zero transitive packages; small bundle |
| B16 | Headings `#`…`######` | Never `h1`/`h2` (the app shell owns those): depth+2 capped at h6; axe `heading-order` soft set unchanged |

### D1: `marked` lexer + own allowlist React renderer + plain-text projection
Invariant: text from an assistant reply can only become React text nodes and allowlisted elements; nothing loads a resource; reply text never becomes an attribute; no reply text is logged.
| Boundary case | Handled how | Test |
|---|---|---|
| B1 | `html` tokens (block and inline) → `{token.raw}` as a text node | T-B1 |
| B2/B3 | `link` token → label children + `<bdi dir="ltr" data-md="url">` URL text (⭐A). `safeHref` classifies the URL for SD-1 B later | T-B2, T-B3 |
| B4/B5 | `image` token → `<span data-md="image">{t("md.image_hidden")} {alt}</span>` | T-B4, T-B5 |
| B6 | Draw `token.text`/`raw` as-is; never decode entities (pin the behaviour with a test, see GOTCHA G2) | T-B6 |
| B7 | `codespan` → `<code><bdi dir="ltr">`; `code` → `<pre><code><bdi dir="ltr">` | T-B7 |
| B8/B9 | Projection: leaves carry `[start,end)`; `findMatches(projection, query)`; each leaf draws the slices of the matches that intersect it | T-B8, T-B9 |
| B10 | `marked` lexes partial input by design; `useMemo` on text | T-B10 |
| B11 | `try { lexer } catch { return null }` → caller falls back; length cap | T-B11 |
| B12 | `CopyButton getText={() => token.text}` | T-B12 |
| B13 | CommonMark flanking rules; existing font stack | T-B13, e2e thai |
| B14 | `table` token → table markup inside `<div role="region" tabIndex=0 aria-label>` overflow-x | T-B14, a11y |
| B15 | `marked` 18.4.1, MIT, **0 dependencies** | lockfile diff |
| B16 | `h${min(6, depth+2)}` | T-B16 |
Est. changed lines: ~760 (≈330 code, ≈400 tests, ≈30 i18n/README/package). Files: `ui/package.json`, `ui/pnpm-lock.yaml`, `ui/src/chat/markdown.ts`, `ui/src/chat/markdown.test.ts`, `ui/src/chat/Markdown.tsx`, `ui/src/chat/Markdown.test.tsx`, `ui/src/chat/Chat.tsx`, `ui/src/i18n/en.json`, `ui/src/i18n/th.json`, `ui/src/a11y.test.tsx`, `ui/e2e/smoke.spec.ts`, `README.md` (12)
Covers all boundary cases: yes
Channels trusted: none. The reply text (from chela, through the bridge socket) is treated as hostile. The renderer trusts only its own allowlist.

### D2: `@assistant-ui/react-markdown` (react-markdown 10 + remark-gfm) with component overrides and a rehype Find plugin
Invariant: (same as D1)
| Boundary case | Handled how | Test |
|---|---|---|
| B1 | react-markdown skips HTML by default (no `rehype-raw`) | T-B1 |
| B2/B3 | `components.a` override draws text; `urlTransform` | T-B2, T-B3 |
| B4/B5 | `components.img` override | T-B4, T-B5 |
| B6 | micromark **decodes** character references into the real chars (U+202E reaches the hast). Needs an extra rehype pass that strips or flags them, which changes what the user sees vs the source | T-B6 (extra code) |
| B7 | `components.code`/`pre` override with `<bdi>` | T-B7 |
| B8/B9 | Custom rehype plugin wraps hast text into `mark`. Re-parses the whole reply on every keystroke; a cross-node match needs the same projection logic as D1 anyway | T-B8, T-B9 |
| B10–B14, B16 | Library behaviour plus overrides | same |
| B15 | Not in the lockfile. Adds react-markdown + unified + vfile + remark-parse + remark-rehype + mdast-util-to-hast + hast-util-to-jsx-runtime + ~12 micromark/mdast packages, and remark-gfm adds ~10 more (≈25–30 packages). `@assistant-ui/react-markdown` latest is 0.14.27 with a peer on `@assistant-ui/react`; we pin 0.15.38, so a peer mismatch risk | — |
Est. changed lines: ~620 (smaller own code, much larger dependency). Files: same set minus `markdown.ts`, plus a rehype plugin file (12)
Covers all boundary cases: **no** (missing: B15, the small footprint; B6 only with extra stripping that diverges from the source)
Channels trusted: the reply text, plus the library's own URL sanitizer (`defaultUrlTransform`) and its HTML-skipping default staying the default across ~30 transitive packages.

**SELECTED: D1. Rule step 1 decided** (D1 covers every boundary case; D2 misses B15 and needs a workaround for B6).
**REJECTED: D2.** Fails rule 1 (B15: ≈25–30 new transitive packages against "small footprint", and the assistant-ui peer version skew). It would also lose rule 2: it trusts the library's sanitizer channel.

Also considered and rejected before drafting: `markdown-it` (MIT, but 6 dependencies, a flat token stream, 2 MB unpacked); `mdast-util-from-markdown` + GFM table extensions (MIT, ~12 + ~6 packages); hand-written parser (CommonMark edge cases, more code to review than `marked`'s lexer).

## Security decisions (need owner sign-off)

The current trust boundary is the one this PR must respect:
- BC5 (`desktop/src-tauri/tests/capabilities.rs`): the remote chat page has **no IPC** except the runtime `chat-picker` capability (`picker::capability`, picker.rs:120-130), which grants one command.
- `run.rs:755-756`: `on_navigation` allows only the bridge origin and the setup page (nav.rs:28); `on_new_window` → `Deny`. A plain `<a target="_blank">` would therefore be silently swallowed in the desktop app.
- There is **no** opener or shell plugin in `Cargo.toml`. Opening a link in the OS browser needs a new IPC command, a new crate or plugin, and a change to the capability set.

### SD-1: how links open
| Option | What | New IPC / capability | Attack surface | Size |
|---|---|---|---|---|
| **⭐ A. Links render as plain text in this PR; opening comes later** | Label drawn as normal text, followed by the URL as visible, selectable LTR text (`<bdi dir="ltr">`, muted). Find and Copy include it. No `<a>`, no click target. A follow-up issue carries Option B with its own review | **None.** BC5 unchanged | Zero new | ~0 extra lines |
| B. New `open_link` command on the chat window's runtime capability | UI: click → a modal confirmation showing the **full URL** and its **punycode host** (`new URL().host`), with "Open in browser" / "Cancel" (focus on Cancel). Then `invoke("open_link", { url })`. Rust: same window, origin and port check as `picker::authorize`; re-parse with `url` and re-check scheme ∈ {http, https, mailto}, no credentials, length ≤ 2048, no control, format or bidi chars; cooldown like `picker::COOLDOWN`; open through `tauri-plugin-opener` **Rust API only** (no opener JS permission granted to any window) or the `open` crate. Fixed-text logs only (`open_link refused (Scheme)`). Plain web mode: same confirmation, then `window.open(url, "_blank", "noopener,noreferrer")` | Yes. Adds `allow-open-link` to the `chat-picker` runtime capability (rename to `chat-shell`), a new crate, and updates the BC5 test text | One command the page can call. An XSS on the bridge origin could call it without the UI confirmation (the confirmation is UI-side). Bounded by the Rust scheme check and the cooldown | ~350–450 lines (Rust + UI + tests) → own PR |
| C. No new command: change `on_new_window` to hand allowed-scheme URLs to the OS | UI shows the confirmation, then `<a target="_blank" rel="noopener noreferrer">`; the Rust new-window handler validates and opens externally | No IPC, but it changes the global navigation invariant (v) | **Any** `window.open` from page script opens an OS handler with no confirmation; harder to audit than a named command | ~150 lines |

**⭐ GG pick: A.**
- **Why:** it delivers everything else in #285 (all formatting, code Copy, safe link and image handling) with **no change to the IPC trust boundary**. That keeps BC5 and invariant (v) intact and keeps this PR under 800 lines.
- **Impact:** in this PR a link can't be clicked. The URL is fully visible and copyable, so nothing is lost, only one step added.
- **Next:** B is fully designed above so นุด can sign it off now or later; it ships as PR 2 (#285 follow-up issue). C is not recommended, because it widens a global invariant to save one named command.

### SD-2: dependency
| Option | Package | Licence | Transitive | In lockfile today | Fit |
|---|---|---|---|---|---|
| **⭐ A** | `marked` **18.4.1**, pinned exact like `@assistant-ui/react` | **MIT** | **0** | No (no markdown library is in `ui/pnpm-lock.yaml`) | Lexer only; GFM tables, strikethrough and autolinks built in; we draw tokens ourselves |
| B | `@assistant-ui/react-markdown` 0.14.27 + `remark-gfm` | MIT (all) | ≈25–30 | No | Peer skew vs `@assistant-ui/react` 0.15.38; decodes entities (B6) |
| C | `markdown-it` 15.0.3 | MIT | 6 | No | Flat tokens, larger |

**⭐ GG pick: A.** MIT is compatible with an all-rights-reserved app; it only requires keeping the copyright notice. It is recorded in README `## License` (Task 9). Nothing already in the lockfile can parse markdown, so "prefer the lockfile" can't be met by any option. A is the smallest addition.

### SD-3: no decision needed (stated for the record)
- Images: never drawn, any URL (B4/B5). No option to allow them in this PR.
- Raw HTML: always literal text (B1).
- Rule #21: the renderer logs nothing. The lexer fallback is silent; the copy failure keeps #289's fixed toast.

## Metadata
| Field | Value |
|---|---|
| Type | ENHANCEMENT |
| Complexity | HIGH (security-sensitive renderer, Find integration, new dependency) |
| Systems | `ui/` only (⭐A). `desktop/src-tauri` only if SD-1 B is later approved |
| Dependencies | PR #289 merged; `marked@18.4.1` (pending SD-2) |
| Task count | 10 |
| Runner | `pnpm` (ui/pnpm-lock.yaml, packageManager pnpm@10.34.3) |
| Type Check | `cd ui && pnpm typecheck` |
| Lint | `cd ui && pnpm lint` |
| Test | `cd ui && pnpm test` |
| Build | `cd ui && pnpm build` |
| E2E | `cd ui && pnpm e2e` |
| Tier | gate. Security-sensitive rendering of untrusted text, plus a new dependency |

## UX Design

### Before
```
❯ chela                                   [Copy reply]
## Setup
1. Run **pnpm i**
| a | b |
|---|---|
```ts
const x = 1
```
See [docs](https://example.com)
```
### After (⭐A)
```
❯ chela                                   [Copy reply]
Setup                                  ← h4-styled heading
 1. Run  pnpm i  (bold)
┌───┬───┐
│ a │ b │                              ← table, scrolls if wide
└───┴───┘
┌ ts ──────────────────── [Copy code] ┐
│ const x = 1                          │ ← <pre>, LTR-isolated
└──────────────────────────────────────┘
See docs  https://example.com           ← URL visible, not clickable
```
Data flow: `Message.text` → `convert` → `MessagePrimitive.Parts components={{ Text: MessageText }}` → (assistant) `lexReply(text)` → `RenderTree + projection` → `findMatches(projection, query)` → `<Markdown tree matches active>`.

| Location | Before | After | User action | Impact |
|---|---|---|---|---|
| Assistant bubble | raw markdown | formatted | read | easier to scan |
| Fenced code | inline text | block + Copy code | click Copy code | exact code on the clipboard |
| Find (⌘F) | matches source incl. `**` | matches visible text | type a query | counts match what is seen |
| Link | `[docs](url)` raw | "docs url" (URL visible) | select/copy URL | no accidental open |
| Image | `![a](url)` raw | "Image not shown: a" | none | no tracking pixel |

## Mandatory Reading
| P | File | Why |
|---|---|---|
| P0 | `chela-app-wt-280/ui/src/chat/Chat.tsx` (MessageText, Bubble) | The integration point; the `register`/`active` Find contract |
| P0 | `chela-app-wt-280/ui/src/chat/find-text.ts` | `findMatches` returns UTF-16 offsets, grapheme-expanded, max 1000 |
| P0 | `chela-app-wt-280/ui/src/chat/FindBar.tsx:6-13, 32-41` | `useFind()` and `register(messageId, count)` |
| P0 | `chela-app-wt-280/ui/src/chat/CopyButton.tsx` | Reuse for code blocks |
| P0 | `ui/src/chat/ApprovalCard.tsx:24-45,184-189` | `<pre><bdi dir="ltr">` drawing of untrusted code |
| P1 | `ui/src/bridge/management.ts:104-112` (`spoofable`) | URL display policy (for SD-1 B) |
| P1 | `ui/src/layout/drawable.ts` (`unsafeName`) | The same invisible-char family; do not fork the regexes |
| P1 | `bridge/src/server/headers.rs:16-38` | CSP backstop; the Rule #21 note |
| P1 | `desktop/src-tauri/src/picker.rs:117-175`, `nav.rs`, `run.rs:750-760`, `tests/capabilities.rs` | Trust boundary SD-1 must keep |
| P1 | `ui/src/test/axe.ts`, `ui/src/a11y.test.tsx` | Soft best-practice set is pinned exactly |
| P2 | `ui/tailwind.config.ts:8-30`, `ui/src/index.css:6-30` | Theme tokens (`fg text2 muted line raised panel accent warn`) |
| P2 | marked docs: Lexer and tokens (v18) https://marked.js.org/using_pro#lexer | Token shapes (`tokens`, `items`, `header`, `rows`, `align`) |

## Patterns to Mirror
| Category | Source | Snippet |
|---|---|---|
| Find highlight | codebase `chela-app-wt-280/ui/src/chat/Chat.tsx` (MessageText) | `<mark ref={index === i ? activeMark : undefined} data-active={index === i ? "" : undefined} className={\`rounded-sm bg-warn/30 text-fg${index === i ? " outline outline-2 outline-accent" : ""}\`}>` |
| Find register | same | `useEffect(() => { register(messageId, matches.length); }, [messageId, matches.length, register]); useEffect(() => () => register(messageId, 0), [messageId, register]);` |
| Untrusted code | codebase `ui/src/chat/ApprovalCard.tsx:184` | `<pre className={pre}><bdi dir="ltr">{view.text}</bdi></pre>` |
| Copy | codebase `CopyButton.tsx` (#289) | `<CopyButton label={t("copy.reply_label")} onResult={onCopy} getText={() => ...} />` |
| Silent failure (Rule #21) | codebase `ui/src/bridge/desktop.ts` `pickFolder` | `catch (e) { ... return { kind: "failed" }; }`, a fixed outcome with no message logged |
| Exact pin | codebase `ui/package.json` | `"@assistant-ui/react": "0.15.38"` |
| Tests wait on events | codebase `a11y.test.tsx` (#289) | `act(() => socket()!.frame({ type: "text", text: "..." })); expect(await screen.findByText(...)).toBeVisible();` |

## Files to Change
| Action | File | Insert at / note |
|---|---|---|
| UPDATE | `ui/package.json` | `dependencies`: `"marked": "18.4.1"` (alphabetical, after `i18next`) |
| UPDATE | `ui/pnpm-lock.yaml` | via `pnpm add marked@18.4.1 --save-exact` |
| CREATE | `ui/src/chat/markdown.ts` | `lexReply`, `RenderNode` types, projection builder, `classifyUrl` (for SD-1 B), `MD_MAX_CHARS` |
| CREATE | `ui/src/chat/markdown.test.ts` | Projection offsets, B1–B11 at token level |
| CREATE | `ui/src/chat/Markdown.tsx` | `<Markdown tree matches activeIndex activeRef onCopy />` |
| CREATE | `ui/src/chat/Markdown.test.tsx` | Allowlist walker, DOM B-cases, Copy, no-logging |
| UPDATE | `ui/src/chat/Chat.tsx` | `MessageText`: role-aware; assistant → projection + `<Markdown>`; user → unchanged. `Bubble` assistant container: drop `whitespace-pre-wrap` for the markdown path (blocks set their own) |
| UPDATE | `ui/src/i18n/en.json`, `th.json` | `copy.code_label`, `md.image_hidden`, `md.table_label`, `md.code_label` (language caption fallback) |
| UPDATE | `ui/src/a11y.test.tsx` | A reply with heading, list, table, code block and link |
| UPDATE | `ui/e2e/smoke.spec.ts` | One markdown reply from the fake bridge; real-browser axe (color-contrast on) |
| UPDATE | `README.md` | Chat feature line; `## License`: third-party record line for `marked` (MIT) |
| UPDATE | `ui/src/chat/Chat.test.tsx` | Find over markdown (B8/B9), the #289 tests adapted where they assert plain-text DOM |

## Integration Points
- `Chat.tsx` `MessageText` (#289): add `const role = useAuiState((s) => s.message.role)`. When `role === "assistant"`: `const tree = useMemo(() => lexReply(text), [text])`. If `tree === null` (B11), keep the #289 plain-text path unchanged. Otherwise compute `matches = useMemo(() => findMatches(tree.projection, query), [tree, query])` and render `<Markdown>`. Keep `register` and `scrollIntoView` exactly as #289, with `activeMark` set on the **first** piece of the active match.
- `MessagePartPrimitive.InProgress` dot: keep it after the markdown as a sibling, inside the same wrapper.
- `Bubble` (#289) whole-reply `CopyButton`: unchanged (copies source via `textOf`).
- The code-block `CopyButton` result goes to the same `onCopy` toast. Thread it through `Bubble` → `Parts` by a small context in Chat.tsx (`CopyResultContext`); the `Text` component gets no extra props from assistant-ui.

## NOT Building
- Opening links (SD-1 ⭐A defers it to PR 2 / a follow-up issue).
- Images of any kind, syntax highlighting (would add a dependency), math, footnotes, task-list checkboxes as inputs (drawn as text `[ ]`/`[x]`), HTML entities decoding.
- Markdown in **user** messages (the issue is about assistant replies).
- A light theme (#282 PR2). We only use tokens, so it will follow automatically.
- Any chela or bridge change (the issue says none is needed).

## Step-by-Step Tasks

### Task 1: add the dependency (after SD-2 sign-off)
- **ACTION:** UPDATE `ui/package.json`, `ui/pnpm-lock.yaml`
- **IMPLEMENT:** `cd ui && pnpm add marked@18.4.1 --save-exact`. Confirm the lockfile adds exactly one package (`marked`) with no dependencies.
- **GOTCHA:** the local `node` on the planning machine was broken (missing `libsimdjson`), so the registry facts above were read over HTTPS. The implementer must re-check `marked@18.4.1` → `license: MIT`, `dependencies: {}`.
- **VALIDATE:** `cd ui && pnpm install --frozen-lockfile && git diff --stat pnpm-lock.yaml && grep -n "^  marked@" pnpm-lock.yaml`

### Task 2: `markdown.ts`, lexing and the render tree
- **ACTION:** CREATE `ui/src/chat/markdown.ts`
- **IMPLEMENT:**
  - `import { Lexer, type Token, type Tokens } from "marked";`
  - `export const MD_MAX_CHARS = 100_000;`
  - `export function lexReply(text: string): Reply | null`: returns `null` if `text.length > MD_MAX_CHARS`. Otherwise `try { tokens = new Lexer({ gfm: true, breaks: true }).lex(text) } catch { return null }`. No `console`. Use `breaks: true` so single newlines stay line breaks as today (`pre-line`).
  - Convert tokens into our own closed union `RenderNode` (`para | heading{level 3..6} | list{ordered,start} | item | blockquote | code{lang,text} | table{align,header,rows} | hr | br | strong | em | del | codespan | link{label children, url} | image{alt} | text{start,end}`). Convert every `html` token, and **every unknown token type**, to `text` of `raw`. This is the allowlist at the data level.
  - Projection: walk the nodes in order, appending each leaf's visible string to `projection` and storing `[start,end)` on the leaf. Between blocks append `"\n"` so a single-line query never matches across blocks. The link URL text (⭐A) and code text are leaves too. The fixed `md.image_hidden` caption is **not** in the projection (it is i18n UI text, like #289's labels); `alt` is.
  - Headings: `level = Math.min(6, depth + 2)`.
  - `export function classifyUrl(href: string): "http" | "https" | "mailto" | null`: `new URL(href)` inside try, protocol check, rejects credentials and `spoofable(href)`. Used only for styling now and by SD-1 B later.
- **MIRROR:** `ui/src/layout/drawable.ts` doc-comment style; reuse `spoofable` from `../bridge/management` (do not copy its regex).
- **GOTCHA G1:** `marked` token text for `codespan`/`code` must be drawn as-is. Check in a test that `codespan` `<b>` arrives as the literal `<b>`, **not** `&lt;b&gt;`. Some marked versions escaped in the lexer; v18 escapes in the renderer, which we don't use.
- **GOTCHA G2 (B6):** use `token.text` for `text` tokens and assert that `&#x202E;` stays the 8 literal chars. If v18 decodes it in the lexer, use `token.raw` for inline text instead and pin it with T-B6.
- **GOTCHA G3:** GFM bare-URL autolink tokens are `link` tokens; the same rule applies.
- **VALIDATE:** `cd ui && pnpm vitest run src/chat/markdown.test.ts`

### Task 3: `markdown.test.ts`
- **ACTION:** CREATE. Table-driven `it.each` over B1, B2, B3, B4, B5, B6, B10, B11, B13, B16 at the node level, plus projection-offset tests (Thai with combining marks, emoji ZWJ, a match spanning `strong`).
- **VALIDATE:** `cd ui && pnpm vitest run src/chat/markdown.test.ts`

### Task 4: `Markdown.tsx` renderer
- **ACTION:** CREATE `ui/src/chat/Markdown.tsx`
- **IMPLEMENT:** a pure component, a `switch` on `node.kind`. Leaf `text{start,end}` → `Highlighted({ text: projection.slice(start,end), offset: start, matches, activeIndex, activeRef })` cuts at match boundaries and draws `<mark>` with the #289 classes. `data-active` goes on every piece of the active match; `ref` goes on its first piece only.
  - Code block: `<div className="my-2 rounded-md border border-line bg-panel">` with a header row (lang caption `text-xs text-muted`, only if the lang passes `spoofable`=false and length ≤ 20; otherwise `t("md.code_label")`), then `<CopyButton label={t("copy.code_label")} getText={() => node.text} onResult={onCopy} />`, then `<pre className="overflow-x-auto p-3 text-xs"><code><bdi dir="ltr">…</bdi></code></pre>`.
  - Inline code `bg-panel rounded-sm px-1 font-mono`. Table inside `<div role="region" aria-label={t("md.table_label")} tabIndex={0} className="overflow-x-auto">`, `th scope="col"`, border `border-line`. Blockquote `border-l-2 border-line2 pl-3 text-text2`. Link ⭐A: `{label} <bdi dir="ltr" data-md="url" className="text-muted">{url}</bdi>`.
  - Every colour is a theme token class; **no hex, no `dark:` variants** (#282).
- **IMPORTS:** `import { useTranslation } from "react-i18next"; import { CopyButton, type CopyResult } from "./CopyButton"; import type { Match } from "./find-text"; import type { Reply, RenderNode } from "./markdown";`
- **GOTCHA:** keys: use node index paths, never reply text, as React keys. Do not put `whiteSpace: pre-line` on the block container (it would double the spacing); `breaks: true` already yields `br` nodes.
- **VALIDATE:** `cd ui && pnpm typecheck`

### Task 5: `Markdown.test.tsx`
- **ACTION:** CREATE. (a) Allowlist walker over `MD_CORPUS` (Invariant). (b) T-B1…B7, B12 (spy `navigator.clipboard.writeText`, click "Copy code", `await screen.findByText(en["copy.copied"], { selector: '[role="status"]' })`), B14, B16. (c) No-logging: `vi.spyOn(console, …)` for all methods, plus `vi.spyOn(Lexer.prototype, "lex").mockImplementation(() => { throw new Error(SECRET) })` → plain-text fallback and 0 calls. (d) Source grep: read `src/chat/*.tsx` with `fs` and assert no `dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML`.
- **GOTCHA:** **no `setTimeout`, `sleep` or fixed waits.** Wait with `findBy*`, `await user.click`, `act(() => socket.frame(...))`. The copy-feedback reset (2000 ms) is never awaited; tests assert the status appears, not that it disappears.
- **VALIDATE:** `cd ui && pnpm vitest run src/chat/Markdown.test.tsx`

### Task 6: wire into `Chat.tsx` (SD-1 dependent)
- **ACTION:** UPDATE `MessageText` and `Bubble` as described in Integration Points. Add `CopyResultContext`.
- **GOTCHA:** `findMatches` caps at 1000 matches; the projection keeps that cap. When `active` points past `matches.length` (the reply changed mid-stream), behave exactly as #289 (FindBar clamps). Under ⭐A no link handler exists. Under B add the `LinkConfirm` dialog (Task 6b in PR 2).
- **VALIDATE:** `cd ui && pnpm vitest run src/chat/Chat.test.tsx`

### Task 7: Chat tests for Find over markdown
- **ACTION:** UPDATE `ui/src/chat/Chat.test.tsx`. Add: B8 (2 `mark` pieces, both `data-active`; count text `1/1`); B9 (`**` → `find.none`); a match inside a code block and in a table cell; a streaming chunk that adds a match keeps the active match (mirror #289's "retains the active match" test). Adapt the #289 assertions that read plain text from the DOM to use `textContent` of the bubble.
- **VALIDATE:** `cd ui && pnpm vitest run src/chat/Chat.test.tsx`

### Task 8: accessibility
- **ACTION:** UPDATE `ui/src/a11y.test.tsx`: add `"markdown reply"` (heading + list + table + code block + link + image), run `check()`. If a new best-practice soft rule fires, fix the markup; do not add it to the pinned soft set or `knownIssues`. UPDATE `ui/e2e/smoke.spec.ts`: the fake bridge sends one markdown reply; run the existing axe check (color-contrast on in a real browser).
- **VALIDATE:** `cd ui && pnpm vitest run src/a11y.test.tsx && pnpm e2e --grep smoke`

### Task 9: i18n, README and licence record
- **ACTION:** UPDATE `en.json`/`th.json` (keys in Task 4; the i18n test enforces parity). README: one Chat line ("Replies render as markdown… links show their address and are not opened; images are not shown"). Under `## License` add: "Third-party UI dependency added for #285: `marked` 18.4.1, MIT (© MarkedJS / Christopher Jeffrey); its notice ships in `node_modules/marked/LICENSE.md` and the built bundle keeps its header."
- **GOTCHA:** check that the Vite build keeps marked's licence comment (`build.rollupOptions.output` / esbuild `legalComments`). If it is stripped, add `legalComments: "eof"` in `vite.config.ts`, or ship the notice in `README.md` only and say so.
- **VALIDATE:** `cd ui && pnpm vitest run src/i18n && pnpm build && grep -l "marked" dist/assets/*.js | head -1`

### Task 10: full validation
- **VALIDATE:** `cd ui && pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm e2e`

## Testing Strategy
| Test | File | Covers |
|---|---|---|
| node-level B-cases | markdown.test.ts | B1–B6, B10, B11, B13, B16 |
| projection offsets | markdown.test.ts | B8/B9 base, Thai graphemes, emoji |
| allowlist walker | Markdown.test.tsx | Invariant |
| DOM B-cases + Copy | Markdown.test.tsx | B1–B7, B12, B14 |
| no logging + no innerHTML grep | Markdown.test.tsx | Rule #21 / Invariant |
| Find over markdown | Chat.test.tsx | B8, B9, streaming |
| axe jsdom | a11y.test.tsx | B14, B16 |
| axe real browser, contrast | e2e/smoke.spec.ts | theme tokens |
| Thai layout | e2e/thai.spec.ts (existing sweep, gets the markdown reply via fake bridge) | B13 |

Edge-case checklist: empty reply · only whitespace · only a fence opener · 1000+ matches · nested lists 4 deep · table with more cells than header · CRLF input · `\` escapes · link with Thai label · URL containing `)` · ordered list `start=0`/huge (clamp `start` to 0..1e6) · reply exactly `MD_MAX_CHARS` and +1.

Coverage target: ≥ 90 % of the new lines in `markdown.ts` and `Markdown.tsx` (`pnpm vitest run --coverage src/chat/markdown.ts src/chat/Markdown.tsx` if the coverage provider is installed; otherwise the reviewer checks it by branch list).

## Docs Impact
- README Chat section: one line (Task 9). README License: the third-party record (Task 9).
- No `packages/docs/` site exists in this repo; translation to 13 locales: N/A. The app's own i18n is en and th only, both updated in Task 9.

## Gate Compliance
User-facing change in `ui/` only (⭐A), so:
- new_feature: no new endpoint, schema, entity, enum or feature flag (checked: no `bridge/`, `contract/` or `desktop/` changes under ⭐A); nav entry points: none (in-place rendering).
- Smoke: Task 8 adds a markdown reply to `e2e/smoke.spec.ts` (L1 render + axe).
- CI: `ui-ok` required check runs `ui.yml` (typecheck, lint, test, build, e2e).
- post_ship: version bump follows the repo's release flow (not in this PR); branch cleanup after merge; rollback = revert the squash commit (no data or migration).
- Under SD-1 B (PR 2): also `bridge-ok` (desktop cargo tests), the updated BC5 test, and a capability review.

## Validation Commands
| Level | Command |
|---|---|
| 1 Static | `cd ui && pnpm typecheck && pnpm lint` |
| 2 Unit | `cd ui && pnpm vitest run src/chat/markdown.test.ts src/chat/Markdown.test.tsx` |
| 3 Full suite | `cd ui && pnpm test` |
| 4 Database | N/A (no persistence) |
| 5 Browser | `cd ui && pnpm e2e` |
| 6 Manual | `cd ui && pnpm build`, then open the desktop app and ask chela for "a markdown table, a ts code block, a link and an image". Check: Copy code works, the URL is visible and not clickable, no image request (Web Inspector Network), ⌘F finds words inside the bold text and the table, Thai renders |

## Baseline
- Base: `origin/main` @ `628ea17` (squash of #284; its PR head `2d71e02` had **ui ✅ / bridge ✅**). The full suite was **not** run locally: the planning machine's `node` fails to start (`libsimdjson.34.dylib` missing). The implementer runs `cd ui && pnpm test` first and records the pass/fail counts in the PR body before changing anything.
- After #289 merges, re-take the baseline on the new `main`.
- Callers of changed symbols: `MessageText` is used only in `Chat.tsx` `Bubble` (`MessagePrimitive.Parts components={{ Text: MessageText }}`; `grep -rn "MessageText" ui/src` in wt-280). `CopyButton` is used by `Bubble` (#289) and newly by `Markdown.tsx`. `findMatches` is used by `MessageText` and `find-text.test.ts`. `Chat.test.tsx` has 75 `it`/`test` cases on main; the #289 additions are the ones to adapt (Task 7).

## Threat model / Out of scope
- **Who controls which inputs:** reply text is controlled by the model and by anything the model read (web pages, files, prompt injection). It is fully hostile. It arrives through chela → bridge WebSocket → `Message.text`. Find queries and clicks come from the local user (trusted).
- **Defended:** HTML/script injection, `javascript:` and other dangerous URLs, tracking images (remote and same-origin), invisible or bidi spoofing through entities and code, accidental link opening, clipboard HTML injection, log leakage of reply text.
- **Not defended (out of scope):** a compromised bridge process or an XSS from another source on the bridge origin (the CSP and BC5 cover those); visually confusable but legitimate Unicode in prose (prose keeps today's behaviour); the OS browser's handling of a URL the user copies and pastes themselves.
- CI and self-hosted runners are always in scope.

## PR stack
| PR | Scope | Est. lines | Depends on |
|---|---|---|---|
| 1 (this plan, ⭐A) | Renderer, projection Find, code Copy, links as text, images hidden, dependency + record, tests | ~760 | #289 merged; SD-1 + SD-2 sign-off |
| 2 (only if SD-1 B approved) | `open_link` command + capability + confirmation dialog + Rust/UI tests + BC5 test update | ~400 | PR 1 |

## Risks and Mitigations
| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| marked's lexer escapes or decodes in a way that breaks B6/G1 | M | M | Pin exact; T-B6 and G1 tests fail loudly on upgrade |
| Re-lexing a long streaming reply on every chunk is slow | M | L | `useMemo` per text; `MD_MAX_CHARS` fallback; marked lexes ~1 MB/s+ |
| Find offsets drift from the DOM | M | H | The projection is built from the same nodes the renderer draws; B8/B9 plus a streaming test |
| PR 1 exceeds 800 lines | L | M | Tests stay with their code; split `Markdown.tsx` tests into PR 1a/1b only if needed |
| axe soft set changes (table region, headings) | M | L | Fix the markup, never widen the pinned set |
| Users expect clickable links | M | L | The URL is visible and copyable; PR 2 designed and ready for sign-off |

## Assumptions
- "Keep the existing invisible/bidi marks for code and text where they apply" means: apply the existing policy (`<bdi dir="ltr">` isolation for code, as in ApprovalCard and FolderChip; `spoofable` for any URL or caption we show as UI). Prose keeps today's behaviour, which draws the text as-is.
- The whole-reply Copy stays markdown source (#289); the code-block Copy gives the code text.
- Rule #21 for this PR: no reply text in logs, and reply text reaches the DOM only as React text nodes (headers.rs:2-3 note).

## Confidence Score
**8/10** (Patterns 2 · Gotchas 2 · Integration 2 · Validation 1 · Testing 1). Validation and testing lose a point each because the baseline couldn't run locally, and the marked v18 escaping behaviour (G1/G2) is asserted by tests rather than confirmed now.

## Acceptance Criteria
- [ ] SD-1 and SD-2 signed off by นุด (recorded in the PR body)
- [ ] B1–B16 each have a passing test
- [ ] The allowlist walker, no-logging and no-innerHTML tests pass
- [ ] The #289 Find and Copy tests pass (adapted only where they read the DOM)
- [ ] axe passes (jsdom and Playwright); the Thai sweep passes
- [ ] Only theme-token classes are used
- [ ] `marked` 18.4.1 MIT is recorded in the README; the lockfile adds exactly one package
- [ ] ≥ 90 % coverage of the new code; tests wait on events only
- [ ] `cd ui && pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm e2e` green; CI `ui-ok` green

## Completion Checklist
- [ ] L1 static · [ ] L2 unit · [ ] L3 full · [ ] L4 N/A · [ ] L5 e2e · [ ] L6 manual desktop check
