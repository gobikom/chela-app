# chela-app
chela client for non-technical users: one web UI + Rust bridge (+ Tauri desktop later). Epic: gobikom/chela#1178

## Status (0.2.0)
- **bridge/** (Rust): spawns `chela` in RPC mode and serves a token-guarded WebSocket (`/ws`) plus the built UI on 127.0.0.1.
- **ui/** (React + assistant-ui): workspace shell with task tabs and a chat over the bridge WebSocket. It has a thinking indicator, Stop, and an "incomplete" note when a reply is interrupted. English and Thai.
- Not yet: Tauri desktop shell, streamed partial text (chela currently sends each reply as one text frame).

## Run locally
```sh
cd ui && pnpm install && pnpm run build          # outputs ui/dist
cd ../bridge && cargo run -- --ui-dir ../ui/dist --cwd <project dir>
```
The bridge prints `http://127.0.0.1:<port>/#t=<token>`. Open that URL.

Bridge flags: `--chela <path>` (default `chela`), `--cwd <dir>`, `--model <id>`, `--bind <addr>` (default 127.0.0.1), `--port <n>` (default: a free port), `--ui-dir <dir>`.

## Checks
- UI: `cd ui && pnpm run typecheck && pnpm run lint && pnpm test && pnpm run build`
- Bridge: `cd bridge && cargo test`
