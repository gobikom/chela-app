# chela-app
chela client for non-technical users: one web UI + Rust bridge + Tauri desktop shell (preview). Epic: gobikom/chela#1178

## Status (0.8.0)
- **0.5.1 approval status (read-only):** the bridge now sends a small `approval_status` frame (`waiting` true/false, no ids or content) on attach, on change and after a lag recovery, so after a reconnect the Chat can show the generic waiting status again. It is derived from the approvals the bridge has seen and not yet seen answered or ended; the UI still cannot approve or deny. chela alone decides and expires approvals, and it sends no expiry notice, so a waiting status can remain until the turn ends, an answer is acknowledged, or chela reports the request gone. Older bridges keep the previous behaviour. Tracking #3 and #13.
- **0.5.0 Linux preview (source only):** Local Linux native smoke uses the built UI and a synthetic chela to verify the chat round trip and Setup diagnostics with normal window close for a bad executable, missing config, an empty model, and an unusable UI bundle (#19). This is a dev-build preview.
- **Activity:** the Workspace shows fixed English and Thai summaries when Chela rejects uncorrelated input or reports a nonfatal error. It keeps the latest 20 entries for the current connection, clears on disconnect, and never displays raw diagnostic text or offers actions. Chat errors and approval status are unchanged. Tracking #3, #13 and #21. Since this release, a failed turn shows one of five fixed English/Thai messages (model not available, sign in again, plan limit reached, commands blocked, unknown) with one next step; the bridge classifies chela's error and sends only that fixed reason, so raw diagnostic text is still never shown. These turn failures no longer add an Activity entry. Tracking #184 and #190.
- **0.5.0 UI controls:** A visible English/Thai selector preserves the conversation and draft, and Chat shows **Connected** when the connection is open without overriding stop or error states.
- **bridge/** (Rust): spawns `chela` in RPC mode and serves a token-guarded WebSocket (`/ws`) plus the built UI on 127.0.0.1.
- **ui/** (React + assistant-ui): the desktop workspace runs up to two task tabs, each with its own chela process, draft, chat and activity history. Use New task to open a second tab, and Close task to stop that tab's child while the other stays open. Quit stops the desktop workspace and waits for its children. The chat has a thinking indicator, Stop, and an "incomplete" note when a reply is interrupted. English and Thai. It retries a dropped connection a few times and then offers a manual retry (tracking #22). The UI uses a dark theme with the chela cyan accent, a top bar with task tabs and a left rail; rail sections other than Tasks are shown as *Coming soon* until their screens exist. The Settings screen holds the language choice, the theme (dark only) and the app version.
  Managed prompts show when Bridge queued them. If the queue outcome is unknown, the task keeps the prompt text visible for copying.
- **0.2.1 hardening:** the bridge checks the Host header, keeps the launch token out of logs (`--url-file`), serves `/healthz`, and reaps the chela driver on exit; the UI handles dropped connections and malformed frames. Since 0.3.0 it tells an unknown event type (one fixed warning per connection, the turn continues) apart from a malformed frame (the turn is marked interrupted).
- **0.2.3 bridge shutdown:** the bridge starts chela through a child owner and exits after the operating system has observed chela exit. A caller timeout and an unconfirmed cleanup are reported as distinct, non-confirmed outcomes, and the bridge exits non-zero for either.
- **0.3.0 desktop stop (Linux):** historical hosted Linux CI checked native window close, Quit and a hidden Setup window against a synthetic chela, including observed reap and late callbacks. The smoke's "stop exited" marker is debug-only. Release diagnostics distinguish observed exit from timeout or unconfirmed cleanup. The historical Linux smoke also verified a real composer round trip and a synthetic wrong-reply control.
- **0.4.0 desktop launch settings (Linux):** the desktop shell can read its launch settings from `config.json` in the app config directory when no environment override is set (#72), and it observes the readiness worker outcome (#71). Historical native CI covered Linux. This release does not certify the macOS round-trip, native-dialog exit or Windows runtime acceptance.
- **0.4.1 desktop UI bundle check (Linux):** the desktop app now checks at launch that `CHELA_APP_UI_DIR` points at a folder with a readable `index.html`. If not, the Setup window shows one fixed message (no path or value) and nothing is started; close the window to exit. Before this fix the Chat opened on an HTTP 404. The check reads file metadata at launch only and does not watch the folder afterwards. The bridge command-line `--ui-dir` is unchanged and stays optional. Historical native CI covered Linux.
- **0.4.2 desktop reload recovery (Linux):** after a full reload of the Chat window (the page URL no longer carries the launch token), the desktop shell navigates back to the Chat page once, alternating a fixed non-secret `?doc=2` route so each reload starts a fresh page, and the Chat reconnects; two consecutive reloads were covered by the historical Linux synthetic smoke (debug build, fake chela). Only the Chat page at `/` is restored; other bridge paths and other origins are not. If the navigation fails, the app logs one fixed line and the Chat shows its existing token-missing state. Historical native CI covered Linux; macOS and Windows reload behaviour is unverified.
- **Desktop shell (Linux preview):** Tauri v2 app that embeds the bridge and opens the UI. Dev build only. Bundled installers and the setup/settings UI are tracked in #19. See Desktop below for launch settings and platform checks.
- **Approvals (passive):** while a turn waits on an approval, the UI shows a generic "waiting in chela" status and cannot approve or deny. Since 0.5.1 the bridge reports the waiting state on attach and on change, so a reconnect recovers it (see 0.5.1 above); an ask seen with no live turn is not shown and logs one fixed warning per connection (tracking #22).
  On Linux the bridge starts chela with `--approval-channel`. On macOS and Windows chela refuses that flag (chela#1008), so the bridge starts chela without it, logs one fixed warning, and the Activity pane shows a fixed notice on each connection. Without the channel, chela declines every action that needs approval (it never waits). It also lacks the Linux non-dumpable / ptrace hardening: there is **no hardening off Linux, and approvals are auto-declined** (an accepted security trade-off; see #183). A Linux host whose `kernel.yama.ptrace_scope` is 0 still fails to start, with a fixed message; the bridge never retries without the flag. On macOS commands confined to the project folder run without approval (see Run locally).
- Not yet: streamed partial text (chela currently sends each reply as one text frame).

## Run locally
Needs a Rust toolchain (edition 2024), pnpm 10, and `chela` **>=1.49.1, <2.0.0** on your PATH (the bridge exits with `unsupported chela version` outside that range; or pass `--chela <path>`).

From the repo root:
```sh
cd ui && pnpm install && pnpm run build          # outputs ui/dist
cd ../bridge && cargo run -- --model <model id> --ui-dir ../ui/dist --cwd <project dir>
```
The bridge prints `http://127.0.0.1:<port>/#t=<token>`. Open that URL. If you skip the UI build, the bridge still starts but every page is a 404.
On macOS (and, unverified, Windows) the bridge runs chat without approvals: actions that need approval are declined automatically (see Approvals above).
On macOS the bridge starts chela with `--sandbox workspace-write` (needs chela 1.49.2 or later): chela can run commands inside the project folder, and anything that writes outside it is blocked (commands also get no network access there). chela does not ask before running such a command (there is no approval channel off Linux). This overrides any `sandbox.preset` in your chela config. Commands stay blocked, and a request that needs one ends with the fixed "chela can't run commands on this computer" message (#190), when the project folder contains chela's credentials (for example your home folder: choose a project folder instead), with chela 1.49.1, or when the Mac cannot apply the sandbox. Linux is unchanged for now (commands blocked when credentials are on disk; unverified); Windows cannot run chela's session mode yet.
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
The desktop dev-build preview is verified on Linux only. GitHub Actions runs the applicable Bridge and UI workflows. Desktop CI is disabled. The native build and WebKit/Xvfb smoke run locally with a synthetic chela. Set `CHELA_APP_LOCAL_MULTI_SMOKE=1` when running the local smoke to include the managed task scenarios. Before #48 removed the Windows job, [run 47214360339](https://github.com/gobikom/chela-app/actions/runs/47214360339) built and passed `cargo test --locked` on Windows at `341f2519e6eb9530a63f8d2cba5faa5326fd6446`. That historical Windows run scoped verification to build and unit tests. macOS and Windows desktop GUI verification remain open.

Linux needs `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev`. The app has no settings screen yet. Each launch reads exactly one complete source:

- **Environment (wins when set):** `CHELA_APP_CHELA=<path to chela>`, `CHELA_APP_CWD=<absolute project dir>` and `CHELA_APP_MODEL=<model id>`. Set all three, or none. A partial or empty set is shown as a setup error and is never mixed with the file.
- **`config.json` (when none of the three is set):** read from the app config directory, which comes from the app identifier `digital.goko.chela-app`. On Linux that is `$XDG_CONFIG_HOME/digital.goko.chela-app/config.json`, or `~/.config/digital.goko.chela-app/config.json` when `XDG_CONFIG_HOME` is unset. It is a JSON object with exactly three string fields: `executable` (absolute path to an executable `chela`), `working_directory` (absolute path to an existing directory) and `model`. A missing, unreadable, malformed or invalid file stops the launch with a short setup error that names no paths or contents. If chela then fails to start, the bridge's own start error is shown as before and can include the executable path. The app never creates or writes the file. The paths for macOS and Windows come from the same Tauri lookup but have not been run.
- `CHELA_APP_UI_DIR=<absolute path to ui/dist>` is separate from the three core settings and required for the desktop app with either source, after building the UI (`pnpm build` in `ui/`). If it is unset, or the folder has no readable regular `index.html`, the Setup window shows a fixed message and the app starts nothing. The check runs once at launch.

Then:
```sh
cd desktop/src-tauri && cargo run
```
Tests: `cargo test --locked` (in `desktop/src-tauri`).

On Linux, the app exits with status `2` when it cannot confirm child cleanup during an otherwise successful app shutdown. If a display is available, Quit also shows a warning in Thai or English according to the desktop language. It closes on acknowledgement or after 30 seconds. Select **More time** to extend the warning once, up to a minute total. Closing an individual task keeps its slot occupied until the app observes the child's exit. Status `3` means a startup error was still waiting for the Setup window to accept it at exit. Status `4` signals stderr handle setup failed and `5` signals logger startup failed. An existing nonzero toolkit status takes precedence, followed by child shutdown, Setup delivery, and then logger startup.

## Checks
- UI: `cd ui && pnpm run typecheck && pnpm run lint && pnpm test && pnpm run build`
- Bridge: `cd bridge && cargo test`
