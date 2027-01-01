import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BOT_EMOJI, REJECTED_REASONS, managementEvent, managementSocket, modelIdOk, taskSocket } from "./management";

const initial = { task: "0000000000000001", request: null, phase: "ready" };
const next = { task: "0000000000000002", request: "001122aabbccddee", phase: "starting" };
const golden = (name: string) =>
  readFileSync(resolve(process.cwd(), `../contract/fixtures/management/${name}.json`), "utf8").trim();
const REV = "0000000000000003";
const origin = { protocol: "http:", hostname: "127.0.0.1", port: "44125" };

describe("desktop management contract", () => {
  it("recognizes the server's bounded snapshot and rejection vocabulary", () => {
    const tasks = [initial, next];
    expect(managementEvent(JSON.stringify({ type: "snapshot", tasks }))).toEqual({
      type: "snapshot", tasks, startupFailures: [], recentFolders: [], sandboxChoice: false, models: [], defaultModel: null, preferences: null, preferencesRevision: null, bots: null, botsRevision: null, setupCheck: null,
    });
    expect(managementEvent('{"type":"rejected","reason":"busy"}')).toEqual({
      type: "rejected", reason: "busy",
    });
    const unknown = { type: "result", operation: "close", id: initial.task, disposition: "unknown" };
    expect(managementEvent(JSON.stringify(unknown))).toEqual(unknown);
    expect(managementEvent(JSON.stringify({ ...unknown, disposition: "external-error" }))).toBeNull();
  });

  it("keeps the startup failure and unresolved exit on the same owned task", () => {
    const event = {
      type: "snapshot",
      tasks: [initial, { ...next, phase: "failed_unconfirmed" }],
      failed: next.task,
    };
    expect(managementEvent(JSON.stringify(event))).toEqual({
      type: "snapshot", tasks: event.tasks, startupFailures: [next.task], recentFolders: [], sandboxChoice: false, models: [], defaultModel: null, preferences: null, preferencesRevision: null, bots: null, botsRevision: null, setupCheck: null,
    });
  });

  it("preserves two distinct failure IDs in producer order and rejects malformed histories", () => {
    const snapshot = { type: "snapshot", tasks: [] };
    const failed = [next.task, initial.task];
    expect(managementEvent(JSON.stringify({ ...snapshot, failed }))).toEqual({
      ...snapshot, startupFailures: failed, recentFolders: [], sandboxChoice: false, models: [], defaultModel: null, preferences: null, preferencesRevision: null, bots: null, botsRevision: null, setupCheck: null,
    });
    for (const invalid of [[], [next.task], [next.task, next.task], [...failed, "0000000000000003"],
      [next.task, "bad-id"], null]) {
      expect(managementEvent(JSON.stringify({ ...snapshot, failed: invalid }))).toBeNull();
    }
  });

  it("rejects a foreign destination, duplicate ID, overflow or unknown state", () => {
    for (const tasks of [
      [{ ...initial, task: "ws://elsewhere.invalid/ws" }],
      [{ ...initial, url: "ws://elsewhere.invalid/ws" }],
      [initial, initial],
      [initial, next, { ...next, task: "0000000000000003" }],
      [{ ...initial, phase: "show-untrusted-text" }],
      [{ ...initial, request: "not-an-id" }],
    ]) {
      expect(managementEvent(JSON.stringify({ type: "snapshot", tasks }))).toBeNull();
    }
    expect(managementEvent("x".repeat(16385))).toBeNull();
  });

  it("builds URLs only from a loopback browser origin and validated selector", () => {
    expect(managementSocket(origin)).toBe("ws://127.0.0.1:44125/manage");
    expect(taskSocket(next.task, origin)).toBe("ws://127.0.0.1:44125/task/0000000000000002/ws");
    expect(taskSocket("0000000000000002\n", origin)).toBeNull();
    expect(taskSocket("ws://elsewhere.invalid", origin)).toBeNull();
    expect(managementSocket({ ...origin, hostname: "elsewhere.invalid" })).toBeNull();
    expect(managementSocket({ ...origin, port: "65536" })).toBeNull();
  });
});

describe("setup check in the management snapshot", () => {
  const version = { major: 9999, minor: 0, patch: 9999 };
  const setup = {
    chela: { state: "warn", code: "no_grok_login", version },
    config: { state: "warn", code: "dev_env" },
    sign_in: { state: "ok", code: "no_problem_seen" },
    folder: { state: "fail", code: "not_writable" },
  };
  const frame = (setup_check: unknown) => JSON.stringify({ type: "snapshot", tasks: [], setup_check });

  it("accepts the inclusive wire version bounds", () => {
    expect(managementEvent(frame(setup))).toMatchObject({
      setupCheck: { chela: setup.chela, config: setup.config, signIn: setup.sign_in, folder: setup.folder },
    });
  });

  it("accepts a config check that couldn't finish only as a warning", () => {
    const unknown = { state: "warn", code: "unknown" };
    expect(managementEvent(frame({ ...setup, config: unknown }))).toMatchObject({ setupCheck: { config: unknown } });
    expect(managementEvent(frame({ ...setup, config: { ...unknown, state: "ok" } }))).toBeNull();
  });

  it("rejects the entire snapshot for invalid row shapes, codes or states", () => {
    for (const invalid of [null, [], "setup", {}, { ...setup, extra: true }]) {
      expect(managementEvent(frame(invalid))).toBeNull();
    }
    for (const row of ["chela", "config", "sign_in", "folder"] as const) {
      for (const invalid of [undefined, [], null, { ...setup[row], extra: true },
        { ...setup[row], code: "toString" }, { ...setup[row], code: "ac21-marker" },
        { ...setup[row], state: "other" }, { ...setup[row], state: setup[row].state === "ok" ? "warn" : "ok" },
        { ...setup[row], state: undefined, extra: true }]) {
        expect(managementEvent(frame({ ...setup, [row]: invalid }))).toBeNull();
      }
      expect(managementEvent(frame({ ...setup, [row]: undefined, extra: setup[row] }))).toBeNull();
    }
  });

  it("rejects the entire snapshot for invalid versions", () => {
    const withVersion = (version: unknown) => frame({ ...setup, chela: { ...setup.chela, version } });
    for (const invalid of [undefined, null, [], "1.51.0", { ...version, extra: 0 }, { major: 1, minor: 51 }]) {
      expect(managementEvent(withVersion(invalid))).toBeNull();
    }
    for (const part of ["major", "minor", "patch"] as const) {
      for (const invalid of ["1", 1.5, -1, 10000, null]) {
        expect(managementEvent(withVersion({ ...version, [part]: invalid }))).toBeNull();
      }
      expect(managementEvent(withVersion({ ...version, [part]: undefined, extra: 0 }))).toBeNull();
    }
  });
});

describe("task start options in the management contract", () => {

  it("reads the shared snapshot and rejection fixtures", () => {
    expect(managementEvent(golden("snapshot_options"))).toEqual({
      type: "snapshot", tasks: [initial], startupFailures: [],
      recentFolders: ["~/Downloads", "~/Documents/shop"], sandboxChoice: true, models: [], defaultModel: null, preferences: null, preferencesRevision: null, bots: null, botsRevision: null, setupCheck: null,
    });
    expect(managementEvent(golden("rejected_folder"))).toEqual({ type: "rejected", reason: "folder_missing" });
    expect(managementEvent(golden("rejected_confirm_required"))).toEqual({ type: "rejected", reason: "confirm_required" });
    expect(managementEvent(golden("rejected_sandbox_unavailable"))).toEqual({ type: "rejected", reason: "sandbox_unavailable" });
    expect(managementEvent(golden("rejected_model"))).toEqual({ type: "rejected", reason: "model_not_offered" });
    expect(managementEvent(golden("snapshot_models"))).toEqual({
      type: "snapshot", tasks: [], startupFailures: [], recentFolders: [], sandboxChoice: true,
      models: [{ id: "agent/claude-sonnet-5", provider: "claude_code" }, { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }],
      defaultModel: "agent/claude-sonnet-5", preferences: null, preferencesRevision: null, bots: null, botsRevision: null, setupCheck: null,
    });
  });

  it("knows exactly the bridge's rejection reasons (shared list, drift guard)", () => {
    expect([...REJECTED_REASONS]).toEqual(JSON.parse(golden("rejected_reasons")));
  });

  it("accepts a snapshot with or without the new keys, alongside a startup failure", () => {
    const base = { type: "snapshot", tasks: [initial] };
    expect(managementEvent(JSON.stringify(base))).toMatchObject({ recentFolders: [], sandboxChoice: false });
    expect(managementEvent(JSON.stringify({ ...base, recent_folders: [] }))).toMatchObject({ recentFolders: [] });
    expect(managementEvent(JSON.stringify({ ...base, sandbox_choice: false }))).toMatchObject({ sandboxChoice: false });
    expect(managementEvent(JSON.stringify({ ...base, failed: initial.task, recent_folders: ["/w"], sandbox_choice: true })))
      .toEqual({ type: "snapshot", tasks: [initial], startupFailures: [initial.task], recentFolders: ["/w"], sandboxChoice: true, models: [], defaultModel: null, preferences: null, preferencesRevision: null, bots: null, botsRevision: null, setupCheck: null });
  });

  it("rejects malformed recent folders or choice flags", () => {
    const base = { type: "snapshot", tasks: [] };
    for (const recent_folders of [
      ["1", "2", "3", "4", "5", "6"], [3], [""], ["x".repeat(1025)], ["/a\nb"], ["/\u202egpj"], ["/a\u200bb"],
      ["/\u061cx"], ["/\ufeffx"], ["/\u{e0041}x"], ["/\u0085x"], "~/a", null, {},
    ]) {
      expect(managementEvent(JSON.stringify({ ...base, recent_folders })), JSON.stringify(recent_folders)).toBeNull();
    }
    for (const sandbox_choice of ["true", 1, null]) {
      expect(managementEvent(JSON.stringify({ ...base, sandbox_choice }))).toBeNull();
    }
    expect(managementEvent(JSON.stringify({ ...base, recent_folders: [], extra: 1 }))).toBeNull();
  });

  it("accepts a worst-case snapshot up to the new size limit", () => {
    const recent_folders = Array.from({ length: 5 }, (_, i) => `/${i}${'\\"'.repeat(511)}`.slice(0, 1024));
    const raw = JSON.stringify({ type: "snapshot", tasks: [initial, next], recent_folders, sandbox_choice: true });
    expect(raw.length).toBeGreaterThan(10000);
    expect(managementEvent(raw)).toMatchObject({ recentFolders: recent_folders });
    const padded = `${JSON.stringify({ type: "snapshot", tasks: [] })}${" ".repeat(31000)}`;
    expect(managementEvent(padded)).not.toBeNull();
    expect(managementEvent(`${padded}${" ".repeat(32768 - padded.length + 1)}`)).toBeNull();
  });

  it("knows every rejection reason and no other", () => {
    for (const reason of REJECTED_REASONS) {
      expect(managementEvent(JSON.stringify({ type: "rejected", reason }))).toEqual({ type: "rejected", reason });
    }
    for (const reason of ["folder_gone", "ENOENT", "", null]) {
      expect(managementEvent(JSON.stringify({ type: "rejected", reason }))).toBeNull();
    }
  });

  it("reads offered models within the bridge's limits and projects an unknown provider", () => {
    const base = { type: "snapshot", tasks: [] };
    const model = (id: string, provider = "anthropic") => ({ id, provider });
    const eight = Array.from({ length: 8 }, (_, i) => model(`m${i}${"x".repeat(125)}`.slice(0, 128)));
    expect(managementEvent(JSON.stringify({ ...base, models: eight, default_model: eight[0]!.id })))
      .toMatchObject({ models: eight, defaultModel: eight[0]!.id });
    expect(managementEvent(JSON.stringify({ ...base, models: [model("x", "future_service")], default_model: "x" })))
      .toMatchObject({ models: [{ id: "x", provider: "other" }], defaultModel: "x" });
    expect(managementEvent(JSON.stringify({ ...base, models: [], default_model: null })))
      .toMatchObject({ models: [], defaultModel: null });
    for (const [models, default_model] of [
      [[...eight, model("m9")], eight[0]!.id], // more than 8
      [[model("a"), model("b")], "b"], // default must be the first
      [[model("a")], "c"], // default must be offered
      [[model("a")], null],
      [[], "a"],
      [[model("a"), model("a")], "a"], // duplicate
      [[{ id: "a" }], "a"],
      [[{ ...model("a"), extra: 1 }], "a"],
      [[model("a", 3 as never)], "a"],
      [[model("-a")], "-a"],
      ["a", "a"],
      [null, null],
    ] as const) {
      expect(managementEvent(JSON.stringify({ ...base, models, default_model })), JSON.stringify(models)).toBeNull();
    }
    // One key without the other is malformed.
    expect(managementEvent(JSON.stringify({ ...base, models: [] }))).toBeNull();
    expect(managementEvent(JSON.stringify({ ...base, default_model: null }))).toBeNull();
  });

  it("keeps picture hints for offered models only when literally true", () => {
    const snapshot = {
      type: "snapshot", tasks: [], default_model: "vision", models: [
        { id: "vision", provider: "openai", pictures: true },
        { id: "text", provider: "anthropic", pictures: "true" },
        { id: "legacy", provider: "anthropic" },
      ],
    };
    expect(managementEvent(JSON.stringify(snapshot))).toMatchObject({ models: [
      { id: "vision", provider: "openai", pictures: true },
      { id: "text", provider: "anthropic" },
      { id: "legacy", provider: "anthropic" },
    ] });
  });

  it("applies the bridge's model id rule", () => {
    for (const ok of ["agent/claude-sonnet-5", "chatgpt-codex/gpt-6.2", "opus", "a@b:c+d", "gpt-6..2", "x".repeat(128)]) {
      expect(modelIdOk(ok), ok).toBe(true);
    }
    for (const bad of ["", "x".repeat(129), "-x", "--model", "/abs", "@x", "@file.txt", "a//b", "a/../b", "..", "a b", "a\u0000b", "a\u202eb", "modèle", "a\\b", 3, null]) {
      expect(modelIdOk(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("fits the bridge's worst case with models under the size limit", () => {
    const recent_folders = Array.from({ length: 5 }, (_, i) => `/${i}${'\\"'.repeat(511)}`.slice(0, 1024));
    const models = Array.from({ length: 8 }, (_, i) => ({ id: `agent/${i}${"x".repeat(128)}`.slice(0, 128), provider: "claude_code" }));
    const raw = JSON.stringify({ type: "snapshot", tasks: [initial, next], failed: [next.task, initial.task], recent_folders, sandbox_choice: true, models, default_model: models[0]!.id });
    expect(raw.length).toBeLessThanOrEqual(32768);
    expect(managementEvent(raw)).toMatchObject({ models, recentFolders: recent_folders });
  });
  it("reads the shared preferences fixtures (snapshot and result)", () => {
    expect(managementEvent(golden("snapshot_preferences"))).toEqual({
      type: "snapshot", tasks: [], startupFailures: [], recentFolders: ["~/shop"], sandboxChoice: true,
      models: [{ id: "agent/claude-sonnet-5", provider: "claude_code" }, { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }],
      defaultModel: "agent/claude-sonnet-5",
      setupCheck: null,
      bots: null,
      botsRevision: null,
      preferencesRevision: "0000000000000003",
      preferences: { language: "th", sandbox: "read-only", model: "chatgpt-codex/gpt-6.2", theme: "light", textSize: "l", notifications: true, sidebarCollapsed: true, modelReset: false, firstRun: false },
    });
    expect(managementEvent(golden("result_preferences"))).toEqual({
      type: "result", operation: "preferences", id: "00112233aabbccdd", disposition: "accepted",
    });
  });

  it("reads whether chela can ask, and the saved switch, only as booleans", () => {
    const fixture = golden("snapshot_preferences_ask");
    expect(managementEvent(fixture)).toMatchObject({ askAvailable: true, preferences: { askCommands: true } });
    expect(managementEvent(fixture.replace('"ask_available":true', '"ask_available":false'))).toMatchObject({ askAvailable: false });
    const without = managementEvent(golden("snapshot_preferences"))!;
    expect(without).not.toHaveProperty("askAvailable");
    expect(without).not.toHaveProperty("preferences.askCommands");
    for (const odd of ['"true"', "1", "null"]) {
      expect(managementEvent(fixture.replace('"ask_available":true', `"ask_available":${odd}`)), odd).toBeNull();
      expect(managementEvent(fixture.replace('"ask_commands":true', `"ask_commands":${odd}`)), odd).toBeNull();
    }
  });

  it("parses Japanese and Simplified Chinese as wire languages", () => {
    const fixture = golden("snapshot_preferences_zh_hans");
    expect(managementEvent(fixture)).toMatchObject({ type: "snapshot", preferences: { language: "zh-Hans" } });
    expect(managementEvent(fixture.replace('"language":"zh-Hans"', '"language":"ja"')))
      .toMatchObject({ type: "snapshot", preferences: { language: "ja" } });
  });

  it("reads preferences only within closed sets, with an offered model or null", () => {
    const models = [{ id: "a", provider: "anthropic" }, { id: "b", provider: "zai" }];
    const base = { type: "snapshot", tasks: [], models, default_model: "a", preferences_revision: REV };
    const ok = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false };
    expect(managementEvent(JSON.stringify({ ...base, preferences: ok })))
      .toMatchObject({ preferences: { language: null, sandbox: null, model: null, notifications: null, sidebarCollapsed: null, modelReset: false, firstRun: false } });
    expect(managementEvent(JSON.stringify({ ...base, preferences: { language: "en", sandbox: "workspace-write", model: "b", theme: "system", text_size: "s", notifications: false, sidebar_collapsed: null, model_reset: true, first_run: true } })))
      .toEqual(expect.objectContaining({ preferences: { language: "en", sandbox: "workspace-write", model: "b", theme: "system", textSize: "s", notifications: false, sidebarCollapsed: null, modelReset: true, firstRun: true } }));
    // Without a catalog only the default model (null) can be remembered.
    expect(managementEvent(JSON.stringify({ type: "snapshot", tasks: [], preferences: ok, preferences_revision: REV }))).toMatchObject({ preferences: { model: null } });
    for (const patch of [
      { sandbox: "danger-full-access" }, // Full access is never remembered
      { sandbox: "full" }, { sandbox: "read_only" }, { language: "fr" }, { language: "TH" }, { language: 1 },
      { language: "zh_hans" }, { language: "zh-hans" }, { language: "ZH-HANS" },
      { language: "zh" }, { language: "zh-CN" }, { language: "zh-Hant" },
      { language: "jp" }, { language: "JA" }, { language: "" }, { language: true }, { language: ["ja"] },
      { model: "c" }, // not offered
      { theme: "Light" }, { theme: "neon" }, { text_size: "xl" }, { text_size: 7 },
      { notifications: "true" }, { notifications: 1 }, { notifications: {} },
      { model: 3 }, { model_reset: "false" }, { model_reset: null }, { extra: 1 },
      { first_run: "true" }, { first_run: null }, { first_run: 1 }, // item 7: a boolean only
    ]) {
      expect(managementEvent(JSON.stringify({ ...base, preferences: { ...ok, ...patch } })), JSON.stringify(patch)).toBeNull();
    }
    for (const preferences of [
      { ...ok, notifications: undefined }, { ...ok, notifications: undefined, extra: null },
      { ...ok, theme: undefined }, { ...ok, text_size: undefined }, { ...ok, theme: undefined, extra: null },
    ]) {
      expect(managementEvent(JSON.stringify({ ...base, preferences }))).toBeNull();
    }
    // Older preferences shapes are refused; the bridge and UI ship together.
    for (const preferences of [null, [], "th", {}, { language: null, sandbox: null, model: null },
      { language: null, sandbox: null, model: null, model_reset: false }]) {
      expect(managementEvent(JSON.stringify({ ...base, preferences })), JSON.stringify(preferences)).toBeNull();
    }
    expect(managementEvent(JSON.stringify({ type: "snapshot", tasks: [], preferences: { ...ok, model: "a" }, preferences_revision: REV }))).toBeNull();
  });

  it("pairs preferences with their revision and reads the stale result for the two full writes only", () => {
    const ok = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false };
    const frame = { type: "snapshot", tasks: [], preferences: ok };
    expect(managementEvent(JSON.stringify(frame))).toBeNull(); // values without a token
    expect(managementEvent(JSON.stringify({ type: "snapshot", tasks: [], preferences_revision: REV }))).toBeNull(); // a token alone
    for (const bad of ["", "000000000000000", "00000000000000003", "000000000000000G", "000000000000000A", 3, null]) {
      expect(managementEvent(JSON.stringify({ ...frame, preferences_revision: bad })), String(bad)).toBeNull();
    }
    expect(managementEvent(golden("result_stale"))).toEqual({ type: "result", operation: "preferences", id: "00112233aabbccdd", disposition: "stale" });
    const stale = { type: "result", id: initial.task, disposition: "stale" };
    expect(managementEvent(JSON.stringify({ ...stale, operation: "bots" }))).toEqual({ ...stale, operation: "bots" });
    for (const operation of ["create", "close"]) {
      expect(managementEvent(JSON.stringify({ ...stale, operation })), operation).toBeNull();
    }
  });

  it("knows the preferences result and no other new operation", () => {
    const result = { type: "result", operation: "preferences", id: initial.task, disposition: "denied" };
    expect(managementEvent(JSON.stringify(result))).toEqual(result);
    for (const operation of ["preference", "settings", "save", null]) {
      expect(managementEvent(JSON.stringify({ ...result, operation }))).toBeNull();
    }
  });

  it("fits the bridge's worst case with preferences under the size limit", () => {
    const recent_folders = Array.from({ length: 5 }, (_, i) => `/${i}${'\\"'.repeat(511)}`.slice(0, 1024));
    const models = Array.from({ length: 8 }, (_, i) => ({ id: `agent/${i}${"x".repeat(128)}`.slice(0, 128), provider: "claude_code" }));
    const preferences = { language: "th", sandbox: "workspace-write", model: models[7]!.id, theme: "system", text_size: "l", notifications: false, sidebar_collapsed: null, model_reset: true, first_run: false };
    const raw = JSON.stringify({ type: "snapshot", tasks: [initial, next], failed: [next.task, initial.task], recent_folders, sandbox_choice: true, models, default_model: models[0]!.id, preferences, preferences_revision: REV });
    expect(raw.length).toBeLessThanOrEqual(16384);
    expect(managementEvent(raw)).toMatchObject({ preferences: { model: models[7]!.id, modelReset: true } });
  });
});

describe("bot profiles in the management contract (#356)", () => {
  const base = { type: "snapshot", tasks: [] };
  const bot = { id: "a-1", name: "Accounting bot", emoji: "🧾", folder: "~/Accounts", model: null };

  it("reads bots, and reads their absence or null as no bot store (U2)", () => {
    expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: [bot, { ...bot, id: "b2", name: "บอทบัญชี", model: "glm-5.2" }] })))
      .toMatchObject({ bots: [bot, { id: "b2", name: "บอทบัญชี", model: "glm-5.2" }] });
    expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: [] }))).toMatchObject({ bots: [] });
    expect(managementEvent(JSON.stringify(base))).toMatchObject({ bots: null });
    expect(managementEvent(JSON.stringify({ ...base, bots: null }))).toMatchObject({ bots: null });
  });

  it("rejects the whole snapshot when one bot is bad (U1)", () => {
    const bad: unknown[] = [
      { ...bot, id: "" }, { ...bot, id: "A" }, { ...bot, id: "a".repeat(41) }, { ...bot, id: 7 },
      { ...bot, name: "" }, { ...bot, name: "x".repeat(41) }, { ...bot, name: " pad" }, { ...bot, name: "a\nb" },
      { ...bot, name: "a\u202eb" }, { ...bot, emoji: "😀" }, { ...bot, emoji: "" },
      { ...bot, folder: "" }, { ...bot, folder: "a".repeat(1025) }, { ...bot, folder: "a\u0000b" },
      { ...bot, model: "--flag" }, { ...bot, model: 7 }, { ...bot, extra: 1 }, { id: "a", name: "n", emoji: "🧾", folder: "~/f" },
      "text", null, [],
    ];
    for (const item of bad) {
      expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: [bot, item] })), JSON.stringify(item)).toBeNull();
    }
    expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: [bot, bot] }))).toBeNull(); // a repeated id
    expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: Array.from({ length: 7 }, (_, i) => ({ ...bot, id: `b${i}` })) }))).toBeNull();
    expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: "x" }))).toBeNull();
    expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: {} }))).toBeNull();
    // Forty characters is the limit, counted as characters, not UTF-16 units.
    expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: [{ ...bot, name: "𝒜".repeat(40) }] }))).not.toBeNull();
    // A name with a no-break space is valid on the bridge, so it must not brick the snapshot.
    expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: [{ ...bot, name: "a\u00a0b" }] }))).not.toBeNull();
  });

  it("pins the emoji list to the bridge's twelve strings in order (U3)", () => {
    expect([...BOT_EMOJI]).toEqual(["🧾", "📄", "🌐", "🗂️", "✍️", "📣", "📊", "🛒", "🧮", "📅", "💬", "🤖"]);
    for (const emoji of BOT_EMOJI) {
      expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV, bots: [{ ...bot, emoji }] })), emoji).not.toBeNull();
    }
  });

  it("fits the bridge's worst case with six bots under the size limit (U5)", () => {
    const folder = `/${'\\"'.repeat(511)}`.slice(0, 1024);
    const recent_folders = Array.from({ length: 5 }, (_, i) => `/${i}${'\\"'.repeat(511)}`.slice(0, 1024));
    const models = Array.from({ length: 8 }, (_, i) => ({ id: `agent/${i}${"x".repeat(128)}`.slice(0, 128), provider: "claude_code" }));
    const preferences = { language: "th", sandbox: "workspace-write", model: models[7]!.id, theme: "system", text_size: "l", notifications: false, sidebar_collapsed: null, model_reset: true, first_run: false };
    const bots = Array.from({ length: 6 }, (_, i) => ({ id: `${i}${"a".repeat(39)}`, name: "𝒜".repeat(40), emoji: "🗂️", folder, model: models[7]!.id }));
    const raw = JSON.stringify({ type: "snapshot", tasks: [initial, next], failed: [next.task, initial.task], recent_folders, sandbox_choice: true, models, default_model: models[0]!.id, preferences, preferences_revision: REV, bots, bots_revision: REV });
    expect(raw.length).toBeGreaterThan(16384);
    expect(raw.length).toBeLessThanOrEqual(32768);
    expect(managementEvent(raw)).toMatchObject({ bots: { length: 6 } });
  });

  it("pairs bots with their revision, as the bridge does", () => {
    expect(managementEvent(golden("snapshot_bots"))).toMatchObject({ bots: [], botsRevision: "0000000000000002", preferences: null, preferencesRevision: null });
    // Values without a token, or a token without values, are a protocol fault; null is "no store".
    expect(managementEvent(JSON.stringify({ ...base, bots: [] }))).toBeNull();
    expect(managementEvent(JSON.stringify({ ...base, bots_revision: REV }))).toBeNull();
    expect(managementEvent(JSON.stringify({ ...base, bots: null, bots_revision: REV }))).toBeNull();
    for (const bad of ["", "000000000000000", "00000000000000003", "000000000000000G", "000000000000000A", 3, null]) {
      expect(managementEvent(JSON.stringify({ ...base, bots: [], bots_revision: bad })), String(bad)).toBeNull();
    }
  });

  it("knows the bots result", () => {
    const result = { type: "result", operation: "bots", id: initial.task, disposition: "accepted" };
    expect(managementEvent(JSON.stringify(result))).toEqual(result);
  });
});

it("reads the desktop's refused continuations, and nothing looser", () => {
  const wire = golden("snapshot_continue_failed");
  const parsed = managementEvent(wire);
  expect(parsed?.type === "snapshot" ? parsed.continueFailed?.map((f) => f.reason) : null).not.toBeNull();
  const input = JSON.parse(wire) as { continue_failed: Record<string, unknown>[] };
  const one = input.continue_failed[0]!;
  for (const bad of [[], [{ ...one, reason: "busy" }], [{ ...one, extra: 1 }], [one, one]]) {
    expect(managementEvent(JSON.stringify({ ...input, continue_failed: bad }))).toBeNull();
  }
});
