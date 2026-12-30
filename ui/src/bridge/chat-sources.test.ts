import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOSED_LIMIT } from "./closed-tasks";
import { IMPORT_BATCH, IMPORT_TOTAL_MAX, importSources, scanSources } from "./chat-sources";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete w.__TAURI_INTERNALS__; });
const desktop = (answer: unknown) => {
  const invoke = vi.fn(async (...call: [string, object?]) => {
    void call;
    if (answer instanceof Error) throw answer;
    return answer;
  });
  w.__TAURI_INTERNALS__ = { invoke };
  return invoke;
};
const ORIGIN = "649b28cc-0000-4000-8000-000000000001";
const row = (id: number, extra: object = {}) => ({ id, title: "Fix the login page", modified: 1766400000000, bytes: 84000, source: "claude_code", imported: false, ...extra });
const scan = (extra: object = {}) => ({
  outcome: "sources", scan: 7, partial: false,
  sources: [{ source: "claude_code", status: "found", count: 1 }, { source: "codex", status: "missing", count: 0 }],
  rows: [row(1)], ...extra,
});

describe("scanSources", () => {
  it("is nothing on plain web and when the host does not offer it", async () => {
    expect(await scanSources(["claude_code"])).toBeNull();
    desktop({ outcome: "not_offered" });
    expect(await scanSources(["claude_code"])).toBeNull();
  });

  it("sends one closed request and parses a good answer", async () => {
    const invoke = desktop(scan());
    expect(await scanSources(["claude_code", "codex"])).toEqual({
      scan: 7, partial: false,
      sources: [{ source: "claude_code", status: "found", count: 1 }, { source: "codex", status: "missing", count: 0 }],
      rows: [{ ...row(1), folder: null }],
    });
    expect(invoke).toHaveBeenCalledWith("chat_history", { request: { action: "sources", sources: ["claude_code", "codex"] } });
  });

  it("keeps a row's folder name when it is text within its cap, else no folder", async () => {
    desktop(scan({ rows: [row(1, { folder: "shop" }), row(2, { folder: 7 }), row(3, { folder: "" }), row(4, { folder: "x".repeat(256) }), row(5)] }));
    const got = await scanSources(["claude_code"]);
    expect(got).not.toBeNull();
    expect((got as { rows: { folder: string | null }[] }).rows.map((r) => r.folder)).toEqual(["shop", null, null, null, null]);
  });

  it("shows a folder name with other spaces as a plain space and refuses control and format characters like the host", async () => {
    desktop(scan({ rows: [row(1, { folder: "会議\u3000メモ" }), row(2, { folder: "a\u00A0b" }), row(3, { folder: "a\u202Eb" }), row(4, { folder: "a\u0007b" }), row(5, { folder: "\u3000" })] }));
    const got = await scanSources(["claude_code"]);
    expect((got as { rows: { folder: string | null }[] }).rows.map((r) => r.folder)).toEqual(["会議 メモ", "a b", null, null, null]);
  });

  it("drops a row of the wrong type and any field it does not know", async () => {
    desktop(scan({ rows: [
      row(1, { path: "/Users/x/.claude/projects/p/a.jsonl", file: "a.jsonl" }),
      row(2, { bytes: "big" }), row(3, { id: 0 }), row(4, { source: "cursor" }), row(5, { title: 7 }), row(6, { modified: -1 }),
      row(7, { imported: "yes" }), row(8, { title: "x".repeat(201) }), row(9, { title: null }), "text", null,
    ] }));
    const got = await scanSources(["claude_code"]);
    if (got === null || typeof got === "string") throw new Error("no scan");
    expect(got.rows.map((r) => r.id)).toEqual([1, 9]);
    expect(JSON.stringify(got)).not.toMatch(/jsonl|\/Users/);
    expect(Object.keys(got.rows[0]!).sort()).toEqual(["bytes", "folder", "id", "imported", "modified", "source", "title"]);
  });

  it("accepts Terminal metadata with no size and drops private fields", async () => {
    desktop(scan({ rows: [row(1, { source: "terminal", bytes: undefined, folder: "shop", session: "private-id", cwd: "/private/shop" }),
      row(2, { source: "terminal", bytes: 0 }), row(3, { bytes: undefined })] }));
    const got = await scanSources(["terminal", "claude_code"]);
    if (got === null || typeof got === "string") throw new Error("no scan");
    expect(got.rows).toEqual([{ id: 1, source: "terminal", title: "Fix the login page", folder: "shop", modified: 1766400000000, imported: false }]);
  });

  it("says busy, and unavailable for an error, a timeout answer or a wrong shape", async () => {
    desktop({ outcome: "busy" });
    expect(await scanSources(["codex"])).toBe("busy");
    desktop(new Error("/Users/x/secret failed"));
    expect(await scanSources(["codex"])).toBe("unavailable");
    desktop({ outcome: "unavailable" });
    expect(await scanSources(["codex"])).toBe("unavailable");
    desktop(scan({ scan: 0 }));
    expect(await scanSources(["codex"])).toBe("unavailable");
    for (const partial of [undefined, "no", 0, null]) {
      desktop(scan({ partial }));
      expect(await scanSources(["codex"])).toBe("unavailable");
    }
    desktop("nope");
    expect(await scanSources(["codex"])).toBe("unavailable");
  });
});

describe("importSources", () => {
  const picked = (id: number, extra: object = {}) => ({ id, outcome: "picked", text: "{}", import_id: 4, origin: ORIGIN, source: "codex", ...extra });

  it("is nothing on plain web and when not offered", async () => {
    expect(await importSources(1, [1])).toBeNull();
    desktop({ outcome: "not_offered" });
    expect(await importSources(1, [1])).toBeNull();
  });

  it("returns one item per asked id, in order, with the host's fixed outcomes", async () => {
    const invoke = desktop({ outcome: "imported", items: [
      { id: 2, outcome: "gone", text: "leak" }, picked(1, { tail: true }), { id: 9, outcome: "picked" }, { id: 4, outcome: "too_large" },
    ] });
    const got = await importSources(7, [1, 2, 3, 4]);
    expect(got).toEqual({ items: [
      { id: 1, outcome: "picked", text: "{}", importId: 4, origin: ORIGIN, source: "codex", tail: true, title: null, folder: null },
      { id: 2, outcome: "gone" },
      { id: 3, outcome: "failed" },
      { id: 4, outcome: "too_large" },
    ] });
    expect(invoke).toHaveBeenCalledWith("chat_history", { request: { action: "import_sources", scan: 7, ids: [1, 2, 3, 4] } });
  });

  it("carries the host's title and work folder, and drops a value that is not text or is over its cap", async () => {
    desktop({ outcome: "imported", items: [
      picked(1, { title: "Fix the login page", folder: "/Users/a/Downloads" }), picked(2, { title: 7, folder: ["x"] }),
      picked(3, { title: "t".repeat(201), folder: "/".padEnd(1025, "a") }),
    ] });
    const got = await importSources(7, [1, 2, 3]);
    if (got === null || typeof got === "string") throw new Error("no result");
    expect(got.items.map((i) => (i.outcome === "picked" ? [i.title, i.folder] : null))).toEqual([["Fix the login page", "/Users/a/Downloads"], [null, null], [null, null]]);
  });

  it("refuses an origin that is not a uuid and an item for an id it did not ask for", async () => {
    desktop({ outcome: "imported", items: [picked(1, { origin: "/Users/x/a.jsonl" }), picked(5)] });
    expect(await importSources(1, [1])).toEqual({ items: [{ id: 1, outcome: "failed" }] });
  });

  it("treats a tail that is not a boolean as a malformed item, and a missing one as false", async () => {
    desktop({ outcome: "imported", items: [picked(1, { tail: "yes" }), picked(2), picked(3, { tail: false })] });
    const got = await importSources(1, [1, 2, 3]);
    if (got === null || typeof got === "string") throw new Error("no result");
    expect(got.items.map((i) => (i.outcome === "picked" ? i.tail : i.outcome))).toEqual(["failed", false, false]);
  });

  it("passes on too_many and busy, and is unavailable otherwise", async () => {
    desktop({ outcome: "too_many" });
    expect(await importSources(1, Array.from({ length: IMPORT_BATCH + 1 }, (_, n) => n + 1))).toBe("too_many");
    desktop({ outcome: "busy" });
    expect(await importSources(1, [1])).toBe("busy");
    desktop({ outcome: "invalid" });
    expect(await importSources(1, [1])).toBe("unavailable");
    desktop(new Error("boom"));
    expect(await importSources(1, [1])).toBe("unavailable");
  });

  // #502: the two numbers the batching rests on are the host's own. The page sends at most IMPORT_BATCH per request, and the host remembers a
  // Refresh handle for at least IMPORT_TOTAL_MAX chats (which is what Earlier chats keeps), so a whole import stays refreshable.
  it("mirrors the host's per-request cap and its Refresh table (chat_sources.rs, import_chat.rs)", () => {
    const rust = (name: string) => readFileSync(resolve(process.cwd(), "..", "desktop", "src-tauri", "src", name), "utf8");
    expect(rust("chat_sources.rs")).toContain(`pub(crate) const IMPORT_MAX: usize = ${IMPORT_BATCH};`);
    expect(rust("import_chat.rs")).toContain(`pub(crate) const MAX_KEPT: usize = ${IMPORT_TOTAL_MAX};`);
    expect(IMPORT_TOTAL_MAX).toBe(CLOSED_LIMIT);
    expect(IMPORT_TOTAL_MAX).toBeGreaterThanOrEqual(IMPORT_BATCH);
  });
});
