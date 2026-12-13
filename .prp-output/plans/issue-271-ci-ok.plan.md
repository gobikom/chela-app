---
status: pending
runner: pnpm (ui) / cargo (bridge) — this change is GitHub Actions YAML only
mode: fast-track
---

# Plan: always-reporting CI gate checks (`bridge-ok`, `ui-ok`) — chela-app#271

> Plans are written by the orchestrator (GG) and peer-reviewed before implementation. Implementers run `/prp-core:prp-implement <plan>`, not `prp-run-all`.

## Summary
`bridge.yml` and `ui.yml` currently filter pull requests with `paths:`. When a PR touches none of those paths, neither workflow starts, so no check is reported at all. A required status check would then stay "Expected" forever, and that is why `main` branch protection has no required checks today.

This plan moves path selection inside each workflow. Each workflow gets a final job that always reports:
- `bridge-ok` in `bridge.yml`;
- `ui-ok` in `ui.yml`.

After merge, GG makes exactly these two checks required.

## User Story
As the repo owner, I want `main` to require CI to pass before merge, so that a PR that breaks the bridge or the UI can't be merged by mistake now that the repo is public. Docs-only PRs must still be mergeable.

## Problem / Solution
- **Problem:** with `paths:` on the trigger, a non-matching PR reports no check at all. Requiring `test (ubuntu-latest)` or `ui` would block every docs-only PR. The name `test (ubuntu-latest)` is also ambiguous, because bridge and desktop share it.
- **Solution:** remove `paths:` from the `pull_request` trigger in `bridge.yml` and `ui.yml`.
  - The existing `changed` job also runs on `pull_request`. It computes whether the PR touched the workflow's watched paths and sets `run`.
  - The test job (`test` / `ui`) runs on a PR only when `run == 'true'`.
  - A new `<wf>-ok` job (`needs: [changed, <test job>]`, `if: always()`) reports success only when the result is consistent. Otherwise it fails.

## Invariant
`Invariant:` on every `pull_request` event (opened, synchronize, reopened, ready_for_review) for a non-draft PR, the checks `bridge-ok` and `ui-ok` are both reported. Each one is `success` **iff**:
- (a) its `changed` job concluded `success`, and
- (b) one of these holds:
  - its test job concluded `success`, or
  - `changed` output `run == 'false'` and the test job was `skipped`.

Every other combination is `failure`, including:
- `changed` failed or was cancelled;
- `run` is missing or has any other value;
- the test job failed, was cancelled, or was skipped while `run == 'true'`;
- the PR is a draft.

Path detection fails toward running the tests: any error means `run=true`.

`Verified by:` the boundary-case tests T1–T10 below, run on a throwaway PR branch. Their outcomes are pasted into the PR body. A local `actionlint` pass is also required.

### Invariant coverage
| Arm | Expected `<wf>-ok` | Test | Mutation that turns the row red |
|---|---|---|---|
| changed ok, run=true, test success | success | T2 | make the ok job ignore the test result |
| changed ok, run=false, test skipped | success | T1 | drop the `run=='false'` guard, so it fails or always passes |
| changed ok, run=true, test failure | failure | T3 | treat `failure` like `skipped` |
| changed ok, run=true, test skipped/cancelled | failure | T4 | accept `skipped` without checking `run` |
| changed failed/cancelled | failure | T5 | drop the `needs.changed.result` check |
| draft PR | failure | T6 | pass when the test job is skipped for a draft |
| detection error | run=true, so tests run | T7 | make the detection error path emit `run=false` |

## Design Alternatives
Boundary cases (the task table):

| # | Boundary case |
|---|---|
| B1 | Docs-only PR, for example `README.md` only |
| B2 | PR touching a watched path, for example `ui/src/x.ts` or `bridge/src/x.rs` |
| B3 | PR whose real test job fails |
| B4 | `changed` job fails or is cancelled |
| B5 | Path detection cannot compute a diff (missing base sha, git error) |
| B6 | Draft PR |
| B7 | Rename or delete of a watched file (old path watched, new path not) |
| B8 | Nightly `schedule` and `workflow_dispatch` keep today's semantics (tree-id gate) |
| B9 | Superseded run cancelled by concurrency |
| B10 | Fork PR: read-only token, no secrets |
| B11 | Desktop workflow stays disabled and unchanged |
| B12 | The workflow file itself changes, for example only `.github/workflows/ui.yml` |

### D1: separate `ci-ok.yml` that polls check runs
Invariant: as above, verbatim.

| Boundary case | Handled how | Test |
|---|---|---|
| B1–B3 | Repeats each workflow's path list to know which checks to expect, then polls `GET /commits/{sha}/check-runs` until they finish | T1–T3 |
| B4/B5 | Polling timeout counts as failure | T5, T7 |
| B6 | Fails on draft | T6 |
| B7 | Needs its own `--no-renames` diff | T8 |
| B8 | Untouched | T9 |
| B9 | Polling may read a cancelled superseded run and must pick the latest by id | T10 |
| B10 | Needs `checks: read`; fine on forks | T10 |
| B11 | Must exclude desktop `test (ubuntu-latest)`; name collision handled by filtering on the workflow name | — |
| B12 | Path list duplicated, so drift risk | T1 |

Est. changed lines: ~140 · Files: `.github/workflows/ci-ok.yml` (new) and edits to the two path lists.
Covers all boundary cases: yes, but B11/B12 depend on two path lists staying in sync.
Channels trusted: check-runs API (check names, conclusions), PR diff (git), GitHub event payload.

### D2: in-workflow detection plus per-workflow `-ok` aggregate (SELECTED)
Invariant: as above, verbatim.

| Boundary case | Handled how | Test |
|---|---|---|
| B1 | `changed` sets run=false, test skipped, `-ok` succeeds | T1 |
| B2 | run=true, test runs, `-ok` mirrors the test result | T2 |
| B3 | test failure makes `-ok` fail | T3 |
| B4 | `needs.changed.result != 'success'` makes `-ok` fail | T5 |
| B5 | Any git or variable error sets `run=true` (fail open toward testing) | T7 |
| B6 | Draft: test skipped by its existing draft guard, and `-ok` fails because the event is a draft | T6 |
| B7 | `git diff --name-only --no-renames base...head` lists both old and new paths | T8 |
| B8 | The schedule branch of `changed` stays byte-identical. `-ok` also runs on schedule and dispatch, which is harmless | T9 |
| B9 | Concurrency cancel: the old run's checks are cancelled and the new run reports | T10 |
| B10 | `permissions: contents: read` (plus `actions: read` already on `changed`); no secrets | review |
| B11 | `desktop.yml` not touched | `git diff --stat` |
| B12 | The watched list includes the workflow's own file, as today | T1 variant |

Est. changed lines: ~90 · Files: `.github/workflows/bridge.yml`, `.github/workflows/ui.yml`.
Covers all boundary cases: yes.
Channels trusted: PR diff (git objects of base/head sha from the event payload), GitHub event payload, `needs.*` results.

SELECTED: D2. Decided at rule step 2: it trusts fewer channels (no check-runs API, no name matching). It also wins on steps 3 and 4.
REJECTED: D1. Fails step 2: it must trust check-run names and conclusions from the API, and with the `test (ubuntu-latest)` collision a mis-filter is a fail-open. It also repeats both path lists (drift) and pays polling cost.

## Metadata
- Type: ENHANCEMENT (CI). Complexity: LOW–MEDIUM. Systems: GitHub Actions only. Task count: 4.
- Runner: n/a. Lint: `actionlint .github/workflows/bridge.yml .github/workflows/ui.yml`. Test: throwaway PRs (T1–T10). Build: n/a.
- Tier: gate. Reason: it changes `.github/**` CI gate behaviour, which will back required status checks.
- Mode: fast-track.

## Mandatory Reading
- P0: `.github/workflows/ui.yml`, lines 1–100: trigger, `changed` gate, `ui` job condition.
- P0: `.github/workflows/bridge.yml`, lines 1–110: the same shape; `test` is a matrix job.
- P1: `.github/workflows/desktop.yml`: **do not edit**. Disabled manually (`gh workflow list`: `disabled_manually`).

## Patterns to Mirror
- SOURCE: codebase `ui.yml:14-30`. The `changed` job shape (`outputs: run: ${{ steps.gate.outputs.run }}`, `permissions: contents: read, actions: read`, `timeout-minutes: 5`).
- SOURCE: codebase `ui.yml:47-50`. The fail-open style: on any doubt, `echo "run=true" >> "$GITHUB_OUTPUT"` with a stderr reason.
- SOURCE: codebase `ui.yml:87-93`. The test-job `if:` with `!cancelled()` and the draft guard. Keep it and add the PR `run` condition.

## Files to Change
| File | Action | Insert at |
|---|---|---|
| `.github/workflows/ui.yml` | UPDATE | line 5: delete the `paths:` line. `changed` job: replace `if: github.event_name == 'schedule'` with no job-level `if`, add a PR branch before the schedule logic, set checkout `if:` to always. `ui` job `if:`: add the PR `run` clause. Append a new `ui-ok` job at the end of `jobs:` |
| `.github/workflows/bridge.yml` | UPDATE | the same edits; new job `bridge-ok` |

## Step-by-Step Tasks
1. **UPDATE `ui.yml` trigger and `changed`.**
   - IMPLEMENT: remove the `paths:` line, and keep `types:` unchanged.
   - In `changed`: drop the job-level `if`, and make the checkout step unconditional with `fetch-depth: 0`.
   - In the `gate` script, add this before the existing `if [ "$EVENT" != "schedule" ]` block:
     ```bash
     if [ "$EVENT" = "pull_request" ]; then
       # Watched paths for this workflow (mirror of the former trigger filter). Keep in sync with the comment in the job header.
       base="$BASE_SHA"; head="$HEAD_SHA"
       if ! printf '%s' "$base" | grep -Eq '^[0-9a-f]{40}$' || ! printf '%s' "$head" | grep -Eq '^[0-9a-f]{40}$'; then
         echo "gate: invalid PR base/head sha; failing open (run=true)" >&2; echo "run=true" >> "$GITHUB_OUTPUT"; exit 0
       fi
       if ! files=$(git diff --name-only --no-renames "$base...$head" 2>/dev/null); then
         echo "gate: could not diff PR; failing open (run=true)" >&2; echo "run=true" >> "$GITHUB_OUTPUT"; exit 0
       fi
       run=false
       while IFS= read -r f; do
         case "$f" in
           ui/*|desktop/setup/*|.github/workflows/ui.yml) run=true; break ;;
         esac
       done <<< "$files"
       echo "run=$run" >> "$GITHUB_OUTPUT"; exit 0
     fi
     ```
   - Add `BASE_SHA: ${{ github.event.pull_request.base.sha }}` and `HEAD_SHA: ${{ github.event.pull_request.head.sha }}` to the step `env:`. Never interpolate them inline in `run:`.
   - GOTCHA: an empty diff (empty `files`) correctly gives `run=false`. Keep `workflow_dispatch` falling into the existing `run=true` branch (`EVENT != schedule`). The schedule logic below stays byte-identical.
   - GOTCHA: if `base...head` has no merge base (force-pushed base), `git diff` fails, which gives `run=true`. That is correct.
   - VALIDATE: `actionlint .github/workflows/ui.yml`
2. **UPDATE `ui.yml` `ui` job `if:`.** Replace the PR clause with:
   `(github.event_name == 'pull_request' && github.event.pull_request.draft == false && needs.changed.result == 'success' && needs.changed.outputs.run == 'true')`
   - GOTCHA: keep `!cancelled()` and the dispatch and schedule clauses unchanged.
   - VALIDATE: `actionlint .github/workflows/ui.yml`
3. **ADD the `ui-ok` job** at the end of `ui.yml`:
   ```yaml
   ui-ok:
     # Always-reporting aggregate for branch protection (#271). Required check name: ui-ok.
     needs: [changed, ui]
     if: ${{ always() }}
     runs-on: ubuntu-latest
     timeout-minutes: 5
     permissions:
       contents: read
     steps:
       - env:
           EVENT: ${{ github.event_name }}
           DRAFT: ${{ github.event.pull_request.draft }}
           CHANGED: ${{ needs.changed.result }}
           RUN: ${{ needs.changed.outputs.run }}
           TEST: ${{ needs.ui.result }}
         run: |
           echo "event=$EVENT draft=$DRAFT changed=$CHANGED run=$RUN test=$TEST"
           if [ "$EVENT" = "pull_request" ] && [ "$DRAFT" = "true" ]; then echo "draft PR: not tested" >&2; exit 1; fi
           if [ "$CHANGED" != "success" ]; then echo "path detection did not succeed" >&2; exit 1; fi
           if [ "$TEST" = "success" ]; then exit 0; fi
           if [ "$RUN" = "false" ] && [ "$TEST" = "skipped" ]; then exit 0; fi
           echo "needed job did not pass" >&2; exit 1
   ```
   - GOTCHA: on schedule, `run=false` plus a skipped test means success. That is the intended nightly skip.
   - GOTCHA: on dispatch, `run=true`, so the test must succeed.
   - VALIDATE: `actionlint .github/workflows/ui.yml`
4. **Mirror tasks 1–3 in `bridge.yml`.**
   - Watched case: `bridge/*|contract/*|ui/index.html|.github/workflows/bridge.yml`. The test job is `test` (matrix), so use `needs.test.result`; for a matrix this is the aggregate result. The new job is `bridge-ok`, with `needs: [changed, test]`.
   - The `gh run list --workflow bridge.yml` line stays as is.
   - VALIDATE: `actionlint .github/workflows/bridge.yml`, then `git diff --stat` shows only the two files.

## Testing Strategy (boundary tests, run on throwaway PRs from branches in this repo, never merged)
| Test | PR content | Expected |
|---|---|---|
| T1 | `README.md` only | `bridge-ok` ✅, `ui-ok` ✅; `test`/`ui` skipped |
| T2 | the feature PR itself (touches both workflow files) | `test` ✅, `ui` ✅, both `-ok` ✅ |
| T3 | `ui/src` change that breaks one unit test | `ui` ❌, then `ui-ok` ❌ |
| T4 | temporarily force the test `if:` false with run=true (throwaway commit) | `-ok` ❌ |
| T5 | temporarily `exit 1` in `changed` (throwaway commit) | `-ok` ❌ |
| T6 | open T1 as a draft | both `-ok` ❌ (draft) |
| T7 | temporarily set `BASE_SHA: x` (throwaway commit) | `run=true`, tests run |
| T8 | `git mv bridge/README-x docs/` (any rename out of a watched path) | `bridge-ok` runs tests |
| T9 | `workflow_dispatch` of `bridge.yml` on the branch | test runs, `bridge-ok` ✅ |
| T10 | push twice quickly on T1 | the old run is cancelled, the new run reports ✅ |

Paste the run URLs and outcomes into the PR body. Close every throwaway PR and delete its branch.

## Threat model / Out of scope
- Inputs: the PR author controls the PR diff and the head commit. A fork author has a read-only token and cannot change these workflows' behaviour except through the diff. `pull_request` runs the PR's own workflow file, so a malicious PR could edit `-ok` to always pass. Mitigations:
  - fork PR workflow approval is required (`all_external_contributors`);
  - the owner reviews every workflow diff;
  - GitHub's required-check model cannot defend this by itself, and accepting that is in line with the current repo policy.
- `pull_request_target` is not used. No secrets. No self-hosted runner.
- Out of scope: desktop CI (disabled), and setting branch protection itself (GG does it after merge with `gh api`).

## Baseline
- Last runs on main are green (`gh run list`: bridge, ui `pull_request` success, 2026-12-13).
- Changed files have no callers. Branch protection today has no required checks (#271 comment 2026-12-13).

## NOT Building
- No change to `desktop.yml` or to the CI one-time Windows workflow.
- No new single cross-workflow `ci-ok` (D1 rejected).
- No change to the nightly tree-id gate logic.

## Gate Compliance
N/A. Internal CI only, checked as follows:
- no files under `ui/src`, `bridge/src` or `desktop/` change;
- no endpoints, schema, entities, flags or billing are involved;
- no user-facing copy changes;
- no docs pages are affected, apart from an optional README CI line.

## Docs Impact
`README.md` CI section, if one exists: one line naming the required checks `bridge-ok` and `ui-ok`. Otherwise N/A.

## Validation Commands
1. Static: `actionlint .github/workflows/bridge.yml .github/workflows/ui.yml` (install with `brew install actionlint` if missing).
2. Unit: n/a (YAML).
3. Full suite: CI on the feature PR, which runs both test jobs because both workflow files changed.
4. Database: n/a.
5. Browser: n/a.
6. Manual: T1–T10 on throwaway PRs, with outcomes in the PR body.

## Acceptance Criteria
- Both `-ok` checks report on every non-draft PR event.
- The T1–T10 outcomes match the table.
- `actionlint` is clean.
- `desktop.yml` is untouched.
- No `paths:` remains on the `pull_request` trigger in `bridge.yml` or `ui.yml`.

## Risks and Mitigations
| Risk | L | I | Mitigation |
|---|---|---|---|
| Path list drift vs former filter | L | M | case patterns copied 1:1 from the old `paths:`; `**` → `*` in `case` matches across `/` |
| More minutes: every PR now starts 3 small jobs | H | L | repo is public, so hosted minutes are free; the jobs take seconds |
| A matrix `needs.test.result` gives an unexpected value | L | M | T3 and T9 cover it |

## Confidence Score
8/10 (P:2 G:2 I:2 V:1 T:1). The YAML is simple. T4/T5/T7 need throwaway commits to exercise.

## Review changes (security review)
- **Quoted paths:** `core.quotepath=off`, and any still-quoted path means run=true. `persist-credentials: false` on the `changed` checkout.
- **M1 (diff differs from what is tested with several merge bases):** the PR gate now diffs the exact tested merge commit, `$GITHUB_SHA^1..$GITHUB_SHA`. It requires a 40-hex `GITHUB_SHA` that exists and has a 2nd parent. Any failure means run=true. `BASE_SHA`/`HEAD_SHA` removed.
- **M2 (watched lists miss real inputs):** the mirrored path lists are replaced by an inverted allowlist. Tests run for any changed path unless every changed path is docs-only (`.prp-output/*`, `docs/*`, `LICENSE`, root-level `*.md`). The same allowlist is in both workflows.
- **Low:** `edited` added to `pull_request.types`, so a base-branch switch re-runs the gate. `persist-credentials: false` on the `ui` and bridge `test` job checkouts.
- **Codex review (High):** a PR-controlled `.gitmodules` with `ignore = all` can hide a gitlink change from `git diff`. The PR diff now uses `--ignore-submodules=none`. `.gitmodules` itself is a root non-`.md` file, so the allowlist already runs tests for it.
