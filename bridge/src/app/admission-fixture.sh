#!/bin/sh
# A single direct child; fixture-ready uses exec to survive stdin EOF.
for dir do :; done # The prepare seam supplies --cwd as its final argument.
cd "$dir" || exit 1
if [ "$8" = fixture-ready ] || [ "$8" = fixture-eof ] || [ "$8" = fixture-announce ]; then
    read -r init && read -r probe || exit 1
    printf '%s\n' '{"type":"process_start","seq":0,"version":"1.49.1"}' || exit 1
    printf '%s\n' '{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}' || exit 1
fi
printf '%s\n' "$$" > pid || exit 1
if [ "$8" = fixture-eof ]; then
    exec 1>&-
fi
if [ "$8" = fixture-announce ]; then
    printf '%s\n' '{"type":"process_end","reason":"fixture announced end"}' || exit 1
fi
if [ "$8" = fixture-ready ] || [ "$8" = fixture-eof ] || [ "$8" = fixture-announce ]; then
    exec sleep 15
fi
while IFS= read -r line; do :; done
