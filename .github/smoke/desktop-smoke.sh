#!/usr/bin/env bash
# Desktop smoke (ubuntu, Xvfb, debug build). Run from desktop/src-tauri after `cargo build`;
# every arm needs the UI built (`pnpm build` in ui/) and SMOKE_UI_DIST=<repo>/ui/dist.
# Claims, each its own scenario:
#  close / quit  graceful: closing the chat window, or quitting, exits the app within 15 s
#                and removes chela. The fake chela ignores stdin EOF, so only the app's own
#                shutdown can remove it.
#  early         terminal intent before the Chat is shown, each at a known stage: Setup close
#                and quit while startup is pending (fake chela holds its handshake behind a
#                gate), and Setup close while the hidden Chat is registered (the app holds its
#                reveal). Exit 0 within 15 s, chela gone (the stop only; late callbacks: `late`).
#                Control: releasing the hold reveals the Chat (port file); the app and chela
#                survive the Setup handoff 2 s and serve healthz, then quit is clean.
#  late          a held (CHELA_APP_SMOKE_HOLD_READY/_REVEAL) callback released AFTER a quit (_KEEP holds
#                the exit after the real handler; Setup close: `early`). CHELA_APP_SMOKE_STATUS_FILE:
#                "stop exited" precedes "ready late" / "reveal ended" (absent before); one stop; no
#                "ready published", "chat build" or "reveal shown" after it, no port file, chela reaped.
#  roundtrip     native prompt/reply: the real built UI ($SMOKE_UI_DIST, exported for every arm) in the revealed
#                Chat; the debug script (CHELA_APP_SMOKE_ROUNDTRIP_FILE) types a fixed prompt into the
#                visible composer and clicks Send; the fake (FAKE_REPLY) receives exactly that prompt once
#                and replies. "roundtrip ok" only when the exact reply is rendered in the conversation;
#                then healthz/401, graceful quit, chela gone, token scan. Control: the same arm with a
#                different reply must end "roundtrip fail reply" (the predicate discriminates; it does
#                not show the wrong text was rendered — the green arm proves rendering).
#  file-only     the launch settings come from config.json, not the environment: an isolated absolute
#                XDG_CONFIG_HOME holds digital.goko.chela-app/config.json with exactly the three fields
#                (fake chela, a private project dir, model), the three core env overrides are unset, and
#                the UI bundle is injected independently. The real composer gets the app's fixed
#                reply ("roundtrip ok"; the file source is proven by the unset env: a failed file launch
#                has no port file), then graceful quit, chela reaped, token scan, and config.json is
#                byte-identical (startup never writes). Separate missing-file case (errcase file-missing):
#                the fixed "no settings: create config.json" diagnosis is RENDERED, no chela, no port
#                file, and the app created neither the file nor its own config directory.
#  backstop      abort cleanup of the file-only fake: FAKE_EOF_BACKSTOP (reply mode) exits it after a delay
#                once the app's stdin pipe closes. The arm SIGKILLs the app: the fake must still be alive
#                right after, and gone by itself within 10 s. The fileonly arm uses 20 s (> the 8 s before the kill),
#                so a normal quit can only pass through the app's own stop. No raw PID is kept.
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
#  #227 / rule #21: the page never gets the text. "Rendered" means the fixed code from run::reason_code
#                (`failed:<reason>[+stop_unconfirmed]`) in #status's data-status (or the body fallback);
#                the stderr checks keep the full scrubbed text.
#  theme-portal  private D-Bus portal signals: saved Dark, Light and legacy Dark hold at event
#                delivery (T1–T3); System follows the OS (T4). Quit closes the exact trace.
#                P1 samples the GTK preference after paint, not WebKit pixels. N1/N2 skip the hold
#                and reassert: wrong final GTK preference and wrong paint, with no echo.
#                Included in the full run; set CHELA_APP_SMOKE_ONLY=theme-portal to run it alone.
# Two parts, so CI can run them side by side (#583): CHELA_APP_SMOKE_PART=1 is theme-portal and the full-pipe
# regression, =2 is every scenario after them. Unset or empty runs everything; any other value fails.
# Rule: every assertion of ABSENCE runs only after a positive readiness signal from the code path under
# test, in the same run, and before the app is killed.
# Also: healthz, a no-token upgrade is 401, no token-shaped string in logs or webview data.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${RUNNER_TEMP:-/tmp}/chela-smoke.XXXXXXXX") || exit 1
BIN=target/debug/chela-app
SENV=() # extra `env` arguments for start() (e.g. -u VAR, NAME=value); empty = the exported environment
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
PART=${CHELA_APP_SMOKE_PART:-}
case "$PART" in "" | 1 | 2) ;; *) fail "CHELA_APP_SMOKE_PART is '$PART', want 1, 2 or empty" ;; esac
case "$PART:${CHELA_APP_SMOKE_ONLY:-}" in 2:?*) fail "part 2 does not hold the theme-portal arm" ;; esac
# Only a successful search with no match (grep exit 1) proves stderr is panic-free.
check_panic() {
  local rc=0
  grep -qi 'panic' "$T/stderr-$1.log" || rc=$?
  case "$rc" in
    0) fail "$1: app panicked" ;;
    1) return 0 ;;
    *) fail "$1: stderr panic inspection failed (grep exit $rc)" ;;
  esac
}
# Owned children: shell-owned $! pids not yet collected, keyed by pid. reg adds one; waitp is the only wait
# and retires the pid at once, so neither a later failing check nor the EXIT cleanup can signal a number the
# kernel may have reused. A child that was never collected (timeout/error) is still killed.
declare -A OWNED=()
reg() { OWNED[$1]=1; }
waitp() { local rc=0; wait "$1" || rc=$?; unset "OWNED[$1]"; return "$rc"; }
cleanup() { local p; for p in "${!OWNED[@]}"; do kill -KILL "$p" 2>/dev/null; done; }
trap cleanup EXIT

export CHELA_APP_CWD=$T CHELA_APP_MODEL=smoke-model
export PIDFILE=$T/chela.pid CHELA_APP_SMOKE_PORT_FILE=$T/port CHELA_APP_SMOKE_ACT_FILE=$T/act CHELA_APP_SMOKE_TOKEN_FILE=$T/tok
export CHELA_APP_CHELA=$HERE/fake-chela.sh
# The desktop app needs a usable UI bundle (#19 AC3): every positive arm launches with the real built UI.
[ -f "${SMOKE_UI_DIST:-}/index.html" ] || fail "no built UI at SMOKE_UI_DIST (every arm needs the desktop UI bundle)"
export CHELA_APP_UI_DIR=$SMOKE_UI_DIST

#  Both D-Bus commands and setsid are needed before either run mode starts.
command -v dbus-daemon >/dev/null || fail "theme-portal: dbus-daemon missing"
command -v dbus-send >/dev/null || fail "theme-portal: dbus-send missing"
command -v setsid >/dev/null || fail "theme-portal: setsid missing"

# Own Xvfb (not xvfb-run) so $! is the app's pid.
Xvfb -displayfd 3 -nolisten tcp -screen 0 1024x768x24 3>"$T/display" >"$T/xvfb.log" 2>&1 &
xvfb_pid=$!; reg "$xvfb_pid"
for _ in $(seq 50); do [ -s "$T/display" ] && break; sleep 0.1; done
IFS= read -r display_number <"$T/display" || fail "owned Xvfb did not publish a display"
[[ $display_number =~ ^[0-9]+$ ]] && kill -0 "$xvfb_pid" || fail "owned Xvfb did not come up"
export DISPLAY=":$display_number"
export LANGUAGE=en

# A zombie (exited, not yet reaped) counts as gone.
alive() { local s; s=$(ps -o stat= -p "$1" 2>/dev/null) || return 1; case "$s" in "" | Z*) return 1 ;; esac; }
# gone <pid> <tenths>: true when the pid is gone within the bound.
gone() { for _ in $(seq "$2"); do alive "$1" || return 0; sleep 0.1; done; return 1; }

# start <tag> [theme]: run the app (env from the caller), wait for the port, set APP PORT.
start() {
  local -a launcher=()
  if [ "${2:-}" = theme ]; then launcher=(setsid); fi
  rm -f "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE" "$CHELA_APP_SMOKE_ACT_FILE" "$CHELA_APP_SMOKE_TOKEN_FILE"
  env "${SENV[@]}" "${launcher[@]}" "$BIN" 2>"$T/stderr-$1.log" &
  APP=$!; reg "$APP"
  if [ "${2:-}" = theme ]; then theme_app=$APP; fi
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
  local targets=("$T/stderr-$1.log") d rc pd=0 cd=0
  for d in .config .local/share .cache; do
    [ -d "$HOME/$d/digital.goko.chela-app" ] && { targets+=("$HOME/$d/digital.goko.chela-app"); pd=$((pd + 1)); }
  done
  [ -z "${XCFG:-}" ] || [ ! -d "$XCFG" ] || { targets+=("$XCFG"); cd=$((cd + 1)); }
  [ -s "$CHELA_APP_SMOKE_TOKEN_FILE" ] || fail "$1: the smoke token file is empty (the exact-token scan would prove nothing)"
  rc=0; grep -raFq -f "$CHELA_APP_SMOKE_TOKEN_FILE" "${targets[@]}" || rc=$?
  [ "$rc" = 1 ] || fail "$1: exact session token found in app/profile/log files (grep rc $rc; 1 = clean)"
  rc=0; grep -rIEq '[A-Za-z0-9_-]{43}' "${targets[@]}" || rc=$?
  [ "$rc" = 1 ] || fail "$1: token-shaped string in a text file (grep rc $rc; 1 = clean)"
  # Scope actually scanned (counts only; a zero is an observed limit of this run, not an absence claim).
  echo "scan $1: profile_dirs=$pd isolated_config_dirs=$cd (plus the app stderr log)"
}

# The Linux debug binary exercises the same unconditional log site as a release build.
# This is not a packaged release run.
check_observed_stop() {
  local outcomes
  outcomes=$(grep '^chela-app: stop outcome: ' "$T/stderr-$1.log") ||
    fail "$1: could not read a stop outcome from stderr"
  [ "$outcomes" = 'chela-app: stop outcome: child exit observed' ] ||
    fail "$1: expected exactly one observed child exit diagnostic"
}

# graceful <tag> <close|quit>: act, then the app exits <=15 s with 0 and chela is removed.
graceful() {
  start "$1"; probe "$1"
  echo "$2" > "$CHELA_APP_SMOKE_ACT_FILE"
  gone "$APP" 150 || fail "$1: app still running 15 s after '$2'"
  waitp "$APP"; rc=$?
  [ "$rc" = 0 ] || fail "$1: app exited with $rc after '$2'"
  gone "$CPID" 50 || fail "$1: chela still alive 5 s after the app exited gracefully"
  check_observed_stop "$1"
  scan "$1"
  echo "smoke $1 ok (one observed child exit diagnostic)"
}

# waitfor <file> <fixed text|""> <seconds>: poll until the file exists (and contains the text).
waitfor() {
  for _ in $(seq "$3"); do
    if [ -n "$2" ]; then grep -qF "$2" "$1" 2>/dev/null && return 0; else [ -s "$1" ] && return 0; fi
    sleep 1
  done
  return 1
}

if [ "$PART" != 2 ]; then
# Run the theme arm first so a later scenario cannot mask its result.
[ -f "$HERE/desktop-theme-portal.sh" ] && [ -r "$HERE/desktop-theme-portal.sh" ] ||
  fail "theme-portal: could not source theme arm"
source "$HERE/desktop-theme-portal.sh" || fail "theme-portal: could not source theme arm"
if [ "${CHELA_APP_SMOKE_ONLY:-}" = theme-portal ]; then
  echo "smoke all ok (theme-portal only)"
  exit 0
fi

# The full-pipe regression has its own app, pipe and temporary files under the same Xvfb.
notice_scope=managed
[ "${CHELA_APP_LOCAL_MULTI_SMOKE:-}" != 1 ] || notice_scope=managed-multi
python3 "$HERE/full-stderr.py" "$BIN" "$T" "$notice_scope" ||
  fail "full-stderr: native Close/Quit regression"
fi # part 1
if [ "$PART" = 1 ]; then
  echo "smoke all ok (part 1 of 2)"
  exit 0
fi

graceful close close
graceful quit quit

# early <tag> <act> <stage: pending|hidden|release>: see the header.
early() {
  local tag=$1 act=$2 stage=$3 G=$T/gate-$1 H=$T/hold-$1 rc
  rm -f "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE" "$CHELA_APP_SMOKE_ACT_FILE" "$CHELA_APP_SMOKE_TOKEN_FILE" "$G" "$H" "$H.held"
  case "$stage" in
    pending) FAKE_GATE=$G "$BIN" 2>"$T/stderr-$tag.log" & ;;
    hidden | release) CHELA_APP_SMOKE_HOLD_REVEAL=$H "$BIN" 2>"$T/stderr-$tag.log" & ;;
    *) fail "$tag: bad stage" ;;
  esac
  APP=$!; reg "$APP"
  case "$stage" in
    pending) waitfor "$PIDFILE" "" 60 || fail "$tag: fake chela never reached its gate" ;;
    *) waitfor "$H.held" "" 60 || fail "$tag: the hidden chat window was never built"
       waitfor "$PIDFILE" "" 10 || fail "$tag: fake chela never wrote its pid" ;;
  esac
  CPID=$(cat "$PIDFILE" 2>/dev/null); [ -n "$CPID" ] || fail "$tag: no chela pid"
  alive "$CPID" || fail "$tag: fake chela not running"
  alive "$APP" || fail "$tag: app exited before '$act'"
  [ ! -e "$CHELA_APP_SMOKE_PORT_FILE" ] || fail "$tag: the chat window was shown before '$act'"
  if [ "$stage" = release ]; then
    touch "$H"
    waitfor "$CHELA_APP_SMOKE_PORT_FILE" "" 30 || fail "$tag: releasing the hold never revealed the chat"
    keepalive "$tag" "$APP" 20; alive "$CPID" || fail "$tag: chela died at the Setup handoff"
    PORT=$(cat "$CHELA_APP_SMOKE_PORT_FILE"); probe "$tag"
  fi
  echo "$act" > "$CHELA_APP_SMOKE_ACT_FILE"
  gone "$APP" 150 || fail "$tag: app still running 15 s after '$act'"
  waitp "$APP"; rc=$?
  [ "$rc" = 0 ] || fail "$tag: app exited with $rc after '$act'"
  gone "$CPID" 50 || fail "$tag: chela still alive 5 s after the app exited"
  if [ "$stage" != release ]; then
    [ ! -e "$CHELA_APP_SMOKE_PORT_FILE" ] || fail "$tag: the chat window was shown after '$act'"
  fi
  check_panic "$tag"
  echo "smoke $tag ok"
}

# Negative control: with the stop wiring skipped chela must outlive the app.
CHELA_APP_SMOKE_SKIP_STOP=1 start negative; probe negative
echo close > "$CHELA_APP_SMOKE_ACT_FILE"
gone "$APP" 150 || fail "negative: app still running"
waitp "$APP" 2>/dev/null
sleep 2
alive "$CPID" || fail "negative: chela exited WITHOUT the stop wiring; the graceful check cannot tell"
kill -KILL "$CPID" 2>/dev/null
echo "smoke negative ok (chela survived with the stop wiring skipped)"

# Hard kill is a separate claim: the EOF fallback only.
FAKE_EXIT_ON_EOF=1 start hardkill
kill -KILL "$APP"; waitp "$APP" 2>/dev/null
gone "$CPID" 50 || fail "hardkill: chela still alive 5 s after SIGKILL to the app (EOF fallback)"
echo "smoke hardkill ok (EOF fallback; no claim about graceful shutdown)"

# Errors stay on screen as a sanitized stderr line and never take the app down.
# keepalive <tag> <pid> <tenths>: the app must stay up for the whole window.
keepalive() { for _ in $(seq "$3"); do alive "$2" || fail "$1: app exited"; sleep 0.1; done; }
early pending-setup close-setup pending
early pending-quit quit pending
early hidden-setup close-setup hidden
early hidden-release quit release

# line <file> <fixed line>: its first line number, or empty.
line() { grep -nxF "$2" "$1" 2>/dev/null | head -1 | cut -d: -f1; }
# late <tag> <arm: ready|reveal>: see the header.
late() {
  local tag=$1 arm=$2 S=$T/status-$1 H=$T/hold-$1 var want pre bad
  var=CHELA_APP_SMOKE_HOLD_READY want="ready late" pre=""
  [ "$arm" = ready ] || var=CHELA_APP_SMOKE_HOLD_REVEAL want="reveal ended" pre=$'ready published\nchat build'
  rm -f "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE" "$CHELA_APP_SMOKE_ACT_FILE" "$S" "$H" "$H.held"
  env "$var=$H" CHELA_APP_SMOKE_KEEP=1 CHELA_APP_SMOKE_STATUS_FILE="$S" "$BIN" 2>"$T/stderr-$tag.log" &
  APP=$!; reg "$APP"
  waitfor "$H.held" "" 60 || fail "$tag: the $arm callback was never held"
  waitfor "$PIDFILE" "" 10 || fail "$tag: fake chela never wrote its pid"
  CPID=$(cat "$PIDFILE"); alive "$CPID" || fail "$tag: fake chela not running"
  [ "$(cat "$S" 2>/dev/null)" = "$pre" ] || fail "$tag: unexpected status before the quit"
  echo quit > "$CHELA_APP_SMOKE_ACT_FILE"
  waitfor "$S" "stop exited" 15 || fail "$tag: the quit did not record an observed stop"
  [ ! -e "/proc/$CPID" ] || fail "$tag: chela not reaped (still in /proc) after its observed stop"
  [ -z "$(line "$S" "$want")" ] || fail "$tag: a decision line before the release (control)"
  touch "$H"
  waitfor "$S" "$want" 15 || fail "$tag: the released $arm callback never reached the app loop"
  sleep 2; kill -TERM "$APP"; waitp "$APP" 2>/dev/null # settle: a follow-up callback would land
  [ "$(grep -c '^stop ' "$S")" = 1 ] || fail "$tag: expected exactly one stop line"
  bad=$(tail -n +"$(line "$S" "stop exited")" "$S" | grep -xF -e "ready published" -e "chat build" -e "reveal shown" | head -1)
  [ -z "$bad" ] || fail "$tag: '$bad' after terminal intent" # every line after the stop, not a first occurrence
  [ ! -e "$CHELA_APP_SMOKE_PORT_FILE" ] || fail "$tag: the chat window was shown"
  check_panic "$tag"
  check_observed_stop "$tag"
  [ "$(line "$S" "stop exited")" -lt "$(line "$S" "$want")" ] || fail "$tag: the $arm callback decided before the stop was recorded"
  echo "smoke $tag ok ($(tr '\n' ';' < "$S"))"
}
late late-ready ready
late late-reveal reveal

# roundtrip <tag> <reply the fake sends> <expected outcome>: see the header.
roundtrip() {
  local tag=$1 R=$T/rt-$1 F=$T/seen-$1 rc got seen
  rm -f "$R" "$F"
  CHELA_APP_SMOKE_ROUNDTRIP_FILE=$R FAKE_PROMPT="native round-trip ping" \
    FAKE_REPLY=$2 FAKE_SEEN=$F start "$tag"
  probe "$tag"
  waitfor "$R" "" 90 || fail "$tag: no round-trip outcome within 90 s"
  got=$(cat "$R") seen=$(tr '\n' ' ' < "$F" 2>/dev/null)
  [ "$got" = "$3" ] || fail "$tag: round trip ended '$got', want '$3' (fake saw: '${seen% }')"
  [ "${seen% }" = "prompt ok" ] || fail "$tag: the fake saw '${seen% }', want exactly one 'prompt ok'"
  echo quit > "$CHELA_APP_SMOKE_ACT_FILE"
  gone "$APP" 150 || fail "$tag: app still running 15 s after 'quit'"
  waitp "$APP"; rc=$?
  [ "$rc" = 0 ] || fail "$tag: app exited with $rc after 'quit'"
  gone "$CPID" 50 || fail "$tag: chela still alive 5 s after the app exited gracefully"
  scan "$tag"
  echo "smoke $tag ok ($got)"
}
roundtrip roundtrip "native round-trip pong 7f3a" "roundtrip ok"
roundtrip roundtrip-wrong "native round-trip pong 0000" "roundtrip fail reply"

# File-only startup: same real WebView harness, settings from config.json only (see the header).
CFGDIR=digital.goko.chela-app
XCFG=$T/xdg-fileonly; FOPROJ=$T/fileonly-project
rm -rf "$XCFG" "$FOPROJ"; mkdir -p "$XCFG/$CFGDIR" "$FOPROJ"; chmod 700 "$FOPROJ"
# cfgjson <executable> <working directory>: the record, JSON-encoded by jq (paths may hold quotes or backslashes).
cfgjson() { jq -n --arg e "$1" --arg w "$2" '{executable: $e, working_directory: $w, model: "smoke-model"}'; }
odd='/tmp/a"b\\c d'
[ "$(cfgjson "$odd" /w | jq -r .executable)" = "$odd" ] || fail "cfgjson: a path with a quote and a backslash did not round-trip"
cfgjson "$HERE/fake-chela.sh" "$FOPROJ" > "$XCFG/$CFGDIR/config.json"
CFGSUM=$(sha256sum < "$XCFG/$CFGDIR/config.json")
# FAKE_EOF_BACKSTOP (20 s > the 8 s the app gives chela before killing it) only cleans up after an abort; the normal quit must reap first.
SENV=(-u CHELA_APP_CHELA -u CHELA_APP_CWD -u CHELA_APP_MODEL "XDG_CONFIG_HOME=$XCFG" FAKE_EOF_BACKSTOP=20)
roundtrip fileonly "native round-trip pong 7f3a" "roundtrip ok"
SENV=()
[ "$(sha256sum < "$XCFG/$CFGDIR/config.json")" = "$CFGSUM" ] || fail "fileonly: config.json changed during startup"
[ "$(ls -A "$XCFG/$CFGDIR")" = config.json ] || fail "fileonly: the app created other files in its config dir"
XCFG=

# backstop: the abort path of the file-only fake. After SIGKILL to the app its pipe closes; the fake must
# outlive that by its delay (so the backstop cannot stand in for the app's own reap), then exit by itself.
FAKE_REPLY=x FAKE_PROMPT=x FAKE_SEEN=$T/seen-backstop FAKE_EOF_BACKSTOP=4 start backstop
kill -KILL "$APP"; waitp "$APP" 2>/dev/null
for _ in $(seq 20); do alive "$CPID" || fail "backstop: the fake exited within 2 s of the app dying (the 4 s delay is what keeps it from standing in for the app's reap)"; sleep 0.1; done
gone "$CPID" 100 || fail "backstop: the fake outlived its backstop 10 s after the app died"
echo "smoke backstop ok (the fake exited by itself after the app's pipe closed)"

# errcase <tag> <ready: rendered|port> <expected stderr text> <expected rendered text> <settle tenths> <absence: none|nostart|setup-close> <env...>
#  ready=rendered  wait for the page's rendered readback (the error reached the visible page)
#  ready=port      wait for the bridge port file (the bridge started and the chat window was built)
#                  (no scenario uses it today; kept so a started-bridge case can be added)
#  absence=nostart after readiness + settle, still running: no chela pid file and no port file
#  absence=setup-close  nostart, plus no token marker; then the user closes Setup and the app exits 0 (no kill)
errcase() {
  local tag=$1 ready=$2 want=$3 dwant=$4 settle=$5 absence=$6; shift 6
  local D="$T/delivered-$tag.txt"
  # The act watcher is armed from launch: a stale act from an earlier scenario must not fire.
  rm -f "$D" "$D.ran" "$D.fallback" "$PIDFILE" "$CHELA_APP_SMOKE_PORT_FILE" "$CHELA_APP_SMOKE_ACT_FILE" "$CHELA_APP_SMOKE_TOKEN_FILE"
  env "$@" CHELA_APP_SMOKE_DELIVERED_FILE="$D" "$BIN" 2>"$T/stderr-$tag.log" &
  local pid=$! reaped=; reg "$pid"
  # Startup under xvfb can take tens of seconds, so wait for the readiness signal, not a fixed sleep.
  case "$ready" in
    rendered) waitfor "$D" "$dwant" 60 || fail "$tag: '$dwant' was never rendered on the setup page" ;;
    port) waitfor "$CHELA_APP_SMOKE_PORT_FILE" "" 60 || fail "$tag: the bridge never started (no port file within 60 s)" ;;
    *) fail "$tag: bad ready mode" ;;
  esac
  if [ -n "$want" ]; then
    # Another app warning may precede the asynchronously written Setup diagnostic.
    local found=
    for _ in $(seq 5); do
      if (set -o pipefail; grep -F 'chela-app: ' "$T/stderr-$tag.log" | grep -F -- "$want" >/dev/null); then
        found=1
        break
      fi
      sleep 1
    done
    [ -n "$found" ] || fail "$tag: no '$want' error on stderr"
  fi
  keepalive "$tag" "$pid" "$settle"
  case "$absence" in
    nostart | setup-close)
      [ ! -e "$PIDFILE" ] || fail "$tag: chela was spawned although startup was refused"
      [ ! -e "$CHELA_APP_SMOKE_PORT_FILE" ] || fail "$tag: the bridge started although startup was refused"
      [ "$absence" = nostart ] || {
        [ ! -e "$CHELA_APP_SMOKE_TOKEN_FILE" ] || fail "$tag: a launch token marker exists although startup was refused"
        # Normal user close: Setup closes, the app exits 0 on its own (no signal).
        echo close-setup > "$CHELA_APP_SMOKE_ACT_FILE"
        gone "$pid" 100 || fail "$tag: the app is still running 10 s after Setup was closed"
        # waitp collects the status and retires the pid before any check, so a nonzero exit is not followed by a signal.
        waitp "$pid"; local rc=$?; reaped=1
        [ "$rc" = 0 ] || fail "$tag: the app exited with $rc after Setup was closed"
      }
      ;;
    none) ;;
    *) fail "$tag: bad absence mode '$absence'" ;;
  esac
  if [ -z "$reaped" ]; then
    kill -TERM "$pid"; waitp "$pid" 2>/dev/null
  fi
  check_panic "$tag"
  if [ -n "$reaped" ]; then
    echo "smoke $tag ok (Setup close exit 0)"
  else
    echo "smoke $tag ok"
  fi
}
errcase badchela rendered "cannot start chela" "failed:chela_cannot_start" 100 setup-close CHELA_APP_CHELA=/nonexistent
# File-only, no file: an isolated empty config home. The distinct file-source diagnosis is rendered, no
# chela, and the app creates neither config.json nor its directory.
XEMPTY=$T/xdg-empty; rm -rf "$XEMPTY"; mkdir -p "$XEMPTY"
errcase file-missing rendered "no settings: create config.json" "failed:settings_missing" 30 setup-close \
  -u CHELA_APP_CHELA -u CHELA_APP_CWD -u CHELA_APP_MODEL "XDG_CONFIG_HOME=$XEMPTY"
[ ! -e "$XEMPTY/$CFGDIR" ] || fail "file-missing: the app created its config dir or config.json"
# Present but empty model with valid executable, working directory and the real built UI.
PARTIAL='set CHELA_APP_CHELA, CHELA_APP_CWD and CHELA_APP_MODEL together, or none of them to use config.json (a partial or empty override is not combined with the file)'
errcase empty-model rendered "$PARTIAL" "failed:settings_partial" 30 setup-close CHELA_APP_MODEL=
errcase noconfig rendered "set CHELA_APP_CHELA" "failed:settings_partial" 30 nostart -u CHELA_APP_CHELA
# chela exits before its handshake: the readiness failure ends the attempt and is RENDERED.
errcase earlyexit rendered "stdout closed before process_start" "failed:chela_ended" 50 none FAKE_EXIT_EARLY=1
# Unusable UI bundle (#19 AC3): Setup shows the fixed diagnostic, nothing starts, the user can close it.
# Positive control for the guard being the cause: every other arm runs with the real bundle (above).
errcase noui-absent rendered "needs the built UI" "failed:ui_missing" 30 setup-close -u CHELA_APP_UI_DIR
mkdir -p "$T/emptyui" "$T/dirindex/index.html"
errcase noui-missing-index rendered "needs the built UI" "failed:ui_missing" 30 setup-close CHELA_APP_UI_DIR="$T/emptyui"
errcase noui-dir-index rendered "needs the built UI" "failed:ui_missing" 30 setup-close CHELA_APP_UI_DIR="$T/dirindex"
errcase nodiag rendered "diagnostics redaction could not be installed" "failed:app_init" 50 nostart CHELA_APP_SMOKE_FAIL_DIAG=1

# Negative control: no #status on the page. The page's "eval ran" marker is the readiness signal; only
# then may "no rendered file" count. The reason must show up in the body fallback instead.
D=$T/delivered-nostatus.txt
rm -f "$D" "$D.ran" "$D.fallback" "$CHELA_APP_SMOKE_ACT_FILE"
env -u CHELA_APP_CHELA CHELA_APP_SMOKE_DROP_STATUS=1 CHELA_APP_SMOKE_DELIVERED_FILE="$D" "$BIN" 2>"$T/stderr-nostatus.log" &
ns=$!; reg "$ns"
waitfor "$D.ran" "" 60 || fail "nostatus: the page never reported that its eval ran, so the control proved nothing"
alive "$ns" || fail "nostatus: app exited"
[ ! -e "$D" ] || fail "nostatus: a rendered file exists although #status was removed (the assertion does not depend on rendering)"
grep -qF "failed:settings_partial" "$D.fallback" 2>/dev/null || fail "nostatus: the reason code did not reach the body fallback"
kill -TERM "$ns"; waitp "$ns" 2>/dev/null
echo "smoke nostatus ok (eval ran; no #status -> no rendered record, reason in the body fallback)"
# reload regression (last, so every earlier control has run): after the first round trip the app requests two
# genuine fragment-free location.reload() calls (the script never edits query or fragment) and, after each, needs
# a fresh document plus a distinct exact prompt/reply. Outcome line: reload ok | reload<N> fail
# mark|request|document|ready|send|reply. The run must end with "reload ok"; on any other outcome the app
# is still quit and the synthetic child reaped, and the config scanned, BEFORE the arm is marked red.
[ -f "${SMOKE_UI_DIST:-}/index.html" ] || fail "reload: no built UI at SMOKE_UI_DIST"
RR=$T/rt-reload; RL=$T/rl-reload; RF=$T/seen-reload; rm -f "$RR" "$RL" "$RF"
CHELA_APP_UI_DIR=$SMOKE_UI_DIST CHELA_APP_SMOKE_ROUNDTRIP_FILE=$RR CHELA_APP_SMOKE_RELOAD_FILE=$RL \
  FAKE_PROMPT="native round-trip ping" FAKE_REPLY="native round-trip pong 7f3a" \
  FAKE_PROMPT2="native reload ping 1" FAKE_REPLY2="native reload pong 4b9e" \
  FAKE_PROMPT3="native reload ping 2" FAKE_REPLY3="native reload pong 8d27" FAKE_SEEN=$RF FAKE_EOF_BACKSTOP=20 start reload
probe reload
waitfor "$RR" "" 90 || fail "reload: no round-trip outcome within 90 s"
[ "$(cat "$RR")" = "roundtrip ok" ] || fail "reload: the first round trip ended '$(cat "$RR")'"
waitfor "$RL" "" 200 || fail "reload: no reload outcome within 200 s"
got=$(cat "$RL") seen=$(tr '\n' ' ' < "$RF" 2>/dev/null)
echo "smoke reload observed: '$got' (fake saw: '${seen% }')"
echo quit > "$CHELA_APP_SMOKE_ACT_FILE"
gone "$APP" 150 || fail "reload: app still running 15 s after 'quit' (observed '$got')"
waitp "$APP"; rc=$?
[ "$rc" = 0 ] || fail "reload: app exited with $rc after 'quit' (observed '$got')"
gone "$CPID" 50 || fail "reload: chela still alive 5 s after the app exited (observed '$got')"
scan reload
[ "$got" = "reload ok" ] || fail "reload: ended '$got', want 'reload ok' (fake saw: '${seen% }')"
[ "${seen% }" = "prompt ok prompt2 ok prompt3 ok" ] || fail "reload: the fake saw '${seen% }', want 'prompt ok prompt2 ok prompt3 ok'"
echo "smoke reload ok ($got)"
if [ "${CHELA_APP_LOCAL_MULTI_SMOKE:-}" = 1 ]; then
  source "$HERE/desktop-multiple-tasks.sh"
fi
echo "smoke all ok${PART:+ (part $PART of 2)}"
