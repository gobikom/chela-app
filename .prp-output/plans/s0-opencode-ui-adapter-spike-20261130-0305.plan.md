---
status: pending
revision: 10 (2026-11-30, spike-lite: นุด ก; rev 9 = D-relay redesign after PR #5 R2; rev 8 = B1 R1 re-plan, partial-failure invariant c″; rev 7 = S0-B re-cut into B1/B2/B3 after 1298-line fix; rev 6 = S0-B R1 fix contract, family c′; rev 5 = S0-B absorbs #3 + CI; rev 4 = S0-A R1 fix contract; rev 3 = stacked cut after dev-glm size escalation; rev 2 = auth + readiness)
runner: cargo (adapter) + bun (opencode app build, read-only checkout)
mode: full
issue: gobikom/chela#1178 (epic ON HOLD — this spike only, นุด GO 2026-11-30)
---

# Plan: chela-app spike S0 — opencode web UI over chela stream-json

> Plans are written by the orchestrator (psak) and peer-reviewed before implementation; implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.

## Summary

This is a throwaway learning spike. We serve opencode's own web UI (`anomalyco/opencode` `packages/app`, MIT, pinned at commit `10728d5a`, unmodified) and point it at a new local process, `spike/opencode-adapter/`, written in Rust with axum and tokio. The adapter does three things:

- It implements the smallest part of opencode's `/api/*` HTTP + SSE contract that the UI needs to boot, chat, show tool calls and ask for approval.
- It translates those calls to ONE child process: `chela --input-format stream-json --output-format stream-json --approval-channel`.
- It speaks chela's framed, HMAC-authenticated wire to that child.

The spike produces a findings doc, `spike/FINDINGS.md`, with three parts: what maps 1:1, what chela's wire lacks, and the UX lessons for the real React product UI. React stays the product stack. Nothing in this spike ships to users.

## Rev 3: stacked cut (supersedes the single-PR size line)

Measured WIP at 8112f7d+local, before the auth tests: production src is 840 lines (map 246, api 240, wire 103, auth 100, main 73, frame 59, sse 19), and the tests so far are 200. A single PR cannot fit, so the cap stays at **800 counted lines per PR**. The cap is not raised; the work is split into three stacked PRs.

**Cut invariant:** no PR may expose an HTTP route without the auth/Host/Origin middleware from Invariant (e)/(f). The listener, the auth layer and every `/api/*` route land in the SAME PR, so Invariants (a)–(g) hold at every merged head.

| PR | Branch (base) | Contents | Est. lines | Boundary tests |
|----|---------------|----------|-----------|----------------|
| S0-A chela side | `spike/s0-a` (main) | `Cargo.toml`, `src/lib.rs` (exposes frame, wire, map), `src/frame.rs`, `src/wire.rs` (spawn, auth_init, readiness probe), `src/map.rs` (pending map + chela→opencode event model, no HTTP), `tests/{frame,readiness,approval}.rs`. NO `main.rs` binary, NO listener, NO axum route | ~620 | B1–B11 (approval and readiness cases driven via the lib API with a fake child) |
| S0-B HTTP side | `spike/s0-b` (base `spike/s0-a`; retarget to main after A merges) | `src/{api,auth,sse}.rs`, `src/main.rs` (binary: readiness, then listener), `tests/{bind,auth}.rs` | ~600 | B12–B17 plus the bind test; AC4b |
| S0-C findings | `spike/s0-c` (base `spike/s0-b`; retarget to main after B merges) | `spike/FINDINGS.md`, `README.md`, screenshots of the UI run; docs only | ~0 counted | AC5–AC8 (UI run evidence) |

Rules:
- Each PR builds, tests and passes clippy on its own head. `cargo test` on S0-A has no network listener.
- Each PR gets its own review, capped at 2 rounds, and must merge before the next one is retargeted. One issue (#1) covers all three: S0-A and S0-B use `Refs #1`, S0-C uses `Closes #1`.
- If a PR still goes over 800 lines, move tests or helpers inside the stack. Do NOT raise the cap. If it still does not fit, ESCALATE.

Facts from the real wire (dev-glm, chela 1.49.1) that the PRs must apply:
- The child needs `--interactive` as well as the three stream-json/approval flags.
- It runs with the host `HOME` and a Codex model (the run that worked used `chatgpt-codex/gpt-6.2-sol`).
- The probe returns `input_ack rejected no_turn_running`, as B11 expects.

## Rev 4: S0-A R1 fix contract (PR #2, after the voided R1)

**R1 disposition (psak, 2026-11-30):** run `20261129T204345Z-b7cc9529` is VOID as merge evidence. The silent-failure pass failed, was re-run on a separate deadline, and its output was edited before posting, so the three comments do not record what the reviewers found. The round still COUNTS: S0-A has one round left (R2). Its findings are taken as real and are fixed in ONE commit before R2.

**Fix invariant:** (g′) readiness requires proof that chela verified our MAC. (c′) every chela event the mapper cannot handle becomes visible, and a malformed approval never leads to a silent wait or an approval of an action the user cannot see.

| # | Boundary case | Required behaviour | Test |
|---|---------------|--------------------|------|
| F1 | probe ack `accepted` | ready | existing |
| F2 | probe ack `rejected` + `no_turn_running` | ready (this is the real chela 1.49.1 reply) | existing |
| F3 | probe ack `rejected` + any other reason (`malformed`, `replay`, `stale_attach`, a bad-MAC variant, missing reason) | NOT ready; exit with the reason | `readiness_rejected_other_reason_fails` |
| F4 | `input_rejected` after ready | map to a visible failure event (`session.execution.failed` or a permission failure); never `_ => {}` | `input_rejected_is_visible` |
| F5 | `approval_request` missing `id` or `action_hash` | no pending entry; emit a visible error event. Nothing can be signed back, because there is no id or hash to echo | `malformed_approval_visible` |
| F6 | `approval_request` with id and hash but no displayable action | auto-`deny` with the exact id and hash echoed, plus a visible event; never offered to the user | `blind_approval_auto_denied` |
| F7 | unknown event `type` | a visible debug/unknown event or a counted log line; never silently dropped | `unknown_event_observable` |

Fix every other Medium the R1 passes raised in the same commit. Lows/Suggestions may stay. Re-verify the "readiness false positive" against chela's transport source and cite it in the commit body. Keep the counted size of S0-A at 800 lines or less.

**R2 rules:** full-diff, the three core passes, ONE run id, and each pass's output posted VERBATIM. Never edit, relocate or re-run a single pass inside a round. If a pass fails again, do not patch it up: post nothing for that round and ESCALATE. R2 with any Critical/Important, or a void R2, closes PR #2 and the scope is re-planned. There is no R3.

## Rev 5: S0-A outcome and additions to S0-B

S0-A (PR #2) reached the cap at R2 with 0 Critical and 1 Important. The Important was accepted into follow-up #3, so the merge goes to นุด: the repo has no CI and is not covered by merger. S0-B now also includes:
- **All of #3.**
  - Approval expiry: either drop the adapter's own clock and use chela's 600 s timeout outcome, or run the sweep from a tokio interval and push a signed deny.
  - `reply()` returns a typed result (Unknown / Expired / Gone / Ok).
  - Medium 1–5 from #3.
  - Add a test for each: `expired_approval_sends_signed_deny`, `read_error_surfaces`, `invalid_json_keeps_raw`, `broadcast_no_receiver_logged`, `auto_denial_ack_correlated`.
- **`.github/workflows/ci.yml`.** On `pull_request` and `push` to main, run fmt check, clippy `-D warnings` and `cargo test` in `spike/opencode-adapter`. Use `runs-on: ubuntu-latest`, pin actions by SHA and set `permissions: contents: read`. This puts later PRs on merger's DEFAULT arm, which requires CI. Per the Automation-Is-Live rule, record a successful run ID on the PR.
- The S0-B size estimate is now about 720 lines. The cap is still 800.

## Rev 6: S0-B R1 fix contract (PR #4, R1 run 20261129T213105Z-cbdafab3, 0C/3I)

All three Importants are one defect family, (c′): a chela event or failure that never becomes visible. Because they share a family and S0-B touches auth, this re-plan comes before the single R1 fix commit. The fix is one mechanism, not three patches.

**Invariant (c′, restated):** every chela event, input outcome or adapter fault reaches at least one channel a human sees, namely stderr at the default filter, whether or not a browser is attached. When a browser is attached, anything the user must act on also reaches the UI as an OpenCode-vocabulary event.
**Verified by:** tests that run at the DEFAULT filter (no forced level) and assert on captured stderr and on SSE output.

Mechanism:
1. **One choke point.** Add `surface(kind, msg, raw)` in `map.rs`. It always logs at `warn!`, or at `error!` for fatal events, with the message and `raw` truncated to 512 bytes. Then it broadcasts. Every current `chela.diagnostic` site and the no-receiver path go through it. The default filter becomes `info` (`EnvFilter::try_from_default_env().unwrap_or("info")`). Never log K, P or the Authorization header.
2. **UI vocabulary.** Read the pinned opencode checkout @10728d5a for its error event (expected `session.error`; cite file:line in the commit body). Map fatal and user-relevant diagnostics to it instead of the custom `chela.diagnostic`. If no such event exists, keep `chela.diagnostic` and say so in FINDINGS.
3. **Input correlation (I2).** Record prompt and interrupt frame ids beside `answered`. A `rejected` ack for one becomes `surface` plus the error event naming the input, and the history entry is marked failed or removed. Keep HTTP 200, since the ack is async; the visible outcome is the event.
4. **SSE lag (I3).** On `Lagged(n)`, `warn!` with `n` and end that client's stream so the browser reconnects and refetches `/permission` and `/message`. If the pinned UI does not refetch on reconnect, emit a resync event first; cite which one applies.
5. **Same-family Mediums, fixed in this commit:**
   - Child exit: log the status at `error!` and shut down `main` with a non-zero exit.
   - Keep the real `io::Error`, and keep timeout separate from EPIPE.
   - Expiry and purge emit `permission.replied` with `expired_denied` or `unconfirmed`.
   - A failed credential-file delete is logged; `NotFound` is ignored.
   - Lows stay in the review comments.
6. **Tests at the default filter:** `default_filter_logs_failure` (the probe: rejected prompt, non-JSON line, exit 3; expect non-empty stderr and a non-zero adapter exit), `rejected_prompt_surfaces`, `sse_lag_closes_stream`, and `expiry_emits_replied`. Replace `broadcast_no_receiver_logged` with the default-filter version.

**Size:** the PR is 798 counted lines now (Cargo.lock excluded). Pay for the fix by deleting the replaced per-site diagnostic code. If the head still measures more than 800, add a `## Size exception` section to the PR body with the measured number and "R1 fix of a cap-bounded PR". psak verifies the number; don't split the PR.

**R2 (last round):** full-diff, the three core passes, ONE run id, posted verbatim, no edits or re-runs of a single pass. A void pass means post nothing and ESCALATE. One clean round at the merge head is enough (review diet 2026-10-28). The "two clean rounds" text in the delegate-dev template is stale.
- R2 0C/0I: DELEGATE-DONE.
- R2 Important of a NEW family: report it. psak uses the accepted-Importants route, as on S0-A.
- R2 Critical, a (c′) Important again, or a void round: ESCALATE. psak closes the PR and re-scopes it.
There is no R3.

## Rev 7: S0-B re-cut into stacked PRs (PR #4 is closed at R1, unmerged)

The rev 6 fix commit a756638 grew PR #4 to 1298 counted lines (Cargo.lock excluded). The hard max is 800 and a size exception only covers a small overshoot. So PR #4 gets no R2; it is closed and its scope is re-cut into three stacked PRs. Each gets a fresh R1, cap 2, under rev 6's R2 rules. The code from a756638 is reused, not rewritten. Each PR must be kept lean: if a part runs over its target, delete code, don't move it.

| PR | Base | Contents | Target |
|----|------|----------|--------|
| S0-B1 | spike/s0-a | `map.rs` + `wire.rs`: the `surface()` choke point, the opencode error-event vocabulary, input correlation, expiry and purge events, and the #3 items that live in map/wire. Also `tests/approval.rs` and the FINDINGS note. No listener. | ≤ 450 |
| S0-B2 | B1 | `auth.rs` (Basic, Host and Origin checks, credential file with a logged delete) and `tests/auth.rs`, as a lib module with no routes. Also `Cargo.toml` deps and `.github/workflows/ci.yml`. | ≤ 450 |
| S0-B3 | B2 | `api.rs`, `sse.rs` (on Lagged, warn and close), `main.rs` (info default filter; child exit logs and exits non-zero), and `tests/bind.rs` + `tests/readiness.rs` + the default-filter tests. | ≤ 600 |

Cut invariant (unchanged): no HTTP route exists without the auth middleware. B1 and B2 add no routes; every route arrives in B3 already wrapped. Each PR body says "Refs #1". B3 also says "Closes #3".

Review rules: rev 6 applies to each PR (R2 last; a new-family Important takes the accepted route; a Critical, a repeat of family c′, or a void pass means ESCALATE). PR #4's R1 findings are inputs to every slice. The slice that holds the code must show each one fixed, or the review of that slice will find it again.

## Rev 8: B1 R1 re-plan (PR #5 at 9bb5b16, R1 0C/4I, family c′ second time)

This is the second round in a row with a c′ finding (PR #4 R1, then PR #5 R1). By the early re-route rule that means a re-plan, not another patch. The rev 6 mechanism stays. What is missing is its partial-failure arms: the new code loops over several items and reports success before the effect has happened.

**Invariant (c″):** every item in a batch reaches exactly one outcome, either sent or surfaced-failed, and no outcome is reported until its effect has happened. A failure on one item never drops or skips the other items.
**Verified by:** one boundary test per arm, listed below. Each uses a fake sender that fails on a chosen call.

| Arm | Code | Boundary test |
|-----|------|---------------|
| A1 expiry | `expire()` must not return early when `send_deny` returns Err. It keeps going: each remaining id is still denied, and each failed id is surfaced with its error. | `expire_partial_failure_all_ids_get_outcome`: 3 expired ids, send #2 fails. Expect ids 1 and 3 sent, id 2 surfaced, nothing silent. |
| A2 auto-deny queue | `flush_denials` must not use `mem::take` together with `?`. Drain one item at a time. If a send fails, surface that item and keep the unsent ones queued, or surface each of them. | `flush_denials_failure_keeps_or_surfaces_rest`: 3 queued, send #1 fails. Expect 0 dropped. |
| A3 ordering | Report "auto-denied" only AFTER the send returns Ok. | `auto_denied_reported_after_send`: a sender that fails. Expect no "auto-denied" event. |
| A4 correlation | `correlate_input` handles rejected, accepted and unknown ids. Also cover the bounded maps (they evict at capacity and surface the eviction). | `correlate_input_rejected_surfaces`, `correlation_bound_evicts_visibly` |
| A5 policy_block | Check the mapping against chela docs/DESIGN.md:230/460/501 on origin/main: `policy_block {policy_id, reason}` is a deny that blocks the action. It must map to a failed tool step that carries the reason. Cite the lines in the commit body. If the current mapping already does that, say so and add the test only. | `policy_block_maps_failed_with_reason` |

Size: B1 is 442 counted lines now. The fix may bring it to ≤ 520. That is still well under the hard max, and the extra lines are tests.

**Round accounting:** the unposted R1 counts as round 1 (it was run, and its result drives this re-plan). The R1 evidence must be put on the PR as a record comment: the summary file plus a sentence that it is not review evidence. A round that is not void is NEVER withheld. "Post nothing" applies to a void pass only. R2 is the last round: full-diff, the three core passes, one run id, posted verbatim whatever the result. Post it first, then signal. R2 0C/0I → DELEGATE-DONE. A new-family Important → the accepted route. A Critical, or c′/c″ a third time → ESCALATE (psak closes the PR and takes it back to design).

Threat-model addition: opencode's "Add server" dialog stores P in the browser's localStorage, so P is at rest in the browser profile. That is the same-uid exposure we already accept as Not defended. Mitigations: run the UI in a private or throwaway browser profile, never export storage, and remember P is per run (a restart invalidates it). Record this in FINDINGS as a product UI requirement: the React UI must hold the credential in memory or in an OS keychain, never in localStorage.


## Rev 9: back to design (PR #5 closed at R2, 0C/15I, family c′/c″ a third time)

R2 run 20261129T222013Z-f733db8d found 15 Importants. Almost all are the same root cause:
- the adapter reports outcomes when it writes to the pipe, not when chela acks them;
- it runs its own clock and batch (expiry, auto-deny queue) alongside chela's;
- one `error` path is treated as terminal for everything.
Patching each arm produced new arms. Three rounds of the same family means the design is wrong, not the code.

**Design decision, D-relay:** the adapter is a stateless, ack-driven relay. It owns no clock and keeps no queue.
1. **chela owns time.** Remove the adapter-side expiry, the sweep and the auto-deny queue entirely. chela's 600 s timeout (DESIGN.md:445) is the only expiry, and it arrives as a deny with reason `timeout`, which the adapter just relays. This closes #3's expiry item *by design*: the accepted Important on S0-A asked for a signed deny on expiry, and chela already supplies one.
2. **Outcomes come only from acks.** Every frame the adapter sends carries an id and is held in one map, `inflight: id → (kind, session, request?)`. Its UI event (`permission.replied`, a prompt failure, interrupt done) is emitted only when chela's `input_ack` or a terminal event for that id arrives. A pipe write error is the single case where the adapter emits on its own: one visible failure for that id, then the entry is removed. There is no batch, so there are no partial batches.
3. **Errors are scoped.** A request-level failure (a rejected or unknown ack) touches only its own request. It never ends a running turn and never disables Stop. Only `process_end` or a child exit is terminal for the session. Other `error` events are surfaced and the step continues.
4. **Redaction.** UI and logs show only `action_display`, `reason_display` and `hidden_parts`, never raw `action`, `edited_command` or `raw` bytes of an `approval_request`. Raw bytes of any malformed line are logged as length + sha256 + the first 64 bytes, never echoed to SSE.
5. **policy_block and tool failures** map to the pinned UI's failed-tool shape, with the reason in the field that UI reads. Cite opencode @10728d5a file:line.

Invariant (r): each frame id the adapter sends has at most one UI outcome, and that outcome is derived from chela's ack, chela's terminal event, or that frame's own write error. Nothing else produces it.
Verified by: a table test that drives each ack kind (accepted, rejected, unknown_request, none-then-process_end, write_error) through the relay and asserts exactly one outcome per id. Plus: a rejected prompt during a live turn leaves the turn running, and an approval_request with secrets in `action` never appears in captured stderr or SSE.

**Scope and size:** S0-B1 (new PR, from spike/s0-a) contains only the relay core in `map.rs` + `wire.rs` and its tests. The removed code (expiry, queue, batch) is what pays for the size. Target ≤450. PR #5's R1 and R2 findings are its input checklist. Each one is either fixed or "removed by D-relay", and the PR body says which.
B2 and B3 keep the rev 7 cut. Remember the spike's goal: whatever the relay cannot express because the chela wire lacks it (for example an ack that tells "delivered to the gate" apart from "ran") goes in FINDINGS as a kernel gap. Don't work around it in the adapter.

Review: fresh R1, cap 2. psak reads R1's findings before any fix. If a c-family Important repeats in R2, the spike stops at FINDINGS, and B1 is not merged.

## User Story

As PSak/นุด deciding chela-app's P2a web UI,
I want to drive a real, mature agent UI (opencode) against the real chela kernel,
so that we find the wire gaps and UX lessons before writing the React product, not after.

## Problem / Solution

- **Problem:** The mockup (artifact 1MdNcnW49b2XNqK7nC94xj) assumes events that chela may not emit. One known example: `message {text}` arrives whole, with no deltas. We do not know which gaps actually hurt UX until a real UI runs against the kernel.
- **Solution:** Write an adapter of about 600 lines. It makes chela look like an opencode server, so opencode's UI exercises the wire end to end, and records every point where the adapter has to fake, drop or synthesise data.

## Invariant

**Invariant:** The adapter never widens chela's authority and never invents an approval decision. Specifically:

- (a) It listens on 127.0.0.1 only.
- (b) Every `approval_answer` frame it signs echoes the exact `request_id` and `action_hash` of a pending `approval_request` it received from the child.
- (c) A permission reply it cannot map, or a reply for an unknown or expired request, results in NO allow frame (fail-closed). Either it sends no answer, or it sends `deny`.
- (d) The session key K never leaves process memory. It is not logged, not printed, not written to disk and not passed on argv.
- (e) Loopback binding is not authentication (rev 2, after dev-glm's escalation). Every `/api/*` request, including the SSE `/api/event` stream, must carry `Authorization: Basic base64("opencode:" + P)`. P is a random 32-byte, base64url password generated per adapter run. Any request without a valid P gets 401 and produces no chela frame and no state change. The comparison is constant-time. P is stored only in memory and in one file, `$XDG_RUNTIME_DIR/chela-s0/ui-password`, which has mode 0600 inside a 0700 dir and is deleted on exit. P is never logged, never printed and never put on argv.
- (f) Requests are accepted only when the `Host` header is `127.0.0.1:<port>` or `localhost:<port>` (DNS-rebinding guard). Anything else gets 421 and no frame.
- (g) The adapter is "ready" only after a wire-real authenticated round trip. Seeing `process_start` alone does not count (see B11).

**Verified by:**

- `tests/bind.rs` checks that the bound address is loopback and that a non-loopback config is refused.
- `tests/approval.rs`, one test per boundary case B1–B8 below.
- A grep test: `! grep -rn 'key' spike/opencode-adapter/src | grep -i 'println\|tracing::\|eprintln'` must return no hit that prints the key variable.
- A manual run: `ss -ltnp | grep <port>` shows `127.0.0.1:<port>` only.
- `tests/auth.rs` covers B12–B17 and `tests/readiness.rs` covers B11.
- A manual run: `curl -s -o /dev/null -w '%{http_code}' 127.0.0.1:4096/api/info` prints `401`, and `stat -c %a "$XDG_RUNTIME_DIR/chela-s0/ui-password"` prints `600`. Neither command prints P.

## Design Alternatives

### Boundary cases (task table)

| # | Boundary case | Expected |
|---|---|---|
| B1 | reply `once` for a pending request | `approval_answer decision=allow` with that `request_id` + `action_hash` |
| B2 | reply `always` | `decision=allow_session` |
| B3 | reply `reject` | `decision=deny` |
| B4 | reply with an unknown decision string | no allow; return HTTP 400; send `deny` |
| B5 | reply for an unknown `reqID` | HTTP 404; no frame sent |
| B6 | a second reply for the same request | HTTP 404 (it was removed from the pending map after the first reply); no second frame |
| B7 | the child already timed out (600 s) or the request was interrupted | the child's `input_ack` is `unknown_request`; the adapter emits `permission.replied` with an error and the UI shows denied |
| B8 | the child's `input_ack` for our answer is `rejected` (for example `no_human_channel`) | surface it as `session.execution.failed`-style error text; never retry it as an allow |
| B9 | bind config is `0.0.0.0` or `::` | the process refuses to start |
| B10 | the child exits mid-turn | SSE emits `session.execution.failed`; pending permissions are dropped (no answer can be sent) |
| B11 | readiness. chela has NO `auth_init` ack, and it emits `process_start` even on a startup failure (DESIGN.md ~427-431: `process_start`, then the cause, then `process_end startup_failed`). So after `auth_init`, the adapter sends a probe frame `interrupt {id:"probe-0",epoch:0,n:1}`. Ready = the authenticated `input_ack {input_id:"probe-0"}` arrives with ANY status (expected `rejected no_turn_running`), which proves both the key and the input loop. Not ready = `process_end` (any reason) or an aggregated `input_rejected` arrives first, or nothing arrives within 10 s | ready → serve /api/*. Not ready → exit non-zero with the observed cause (the `startup_failed` cause event, `input_rejected`, or `timeout`). The HTTP listener does not accept connections until the adapter is ready |
| B12 | `/api/*` request with no `Authorization` header | 401, no frame, nothing in the pending map changes |
| B13 | wrong password, or a username other than `opencode` | 401, no frame (constant-time compare) |
| B14 | correct auth but `Host: evil.example:4096` | 421, no frame |
| B15 | permission reply with valid auth but a cross-origin `Origin` (not the UI origin) | 403, no frame |
| B16 | `GET /api/event` without auth | 401, no stream opened |
| B17 | the password file already exists from a crashed run, or its dir is not 0700 and owned by us | the adapter regenerates P, atomically replaces the file with 0600, and refuses to start if it cannot ensure 0700 ownership |

### D1: Pending-map keyed by chela request id (adapter-owned id = chela id)

Invariant: the same as above.

| Boundary case | Handled how | Test |
|---|---|---|
| B1–B3 | `match decision { "once"=>Allow, "always"=>AllowSession, "reject"=>Deny }`; look up `pending.remove(reqID)` to get `action_hash` | `approval_maps_once/always/reject` |
| B4 | the `_ =>` arm sends Deny and returns 400 | `approval_unknown_decision_denies` |
| B5 | `remove` returns None, so 404 | `approval_unknown_id_404` |
| B6 | the entry was already removed, so 404 | `approval_double_reply_404` |
| B7/B8 | the ack watcher maps rejected acks to an SSE error | `approval_ack_rejected_surfaces` |
| B9 | `SocketAddr::ip().is_loopback()` is checked before bind | `bind_refuses_non_loopback` |
| B10 | child-exit task clears the map and emits failed | `child_exit_clears_pending` |
| B11 | probe `interrupt` plus waiting for its `input_ack`; `process_end`/`input_rejected`/10 s → exit | `readiness_probe_ack_ready`, `readiness_startup_failed_exits` (fake child prints process_start, cause, process_end startup_failed), `readiness_timeout_exits`, `readiness_input_rejected_exits` |
| B12–B16 | an axum middleware layer applied to every `/api/*` route (auth, then Host, then Origin for mutating routes) before any handler runs | `auth_missing_401`, `auth_wrong_401`, `host_mismatch_421`, `origin_mismatch_403`, `sse_requires_auth` |
| B17 | `create_dir` 0700 + `O_EXCL` temp file + rename; check owner and mode | `password_file_mode_0600`, `stale_password_file_replaced` |

Est. changed lines: ~720 (rev 2 adds the auth middleware and the readiness probe) · Files: Cargo.toml, src/{main,wire,frame,map,api,sse,auth}.rs, tests/{approval,bind,frame,auth,readiness}.rs, FINDINGS.md, README.md
Covers all boundary cases: yes
Channels trusted: the child's stdout (chela, same uid) and the UI's HTTP, but only when it is authenticated with the per-run Basic password P (rev 2). Loopback alone is NOT trusted. That makes 2.

### D2: Adapter mints its own permission ids and keeps an id→(chela id, hash) table

The same handling as D1, plus one translation table.

Est. changed lines: ~680 · Files: the same files plus src/ids.rs
Covers all boundary cases: yes
Channels trusted: 2 (the same)

SELECTED: D1. Step 3 decided (fewer lines; rules 1 and 2 tie).
REJECTED: D2. Step 3: it adds an id layer with no benefit. chela ids are already unique per process, and opencode treats a permission id as an opaque string.

## Metadata

| Field | Value |
|---|---|
| Type | NEW_CAPABILITY (spike) |
| Complexity | MEDIUM: one new crate; crosses a process boundary; no DB |
| Systems | gobikom/chela-app (new `spike/` dir), chela binary (read-only consumer, v1.49.1 on host), opencode checkout (read-only, untrusted) |
| Runner | `~/.cargo/bin/cargo` (cargo 1.98.1). `cargo` is not on PATH on goko, so use the full path or `source ~/.cargo/env` |
| Type Check | `cd spike/opencode-adapter && ~/.cargo/bin/cargo check` |
| Lint | `cd spike/opencode-adapter && ~/.cargo/bin/cargo clippy -- -D warnings` |
| Test | `cd spike/opencode-adapter && ~/.cargo/bin/cargo test` |
| Build | `cd spike/opencode-adapter && ~/.cargo/bin/cargo build --release` |
| UI build | in the opencode checkout copy: `bun install --frozen-lockfile && bun run --cwd packages/app build` (see Task 7 for isolation) |
| Tier | normal. No `.github/**`, no gate or policy files. chela-app has no CI; the documented tests (above) must pass at the head before the merger ping |
| Size | ~720 counted lines plus FINDINGS.md (docs), under 800. If the implementation goes over 800, stop and escalate to psak so the work can be stacked as PR-A (adapter + auth + readiness + tests) and PR-B (UI run + FINDINGS) |

## UX Design

```
BEFORE                                   AFTER (spike)
mockup only (static, sample data)        browser :3000 (opencode app, unmodified)
no real UI touches chela                      │  HTTP /api/* + SSE /api/event
                                              ▼
                                         opencode-adapter 127.0.0.1:4096
                                              │  stdin: auth_init, then HMAC frames
                                              │  stdout: seq-framed events
                                              ▼
                                         chela --input-format stream-json
                                               --output-format stream-json
                                               --approval-channel  (cwd = sandbox dir)
```

| Location | Before | After | User action | Impact |
|---|---|---|---|---|
| opencode session view | n/a | chela turns stream as text and tool cards | type a prompt | we see real chela output in a mature UI |
| permission dock | n/a | `approval_request` shows as an opencode permission | Allow once / Always / Reject | proves that approval round-trips |
| stop button | n/a | `/interrupt` sends a chela `interrupt` frame | click stop | measures interrupt latency |

## Mandatory Reading

| P | File | Why |
|---|---|---|
| P0 | chela `docs/DESIGN.md` @ origin/main, lines 228–236 (event schema) and 422–470 (P1a framing, P1b approval) | the wire contract |
| P0 | chela `crates/chela-transport/src/session_spool/input.rs` lines 1–60 and 215–245 | HMAC model and `canonical_json` (sorted keys, no whitespace, raw UTF-8). The signer must match it byte for byte |
| P0 | chela `input.rs` ~line 315–335 | frame kinds: `prompt`, `interrupt`, `end`, `attach_hello`, `approval_answer` |
| P0 | opencode `packages/app/e2e/utils/mock-server.ts` and `mock-api.ts:111-380` | the exact startup stub shapes the UI expects. Copy the shapes, not the code |
| P1 | opencode `packages/protocol/openapi.json` | schema for each route used |
| P1 | opencode `packages/client/src/solid/data.ts:838-1613` | which SSE event types the store actually handles (`session.status` is NOT handled) |
| P1 | opencode `packages/app/src/runtime/platform/web.ts:49-63` | server URL discovery (`VITE_OPENCODE_SERVER_HOST/PORT`, default 4096) |
| P2 | opencode `packages/app/e2e/utils/sse-transport.ts` | SSE framing: `data: <json>\n\n`, no `event:` line, `: heartbeat` every 15 s |

Research clone: `~/.task-state/psak/research/opencode` @ `10728d5a`. It is UNTRUSTED. Do not run its scripts there (see Task 7).

## Patterns to Mirror

- `SOURCE: codebase (chela input.rs:221-245)`. Port `canonical_json` exactly, with the same recursion: objects use sorted keys and `{k:v}` joined by `,`; arrays use `[..]`; any other value uses `serde_json::Value::to_string()`. Add a golden test against a frame produced by chela's own test vector (`input.rs:648 canonical_json_sorts_keys_and_strips_whitespace`).
- `SOURCE: codebase (chela input.rs:686-705)`. The signed frame shape is `{"type":"prompt","id":"m1","epoch":0,"n":1,"text":...}` plus `mac`. Here `n` increases monotonically from 1, `epoch` is 0, and `id` is unique per frame.
- `SOURCE: external (opencode mock-server.ts)`. Each startup stub returns the empty shape the mock returns, for example `{location, data: []}` for list routes and a bare array for `/api/project`.
- `SOURCE: convention (axum 0.8 / tokio)`. Use `Router::new().route(...)`; SSE via `axum::response::sse::{Sse, Event, KeepAlive}` with a 15 s keep-alive comment.

## Files to Change

| Action | Path | Notes |
|---|---|---|
| CREATE | `spike/opencode-adapter/Cargo.toml` | deps: axum 0.8, tokio (full), serde/serde_json, hmac 0.12 + sha2 0.10 (or hand-rolled over sha2 like chela), base64, rand, tokio-stream, tracing. Do NOT depend on chela crates (standing decision) |
| CREATE | `src/main.rs` | CLI: `--port` (default 4096), `--chela` (default `chela`), `--cwd` (sandbox dir, required), `--host` (default 127.0.0.1; must be loopback) |
| CREATE | `src/frame.rs` | `canonical_json`, `sign(K, frame)`, the `n` counter |
| CREATE | `src/wire.rs` | spawns the child, writes `auth_init`, reads stdout lines, routes events |
| CREATE | `src/map.rs` | maps chela events to opencode events (table below); holds the pending-permission map |
| CREATE | `src/api.rs` | HTTP routes plus startup stubs |
| CREATE | `src/sse.rs` | broadcast channel to `/api/event` |
| CREATE | `tests/{frame,approval,bind}.rs` | one test per boundary case |
| CREATE | `spike/README.md` | how to run (two terminals) |
| CREATE | `spike/FINDINGS.md` | the deliverable (template in Task 8) |

## Wire mapping (core of the spike)

| chela out → | opencode SSE |
|---|---|
| `process_start` (seq 0) | `server.connected` (sent on SSE connect) plus `/api/info.version` = `chela <version>` |
| `turn_start` / `task_start {model}` | `session.execution.started`, then `session.step.started {sessionID, assistantMessageID, agent:"chela", model}` |
| `thinking` | `session.reasoning.started/delta/ended` (one delta) |
| `message {text}` | `session.text.started`, ONE `session.text.delta {ordinal:0, delta:text}`, then `session.text.ended`. **Finding: no streaming deltas** |
| `tool_call {id,name,input}` | `session.tool.input.started {id,name}`, then `session.tool.called {id,input}` |
| `tool_result {id,output,is_error}` | `session.tool.success {id,content}` or `.failed {id,error}` |
| `approval_request {id,tool,action,action_hash,tier,rule,reason,action_display?,reason_display?}` | `permission.asked {id, sessionID, action: tool, resources:[action_display ?? action], metadata:{tier,rule,reason}}`; store `{id → action_hash}` |
| `policy_block {policy_id,reason}` | `session.tool.failed` with reason text |
| `turn_end {stop_reason,cost_usd,usage}` | `session.step.ended {finish:stop_reason, cost, tokens}`, then `session.execution.succeeded` |
| `error {code,fatal}` | `session.execution.failed` |
| `input_ack rejected` | log, plus an SSE error for approval acks (B7/B8) |
| `process_end` | `session.execution.failed` if it is mid-turn; mark the server as gone |

| opencode in → | chela frame |
|---|---|
| `POST /api/session/{id}/prompt {text}` | `prompt {id, epoch:0, n, text}`; reply 200 `{data: <Inbox.User shape from openapi>}` |
| `POST /api/session/{id}/interrupt` | `interrupt {id, epoch, n}` |
| `POST /api/session/{id}/permission/{reqID}/reply {decision}` | `approval_answer {request_id:reqID, action_hash, decision}`; once→allow, always→allow_session, reject→deny; anything else → deny + 400. Reply 204 |
| `GET /api/session/{id}/permission` | the list of pending entries |
| `GET /api/model`, `/api/model/default`, `/api/provider` | ONE static model from `task_start.model` (**finding: chela has no model list on the wire**) |
| `POST /api/session/{id}/model` | 501-style error plus a FINDINGS entry (no structured `/model` switch frame) |

Session model: exactly ONE session id (`ses_chela`) backed by the one child. `GET /api/session` returns that one session. A new session is out of scope.

## NOT Building

- Multi-session support, session persistence and history replay (messages are kept in memory only, for `GET .../message`).
- Login, OAuth, provider keys. chela uses whatever auth the host user already has.
- Tauri, packaging, mac/win. P0/P2 of #1178 are still ON HOLD.
- Any patch to opencode. If the UI needs a change to work, write it down as a finding and stop. Do not fork it.
- `user_shell`, `read_file`, `share`, plan mode, `edit` decision. Each gets a FINDINGS line, not code.
- CI for chela-app. That is a separate request once P2a is planned.

## Step-by-Step Tasks

1. **CREATE crate skeleton plus bind guard.**
   - IMPLEMENT: `main.rs` arg parsing; refuse a non-loopback `--host` (B9).
   - VALIDATE: `~/.cargo/bin/cargo test --test bind`
2. **CREATE `frame.rs`.**
   - IMPLEMENT: `canonical_json`, HMAC-SHA256 sign, base64 key. The key is generated from the OS RNG and kept in a struct whose `Debug` is redacted.
   - GOTCHA: non-ASCII must be raw UTF-8. `serde_json::to_string` on a `Value::String` already does that. Keep integers as integers.
   - VALIDATE: `~/.cargo/bin/cargo test --test frame`, using a golden vector computed by hand from chela's test.
3. **CREATE `wire.rs`.**
   - IMPLEMENT:
     - spawn chela with the 3 flags plus `--cwd <sandbox>`;
     - send the first line, `{"type":"auth_init","key":<b64>}`, within 10 s;
     - a reader task parses JSON lines and checks that `seq` 0 is `process_start`;
     - the readiness probe (B11): there is NO auth_init ack, and `process_start` alone is NOT readiness. Send a signed `interrupt` probe and wait for its `input_ack`. Treat `process_end` or `input_rejected` arriving first as failure, and fail after 10 s;
     - start the HTTP listener only once ready.
   - GOTCHA: `--approval-channel` needs `kernel.yama.ptrace_scope` ≥ 1 (it is 1 on goko; measured 2026-11-30).
   - VALIDATE: `~/.cargo/bin/cargo test` plus a manual run, `RUST_LOG=debug ./target/release/opencode-adapter --cwd /tmp/s0-sandbox`, which logs `process_start`.
4. **CREATE `map.rs`.**
   - IMPLEMENT: the mapping table above as a pure function `chela_event → Vec<OpencodeEvent>`; the pending map (D1).
   - VALIDATE: `~/.cargo/bin/cargo test --test approval` (B1–B8, B10)
5. **CREATE `api.rs` plus `sse.rs`.**
   - IMPLEMENT: core routes plus every startup stub listed in the mock (info, location, session/active, project, config, agent, command, skill, reference, integration, mcp, mcp/resource, plugin, vcs, experimental/flag, usage/limits, websearch/provider, experimental/job, permission/request, form, session/{id}/form, inbox, shell, session list, worktree, config/shell, experimental/automation); `/api/event` sends `data: <json>\n\n` with a 15 s heartbeat.
   - GOTCHA: a 401 must not include `WWW-Authenticate`. CORS allows only `http://localhost:3000` and `http://127.0.0.1:3000`, with `Authorization` an allowed header. Preflight `OPTIONS` is the only request allowed without auth, and it never reaches a handler.
   - IMPLEMENT `src/auth.rs` (rev 2):
     - generate P with the OS RNG;
     - write the password file per B17;
     - the middleware runs in this order: Basic auth (user `opencode`, constant-time compare; P comes from `opencode/packages/app/src/runtime/server/api.ts:5-6`, `btoa("opencode:"+password)`), then the Host check, then an Origin check on POST/PUT/DELETE.
   - HOW THE UI GETS P: at startup, log only the file path. The user copies P from the file into opencode's "Add server" dialog (password field, `dialog.server.add.password`). The UI then sends it on every request, SSE included, because the generated client uses fetch with `headers`.
   - VALIDATE: `curl -s 127.0.0.1:4096/api/info` and `curl -N 127.0.0.1:4096/api/event | head -2`
6. **Clippy plus tests clean.**
   - VALIDATE: `~/.cargo/bin/cargo clippy -- -D warnings && ~/.cargo/bin/cargo test`
7. **Build the opencode UI in isolation (untrusted code).**
   - Copy the checkout to a fresh dir: `git -C ~/.task-state/psak/research/opencode worktree add ~/.task-state/dev/s0-opencode 10728d5a` (or `git clone --no-hardlinks`).
   - Run `bun install --frozen-lockfile --ignore-scripts`, then `bun run --cwd packages/app dev` with `VITE_OPENCODE_SERVER_HOST=127.0.0.1 VITE_OPENCODE_SERVER_PORT=4096`.
   - If `--ignore-scripts` breaks the build, record it in FINDINGS and ask psak before allowing scripts.
   - Never run it as root. Never give it secrets in env.
   - VALIDATE: the browser at `http://127.0.0.1:3000` loads with no "server unreachable" banner.
8. **End-to-end run plus FINDINGS.md.**
   - Scenarios:
     - S1: plain prompt → text.
     - S2: a prompt that reads a file → tool card.
     - S3: a prompt that needs `bash` approval → permission dock → once, then always, then reject.
     - S4: stop mid-turn.
     - S5: kill the child → UI error.
   - Take a screenshot of each one into `spike/screens/`.
   - FINDINGS.md sections: (1) Maps 1:1, (2) Synthesised or faked (with code refs), (3) Missing in chela wire, as issue-ready bullets (model list, model_switched, streaming deltas, skill list, file-level events, session list), (4) opencode UI behaviours worth copying into React and ones to avoid, (5) latency notes (first token, interrupt).
   - VALIDATE: `test -s spike/FINDINGS.md && ls spike/screens/*.png | wc -l` ≥ 5.

## Testing Strategy

| Test | Covers |
|---|---|
| `frame::canonical_matches_chela_vector` | signer byte-equality |
| `frame::mac_roundtrip` | HMAC over the canonical form without `mac` |
| `approval::*` (8) | B1–B8 |
| `bind::refuses_non_loopback` | B9 |
| `wire::child_exit_clears_pending` | B10 (uses a fake child: a small script that prints scripted lines) |
| `wire::startup_timeout_exits` | B11 (the fake child never reads stdin) |

The fake child is a test-only binary or shell script under `tests/fixtures/`. It prints canned chela lines. The real chela is used only in Task 8.

## Docs Impact

`spike/README.md` (run steps) and `spike/FINDINGS.md` (the deliverable). No `packages/docs/` exists in chela-app, and the spike is not user-facing, so translations are N/A.

## Gate Compliance

Gate Compliance: N/A. I checked each of these and none applies:

- no product web pages (the opencode UI is a dev-only harness);
- no deployed `/api` routes (the adapter is localhost-only and never deployed);
- no schema or entities;
- no feature flags or billing;
- chela-app has no `/gate` rules file yet.

Post-ship: the spike is never deployed. The branch merges only to keep FINDINGS on main.

## Validation Commands

1. Static: `cd spike/opencode-adapter && ~/.cargo/bin/cargo check && ~/.cargo/bin/cargo clippy -- -D warnings`
2. Unit: `cd spike/opencode-adapter && ~/.cargo/bin/cargo test`
3. Full suite: same as 2 (single crate)
4. Database: N/A (no DB)
5. Browser: Task 8 scenarios S1–S5 with screenshots in `spike/screens/`
6. Manual: `ss -ltnp | grep 4096` shows only `127.0.0.1:4096`

## Acceptance Criteria

- [ ] AC1: the opencode UI boots against the adapter with no unreachable or error banner (screenshot).
- [ ] AC2: S1–S5 run end to end against the real chela 1.49.x (screenshots).
- [ ] AC3: approval once/always/reject produce allow/allow_session/deny frames that echo `request_id` + `action_hash` (tests plus a debug log line showing the decision only, never the key).
- [ ] AC4: all 17 boundary-case tests (B1–B17) pass; clippy is clean.
- [ ] AC4b: an unauthenticated `curl` to `/api/info`, `/api/event` and `.../permission/x/reply` returns 401. The password file is mode 600. The grep test finds no logging of P or K.
- [ ] AC5: it binds loopback only (B9 test plus `ss` output).
- [ ] AC6: FINDINGS.md has all 5 sections, and every "missing in wire" item is issue-ready (title plus one-line why).
- [ ] AC7: opencode source is unmodified (`git -C <opencode copy> status --short` is empty apart from `node_modules`/`dist`).
- [ ] AC8: unit tests cover ≥ 90% of `frame.rs` and `map.rs`, the logic files. Measure with `cargo llvm-cov` if it is installed; otherwise list the tested functions.

## Completion Checklist

- [ ] Level 1–2 commands green at head
- [ ] Level 5 screenshots committed
- [ ] Level 6 `ss` output pasted in the PR body
- [ ] PR from `spike/s0-opencode-adapter` to main; never push main
- [ ] `/prp-core:prp-review-agents <PR> --l2-comments`, run by the dev

## Risks and Mitigations

| Risk | L | I | Mitigation |
|---|---|---|---|
| The opencode UI needs routes beyond the mock list | M | M | log every 404 path in the adapter at warn; add the empty stub and record it in FINDINGS |
| The canonical JSON bytes differ from chela's, so every frame is dropped silently (no per-line ack) | M | H | golden test first (Task 2); watch for the aggregated `input_rejected` event |
| opencode build scripts run untrusted code | L | H | separate worktree, `--ignore-scripts`, no secrets in env |
| `bun` dev server binds 0.0.0.0 | M | M | pass `--host 127.0.0.1` to vite and check with `ss` |
| The spike grows into the product | M | M | NOT Building list; React stays the product stack (นุด 2026-11-30) |

## Threat model / Out of scope

- **Inputs and who controls them:** browser HTTP on loopback (the local user); chela stdout (the same-uid kernel the adapter spawned); opencode source (third party, untrusted, run only to build and serve the UI).
- **Defended:**
  - Another local process (any uid) calling the adapter's HTTP API to get an approval signed. Every route requires the per-run Basic password P (Invariant e). P lives in a 0600 file inside a 0700 dir under `$XDG_RUNTIME_DIR`, so other uids cannot read it.
  - Forging frames directly to chela: chela requires the HMAC key, and the adapter never exposes K.
  - Browser-based attacks: DNS rebinding (Host check, Invariant f) and cross-site POSTs (Origin check plus Basic auth, since a browser does not attach these credentials cross-origin unless the user saved them for that origin).
  - Remote access: blocked by the loopback bind.
  - Rev 2: loopback alone was not enough (dev-glm escalation 2026-11-30).
- **Not defended:** a malicious same-uid process. It can read the 0600 password file, or ptrace or read adapter memory. chela's own threat model already excludes it, and `ptrace_scope` ≥ 1 limits it. Browser-extension XSS on localhost is also out of scope.
- **Note:** `Channels trusted` = 2 (child stdout; HTTP authenticated with P, rev 2).

## Baseline

- chela-app main @ `3c37b7f` contains README.md only. There is no suite yet, so the baseline is 0 tests (0 pass / 0 fail).
- No existing symbols change, so there are no callers. The chela binary is consumed read-only: `chela 1.49.1` at `~/ops/bin/chela`.
- Host prerequisites were measured 2026-11-30: `kernel.yama.ptrace_scope` = 1; cargo 1.98.1 is at `~/.cargo/bin` (not on PATH); bun at `~/.bun/bin/bun`.

## Rev 10: spike-lite (นุด chose ก, 2026-11-30 ~11:00)

The spike's output is FINDINGS, not the adapter. From here on:
- B1 (PR #6), and B2+B3, are **draft PRs only**: no prp-review-agents rounds, no L2 marker, no merge. Rev 6/7/8 review rules no longer apply.
- B2 and B3 go in **one draft PR** (`spike/s0-b23`, base `spike/s0-b1r`), with the rev 7 contents of both. The ≤450/≤600 size targets were there for merging; this PR is not merged, so they do not apply. The cut invariant still holds: every route goes through the auth middleware.
- psak self-checks each draft once: cargo test and clippy `-D warnings`, secrets and redaction, the 127.0.0.1 bind (`tests/bind.rs`), and the invariant (r) table test. Then psak runs the opencode UI against chela live and writes FINDINGS.
- PR #6 self-check: PASS at b229d9c (gobikom/chela-app#6 issuecomment-7268763336).

## Confidence Score

8/10 (P:2 G:2 I:2 V:1 T:1). Validation depends on a manual browser run, and the fake-child test harness is new.