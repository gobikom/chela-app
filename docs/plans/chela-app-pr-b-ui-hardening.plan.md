---
status: pending
runner: pnpm
mode: fast-track
---

# chela-app PR-B — UI hardening (#13 PR #15 Mediums + #17 README Mediums)

> Plans are written by the orchestrator (psak) and peer-reviewed before implementation; implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.

## Summary

Fix the four PR #15 Mediums from gobikom/chela-app#13 ("Also from PR #15") in `ui/`, bump vitest to ^4.1.12, and fix the two README Mediums from #17. The PR touches only `ui/` and `README.md`. It changes nothing in `bridge/`.

1. If a frame is malformed or unknown, the UI logs it, shows it to the user, and ends the running turn (marked incomplete). The UI is never left with `running=true`.
2. If `new WebSocket()` throws, the UI shows a visible "failed" state. The page is not left blank and the retry loop does not die silently.
3. If the handshake keeps being refused (bad or expired token), retries stop after a cap. The UI then shows "re-open the link" instead of looping "Connection lost" forever.
4. If `turn_started` arrives while a turn is running, the earlier turn ends and is marked incomplete.
5. The `diagnostic` event (`unhandled chela event "provider_usage"`, sent on every turn) is never shown as a user-facing error. A regression test covers this.

Base: `origin/main` f684a94a. Branch: `fix/ui-hardening-13` from `origin/main`. Implementer: devlead-glm via `/prp-core:prp-implement`.

## User Story

As a chela-app user, I want the chat to tell me when the connection or a reply goes wrong, so that I am never stuck on a spinner that never ends or a "Connection lost" message that loops forever.

## Invariant

Invariant: `running` is cleared only through `endTurn`, and every path that can lose a turn's end goes through `endTurn(s, false)`, so the earlier reply is marked incomplete. Those paths are a dropped or unreadable frame, a second `turn_started`, a socket that fails to open, and a capped reconnect.
Also: no `diagnostic` event ever sets `error` or adds a message.

Verified by: the store and client tests in Task 5. Each one starts with `running=true` and asserts that after the event `running===false`, that the last assistant message has `incomplete===true`, and that `lastEnd==="interrupted"`. For `diagnostic`, the test asserts that `error===null` and that the message count is unchanged.

Design alternatives: skipped. This is UI state handling. It is not gate, security, policy or parser work: `parseEvent` keeps its current accept/drop rule and only gains a report of what it dropped.

## Metadata

- Type: BUG_FIX. Complexity: LOW–MEDIUM. Systems: `ui/` (client, store, i18n) and `README.md`.
- Runner: pnpm (`ui/pnpm-lock.yaml`). Not a monorepo. Run every command from `ui/`.
- Type check: `pnpm run typecheck`. Lint: `pnpm run lint`. Test: `pnpm test` (`vitest run`). Build: `pnpm run build`.
- Tier: normal. Note: `package.json` and lockfile changes may be tiered as gate-integrity by effect, so add a `ci-change` label if merger asks. Label before the push that follows, never between the review and the merge (see the chela tui-matrix gotcha).
- Est. changed lines: ~280–340, lockfile excluded.

## Files to Change

| File | Action | Insert at / detail |
|---|---|---|
| `ui/src/bridge/store.ts` | UPDATE | `Connection` type at line 5 gains `"failed"`. In the `turn_started` case (lines 74-81), apply `endTurn(s, false)` first. Add the action `drop(reason)` next to `fail` (line 70). Keep the default case at line 97, with its comment updated to say that diagnostics are deliberately not rendered. |
| `ui/src/bridge/client.ts` | UPDATE | In `dial` (lines 33-51), wrap `open()` in try/catch. Add `MAX_ATTEMPTS` and a cap in `onclose`. In `onmessage` (lines 41-44), report a null parse result to `store().drop(...)`. |
| `ui/src/protocol.ts` | UPDATE (small) | No accept/drop change. Optionally export `describeDrop(raw)`, which returns `"malformed"` or `"unknown:<type>"` for logging. It is fine to keep this inline in client.ts instead. |
| `ui/src/i18n/en.json`, `ui/src/i18n/th.json` | UPDATE | Add `status.failed` and `error.bad_frame`. |
| `ui/src/bridge/store.test.ts`, `ui/src/bridge/client.test.ts`, `ui/src/bridge/turn-end.test.ts` | UPDATE | Add the tests listed in Task 5. |
| `ui/package.json` + `ui/pnpm-lock.yaml` | UPDATE | `"vitest": "^4.1.12"`. Regenerate the lockfile with `pnpm install`. |
| `README.md` | UPDATE | Line 10: the supported chela range. Lines 15-22: say that relative paths resolve from `bridge/`. |

## Integration Points

- `Chat.tsx:98` already renders `t(\`status.${connection}\`)` whenever `connection !== "open"`, so adding `"failed"` with an i18n key `status.failed` is enough. No Chat change is needed. `Chat.tsx:72` disables input for any non-open connection.
- `Chat.tsx:98` renders `error.<code>` with a fallback `error.unknown`. `error.bad_frame` needs only the i18n key.
- `App.tsx` calls `connect()` inside `useEffect`. That stays the same, because the throw is now caught inside `dial`.

## Tasks

### Task 1: store.ts — turn_started while running, `drop`, and the `failed` connection
- `export type Connection = "connecting" | "open" | "closed" | "failed";`
- In the `turn_started` case: `const ended = endTurn(s, false);`, then return `{ ...ended, running: true, turnStartedAt: now, lastEnd: null, error: null, messages: [...(ended.messages ?? s.messages), newAssistant] }`. The earlier reply is marked incomplete and the new empty assistant message is appended after it. Note: `lastEnd` is reset to null for the new turn, which is intended. Write the test against the *messages* (the earlier one has `incomplete: true`), not against `lastEnd`.
- Add to `State`: `/** A frame was unreadable: show it and end any running turn (its end may be the lost frame). */ drop: (reason: string) => void;` Implement it as `drop: (reason) => set((s) => ({ error: "bad_frame", ...endTurn(s, false) }))`. The reason is only for logging, which happens in the client.
- `setConnection` already calls `endTurn(s, false)` for any non-open state, so `"failed"` gets this for free.
- Update the comment at line 97 to: `// thinking, tools, approvals: PR-3. diagnostic: bridge-internal (e.g. unhandled chela event "provider_usage"), never shown to the user.`
- GOTCHA: `endTurn` returns `{}` when no turn is running, so spreading it is always safe.
- VALIDATE: `cd ui && pnpm run typecheck && pnpm test -- store`

### Task 2: client.ts — guard the socket constructor, report drops, cap retries
- Constant: `export const MAX_ATTEMPTS = 6;`. With backoff 500, 1000, 2000, 4000, 8000 and 8000 ms, that is about 23 s of failures before giving up.
- In `dial`:
  ```ts
  let current: WebSocket;
  try {
    current = open(target, [PROTOCOL + token]);
  } catch (err) {
    console.error("chela-app: could not open the connection", err);
    store().setConnection("failed");
    return;
  }
  ```
  A constructor throw (bad URL, SecurityError) is permanent, so it goes straight to `failed` with no retry.
- In `onmessage`: when `parseEvent` returns null for a string frame, run `console.warn("chela-app: dropped frame", describe(message.data))` and `store().drop(...)`. Non-string frames (binary) are handled the same way. Log the type name or "malformed" plus at most 200 characters. Never log the token. Frames never contain it.
- In `onclose`: `attempt` resets only in `onopen`, as it does today. Add `if (attempt >= MAX_ATTEMPTS) { store().setConnection("failed"); return; }` before scheduling the retry. A refused handshake (bad or expired token) never fires `onopen`, so it reaches the cap. A live connection that drops later retries again from attempt 0.
- `close()` stays the same.
- GOTCHA: browsers do not tell a refused handshake apart from a network failure (`onclose` code 1006 for both). The cap covers both. That is the accepted trade-off, and the status text tells the user what to do.
- VALIDATE: `cd ui && pnpm run typecheck && pnpm test -- client`

### Task 3: i18n
- en: `"status.failed": "Could not connect to chela. Re-open the link chela-app printed in the terminal."`, `"error.bad_frame": "An update from chela could not be read. The reply may be incomplete."`
- th: `"status.failed": "เชื่อมต่อ chela ไม่ได้ — เปิดลิงก์ที่ chela-app พิมพ์ไว้ใน terminal อีกครั้ง"`, `"error.bad_frame": "อ่านข้อมูลจาก chela ไม่ได้ คำตอบอาจไม่ครบ"`
- Keep the key sets identical. If a test checks that en and th have the same keys, it must still pass.
- VALIDATE: `cd ui && pnpm test`

### Task 4: vitest bump and README
- `ui/package.json`: `"vitest": "^4.1.12"`, then `pnpm install` to update `pnpm-lock.yaml`. If vitest 4 breaks the config (`vite.config.ts` test block, `environment`, or `vi.stubGlobal` behaviour), fix the config, not the tests. If any `@vitest/*` peer packages exist, bump them to match.
- README line 10: change "`chela` on your PATH" to "`chela` **>=1.49.1, <2.0.0** on your PATH (the bridge exits with `unsupported chela version` outside that range)".
- README after line 15: add "`cargo run` runs from `bridge/`, so relative `--cwd`/`--chela`/`--ui-dir` paths resolve from `bridge/`. Pass an absolute `--cwd`."
- VALIDATE: `cd ui && pnpm test && pnpm run build`

### Task 5: tests (Invariant + regression), mirroring the existing `FakeSocket` in `client.test.ts:5-21`
store.test.ts / turn-end.test.ts:
- `turn_started` while running: the earlier assistant message has `incomplete: true`, a new empty assistant message is appended, and `running===true`.
- `drop("malformed")` while running: `running===false`, the last assistant message has `incomplete===true`, `lastEnd==="interrupted"`, and `error==="bad_frame"`.
- `drop` while idle: `error==="bad_frame"` and the messages are unchanged.
- `setConnection("failed")` while running: the turn ends and is marked.
- Regression: `apply({type:"diagnostic", message:'unhandled chela event "provider_usage"'})` while running and while idle leaves `error===null`, the messages unchanged, and `running` unchanged.

client.test.ts:
- A `socket` option that throws: the connection is `"failed"`, no timer is scheduled (`vi.useFakeTimers()`, advance 60 s, and the factory was called once), and `console.error` was called (spy).
- Refused handshake: a socket whose constructor calls `onclose` asynchronously without ever calling `onopen`. After the timers advance, the factory was called `MAX_ATTEMPTS` times and the connection is `"failed"`.
- Drop-then-reconnect: open once (attempt resets), then close repeatedly. The retries continue up to the cap from zero.
- Malformed frame `"{not json"` and unknown type `{"type":"bogus"}` while running: `console.warn` was called, `running===false`, and `error==="bad_frame"`.

App.test.tsx (optional, if it is cheap): when the socket factory throws, the UI shows `status.failed` text, not a blank page.

VALIDATE: `cd ui && pnpm run typecheck && pnpm run lint && pnpm test && pnpm run build`

## NOT Building
- No bridge change. The bridge still sends the provider_usage `diagnostic` (that is PR-A), and #17's Lows are out of scope here.
- No rendering of thinking, tools or approvals (PR-3).
- No "Retry" button on `failed`. Re-opening the link is the documented recovery, because the token is single-launch.
- No telling a refused handshake apart from a network failure (the browser API cannot).

## Threat model / Out of scope
- Inputs: WS frames from the loopback bridge, which is the trusted process but may send unknown types after a chela upgrade, and the `#t=` token from the URL. No new channel is trusted.
- The logs must not include the token. Frame previews are capped at 200 characters.
- Not defended: a hostile bridge process. It is out of scope, because the user launched it locally.

## Baseline
- Before the change, on `origin/main` f684a94a: `cd ui && pnpm test`. The implementer records the pass count in the PR body before editing.
- Callers: `connect` is called from `App.tsx` and `client.test.ts`. `useStore.apply` is called from `client.ts:43` and the store and turn-end tests. `Connection` is read by `Chat.tsx:61,72,98`. `parseEvent` is used by `client.ts:42` and `protocol.test.ts`.

## Gate Compliance
N/A for the new_feature checklists, with these reasons:
- no new pages or nav entries;
- no API routes;
- the WS protocol is unchanged;
- no schema, entities, enums, flags or billing;
- docs impact is the README only, and it is covered in Task 4.

User-facing behaviour changes: the error and status text. **Vera QA** is required after merge (an add-on to chela-app#18): AC7 (a wrong or missing token) must now end in the `status.failed` text within about 25 s.

## Docs Impact
`README.md` gets the two #17 Mediums (Task 4). chela-app has no `packages/docs`.

## Validation Commands
1. Static: `cd ui && pnpm run typecheck && pnpm run lint`
2. Unit: `cd ui && pnpm test`
3. Full suite: `cd ui && pnpm test && pnpm run build`
4. Database: N/A (no DB)
5. Browser: Vera QA on chela-app#18 AC2/AC3/AC7 against the PR head
6. Manual: `cd bridge && ~/.cargo/bin/cargo run -- --model chatgpt-codex/gpt-6.2-sol --ui-dir ../ui/dist --cwd /abs/tmp/dir`, then open the URL without `#t=...` and with a wrong token. You should see the failed text, with no infinite loop.

## PR body must include
- `Fixes part of #13`
- `Refs #17`
- `Invariant:` + `Verified by:` lines (copied from above)
- `Plan: ~/.task-state/psak/plans/chela-app-pr-b-ui-hardening.plan.md`
- The fast-ship session note
- If R1 reports any Medium that is left unfixed: `Follow-up: <issue url>`, per merger-policy.

## Acceptance Criteria
- [ ] AC1: A malformed or unknown frame while running ends the turn marked incomplete and shows `error.bad_frame`. A console.warn is logged.
- [ ] AC2: A throwing WebSocket constructor gives `status.failed`, with no retry and no blank page.
- [ ] AC3: A refused handshake stops after `MAX_ATTEMPTS` with `status.failed`. A connection that has opened before retries again from zero after a drop.
- [ ] AC4: `turn_started` while running marks the earlier reply incomplete.
- [ ] AC5: A `diagnostic` event never sets `error` or adds a message (regression test).
- [ ] AC6: vitest ^4.1.12, with the full validation green.
- [ ] AC7: The README states the chela range and the relative-path note.
- [ ] Unit tests cover >= 90% of the new branches.

## Risks
- vitest 4 config breakage (medium likelihood, low impact): pin `^4.1.12` and fix the config per the vitest 4 migration notes.
- A cap that is too low gives false "failed" results on a slow bridge start (low likelihood): 6 attempts is about 23 s, and the bridge serves the UI it connects to, so it is already up.

## Confidence Score
8/10 (Patterns 2, Gotchas 2, Integration 2, Validation 1, Testing 1). The vitest 4 bump is the unknown.
