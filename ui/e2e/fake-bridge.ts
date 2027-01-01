import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { goalBytes, goalText, MAX_GOAL_BYTES, MAX_GOAL_CHARS } from "../src/bridge/prompt-limit";
import { PREFERENCE_LANGUAGES, type PreferenceLanguage } from "../src/bridge/management";

/** Frames come from contract/fixtures (read only), so the e2e replays what the bridge tests use. */
const fixtures = resolve(import.meta.dirname, "../../contract/fixtures");
const json = (file: string) => JSON.parse(readFileSync(resolve(fixtures, file), "utf8")) as Record<string, unknown>;

export const TASK = "0000000000000001";
export const TASK2 = "0000000000000002";
export const TOKEN = "e2e";
export const MANAGED_ROUTE = `/?tasks=1#t=${TOKEN}`;
export const REPLY = "I made a short plan for your folder.";
export const MARKDOWN_REPLY = [
  "# แผนสำหรับโฟลเดอร์", REPLY, "1. Sort the **files**\n2. Review *changes*",
  "- **ตัวหนา**ต่อกัน and `inline code`", "> Review before moving files.",
  "| ชื่อ | ค่า |\n| --- | --- |\n| รูปภาพ | " + "preview ".repeat(24).trimEnd() + " |",
  "```ts\nconst plan = 'review';\n```", "[Guide](https://example.com)\n![ตัวอย่าง](/api/image-fixture)",
].join("\n\n");

const snapshot = json("management/snapshot_options.json");
const taskInfo = json("task/task_info.json");
const changedFiles = json("task/changed_files.json");
const previewOk = json("task/preview_ok.json");
const previewRefused = json("task/preview_refused.json");

/** What a test can do to the fake once it is installed. */
export type FakeBridge = {
  /** Frames the UI sent on the task socket, parsed. */
  sent: Record<string, unknown>[];
  /** Pushes a frame to the open task socket. */
  push: (frame: object) => void;
  /** Pushes a frame to the open `/manage` socket. */
  manage: (frame: object) => void;
  /** Closes the open task socket from the host side (the page then shows its reconnecting state). */
  drop: () => void;
  /** The native Quit gate requests the tasks' tails without sending a management Close. */
  finishForQuit: () => void;
  /** Commands the UI sent on `/manage`, parsed. */
  managed: Record<string, unknown>[];
  /** While true, a `create` is not answered (the create stays in flight) until `release()`. */
  hold: boolean;
  release: () => void;
  /**
   * What a `preview` command is answered with, by listed path: the file's text, or `{ refused }`. A path not in the map
   * is answered like the bridge does for an unlisted one (`not_listed`, no path).
   */
  previews: Map<string, string | { refused: string }>;
  /** While true, a `preview` is not answered (the pane keeps loading) until `releasePreviews()`. */
  holdPreviews: boolean;
  releasePreviews: () => void;
  /** What a `skill_info` command is answered with, by skill name; a name not in the map is answered `none`. */
  skills: Map<string, { status: "ok"; description: string } | { status: "none" | "unavailable" }>;
  /** A fixed error code: a `managed_prompt` is then only receipted and answered with that `error` (chela refused it, no turn runs). */
  refuse: string | null;
  /** While true, the refusal (`refuse`) or the skipped repeat (`duplicate`) is not sent until `releaseAnswer()`: the message shows first, then the line, as with a real chela. */
  holdAnswer: boolean;
  releaseAnswer: () => void;
  /** While true, a `managed_prompt` is receipted and answered like chela's repeat check does: `turn_ended` with `duplicate_skipped`, no turn and no reply. */
  duplicate: boolean;
  /** While true, a `managed_prompt`'s turn is not ended (queued, started, reply text only) until `releaseTurn()`. */
  holdTurn: boolean;
  /** While true, a `managed_prompt`'s turn starts but sends no reply text: the test pushes the frames itself (#467). */
  quietTurn: boolean;
  /** While true, a `managed_prompt` is only receipted: the test says what became of it (#559). */
  holdPrompt: boolean;
  releaseTurn: () => void;
  /** Settles the current Send now without starting a turn. Optionally publish its snapshot before the result frame. */
  settleSteer: (code: SteerCode, snapshotFirst?: boolean) => void;
  /** While true, the next `preferences` write is applied by the host but its result (and snapshot) are held until `releasePreferences()`. */
  /** The next `create` is answered with a task that could not start; "limited" also says "Allow all" was refused. */
  failStart: false | "plain" | "limited";
  /** A create that carries a kept chat on (`continue_chat`) is refused by chela for this reason. */
  continueFails: false | "unknown" | "in_use";
  holdPreferences: boolean;
  releasePreferences: () => void;
  /** How the host answered each `preferences` write, in order of receipt (`accepted` / `stale`). */
  preferenceResults: string[];
  /** The remembered choices the host holds now (what its file would say). */
  hostPreferences: () => { language: string | null; theme: unknown; text_size: unknown };
  /**
   * Something else changed the saved settings or bots (#404): the host's revision moves on and its values change, but the page is not told
   * (unless `push`), so its next write is built from an old revision and refused `stale`. The result is followed by the new snapshot.
   */
  /** The host changed the model menu (#486): the next snapshot carries these models (the first is the default). Sent now. */
  setModels: (models: { id: string; provider: string }[]) => void;
  changeElsewhere: {
    preferences: (patch: { theme?: "light" | "dark"; text_size?: "s" | "m" | "l" }, push?: boolean) => void;
    bots: (next: BotProfile[], push?: boolean) => void;
  };
};
type SteerCode = "applied" | "returned";
type BotProfile = { id: string; name: string; emoji: string; folder: string; model: string | null };
type FakeBackgroundItem = { kind: "agent" | "monitor"; id: string; label: string; started_ms?: number; target?: string; stopping?: boolean };
export type FakeBackground = { state?: "ok" | "unavailable"; items?: FakeBackgroundItem[]; queued?: number; omitted?: number };
export type FakeBackgroundStop = "stopping" | "already_finished" | "not_found" | "unavailable" | "unknown";
type BgState = { state: "ok" | "unavailable"; items: { kind: "agent" | "monitor"; id: string; label: string; started_ms: number; target?: string; stopping?: true }[]; queued: number; omitted: number };
type Options = {
  reply?: string;
  /** Desktop first launch: the snapshot carries `preferences.first_run: true` and the launch task is already open. */
  firstRun?: boolean;
  /** Not the first launch, but the host can save preferences (the snapshot carries `preferences.first_run: false`). */
  savedPreferences?: boolean;
  /** The saved theme preference the snapshot carries (null = follow the OS, which the app resolves to dark by default). */
  theme?: "light" | "dark";
  /** The model catalog lists subscription services (Claude Code, ChatGPT, Grok) and API-key ones (Anthropic, OpenAI). */
  catalog?: boolean;
  /** An explicit model catalog for the snapshot (the first one is the default); wins over `catalog`. */
  models?: { id: string; provider: string; pictures?: boolean }[];
  /** The host can save bots (#356): the snapshot carries these bot profiles, and a `bots` command replaces them. */
  savedBots?: BotProfile[];
  /** The task's chela supports chat compaction; older engines omit `can_compact`. */
  canCompact?: boolean;
  /** The task's chela proved goal support (task_info carries `goal: { state: "none" }`). */
  canGoal?: boolean;
  /** The initial goal when canGoal is on: set with this text, or null for none. */
  goal?: { text: string; saved?: boolean } | null;
  /** The task proved background support (`task_info.background` and live `background` events); absent means not supported. */
  background?: FakeBackground;
  /** What a `stop_background` answers (default `stopping`, which marks the item and sends a new list). */
  backgroundStop?: FakeBackgroundStop;
  /** The first task's engine reports Send now outcomes. Older engines omit `can_steer`. */
  canSteer?: boolean;
  /** Answers each `approval_reply` with its `approval_resolved` at once, the way the bridge does after chela's ack. */
  resolveApprovals?: boolean;
  /**
   * The host has checked its chela for "Ask before running commands": the snapshot carries `ask_available` (and, as a host
   * that saves, the preferences, in `language`). A task created while asking is on says so in its `task_info`.
   */
  ask?: {
    available: boolean; saved?: boolean; language?: PreferenceLanguage;
    /** A task is already open (the launch task). */
    openTask?: boolean;
    /** The task was to ask and was started without asking: its `task_info` says `ask_unmet`. */
    unmet?: boolean;
  };
};
const CATALOG = [
  { id: "agent/claude-sonnet-5", provider: "claude_code" },
  { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" },
  { id: "grok-sub/grok-4.7", provider: "grok" },
  { id: "anthropic/claude-x", provider: "anthropic" },
  { id: "openai/gpt-6", provider: "openai" },
];

/**
 * Fakes `/manage` and `/task/<id>/ws` with `page.routeWebSocket` (no bridge, no cargo).
 * - `/manage`: starts with no task; a `create` is accepted and answered with a snapshot that has one ready task.
 * - task socket: task_info + changed_files on connect; a `managed_prompt` is queued and answered with a short reply.
 */
export async function installFakeBridge(page: Page, { reply = REPLY, firstRun = false, savedPreferences = false, catalog = false, theme, models, savedBots, canCompact = false, canGoal = false, goal: initialGoal = null, background: initialBackground, backgroundStop = "stopping", canSteer = false, resolveApprovals = false, ask }: Options = {}): Promise<FakeBridge> {
  let base = models ? { ...snapshot, models, default_model: models[0]?.id ?? null } : catalog ? { ...snapshot, models: CATALOG, default_model: CATALOG[0]!.id } : snapshot;
  const bridge: FakeBridge = {
    sent: [], push: () => {}, drop: () => {}, finishForQuit: () => { for (const finish of closeTail.values()) finish(); }, managed: [], hold: false, release: () => {},
    // The bridge's own preview fixtures, so the e2e replays what the bridge tests use.
    previews: new Map<string, string | { refused: string }>([[String(previewOk.path), String(previewOk.text)], [String(previewRefused.path), { refused: String(previewRefused.refused) }]]),
    holdPreviews: false, releasePreviews: () => {},
    skills: new Map(),
    refuse: null, holdAnswer: false, releaseAnswer: () => {}, duplicate: false, holdTurn: false, quietTurn: false, holdPrompt: false, releaseTurn: () => {},
    settleSteer: () => { throw new Error("No task socket for Send now"); },
    failStart: false, continueFails: false, holdPreferences: false, releasePreferences: () => {}, preferenceResults: [], manage: () => {},
    setModels: (next) => {
      base = { ...base, models: next, default_model: next[0]?.id ?? null };
      manager?.send(current());
    },
    hostPreferences: () => ({ language, theme: saved.theme, text_size: saved.text_size }),
    changeElsewhere: {
      preferences: (patch, push = false) => {
        saved = { ...saved, ...patch };
        preferencesRevision += 1;
        if (push) manager?.send(current());
      },
      bots: (next, push = false) => {
        bots = next;
        botsRevision += 1;
        if (push) manager?.send(current());
      },
    },
  };
  let manager: { send: (data: string) => void } | undefined;
  const created: string[] = [];
  const closeTail = new Map<string, () => void>();
  let compactRequest: string | undefined;
  let compactResult: { request: string; code?: string; before?: number; after?: number } | undefined;
  type FakeGoal = { state: "set"; text: string; saved: boolean } | { state: "none" };
  let goal: FakeGoal | undefined = canGoal
    ? initialGoal ? { state: "set", text: initialGoal.text, saved: initialGoal.saved ?? true } : { state: "none" }
    : undefined;
  let goalRequest: string | undefined;
  let goalResult: { request: string; code: string } | undefined;
  let background: BgState | undefined = initialBackground === undefined ? undefined : {
    state: initialBackground.state ?? "ok",
    items: (initialBackground.items ?? []).map((item, i) => ({
      kind: item.kind, id: item.id, label: item.label,
      started_ms: item.started_ms ?? Date.now() - 10_000 - i * 1_000,
      ...(item.target !== undefined && { target: item.target }),
      ...(item.stopping === true && { stopping: true as const }),
    })),
    queued: initialBackground.queued ?? 0,
    omitted: initialBackground.omitted ?? 0,
  };
  let replyRunning = false;
  let steerRequest: string | undefined;
  let steerResult: { request: string; code: SteerCode } | undefined;
  let language: PreferenceLanguage | null = ask?.language ?? null;
  let askCommands: boolean | undefined = ask?.saved;
  /** The task created last was started with "Allow all": its `task_info` says so, as the host's does. */
  let allowAll = false;
  /** The task created last carries a kept chat on: it keeps that chat's folder and has changed nothing yet. */
  let carried = false;
  /** Whether the task created last asks. */
  let asking = false;
  let notifications: boolean | null = null;
  let sidebarCollapsed: boolean | null = null;
  /** The other remembered choices: a write that is accepted shows up in the next snapshot, like the real host's file. */
  let saved: { sandbox: unknown; model: unknown; theme: unknown; text_size: unknown } = { sandbox: null, model: null, theme: theme ?? null, text_size: null };
  let bots: BotProfile[] | undefined = savedBots;
  /** The tasks the last create/close left, so a bots snapshot does not drop them. */
  let tasks: object[] = firstRun || ask?.openTask ? (base.tasks as object[]) : [];
  let preferencesShown = firstRun || savedPreferences || ask !== undefined;
  /** The current snapshot: tasks, preferences (once the host shows them) and bots, so no reply drops any of them. */
  const current = () => frame({ ...base, tasks, ...failed, ...(preferencesShown && { preferences: preferences(false) }) });
  /** What the snapshot says of a task that could not start. */
  let failed: object = {};
  /** The host's opaque revision tokens (#369), one per kind; a full write built from another one is answered `stale`. */
  let preferencesRevision = 1;
  let botsRevision = 1;
  const revision = (n: number) => n.toString(16).padStart(16, "0");
  /** Every snapshot carries the current bots once the host has a bot store, and each shown value its revision. */
  const frame = (value: object) => JSON.stringify({
    ...value,
    ...("preferences" in value && { preferences_revision: revision(preferencesRevision) }),
    ...(bots && { bots, bots_revision: revision(botsRevision) }),
    ...(ask && { ask_available: ask.available }),
  });
  const preferences = (first: boolean) => ({ language, ...saved, notifications, sidebar_collapsed: sidebarCollapsed, model_reset: false, first_run: first, ...(askCommands !== undefined && { ask_commands: askCommands }) });
  await page.routeWebSocket(/\/manage$/, (ws) => {
    manager = ws;
    bridge.manage = (frame) => ws.send(JSON.stringify(frame));
    ws.send(frame(firstRun ? { ...base, preferences: preferences(true) } : { ...base, tasks: ask?.openTask ? tasks : [], ...((savedPreferences || ask) && { preferences: preferences(false) }) }));
    ws.onMessage((raw) => {
      const command = JSON.parse(String(raw)) as { type: string; request?: string; base?: unknown; task?: unknown; language?: unknown; notifications?: unknown; sidebar_collapsed?: unknown; bots?: unknown;
        sandbox?: unknown; model?: unknown; theme?: unknown; text_size?: unknown; ask_commands?: unknown };
      bridge.managed.push(command);
      // Like the carrier: every result frame is followed by the current snapshot frame.
      if (command.type === "preferences" && command.request) {
        const stale = command.base !== revision(preferencesRevision);
        if (!stale) {
          if (command.language === null) language = null;
          else language = PREFERENCE_LANGUAGES.find((allowed) => allowed === command.language) ?? language;
          if (command.notifications === null || typeof command.notifications === "boolean") notifications = command.notifications;
          if (command.sidebar_collapsed === null || typeof command.sidebar_collapsed === "boolean") sidebarCollapsed = command.sidebar_collapsed;
          if (typeof command.ask_commands === "boolean") askCommands = command.ask_commands; // absent keeps the saved one
          saved = { sandbox: command.sandbox ?? null, model: command.model ?? null, theme: command.theme ?? null, text_size: command.text_size ?? null };
          preferencesRevision += 1;
        }
        bridge.preferenceResults.push(stale ? "stale" : "accepted");
        const answer = () => {
          ws.send(JSON.stringify({ type: "result", operation: "preferences", id: command.request, disposition: stale ? "stale" : "accepted" }));
          preferencesShown = true;
          ws.send(current());
        };
        if (bridge.holdPreferences) {
          bridge.holdPreferences = false; // only the first write is held
          bridge.releasePreferences = answer;
        } else answer();
      }
      if (command.type === "bots" && command.request && Array.isArray(command.bots)) {
        const stale = command.base !== revision(botsRevision);
        if (!stale) {
          bots = command.bots as BotProfile[];
          botsRevision += 1;
        }
        ws.send(JSON.stringify({ type: "result", operation: "bots", id: command.request, disposition: stale ? "stale" : "accepted" }));
        ws.send(current());
      }
      if (command.type === "close" && typeof command.task === "string") {
        // Accept the close; the task socket separately delivers its final dispositions.
        ws.send(JSON.stringify({ type: "result", operation: "close", id: command.task, disposition: "accepted" }));
        closeTail.get(command.task)?.();
        tasks = tasks.filter((t) => (t as { task: string }).task !== command.task);
        ws.send(current());
      }
      if (command.type === "create" && command.request) {
        // The first create makes TASK; a later one makes TASK2 next to it (a distinct id: the deck keys tasks by it).
        const second = created.length > 0;
        created.push(command.request);
        asking = command.ask_commands === true;
        allowAll = command.sandbox === "allow-all";
        carried = "continue_chat" in command;
        const answer = () => {
          ws.send(JSON.stringify({ type: "result", operation: "create", id: command.request, disposition: "accepted" }));
          const refused = "continue_chat" in command ? bridge.continueFails : false;
          const phase = bridge.failStart ? "failed" : "ready";
          const id = second ? TASK2 : TASK;
          if (bridge.failStart) failed = { failed: id, ...(bridge.failStart === "limited" && { allow_all_failed: [{ task: id, reason: "limited" }] }) };
          if (refused) {
            // The host can finish teardown before the failure snapshot reaches the page: the reason outlives the row.
            failed = { failed: id, continue_failed: [{ task: id, reason: refused }] };
            ws.send(current());
            return;
          }
          tasks = second
            ? [...tasks.filter((t) => (t as { task: string }).task !== TASK2), { task: TASK2, request: command.request, phase }]
            : [{ task: TASK, request: command.request, phase }];
          ws.send(current());
        };
        if (bridge.hold) bridge.release = () => { bridge.hold = false; answer(); };
        else answer();
      }
    });
  });
  await page.routeWebSocket(new RegExp(`/task/${TASK2}/ws$`), (ws) => {
    ws.send(JSON.stringify(taskInfo));
    ws.send(JSON.stringify(changedFiles));
    closeTail.set(TASK2, () => {
      ws.send(JSON.stringify({ type: "managed_prompt_tail" }));
      ws.close({ code: 4001 });
      closeTail.delete(TASK2);
    });
    ws.onClose(() => { closeTail.delete(TASK2); });
    // The second task acknowledges delivery but provides no reply text (#509).
    ws.onMessage((raw) => {
      const command = JSON.parse(String(raw)) as Record<string, unknown>;
      bridge.sent.push(command);
      if (command.type === "managed_prompt") {
        ws.send(JSON.stringify({ type: "managed_prompt_queued", id: command.id }));
        ws.send(JSON.stringify({ type: "managed_prompt_state", id: command.id, prompt_id: command.prompt_id, state: "sent" }));
      }
    });
  });
  await page.routeWebSocket(new RegExp(`/task/${TASK}/ws$`), (ws) => {
    const unwritten: { id: number; prompt_id: unknown }[] = [];
    closeTail.set(TASK, () => {
      for (const prompt of unwritten) ws.send(JSON.stringify({ type: "managed_prompt_state", ...prompt, state: "not_sent" }));
      ws.send(JSON.stringify({ type: "managed_prompt_tail" }));
      ws.close({ code: 4001 });
      closeTail.delete(TASK);
    });
    ws.onClose(() => { closeTail.delete(TASK); });
    const own = carried ? { ...taskInfo, folder: "~/shop" } : taskInfo;
    const sendInfo = () => {
      const info = {
        ...own,
        ...(allowAll && { sandbox: "allow-all", confined: false }),
        ...(canCompact && { switch_from: taskInfo.model, can_compact: true, compact_request: compactRequest, compact_result: compactResult }),
        ...(canGoal && { goal }),
        ...(canGoal && goalRequest && { goal_request: goalRequest }),
        ...(canGoal && goalResult && { goal_result: goalResult }),
        ...(background && { background }),
        ...(canSteer && { can_steer: true, steer_request: steerRequest, steer_result: steerResult }),
      };
      ws.send(JSON.stringify(ask?.unmet ? { ...info, ask_unmet: true } : asking ? { ...info, ask_commands: true } : info));
    };
    bridge.push = (frame) => {
      const event = frame as { type?: string; id?: number; state?: string; request?: string; code?: string; before?: number; after?: number };
      if (event.type === "turn_started") replyRunning = true;
      if (event.type === "turn_ended") replyRunning = false;
      if (event.type === "compact_result" && event.request && event.request === compactRequest) {
        const { request, code, before, after } = event;
        compactRequest = undefined;
        compactResult = { request, code, before, after };
        // A live snapshot can describe completion before the correlated event arrives.
        sendInfo();
      }
      if (event.type === "managed_prompt_state" && event.state !== "held") {
        const at = unwritten.findIndex((prompt) => prompt.id === event.id);
        if (at !== -1) unwritten.splice(at, 1);
      }
      if (event.type === "background") {
        const { state, items, queued, omitted } = frame as unknown as BgState;
        background = { state, items, queued, omitted };
      }
      ws.send(JSON.stringify(frame));
    };
    bridge.settleSteer = (code, snapshotFirst = false) => {
      if (!steerRequest) throw new Error("No Send now request to settle");
      steerResult = { request: steerRequest, code };
      steerRequest = undefined;
      if (snapshotFirst) sendInfo();
      ws.send(JSON.stringify({ type: "steer_result", ...steerResult }));
    };
    bridge.drop = () => { closeTail.delete(TASK); ws.close(); };
    sendInfo();
    ws.send(JSON.stringify(carried ? { type: "changed_files", files: [], more: 0, outside: 0, unshown: 0, unlisted: false } : changedFiles));
    ws.onMessage((raw) => {
      const command = JSON.parse(String(raw)) as Record<string, unknown>;
      bridge.sent.push(command);
      // Leave compaction in flight until the test pushes its result; a reattached socket reports the request again.
      if (canCompact && command.type === "compact" && typeof command.request === "string" && !compactRequest) {
        compactRequest = command.request;
        sendInfo();
      }
      if (command.type === "stop_compact" && compactRequest && command.request === compactRequest) {
        bridge.push({ type: "compact_result", request: compactRequest, code: "interrupted" });
      }
      // Keep the request pending until the test settles it; a reattachment also sees it in task_info.
      if (canSteer && command.type === "steer" && typeof command.request === "string" && !steerRequest) {
        steerRequest = command.request;
        sendInfo();
      }
      if (canGoal && command.type === "set_goal" && typeof command.request === "string" && typeof command.text === "string") {
        const request = command.request;
        const text = command.text;
        const trimmed = goalText(text);
        // A bad text is refused before anything is reported as a request.
        if (text !== "" && (trimmed === "" || [...trimmed].length > MAX_GOAL_CHARS || goalBytes(trimmed) > MAX_GOAL_BYTES || trimmed.toLowerCase() === "clear")) {
          goalResult = { request, code: "refused" };
          ws.send(JSON.stringify({ type: "goal_result", request, code: "refused" }));
          return;
        }
        // The driver refuses a change while a reply runs, without reporting a request either.
        if (replyRunning) {
          goalResult = { request, code: "busy" };
          ws.send(JSON.stringify({ type: "goal_result", request, code: "busy" }));
          return;
        }
        goalRequest = request;
        sendInfo();
        const code = "done";
        if (text === "") {
          goal = { state: "none" };
          ws.send(JSON.stringify({ type: "goal", state: "none" }));
        } else {
          goal = { state: "set", text: trimmed, saved: true };
          ws.send(JSON.stringify({ type: "goal", state: "set", text: trimmed, saved: true }));
        }
        goalRequest = undefined;
        goalResult = { request, code };
        ws.send(JSON.stringify({ type: "goal_result", request, code }));
        return;
      }
      if (background && command.type === "stop_background" && typeof command.request === "string" && typeof command.target === "string") {
        const request = String(command.request);
        const target = String(command.target);
        const code = backgroundStop;
        if (code === "stopping") {
          background = { ...background, items: background.items.map((item) => (item.target === target ? { ...item, stopping: true as const } : item)) };
          sendInfo();
          ws.send(JSON.stringify({ type: "background", ...background }));
          ws.send(JSON.stringify({ type: "background_stop", request, target, code }));
        } else if (code === "already_finished") {
          background = { ...background, items: background.items.filter((item) => item.target !== target) };
          ws.send(JSON.stringify({ type: "background_stop", request, target, code }));
          sendInfo();
          ws.send(JSON.stringify({ type: "background", ...background }));
        } else {
          ws.send(JSON.stringify({ type: "background_stop", request, target, code }));
        }
        return;
      }
      if (resolveApprovals && command.type === "approval_reply") {
        ws.send(JSON.stringify({ type: "approval_resolved", id: command.id, decision: command.decision, error: null }));
      }
      if (command.type === "managed_prompt") {
        ws.send(JSON.stringify({ type: "managed_prompt_queued", id: command.id }));
        // A prompt the host is holding is receipted and nothing else: no turn runs until the test says so.
        if (bridge.holdPrompt) {
          if (typeof command.id === "number") unwritten.push({ id: command.id, prompt_id: command.prompt_id });
          return;
        }
        ws.send(JSON.stringify({ type: "managed_prompt_state", id: command.id, prompt_id: command.prompt_id, state: "sent" }));
        const answer = bridge.refuse !== null ? { type: "error", code: bridge.refuse } : bridge.duplicate ? { type: "turn_ended", stop_reason: "duplicate_skipped" } : null;
        if (answer !== null) {
          if (bridge.holdAnswer) bridge.releaseAnswer = () => { bridge.holdAnswer = false; ws.send(JSON.stringify(answer)); };
          else ws.send(JSON.stringify(answer));
          return;
        }
        ws.send(JSON.stringify({ type: "turn_started" }));
        replyRunning = true;
        if (!bridge.quietTurn) ws.send(JSON.stringify({ type: "text", text: reply }));
        const end = () => { replyRunning = false; ws.send(JSON.stringify({ type: "turn_ended", stop_reason: "done" })); };
        if (bridge.holdTurn) bridge.releaseTurn = () => { bridge.holdTurn = false; end(); };
        else end();
      }
      if (command.type === "skill_info") {
        ws.send(JSON.stringify({ type: "skill_info", id: command.id, ...(bridge.skills.get(String(command.name)) ?? { status: "none" }) }));
      }
      if (command.type === "preview") {
        const answer = () => {
          const known = bridge.previews.get(String(command.path));
          if (known === undefined) ws.send(JSON.stringify({ type: "preview", id: command.id, path: "", refused: "not_listed" }));
          else ws.send(JSON.stringify(typeof known === "string" ? { type: "preview", id: command.id, path: command.path, text: known } : { type: "preview", id: command.id, path: command.path, refused: known.refused }));
        };
        if (bridge.holdPreviews) bridge.releasePreviews = () => { bridge.holdPreviews = false; answer(); };
        else answer();
      }
    });
  });
  return bridge;
}
