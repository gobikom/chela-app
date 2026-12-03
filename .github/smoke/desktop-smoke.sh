#!/usr/bin/env bash
# Desktop smoke (ubuntu, Xvfb, debug build). Run from desktop/src-tauri after `cargo build`.
# Claims, each its own scenario:
#  close / quit  graceful: closing the chat window, or quitting, exits the app within 10 s
#                and removes chela. The fake chela ignores stdin EOF, so only the app's own
#                shutdown can remove it.
#  negative      the same close with the stop wiring skipped (CHELA_APP_SMOKE_SKIP_STOP):
#                chela must SURVIVE. If it did not, the graceful check proves nothing.
#  hard-kill     SIGKILL to the app: chela (exiting on stdin EOF, like real chela) is gone
#                within 5 s. This is the fallback only; it says nothing about graceful wiring.
#  bad chela path: the app stays up without a panic (chela spawns lazily; no error is expected).
#  missing config: the app stays up and reports the sanitized "set CHELA_APP_CHELA..." line on stderr.
#  nodiag        diag::init forced to fail (CHELA_APP_SMOKE_FAIL_DIAG): the app stays up, the reason is
#                RENDERED on the setup page (read back from #status by the page itself), and chela is
#                never spawned (no pid file).
#  no #status    negative control: with #status removed before delivery no rendered file may appear, so
#                the rendered-text assertions above depend on real rendering, not on a dispatched eval.
# Also: healthz, a no-token upgrade is 401, no token-shaped string in logs or webview data.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=${RUNNER_TEMP:-$(mktemp -d)}
BIN=target/debug/chela-app
PIDS=()
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
cleanup() { for p in "${PIDS[@]}"; do kill -KILL "$p" 2>/dev/null; done; }
trap cleanup EXIT

export CHELA_APP_CWD=$T CHELA_APP_MODEL=smoke-model
export PIDFILE=$T/chela.pid CHELA_APP_SMOKE_PORT_FILE=$T/port CHELA_APP_SMOKE_ACT_FILE=$T/act CHELA_APP_SMOKE_TOKEN_FILE=$T/tok
export CHELA_APP_CHELA=$HERE/fake-chela.sh

# Own Xvfb (not xvfb-run) so $! is the app's pid.
Xvfb :99 -screen 0 1024x768x24 >"$T/xvfb.log" 2>&1 &
PIDS+=($!)
export DISPLAY=:99
for _ in $(seq 50); do [ -e /tmp/.X11-unix/X99 ] && break; sleep 0.1; done
[ -e /tmp/.X11-unix/X99 ] || fail "Xvfb did not come up (see xvfb.log)"

# A zombie (exited, not yet reaped) counts as gone.
alive() { local s; s=$(ps -o stat= -p "$1" 2>/dev/null) || return 1; case "$s" in "" | Z*) return 1 ;; esac; }
# gone <pid> <tenths>: true when the pid is gone within the bound.
gone() { for _ in $(seq "$2"); do alive "$1" || return 0; sleep 0.1; done; return 1; }

# start <tag>: run the app (env from the caller), wait for the port, set APP PORT.
start() {
  rm -f "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE" "$CHELA_APP_SMOKE_ACT_FILE" "$CHELA_APP_SMOKE_TOKEN_FILE"
  "$BIN" 2>"$T/stderr-$1.log" &
  APP=$!; PIDS+=("$APP")
  for _ in $(seq 60); do [ -s "$CHELA_APP_SMOKE_PORT_FILE" ] && break; sleep 1; done
  [ -s "$CHELA_APP_SMOKE_PORT_FILE" ] || fail "$1: no port file within 60 s"
  PORT=$(cat "$CHELA_APP_SMOKE_PORT_FILE")
  for _ in $(seq 50); do [ -s "$PIDFILE" ] && break; sleep 0.1; done
  [ -s "$PIDFILE" ] || fail "$1: fake chela never wrote its pid"
  CPID=$(cat "$PIDFILE")
  alive "$CPID" || fail "$1: fake chela not running"
}

probe() {
  body=$(curl -fsS "http://127.0.0.1:$PORT/healthz") || fail "$1: healthz request failed"
  [ "$body" = ok ] || fail "$1: healthz returned an unexpected body"
  code=$(curl -s -o /dev/null -w '%{http_code}' \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H "Origin: http://127.0.0.1:$PORT" \
    "http://127.0.0.1:$PORT/ws")
  [ "$code" = 401 ] || fail "$1: upgrade without a token returned $code, want 401"
}

# Invariant: no copy of the session token in the app/profile/log dirs, checked after shutdown.
# (1) the EXACT token (read from a mode-600 file, never argv, never printed) in every file,
# binary included; (2) a token-shaped string in text files (-I skips binaries such as the
# WebKit HSTS sqlite, where a shape regex only matches random bytes).
scan() {
  local targets=("$T/stderr-$1.log") d rc
  for d in .config .local/share .cache; do
    [ -d "$HOME/$d/digital.goko.chela-app" ] && targets+=("$HOME/$d/digital.goko.chela-app")
  done
  [ -s "$CHELA_APP_SMOKE_TOKEN_FILE" ] || fail "$1: the smoke token file is empty (the exact-token scan would prove nothing)"
  rc=0; grep -raFq -f "$CHELA_APP_SMOKE_TOKEN_FILE" "${targets[@]}" || rc=$?
  [ "$rc" = 1 ] || fail "$1: exact session token found in app/profile/log files (grep rc $rc; 1 = clean)"
  rc=0; grep -rIEq '[A-Za-z0-9_-]{43}' "${targets[@]}" || rc=$?
  [ "$rc" = 1 ] || fail "$1: token-shaped string in a text file (grep rc $rc; 1 = clean)"
}

# graceful <tag> <close|quit>: act, then the app exits <=10 s with 0 and chela is removed.
graceful() {
  start "$1"; probe "$1"
  echo "$2" > "$CHELA_APP_SMOKE_ACT_FILE"
  gone "$APP" 100 || fail "$1: app still running 10 s after '$2'"
  wait "$APP"; rc=$?
  [ "$rc" = 0 ] || fail "$1: app exited with $rc after '$2'"
  gone "$CPID" 50 || fail "$1: chela still alive 5 s after the app exited gracefully"
  scan "$1"
  echo "smoke $1 ok"
}

graceful close close
graceful quit quit

# Negative control: with the stop wiring skipped chela must outlive the app.
CHELA_APP_SMOKE_SKIP_STOP=1 start negative; probe negative
echo close > "$CHELA_APP_SMOKE_ACT_FILE"
gone "$APP" 100 || fail "negative: app still running"
wait "$APP" 2>/dev/null
sleep 2
alive "$CPID" || fail "negative: chela exited WITHOUT the stop wiring; the graceful check cannot tell"
kill -KILL "$CPID" 2>/dev/null
echo "smoke negative ok (chela survived with the stop wiring skipped)"

# Hard kill is a separate claim: the EOF fallback only.
FAKE_EXIT_ON_EOF=1 start hardkill
kill -KILL "$APP"; wait "$APP" 2>/dev/null
gone "$CPID" 50 || fail "hardkill: chela still alive 5 s after SIGKILL to the app (EOF fallback)"
echo "smoke hardkill ok (EOF fallback; no claim about graceful shutdown)"

# Errors stay on screen as a sanitized stderr line and never take the app down.
errcase() { # <tag> <expected stderr text> <expected delivered text> <env assignments...>
  local tag=$1 want=$2 dwant=$3; shift 3
  rm -f "$T/delivered-$tag.txt"
  env "$@" CHELA_APP_SMOKE_DELIVERED_FILE="$T/delivered-$tag.txt" "$BIN" 2>"$T/stderr-$tag.log" &
  local pid=$!; PIDS+=("$pid")
  # Startup under xvfb can take tens of seconds (the port-file wait above allows 60 s), so wait
  # for the expected line instead of a fixed sleep; with no expected text, give it 5 s and check it stays up.
  if [ -n "$want" ]; then
    for _ in $(seq 60); do grep -q "chela-app: .*$want" "$T/stderr-$tag.log" && break; sleep 1; done
  else
    sleep 5
  fi
  # The page reports the RENDERED #status text (read back after writing it) only after it loaded: wait for that file.
  if [ -n "$dwant" ]; then
    for _ in $(seq 60); do grep -qF "$dwant" "$T/delivered-$tag.txt" 2>/dev/null && break; sleep 1; done
  fi
  alive "$pid" || fail "$tag: app exited"
  # An empty <expected text> means "stays up, no panic" only: the old bare 'chela-app:' match
  # was satisfied by the GTK "(chela-app:PID)" prefix, so it proved nothing.
  [ -z "$want" ] || grep -q "chela-app: .*$want" "$T/stderr-$tag.log" || fail "$tag: no '$want' error on stderr"
  [ -z "$dwant" ] || grep -qF "$dwant" "$T/delivered-$tag.txt" 2>/dev/null || fail "$tag: '$dwant' was not rendered on the setup page"
  grep -qi 'panic' "$T/stderr-$tag.log" && fail "$tag: app panicked"
  kill -TERM "$pid"; wait "$pid" 2>/dev/null
  echo "smoke $tag ok"
}
errcase badchela "" "" CHELA_APP_CHELA=/nonexistent
errcase noconfig "set CHELA_APP_CHELA" "set CHELA_APP_CHELA" -u CHELA_APP_CHELA
rm -f "$PIDFILE"
errcase nodiag "diagnostics redaction could not be installed" "diagnostics redaction could not be installed" CHELA_APP_SMOKE_FAIL_DIAG=1
[ ! -e "$PIDFILE" ] || fail "nodiag: chela was spawned although redaction could not be installed"

# Negative control: no #status on the page, so nothing is rendered and no rendered file may exist.
rm -f "$T/delivered-nostatus.txt"
env -u CHELA_APP_CHELA CHELA_APP_SMOKE_DROP_STATUS=1 CHELA_APP_SMOKE_DELIVERED_FILE="$T/delivered-nostatus.txt" "$BIN" 2>"$T/stderr-nostatus.log" &
ns=$!; PIDS+=("$ns")
for _ in $(seq 60); do grep -q 'chela-app: .*set CHELA_APP_CHELA' "$T/stderr-nostatus.log" && break; sleep 1; done
grep -q 'chela-app: .*set CHELA_APP_CHELA' "$T/stderr-nostatus.log" || fail "nostatus: the error never reached stderr, so the control ran nothing"
sleep 10 # the setup page loads and the eval runs well inside this
alive "$ns" || fail "nostatus: app exited"
[ ! -e "$T/delivered-nostatus.txt" ] || fail "nostatus: a rendered file exists although #status was removed (the assertion does not depend on rendering)"
kill -TERM "$ns"; wait "$ns" 2>/dev/null
echo "smoke nostatus ok (no #status -> no rendered record)"
echo "smoke all ok"
