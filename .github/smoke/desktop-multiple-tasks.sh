#!/usr/bin/env bash
# Sourced by the native Desktop smoke after the managed workspace is mounted.

# Hold two accepted Close commands before their stop requests. The first proves slot
# retention and reap-before-Create. The second overlaps native Quit with a live peer.
MULTI=$T/multi-result; MULTIPIDS=$T/multi-pids; MULTITRACE=$T/multi-trace
MULTIHOLD=$T/multi-stop; MULTISTATUS=$T/multi-status
rm -f "$MULTI" "$MULTI.close-held" "$MULTI.create" "$MULTIPIDS" "$MULTITRACE" \
  "$MULTIHOLD" "$MULTIHOLD.held" "$MULTISTATUS" "$T/multi-seen"
multi_wait_reap() {
  for _ in $(seq 60); do
    [ ! -e "/proc/$1" ] && return 0
    sleep 0.05
  done
  return 1
}
CHELA_APP_SMOKE_MULTI_FILE=$MULTI FAKE_PID_HISTORY=$MULTIPIDS FAKE_ROUTING_TRACE=$MULTITRACE \
  CHELA_APP_SMOKE_HOLD_TASK_CLOSE=$MULTIHOLD CHELA_APP_SMOKE_STATUS_FILE=$MULTISTATUS \
  FAKE_SEEN=$T/multi-seen FAKE_PROMPT="multi A" FAKE_REPLY="reply alpha" \
  FAKE_PROMPT2="multi B" FAKE_REPLY2="reply beta" \
  FAKE_PROMPT3="multi B again" FAKE_REPLY3="reply beta again" FAKE_EOF_BACKSTOP=20 start multi
probe multi
waitfor "$MULTI.close-held" "held" 45 || fail "multi: WebView did not confirm the first held Close"
[ -s "$MULTIHOLD.held" ] || fail "multi: native Close did not reach the hold"
[ "$(grep -Fxc "multi close capacity denied" "$MULTISTATUS")" = 1 ] ||
  fail "multi: native Create was not denied with the first Close held"
mapfile -t multi_pids < "$MULTIPIDS" || fail "multi: could not read child history"
[ "${#multi_pids[@]}" = 2 ] || fail "multi: expected exactly two children while Close was held"
for p in "${multi_pids[@]}"; do [[ "$p" =~ ^[1-9][0-9]*$ ]] || fail "multi: invalid fixture PID"; done
original=${multi_pids[0]} second=${multi_pids[1]}
[[ "$original" != "$second" ]] && alive "$original" && alive "$second" ||
  fail "multi: both original children must be live while Close is held"
touch "$MULTIHOLD" || fail "multi: could not release the first Close"
multi_wait_reap "$original" || fail "multi: first Close did not reap its child before replacement"
rm -f "$MULTIHOLD" "$MULTIHOLD.held" || fail "multi: could not reset the Close hold"
touch "$MULTI.create" || fail "multi: could not permit replacement after reap"

waitfor "$MULTI" "" 40 || fail "multi: no WebView result after the first reap"
[ "$(cat "$MULTI")" = "multi ok" ] || fail "multi: WebView did not confirm the replacement Close"
[ -s "$MULTIHOLD.held" ] || fail "multi: replacement Close did not reach the native hold"
[ "$(grep -Fxc "multi close capacity denied" "$MULTISTATUS")" = 2 ] ||
  fail "multi: native Create was not denied with the replacement Close held"
mapfile -t multi_pids < "$MULTIPIDS" || fail "multi: could not read updated child history"
[ "${#multi_pids[@]}" = 3 ] || fail "multi: expected three child lifetimes"
replacement=${multi_pids[2]}
[[ "$replacement" =~ ^[1-9][0-9]*$ && "$original" != "$replacement" && "$second" != "$replacement" ]] ||
  fail "multi: expected distinct child lifetimes"
if ! alive "$second" || ! alive "$replacement"; then
  fail "multi: Quit needs a live peer and a live detached child"
fi
expected=$(printf 'prompt %s\nprompt2 %s\nprompt3 %s' "$original" "$second" "$second")
[ "$(cat "$MULTITRACE")" = "$expected" ] || fail "multi: prompts did not reach their own children"
echo quit > "$CHELA_APP_SMOKE_ACT_FILE" || fail "multi: could not request native Quit"
waitfor "$MULTISTATUS" "multi quit waiting for detached child" 3 ||
  fail "multi: native Quit did not reach the detached wait"
[ ! -e "/proc/$second" ] || fail "multi: native Quit did not reap the live peer with Close held"
alive "$APP" && alive "$replacement" || fail "multi: Quit did not wait with the detached child still live"
touch "$MULTIHOLD" || fail "multi: could not release the detached Close during Quit"
gone "$APP" 100 || fail "multi: native Quit did not finish"
waitp "$APP" || fail "multi: native Quit returned nonzero"
[[ ! -e "/proc/$second" && ! -e "/proc/$replacement" ]] ||
  fail "multi: native Quit exited before both children were reaped"
expected=$(printf '%s\n' 'multi close capacity denied' 'multi close released' \
  'multi close capacity denied' 'multi quit waiting for detached child' \
  'multi close released' 'multi quit detached exit observed')
[ "$(grep '^multi ' "$MULTISTATUS")" = "$expected" ] ||
  fail "multi: native Quit did not observe the detached reap after release"
check_panic multi
scan multi
echo "smoke multi ok (isolated prompts, reap before replacement, detached reap during Quit)"
