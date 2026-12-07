#!/bin/sh
# The Bridge passes the model as argument eight and --cwd as the final argument.
case "$8" in
    A|B) label=$8 ;;
    *) exit 1 ;;
esac
for directory do :; done
cd "$directory" || exit 1
# Consume the initialization and handshake probe before answering the fixture.
IFS= read -r _startup_frame && IFS= read -r _startup_frame || exit 1
printf '%s\n' "$$" > pid
printf '%s\n' '{"type":"process_start","seq":0,"version":"1.49.1"}'
printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}'
while IFS= read -r command; do
    printf '%s\n' "$command" >> received
    printf '%s\n' '{"type":"turn_start"}'
    printf '{"type":"message","text":"reply-%s"}\n' "$label"
    printf '%s\n' '{"type":"turn_end","stop_reason":"done"}'
done
