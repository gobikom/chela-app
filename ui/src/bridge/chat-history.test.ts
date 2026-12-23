import { afterEach, describe, expect, it, vi } from "vitest";
import { clearHistory, dismissHistoryNotice, listHistory, newHistoryId, putHistory, removeHistory, type HistoryEntry } from "./chat-history";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete w.__TAURI_INTERNALS__; });
const desktop = (answer: unknown | ((args: { request: Record<string, unknown> }) => unknown)) => {
  const invoke = vi.fn(async (_command: string, args?: object) => (typeof answer === "function" ? (answer as (a: object) => unknown)(args ?? {}) : answer));
  w.__TAURI_INTERNALS__ = { invoke };
  return invoke;
};
const id = (n: number) => n.toString(16).padStart(32, "0");
const stored = (n: number, extra: object = {}) => ({
  version: 1, id: id(n), source: "closed", state: "closed", task: null, number: n, name: null, folder: "~/p", closedAt: 5, truncated: false, tooLong: false,
  endedAtQuit: false, messages: [{ role: "user", text: "hi" }], ...extra,
});
const entry = (n: number): HistoryEntry => ({ ...stored(n), endedAtQuit: undefined }) as unknown as HistoryEntry;

describe("chat-history bridge", () => {
  it("is memory-only on plain web: no call, every answer says so", async () => {
    expect(await listHistory()).toBeNull();
    expect(await putHistory(entry(1))).toBe("not_saved");
    expect(await removeHistory(id(1))).toBe("failed");
    expect(await clearHistory()).toBe("failed");
  });

  it("sends one closed request to the one command", async () => {
    const invoke = desktop({ outcome: "cleared" });
    await clearHistory();
    await removeHistory(id(2));
    await dismissHistoryNotice();
    await putHistory(entry(3));
    expect(invoke.mock.calls.map(([command, args]) => [command, (args as { request: { action: string } }).request.action])).toEqual([
      ["chat_history", "clear"], ["chat_history", "remove"], ["chat_history", "dismiss_notice"], ["chat_history", "put"],
    ]);
  });

  it("is memory-only when the host does not offer it, and unavailable when it should but cannot", async () => {
    desktop({ outcome: "not_offered" });
    expect(await listHistory()).toBeNull();
    desktop({ outcome: "unavailable" });
    expect(await listHistory()).toBe("unavailable");
    w.__TAURI_INTERNALS__ = { invoke: vi.fn(async () => { throw new Error("SENTINEL"); }) };
    expect(await listHistory()).toBe("unavailable");
    expect(await putHistory(entry(1))).toBe("not_saved");
  });

  it("keeps well-formed entries and drops the rest, one bad message drops its whole chat", async () => {
    desktop({
      outcome: "ok", notice: "set_aside",
      entries: [
        stored(1, { endedAtQuit: true, messages: [{ role: "assistant", text: "a", incomplete: true, promptStatus: "queued", note: "codex", junk: 1 }] }),
        stored(2, { id: "../x" }), stored(3, { source: "mystery" }), stored(4, { messages: [{ role: "robot", text: "x" }] }), null, "x", stored(5, { state: "weird" }),
        stored(6, { tooLong: true, messages: [] }),
      ],
    });
    const listing = await listHistory();
    expect(listing).not.toBeNull();
    if (listing === null || listing === "unavailable") throw new Error("expected a listing");
    expect(listing.notice).toBe("set_aside");
    expect(listing.entries.map((e) => e.id)).toEqual([id(1), id(6)]);
    expect(listing.entries[0]).toMatchObject({ endedAtQuit: true, messages: [{ role: "assistant", text: "a", incomplete: true, promptStatus: "queued", note: "codex" }] });
    expect(listing.entries[1]!.tooLong).toBe(true);
  });

  it("reads an unknown notice as none and an unknown put answer as not saved", async () => {
    desktop({ outcome: "ok", notice: "whatever", entries: [] });
    expect(await listHistory()).toEqual({ entries: [], notice: "none" });
    desktop({ outcome: "banana" });
    expect(await putHistory(entry(1))).toBe("not_saved");
    desktop({ outcome: "removed" });
    expect(await putHistory(entry(1))).toBe("removed");
    desktop({ outcome: "saved" });
    expect(await putHistory(entry(1))).toBe("saved");
  });

  it("makes ids the host accepts", () => {
    for (let i = 0; i < 20; i++) expect(newHistoryId()).toMatch(/^[0-9a-f]{32}$/);
  });
});
