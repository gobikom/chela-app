#!/usr/bin/env bash
# Build a local, UNSIGNED (ad-hoc signature only) Apple-silicon .dmg of the desktop app (item 1).
# Builds ui/dist, then bundles it into the .app with the Tauri CLI using tauri.dmg.conf.json
# (the base tauri.conf.json keeps bundling off, so `cargo run` / `cargo test` never need ui/dist).
# No signing identity or credential (ad-hoc "-" only), no notarization, nothing is uploaded.
# Output stays under target/.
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

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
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

# Print "<device> <image file>" for each attached disk image whose backing file is inside our own
# target/release/bundle folder (never a chela-app volume from elsewhere, such as a downloaded
# copy: no match by volume name, only by the image file's location).
own_dmg_images() {
  local image="" line
  while IFS= read -r line; do
    case "$line" in
      image-path*) image="${line#*: }" ;;
      /dev/disk*)
        if [[ -n "$image" && "$image" == "$bundle_dir"/* ]]; then
          echo "${line%%[[:space:]]*} $image"
          image=""
        fi
        ;;
      =*) image="" ;;
    esac
  done < <(hdiutil info)
}

# Detach the images that an earlier, interrupted run left mounted (own_dmg_images only). Then remove
# the dmg step's leftover temp images (rw.*.dmg) and the fallback's dmg-work.* folders, but never a
# folder that still has an image attached (rm -rf would then fail with "Resource busy").
cleanup_dmg_leftovers() {
  local dev image work
  while read -r dev image; do
    echo "    detaching a leftover image of this script: ${image##*/}"
    hdiutil detach "$dev" -quiet || hdiutil detach "$dev" -force -quiet || true
  done < <(own_dmg_images)
  rm -f "$bundle_dir"/dmg/rw.*.dmg "$bundle_dir"/macos/rw.*.dmg
  shopt -s nullglob
  for work in "$bundle_dir"/dmg-work.*; do
    if [[ -d "$work" && "$(own_dmg_images)" != *" $work/"* ]]; then
      rm -rfx "$work" || true
    fi
  done
  shopt -u nullglob
}

# Detach a mount point, waiting for the system to let go of it: a freshly written volume is often
# "busy" for several seconds (indexing/scanning). Up to ~30 s, never forced.
detach_with_retry() {
  local wait
  for wait in 0 1 2 4 8 16; do
    sleep "$wait"
    hdiutil detach -quiet "$1" && return 0
  done
  return 1
}

# What make_dmg_fallback attached and created in this run, so that the EXIT trap can undo it: the
# device node that `hdiutil attach` returned (never looked up by volume name) and the work folder.
fallback_dev=""
fallback_work=""

# Detach this run's own fallback device (one forced try if the patient detach failed) and remove its
# work folder, unless the device is still attached (then the folder stays, and the next run's
# cleanup_dmg_leftovers finds the image there).
cleanup_fallback() {
  if [[ -n "$fallback_dev" ]]; then
    if hdiutil detach -quiet "$fallback_dev" || hdiutil detach -force -quiet "$fallback_dev"; then
      fallback_dev=""
    else
      echo "build-dmg.sh: warning: could not detach $fallback_dev; the next run will detach it" >&2
      # Forget the device number (it may be reused by another image) and keep the folder: the next
      # run's cleanup_dmg_leftovers finds the image by its file, never by this number.
      fallback_dev=""
      fallback_work=""
    fi
  fi
  if [[ -n "$fallback_work" ]]; then
    # -x: never cross into a mounted volume. Never fail the trap (the exit status stays as it was).
    rm -rfx "$fallback_work" || true
    fallback_work=""
  fi
}
trap cleanup_fallback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Fallback dmg: `hdiutil create -srcfolder` (Tauri's dmg step) mounts a temporary, browsable
# volume and then often cannot unmount it ("Resource busy") because hdiutil's own retries are too
# quick. Here: a blank HFS+ image (no mount), attached hidden (-nobrowse) at a private mount point,
# the signed app copied in with `ditto` plus an Applications link, detached with patient retries
# (then once forced, on the device this run attached), then compressed. Same file name as Tauri's;
# no custom volume icon. The work folder lives inside the bundle folder, so a later run's
# cleanup_dmg_leftovers can find the image if this run dies. (`makehybrid` was rejected: it adds
# com.apple.FinderInfo to every file, which breaks `codesign --verify --strict`.)
make_dmg_fallback() {
  local app="$1" version name work size_mb attach ok=1
  version="$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")"
  name="chela-app_${version}_aarch64.dmg"
  mkdir -p "$bundle_dir"
  work="$(mktemp -d "$bundle_dir/dmg-work.XXXXXX")" || return 1
  fallback_work="$work"
  size_mb=$(($(du -sk "$app" | cut -f1) / 1024 + 20))
  mkdir "$work/mnt" || return 1
  if hdiutil create -quiet -size "${size_mb}m" -fs HFS+ -volname chela-app -type UDIF \
    -layout NONE "$work/rw.dmg" &&
    attach="$(hdiutil attach -nobrowse -noautoopen -noverify -readwrite \
      -mountpoint "$work/mnt" "$work/rw.dmg")"; then
    # The first /dev/diskN token of the attach output is the device this run attached.
    fallback_dev="$(printf '%s\n' "$attach" | awk '/^\/dev\/disk/ { print $1; exit }')"
    if ditto "$app" "$work/mnt/${app##*/}" && ln -s /Applications "$work/mnt/Applications"; then
      ok=0
    fi
    if detach_with_retry "$work/mnt"; then
      fallback_dev=""
    else
      ok=1
      # No device recorded (unexpected attach output): keep the folder for the next run's cleanup.
      [[ -n "$fallback_dev" ]] || fallback_work=""
      cleanup_fallback
    fi
  fi
  if [[ $ok -eq 0 ]]; then
    mkdir -p "$bundle_dir/dmg"
    rm -f "$bundle_dir/dmg/$name"
    hdiutil convert -quiet "$work/rw.dmg" -format UDZO -o "$bundle_dir/dmg/$name" || ok=1
  fi
  cleanup_fallback
  return $ok
}

cleanup_dmg_leftovers
# Old bundles would make the result ambiguous.
rm -rf "$bundle_dir/macos" "$bundle_dir/dmg"

tauri() {
  (cd "$tauri_dir" && npx -y "@tauri-apps/cli@$TAURI_CLI_VERSION" "$@" --config tauri.dmg.conf.json)
}

echo "==> bundling the app and dmg (ad-hoc signed, no identity, not notarized)"
# CI=true makes the dmg step skip its Finder AppleScript styling (no window pops up).
if ! CI=true tauri build --bundles app,dmg; then
  # Tauri's dmg step failed (typically hdiutil "Resource busy", see make_dmg_fallback).
  # If the app was built (and signed), clean up and retry the dmg once.
  shopt -s nullglob
  built=("$bundle_dir"/macos/*.app)
  shopt -u nullglob
  if [[ ${#built[@]} -ne 1 ]]; then
    echo "build-dmg.sh: the app build failed (see the output above)" >&2
    exit 1
  fi
  echo "==> Tauri's dmg step failed; cleaning up and retrying the dmg once (hidden mount)"
  cleanup_dmg_leftovers
  rm -f "$bundle_dir"/dmg/*.dmg
  if ! make_dmg_fallback "${built[0]}"; then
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
# The whole bundle must carry a valid ad-hoc signature (tauri.dmg.conf.json signingIdentity "-"),
# in the build folder and inside the dmg, or a downloaded copy may be reported as damaged.
if ! codesign --verify --deep --strict "${apps[0]}"; then
  echo "build-dmg.sh: the app bundle's signature does not verify" >&2
  exit 1
fi
check="$(mktemp -d)"
if ! hdiutil attach -quiet -nobrowse -noautoopen -readonly -mountpoint "$check" "${dmgs[0]}"; then
  rmdir "$check"
  echo "build-dmg.sh: the dmg could not be opened for checking" >&2
  exit 1
fi
signed=0
codesign --verify --deep --strict "$check/${apps[0]##*/}" || signed=1
detach_with_retry "$check" || echo "build-dmg.sh: warning: the check mount could not be detached; eject it in Finder" >&2
rmdir "$check" 2>/dev/null || true
if [[ $signed -ne 0 ]]; then
  echo "build-dmg.sh: the app inside the dmg does not verify" >&2
  exit 1
fi

echo "==> done (ad-hoc signed, not notarized; see README \"Install on macOS\")"
echo "app:    ${apps[0]}"
echo "dmg:    ${dmgs[0]}"
echo "size:   $(stat -f %z "${dmgs[0]}") bytes"
echo "sha256: $(shasum -a 256 "${dmgs[0]}" | cut -d' ' -f1)"
