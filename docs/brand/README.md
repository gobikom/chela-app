# chela brand masters

Source of truth for the claw "C" mark (issue #377).

| File | Use |
|---|---|
| `chela-glyph.svg` | geometry only (`currentColor`); `brand.test.ts` checks every in-repo copy of its `d` strings |
| `chela-mark-dark.svg` / `chela-mark-light.svg` | tile + claw, quiet inner finger (dark .55, light .9: 3:1 on the tile). Ink: dark `#22d3ee`, light `#0c7d94`. The in-app mark (`ChelaMark`, setup window) has **no tile**: the tile is only for the app icon and favicons |
| `chela-mark-small-*.svg` | same, full-colour finger for ≤16px (favicons in `ui/public/`) |
| `app-icon-1024.svg` / `.png` | macOS app icon master, 100px margin |

## App icons (`desktop/src-tauri/icons/`)

Two sources, on purpose: the 100px macOS margin makes 16/32px frames tiny.

- From `app-icon-1024.png` (margin master): `icon.icns`, `128x128.png`, `128x128@2x.png`, `icon.png`.
- From `chela-mark-small-dark.svg` (no margin, tile edge to edge, full-colour finger): `32x32.png` and `icon.ico`.

Render the PNG with Playwright Chromium (no rasterizer on the dev Mac): `page.setContent(<svg at 1024px>)` then `page.screenshot({ omitBackground: true, clip: 1024x1024 })`. Regenerate with `npx @tauri-apps/cli@2.13.0 icon <1024 png> -o <dir>`, copy only those six files, discard `Square*`, `StoreLogo.png`, `android/`, `ios/`.
