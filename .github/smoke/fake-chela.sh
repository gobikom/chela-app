#!/bin/sh
# Fake chela for the desktop smoke: mirrors bridge/tests/support/mod.rs (handshake, then
# idle). By default it IGNORES stdin EOF, so only an explicit kill removes it (that is what
# lets the smoke prove the app's own shutdown). FAKE_EXIT_ON_EOF=1 makes it exit on EOF like
# real chela, for the separate hard-kill claim. $PIDFILE receives its pid.
read -r _init
read -r _probe
echo $$ > "$PIDFILE"
# Hold only the startup reply: the test releases it after Tauri has deferred exit.
if [ -n "${FAKE_HANDSHAKE_GATE:-}" ]; then
  while [ ! -e "$FAKE_HANDSHAKE_GATE" ]; do sleep 0.1; done
fi
if [ "${FAKE_BAD_HANDSHAKE:-}" = 1 ]; then version='http://fixture.invalid/#t=synthetic'; else version=1.49.1; fi
printf '{"type":"process_start","seq":0,"version":"%s"}\n' "$version"
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
if [ -n "${FAKE_EXIT_ON_EOF:-}" ]; then
  while read -r _; do :; done
else
  while :; do sleep 1; done
fi
