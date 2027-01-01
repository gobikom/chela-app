#!/usr/bin/env bash
# Local lint of what CI lints, plus what CI does not: the release profile (#365) and, on request,
# Linux clippy in Docker (#440; the desktop workflow also lints on Linux, on pull requests and nightly).
# Steps, each reported PASS / FAIL (a failure does not stop the later steps):
#   1  clippy debug    bridge + desktop/src-tauri   cargo clippy --locked --all-targets -- -D warnings
#   2  clippy release  bridge + desktop/src-tauri   the same with --release
#   3  ui checks       ui/                          tsc --noEmit, then eslint, as separate steps (needs ui/node_modules)
#   4  clippy linux    --linux only                 Docker rust:1.99.1-bookworm, debug and release
# Usage: scripts/lint-all.sh [--linux]
# Exit 0 only when every step that ran passed. Nothing is committed, signed or uploaded.
set -euo pipefail

RUST_IMAGE=rust:1.99.1-bookworm
# The webkit/gtk packages desktop.yml installs on Linux.
LINUX_PACKAGES="libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev patchelf xvfb"

linux=0
for arg in "$@"; do
  case "$arg" in
    --linux) linux=1 ;;
    -h | --help) sed -n '2,10p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "lint-all.sh: unknown option '$arg' (use --linux)" >&2; exit 2 ;;
  esac
done

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
results=()
failed=0

# step <name> <command...>: run in the current directory, record PASS or FAIL.
step() {
  local name="$1"
  shift
  echo "==> $name"
  if "$@"; then
    results+=("PASS  $name")
  else
    results+=("FAIL  $name")
    failed=1
  fi
}

clippy() { # <dir> <extra cargo flags...>
  local dir="$1"
  shift
  (cd "$root/$dir" && cargo clippy --locked "$@" --all-targets -- -D warnings)
}

ui_tsc() {
  [[ -d "$root/ui/node_modules" ]] || { echo "lint-all.sh: ui/node_modules is missing (run pnpm install in ui/)" >&2; return 1; }
  (cd "$root/ui" && node node_modules/typescript/bin/tsc --noEmit -p .)
}

ui_eslint() {
  [[ -d "$root/ui/node_modules" ]] || { echo "lint-all.sh: ui/node_modules is missing (run pnpm install in ui/)" >&2; return 1; }
  (cd "$root/ui" && node node_modules/eslint/bin/eslint.js .)
}

linux_clippy() {
  if ! command -v docker >/dev/null; then
    echo "lint-all.sh: docker is not installed" >&2
    return 1
  fi
  # Colima keeps its socket outside the default path; use it only when DOCKER_HOST is not set.
  if [[ -z "${DOCKER_HOST:-}" && -S "$HOME/.colima/default/docker.sock" ]]; then
    export DOCKER_HOST="unix://$HOME/.colima/default/docker.sock"
  fi
  if ! docker info >/dev/null 2>&1; then
    echo "lint-all.sh: the Docker daemon is not reachable (start it, e.g. colima start)" >&2
    return 1
  fi
  # The repo is mounted read-only and copied (tar, as cp -a would) into the container without the host's target
  # directories or node_modules, so nothing host-built is reused and nothing is written back.
  docker run --rm -v "$root:/src:ro" "$RUST_IMAGE" bash -euo pipefail -c '
    apt-get update -qq >/dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq '"$LINUX_PACKAGES"' >/dev/null
    rustup component add clippy >/dev/null 2>&1
    mkdir /work
    tar -C /src --exclude=.git --exclude=target --exclude=node_modules -cf - . | tar -C /work -xf -
    # All four runs happen; the step fails at the end if any did.
    rc=0
    for dir in bridge desktop/src-tauri; do
      for profile in "" "--release"; do
        echo "--> linux clippy $dir $profile"
        (cd "/work/$dir" && cargo clippy --locked $profile --all-targets -- -D warnings) || rc=1
      done
    done
    exit $rc
  '
}

step "clippy debug: bridge" clippy bridge
step "clippy debug: desktop" clippy desktop/src-tauri
step "clippy release: bridge" clippy bridge --release
step "clippy release: desktop" clippy desktop/src-tauri --release
step "ui: tsc" ui_tsc
step "ui: eslint" ui_eslint
if [[ "$linux" == 1 ]]; then
  step "clippy linux (docker, debug + release)" linux_clippy
fi

echo
echo "==> summary"
printf '%s\n' "${results[@]}"
if [[ "$failed" == 0 ]]; then
  echo "lint-all.sh: PASS"
else
  echo "lint-all.sh: FAIL" >&2
  exit 1
fi
