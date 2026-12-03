#!/usr/bin/env bash
# Desktop smoke (ubuntu, Xvfb, debug build). Run from desktop/src-tauri after `cargo build`.
# Proves: healthz, no-token upgrade 401, no token-shaped string in stderr or the config dir,
# and chela is gone <=5 s after SIGTERM to the app. Second run: bad chela keeps the app up.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=${RUNNER_TEMP:-$(mktemp -d)}
BIN=target/debug/chela-app
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }

export CHELA_APP_CWD=$T CHELA_APP_MODEL=smoke-model
export PIDFILE=$T/chela.pid CHELA_APP_SMOKE_PORT_FILE=$T/port
export CHELA_APP_CHELA=$HERE/fake-chela.sh
rm -f "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE"

# Own Xvfb (not xvfb-run) so $! is the app's pid and SIGTERM reaches the app itself.
Xvfb :99 -screen 0 1024x768x24 >"$T/xvfb.log" 2>&1 &
XVFB=$!
trap 'kill "$XVFB" 2>/dev/null' EXIT
export DISPLAY=:99
sleep 2

"$BIN" 2>"$T/stderr.log" &
APP=$!
for _ in $(seq 60); do [ -s "$CHELA_APP_SMOKE_PORT_FILE" ] && break; sleep 1; done
[ -s "$CHELA_APP_SMOKE_PORT_FILE" ] || fail "no port file within 60 s"
PORT=$(cat "$CHELA_APP_SMOKE_PORT_FILE")

body=$(curl -fsS "http://127.0.0.1:$PORT/healthz") || fail "healthz request failed"
[ "$body" = ok ] || fail "healthz returned an unexpected body"

code=$(curl -s -o /dev/null -w '%{http_code}' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H "Origin: http://127.0.0.1:$PORT" \
  "http://127.0.0.1:$PORT/ws")
[ "$code" = 401 ] || fail "upgrade without a token returned $code, want 401"

# The config dir may not exist (the app writes nothing yet); scan only what is there.
scan=("$T/stderr.log")
[ -d "$HOME/.config/digital.goko.chela-app" ] && scan+=("$HOME/.config/digital.goko.chela-app")
rc=0
grep -rEo '[A-Za-z0-9_-]{43}' "${scan[@]}" >/dev/null || rc=$?
[ "$rc" = 1 ] || fail "token-shaped string check (grep rc $rc; 1 = clean)"

[ -s "$PIDFILE" ] || fail "fake chela never wrote its pid"
CPID=$(cat "$PIDFILE")
kill -0 "$CPID" 2>/dev/null || fail "fake chela not running before SIGTERM"
kill -TERM "$APP"
gone=0
for _ in $(seq 50); do kill -0 "$CPID" 2>/dev/null || { gone=1; break; }; sleep 0.1; done
[ "$gone" = 1 ] || { kill -KILL "$CPID" 2>/dev/null; fail "chela still alive 5 s after SIGTERM"; }
wait "$APP" 2>/dev/null
echo "smoke run 1 ok"

# Run 2: chela missing -> the app stays up and reports the error on stderr.
CHELA_APP_CHELA=/nonexistent "$BIN" 2>"$T/stderr2.log" &
APP2=$!
sleep 5
kill -0 "$APP2" 2>/dev/null || fail "app exited on a bad chela path"
grep -q 'chela-app:' "$T/stderr2.log" || fail "no chela-app: error on stderr"
grep -qi 'panic' "$T/stderr2.log" && fail "app panicked on a bad chela path"
kill -TERM "$APP2"; wait "$APP2" 2>/dev/null
echo "smoke run 2 ok"
