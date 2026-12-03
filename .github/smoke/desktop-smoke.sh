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
#  bad chela path: the bridge spawns chela at start, so the spawn fails: "cannot start chela ..." is
#                reported on stderr and RENDERED; the app stays alive for 10 s, no bridge port file, no
#                pid file, no panic.
#  missing config: the app stays up, reports the sanitized "set CHELA_APP_CHELA..." line on stderr and
#                RENDERS it (the page reads it back from #status).
#  nodiag        diag::init forced to fail (CHELA_APP_SMOKE_FAIL_DIAG): the reason is RENDERED; after
#                that readiness signal and a 5 s settle, while the app is still running, neither the
#                chela pid file nor the bridge port file exists (the bridge never started).
#  no #status    negative control: #status removed before delivery. Waits for the page's "eval ran"
#                marker (missing marker = FAIL), then asserts no rendered file exists and the reason
#                appeared in the body fallback instead.
# Rule: every assertion of ABSENCE runs only after a positive readiness signal from the code path under
# test, in the same run, and before the app is killed.
# Also: healthz, a no-token upgrade is 401, no token-shaped string in logs or webview data.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${RUNNER_TEMP:-/tmp}/desktop-smoke.XXXXXX") || exit 1
umask 077
HOME=$T/home
mkdir "$HOME" || exit 1
export HOME XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share" XDG_CACHE_HOME="$HOME/.cache"
BIN=target/debug/chela-app
APP=
XVFB=
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
# App and its fake child run in their own session; never signal a PID read from a file.
cleanup() { [ -z "$APP" ] || kill -KILL -- "-$APP" 2>/dev/null; kill "$XVFB" 2>/dev/null; rm -f -- "$CHELA_APP_SMOKE_TOKEN_FILE"; }
trap cleanup EXIT

export CHELA_APP_CWD=$T CHELA_APP_MODEL=smoke-model
export PIDFILE=$T/chela.pid CHELA_APP_SMOKE_PORT_FILE=$T/port CHELA_APP_SMOKE_ACT_FILE=$T/act CHELA_APP_SMOKE_TOKEN_FILE=$T/tok
export CHELA_APP_CHELA=$HERE/fake-chela.sh

# Own Xvfb (not xvfb-run) so $! is the app's pid.
Xvfb -displayfd 3 -nolisten tcp -screen 0 1024x768x24 3>"$T/display" >"$T/xvfb.log" 2>&1 &
XVFB=$!
for _ in $(seq 50); do [ -s "$T/display" ] && break; sleep 0.1; done
[ -s "$T/display" ] || fail "Xvfb did not come up (see xvfb.log)"
DISPLAY=":$(cat "$T/display")" || fail "could not read the Xvfb display"
export DISPLAY

# A zombie (exited, not yet reaped) counts as gone.
alive() { local s; s=$(ps -o stat= -p "$1" 2>/dev/null) || return 1; case "$s" in "" | Z*) return 1 ;; esac; }
# gone <pid> <tenths>: true when the pid is gone within the bound.
gone() { for _ in $(seq "$2"); do alive "$1" || return 0; sleep 0.1; done; return 1; }

launch() {
  local tag=$1; shift
  setsid env "$@" "$BIN" 2>"$T/stderr-$tag.log" &
  APP=$!
}

# start <tag>: run the app (env from the caller), wait for the port, set APP PORT.
start() {
  rm -f "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE" "$CHELA_APP_SMOKE_ACT_FILE" "$CHELA_APP_SMOKE_TOKEN_FILE"
  launch "$@"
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
  local targets=("$T/stderr-$1.log" "$HOME") rc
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
  APP=
  scan "$1"
  echo "smoke $1 ok"
}

graceful close close
graceful quit quit

# Negative control: with the stop wiring skipped chela must outlive the app.
CHELA_APP_SMOKE_SKIP_STOP=1 start negative; probe negative
echo close > "$CHELA_APP_SMOKE_ACT_FILE"
gone "$APP" 100 || fail "negative: app still running"
wait "$APP" || fail "negative: app did not exit normally"
sleep 2
alive "$CPID" || fail "negative: chela exited WITHOUT the stop wiring; the graceful check cannot tell"
kill -KILL -- "-$APP" || fail "negative: fixture group could not be stopped"
gone "$CPID" 50 || fail "negative: fixture child did not stop"
APP=
echo "smoke negative ok (chela survived with the stop wiring skipped)"

# Hard kill is a separate claim: the EOF fallback only.
FAKE_EXIT_ON_EOF=1 start hardkill
kill -KILL "$APP"; wait "$APP" 2>/dev/null
gone "$CPID" 50 || fail "hardkill: chela still alive 5 s after SIGKILL to the app (EOF fallback)"
APP=
echo "smoke hardkill ok (EOF fallback; no claim about graceful shutdown)"

# Errors stay on screen as a sanitized stderr line and never take the app down.
# waitfor <file> <fixed text|""> <seconds>: poll until the file exists (and contains the text).
waitfor() {
  for _ in $(seq "$3"); do
    if [ -n "$2" ]; then grep -qF "$2" "$1" 2>/dev/null && return 0; else [ -s "$1" ] && return 0; fi
    sleep 1
  done
  return 1
}
# keepalive <tag> <pid> <tenths>: the app must stay up for the whole window.
keepalive() { for _ in $(seq "$3"); do alive "$2" || fail "$1: app exited"; sleep 0.1; done; }

# errcase <tag> <ready: rendered|port> <expected stderr text> <expected rendered text> <settle tenths> <absence: none|nostart> <env...>
#  ready=rendered  wait for the page's rendered readback (the error reached the visible page)
#  ready=port      wait for the bridge port file (the bridge started and the chat window was built)
#                  (no scenario uses it today; kept so a started-bridge case can be added)
#  absence=nostart after readiness + settle, still running: no chela pid file and no port file
errcase() {
  local tag=$1 ready=$2 want=$3 dwant=$4 settle=$5 absence=$6; shift 6
  local D="$T/delivered-$tag.txt"
  rm -f "$D" "$D.ran" "$D.fallback" "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE" "$CHELA_APP_SMOKE_ACT_FILE"
  launch "$tag" "$@" CHELA_APP_SMOKE_DELIVERED_FILE="$D"
  local pid=$APP
  # Startup under xvfb can take tens of seconds, so wait for the readiness signal, not a fixed sleep.
  case "$ready" in
    rendered) waitfor "$D" "$dwant" 60 || fail "$tag: '$dwant' was never rendered on the setup page" ;;
    port) waitfor "$CHELA_APP_SMOKE_PORT_FILE" "" 60 || fail "$tag: the bridge never started (no port file within 60 s)" ;;
    *) fail "$tag: bad ready mode" ;;
  esac
  [ -z "$want" ] || waitfor "$T/stderr-$tag.log" "chela-app: " 5 || true
  # The bare 'chela-app:' prefix is also the GTK "(chela-app:PID)" prefix, so match the real text.
  [ -z "$want" ] || grep -q "chela-app: .*$want" "$T/stderr-$tag.log" || fail "$tag: no '$want' error on stderr"
  keepalive "$tag" "$pid" "$settle"
  case "$absence" in
    nostart)
      [ ! -e "$PIDFILE" ] || fail "$tag: chela was spawned although startup was refused"
      [ ! -e "$CHELA_APP_SMOKE_PORT_FILE" ] || fail "$tag: the bridge started although startup was refused"
      ;;
  esac
  grep -qi 'panic' "$T/stderr-$tag.log" && fail "$tag: app panicked"
  kill -TERM "$pid"; wait "$pid" 2>/dev/null
  APP=
  echo "smoke $tag ok"
}
# The child has read both startup messages but has not sent process_start. Keep it
# gated until the actual Tauri ExitRequested callback confirms it deferred exit.
startup_exit() {
  local tag=$1 action=$2 expected=$3 gate="$T/gate-$1" held="$T/held-$1" rendered="$T/rendered-$1" rc
  shift 3
  rm -f "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE" "$CHELA_APP_SMOKE_ACT_FILE" "$CHELA_APP_SMOKE_TOKEN_FILE"
  launch "$tag" FAKE_HANDSHAKE_GATE="$gate" CHELA_APP_SMOKE_HELD_EXIT_FILE="$held" CHELA_APP_SMOKE_DELIVERED_FILE="$rendered" "$@"
  local app=$APP
  waitfor "$PIDFILE" "" 60 || fail "$tag: startup never reached the handshake gate"
  local child; child=$(cat "$PIDFILE")
  alive "$child" || fail "$tag: child stopped before action"
  printf '%s\n' "$action" > "$CHELA_APP_SMOKE_ACT_FILE"
  if [ "$action" != terminal ]; then
    waitfor "$held" "held" 5 || fail "$tag: Tauri did not defer the exit"
    if [ "$action" = quit-twice ]; then
      waitfor "$T/stderr-$tag.log" "smoke held exit 9" 5 || fail "$tag: Tauri did not prevent the second exit"
    fi
    if ! alive "$app" || ! alive "$child"; then fail "$tag: exit was not held during startup"; fi
    touch "$gate"
  fi
  gone "$app" 70 || fail "$tag: app did not exit within the bound"
  wait "$app"; rc=$?
  [ "$rc" = "$expected" ] || fail "$tag: app exited with $rc, expected $expected"
  gone "$child" 10 || fail "$tag: startup left chela alive"
  [ ! -e "$CHELA_APP_SMOKE_PORT_FILE" ] || fail "$tag: cancelled startup opened chat"
  case "$tag" in
    startup-close|startup-replay) scan "$tag" ;;
    startup-failure)
      grep -qF 'startup failed during exit: unsupported chela version <address>' "$T/stderr-$tag.log" || fail "$tag: scrubbed startup reason missing"
      ! grep -qF 'fixture.invalid' "$T/stderr-$tag.log" || fail "$tag: unsanitized startup reason"
      [ ! -e "$rendered.ran" ] || fail "$tag: delivered a Setup error during exit" ;;
    startup-terminal)
      grep -qF 'startup failed during exit: chela startup cancelled for terminal exit' "$T/stderr-$tag.log" || fail "$tag: terminal event did not cancel startup"
      ! grep -qE 'could not stop startup child|did not drain before terminal exit' "$T/stderr-$tag.log" || fail "$tag: cleanup failed" ;;
  esac
  APP=
  echo "smoke $tag ok (exit $rc, child stopped)"
}
startup_exit startup-close close-setup 0
startup_exit startup-replay quit-twice 7
startup_exit startup-failure quit 0 FAKE_BAD_HANDSHAKE=1
startup_exit startup-terminal terminal 255 # Linux observes the low eight bits of i32::MAX.

# Wait for native hidden registration, then close Setup through Tauri's CloseRequested path.
rm -f "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE" "$CHELA_APP_SMOKE_ACT_FILE" "$CHELA_APP_SMOKE_TOKEN_FILE"
HIDDEN=$T/hidden
launch hidden-close CHELA_APP_SMOKE_HIDDEN_FILE="$HIDDEN"
waitfor "$HIDDEN" "registered hidden" 60 || fail "hidden-close: no native registration barrier"
CPID=$(cat "$PIDFILE")
alive "$CPID" || fail "hidden-close: child not running at the barrier"
printf '%s\n' close-setup > "$CHELA_APP_SMOKE_ACT_FILE"
gone "$APP" 100 || fail "hidden-close: app did not exit"
wait "$APP" || fail "hidden-close: app exited nonzero"
[ "$(cat "$HIDDEN.cancelled")" = hidden ] || fail "hidden-close: activation did not observe hidden Chat"
[ ! -e "$CHELA_APP_SMOKE_PORT_FILE" ] || fail "hidden-close: Chat activation published a port"
gone "$CPID" 10 || fail "hidden-close: child still alive"
scan hidden-close
APP=
echo "smoke hidden-close ok (Setup closed after registration, Chat stayed hidden, child stopped)"

# A native Tauri label collision must roll back the bridge and leave Setup visible.
rm -f "$PIDFILE" "$CHELA_APP_SMOKE_ACT_FILE" "$CHELA_APP_SMOKE_TOKEN_FILE"
D=$T/badchat-rendered
launch badchat CHELA_APP_SMOKE_FAIL_CHAT=1 CHELA_APP_SMOKE_DELIVERED_FILE="$D"
waitfor "$D" "could not open the chat window" 60 || fail "badchat: Setup did not render failure"
child=$(cat "$PIDFILE") || fail "badchat: no child PID"
alive "$APP" && gone "$child" 10 || fail "badchat: app exited or child survived"
printf '%s\n' quit > "$CHELA_APP_SMOKE_ACT_FILE"
gone "$APP" 100 && wait "$APP" || fail "badchat: app did not quit normally"
APP=
scan badchat
echo "smoke badchat ok (Setup rendered failure, bridge stopped)"

errcase badchela rendered "cannot start chela" "cannot start chela" 100 nostart CHELA_APP_CHELA=/nonexistent
errcase noconfig rendered "set CHELA_APP_CHELA" "set CHELA_APP_CHELA" 30 nostart -u CHELA_APP_CHELA
errcase nodiag rendered "diagnostics redaction could not be installed" "diagnostics redaction could not be installed" 50 nostart CHELA_APP_SMOKE_FAIL_DIAG=1

# Negative control: no #status on the page. The page's "eval ran" marker is the readiness signal; only
# then may "no rendered file" count. The reason must show up in the body fallback instead.
D=$T/delivered-nostatus.txt
rm -f "$D" "$D.ran" "$D.fallback"
launch nostatus -u CHELA_APP_CHELA CHELA_APP_SMOKE_DROP_STATUS=1 CHELA_APP_SMOKE_DELIVERED_FILE="$D"
ns=$APP
waitfor "$D.ran" "" 60 || fail "nostatus: the page never reported that its eval ran, so the control proved nothing"
alive "$ns" || fail "nostatus: app exited"
[ ! -e "$D" ] || fail "nostatus: a rendered file exists although #status was removed (the assertion does not depend on rendering)"
grep -qF "set CHELA_APP_CHELA" "$D.fallback" 2>/dev/null || fail "nostatus: the reason did not reach the body fallback"
kill -TERM "$ns"; wait "$ns" 2>/dev/null
APP=
echo "smoke nostatus ok (eval ran; no #status -> no rendered record, reason in the body fallback)"
echo "smoke all ok"
