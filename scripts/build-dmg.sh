#!/usr/bin/env bash
# Build a local, UNSIGNED Apple-silicon .dmg of the desktop app (roadmap item 1).
# Builds ui/dist, then bundles it into the .app with the Tauri CLI using tauri.dmg.conf.json
# (the base tauri.conf.json keeps bundling off, so `cargo run` / `cargo test` never need ui/dist).
# No signing identity, no notarization, nothing is uploaded. Output stays under target/.
set -euo pipefail

PNPM_VERSION=10.34.3
# Matches tauri 2.13.0 in desktop/src-tauri/Cargo.lock.
TAURI_CLI_VERSION=2.13.0

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "build-dmg.sh: macOS only" >&2
  exit 1
fi
if [[ "$(uname -m)" != "arm64" ]]; then
  echo "build-dmg.sh: Apple silicon (arm64) only" >&2
  exit 1
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tauri_dir="$root/desktop/src-tauri"
bundle_dir="$tauri_dir/target/release/bundle"

# Never sign or notarize with credentials that happen to be in the environment.
unset APPLE_SIGNING_IDENTITY APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD \
  APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH \
  TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD

echo "==> building the UI (ui/dist)"
(cd "$root/ui" &&
  npx -y "pnpm@$PNPM_VERSION" install --frozen-lockfile &&
  npx -y "pnpm@$PNPM_VERSION" run build)
if [[ ! -f "$root/ui/dist/index.html" ]]; then
  echo "build-dmg.sh: ui/dist/index.html is missing after the UI build" >&2
  exit 1
fi

# Old bundles would make the result ambiguous.
rm -rf "$bundle_dir/macos" "$bundle_dir/dmg"

echo "==> bundling the app and dmg (unsigned)"
# CI=true makes the dmg step skip its Finder AppleScript styling (no window pops up).
(cd "$tauri_dir" &&
  CI=true npx -y "@tauri-apps/cli@$TAURI_CLI_VERSION" build \
    --config tauri.dmg.conf.json --bundles app,dmg)

shopt -s nullglob
dmgs=("$bundle_dir"/dmg/*.dmg)
apps=("$bundle_dir"/macos/*.app)
if [[ ${#dmgs[@]} -ne 1 || ${#apps[@]} -ne 1 ]]; then
  echo "build-dmg.sh: expected one .app and one .dmg under $bundle_dir" >&2
  exit 1
fi
if [[ ! -f "${apps[0]}/Contents/Resources/ui/index.html" ]]; then
  echo "build-dmg.sh: the app bundle has no Contents/Resources/ui/index.html" >&2
  exit 1
fi

echo "==> done (unsigned; see README \"Install on macOS\")"
echo "app:    ${apps[0]}"
echo "dmg:    ${dmgs[0]}"
echo "size:   $(stat -f %z "${dmgs[0]}") bytes"
echo "sha256: $(shasum -a 256 "${dmgs[0]}" | cut -d' ' -f1)"
