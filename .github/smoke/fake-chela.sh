#!/bin/sh
# Fake chela for the desktop smoke: mirrors bridge/tests/support/mod.rs (handshake, then
# idle). By default it IGNORES stdin EOF, so only an explicit kill removes it (that is what
# lets the smoke prove the app's own shutdown). FAKE_EXIT_ON_EOF=1 makes it exit on EOF like
# real chela, for the separate hard-kill claim. $PIDFILE receives its pid. FAKE_GATE=<file>
# writes the pid first and holds the handshake until <file> exists (a known pending stage).
# FAKE_EXIT_EARLY=1 exits 3 before the handshake, writing no pid. FAKE_REPLY=<text> (round-trip
# arm): each prompt frame appends "prompt ok" to $FAKE_SEEN when its text is exactly $FAKE_PROMPT
# (then turn_start, message <text>, turn_end), else "prompt mismatch"; EOF is still ignored unless
# FAKE_EOF_BACKSTOP (reply mode only, see below). FAKE_PROMPT2/FAKE_REPLY2 and FAKE_PROMPT3/FAKE_REPLY3 (reload regression):
# further distinct prompts append "prompt2 ok" / "prompt3 ok" and get their own reply.
# Like a chela without `doctor`: the app asks it what it can do before a task, and that must
# not count as a start (no pid, no gate).
[ "${1:-}" != doctor ] || exit 2
if [ -n "${FAKE_GATE:-}" ]; then
  echo $$ > "$PIDFILE"
  while [ ! -e "$FAKE_GATE" ]; do sleep 0.1; done
fi
read -r _init
read -r _probe
[ -z "${FAKE_EXIT_EARLY:-}" ] || exit 3
if [ -n "${FAKE_OWNED_SETUP_FAILURE:-}" ]; then
  echo $$ > "$PIDFILE"
  printf '%s\n' '{"type":"process_start","seq":0,"version":"0.0.0"}'
  # A rejected handshake leaves this owned process alive despite a closed input pipe.
  exec sleep 60
fi
printf '%s\n' '{"type":"process_start","seq":0,"version":"1.50.0"}'
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
[ -n "${FAKE_GATE:-}" ] || echo $$ > "$PIDFILE"
[ -z "${FAKE_PID_HISTORY:-}" ] || printf '%s\n' "$$" >> "$FAKE_PID_HISTORY"
if [ -n "${FAKE_REPLY:-}" ]; then
  trace() { [ -z "${FAKE_ROUTING_TRACE:-}" ] || printf '%s %s\n' "$1" "$$" >> "$FAKE_ROUTING_TRACE"; }
  while read -r line; do
    case "$line" in *'"type":"prompt"'*) ;; *) continue ;; esac
    case "$line" in
      *"\"text\":\"$FAKE_PROMPT\""*)
        echo "prompt ok" >> "$FAKE_SEEN"
        trace prompt
        printf '%s\n' '{"type":"turn_start"}' "{\"type\":\"message\",\"text\":\"$FAKE_REPLY\"}" \
          '{"type":"turn_end","stop_reason":"end_turn"}'
        [ -z "${FAKE_NATURAL_EXIT_AFTER_REPLY:-}" ] || exit 0 ;;
      *"\"text\":\"${FAKE_PROMPT2:-@@none@@}\""*)
        echo "prompt2 ok" >> "$FAKE_SEEN"
        trace prompt2
        printf '%s\n' '{"type":"turn_start"}' "{\"type\":\"message\",\"text\":\"${FAKE_REPLY2-}\"}" \
          '{"type":"turn_end","stop_reason":"end_turn"}' ;;
      *"\"text\":\"${FAKE_PROMPT3:-@@none@@}\""*)
        echo "prompt3 ok" >> "$FAKE_SEEN"
        trace prompt3
        printf '%s\n' '{"type":"turn_start"}' "{\"type\":\"message\",\"text\":\"${FAKE_REPLY3-}\"}" \
          '{"type":"turn_end","stop_reason":"end_turn"}' ;;
      *) echo "prompt mismatch" >> "$FAKE_SEEN" ;;
    esac
  done
  # EOF = the app closed its pipe. FAKE_EOF_BACKSTOP=<s>: exit after that delay. Where an arm proves the app's
  # own stop it exceeds the 8 s the app gives chela before killing it (abort cleanup only); multi and natural use 1.
  if [ -n "${FAKE_EOF_TRACE:-}" ]; then printf '%s\n' "$$" > "$FAKE_EOF_TRACE.$$" || exit 3; fi
  [ -z "${FAKE_EOF_BACKSTOP:-}" ] || exec sleep "$FAKE_EOF_BACKSTOP"
  while :; do sleep 1; done
elif [ -n "${FAKE_EXIT_ON_EOF:-}" ]; then
  while read -r _; do :; done
else
  while :; do sleep 1; done
fi
