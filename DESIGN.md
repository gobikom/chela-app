# DESIGN.md: chela-app design source of truth

For developers and AI agents. This is the one place that says how the UI looks and which parts to use. Where it and the code
disagree, the code and its tests win: fix this file in the same PR. Tracking: #374, #375.

**Rule zero: use primitives and tokens only.** Build UI from `ui/src/ui/*` and the token classes below. Do not hand-roll a button,
field, notice or pill, and do not write a colour, radius or shadow value of your own.

## Tokens

- **One source:** `desktop/setup/tokens.css`. `ui/src/index.css` imports it (line 1) and the Setup window links it, so both read the same values.
  It holds three blocks: dark (`:root`), `:root[data-theme="light"]`, and the same light values inside
  `@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) }` for "System". The two light blocks must stay identical (`theme.test.ts`).
  Change a value in all three, never in a component.
- **Mapping:** `ui/tailwind.config.ts` turns each variable into a utility (`bg-card`, `text-muted`, `border-line-subtle`, `ring`, ...).
  Colours are `hsl(var(--x))`; `borderRadius`, `boxShadow` and `fontSize` are mapped there too. Type is scaled by `--text-scale`, not by the root size.
- **Surfaces:** `bg` < `panel` < `card` / `raised` (popovers, dialogs). Controls fill with `ctl` (hover `ctl-h`).
- **Text:** `fg`, `text2`, `muted`, `dim`. Statuses: `warn`, `bad`, `ok`, `info`.

## Radius

`rounded-md` 10 for controls (button, field, select, chip) · `rounded-xl` 12 for cards, notices, menus and popovers ·
`rounded-2xl` 16 for dialogs only · `rounded-sm` 6 for small inline items (kbd, code, tile). `rounded-full` is for pills and round buttons.
Never `rounded-[..]`. Note `rounded-md` is deliberately remapped from Tailwind's default (`tailwind.config.ts`, `borderRadius`).

## Shadow

`shadow-pop` for menus, popovers and tooltips; `shadow-modal` for dialogs. Values differ per theme in `tokens.css`. These are the only elevation shadows: do not add another. Other `box-shadow`s in the code are rings and edges, not elevation (focus rings, the selected Segmented pill's `shadow-pill-edge`, selected-row inset rings); follow the primitive or the nearest existing pattern instead of inventing one.

## Colour

- **One accent, cyan `#22d3ee`, the same in both themes.** It is a **fill only**: `bg-accent` with `text-accent-fg`, or a tint (`bg-accent/[.12]`).
  It is 1.8:1 on white, so never use it as text, border, outline or ring. Indicators and focus use `ring` (light theme: deep cyan `#0c7d94`, 3:1 on every surface); cyan text uses `accent-t`.
- `ui/src/contrast.test.ts` measures colour pairs in both themes and is the source of truth for thresholds. The main gates are text at 4.5:1 and non-text / focus at 3:1 (e.g. the field border, the ring); some decorative and disabled pairs have their own, lower gates there. Read the test before changing a colour, and add a case for any new pair.

## Focus

- **No gap.** The ring takes the control's own place; a keyboard ring never floats off the control.
- Bordered controls (secondary Button, Field, Select, card): the border turns `ring` and a 1px ring edge sits outside it (`shadow-focus-edge`; Field warns with `shadow-focus-edge-warn`).
- Filled primary Button: an inset `accent-fg` ring (`shadow-focus-inset-fg`). Ghost, IconButton, chips, rows: an inset 2px ring (`shadow-focus-inset`).
- Switch: a 2px outline. Off: inset inside the track (`-outline-offset-2`), in `fg`. On: outside the track with a 2px gap, in `ring` (`--switch-on` is the ring colour, so an inset line cannot be `ring`, and one in the thumb ink is lost against a dark surface). forced-colors: `.switch-track` in `index.css` takes system colours.
- Checkbox: like a Field, the border turns `ring` with a 1px edge outside it (`shadow-focus-edge`), no gap; forced-colors keeps a transparent outline (`Highlight`) and `.checkbox-input` / `.checkbox-tick` in `index.css` take system colours.
- Selectable Card (a radio card): the border turns `ring` when checked and again on keyboard focus with the 1px edge, as above; the radio dot keeps it from being colour alone.
- Segmented items: an inset 2px outline (`-outline-offset-2`), in the pill's ink on the selected item and `ring` on an idle one.
- **forced-colors:** box-shadow is dropped, so every control keeps a transparent outline that the OS repaints
  (`forced-colors:focus-visible:outline-[Highlight]`), and `index.css` (`@media (forced-colors: active)`) gives the selected segment and tab a `Highlight` edge.
- Pointer clicks draw no ring on the chat log or tabs; a key press brings it back (`ui/src/a11y/modality.ts`).

## Borders

- **Secondary button** (and danger): a thin `border-line-subtle` edge, with a label at 4.5:1 or better on its fill. The edge is hairline on purpose (`contrast.test.ts` measures it, does not gate it).
- **Fields and selects** keep a `border-control` edge, gated at 3:1 against the surface and the field's own fill.
- `line`, `card-line` and `row-line` are decorative dividers only.

## Primitives (`ui/src/ui/`)

| Primitive | Use it for |
|---|---|
| `Button` | Every labelled action. `primary` (the one main action), `secondary`, `danger` (refuses or removes), `ghost` (Back, Skip). `size` sm 32 / md 36; `shape="round"` for a 36px circle. |
| `IconButton` | A 32px icon-only action; `aria-label` is required. |
| `Field`, `FieldArea` | Every text input and textarea. `aria-invalid="true"` draws the warn border. A raw `<input>`, `<textarea>` or `<select>` fails the guard. |
| `Select` | The one native select with a custom chevron. |
| `Notice` | Warn / bad / info / ok message. `card` (boxed) or `strip` (under a header); optional `title`, `action`. Use `noticeClasses` only for a live region that must stay mounted. |
| `Badge` | A status pill: neutral, accent, warn, bad, ok; `caution` is warn with an edge, for a standing warning (the "Allow all" chip); `inert` is the neutral pill with a `dim` label, for a row that cannot be acted on. |
| `Progress` | A thin bar for "n of m done" (`accent` on `ctl-h`, `role="progressbar"`); `label` names it, `valueText` is what is read for the value. Show the same count in words beside it. |
| `Segmented` | Pick one of a few. `kind="radio"` (a form value), `kind="toggle"` (buttons with `aria-pressed`), `fixed` for S / M / L. |
| `Switch` | An on/off setting that applies at once. `role="switch"` button; `size` md 44x24 / sm 36x20; optional `label` + `description`. Never a checkbox for this, never hand-rolled. |
| `Checkbox` | A choice that waits for a button (pick chats, then Import). Native checkbox, 20px box, `control` border, checked = `switch-on` fill + `switch-on-thumb` tick; optional `label` + `description`; `aria-disabled` keeps it focusable but blocks the change. Never for a setting that applies at once (use `Switch`). |
| `Card` | Every boxed surface (`rounded-xl`, hairline edge, no shadow). `variant` plain / list (rows with hairlines) / interactive (button card) / selectable (label around a radio) / dashed (empty state, add tile); `pad` xs / sm / md / lg; optional `header`. |
| `Disclosure` | A collapsible group: a full-width header button (`aria-expanded`, chevron, label, optional count Badge) and a body shown only while open. `variant="row"` is one quiet list row (a chat step) that opens to its body, chevron last. `describedBy` names an element whose text is the button's description (a changing line kept out of its name). |
| `RadioRow` | One choice in a popover `radiogroup`, as a button: tile, name, note, an optional `tag`; checked = `ctl-h` fill and a tick; `blocked` = `aria-disabled` with `dim` text, its `tag` saying why. A press chooses; arrows only move focus. |
| `RowButton` | A whole list row as one button, inside `Card variant="list"` (hover `ctl-h`, inset focus ring; `selected` = `ctl-h` fill + `aria-current`). For a row that opens something. |
| `NavItem` | A sidebar row on the `panel`: icon + label (expanded, 232px sidebar) or icon-only with a tooltip (collapsed, 56px rail). Idle `text2`, hover `ctl`, the open screen `ctl-h` + `aria-current="page"`, inset focus ring. Optional key hint, count badge or dot (drawn by CSS, the accessible `name` carries the count); `wrap` lets a long label take more lines instead of an ellipsis; `sub` is a second line under the label (a chip), which the `name` must say too. A standing warning may use a trailing glyph and a tooltip above the row, rendered outside its scroll container; include the warning once in the accessible `name`. |
| `PageTabs` | A tablist with a panel (roving tabindex, arrows, Home / End). |
| `TipButton` | A button with a hover/focus label and an honest disabled state (`reason`). A caller whose reason is already written on the page passes `aria-describedby` to point at it. |
| `Popover` | A non-modal anchored layer (`shadow-pop`, Esc closes). |
| `Dialog` | A modal dialog (`rounded-2xl`, `shadow-modal`, `raised` surface, a dimmed scrim; 460px standard maximum, with `width="wide"` for a picture preview): portal, the page behind is `inert`, Tab stays inside, Esc calls `onEscape` (default `onClose`; a caller whose work cannot be undone passes a no-op), focus goes to `[data-autofocus]` and comes back to the opener when the caller returns it. Used by the sign-in dialog (#434). |
| `ScrollFade` | A scroll area that shows a fade while more content is below. |
| `CopyCommand` | A fixed command with a Copy button. Never pass user or chela text. |
| `FileChip` | A file in a list (`li`, `rounded-md`) with document icon or thumbnail (picture icon fallback), name and muted size or pixel dimensions. The name is cut in the middle, keeping its end and extension without splitting or reordering right-to-left runs; the whole name is accessible and in the tooltip. `tag` marks a limit such as "Name only". For a previewable picture the thumbnail, name and dimensions form one `onPreview` target; `onRemove` is always a separate button. `gone` replaces the tag with a warning and suppresses preview, not Remove. |
| `DropSurface` | Where files being dragged would land (`rounded-xl`, 2px dashed `ring` edge, `title` and optional `hint`). It takes no events; the caller shows it only while a drag is over. |
| `ChelaMark`, `Icon` | The brand mark (no tile in the app) and stroke icons (including `goal`, the flag on the goal line). |
| `ProviderTile` | The 16px tile with the first letter of an AI service, beside a model name. Tokens only (accent tint, `accent-t`); flat inside an `aria-disabled` chip. Decoration: the service is also named in words. |

**Change of model in a task** (`layout/TaskModelMenu.tsx`, `chat/ModelSwitch.tsx`): the menu and the buttons of its notices all call `SwitchModelContext`, the one path that sends `set_model`; it asks in a `Dialog` first when the model is another company's, so no new button may send around it. The status line above the message box is one line, with no buttons, while an approval waits (the approval card keeps the room).

**Task token usage:** After the model notes and a `row-line` divider, show the same small heading style, a definition list with left labels and right-aligned locale-formatted counts, and muted notes for units, continuation, missing counts and excluded helpers as applicable. Hide this section until a count arrives. The existing popover scrolls; the model list keeps its keyboard behaviour.

**Sum up older messages:** In an open chat that advertises `compact`, the model chip opens the same popover even when model changes are locked (rows are disabled and explain why). After usage, a `row-line` divider precedes the `text-13 font-semibold text-fg` heading, muted body and cost notes, and a small secondary Button. When work is running or waiting (including an unanswered model switch, but not a background command on its own), the action stays focusable with `aria-disabled` and describes the reason underneath. Starting a summary closes the menu and returns focus to the chip. The dock's always-mounted status region beside model changes shows only the info Notice while the summary runs, then a single `px-4 pb-1 text-sm` line in `text-text2` (`text-warn` for blocked, failed or unconfirmed). Show locale-formatted token counts only when they fell. A typed `/compact` stays in the box only when the page refuses to send it. There is no reply bubble or thinking line; Stop targets the summary and pauses the message queue. If Safety is waiting for a background command too, it still shows the command warning. This layout and copy were supplied under the owner's 2026-12-28 delegation.

**Goal:** The task's ⋯ menu offers "Set a goal…" or "Change the goal…" only for a live chat whose `task_info.goal` is known (not stopped, not while the connection has failed or is terminal). The dialog (`layout/Goal.tsx`, built from `Dialog`, `FieldArea`, `Button`) has the title "Goal of this chat", the explanation, a masked note when the shown goal carries `[REDACTED` (named by the field's `aria-describedby`), the field with its label and example, the `n / 2,000` counter (counted on the text as it is sent: one trimmed line, line breaks as spaces; a text over chela's byte limit but under 2,000 characters, possible in Thai or Japanese, adds "too long, make it shorter" to the counter; the over-limit words sit in a polite live region that changes only when the limit is crossed), then Remove goal (when one is set), Cancel (Close while a change waits) and Save goal. The field starts with the current goal (empty when masked), Save is off when blank, too long or unchanged (trimmed with trimmed), and while a change is not possible Save and Remove are `aria-disabled` with the waiting line (`role="status"`) while typing stays possible. Save and Remove wait for `goal_result`, keep the dialog open with one fixed line on any other code (a busy result clears on an edit or once the work behind it was seen and is over; a failed write says the goal was not sent; in a chat that stopped or lost its connection the line says the chat is not connected, after "may not have been changed" when a change was cut off), and `done` closes it returning focus to the opener, or to the message box when the opener is gone. Closing the dialog while a change waits loses nothing; opened again before the answer, it waits for that answer; a result arriving after it closed and not `done` shows `goal.not_changed` as an alert in the goal line's place (also with no goal set, with the edit button) until the dialog opens again or a later change is done. Above the message box, one line shows the `goal` icon, "Goal:", the text cut to one line with its full title and text for a screen reader, an edit `IconButton` that opens the same dialog (not in a stopped chat or a failed/terminal connection), and a `text-xs text-warn` unsaved line when `saved` is false; it is not shown in a closed chat.

**Background work:** In the side panel between Helpers and Warnings, `ui/src/layout/Background.tsx` uses `Card`, `Button`, the Helpers card's clock and plain text. It is not drawn until this chat had its first `monitor` item, and then stays. With a confirmed empty list it says "No commands are running in the background."; while the state is unknown (no snapshot yet) or `unavailable` it says "It is not possible to see right now what is running in the background." in place of the rows, and nothing else. With only `agent` items and no `omitted` it says "No commands are running in the background."; with `omitted` > 0 it shows only "+ N more". The card has the heading "Running in the background" (`tabIndex={-1}`: when a row leaves while its Stop button has focus, focus goes there, never to the body; a blur clears that, so only the button focused when the row leaves moves focus) and the note "Continues after a reply. Stops when you close the task.". Each monitor row is a running mark, its label (three lines at most, the full text in `title`, empty reads "Unnamed command") with the elapsed time from `started_ms` below it ("Stopping…" while stopping), and a small secondary `Button` "Stop" whose accessible name is "Stop: <label>", `aria-disabled` and inert while stopping or while its stop waits for its answer; a monitor without a `target` has no Stop button. Every listed monitor is drawn; `omitted` > 0 adds "+ N more". One line under the rows shows the last stop the person asked for: once chela took the stop (`stopping`) and the row has left the list, "Stopped: <label>" (`role="status"`); for `unavailable`, `unknown` or `not_found` while the item is still listed, "chela could not stop it. Try again." (`role="alert"`); `already_finished` says nothing more and the row goes away. The next stop replaces the line. A dropped connection clears the rows and the stop line (the bridge's `task_info` brings the list back). The Helpers card reads "working in the background" with the running mark for a background helper whose tool call id is an `agent` item, its clock running from that item's `started_ms` (otherwise today's words), and adds a last line "N more about to start" when `queued` > 0; with no helper running or working and `queued` > 0 it does not say "None running" and draws no empty list. Colours are `text-fg` / `text-muted` / `text-warn` / `text-text2`; nothing new. The clock is never in a live region. The layout and copy were decided by GG under the owner's delegation of 2026-12-28.

**Send now from the waiting list:** Use the small secondary Button immediately before Edit and Remove on each eligible message row (mock option B, chosen under the owner's 2026-12-28 delegation). The accessible name adds the waiting message number to the visible label. Ineligible rows have no Send now button (including a message whose limit is `danger-full-access`). A returned row moves to the front of the list so it is sent next; an uncertain row stays where it is, with a `text-xs text-warn` line under its text for as long as it waits. While the result is pending, keep the message in place with a muted status line under its text and no row actions on that message. Focus goes back to the composer when Send now takes away the focused button; announcements use the queue's existing polite status region. A confirmed clean-end fallback that sends next makes that same region visible as a `text-sm text-text2` line (`px-4 pb-1`).

**Composer attachments:** In both Home and live chat, put the `FileChip` list inside the composer, above the divider and message field. The list may wrap; the contents of each chip stay on one line, truncating the filename without losing its full accessible name or right-to-left order. Show a thumbnail or picture icon, name and pixel dimensions for pictures; document icon, name and file size for other files. The picture preview target opens a `Dialog`, with a separate always-visible Remove button for a draft. The preview dialog shows the name and dimensions if known; loading or failed previews are stated in words. Live sent pictures appear large, with space reserved from their dimensions, and open larger on click; if unavailable, use a named chip. Queued, not-sent and Earlier chats use chips. Supported pictures from any folder are added immediately. Keep unavailable chips visible and removable, and block sending until they are removed or replaced.

**Consent for outside text files:** In both composers, show the question in an inline `Card` in the chip area, above the text field. Use a named region (`aria-labelledby` pointing to the visible heading), not a modal, and announce the request once via an always-mounted polite status region; do not move focus or interrupt typing. The title names the file for one, or gives the count for more, with a list in that case. Explain that chela reads the files for this message and sends their text to the AI service. End with **Cancel** and **Add file** / **Add files**. Escape inside the card cancels. Either answer returns focus to the message field. Keep Send disabled while the question is pending, including via Enter, with “Answer the question about the file first.” Answering does not send the draft. If an Add answer arrives after expiry, tell the person to add the file again.

**Picture-model warning:** If the selected model explicitly cannot read the attached pictures, show a warning below the attachment divider and above the text field. Name the selected model as isolated data in the warning and offer **Choose model** when switching is available. Block sending until a compatible model is selected or the pictures are removed; unknown support is neither a warning nor a send block.

Pass `className` for **layout only** (margin, width, shrink); colour, size, radius and weight come from props.

**Chat details and Safety markers:** Warnings use the existing `Card` and muted list text; when empty the card is visually hidden, without hiding its polite additions-only list from assistive technology. The composer keeps the Allow all icon and text. Elsewhere (tab, folder bar, Recent, Home) use the existing `alert` icon in `text-warn` without a badge surface, with a localized tooltip and only one accessible mention.

## Motion (chat)

The claw pinch (the inner finger only; `ChelaMark pinch`, only on the 14px mark in chela's author line while a turn works: it is the one chela mark during a turn, and it is still while chela waits for an OK or is done), the shimmering status line (text only: "Looking into it…", "Running a command…", "Planning…", "Writing the reply…", "Waiting for your OK", which does not shimmer) and working labels, the streaming caret and the fade-in live in `ui/src/index.css` and exist only under
`prefers-reduced-motion: no-preference` (the global reduce rule is the backstop). Without them every state still reads from its glyph and words
(spinner → still ring, ✓ / ✗ / ■, "Worked for Ns · N steps"), and the reply appears a line at a time instead of word by word. Colours are `text2` / `fg`
and the `bg-accent` fill for the caret; nothing new. Under reduced motion the author line's mark breathes twice (2.4s each, down to opacity .8, which keeps it at 3:1 or more in the light theme) and then rests at full opacity, the one animation the reduce rule lets through.

On Stop, a withdrawn reply preview stays visible until replaced or kept as incomplete reply text. A failed turn discards it.

**Command step rows:** The generic state label is followed by a neutral `Badge` containing just the program name in code type, if supplied by the bridge. The status line has no badge. A closed running row shows just the newest output line, muted, monospace, truncated to one row and isolated left-to-right. Opening the row shows the command followed by a muted caption and a command-style box with the last three lines seen. The box has clearance above its focus outline and is a named, keyboard-focusable scroll region (maximum height `max-h-24`), never a live region. Once the command ends, the closed preview disappears and the open caption says the output may be incomplete. No output means no caption or box; a row without command text cannot open.

**Helper card** (`ui/src/chat/HelperCard.tsx`, built only from `Card`, `Disclosure` `variant="row"`, `Button`): an `agent` step that started a helper is a small card in the step list. The header is one button (`aria-expanded`, Enter and Space): mark · kind or listed agent name · the model's one-line description, and under it the plain-text status line "Running · 7 tools · last: search · 0:42" → "Done · 1:13" / "Failed" / "Timed out" / "Stopped" (the state is always words; ✓ ✗ ■ and the spinner are extra, and the spinner stops under reduced motion). The button's name is the kind and the description only; the status line and clock are its description (`aria-describedby`, the line itself `aria-hidden`). A card the person had open stays open when the turn ends. The progress and the clock are never a live region: one polite line says only that a helper started or ended. It opens in place to Asked (description, prompt; a long prompt clamps to 4 lines with Show all), Answer (at most 240 px high, a tab stop only when it overflows, Copy) and Model / Time / Tools used / Status. All of it is the model's own text drawn as text nodes. Colours are `text-fg` / `text2` / `muted` / `ok` / `bad`; nothing new.

## Guardrails (CI fails on these)

- `ui/src/design-guard.test.ts`: outside `ui/src/ui/`, no arbitrary radius (`rounded-[..]`), arbitrary padding (`p*-[..]`), or bracketed hex / `rgb()` colour;
  no cyan used as text, border, outline or ring; no raw field outside `Field` / `Select`. **No Tailwind `!` modifier anywhere, primitives included.**
  Inputs that are not text fields (checkbox, radio, range, file, ...) are not counted as raw fields (`NON_TEXT`, line 122).
  A hand-rolled status tint outside the primitives (`bg-warn/10`, `border-bad/30`, `bg-[hsl(var(--warn)/.12)]`) fails too (`TONE_BASELINE`, line 184): use `Notice` or `Badge`; text in a tone (`text-warn`) and solid tone borders stay allowed. The task state icon (`StatusIcon`: tabs, Recent, Home, Changes) is the glyph in its tone with no tile behind it (#481).
  The baselines (`DESIGN_GUARD_BASELINE`, `FIELD_BASELINE`, `TONE_BASELINE`) only shrink: a new violation fails, and so does an entry that is already fixed. Never add to them.
- `ui/src/contrast.test.ts`: every colour pair above, in both themes. `theme.test.ts` and `brand.test.ts` pin the token blocks.
- Other arbitrary values (a `max-w-[560px]`) are not banned, but prefer a token or a scale step.

## Gallery

Every primitive in every state, plus token swatches, light and dark:

1. `cd ui && pnpm dev`
2. Open `http://localhost:5173/gallery.html`. Use the Theme switch, or "Light and dark side by side".

Dev server only. It is its own page (`ui/gallery.html`, code in `ui/gallery/`), not part of the app: `vite build` builds `index.html` alone, and
`ui/gallery/` is outside the app's Tailwind `content`, so no gallery code or CSS reaches a build, whatever `NODE_ENV` is.
`ui/gallery/absent.test.ts` builds into a temp dir (also with `NODE_ENV=development`) and fails on any gallery file or marker.

## Logs and text (rule #21)

No user, chela or file text in any log, error or notice. Show fixed i18n keys only, with a string in every language
(`ui/src/i18n/en.json`, `th.json`, `ja.json`, `zh-Hans.json`). The gallery is the one exception to i18n: developer English, dev-only, logs nothing.
