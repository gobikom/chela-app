# AGENTS.md — rules for coding agents in chela-app

These rules apply to every agent (Claude Code, Codex, chela, others) that changes code in this repo.
`CLAUDE.md` points here, so there is one copy of the rules.

## UI: primitives and tokens only

`DESIGN.md` is the design source of truth. Read it before you change anything under `ui/` or `desktop/setup/`.

- **Build UI only from the primitives in `ui/src/ui/`** (`Button`, `IconButton`, `Field`, `Select`, `Notice`, `Badge`,
  `Segmented`, `Switch`, `Card`, `Disclosure`, `RowButton`, `PageTabs`, `Popover`, `Tooltip`, …) and the token classes in `DESIGN.md`. Do not hand-roll a button, field, notice,
  badge, tab or segmented control.
- Pass `className` to a primitive for **layout only** (margin, width, shrink). Colour, size, radius and weight come
  from its props.
- **No new colour, radius, shadow or focus style in a component.** Change a token in `desktop/setup/tokens.css` (all three theme
  blocks) instead. Use only `shadow-pop` and `shadow-modal` for elevation. Never use cyan as text, border,
  outline or ring.
- **Missing primitive?** Do not build a one-off. Add or extend the primitive in `ui/src/ui/`, add it to the
  gallery (`ui/gallery/`) in every state, light and dark, and update `DESIGN.md` in the same PR.
- **Any visual change needs a mockup and a WCAG contrast check first**, approved by the owner before code.
- Never add to the design-guard baselines (`DESIGN_GUARD_BASELINE`, `FIELD_BASELINE`, `TONE_BASELINE`); they only shrink.

## Text and logs (rule #21)

No raw user text, names, paths or values in UI logs. Use fixed i18n keys in every offered language
(EN / TH / JA / ZH).

## Secrets (owner decisions 2026-12-22 #469, 2026-12-23 #476)

The app stores no secrets, except provider API keys in one file, `api-keys.json`, in the app's per-user data folder (Settings › AI services; offered on macOS for now). Unix: folder 0700, file 0600, replaced atomically; Windows would rely on the per-user `%APPDATA%` folder's ACL. It is never in the project folder. A key an earlier version saved in the Keychain is moved into the file once, then deleted from the Keychain. A key goes only into the env of chela processes the app starts, under its provider's variable. It is never sent back to the page, logged, put in argv, or written to `config.json`, `preferences.json` or any other file. A task gets only the key of the provider its model uses, read from the file when the task starts (a removed or unreadable file gives it nothing); the status check gets none, and a Test gets only the tested model's. Known residual: the chela process holding that one key passes its environment on to the tools it runs (git, shell commands), as if you had exported the key in your shell. Stripping provider keys from tool environments is chela's to do (tracked as a chela issue), and the app does not claim it. Command rows: the full command text may be shown in the UI on request (bounded to 2,000 characters, a separate `command` field of `tool_started`); it is never logged, never in `Debug` output and never written by the app. Any other new secret storage still needs an owner decision.

## Chat history (owner decision 2026-12-23, #483)

Chat content (message text, task names, folders) is not a secret but is private. The desktop app keeps Earlier chats (closed and imported chats only) in one place only: `chat-history/chat-<32hex>.json` in the app's per-user data folder (offered on macOS for now, like the API keys; elsewhere it stays in memory). Same file rules as `api-keys.json`: folder 0700, files 0600, staged and renamed atomically, links refused (`O_NOFOLLOW`), no encryption at rest. Imported chats are kept without their file path; they do keep their title (as `name`, 80 characters at most) and the work folder they were started in (as `folder`, the `cwd` the session file records; owner decision 2026-12-24), the same two fields closed tasks use, so an older build reads them and no key or value is new. Never written to logs, `Debug` output, error texts, `config.json`, `preferences.json`, the project folder or any other file (rule #21). A file the app cannot read is renamed `*.json.bad` and noted once; Remove and Settings › Chat history › Clear chat history delete the files, `.bad` copies included.

Chats are kept when a task closes, when a chat is imported or refreshed, and when you quit chela app; a crash, force quit, power loss or system shutdown loses chats still open (see #488, the crash-safe journal). An open chat is never written, so there are no open-state files and no "ended when the app closed" rows. Quit goes through one gate (`chat_history/quit.rs`): the app menu's standard Quit item (it ends in `[NSApp terminate:]`, which tao cannot hold back) is replaced in `lib.rs` by one with the same label and Cmd+Q, and it, closing the Chat window and every `ExitRequested` (which carries its exit code on) take the same save once: the page closes every open task through the normal close path, without a bot's save-notes request, writes the chats and says `quit_ready`; the host waits at most 5 s and Quit completes whatever a write did. Not covered, because macOS ends them in `terminate:`: the Dock's Quit, Shut Down, Restart and Log Out.

Order of writes: the host is the one authority, and writes then commits. It keeps a generation (bumped by every Clear) and the ids it has deleted in this process; every `put` carries the generation the page last saw from `list` or `clear`, and a write from an older one, or for a deleted id, is answered `stale` (dropped on purpose, not a failure). Remove deletes both exact paths (`.json` and `.json.bad`) and only then records the id, else answers `not_removed`; Clear records only the ids it deleted and touches only names of exactly `chat-<32 lowercase hex>.json(.bad)`. The page keeps one write queue that starts only after `list` has resolved, pauses while the host clears and resumes with the generation Clear returned. Scope: the store is in the user's own 0700 data folder, so a same-user process swapping folders between checks is out of scope (as for `keys.rs`); chat files are opened `O_NOFOLLOW | O_NONBLOCK` and their type is checked on the descriptor. One intentional exception to "chat content only here": the recent-folders list in `preferences.json` holds folder names only, no chat content.

Chats found on this Mac (#492): the host finds Claude Code and Codex chats read-only in their two fixed folders and answers a scan with an opaque id, title, date, size and source, never a path (rule #21). The chat's own work folder (`cwd`, only if it passes the strict folder rule and is still a folder) comes back only in the import reply of a ticked chat, and Continue prefills it only after the host re-checks it (`continue_folder`: canonical already, inside home and not home, no dot part, a folder, accepted by the bridge policy), never a session file's path. An import takes at most 10 ids of the latest scan, reads each file only if it is still the one the scan saw (`O_NOFOLLOW`, same `(dev, ino)`), and runs under one bound (a worker thread, a hard wait; the request commits, never the worker). A chat imported this way is stored with an `origin` (the session id from the source file's name, a uuid, never a path) so a later scan can mark it already imported. Known residual: the store's entry shape is strict, so an older build that reads a file with `origin` sets it aside as `*.json.bad` (the newest ten `.bad` copies are kept, older ones are deleted) and the chat is not listed there until that build is replaced by this one. Only imported chats have an `origin`; closed chats are unchanged.
