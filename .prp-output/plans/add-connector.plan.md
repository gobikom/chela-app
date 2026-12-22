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

## Review round 1 (2026-12-22, owner chose option B: keep Web address AND Program)

- **Secrets contract.** A web address may not carry userinfo, query or fragment (UI and Rust refuse with a fixed line; tokens go in a token file, https only). A program's options are a user-typed contract passed to chela once and never stored, echoed, logged or listed back; the field says to use an env file (`--env-file`) for passwords or keys. Tests use credential sentinels (argv, IPC, logs, list rows, console).
- **Native approval + ACL split.** `connectors` (list, begin, pick, release, forget, disable, remove, add-web) and `connectors_exec` (add-program, test, enable) are separate permissions. Before any run of a program connector the Rust side shows a native dialog (program file name, option count and list) and runs only if allowed; denied -> `denied`, nothing runs. Tested with a fake approver.
- **Runner parity.** chela exe and an absolute CHELA_HOME come from the same resolver as task launch (`chela_bridge::wire::{resolve_chela, chela_home_absolute}`).
- **Picker.** Picks are scoped to an Add session, hold the file identity (dev:ino) taken at pick time and are re-checked before use; Clear, navigation and late results release/ignore the id. TODO: pass the identity to chela through a future flag (`CHELA_IDENTITY_FLAG`, now `None`); no unknown flag is sent to current chela.
- **Cleanup.** The probe is cancellable (process group SIGTERM, grace, SIGKILL) on timeout and app shutdown; stdout is drained in the same loop (no reader thread). Tests use a FIFO readiness handshake and assert the descendant exits.
- **Exit 3** -> `unconfirmed` ("may have been saved, couldn't be confirmed"); the list is refreshed before a retry.
- **UI.** Rows use `RowButton`, More options uses `Disclosure`; typed focus target with fallback; focus returns to a stable control after a confirm; mounted live regions for pending work; a busy list keeps its rows.

## Review round 2 (owner chose option A: scope cap)

- **Programs are add-only.** No app path makes chela start a program. Check, Enable and Disable are web-address only: the desktop looks the name up in `mcp list` first and refuses a Program row, and fails closed (no chela call) when the list cannot be read, is over its 200-row cap, or has no matching row. The details page of a Program connector shows a fixed explanation and the Terminal templates `chela mcp test|enable|disable <name>` (name already checked against chela's name rule). `connectors_exec` now covers only add-program.
- **Native approval of add-program** shows the full absolute executable path (resolved like chela's own lookup) and every option, whole, control characters spelled out. Too long for the dialog (3000 characters) -> `too_long` ("Too long to confirm"), never cut. Any dialog failure (including a panic) counts as "no".
- **One URL rule on both sides**, one shared table (`ui/src/bridge/connector-url-cases.json`) read by the Rust test and the UI test: parse with `url` / `URL`; no `?` `#`, no `@` in the authority (an `@` in the path is fine); http(s) with a host; token file needs a parsed https scheme; cap in UTF-8 bytes.
- **Shutdown** waits (3 s, bounded) until each running connector run has signalled and reaped its child group.
- **Picker sessions.** Forget carries its session; a stale Forget is a no-op; a chat document load (page-load Started) voids the session and every pick.
- **Exit 3.** Edits stay off until the list refresh completes; the notice says "refreshed" only if it was, else a fixed "couldn't refresh" line (the form then stays off until the page is opened again).
- **Declined / residual:** secrets typed into a program's options (chela stores them; the form warns and points to an env file); previously saved http+token entries (chela side); symlink-follow at pick time (closed by chela's file-identity flag once released; `CHELA_IDENTITY_FLAG` stays gated); a settings change between the list read and `mcp test` of a web entry.

## Final fixes (r3)

- Add-program resolves the command once to an absolute path; the dialog shows it and `chela mcp add --command` gets the same path (unresolvable -> invalid). Shutdown flag and active-run counter use SeqCst. U+FEFF in an address is refused on both sides (table case added). The "may have been saved" notice lives at the Connectors list so it survives the details page unmounting.
- Declined (residual): the concurrent replacement of an entry between the list check and `enable`/`test` of a web connector; another local process that can write chela's settings already has the person's privileges.
