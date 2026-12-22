# Plan: Switch and Card primitives (#375)

Source of truth: approved mockup m-switch-card.html (Switch focus = option A, Card selected = option A).

## Files
- NEW `ui/src/ui/Switch.tsx`: `role="switch"` button, `aria-checked`, md 44x24 / sm 36x20, optional label + description (label = `<label htmlFor>`, description via aria-describedby), uses `--switch-*` tokens. Focus = inset 2px outline (`-outline-offset-2`), `fg` on the off track, `switch-on-thumb` on the on track. Class `switch-track` is the forced-colors hook.
- NEW `ui/src/ui/Card.tsx`: `as` div/section/ul/li/p/button/label; variants plain / list / interactive / selectable / dashed; pad xs-lg; optional `header`; `rounded-xl`, no shadow; selected = `border-ring`.
- EDIT `ui/src/index.css`: forced-colors block for `.switch-track` re-pointed to `[aria-checked]` / `:focus-visible` on the button.
- MIGRATE: Settings.tsx (switch, CARD x2), SetupCheck, AiServices (4), Skills, Connectors, Workspace (3), NameList, Instructions, Home (list x2, empty x2, button card), Welcome (list, note, row), BotPresetPicker, HomeBots (add tile, bot card), LanguageSwitch + SafetyChoice (selectable radio cards, fixes the offset-2 gap), Changes (dashed, folder group, info), Palette (dashed empty), ClosedTaskView (3), SafetyChoice Boundary. Remove `CARD`/`BOX` from `screen.tsx` when unused.
- Home.tsx:200 "Show hidden": left as a checkbox (a view filter, `role=checkbox` named in 7 tests and e2e); note in the PR.
- EDIT `DESIGN.md` (primitives table, remove "Not yet primitives"), `AGENTS.md` (same sentence).
- EDIT `ui/gallery/Gallery.tsx`: Switch + Card sections, all states.
- Tests: `Switch.test.tsx`, `Card.test.tsx`, contrast entries, gallery test, update Settings selectors and e2e `borders.spec.ts` track locator.
- Design-guard baselines: remove `Changes.tsx::p-[22px]` x2 if the dashed Card migration lands (pad lg lives in the primitive).

## Validation (from ui/)
tsc --noEmit; eslint .; vitest run; vite build; playwright specs for Settings / setup / language / safety / gallery under /tmp/chela-pw.lock.
