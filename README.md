# chela-app
chela client for non-technical users: one web UI + Rust bridge + Tauri desktop shell (preview). Epic: gobikom/chela#1178

## Status (0.2.2)
- **bridge/** (Rust): spawns `chela` in RPC mode and serves a token-guarded WebSocket (`/ws`) plus the built UI on 127.0.0.1.
- **ui/** (React + assistant-ui): workspace shell with task tabs and a chat over the bridge WebSocket. It has a thinking indicator, Stop, and an "incomplete" note when a reply is interrupted. English and Thai.
- **0.2.1 hardening:** the bridge checks the Host header, keeps the launch token out of logs (`--url-file`), serves `/healthz`, and reaps the chela driver on exit; the UI handles dropped connections and malformed frames.
- **Desktop shell (preview):** Tauri v2 app that embeds the bridge and opens the UI. Dev build only. First-run settings are available; bundled installers are tracked under #19.
- Not yet: streamed partial text (chela currently sends each reply as one text frame).

## Run locally
Needs a Rust toolchain (edition 2024), pnpm 10, and `chela` **>=1.49.1, <2.0.0** on your PATH (the bridge exits with `unsupported chela version` outside that range; or pass `--chela <path>`).

From the repo root:
```sh
cd ui && pnpm install && pnpm run build          # outputs ui/dist
cd ../bridge && cargo run -- --model <model id> --ui-dir ../ui/dist --cwd <project dir>
```
The bridge prints `http://127.0.0.1:<port>/#t=<token>`. Open that URL. If you skip the UI build, the bridge still starts but every page is a 404.
`cargo run` runs from `bridge/`, so relative `--cwd`/`--chela`/`--ui-dir` paths resolve from `bridge/`. Pass an absolute `--cwd`.

Bridge flags:
- `--model <id>`: required; the chela model id.
- `--chela <path>`: default `chela`.
- `--cwd <dir>`: default is the current directory.
- `--port <n>`: default is a free port.
- `--ui-dir <dir>`: the built UI to serve; without it only `/ws` and `/healthz` are served.
- `--url-file <path>`: write the launch URL to this new file (mode 0600) instead of stdout. Required when stdout is not a terminal (systemd, pipes), so the token never reaches a log. The bridge removes the file on exit, but only if it is still the file it created; a file left by a crash (SIGKILL) must be deleted, once no bridge uses it, before the next start.
- `--bind <addr>`: only `127.0.0.1` is accepted (the default).

### Desktop (preview)
Linux needs `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev`. Windows requires the Microsoft Edge WebView2 Runtime. Build `ui` and set `CHELA_APP_UI_DIR` to the absolute `ui/dist` path; the preview does not bundle the chat assets yet. Then:
```sh
cd desktop/src-tauri && cargo run
```
Choose the Chela executable, project folder, and model ID in Setup (English or Thai), then select **Save and start**. The app looks for Chela on PATH and saves only those three values in `digital.goko.chela-app/settings.json` under the OS config directory (`$XDG_CONFIG_HOME` or `~/.config` on Linux, `~/Library/Application Support` on macOS, `%APPDATA%` on Windows). Valid saved settings start the bridge on the next launch. **Chela App → Settings…** stops the current bridge before opening Setup; starting again creates a fresh session. A complete `CHELA_APP_CHELA`, `CHELA_APP_CWD`, `CHELA_APP_MODEL` set still overrides settings at app startup for developer and smoke runs; it is not persisted.

Tests: `cargo test --locked` (in `desktop/src-tauri`).

## Checks
- UI: `cd ui && pnpm run typecheck && pnpm run lint && pnpm test && pnpm run build`
- Bridge: `cd bridge && cargo test`
