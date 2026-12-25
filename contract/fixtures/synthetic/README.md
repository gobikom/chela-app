Synthetic chela stream-json fixtures (one chela event per line) with the
`*.expected.jsonl` UI events the bridge must produce.

synthetic — re-record from a real chela run

turn_failure.jsonl — line 3 is a verbatim real chela 1.49.4 capture (codex model_not_found); the other lines are synthetic.

commands_blocked.jsonl — turns 1–2 are a verbatim real chela 1.49.4 macOS session capture (headless bash-capability denial, then a chat-only turn); turn 3 is synthetic (the unmeasured-context variant with no policy_block).

rule21_markers.jsonl — synthetic (#200): every chela field that used to be repeated (tool input, ack reason, event type, fatal error code, process_end reason) carries the marker `ac21_marker`; the expected UI events must not contain it. No exception (#467): a tool's input and output reach no frame; only a basename, a program name, a host, a connector name and counts do.

text_turn_partial.jsonl / text_turn_interrupted.jsonl — synthetic (#467, shape from chela's `StreamObserver`): `message_delta` previews, a `message_delta_reset`, then the authoritative `message`; deltas and resets outside a turn produce nothing. The interrupted variant ends with a reset and `turn_end` `interrupted`, no `message`.

tool_detail.jsonl — synthetic (#467): the bounded `tool_started.detail` (first line of a command and the count of the rest, edit `added`/`removed` line counts, a connector or unparsable input carries its kind only) and a `model_switch` mapped to `model_switched`.

approval_duplicate.jsonl — synthetic (#251): chela repeats an open approval id with another action. The repeat is never shown, the open card is cancelled with the fixed code `duplicate_approval`, a third repeat is refused the same way, and a distinct id is shown as usual. That distinct id, reused in the next turn after its request settled, is refused too: every approval id is burned for the whole session. `approval_asked.nonce` is the bridge's random card nonce, written as `<card-nonce>` in the expected file.

approval_masked.jsonl / approval_unmasked.jsonl — synthetic (#203 Q1 = B): `approval_asked.action_masked` is true only when chela sent `action_display` (its masked copy); an absent or null `action_display` falls back to the raw `action` and is flagged false, so the UI never shows it.

approval_cancelled.jsonl — synthetic (chela#1192, shape from chela's `approval_cancelled_wire_shape` test): chela withdraws an open request. The card is resolved once with the fixed `error` `approval_cancelled` (chela's `reason` is never forwarded); a repeat cancel and a cancel for an id that was never shown produce nothing.

helper_details.jsonl — synthetic (the `agent` tool call and its helper, owner decision 2026-12-25): the model's description and prompt cross in `helper_started` (with the `step` id the tool step already had), `subagent_progress` becomes `helper_progress` (a repeat of the same counts in the same second, an unknown call id and a report after the end send nothing; an unlisted tool kind reads `other`), the call's result becomes `helper_answer` only when it did not fail, and a custom agent name never crosses unless chela listed it in `process_start.agents` (this session lists none). `child_agent_id`, `cost_usd` and `child_log` still never appear.
subagents_lifecycle.jsonl — synthetic (shapes from chela's `subagent_start` / `subagent_end` events, #344): helpers start (a known kind, a free-text kind read as `custom`, a model id that fails the bridge's id rule sent as empty), one ends with a duration, a repeat end and an end for an unknown call id produce nothing, one ends without a duration, and the turn end forgets the still-open helper so its late end produces nothing. Each start and end is followed by the fixed `helper_started` / `helper_finished` activity. The bridge numbers helpers itself; chela's call id, `subagent_type` text, `child_agent_id`, `child_log` and `cost_usd` never appear (the marker `ac21_marker` is in all of them).

tool_status.jsonl — synthetic (#494, shape from chela#408): `tool_result.status` (`{code}`, `exit` and `signal` add an integer) decides how a call ended when it is usable, even when the output text says nothing the parser knows; `error`, an unknown word, a bad shape, an exit outside 1..=255 and an `ok` on an error result fall back to reading the output text, as does a result with no `status` (an older chela). No output text reaches a frame.
