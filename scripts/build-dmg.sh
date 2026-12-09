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
# Non-interactive: CI=true and no node_modules purge prompt (a node_modules made by another
# pnpm run is purged and reinstalled instead of asking).
(cd "$root/ui" &&
  CI=true npx -y "pnpm@$PNPM_VERSION" install --frozen-lockfile --config.confirm-modules-purge=false &&
  npx -y "pnpm@$PNPM_VERSION" run build)
if [[ ! -f "$root/ui/dist/index.html" ]]; then
  echo "build-dmg.sh: ui/dist/index.html is missing after the UI build" >&2
  exit 1
fi

# Detach disk images that an earlier, interrupted run left mounted: only images whose backing file
# is inside our own target/release/bundle folder (never a chela-app volume from elsewhere, such as
# a downloaded copy). Then remove the dmg step's leftover temp images (rw.*.dmg).
cleanup_dmg_leftovers() {
  local image="" line dev
  while IFS= read -r line; do
    case "$line" in
      image-path*) image="${line#*: }" ;;
      /dev/disk*)
        if [[ -n "$image" && "$image" == "$bundle_dir"/* ]]; then
          dev="${line%%[[:space:]]*}"
          echo "    detaching a leftover image of this script: ${image##*/}"
          hdiutil detach "$dev" -quiet || hdiutil detach "$dev" -force -quiet || true
          image=""
        fi
        ;;
      =*) image="" ;;
    esac
  done < <(hdiutil info)
  rm -f "$bundle_dir"/dmg/rw.*.dmg "$bundle_dir"/macos/rw.*.dmg
}

# Fallback dmg without mounting anything: `hdiutil create -srcfolder` (used by Tauri's dmg step)
# mounts a temporary, browsable volume and then often cannot unmount it ("Resource busy": the
# system starts indexing or scanning the new volume). `makehybrid` writes the image directly from
# a staging folder (the app + an Applications link), then `convert` compresses it. Same file name
# as Tauri's; no custom volume icon.
make_dmg_without_mount() {
  local app="$1" version name work
  version="$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")"
  name="chela-app_${version}_aarch64.dmg"
  work="$(mktemp -d)"
  mkdir "$work/stage"
  ditto "$app" "$work/stage/${app##*/}"
  ln -s /Applications "$work/stage/Applications"
  mkdir -p "$bundle_dir/dmg"
  rm -f "$bundle_dir/dmg/$name"
  if hdiutil makehybrid -quiet -hfs -hfs-volume-name chela-app -default-volume-name chela-app \
    -o "$work/image.dmg" "$work/stage" &&
    hdiutil convert -quiet "$work/image.dmg" -format UDZO -o "$bundle_dir/dmg/$name"; then
    rm -rf "$work"
    return 0
  fi
  rm -rf "$work"
  return 1
}

cleanup_dmg_leftovers
# Old bundles would make the result ambiguous.
rm -rf "$bundle_dir/macos" "$bundle_dir/dmg"

tauri() {
  (cd "$tauri_dir" && npx -y "@tauri-apps/cli@$TAURI_CLI_VERSION" "$@" --config tauri.dmg.conf.json)
}

echo "==> bundling the app and dmg (unsigned)"
# CI=true makes the dmg step skip its Finder AppleScript styling (no window pops up).
if ! CI=true tauri build --bundles app,dmg; then
  # Tauri's dmg step failed (typically hdiutil "Resource busy", see make_dmg_without_mount).
  # If the app was built, clean up and retry the dmg once without mounting anything.
  shopt -s nullglob
  built=("$bundle_dir"/macos/*.app)
  shopt -u nullglob
  if [[ ${#built[@]} -ne 1 ]]; then
    echo "build-dmg.sh: the app build failed (see the output above)" >&2
    exit 1
  fi
  echo "==> Tauri's dmg step failed; cleaning up and retrying the dmg once (no mount)"
  cleanup_dmg_leftovers
  rm -f "$bundle_dir"/dmg/*.dmg
  if ! make_dmg_without_mount "${built[0]}"; then
    cleanup_dmg_leftovers
    echo "build-dmg.sh: the dmg step failed twice: eject any mounted chela-app disk image and run the script again" >&2
    exit 1
  fi
fi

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
