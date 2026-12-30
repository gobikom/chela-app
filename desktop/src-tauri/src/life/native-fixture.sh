#!/bin/sh
# The native lifecycle tests use this checked-in executable so no parallel fork
# can inherit a writer to it and make execve fail with ETXTBSY.
[ "$1" != doctor ] || exit 2
IFS= read -r _init && IFS= read -r _probe || exit 1
printf '%s\n' "$$" >> owned-pids || exit 1
printf '%s\n' '{"type":"process_start","seq":0,"version":"1.50.0"}'
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
# The forced-stop tests need a child that stays alive even on stdin EOF.
[ "$7" != hold ] || exec sleep infinity
while IFS= read -r _command; do :; done
