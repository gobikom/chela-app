#!/bin/sh
# The native lifecycle tests use this checked-in executable so no parallel fork
# can inherit a writer to it and make execve fail with ETXTBSY.
[ "$1" != doctor ] || exit 2
IFS= read -r _init && IFS= read -r _probe || exit 1
printf '%s\n' "$$" >> owned-pids || exit 1
# Both hold modes outlast the test deadlines but still exit if the test runner dies.
[ "$7" != hold-pending ] || exec sleep 60
printf '%s\n' '{"type":"process_start","seq":0,"version":"1.50.0"}'
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
[ "$7" != hold ] || exec sleep 60
while IFS= read -r _command; do :; done
