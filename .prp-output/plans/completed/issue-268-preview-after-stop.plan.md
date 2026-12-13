---
status: completed
runner: cargo + pnpm
mode: full (Design-first, --alternatives 2, --no-interact)
issue: gobikom/chela-app#268
base: main a6d8e3a
depends_on: "#214 / #267 preview (merged in main)"
---

# Plan: #268 Changed files: allow file preview after chela has ended

> GG (the orchestrator) wrote this plan for นุด's security sign-off. **Write no code before sign-off.**
> Implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.

## 1. Summary
When chela stops, the Changed files list stays on screen, but no file in it can be opened. Two layers cause this.

**Bridge**
- The legacy admission gate in `bridge/src/server.rs:488-492` (`retired_for_commands`) answers every command with `error agent_stopped`. That includes `preview`.
- The driver's preview arm in `bridge/src/lifecycle.rs:894-901` refuses after the stop too (`claim_command().filter(|_| !stopped)`).
- The managed (desktop) task socket closes with code 4001 right after `agent_stopped` (`server.rs:526`, `:560-571`, `wait_for_end` `:249-286`). Nothing is left to carry a preview.

**UI**
- `usePreviewOpener` (`ui/src/layout/TaskStatus.tsx:66-69`) refuses on the client side with the UI-only code `agent_stopped`.
- `ended()` (`ui/src/bridge/store.ts:221-227`) turns a loading preview into `agent_stopped`.
- The managed client drains on `agent_stopped` (`ui/src/bridge/client.ts:180`).
- `ManagedDeck` drains the socket on phase `stopped` and passes `client={null}` to the reporter (`ui/src/layout/ManagedDeck.tsx:89-104,113`).

This plan admits **only** the read-only `Preview` command after chela stops, on the socket that is already open. It keeps that socket open until the **task closes**. Every command that writes to chela or starts work is still refused. All #214/#267 rules stay unchanged.

## 2. User Story
As a chela-app user whose chela run has ended (it finished, crashed or exited),
I want to open the files in the Changed files list,
so that I can check the result before I close the task.

## 3. Problem / Solution
- **Problem:** after the stop, a click on a listed file shows "Previews aren't available after chela stops.", even though the list, the launch pin and the driver all still exist until the task is closed.
- **Solution:**
  - Split admission into two gates. The **command gate** stays unchanged (refuse after the stop). A new, narrower **preview gate** refuses only once the task is closing.
  - The driver serves `Preview` after the stop through the existing `preview_request`. The membership, secret, pin, cap, slot, wait and id-echo rules are all unchanged.
  - The managed socket stays open in a post-stop read-only state until the task closes. The desktop's "tail delivered" signal (`managed_active`) is raised after the terminal `agent_stopped` frame is flushed, not when the socket ends.
  - The UI stops refusing previews itself after the stop, keeps the socket open, and removes the `agent_stopped` preview copy.

### What "task closes" means in current code (verified)
| Mode | Task close = | Code |
|---|---|---|
| Desktop (managed) | `TaskCommand::Close`. It runs `life.close_task`, then `request_task_stop` (which calls `TaskDriver::request_child_stop`, setting `managed_stopping` and stopping the child), then `finish_task`, `TaskDriver::stop_until`, `request_stop` (`Driver::request_stop` → `Handle::abort`, which sets `closing=true` and aborts the supervisor task), then `routes.withdraw`, and finally drops the `Handle`. Quit also closes every task: `Managed::close_listener` → `Routes::close` (`listener closed`). | `desktop/src-tauri/src/run.rs:591-600,682-692,985-989`; `bridge/src/app.rs:168-198,290-312`; `lifecycle.rs:266-279` |
| Single-task bridge (legacy `/ws`) | `Running::stop` / `shutdown` / drop: `Driver::request_stop` → `Handle::abort` (`closing=true`). | `app.rs:427-480` |

A **natural exit is not a task close.** After a natural exit the desktop keeps the `TaskDriver` in `Phase::Running` (shown as `Stopped`: `desktop/src-tauri/src/life.rs:342-379`) until Close. The driver loop does **not** end when chela stops. It ends only when `commands.recv()` returns `None` (`lifecycle.rs:890`), which happens once the supervisor is aborted on close. So the driver, the `Shared.preview: Source { pin: Arc<Pin> }` and the ChangeSet `watch::Sender` all live until close, and nothing new has to be kept alive.

**The pin is released exactly once.** `Pin` sits behind `Arc`, and its owned fd closes on the last drop. On close, the supervisor and driver futures (which own `Shared`) are dropped. An in-flight read thread holds its own `Arc<Pin>` clone and releases it when the read ends. That is the existing #214 behaviour (`preview.rs:425-447`), and it is unchanged here.

### Does the ChangeSet stay frozen after the stop? (verified: not fully)
- File-tool rows come from `lines` events. That branch is disabled once `stopped` (`lifecycle.rs:769`), so these rows freeze.
- The `results` branch (`lifecycle.rs:877-886`) is **not** gated on `stopped`. A folder comparison started at the final `turn_end` can land after `process_end` and call `apply_snapshot` + `publish`. So the list can change **once more** after the stop. Only that final turn's comparison can land, because no new prompt is accepted, so no new baseline can start.
- Whether to keep this or to freeze the list at stop needs sign-off: **Decision D-2**. Preview safety does not depend on the choice, because membership is checked at request time **and** again at send time (`lifecycle.rs:500-513`).

## 4. Invariant
**Invariant:** from chela's stop until the task closes, the bridge admits exactly one command kind, `preview`. That command is served under every #214/#267 rule:
- listed in this task's current ChangeSet, both at request time and at send time;
- confined, handle-based read through the held launch pin (`openat` `O_NOFOLLOW` per component, post-read re-walk, identity checks);
- 64 KiB cap;
- per-task in-flight flag, 2 global slots, `READ_WAIT` 2 s;
- NFKC+casefold secret denylist on `rel` and on `<launch root>/<rel>`;
- the request id echoed;
- fixed-key logs only.

Every other command (`prompt`, `managed_prompt`, `interrupt`, `approval_reply`) is refused and writes nothing to chela's stdin:
- legacy route: `error agent_stopped`;
- managed route: dropped with no receipt, as today.

Once the task closes:
- no preview is served (an id-tied `error agent_stopped`, or the socket closes);
- the launch pin's fd is closed exactly once, by the last `Arc<Pin>` drop.

**Verified by:**
- `bridge/tests/preview.rs`:
  - `preview_after_chela_has_ended_reads_the_listed_file` (replaces `preview_after_chela_has_ended_gets_the_stop_error`)
  - `preview_after_chela_has_ended_still_refuses_unlisted_and_secret`
  - `writes_after_chela_has_ended_are_refused`
- `bridge/src/lifecycle.rs` tests:
  - the retirement test at `:1590-1640`, updated to cover the preview being served and each write being refused, with the pipe unchanged
  - `preview_after_close_is_refused_and_pin_released_once`
  - `preview_queued_before_stop_is_served_after_it`
- `bridge/src/server/task_routes.rs` tests:
  - `managed_socket_stays_open_after_natural_exit_for_preview_only`
  - `managed_socket_closes_4001_on_task_close_after_stop`
  - `legacy_admission_after_stop_forwards_only_preview`
- `bridge/src/app/shared_tests.rs::managed_natural_exit_delivers_the_ordered_tail_after_os_reap`, updated: the tail arrives, then `wait_after_natural_exit` resolves while the socket stays open, then a preview works, then `driver.stop()` closes the socket with 4001.
- The existing `lifecycle::tests::preview_logs_fixed_text_only` and the `preview.rs` scan test (`:1117`) stay green. Rule #21: no new log line carries a path, a name or content.
- UI: `store.test.ts`, `preview-opener.test.tsx`, `client.test.ts`, `ManagedDeck.test.tsx`, `Changes.test.tsx`, and an e2e smoke case for a preview after stop.

### Invariant coverage table
| Arm | Expected result | Test row | Mutation that turns it red |
|---|---|---|---|
| (a) preview served after the stop (legacy) | `preview{id,path,text}` | S1 | keep `retired_for_commands` ahead of `Preview` in `server.rs` |
| (b) preview served after the stop (managed) | the socket stays open; `preview` reply | S2, S14 | restore `final_event` close on `AgentStopped` |
| (c) queued before the stop, dispatched after | served, not `agent_stopped` | S3 | restore `.filter(\|_\| !stopped)` in the driver preview arm |
| (d) writes refused after the stop | legacy `error agent_stopped`; managed: no forward; pipe unchanged | S5 | let the new preview gate admit any `UiCommand` |
| (e) #214 rules unchanged after the stop | `not_listed` / `secret` / `too_large` / `unavailable` | S9-S13 | skip the membership check when `stopped` |
| (f) task close ends previews | id-tied `error agent_stopped`, or 4001 close; `Weak<Pin>` dead after the read ends | S8 | drop the `closing` check from the preview gate |
| (g) tail order (desktop) | `agent_stopped` is flushed before `wait_after_natural_exit` resolves | S14 | raise `managed_active=false` before the final frame is sent |
| (h) logs | fixed codes only | S16 | add a `path` field to a post-stop log |

## 5. Design Alternatives

### Boundary cases (shared by all designs)
| # | Boundary case | Required outcome |
|---|---|---|
| S1 | Preview after a natural exit, legacy `/ws` socket (single-task bridge, desktop initial alias) | served under the #214 rules, id echoed |
| S2 | Preview after a natural exit, managed `/task/{id}/ws` socket (desktop) | served; the socket must still exist |
| S3 | Preview admitted before the exit, dispatched by the driver after it (`lifecycle.rs:894-899`) | served (no longer `agent_stopped`) |
| S4 | Preview read in flight when chela exits | the reply is still delivered; the UI does not turn the loading state into a refusal at `agent_stopped` |
| S5 | `prompt` / `managed_prompt` / `interrupt` / `approval_reply` after the stop, including one queued before it | refused; nothing reaches chela's stdin; no `managed_prompt_queued` receipt |
| S6 | Bridge-made writes after the stop (auto-denials) | unreachable: they come only from the `lines` branch, which is disabled once `stopped` (`lifecycle.rs:769,866-882`). Unchanged; asserted by the pipe check in S5. |
| S7 | Repeated previews after the stop | the per-task flag gives `busy`; the 2 global slots (shared with live tasks) give `busy`; `READ_WAIT` gives `unavailable`; the UI keeps one request in flight. All unchanged. |
| S8 | Task close (Close, Quit, `Running::stop`) racing a queued or in-flight preview, and a preview after close | no content after `closing`; the queued preview gets an id-tied `error agent_stopped` or the socket closes (4001 on managed); the pin fd closes once, after the in-flight read thread ends |
| S9 | ChangeSet changes after the stop (a late final-turn comparison) | membership checked at request time and at send time (`not_listed` if evicted); see D-2 |
| S10 | Unlisted, `..` or absolute path after the stop | `not_listed`, path not echoed |
| S11 | Secret name, or secret launch root, after the stop | `secret` |
| S12 | Read-only task after the stop | `unavailable` (no pin) |
| S13 | Windows after the stop | `unavailable` (`Pin::of` is `None` off unix); no new Windows path |
| S14 | Desktop tail order: `wait_after_natural_exit` must still mean "the terminal tail reached the attached socket, or the drain deadline passed" | the `agent_stopped` frame is flushed, **then** `managed_active=false`; bounded by the existing `drain_deadline` |
| S15 | The managed socket drops after the stop (webview reload, error) | no re-attach (a new upgrade to a stopped generation is still 404, `shared_tests.rs:219-225`); the UI shows terminal; a preview click reads `unavailable` |
| S16 | Logs after the stop | fixed keys and counts only (Rule #21) |
| S17 | Id echo on every post-stop reply, including a refusal at close | the `id` is the request's own (`server.rs:580-597`, `lifecycle.rs:758-764`) |

### D1: Same socket, read-only after the stop (split admission gate)
**Invariant:** as §4.

| Boundary case | Handled how | Test |
|---|---|---|
| S1 | `server.rs` admission: for `UiCommand::Preview`, skip the `retired_for_commands()` arm. Use a new `ControlRoute::rejects_preview(&Controller)`: legacy is `is_closing() \|\| commands.is_closed()`; managed is `listener_closed \|\| closed_for_preview()`. | `preview_after_chela_has_ended_reads_the_listed_file` |
| S2 | Managed: (1) `final_event` no longer closes the socket. After the `AgentStopped` frame is flushed, call `slot.0.managed_active.send_replace(false)` and stay in the loop. (2) A frame on a managed route where `route.rejects(..)` is true is dropped **unless** it parses as `Preview` and `!route.rejects_preview(..)`. (3) Managed `wait_for_end` returns only on `is_closing() \|\| listener_closed \|\| managed_stopping` (task close); it stops returning on `stopped`, `terminal`, `child.stop_selected()` or the drain deadline. The internal causes (`ProcessEndDeadline`, `EventStreamEnded`, `DriverEnded`) set `stop_selected`, and they are not a task close. | `managed_socket_stays_open_after_natural_exit_for_preview_only` |
| S3 | `lifecycle.rs:894-901`: the preview arm no longer requires `claim_command()` or `!stopped`. It refuses (`fail_for("agent_stopped", id)`) only when `state.closing` is set (new `Shared.closing: Arc<AtomicBool>`, a clone of `Handle.closing`). | `preview_queued_before_stop_is_served_after_it` |
| S4 | The UI `ended()` stops clearing `previewOut` / `previewNext` and stops refusing a loading preview. The bridge already delivers it: the reply task holds `out` (`lifecycle.rs:497-514`). | `store.test.ts` "a preview in flight at agent_stopped still settles with its reply" |
| S5 | The command gate is unchanged for every non-`Preview` command. Legacy: `retired_for_commands` replies `agent_stopped`. Managed: `route.rejects` drops, with no receipt. Driver: `claim_command().filter(!stopped)` replies `agent_stopped`. | `writes_after_chela_has_ended_are_refused`; lifecycle retirement test (pipe = control only); `legacy_admission_after_stop_forwards_only_preview` (the fixture's `received` holds only the preview) |
| S6 | unchanged code path | covered by the S5 pipe assertion |
| S7 | same `preview::start` / `Held` / `Pending` | the existing `preview_busy_when_in_flight` stays; new `repeated_previews_after_stop_are_rate_limited` (stall hook, event-based) |
| S8 | `closing` is checked in the preview gate (server) and in the driver arm; `Handle::abort` aborts the supervisor, so `commands.is_closed()` becomes true and the server answers `error_json_for("agent_stopped", tie)`. Managed: `wait_for_end` sees `closing` / `managed_stopping` and sends a 4001 close (`server.rs:383-388`). | `preview_after_close_is_refused_and_pin_released_once` (a test-only `Weak<Pin>` from `Shared`, upgraded after the stalled read is released and the driver join resolves: `None`); `managed_socket_closes_4001_on_task_close_after_stop` |
| S9 | unchanged double membership check; D-2 decides the `results` branch | `preview_after_chela_has_ended_still_refuses_unlisted_and_secret`, plus (if D-2=B) `late_comparison_after_stop_is_ignored` |
| S10-S13 | unchanged `preview_request` / `Source` / `preview_pin` | `..._still_refuses_unlisted_and_secret`; `preview_read_only_unavailable_after_stop`; Windows: `cfg(not(unix))` `read` returns `Unavailable` (`preview.rs:329-332`); a unit test that `preview_pin` is `None` off unix |
| S14 | `managed_active=false` only after `socket.send(<agent_stopped>)` returns `Ok`; `wait_for_managed_output` keeps its deadline (`server.rs:110-123`) | updated `managed_natural_exit_delivers_the_ordered_tail_after_os_reap` |
| S15 | the upgrade gate is unchanged (`managed_closed` → 404); the UI `onclose` after the stop sets `terminal` (no reconnect) | `client.test.ts` "after agent_stopped the managed socket stays open; a later close is terminal, no redial"; `ManagedDeck.test.tsx` |
| S16 | no new `tracing` calls carry fields other than the fixed codes | `preview_logs_fixed_text_only`; scan test |
| S17 | the existing `tie` / `fail_for` | assertions inside every S-test |

- **Est. changed lines:** ~720 counted (bridge code ~170, bridge tests ~290, UI code ~70, UI tests and e2e ~170, README ~20).
- **Files:**
  - `bridge/src/server.rs`
  - `bridge/src/lifecycle.rs`
  - `bridge/src/app.rs` (doc comment of `wait_after_natural_exit` only)
  - `bridge/src/server/task_routes.rs` (tests)
  - `bridge/src/app/shared_tests.rs`
  - `bridge/tests/preview.rs`
  - `ui/src/bridge/client.ts`
  - `ui/src/bridge/store.ts`
  - `ui/src/layout/TaskStatus.tsx`
  - `ui/src/layout/ManagedDeck.tsx`
  - `ui/src/i18n/en.json`
  - `ui/src/i18n/th.json`
  - UI tests (5)
  - `ui/e2e/fake-bridge.ts`
  - `ui/e2e/smoke.spec.ts`
  - `README.md`
- **Covers all boundary cases:** yes.
- **Channels trusted:** the existing authenticated task WS socket (Host + Origin + token, `auth.rs`); the bridge's own ChangeSet; the launch-pin fd. 3 channels, the same set as #214.

### D2: Close at stop as today; re-attach a read-only "post-stop" socket on demand
**Invariant:** as §4.

| Boundary case | Handled how | Test |
|---|---|---|
| S1 | as D1 (the legacy socket already stays open) | as D1 |
| S2 | the managed socket still closes at the stop. On the first preview click after the stop, the UI dials `/task/{id}/ws?mode=preview` (or sends a new subprotocol suffix). `upgrade_for` admits a stopped, not-closing generation in a new `ControlRoute::PostStop`, which serves `task_info` + `changed_files` + `preview` only. | `post_stop_upgrade_serves_preview_only`, `post_stop_upgrade_refused_after_close` |
| S3, S4 | as D1 for the driver; the UI must also queue a click across the redial | as D1, plus `preview_click_during_redial_is_sent_once` |
| S5 | the new route parses only `preview`; anything else is `bad_command` | `post_stop_route_rejects_writes` |
| S7-S13, S16, S17 | as D1 | as D1 |
| S8 | the post-stop route checks `closing` / withdrawal | as D1 |
| S14 | untouched: the existing close-at-tail drain contract stays as is | the existing test, unchanged |
| S15 | a natural re-attach (each click can redial) | `post_stop_redial_after_drop` |

- **Est. changed lines:** ~950 counted. That is over 800, so two PRs.
- **Files:** as D1 (except `shared_tests.rs`), plus `server/task_routes.rs` (new route and mode), `auth.rs` or the guard (mode parse), `ui/src/bridge/client.ts` (second, read-only client), and `ManagedDeck.tsx` (lazy redial state).
- **Covers all boundary cases:** yes.
- **Channels trusted:** the task WS socket; a **re-opened admission path for a reaped generation**, the one that `shared_tests.rs:219-225` deliberately pins to 404 today, with its mode selector taken from the URL query or the subprotocol; the ChangeSet; the pin fd. 4 channels.

### Selection record
- **SELECTED: D1**, decided at rule step 2. Both designs cover every boundary case (rule 1 tie). D1 trusts 3 channels; D2 trusts 4, because it reopens the reaped-generation upgrade path and adds a mode selector taken from the client.
- **REJECTED: D2.** It lost at step 2 (one more trusted channel: a post-stop upgrade path plus a client-chosen mode). It would also lose at step 3 (~950 vs ~720 lines) and at step 4 (more files).
- **Pattern check (rule 5 caveat):** D1 changes an existing pattern, the managed close-at-stop. It is not itself a vulnerability. Its purpose, "the desktop publishes Stopped only after the tail reached the socket", is kept by moving the signal to tail-flush (S14).

## 6. Metadata
- **Type:** ENHANCEMENT
- **Complexity:** HIGH (admission gate, socket lifecycle, desktop drain contract, UI state)
- **Systems:** bridge (Rust), UI (React); desktop shell untouched (it uses `wait_after_natural_exit` with the same signature)
- **Task count:** 7
- **Runner:**
  - **Bridge:** `cd bridge && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked`. Cargo lives in `~/.cargo/bin`; prepend it to `PATH` if needed.
  - **UI:** `cd ui && npx pnpm@10.34.3 install --frozen-lockfile && npx pnpm@10.34.3 lint && npx pnpm@10.34.3 typecheck && NODE_OPTIONS=--no-experimental-webstorage npx pnpm@10.34.3 test && npx pnpm@10.34.3 build && npx pnpm@10.34.3 e2e`
  - **Desktop (regression):** `cd desktop/src-tauri && cargo test --locked`
- **Tier:** gate. It changes the command admission gate and the socket lifetime of a security-relevant read path.

## 7. UX Design
```
BEFORE (chela has ended)                    AFTER (chela has ended, task not closed)
Changed files                               Changed files
  report.md   ← click                         report.md   ← click
  data.csv                                    data.csv
[Previews aren't available after            [Preview: report.md]
 chela stops.]                                # Summary ...  (plain text, as now)
Chat: input disabled, "agent stopped"       Chat: input disabled, "agent stopped" (unchanged)
                                            Close task → socket closes, the list goes with the task
```

| Location | Before | After | User action | Impact |
|---|---|---|---|---|
| Changed files row (stopped task) | click shows a fixed "not after stop" line | click loads the preview | click / Enter | the user can check results after the run |
| Preview pane, loading at the moment chela exits | turns into the `agent_stopped` copy | still shows the reply when it arrives | none | no lost answer |
| Chat input (stopped) | disabled | disabled (unchanged) | none | writes are still impossible |
| Socket lost after the stop (rare) | n/a | preview reads "Couldn't load a preview of this file. Try again later." (the existing `unavailable` copy) | none | honest failure, no reconnect |

**Copy:** remove `changes.preview.agent_stopped` (EN and TH). No new string is needed. A post-stop refusal reuses the existing keys (`unavailable`, `not_listed`, `secret`, …). See D-3.

## 8. Mandatory Reading
- **P0:**
  - `bridge/src/server.rs:41-123` (`Controller`, `managed_closed`, `retired_for_commands`, `wait_for_managed_output`)
  - `bridge/src/server.rs:236-286` (`ControlRoute`, `rejects`, `wait_for_end`)
  - `bridge/src/server.rs:367-571` (`control`, `serve_controller`, admission arm `:474-503`, `final_event` `:526,560-571`)
  - `bridge/src/lifecycle.rs:394-515` (`Shared`, `preview_pin`, `preview_request`)
  - `bridge/src/lifecycle.rs:690-976` (`drive`; preview arm `:892-901`; `results` branch `:877-886`)
  - `bridge/src/preview.rs:335-450` (`Held`, `Source`, `Pending`, `start`)
- **P1:**
  - `bridge/src/app.rs:160-224` (`TaskDriver`, `ManagedOutput::wait_after_natural_exit`)
  - `desktop/src-tauri/src/managed.rs:426-458` (`observe_terminal`)
  - `desktop/src-tauri/src/run.rs:591-600,682-692`
  - `desktop/src-tauri/src/life.rs:296-379`
- **P1 UI:**
  - `ui/src/bridge/client.ts:60-262`
  - `ui/src/bridge/store.ts:14-20,155-165,205-230,385-410`
  - `ui/src/layout/TaskStatus.tsx:57-112`
  - `ui/src/layout/ManagedDeck.tsx:75-140`
- **P2:**
  - `.prp-output/plans/issue-214-file-preview.plan.md` (threat model, B1-B16)
  - `bridge/tests/preview.rs:1-120,586-610`
  - `bridge/src/server/task_routes.rs:200-330` (fixture with `received`, `publish_natural_exit`)
  - `bridge/src/app/shared_tests.rs:153-260`
  - `bridge/src/lifecycle.rs:1540-1640`

## 9. Patterns to Mirror
- **Id-tied refusal:** SOURCE `bridge/src/server.rs:476-503`.
  ```rust
  let tie = match &command {
      UiCommand::Preview { id, .. } => Some(id.as_str()),
      _ => None,
  };
  ...
  Ok(_) if !route.managed()
      && !route.rejects(&slot.0)
      && slot.0.retired_for_commands() =>
      vec![error_json_for("agent_stopped", tie)],
  ```
  The new arm puts `matches!(command, UiCommand::Preview{..})` first and checks `route.rejects_preview(&slot.0)` instead.
- **Driver preview arm without a claim:** SOURCE `bridge/src/lifecycle.rs:892-901`.
  ```rust
  UiCommand::Preview { id, path } => {
      if exit.claim_command().filter(|_| !stopped).is_none() {
          fail_for("agent_stopped", id);
          continue;
      }
      preview_request(&state, &previewing, &out, id, path);
      continue;
  }
  ```
  After the change, the condition becomes `state.closing.load(Ordering::Relaxed)`.
- **Predicate helpers on `Controller`:** SOURCE `server.rs:82-97` (`managed_closed`, `retired_for_commands`). Add `closed_for_preview()` beside them, in the same style.
- **Event-based test waits:** SOURCE `bridge/tests/preview.rs:52-72` (`frame`, `frame_of` with a 20 s bound, no sleeps); `preview::stall_reads_of` (`preview.rs:465`); `Fixture::publish_natural_exit` (`task_routes.rs:213`).
- **Fixed-string log test:** SOURCE `lifecycle.rs:1379` (`preview_logs_fixed_text_only`) and `warnings::during` (`:983-1020`).
- **UI one-in-flight preview pump:** SOURCE `client.ts:113-123` (`pumpPreview`).

## 10. Files to Change
| File | Action | Insert at / why |
|---|---|---|
| `bridge/src/server.rs` | UPDATE | `Controller::closed_for_preview()` after `retired_for_commands` (`:97`). `ControlRoute::rejects_preview()` after `rejects` (`:248`). Managed `wait_for_end` (`:249-286`) ends on task close only. Admission arm (`:474-503`): a preview-first branch, and the managed reject-frame arm (`:470-471`) lets an admissible preview through. `final_event` (`:526,560-571`) flips `managed_active` instead of closing. |
| `bridge/src/lifecycle.rs` | UPDATE | `Shared.closing` (`:394-405`), filled in `spawn_with_preview_limits` (`:353-370`) from the same `closing` Arc. Preview arm (`:892-901`). Module doc I-L line (`:2`): "UI commands other than `preview` get `agent_stopped`". The `results` branch (`:877`) changes only if D-2=B. Tests at `:1590-1640` and new ones. |
| `bridge/src/app.rs` | UPDATE | doc of `wait_after_natural_exit` (`:210-217`): "resolves when the terminal tail was flushed to the attached managed socket, the socket ended, or the deadline passed" |
| `bridge/src/server/task_routes.rs` | UPDATE (tests) | managed post-stop read-only tests; legacy admission split test |
| `bridge/src/app/shared_tests.rs` | UPDATE | the tail-order test (`:153`) no longer expects a Close after the tail |
| `bridge/tests/preview.rs` | UPDATE | replace `:586-610`; add the post-stop rule tests and the writes-refused test |
| `ui/src/bridge/client.ts` | UPDATE | `:180`: on `agent_stopped` set `retired = true` (no redial) but **do not** `drain()`. `onclose` (`:222`) already makes a retired socket `terminal`. |
| `ui/src/bridge/store.ts` | UPDATE | remove `"agent_stopped"` from the preview refusal union (`:14-20,160`). `ended()` (`:221-227`) no longer touches the preview. An id-tied `error agent_stopped` (`:403`) goes through `settled()`, which gives `unavailable`. |
| `ui/src/layout/TaskStatus.tsx` | UPDATE | `usePreviewOpener` (`:66-69`): remove the `stopped` short-circuit; update the doc comment (`:58-60`) |
| `ui/src/layout/ManagedDeck.tsx` | UPDATE | `:89-91`: on `stopped`, keep `active.current` open (no drain). `:113`: give the reporter `client={ready \|\| task.phase === "stopped" ? client : null}`. Chat's `interactive` stays `ready && client !== null`. |
| `ui/src/i18n/en.json`, `th.json` | UPDATE | delete `changes.preview.agent_stopped` (`:55`) |
| `ui/src/layout/preview-opener.test.tsx`, `ui/src/bridge/store.test.ts`, `ui/src/layout/Changes.test.tsx`, `ui/src/bridge/client.test.ts`, `ui/src/layout/ManagedDeck.test.tsx` | UPDATE | flip the after-stop assertions; add the S4 / S15 cases |
| `ui/e2e/fake-bridge.ts`, `ui/e2e/smoke.spec.ts` | UPDATE | after `agent_stopped` (`smoke.spec.ts:376`) the fake bridge still answers `preview`; assert the text renders |
| `README.md` | UPDATE | Changed files: "Previews keep working after chela ends, until you close the task." |

## 11. Integration Points
- **WS frame path:** `serve_controller` → admission (`server.rs:474`) → `commands` mpsc → `drive` command arm (`lifecycle.rs:889`) → `preview_request` → `preview::start` (thread) → reply task → `out` broadcast → `events.recv()` in `serve_controller` → socket.
- **Close path:** `Handle::abort` (`lifecycle.rs:276-279`) sets `closing` and aborts `supervise`, which drops `drive`, `Shared`, the `Source` and one `Arc<Pin>`; `commands.is_closed()` turns true and the server's `Err(_)` arm answers `agent_stopped`. Managed: `TaskDriver::request_child_stop` sets `managed_stopping` → `wait_for_end` → 4001.
- **Desktop drain:** `observe_terminal` → `ManagedOutput::wait_after_natural_exit` → `Controller::wait_for_managed_output`, which waits for `managed_active=false` (now raised at tail flush) or `drain_deadline`.

## 12. NOT Building
- Re-attaching to a stopped task after its socket dropped, or after a webview reload (D2's path). The list itself is lost on reload today. That is a separate issue.
- Previews after the task is closed, or of closed tasks.
- Any change to #214 limits (cap, slots, wait, denylist, B1-B16).
- Restarting chela, or "continue" after stop (I-L stays: no auto-restart).
- Windows preview (the pin is unix-only).
- New copy strings (D-3 reuses the existing keys).

## 13. Step-by-Step Tasks
1. **UPDATE `bridge/src/lifecycle.rs`: the driver serves previews after the stop.**
   - **IMPLEMENT:**
     - Add `closing: Arc<AtomicBool>` to `Shared` and pass `closing.clone()` in `spawn_with_preview_limits`. The test constructors at `:1140,1514,1570` get `Arc::default()`.
     - The preview arm refuses only `if state.closing.load(Ordering::Relaxed)` (with `fail_for("agent_stopped", id)`).
     - Update the I-L module doc.
     - Do **not** touch the non-preview `claim_command().filter(!stopped)` gate.
   - **MIRROR:** `lifecycle.rs:892-901`.
   - **IMPORTS:** `std::sync::atomic::Ordering`, already imported at `:22-24`.
   - **GOTCHA:** `previewing` is per driver; keep it. Do not add a log line.
   - **TESTS:**
     - Update the retirement test (`:1590-1640`): give it `preview_state(dir, &["a.txt"], true)`, so the queued `Preview{q9}` after retirement answers `UiEvent::Preview{id:"q9", path:"a.txt", text:Some(..)}`.
     - Then send `Prompt`, `Interrupt {}` and `ApprovalReply` after retirement. Each answers `Error{agent_stopped, id:None}`, and `finish_pipe == b"pipe read\n"`.
     - Add `preview_queued_before_stop_is_served_after_it` (a reserved permit, then `publish(Terminal)`, then send).
     - Add `preview_after_close_is_refused_and_pin_released_once`: hold a `Weak` of the `Shared.preview.pin`, stall a read with `stall_reads_of`, set `closing`, send a preview, expect an id-tied `agent_stopped`. Drop the stall guard, await the driver join, then `weak.upgrade().is_none()`. Every wait is an event or a join, never a sleep.
   - **VALIDATE:** `cd bridge && cargo test --locked --lib lifecycle`
2. **UPDATE `bridge/src/server.rs`: split the admission gate (legacy).**
   - **IMPLEMENT:**
     - Add `Controller::closed_for_preview() = is_closing() || managed_stopping || commands.is_closed()`.
     - Add `ControlRoute::rejects_preview`.
     - In the admission `match permit`, for `UiCommand::Preview`:
       - `Ok(permit) if !route.rejects_preview(..)` → `permit.send`;
       - `Ok(_)` → `error_json_for("agent_stopped", tie)`;
       - `Err(_)` → the same.
     - Leave every non-preview arm byte-identical.
   - **GOTCHA:**
     - `wait_for_admission_end` (the managed permit select at `:483-486`) must use a preview variant, so that a stopped managed route does not `continue` a preview away.
     - Never let `rejects_preview` admit a `Prompt` / `ManagedPrompt` / `Interrupt` / `ApprovalReply`. Match on the parsed `UiCommand`, never on the raw text.
   - **VALIDATE:** `cd bridge && cargo test --locked --lib server`
3. **UPDATE `bridge/src/server.rs`: managed post-stop read-only socket.**
   - **IMPLEMENT:**
     - (a) Reject-frame arm `:470-471`: when `route.managed() && route.rejects(..)`, parse the frame. If it is a valid `Preview` and `!route.rejects_preview(..)`, fall through to admission; otherwise `vec![]`. Keep `ManagedPrompt` parse refusal silent.
     - (b) `wait_for_end` Managed: return on `is_closing() || listener_closed || managed_stopping`. Remove the `stop_selected()`, `stopped`, `terminal` and drain-deadline returns.
     - (c) `final_event`: after its frame is sent `Ok`, call `slot.0.managed_active.send_replace(false)` and continue the loop. Do not send 4001 and do not drain-read. Remove the `close_sent` close-handshake block. The fenced path in `control()` (`:383-388`) still sends 4001 on task close.
   - **GOTCHA:**
     - `Slot::drop` also sets `managed_active=false`. That is idempotent; keep it.
     - `has_live_controller` (health) still uses `managed_closed`, so a stopped task is not "live" (Quit logic unchanged).
     - The managed upgrade gate (`upgrade_for` → `route.rejects` → 404) stays unchanged.
   - **TESTS** (task_routes):
     - `managed_socket_stays_open_after_natural_exit_for_preview_only`: fixture, `publish_natural_exit`, push `AgentStopped`, assert the frame arrives and no Close. Send a prompt, a managed_prompt and a preview; `received` yields only the preview; no receipt frame.
     - `managed_socket_closes_4001_on_task_close_after_stop`: set `closing`, expect Close 4001.
     - `legacy_admission_after_stop_forwards_only_preview`.
   - **TESTS** (shared_tests): update the tail-order test. Collect the tail through `agent_stopped`. Then `finished` resolves (await it under a `LIMIT` bound, not a sleep). Then send a preview and await a `preview` / `error` frame with its id. Then `driver.stop()` and expect a Close.
   - **VALIDATE:** `cd bridge && cargo test --locked --lib task_routes && cargo test --locked --lib shared`
4. **UPDATE `bridge/tests/preview.rs`.**
   - Replace `preview_after_chela_has_ended_gets_the_stop_error` with `preview_after_chela_has_ended_reads_the_listed_file`: same rig, then `ask(&mut ws, "a.txt")` equals `{"type":"preview","id":..,"path":"a.txt","text":"x"}`.
   - Add `preview_after_chela_has_ended_still_refuses_unlisted_and_secret` (lists `a.txt`, `.env`; asks for `.env`, `b.txt` and `../a.txt`).
   - Add `writes_after_chela_has_ended_are_refused`: send `prompt`, `interrupt` and `approval_reply`; each gives `error agent_stopped` with no `id`; the `$REC` file holds only the first prompt line.
   - Add `preview_read_only_unavailable_after_stop`.
   - Update the module doc (line 1-5).
   - **VALIDATE:** `cd bridge && cargo test --locked --test preview`
5. **UPDATE the UI bridge layer** (`client.ts`, `store.ts`).
   - **client.ts:** on `agent_stopped` with `stopReconnectOnAgentStop`, set `retired = true; clearTimeout(timer); clearTimeout(stable)` without the drain timer. A later close becomes `terminal`. `drain()` stays for an explicit retire.
   - **store.ts:** remove `"agent_stopped"` from `PreviewState.code` and `previewFailed`. `ended()` returns `{}` for the preview fields. Make it a no-op, or delete it and its 3 call sites.
   - **TESTS:**
     - `store.test.ts:650-662` flips: a loading preview survives `agent_stopped`, and its reply settles it. An id-tied `error agent_stopped` gives `unavailable`.
     - `client.test.ts:121` area: the socket stays open after `agent_stopped`; `onclose` makes it `terminal` with no redial.
   - **VALIDATE:** `cd ui && NODE_OPTIONS=--no-experimental-webstorage npx pnpm@10.34.3 test src/bridge && npx pnpm@10.34.3 typecheck`
6. **UPDATE the UI layout** (`TaskStatus.tsx`, `ManagedDeck.tsx`, i18n).
   - Remove the `stopped` short-circuit in `usePreviewOpener`.
   - `ManagedDeck`: on `stopped`, keep the client; pass it to `TaskReporter` when the phase is `ready` or `stopped`.
   - Delete the i18n key.
   - **TESTS:**
     - `preview-opener.test.tsx:31-37`: after `agent_stopped` the opener **sends** `{type:"preview",id,path}`.
     - `Changes.test.tsx:344`: remove the `agent_stopped` row from the copy table.
     - `ManagedDeck.test.tsx` (`:425-540` area): after the stopped snapshot plus `agent_stopped`, a row click sends a preview on the same socket, and the textbox stays disabled.
   - **GOTCHA:** Chat must still get `interactive=false` after the stop. Assert that the textbox is disabled in the same test.
   - **VALIDATE:** `cd ui && npx pnpm@10.34.3 lint && npx pnpm@10.34.3 typecheck && NODE_OPTIONS=--no-experimental-webstorage npx pnpm@10.34.3 test`
7. **e2e, README, real-app QA.**
   - In `fake-bridge.ts`, keep answering `preview` after a pushed `agent_stopped`. The smoke test clicks a row after the stop and sees the text, with axe clean.
   - Add the README line.
   - **Real-app QA** (desktop dmg): chela writes `notes.md`, then exits (`/exit` or a crash fixture). Click `notes.md` and the content shows. `.env` stays hidden. Close the task and the tab disappears. With a second live task, previews in both stay bounded (`busy` under a flood).
   - **VALIDATE:** `cd ui && npx pnpm@10.34.3 build && npx pnpm@10.34.3 e2e`

## 14. Testing Strategy
| Test | Layer | Case |
|---|---|---|
| `preview_after_chela_has_ended_reads_the_listed_file` | integration (legacy WS) | S1, S17 |
| `managed_socket_stays_open_after_natural_exit_for_preview_only` | server unit (managed WS) | S2, S5 |
| `preview_queued_before_stop_is_served_after_it` | lifecycle unit | S3 |
| `store.test.ts` "in-flight preview survives agent_stopped" | UI unit | S4 |
| retirement test (updated), `writes_after_chela_has_ended_are_refused`, `legacy_admission_after_stop_forwards_only_preview` | lifecycle / integration / server | S5, S6 |
| `repeated_previews_after_stop_are_rate_limited` | lifecycle unit (stall hook) | S7 |
| `preview_after_close_is_refused_and_pin_released_once`, `managed_socket_closes_4001_on_task_close_after_stop` | lifecycle / server | S8 |
| `..._still_refuses_unlisted_and_secret` (+ `late_comparison_after_stop_is_ignored` if D-2=B) | integration | S9-S11 |
| `preview_read_only_unavailable_after_stop`; non-unix `preview_pin` unit | integration / unit | S12, S13 |
| `managed_natural_exit_delivers_the_ordered_tail_after_os_reap` (updated) | app shared test | S14 |
| `client.test.ts`, `ManagedDeck.test.tsx` socket-drop cases | UI unit | S15 |
| `preview_logs_fixed_text_only`, scan test | lifecycle / preview | S16 |

- **Rule:** every wait is on an event (a frame, a watch change, a join, the release of a stall guard) with an upper bound used only as a failure guard. There are no wall-clock sleeps and no timing assertions. The existing `std::thread::sleep(25ms)` in `shared_tests.rs:204` belongs to the old polling fence. Remove it in the update, because the new wait is on `finished`.
- **Edge cases:**
  - a preview at the exact moment of `process_end` (S3/S4);
  - a preview after `write_failed` (an internal stop: still served, because it is not a close);
  - a preview after the reader died (`ReaderStopped`): still served;
  - an `events_lost` lag after the stop: the replay holds `changed_files` and a stop frame (legacy), and an in-flight preview is settled `unavailable`.
- **Perf:** unchanged (≤ 64 KiB reads, 2 slots). No benchmark is needed.

## 15. Docs Impact
`README.md`, Changed files section: add one sentence. Previews keep working after chela ends, until the task is closed; the limits are unchanged. There is no `packages/docs/` in this repo, so no translations are needed beyond the UI i18n key removal.

## 16. Gate Compliance
This is a user-facing behaviour change. It adds no new endpoint, WS command type, schema, flag or billing.
- **Smoke:** the real-app QA in Task 7, plus e2e.
- **Post-ship:** version bump batch (bridge minor), branch cleanup.
- **No feature flag.** Rollback is a revert of the PR. The old behaviour is fully restored, because no persisted state is involved.

## 17. Validation Commands
1. **Static:** `cd bridge && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings`; `cd ui && npx pnpm@10.34.3 lint && npx pnpm@10.34.3 typecheck`
2. **Unit:** `cd bridge && cargo test --locked --lib`; `cd ui && NODE_OPTIONS=--no-experimental-webstorage npx pnpm@10.34.3 test`
3. **Full suite:** `cd bridge && cargo test --locked`; `cd desktop/src-tauri && cargo test --locked`
4. **Database:** N/A, there is no database.
5. **Browser:** `cd ui && npx pnpm@10.34.3 build && npx pnpm@10.34.3 e2e`
6. **Manual:** `scripts/build-dmg.sh`, then the QA script in Task 7.

## 18. Confidence Score
8/10:
- Patterns: 2
- Gotchas: 2
- Integration: 1. The managed drain-contract change touches the desktop's Stopped publication; it is covered by S14, but the real-app check is needed.
- Validation: 2
- Testing: 1. Some managed tests need a careful flush order.

## 19. Acceptance Criteria
- Every S1-S17 test passes. The scan test and the fixed-log test pass.
- New and changed code in `server.rs` and `lifecycle.rs` is ≥ 90% covered by tests.
- `grep -rn "changes.preview.agent_stopped" ui/src` returns nothing.
- After the stop, no command other than `preview` reaches the driver's write path. Proven by the pipe and `received` assertions.
- Codex review and the security review report no Medium or higher. Real-app QA passes, with screenshots.

## 20. Completion Checklist
- [ ] Static
- [ ] Unit
- [ ] Full suite (bridge + desktop)
- [ ] Browser e2e
- [ ] Manual QA
- [ ] Reviews (codex + security)

## 21. Risks and Mitigations
| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| The admission split lets a write through | L | H | Match on the parsed enum; the non-preview arms stay byte-identical; S5 tests at the server, driver and integration levels |
| The managed socket never closes (a leak after the stop) | M | M | `wait_for_end` still ends on `closing` / `managed_stopping` / `listener_closed`; S8 test; Quit path unchanged |
| The desktop publishes Stopped earlier or later than before | M | L | The signal moves to tail flush, bounded by the same deadline; the shared test is updated; desktop `cargo test` |
| The pin is held longer (until close, not until stop) | certain | L | It was already held until close (`Shared` lives in the driver); there is no change in fd lifetime, only in use |
| Stopped tasks keep taking global slots from live tasks | L | L | Same 2-slot `busy` rule; one read per task |
| A list change after the stop exposes a newly listed file | L | L | Bridge-authored rows only, plus the double membership check (D-2) |

## 22. Technical Design
- **Wire:** unchanged. No new command, event or field. A post-stop `preview` gets the same `UiEvent::Preview` or an id-tied `error`.
- **Sequence (desktop, natural exit):**
  1. chela sends `process_end`; the driver emits `AgentStopped`.
  2. `serve_controller` sends the frame, then `managed_active=false`, and keeps the socket open.
  3. The desktop's `wait_after_natural_exit` resolves, `note_terminal` runs, and the snapshot shows `Stopped`.
  4. The user clicks a row: WS `preview`, then `rejects_preview` = false, then the driver, `preview_request`, a reply.
  5. The user presses Close: `request_child_stop` sets `managed_stopping`, `wait_for_end` returns, the socket gets a 4001 close, `Handle::abort` runs, and the driver and `Shared` drop. The pin fd closes after any in-flight read ends.
- **State gates:**
  - command gate = `retired_for_commands` (legacy) / `managed_closed` (managed) / `claim_command && !stopped` (driver): unchanged;
  - preview gate = `!closing && !commands.is_closed()` (legacy) / `+ !listener_closed && !managed_stopping` (managed) / `!closing` (driver).

## 23. Threat model / Out of scope
**Who controls which inputs**
- The agent (chela and its tools) controls the folder contents, names and timing. After the stop it can no longer act, but files it left behind (symlinks, FIFOs, swaps by a lingering child process) are still handled by the #214 descent.
- The UI controls the `preview` path and id. Both are untrusted and checked against the bridge's own ChangeSet and id rule.
- The token holder controls the socket. Auth is unchanged.

**Defended**
- Write commands slipping through the relaxed gate.
- Previews after task close.
- A pin or socket leak past close.
- Every #214 escape (B1-B16).
- Log leakage.
- A lost or misattributed reply (the id echo).

**Accepted residual: a grandchild process outlives chela and keeps changing the folder after the stop.** A preview still shows the file "as it is now" at a listed path, under NOFOLLOW confinement. This is the same as during a turn.

**Out of scope**
- Webview reload after the stop (the list itself is gone).
- Windows (no preview at all).
- A same-user process with ptrace access.
- Root mount tricks (bounded only by `READ_WAIT`).
- CI and self-hosted runners are in scope for the tests.

## 24. Baseline
- **Bridge, before any change** (main a6d8e3a, this worktree, 2026-12-14): `cd bridge && cargo test --locked` gives **519 passed, 0 failed, 0 ignored** across 16 test binaries.
- **UI:** `node_modules` is not installed in this worktree. Before Task 5, record `cd ui && npx pnpm@10.34.3 install --frozen-lockfile && NODE_OPTIONS=--no-experimental-webstorage npx pnpm@10.34.3 test` (the last known count, 1109, is stale and dates from before #214).
- **Changed symbols and callers** (`grep -rn`):
  - `retired_for_commands`: `server.rs:92,491`; tests `task_routes.rs:613`.
  - `managed_closed`: `server.rs:82,245`; `task_routes.rs:80`.
  - `wait_for_end`: `server.rs:249,383`.
  - `wait_for_managed_output`: `server.rs:110`, `app.rs:216`, `task_routes.rs:741`.
  - `Shared`: `lifecycle.rs:394`; test constructors at `:1140,1161-1180,1514,1570`.
  - Preview arm: `lifecycle.rs:892-901,938`.
  - UI `agent_stopped` preview code: `store.ts:14-20,160,225,403,408`; `TaskStatus.tsx:68`; `en.json:55`, `th.json:55`; tests `preview-opener.test.tsx:31-37`, `store.test.ts:650-662`, `Changes.test.tsx:344`.
  - `stopReconnectOnAgentStop`: `client.ts:46,63,155,180,222,262`; `ManagedDeck.tsx:97`.

## 25. PR stack
The estimate is ~720 counted lines, under 800, so one PR is acceptable. Optional split if the reviewers ask:

| PR | Scope | Est. lines | Depends on |
|---|---|---|---|
| 1 | Bridge: admission split, driver, managed post-stop socket, all bridge tests | ~460 | none |
| 2 | UI: client, store, opener, deck, i18n, UI tests, e2e, README | ~260 | PR 1 |

## Assumptions (`--no-interact`)
- "chela has ended" means any terminal stop the bridge observes (natural exit, crash, write_failed, reader death, process_end deadline) that is **not** a task close.
- The desktop shell needs no code change. `wait_after_natural_exit` keeps its name and its bounded behaviour.

## Decisions for นุด's sign-off (security-relevant)
Each decision lists the options, with ⭐ marking GG's pick.

**D-1. How long previews stay allowed after the stop**
- ⭐ **A: until the task closes** (Close / Quit / bridge stop).
- B: a fixed window, for example 10 min after the stop.
- C: only on the socket that was open at the stop, until it drops.

Why A: the pin and the driver already live until close, so there is no new exposure. B adds a timer and copy. A also means the socket stays open for as long as the task tab exists.

**D-2. Can the ChangeSet still change after the stop?**
- ⭐ **A: yes, only the final turn's in-flight folder comparison may land** (the current code). No new comparisons are possible.
- B: freeze at stop (gate the `results` branch on `!stopped`; +~10 lines and a test).

Why A: otherwise the files the last turn changed can be missing from the list. Safe either way: the rows are bridge-authored and checked twice.

**D-3. The `agent_stopped` preview copy**
- ⭐ **A: remove the key.** The rare post-close race maps to the existing `unavailable` copy.
- B: reword it to "This task is closed, so files can't be opened." / "งานนี้ปิดแล้ว จึงเปิดไฟล์ไม่ได้".

**D-4. The managed socket stays open after the stop, and the desktop's "tail delivered" signal moves from socket end to the flush of the `agent_stopped` frame**
- ⭐ **A: accept.** This is required for D1.
- B: choose D2 instead (re-attach on demand). That reopens the reaped-generation upgrade path that is pinned to 404 today.

**D-5. Write commands after the stop on the managed route**
- ⭐ **A: keep the silent drop** (as today, no receipt).
- B: reply `error agent_stopped` like the legacy route.

Why A: there is no UI path that sends them, and A changes nothing.

## Accepted residuals (review of PR #284)
- **(a) Evicted row under socket backpressure (codex 2).** A preview queued while its row was listed can still be delivered after the final folder comparison evicts the row, when the controller socket is under backpressure. This predates #268 and is a list-accuracy issue (owner's #264 rule). A follow-up issue is to be filed. #268 does not change it. Content is fenced at task close (reply task and socket write), not at eviction.
- **(b) One claimed write after retirement (codex 4).** One previously claimed write can still reach the pipe after retirement (the existing test `one_previously_claimed_write_can_reach_the_pipe_after_retirement`). The after-stop guarantee is at command dispatch (the driver's `claim_command`), not at pipe delivery.
- **(c) Frame already in `socket.send` at close (codex round 2).** A preview frame that is already inside `socket.send(..).await` when the close begins may still be flushed to the same authenticated socket that requested it (a listed, non-secret file). The close fence applies before the send.
- **(d) Driver panic (codex round 2).** On a driver panic, the managed socket may close (4001) before the DriverFailed notice is flushed. Panic-only; no data is exposed.
