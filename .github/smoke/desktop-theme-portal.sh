#!/usr/bin/env bash
# Sourced by desktop-smoke.sh, with its Xvfb and app lifecycle helpers.

# start launches the theme app in its own session so teardown owns the fake too,
# even if startup fails before the PID marker. Non-interactive Bash has job control off,
# so setsid execs the app in place and $! is also the new process group ID.
theme_app=
theme_cleanup() {
  if [ -n "$theme_app" ]; then
    if alive "$theme_app"; then
      echo quit >"$CHELA_APP_SMOKE_ACT_FILE" && gone "$theme_app" 100
    fi
    # A failed/ignored Quit can leave the fixture behind. Signal only the private
    # group, never a possibly stale PID from the fixture's marker file.
    kill -KILL -- "-$theme_app" 2>/dev/null || :
  fi
  cleanup
}
trap theme_cleanup EXIT
# No service directories: the portal's initial Settings.Read cannot activate a host service.
cat >"$T/theme-bus.conf" <<EOF || fail "theme-portal: could not write private bus configuration"
<busconfig>
  <type>session</type>
  <listen>unix:dir=$T</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
EOF
dbus-daemon --nofork --config-file="$T/theme-bus.conf" --print-address=3 \
  3>"$T/theme-bus" 2>"$T/theme-bus.log" &
theme_bus_pid=$!; reg "$theme_bus_pid"
waitfor "$T/theme-bus" "" 10 || fail "theme-portal: private bus did not publish readiness"
IFS= read -r BUS <"$T/theme-bus" || fail "theme-portal: could not read private bus readiness"

portal() {
  dbus-send --bus="$BUS" --type=signal /org/freedesktop/portal/desktop \
    org.freedesktop.portal.Settings.SettingChanged string:org.freedesktop.appearance \
    string:color-scheme "variant:uint32:$1" || fail "theme-portal: could not send portal signal"
}

# theme_case <tag> <saved|-> <skip:0|1> <final gtk> <portal value, expected lines...>...
# Each portal step starts with 1 or 2, followed by its ordered trace ending in the readiness line.
theme_case() {
  local tag=$1 saved=$2 skip=$3 final=$4 XCFG=$T/xdg-theme-$1 S=$T/theme-status-$1
  local value terminal expected actual last rc follows=0
  local -a SENV=() want=() got=()
  shift 4
  # Nothing saved follows the computer exactly like System (#387): no fixed theme to watch the paint against.
  if [ "$saved" = system ] || [ "$saved" = - ]; then follows=1; fi
  mkdir -p "$XCFG" || fail "$tag: could not create isolated config home"
  if [ "$saved" != - ]; then
    mkdir -p "$XCFG/digital.goko.chela-app" || fail "$tag: could not create preference directory"
    printf '{"version":1,"theme":"%s"}\n' "$saved" >"$XCFG/digital.goko.chela-app/preferences.json" ||
      fail "$tag: could not seed fixture preference"
  fi
  SENV=(-u CHELA_APP_SMOKE_SKIP_THEME_REASSERT "XDG_CONFIG_HOME=$XCFG" "DBUS_SESSION_BUS_ADDRESS=$BUS"
    CHELA_APP_SMOKE_THEME_TRACE=1 "CHELA_APP_SMOKE_STATUS_FILE=$S")
  if [ "$skip" = 1 ]; then SENV+=(CHELA_APP_SMOKE_SKIP_THEME_REASSERT=1); fi
  start "$tag" theme; probe "$tag"
  waitfor "$S" "reveal shown" 60 || fail "$tag: no chat reveal marker"
  if [ "$follows" = 0 ]; then
    waitfor "$S" "theme paint watch on" 30 || fail "$tag: no chat frame-clock watcher"
  fi
  while [ "$#" -gt 0 ]; do
    value=$1; shift
    terminal=
    while [[ ${1:-} == 'theme event '* ]]; do
      terminal=$1; want+=("$1"); shift
    done
    [ -n "$terminal" ] || fail "$tag: missing expected trace step"
    portal "$value"
    if ! waitfor "$S" "$terminal" 30; then
      [ "$skip" = 0 ] || fail "$tag: control: skipped reassert was not observed; the arm cannot tell"
      fail "$tag: missing expected terminal trace: $terminal"
    fi
  done
  if [ "$skip" = 1 ]; then
    waitfor "$S" "theme paint wrong" 30 || fail "$tag: control: wrong-preference paint was not observed; the arm cannot tell"
  fi
  echo quit >"$CHELA_APP_SMOKE_ACT_FILE" || fail "$tag: could not request Quit"
  gone "$APP" 100 || fail "$tag: app did not quit"
  waitp "$APP" || fail "$tag: app exited nonzero"
  gone "$CPID" 50 || fail "$tag: fake chela still running after Quit"
  theme_app=
  scan "$tag"

  # Quit is the barrier: check the entire trace, not just the lines that unblocked each step.
  actual=$(grep '^theme event ' "$S") || fail "$tag: no readable theme event trace"
  mapfile -t got <<<"$actual"
  last=${got[-1]}
  if [ "$skip" = 1 ] && [[ $last != *" gtk=$final" ]]; then
    fail "$tag: control: wrong final GTK preference was not observed; the arm cannot tell"
  fi
  expected=$(printf '%s\n' "${want[@]}")
  [ "$actual" = "$expected" ] || fail "$tag: unexpected theme event sequence"
  [[ $last == *" gtk=$final" ]] || fail "$tag: unexpected final GTK preference"
  if [ "$follows" = 0 ] && [ "$skip" = 0 ]; then
    rc=0; grep -Fxq 'theme paint wrong' "$S" || rc=$?
    case $rc in
      0) fail "$tag: chat painted with the wrong GTK preference" ;;
      1) ;;
      *) fail "$tag: could not inspect paint trace" ;;
    esac
  fi
  echo "smoke $tag ok"
}

# T1–T2: GTK holds the saved theme even at event delivery (#308); exact reassert echo and no wrong paint.
theme_case theme-dark dark 0 dark 2 \
  'theme event light reassert-dark gtk=dark' 'theme event dark none gtk=dark'
theme_case theme-light light 0 light 1 \
  'theme event dark reassert-light gtk=light' 'theme event light none gtk=light'
# T4/T5: System, and nothing saved (which follows the computer the same way, #387): both portal changes
# update the background, with no reassert echo and no fixed-theme paint watcher.
theme_case theme-default - 0 light \
  1 'theme event dark background-dark gtk=dark' 2 'theme event light background-light gtk=light'
theme_case theme-system system 0 light \
  1 'theme event dark background-dark gtk=dark' 2 'theme event light background-light gtk=light'
# N1/N2: no echo, wrong final preference, and a real wrong-preference paint.
theme_case theme-noreassert dark 1 light 2 'theme event light reassert-dark-skipped gtk=light'

kill -TERM "$theme_bus_pid" || fail "theme-portal: could not stop private bus"
waitp "$theme_bus_pid" || fail "theme-portal: private bus exited nonzero"
trap cleanup EXIT
echo "smoke theme-portal ok (4 cases + 2 controls)"
