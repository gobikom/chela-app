#!/bin/sh
# Only shell builtins: the owner supervises a single direct child.
for dir do :; done # The prepare seam supplies --cwd as its final argument.
cd "$dir" || exit 1
if [ "$8" = fixture-ready ]; then
    read -r init && read -r probe || exit 1
    printf '%s\n' '{"type":"process_start","seq":0,"version":"1.49.1"}'
    printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
fi
printf '%s\n' "$$" > pid
while IFS= read -r line; do :; done
