# Plan: Add connector (Customize > Connectors, layout L-A)

Source: owner-approved mockup `m-add-connector.html` (option X2 in-app form, layout L-A). The owner reversed the old
"`chela mcp add` is never offered" rule on 2026-12-22; connector names may be shown (UI only, never logged, rule #21).

## Design
- Backend: one chat-window Tauri command `connectors` (desktop/src-tauri/src/connectors.rs), granted as
  `allow-connectors` in `picker::capability`, same gate as `save_chat` (`picker::authorize`).
  The page sends a closed `Request` (list, pick_file, forget, add, enable, disable, test, remove) and gets a closed
  `Reply`. Unknown actions / fields do not decode.
- chela is run by `connectors/run.rs`: argument vector (no shell), stdin closed, stderr discarded, stdout capped at
  256 KiB, bounded wait (list 10 s, edit 15 s, test 45 s), own process group killed on timeout, inherited env (same
  `CHELA_HOME` resolution as a task), executable = the launch's configured chela (`Managed::chela_path`).
  One connector command at a time (`busy` otherwise).
- Validation in the backend again: name rule (1-64 `[A-Za-z0-9_-]`), URL http(s)+host, length caps (url 2048,
  command 1024, 32 args x 1024), timeout 1..86400, file = absolute, existing, regular, not a link (metadata only).
- Files: the native dialog (`picker::open`, new `Picker::ChatConnector` slot with cooldown) returns a path that stays
  in a session-only table; the page gets `{id, name}`. `add` takes ids, so the page can never name a path. The app never
  opens/reads/stores/logs the file or token; chela gets the path as one argv item.
- Add flow: validate -> `mcp list --json` -> `exists` unless `replace` -> `mcp add ... [--replace]`. Exit code -> fixed
  outcome (0 added, 2 rejected, 1 file problem, 3 not saved, else failed). stderr never read.
- Details are built only from `mcp list --json`: name, enabled, token flag, transport, scheme+host(+port) or program
  file name, time limit, env COUNT. `arg_count` is not in chela's JSON, so "Program options" cannot be shown.
- Logs: `mcp <sub> exit=N` / `timeout` only.
- UI: `ui/src/bridge/connectors.ts` (typed wrapper over `invoke`), `Connectors.tsx` (list + route state),
  `ConnectorAdd.tsx`, `ConnectorDetails.tsx`, primitives only (Card, Switch, Segmented, Field, FieldArea, Button, Notice,
  Badge, PopoverPanel for the danger confirms). i18n in en, th, ja, zh-Hans. Plain web (no desktop shell): the page keeps
  today's read-only text and "Add connector" is not offered.
- Old comment in Connectors.tsx (line ~8) is replaced with the 2026-12-22 decision.

## Tests
- Rust: argv building + validation, list/test parsing, request decoding, picked-file table, fake-chela runs
  (add / replace / exists / exit codes / stderr never returned / list / test / enable / disable / remove / timeout).
- UI unit: every state (empty, invalid, adding, success, exists + replace confirm, chela errors, details, toggle, check
  results, remove confirm, unreadable name, plain web).
- e2e: keyboard flow, axe, light + dark, with a fake desktop `invoke`.
- Tests wait on events, never on time.
