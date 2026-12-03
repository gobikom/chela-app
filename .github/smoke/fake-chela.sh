#!/bin/sh
# Fake chela for the desktop smoke: mirrors bridge/tests/support/mod.rs (handshake, then
# idle until stdin closes). $PIDFILE receives its pid so the driver can prove it exits.
read -r _init
read -r _probe
printf '%s\n' '{"type":"process_start","seq":0,"version":"1.49.1"}'
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
echo $$ > "$PIDFILE"
while read -r _; do :; done
