#!/usr/bin/env bash
# Sourced by the native Desktop smoke after the managed workspace is mounted.

# Hold two accepted Close commands before their stop requests. The first proves slot
# retention and reap-before-Create. The second overlaps native Quit with a live peer.
#
# A closed task's chela has 8 s to end by itself before the app kills it. multi and natural need each
# Close to be over sooner (the page gives a Close 5 s, and Quit has 10 s for the live and the detached
# child together), so their fakes exit 1 s after their input closes (FAKE_EOF_BACKSTOP=1).
MULTI=$T/multi-result; MULTIPIDS=$T/multi-pids; MULTITRACE=$T/multi-trace
MULTIHOLD=$T/multi-stop; MULTISTATUS=$T/multi-status
rm -f "$MULTI" "$MULTI.close-held" "$MULTI.create" "$MULTIPIDS" "$MULTITRACE" \
  "$MULTIHOLD" "$MULTIHOLD.held" "$MULTISTATUS" "$T/multi-seen"
multi_wait_reap() {
  for _ in $(seq 100); do
    [ ! -e "/proc/$1" ] && return 0
    sleep 0.05
  done
  return 1
}
CHELA_APP_SMOKE_MULTI_FILE=$MULTI FAKE_PID_HISTORY=$MULTIPIDS FAKE_ROUTING_TRACE=$MULTITRACE \
  CHELA_APP_SMOKE_HOLD_TASK_CLOSE=$MULTIHOLD CHELA_APP_SMOKE_STATUS_FILE=$MULTISTATUS \
  FAKE_SEEN=$T/multi-seen FAKE_PROMPT="multi A" FAKE_REPLY="reply alpha" \
  FAKE_PROMPT2="multi B" FAKE_REPLY2="reply beta" \
  FAKE_PROMPT3="multi B again" FAKE_REPLY3="reply beta again" FAKE_EOF_BACKSTOP=1 start multi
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
waitfor "$MULTISTATUS" "multi quit waiting for detached child" 8 ||
  fail "multi: native Quit did not reach the detached wait"
[ ! -e "/proc/$second" ] || fail "multi: native Quit did not reap the live peer with Close held"
alive "$APP" && alive "$replacement" || fail "multi: Quit did not wait with the detached child still live"
touch "$MULTIHOLD" || fail "multi: could not release the detached Close during Quit"
gone "$APP" 150 || fail "multi: native Quit did not finish"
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

# Real tab Close without a debug hold, then a natural child exit after its last reply.
natural_root=$(mktemp -d "$T/natural.XXXXXXXX") || fail "natural: cannot create private fixture directory"
NATURAL=$natural_root/result; NATURALPIDS=$natural_root/pids; NATURALTRACE=$natural_root/trace
CHELA_APP_SMOKE_MULTI_FILE=$NATURAL CHELA_APP_SMOKE_NATURAL_EXIT=1 \
  FAKE_NATURAL_EXIT_AFTER_REPLY=1 FAKE_PID_HISTORY=$NATURALPIDS FAKE_ROUTING_TRACE=$NATURALTRACE \
  FAKE_SEEN=$natural_root/seen FAKE_PROMPT="natural tail prompt" FAKE_REPLY="natural tail reply" \
  FAKE_PROMPT2="ordinary close prompt" FAKE_REPLY2="ordinary close reply" \
  FAKE_PROMPT3="live peer prompt" FAKE_REPLY3="live peer reply" FAKE_EOF_BACKSTOP=1 start natural
probe natural
waitfor "$NATURAL" "" 45 || fail "natural: no WebView result"
[ "$(cat "$NATURAL")" = "multi ok" ] || fail "natural: reply or ordinary Close was not visible"
mapfile -t natural_pids < "$NATURALPIDS" || fail "natural: no child history"
[ "${#natural_pids[@]}" = 3 ] || fail "natural: expected exactly three child lifetimes"
for p in "${natural_pids[@]}"; do [[ "$p" =~ ^[1-9][0-9]*$ ]] || fail "natural: invalid fixture PID"; done
expected=$(printf 'prompt2 %s\nprompt3 %s\nprompt %s' "${natural_pids[0]}" "${natural_pids[1]}" "${natural_pids[2]}")
[ "$(cat "$NATURALTRACE")" = "$expected" ] || fail "natural: prompts did not reach their own children"
for p in "${natural_pids[@]}"; do
  [ ! -e "/proc/$p" ] || fail "natural: expected actual reap before native Quit"
done
echo quit > "$CHELA_APP_SMOKE_ACT_FILE" || fail "natural: could not request native Quit"
gone "$APP" 150 || fail "natural: app still running after Quit"
waitp "$APP" || fail "natural: native Quit returned nonzero"
check_panic natural
scan natural
echo "smoke natural ok (ordinary Close, surviving peer, final reply and reap)"

# Never release the accepted Close. Quit must report an unobserved child and
# finish while that fake is alive. Its independent EOF backstop then ends it.
held_root=$(mktemp -d "$T/quit-held.XXXXXXXX") || fail "quit-held: cannot create private fixture directory"
HELD=$held_root/result; HOLDPIDS=$held_root/pids; HOLDSTATUS=$held_root/status
HOLDEOF=$held_root/eof
CHELA_APP_SMOKE_MULTI_FILE=$HELD FAKE_PID_HISTORY=$HOLDPIDS \
  FAKE_EOF_TRACE=$HOLDEOF \
  CHELA_APP_SMOKE_HOLD_TASK_CLOSE="$held_root/never-release" CHELA_APP_SMOKE_STATUS_FILE=$HOLDSTATUS \
  FAKE_SEEN=$held_root/seen FAKE_PROMPT="multi A" FAKE_REPLY="reply alpha" \
  FAKE_PROMPT2="multi B" FAKE_REPLY2="reply beta" FAKE_EOF_BACKSTOP=12 start quit-held
probe quit-held
waitfor "$HELD.close-held" held 45 || fail "quit-held: no detached live child"
mapfile -t held_pids < "$HOLDPIDS" || fail "quit-held: no child history"
[ "${#held_pids[@]}" = 2 ] || fail "quit-held: expected two children"
for p in "${held_pids[@]}"; do [[ "$p" =~ ^[1-9][0-9]*$ ]] || fail "quit-held: invalid fixture PID"; done
alive "${held_pids[0]}" && alive "${held_pids[1]}" || fail "quit-held: expected two live children"
echo quit > "$CHELA_APP_SMOKE_ACT_FILE" || fail "quit-held: could not request native Quit"
# The live peer ignores its closed input and is killed after 8 s; only then does Quit turn to the detached one.
waitfor "$HOLDSTATUS" "multi quit waiting for detached child" 12 || fail "quit-held: no detached observation"
detached_eof="$HOLDEOF.${held_pids[0]}"
[ ! -e "$detached_eof" ] || fail "quit-held: detached stdin closed before the native wait"
timeout 20s python3 "$HERE/quit-notice-x11.py" "$DISPLAY" "$APP" ||
  fail "quit-held: no keyboard-dismissible native warning"
gone "$APP" 30 || fail "quit-held: Return did not dismiss the warning and complete Quit"
held_rc=0; waitp "$APP" || held_rc=$?
[ "$held_rc" = 2 ] || fail "quit-held: wanted exit 2 for an unresolved child, got $held_rc"
[ ! -e "/proc/${held_pids[1]}" ] && alive "${held_pids[0]}" ||
  fail "quit-held: expected reaped peer and unobserved live detached child"
if grep -Fxq "multi quit detached exit observed" "$HOLDSTATUS"; then fail "quit-held: false detached exit record"; fi
waitfor "$detached_eof" "${held_pids[0]}" 3 || fail "quit-held: detached child did not observe stdin EOF"
[ "$(cat "$detached_eof")" = "${held_pids[0]}" ] || fail "quit-held: unexpected detached EOF trace"
gone "${held_pids[0]}" 150 || fail "quit-held: independent EOF cleanup did not stop the fixture"
check_panic quit-held
scan quit-held
echo "smoke quit-held ok (status 2 with a live detached child, EOF cleanup)"
