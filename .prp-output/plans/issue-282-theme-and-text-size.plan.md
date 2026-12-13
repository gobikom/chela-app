---
status: pending
runner: pnpm (ui/) + cargo (bridge/, desktop/src-tauri/)
mode: full (--no-interact)
issue: gobikom/chela-app#282
base: main a6d8e3a
---

# Plan: #282 Light theme, follow-system appearance, and text size setting

> Plans are written by the orchestrator (GG) and peer-reviewed before implementation. Implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.

## 1. Summary
Settings › Display gets two real controls in place of the fixed "Dark" label (`ui/src/layout/Settings.tsx:55`):
- **Theme**: Dark / Light / System.
- **Text size**: S / M / L.

Both are saved in `preferences.json` through the existing `/manage` `preferences` command. The window opens in the saved theme, with **no flash of the wrong theme**. Light tokens pass the same contrast math as dark (`ui/src/theme.test.ts`).

## 2. User Story
As a chela-app user who works in a bright room, or who needs bigger text,
I want to pick a light or system-matching look and a comfortable text size,
so that the app is easy to read, and it opens that way every time.

## 3. Problem / Solution
- **Problem:** colours are one dark `:root` block (`ui/src/index.css:5-27`). `index.html` hard-codes `html{background:#0c0c0c}` and `color-scheme: dark`. The chat window is forced dark natively (`desktop/src-tauri/src/run.rs:132` `CHAT_THEME = Some(Theme::Dark)`). Text sizes are fixed px/rem. Preferences carry only language / Safety / model.
- **Solution (4 layers, all additive):**
  1. **Bridge + contract:** two closed enums `Theme {dark, light, system}` and `TextSize {s, m, l}` in `Preferences`, `WireCommand::Preferences`, `Command::Preferences` and the snapshot `PreferencesEntry`.
  2. **Desktop:** `Record` / `OnDisk` / `decode` gain `theme` and `text_size` (missing or invalid → `None` = default). At chat-window build: native window theme + background colour from the saved value, and `th`/`ts` appended to the launch URL fragment. On save: `set_theme` on the live window.
  3. **UI:** an `appearance.ts` that applies `data-theme` / `data-text-size` on `<html>` **synchronously before the first React render** (from the fragment), then follows the snapshot and local changes. Light tokens are in `index.css`. A text-scale CSS variable is wired through Tailwind font sizes.
  4. **Settings:** two native radio groups (segmented style, the same as `LanguageSwitch`).

## 4. Key findings that shape the design
1. **localStorage cannot carry this across launches.** The chat webview is `.incognito(true)` (`run.rs:752`) and served from the bridge's loopback origin, so `localStorage` is in-session only (`preferences.tsx:86` "in-session cache only"). The no-flash value must come from the desktop.
2. **The window is shown right after it is built**, not after page load (`run.rs:783` `schedule_reveal` posts `reveal` at once). So the very first paint (before any JS) must already be the right colour.
3. **WebKit's `prefers-color-scheme` follows the native window appearance.** If the desktop sets the window theme to the saved one (Dark / Light, or `None` for System), CSS driven by `prefers-color-scheme` is correct at first paint, with no script. Verify this in a spike (T0) on macOS, and note it for Windows (WebView2 `PreferredColorScheme`, set by Tauri's `theme`) and Linux (WebKitGTK).
4. **The UI snapshot parser is strict about key count.** `ui/src/bridge/management.ts:156` checks `Object.keys(input).length !== 5`, so the UI and bridge must change in the same PR (they ship in one bundle).
5. **88 hard px text classes in 26 files** (`text-[13px]` ×46, `text-[12.5px]` ×13, …) do not scale with rem. Text-only scaling needs a mechanical codemod to scale-aware sizes.

## 5. Decisions for นุด (defaults applied)
| ID | Question | A | B | C | ⭐ Pick |
|----|----------|---|---|---|--------|
| D-1 | The default when nothing is saved (old `preferences.json`, first run) | **Dark** (today's look; nobody's app changes on update) | System | Light | ⭐ **A**: backward compatible; System is one click away |
| D-2 | How does text size scale? | **Text only**: a `--text-scale` variable on font sizes; boxes keep their size, text grows (WCAG 1.4.4 "resize text") | Whole-UI zoom (Tauri `set_zoom` / CSS `zoom`): trivial code, but at L the 960×640 minimum layout overflows | rem only (leaves the 88 px classes fixed) | ⭐ **A**: real text resize, layout stays inside the minimum window |
| D-3 | The CLI page (browser, no desktop) | Starts by **following the OS** (no saved value; in-session choice) | Forced Dark, with a possible one-frame flash on a light OS | Hide the Theme / Size rows in CLI | ⭐ **A**: no flash anywhere; CLI is a developer surface |
| D-4 | Size steps | S 0.93 / M 1.00 / L 1.15 (body 13 / 14 / 16 px) | S 0.875 / M 1 / L 1.25 | n/a | ⭐ **A**: Thai stacked marks stay legible at S; L stays inside fixed-height chips (pixel QA confirms) |

## 6. Metadata
| Field | Value |
|---|---|
| Type | ENHANCEMENT (Settings) + NEW_CAPABILITY (light theme) |
| Complexity | **HIGH**: crosses bridge protocol, contract fixtures, desktop persistence, native window, CSS tokens, startup ordering, plus a 26-file codemod |
| Systems | `bridge/`, `contract/fixtures/management/`, `desktop/src-tauri/`, `ui/` |
| Dependencies | none new (tauri 2.13.0 has `WebviewWindowBuilder::background_color`, `Window::set_theme`, `Window::theme`) |
| Tasks | 14 |
| Runner | `pnpm` (ui/), `cargo` (bridge/, desktop/src-tauri/) |
| Type Check | `cd ui && pnpm typecheck` · `cd desktop/src-tauri && cargo check --locked` |
| Lint | `cd ui && pnpm lint` · `cargo clippy --locked -- -D warnings` (bridge, desktop) |
| Test | `cd ui && pnpm test` · `cd bridge && cargo test --locked` · `cd desktop/src-tauri && cargo test --locked` |
| Build | `cd ui && pnpm build` |
| Tier | **gate**: it changes a `/manage` wire command (`deny_unknown_fields` parser in `bridge/src/manager_owner.rs`) and the persisted-file decoder. Treat it as parser-adjacent. Design-first on the wire shape is covered by §7 (closed enums, no new channel) |
| Est. lines | ~1,350 counted → **PR stack** (§26) |

## 7. Design: wire and disk (additive, backward compatible)
- **Enums** (`bridge/src/preferences.rs`, next to `Language`): `#[serde(rename_all="snake_case")] enum Theme { Dark, Light, System }` and `enum TextSize { S, M, L }`. They are closed sets: `"Light"`, `"blue"`, `1` and `""` fail.
- **Command** (`WireCommand::Preferences`): add `theme: Option<Theme>` and `text_size: Option<TextSize>` **with `#[serde(deserialize_with = "required")]`**, like the other keys. The full set is always sent (a retry stays safe), and the UI and bridge ship together. `null` = default (D-1 Dark / M).
- **Snapshot** `PreferencesEntry`: add `theme`, `text_size` (7 keys). The UI's `preferencesOf` key count goes 5 → 7, and each new field is checked against the closed set (unknown → reject the whole object, as today).
- **Disk** (`desktop/src-tauri/src/preferences.rs`): `Record { …, theme: Option<Theme>, text_size: Option<TextSize> }`. `decode`: `serde_json::from_value(take("theme")).ok().flatten()`, so missing / invalid → `None`. **An old file loads unchanged.** `OnDisk` writes both. `VERSION` stays `1`: older apps ignore unknown keys, and on downgrade their next save drops them (accepted; noted in the PR). The size impact is ≤ 40 bytes against `MAX_BYTES` 16 KiB.
- **Invariant:** a saved or wire value is always one of the closed variants or `None`. No string from the file or the wire reaches CSS, a class name or the window API except through the enum.
  **Verified by:** bridge enum round-trip and refuse tests, the desktop `decode` table test, and UI `preferencesOf` / `readAppearance` table tests (§15 rows R1-R4, D1-D3, U1-U3).

## 8. UX Design
```
Settings › Display (before)                         Settings › Display (after)
┌──────────────────────────────────────┐            ┌────────────────────────────────────────────┐
│ Language        [English | ไทย]      │            │ Language        [English | ไทย]            │
│ Theme                          Dark  │  ──────▶   │ Theme           [Dark | Light | System]    │
└──────────────────────────────────────┘            │   hint: "System follows your computer"     │
                                                    │ Text size       [ S | M | L ]  Aa preview  │
                                                    └────────────────────────────────────────────┘
                                                      (status line: "Not saved…" on failure, existing)
Startup:  preferences.json ──desktop──▶ window theme + bg colour + #…&th=light&ts=l
            ──▶ first paint via prefers-color-scheme (already right) ──▶ main.tsx sets data-* ──▶ React
```
| Location | Before | After | User action | Impact |
|---|---|---|---|---|
| Settings › Display › Theme | Static "Dark" | 3-way radio group | pick | Applies at once, saved, reopens the same |
| Settings › Display › Text size | n/a | S/M/L radio group | pick | All text scales; the layout holds |
| App start | Always dark | Saved theme from the first frame | none | No flash |
| System mode | n/a | Follows the OS live (media query) | change the OS appearance | The app switches without a restart |

## 9. Mandatory Reading
| P | File | Why |
|---|---|---|
| P0 | `desktop/src-tauri/src/preferences.rs:51-145` | Record / OnDisk / decode / encode: the soft-fail pattern |
| P0 | `bridge/src/preferences.rs:1-50` | Closed-enum pattern + tests (`languages_are_a_closed_set`) |
| P0 | `bridge/src/manager_owner.rs:50-90, 540-575` | `WireCommand::Preferences`, `required`, the decode-refuse tests |
| P0 | `bridge/src/manager.rs:120-160, 255-285` | `Command::Preferences`, `PreferencesEntry`, `check()` |
| P0 | `desktop/src-tauri/src/managed.rs:41-53, 110-145, 280-360, 485-495` | `record()`, `restore`, `set_preferences`, `apply_preferences`, the snapshot |
| P0 | `desktop/src-tauri/src/run.rs:132, 585-590, 718-783` | `CHAT_THEME`, the preferences dispatch, `build_chat` |
| P0 | `ui/src/layout/preferences.tsx` (all) | touched / values / flush queue: new controls join it |
| P0 | `ui/src/theme.test.ts` (all) | Contrast suite to run per palette |
| P1 | `ui/src/bridge/management.ts:150-166`, `manager-client.ts:19, 60, 231-241` | Parse + save |
| P1 | `ui/src/layout/LanguageSwitch.tsx` | Segmented native radio pattern |
| P1 | `ui/src/main.tsx`, `ui/src/bridge/client.ts:12-16` (`takeToken` strips the hash) | Startup order |
| P1 | `ui/index.html`, `ui/src/index.css:1-30`, `ui/tailwind.config.ts` | Tokens and first paint |
| P2 | `contract/fixtures/management/{preferences_command,snapshot_preferences,result_preferences}.json` | Contract fixtures |

## 10. Patterns to Mirror
| Category | Source | Snippet |
|---|---|---|
| Closed enum | `bridge/src/preferences.rs:9-15` (codebase) | `#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)] #[serde(rename_all = "snake_case")] pub enum Language { En, Th }` |
| Soft decode | `desktop/src-tauri/src/preferences.rs:104` (codebase) | `let language = serde_json::from_value(take("language")).ok().flatten();` |
| Required nullable | `bridge/src/manager_owner.rs:72-80` (codebase) | `#[serde(deserialize_with = "required")] language: Option<Language>,` |
| Fixed log | `desktop/src-tauri/src/preferences.rs:30-36` (codebase) | `"chela-app: preferences could not be read; using defaults\n"`: never a value (Rule #21) |
| UI closed set | `ui/src/bridge/management.ts:157` (codebase) | `PREFERENCE_LANGUAGES.find((allowed) => allowed === input.language)` |
| Control → save | `ui/src/layout/LanguageSwitch.tsx` `useLanguageChange` (codebase) | apply live → `preferences?.change({ language })` |
| Contrast math | `ui/src/theme.test.ts:7-40` (codebase) | `token()`, `ratio()`, `over()` |

## 11. Files to Change
| Action | File | Note |
|---|---|---|
| UPDATE | `bridge/src/preferences.rs` | `Theme`, `TextSize` enums + fields on `Preferences` + closed-set tests |
| UPDATE | `bridge/src/manager_owner.rs` | `WireCommand::Preferences` + 2 required keys; decode tests (missing key, bad value) |
| UPDATE | `bridge/src/manager.rs` | `Command::Preferences`, `PreferencesEntry`, `check()` pass-through |
| UPDATE | `bridge/src/app.rs` (+ `app/shared_tests.rs:1207`) | `TaskCommand::Preferences` fields |
| UPDATE | `contract/fixtures/management/*.json` (3) | Add `"theme"`, `"text_size"` |
| UPDATE | `desktop/src-tauri/src/preferences.rs` + `preferences/tests.rs` | Record / OnDisk / decode; the old-file test; the exact-keys test (AC10) updated |
| UPDATE | `desktop/src-tauri/src/managed.rs` (+ `managed/preference_tests.rs`) | `record()`, `restore`, `set_preferences(…, theme, text_size)`, snapshot `Preferences{…}`, `appearance()` getter |
| UPDATE | `desktop/src-tauri/src/run.rs` | `:585` pass the new fields; `build_chat`: native theme + `background_color` + fragment; on `Save::Written \| MemoryOnly` → `chat.set_theme()` |
| CREATE | `ui/src/appearance.ts` + `appearance.test.ts` | `readAppearance(hash)`, `applyAppearance({theme,size})` (sets `data-theme` / `data-text-size` on `documentElement`), types, closed sets |
| UPDATE | `ui/src/main.tsx` | Call `applyAppearance(readAppearance(location.hash))` **before** `takeToken()` (which strips the hash) |
| UPDATE | `ui/src/bridge/management.ts`, `manager-client.ts` | `Preferences` + `theme`, `textSize`; key count 7; `SavedPreferences` + the 2 fields |
| UPDATE | `ui/src/layout/preferences.tsx` | `Control` + `"theme" \| "textSize"`; the snapshot fill applies the appearance; flush sends them |
| CREATE | `ui/src/layout/AppearanceSwitch.tsx` | `ThemeSwitch`, `TextSizeSwitch` (radio groups) |
| UPDATE | `ui/src/layout/Settings.tsx:55` | Replace the static row; add the Text size row |
| UPDATE | `ui/index.html` | `<meta name="color-scheme" content="dark light">`; `<style>html{background:#0c0c0c}@media (prefers-color-scheme: light){html:not([data-theme=dark]){background:#fafaf8}}html[data-theme=light]{background:#fafaf8}</style>` |
| UPDATE | `ui/src/index.css` | `color-scheme` per theme; the light block (twice: `[data-theme=light]` and the media `:not([data-theme=dark])`); `--text-scale`; body `font-size: calc(14px * var(--text-scale))` |
| UPDATE | `ui/tailwind.config.ts` | `fontSize` override for xs…2xl as `calc(<px> * var(--text-scale, 1))` with scaled line heights; named keys `10` … `30` for the old px sizes |
| UPDATE | 26 `ui/src/**/*.tsx` | Codemod `text-[13px]` → `text-13` (etc.); 88 occurrences, mechanical |
| UPDATE | hard-coded colours | `ui/Tooltip.tsx:71` `#2a2a2a` → token; `Palette.tsx:253-255` / `Popover.tsx:64` overlay shadows: keep the black scrim (fine in both) but check; `SafetyChoice.tsx:51`, `LanguageSwitch.tsx:49` cyan glow → `hsl(var(--accent)/.35)`; `AiServices.tsx:94-96` brand logo tiles stay fixed (brand colours, not theme) |
| UPDATE | `ui/src/theme.test.ts` | Parse each palette block; run the full suite per palette; assert the two light blocks are identical; keep the dark hex asserts |
| UPDATE | `ui/src/layout/Settings.test.tsx:44-46` | The theme row now has 3 radios |
| UPDATE | `ui/src/a11y.test.tsx` | Display tab in both themes / sizes |
| UPDATE | `ui/src/i18n/en.json`, `th.json` | Keys (T12) |

## 12. Integration Points
- `run.rs:585` `TaskCommand::Preferences { language, sandbox, model, theme, text_size, .. }` → `managed(handle).apply_preferences(life, …, *theme, *text_size)`. After apply, if `handle.get_webview_window("chat")` exists, call `set_theme(native(theme))`. This runs on the acting thread: dispatch `set_theme` with `run_on_main_thread`, mirroring other window calls.
- `build_chat(handle, url, port)` (`run.rs:718`): read `managed(handle).appearance()` → `(Option<Theme>, Option<TextSize>)`. `native(None|Dark)=Some(Dark)`, `Light=Some(Light)`, `System=None`. `background_color`: Dark `#0c0c0c`, Light `#fafaf8`, System → use the OS theme from `handle.get_webview_window("setup").and_then(|w| w.theme().ok())`. Fragment: `launch.set_fragment(Some(&format!("{frag}&th={}&ts={}", …)))`, using only the enum's fixed spelling.
- `main.tsx`: `readAppearance` → `applyAppearance` → `takeToken` → render. The `PreferencesProvider` snapshot effect then calls `applyAppearance` when the user has not touched the control (the same "touched" rule as language).

## 13. NOT Building
- Custom accent colours, high-contrast mode, per-task themes, more than 3 sizes.
- Scaling icons or control boxes (D-2 = text only). Whole-UI zoom.
- Theming the Setup window (`index.html` setup page) beyond the shared tokens it already uses (pixel QA notes it).
- Persisting appearance in the CLI page (D-3).

## 14. Step-by-Step Tasks
### T0: Spike (no commit): confirm finding 3
- **IMPLEMENT:** in `cargo tauri dev`, set `CHAT_THEME = Some(Theme::Light)` locally. Confirm that `matchMedia('(prefers-color-scheme: light)').matches === true` in the chat webview on a dark-mode Mac, and that `background_color` paints before the HTML. If it fails, fall back to an `initialization_script` that sets `data-theme` (Tauri init scripts are not subject to page CSP) and record that in the PR.
- **VALIDATE:** manual, with a screenshot in the PR.

### T1: bridge enums and fields (+ tests)
- **MIRROR:** `bridge/src/preferences.rs:9-15, 56-75`.
- **VALIDATE:** `cd bridge && cargo test --locked preferences`

### T2: wire command + Command + PreferencesEntry + app TaskCommand (+ decode refuse tests: missing `theme`, `"theme":"Light"`, `"text_size":"xl"`, an extra key)
- **GOTCHA:** `deny_unknown_fields` is on the enum (`manager_owner.rs:50`). Add the fields to the variant, and do not loosen the attribute.
- **VALIDATE:** `cd bridge && cargo test --locked && cargo clippy --locked -- -D warnings`

### T3: contract fixtures
- **VALIDATE:** `cd bridge && cargo test --locked contract` (and the UI `protocol.test.ts` if it reads fixtures: `cd ui && pnpm vitest run src/protocol.test.ts`)

### T4: desktop `preferences.rs` Record / OnDisk / decode (+ tests: old v1 file without the keys loads equal to before; invalid → None; round-trip; the exact on-disk key list now includes both)
- **VALIDATE:** `cd desktop/src-tauri && cargo test --locked preferences`

### T5: desktop `managed.rs` restore / set / snapshot / `appearance()` (+ `preference_tests.rs`)
- **VALIDATE:** `cd desktop/src-tauri && cargo test --locked managed`

### T6: desktop `run.rs` dispatch + `build_chat` native theme, background and fragment + live `set_theme`
- **GOTCHA:** the fragment already carries `t=<token>`. Append, never replace. `reload` (`run.rs:732`) clones the launch URL. After a restore navigation the fragment may hold an older appearance; the snapshot corrects it a moment later (accepted, see §22). No log line may include the URL (it holds the token; the existing rule).
- **VALIDATE:** `cd desktop/src-tauri && cargo test --locked && cargo clippy --locked -- -D warnings`

### T7: UI `appearance.ts` + `main.tsx` order
- **IMPLEMENT:** `THEMES = ["dark","light","system"] as const` and `TEXT_SIZES = ["s","m","l"] as const`. `readAppearance(hash)` uses `URLSearchParams`, closed-set only; anything else → `null`. `applyAppearance` sets or removes `document.documentElement.dataset.theme` / `.textSize`. **Never interpolate a raw value into CSS or a class.**
- **VALIDATE:** `cd ui && pnpm vitest run src/appearance.test.ts`

### T8: UI protocol + preferences plumbing
- **IMPLEMENT:** in `management.ts`, `preferencesOf` accepts exactly 7 keys, with the closed-set check for the 2 new ones. In `manager-client.ts`, `savePreferences` sends them. In `preferences.tsx`, add `theme` and `textSize` to `Control` / `Change` / `values`; the snapshot signature includes them; the fill applies them when untouched; flush sends `touched ? local : held`.
- **VALIDATE:** `cd ui && pnpm vitest run src/layout/preferences.test.tsx src/bridge`

### T9: light tokens + text scale (CSS, Tailwind, index.html)
- **Starting light values** (tune L% until `theme.test.ts` is green):

| Token | Light | Note |
|---|---|---|
| bg | `#fafaf8` | |
| panel | `#f3f3f0` | |
| card | `#ffffff` | |
| raised | `#ffffff` | |
| ctl | `#eeeeea` | |
| ctl-h | `#e5e5e0` | |
| fg | `#161614` | |
| text2 | `#3b3b36` | |
| muted | `#5a5a53` | |
| dim | `#63635c` | |
| line | `0 0% 0% / 0.08` | |
| line2 | `0 0% 0% / 0.16` | |
| control-border | `#86867f` | |
| accent | `#0e7490` | |
| accent-fg | `#ffffff` | |
| accent-t | `#155e75` | |
| warn | `#9a4a00` | |
| bad | `#b4232a` | |
| ok | `#17652f` | |

- Add a row for the #280 find mark (`warn/30` over each surface, with `fg` text ≥ 4.5) if #280 merged first.
- **VALIDATE:** `cd ui && pnpm vitest run src/theme.test.ts`

### T10: codemod px text classes → scale-aware keys (88 occurrences / 26 files)
- **IMPLEMENT:** `grep -rlE "text-\[[0-9.]+px\]" ui/src --include=*.tsx | xargs sed -i '' -E 's/text-\[([0-9.]+)px\]/text-\1/g'`, then confirm every produced key exists in `tailwind.config.ts`.
- **GOTCHA:** `leading-[…px]` stays (line heights in px are fine at L only if the boxes allow; check in pixel QA). Do not touch test files.
- **VALIDATE:** `cd ui && grep -rnE "text-\[[0-9.]+px\]" src --include=*.tsx | grep -v test; pnpm build` (the first command must print nothing)

### T11: `AppearanceSwitch.tsx` + Settings rows
- **IMPLEMENT:** two `role="radiogroup"` native-radio groups (mirror `LanguageSwitch` segmented). The Theme hint: "System follows your computer's light or dark setting." The Text size row shows the labels "Small / Medium / Large" (visible "S/M/L" with an `aria-label` of the full word). Changing a radio applies immediately via `applyAppearance` and calls `preferences?.change({ theme })`. Arrow keys inside a radio group are native, so there is no custom key handling, no global shortcut and no Esc handling (#259 unaffected).
- **VALIDATE:** `cd ui && pnpm vitest run src/layout/Settings.test.tsx`

### T12: i18n (EN + TH, written natively)
| Key | EN | TH |
|---|---|---|
| `settings.theme` (keep) | Theme | ธีม |
| `settings.theme_dark` (keep) | Dark | มืด |
| `settings.theme_light` | Light | สว่าง |
| `settings.theme_system` | System | ตามเครื่อง |
| `settings.theme_hint` | System follows your computer's light or dark setting. | "ตามเครื่อง" จะสว่างหรือมืดตามที่ตั้งไว้ในคอมพิวเตอร์ |
| `settings.text_size` | Text size | ขนาดตัวอักษร |
| `settings.text_size_hint` | Changes the size of all text in the app. | ปรับขนาดตัวอักษรทั้งแอป |
| `settings.text_s` | Small | เล็ก |
| `settings.text_m` | Medium | กลาง |
| `settings.text_l` | Large | ใหญ่ |
| `settings.text_preview` | Aa กขค | Aa กขค |
- **VALIDATE:** `cd ui && pnpm vitest run src/i18n/i18n.test.ts`

### T13: a11y + Settings tests + preferences tests. See §15.
- **VALIDATE:** `cd ui && pnpm vitest run src/a11y.test.tsx src/layout`

### T14: Full gate
- **VALIDATE:** `cd bridge && cargo test --locked && cd ../desktop/src-tauri && cargo test --locked && cd ../../ui && pnpm lint && pnpm typecheck && pnpm test && pnpm build`

## 15. Testing Strategy
| # | Test | Where |
|---|---|---|
| R1 | `Theme` / `TextSize` closed sets: valid round-trip; `"Light"`, `"blue"`, `""`, `1`, `["s"]` refused | bridge/src/preferences.rs |
| R2 | The preferences command without `theme` or `text_size` → refused (required); with a bad value → refused | bridge/src/manager_owner.rs |
| R3 | The snapshot `preferences` object has 7 keys in fixed spelling | bridge/src/manager.rs |
| R4 | Contract fixtures parse on both sides | contract + ui protocol.test.ts |
| D1 | An old v1 file (4 keys) → Record equal to before + `None`, `None` | desktop preferences/tests.rs |
| D2 | `"theme":"neon"`, `"text_size":7` → `None`; other fields kept | desktop preferences/tests.rs |
| D3 | Save → reload round-trip; the on-disk key list exact (AC10 updated) | desktop preferences/tests.rs |
| D4 | `apply_preferences` with a theme publishes the snapshot with it; a MemoryOnly save keeps it in memory | managed/preference_tests.rs |
| D5 | The fragment builder appends `&th=light&ts=l` and keeps `t=`; never logs | run.rs unit test of the pure helper |
| U1 | `readAppearance`: valid, missing, junk (`th=<script>`, `th=light;x`) → null | appearance.test.ts |
| U2 | `applyAppearance` sets and removes the data attributes | appearance.test.ts |
| U3 | `preferencesOf` refuses 6 or 8 keys and unknown theme values | bridge/management test |
| U4 | Theme radio → `data-theme` changes at once and one save is sent with the full set (7 fields) | preferences.test.tsx |
| U5 | The snapshot does not override a theme the user just changed (touched rule) | preferences.test.tsx |
| U6 | A failed save → the existing "Not saved" status (`settings.not_saved`) | preferences.test.tsx |
| U7 | `theme.test.ts`: every existing assertion passes for dark **and** light; the light blocks are identical | theme.test.ts |
| U8 | No hard px text class remains in `src/**/*.tsx` (excluding tests): a regex scan test | theme.test.ts |
| A1-A3 | axe EN + TH: Display tab (Dark selected; Light + L; System + S) | a11y.test.tsx |

Tests wait on events (`findBy*`, `waitFor`, socket frames), never sleeps. `matchMedia` is stubbed in `src/test/setup.ts` if missing in jsdom.

## 16. Docs Impact
N/A pages (no `packages/docs/`). The PR body includes before/after screenshots and the downgrade note (older app drops the new keys on save).

## 17. Gate Compliance
Applies (not N/A), because a wire command and a persisted schema change:
- **Protocol / contract:** contract fixtures updated in PR1 (T3); `bridge-ok` CI check.
- **Persisted schema:** additive keys, `VERSION` unchanged, old-file test D1, downgrade behaviour documented.
- **New enum values:** closed sets in bridge, desktop and UI, kept in step (R1, D2, U3).
- **Post-ship:** pixel QA in both themes (§21); a version bump follows the repo's release process (`ui/package.json` `version`; the release skill decides).
- No feature flag, billing or `/api` route.

## 18. Validation Commands
1. Static: `cd ui && pnpm lint && pnpm typecheck` · `cd bridge && cargo clippy --locked -- -D warnings` · `cd desktop/src-tauri && cargo clippy --locked -- -D warnings`
2. Unit: `cd ui && pnpm vitest run src/appearance.test.ts src/theme.test.ts` · `cd bridge && cargo test --locked preferences`
3. Full suite: `cd bridge && cargo test --locked` · `cd desktop/src-tauri && cargo test --locked` · `cd ui && pnpm test` (Node 22)
4. Database: N/A (the file store is covered by the desktop tests)
5. Browser: `cd ui && pnpm e2e`
6. Manual: T0 spike + Pixel QA (§21) via `cd desktop && cargo tauri dev`

## 19. Confidence Score
**7/10** (Patterns 2 · Gotchas 1.5 · Integration 1 · Validation 1.5 · Testing 1). The open item is finding 3 (first-paint behaviour) per platform; T0 de-risks it before PR2.

## 20. Acceptance Criteria
- Theme Dark / Light / System and Text size S / M / L are saved in `preferences.json` and restored at launch with **no visible wrong-theme frame** (screen recording at launch in each mode).
- An old `preferences.json` loads; invalid values fall back to Dark / M; nothing is logged with a value (Rule #21).
- `theme.test.ts` passes for both palettes; axe clean; EN/TH keys equal.
- System follows OS changes live. Esc (#259) and composer shortcuts unchanged; no new shortcuts.
- ≥ 90 % coverage of `appearance.ts` and `AppearanceSwitch.tsx`; Rust branches for decode covered.

## 21. Pixel QA checklist (screens to screenshot, Dark + Light, EN + TH; S/M/L where marked)
1. **Launch recording** in Dark, Light, System-on-light-OS, System-on-dark-OS: first frames show no wrong colour (setup → chat handoff).
2. Home (empty, with 2 tasks), at S / M / L.
3. A task with chat (user bubble, chela reply, Thinking, approval card expanded, error card, Not-sent card) at M and L.
4. Changes page + preview pane (hidden-character `⟨U+…⟩` markers in warn tint).
5. Settings › Display (both rows, focus ring on a radio), › AI services (brand tiles on light), › Safety.
6. Palette (⌘K) overlay + scrim; Tooltip; Popover (folder chip, model chip).
7. Welcome overlay (first run).
8. The 960×640 minimum window at L: no clipped chip text (`h-7` / `min-h-[34px]` boxes), Thai upper/lower marks not clipped (`:lang(th) .truncate`).
9. Native title bar matches the theme after a live switch.
10. If #280 / #281 merged first: find marks, copy toast, task menu and rename dialog in Light.

## 22. Risks and Mitigations
| Risk | L | I | Mitigation |
|---|---|---|---|
| `prefers-color-scheme` does not follow the window theme on a platform | M | H | T0 spike; `initialization_script` fallback; per-OS pixel QA 1 |
| Light palette fails a contrast row | H | L | Iterate token L% in T9 against the test; the tokens table is only a start |
| Text at L overflows fixed-height chips / tabs | M | M | D-4 caps L at 1.15; pixel QA 8; `truncate` already present |
| Codemod misses or breaks a class | L | M | U8 scan test + `pnpm build` + visual QA |
| Stale fragment after a restore reload | L | L | Snapshot fill corrects it; reload is rare |
| Merge conflict with the sibling plan (#281, only if its D-1 = B) | M | L | Additive fields; the second to merge rebases (§25) |
| Downgrade drops the new keys | L | L | Documented; values just reset to the defaults |

## 23. Threat model / Out of scope
- **Inputs:** (a) `preferences.json` on disk is user-writable, so it is untrusted and decoded into closed enums only, soft-failing per field. (b) The `/manage` socket command comes from the UI page that holds the token, checked by `deny_unknown_fields` + the closed enums. (c) The URL fragment `th` / `ts` is set by the desktop but readable and editable by anything that can navigate the webview; the UI accepts only the closed set and uses it only to pick a `data-*` value. **No value is ever interpolated into CSS text, a class string, HTML or a native API call except via the enum match.**
- **Logs:** fixed lines only; never a value, path or URL (the URL holds the token) (Rule #21).
- **Out of scope:** a compromised WebView or host; other apps editing `preferences.json` while the app runs (the last write wins, as today); OS-level zoom / accessibility text settings (they keep working independently).

## 24. Baseline
- UI full suite at `a6d8e3a` on local Node v26.12.0: `pnpm test` → **942 passed / 257 failed (7 of 46 files)**. These are environmental only (`TypeError: Cannot read properties of undefined (reading 'clear')`: Node ≥25 global `localStorage` vs jsdom; e.g. `preferences.test.tsx`). CI runs Node 22 (`.github/workflows/ui.yml`). The implementer re-runs on Node 22 and expects it all green. Rust suites (`cargo test --locked` in `bridge/`, `desktop/src-tauri/`) were not re-run for this plan; CI runs them at `.github/workflows/{bridge,desktop}.yml:141/131`. Run them first.
- Callers / stubs (`grep -rn`):
  - `preferences::Record` ← `managed.rs:3,42-53,116,127,213-217,487`, `managed/preference_tests.rs:55-60,106`.
  - `Preferences {` (bridge) ← `managed.rs:133,309,490`, `manager_owner.rs:69,102`, `app/shared_tests.rs:1207`.
  - `TaskCommand::Preferences` ← `run.rs:585`.
  - `preferencesOf` ← `management.ts:205`.
  - `SavedPreferences` ← `manager-client.ts:19,60,231`, `preferences.tsx:4`.
  - `settings.theme_dark` ← `Settings.tsx:55`, `Settings.test.tsx:44-46`.
  - `CHAT_THEME` ← `run.rs:132,748`.
  - Hard px text classes: 88 occurrences in 26 non-test files.

## 25. Cross-plan notes (batch 280/281/282)
- **#281** (task labels): its ⭐ default (D-1 = A, in-session only) does **not** touch `preferences.rs` or the preferences plumbing, so there is no conflict there. If นุด picks #281 D-1 = B, both plans extend `Record` / `OnDisk` / `decode` / `encode`, the bridge `Preferences` / `PreferencesEntry`, `WireCommand`, `preferencesOf` (key count) and the contract fixtures. Fields are additive, serde-defaulted, invalid → default. **The second to merge rebases** and re-counts the snapshot keys (7 + #281's).
- **Text conflicts expected:** T10's codemod rewrites `text-[Npx]` in `Home.tsx`, `ManagedDeck.tsx`, `Changes.tsx` and `Chat.tsx` (all touched by #280 / #281). ⭐ Merge #282 PR3 (codemod) **last**, or re-run the codemod command after rebasing (it is idempotent).
- `en.json` / `th.json` / `a11y.test.tsx`: append-only conflicts.
- **#280:** its `<mark>` (`bg-warn/30`) and toast need a light-palette contrast row (T9 note).

## 26. PR stack
| PR | Scope | Est. lines | Depends on |
|---|---|---|---|
| PR1 | Bridge enums + wire + snapshot, contract fixtures, desktop Record / decode / managed / run dispatch, UI protocol + `preferences.tsx` plumbing, `appearance.ts` + `main.tsx` (attributes set, no visible change yet: CSS has only dark) + tests | ~620 | – |
| PR2 | Light tokens, `index.html`, native window theme + background + live `set_theme` (T0 result), `ThemeSwitch` + Settings row, `theme.test.ts` per palette, a11y, i18n | ~480 | PR1 |
| PR3 | `--text-scale` + Tailwind font sizes + codemod (26 files) + `TextSizeSwitch` row + U8 scan test + a11y | ~330 (codemod lines counted) | PR1 (PR2 optional) |


## Owner decisions (นุด, 2026-12-14) — these OVERRIDE anything above
- Use all ⭐ picks:
  - Dark is the default when nothing is saved.
  - Text size scales text only.
  - The browser (CLI) page follows the OS.
  - S/M/L = 0.93 / 1.00 / 1.15.
- Ship as 3 PRs in this order: plumbing → light theme → text size, with text size merged LAST.
- **This run implements PR 1 (plumbing) ONLY.**
