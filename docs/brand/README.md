# chela brand masters

Source of truth for the claw "C" mark (issue #377).

| File | Use |
|---|---|
| `chela-glyph.svg` | geometry only (`currentColor`); `brand.test.ts` checks every in-repo copy of its `d` strings |
| `chela-mark-dark.svg` / `chela-mark-light.svg` | tile + claw, quiet inner finger (dark .55, light .75: 3:1 on the tile) |
| `chela-mark-small-*.svg` | same, full-colour finger for ≤16px (favicons in `ui/public/`) |
| `app-icon-1024.svg` / `.png` | macOS app icon master, 100px margin |

## App icons (`desktop/src-tauri/icons/`)

Two sources, on purpose: the 100px macOS margin makes 16/32px frames tiny.

- From `app-icon-1024.png` (margin master): `icon.icns`, `128x128.png`, `128x128@2x.png`, `icon.png`.
- From `chela-mark-small-dark.svg` (no margin, tile edge to edge, full-colour finger): `32x32.png` and `icon.ico`.

Regenerate with `npx @tauri-apps/cli@2.13.0 icon <1024 png> -o <dir>`, copy only those six files, discard `Square*`, `StoreLogo.png`, `android/`, `ios/`.
