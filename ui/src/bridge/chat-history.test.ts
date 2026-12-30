import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearHistory, continueInfo, dismissHistoryNotice, dismissRestored, getHistory, labelHistory, listHistory, newHistoryId, putHistory, quitReady, removeHistory, type HistoryEntry } from "./chat-history";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete w.__TAURI_INTERNALS__; });
const desktop = (answer: unknown | ((args: { request: Record<string, unknown> }) => unknown)) => {
  const invoke = vi.fn(async (_command: string, args?: object) => (typeof answer === "function" ? (answer as (a: object) => unknown)(args ?? {}) : answer));
  w.__TAURI_INTERNALS__ = { invoke };
  return invoke;
};
const id = (n: number) => n.toString(16).padStart(32, "0");
const stored = (n: number, extra: object = {}) => ({
  version: 1, id: id(n), source: "closed", number: n, name: null, folder: "~/p", closedAt: 5, truncated: false, tooLong: false,
  messages: [{ role: "user", text: "hi" }], ...extra,
});
const entry = (n: number): HistoryEntry => stored(n) as unknown as HistoryEntry;

describe("chat-history bridge", () => {
  it("sends the shared close request and reads the committed row", async () => {
    const fixture = JSON.parse(readFileSync("../contract/fixtures/task/history-close.json", "utf8"));
    const { messages, ...fields } = fixture.entry;
    const summary = { ...fields, messageCount: messages.length };
    const invoke = desktop({ outcome: "saved_part", entry: summary });
    expect(await putHistory(fixture.entry, fixture.generation, fixture.part)).toEqual({ outcome: "saved", entry: summary });
    expect(invoke).toHaveBeenCalledWith("chat_history", { request: fixture });
  });
  it("is memory-only on plain web: no call, every answer says so", async () => {
    expect(await listHistory()).toBeNull();
    expect(await putHistory(entry(1), 0)).toBe("not_saved");
    expect(await removeHistory(id(1))).toBe("removed");
    expect(await clearHistory()).toEqual({ cleared: false });
  });

  it("sends one closed request to the one command", async () => {
    const invoke = desktop({ outcome: "cleared" });
    await clearHistory();
    await removeHistory(id(2));
    await dismissHistoryNotice();
    await putHistory(entry(3), 0);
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
    expect(await putHistory(entry(1), 0)).toBe("not_saved");
  });

  it("lists summaries without any message text, and drops entries that are not the expected shape", async () => {
    desktop({
      outcome: "ok", notice: "set_aside",
      entries: [
        { ...stored(1, { messageCount: 3 }), messages: undefined }, stored(1, { id: "../x" }), stored(3, { source: "mystery" }), null, "x",
        { ...stored(6, { tooLong: true, messageCount: 0 }), messages: undefined },
      ],
    });
    const listing = await listHistory();
    if (listing === null || listing === "unavailable") throw new Error("expected a listing");
    expect(listing.notice).toBe("set_aside");
    expect(listing.entries.map((e) => e.id)).toEqual([id(1), id(6)]);
    expect(listing.entries[0]).toMatchObject({ messageCount: 3 });
    expect(listing.entries[0]).not.toHaveProperty("messages");
    expect(listing.entries[1]!.tooLong).toBe(true);
  });

  it("opens one stored chat whole; a missing, odd or other chat is failed", async () => {
    const invoke = desktop(({ request }: { request: Record<string, unknown> }) => ({ outcome: "chat", entry: stored(request.id === id(2) ? 9 : 1, { messages: [{ role: "assistant", text: "a", incomplete: true, promptStatus: "queued", note: "codex", junk: 1 }] }) }));
    expect(await getHistory(id(1))).toMatchObject({ id: id(1), messages: [{ role: "assistant", text: "a", incomplete: true, promptStatus: "queued", note: "codex" }] });
    expect(invoke).toHaveBeenCalledWith("chat_history", { request: { action: "get", id: id(1) } });
    // The host answered with another chat than the one asked for.
    expect(await getHistory(id(2))).toBe("failed");
    desktop({ outcome: "invalid" });
    expect(await getHistory(id(1))).toBe("failed");
    desktop({ outcome: "chat", entry: stored(1, { messages: [{ role: "robot", text: "x" }] }) });
    expect(await getHistory(id(1))).toBe("failed");
    delete w.__TAURI_INTERNALS__;
    expect(await getHistory(id(1))).toBe("failed");
  });

  it("lists the mark of a chat whose newest part is missing, only when the host says true", async () => {
    const row = (n: number, cut: unknown) => ({ ...stored(n, { cut }), messages: undefined });
    desktop({ outcome: "ok", notice: "none", entries: [row(1, true), row(2, "yes")] });
    const listing = await listHistory();
    if (listing === null || listing === "unavailable") throw new Error("expected a listing");
    expect(listing.entries[0]!.cut).toBe(true);
    expect(listing.entries[1]).not.toHaveProperty("cut");
  });

  it("reads an unknown notice as none and an unknown put answer as not saved", async () => {
    desktop({ outcome: "ok", notice: "whatever", entries: [] });
    expect(await listHistory()).toEqual({ entries: [], notice: "none", generation: 0, restored: [] });
    desktop({ outcome: "banana" });
    expect(await putHistory(entry(1), 0)).toBe("not_saved");
    desktop({ outcome: "stale" });
    expect(await putHistory(entry(1), 0)).toBe("stale");
    desktop({ outcome: "saved" });
    expect(await putHistory(entry(1), 0)).toBe("saved");
  });

  it("carries the host's generation on list and clear, and sends the page's with every put", async () => {
    desktop({ outcome: "ok", notice: "none", entries: [], generation: 4 });
    expect(await listHistory()).toMatchObject({ generation: 4 });
    const invoke = desktop({ outcome: "saved" });
    await putHistory(entry(1), 4);
    expect(invoke).toHaveBeenCalledWith("chat_history", { request: expect.objectContaining({ action: "put", generation: 4 }) });
    desktop({ outcome: "cleared", generation: 5 });
    expect(await clearHistory()).toEqual({ cleared: true, generation: 5 });
    desktop({ outcome: "not_cleared", generation: 6 });
    expect(await clearHistory()).toEqual({ cleared: false, generation: 6 });
  });

  it("drops a chat whose time a Date cannot hold, and reads not_offered on remove as nothing stored", async () => {
    desktop({ outcome: "ok", notice: "none", entries: [stored(1, { closedAt: 8.64e15 + 1 }), stored(2, { closedAt: 8.64e15 }), stored(3, { closedAt: -1 })], generation: 0 });
    expect((await listHistory() as { entries: { id: string }[] }).entries.map((e) => e.id)).toEqual([id(2)]);
    desktop({ outcome: "not_offered" });
    expect(await removeHistory(id(1))).toBe("removed");
    desktop({ outcome: "unavailable" });
    expect(await removeHistory(id(1))).toBe("failed");
  });

  it("tells the host the page is done for Quit, and fails quietly where there is no host", async () => {
    const invoke = desktop({ outcome: "ready" });
    await quitReady();
    expect(invoke).toHaveBeenCalledWith("chat_history", { request: { action: "quit_ready" } });
    delete w.__TAURI_INTERNALS__;
    await expect(quitReady()).resolves.toBeUndefined();
  });

  it("makes ids the host accepts", () => {
    for (let i = 0; i < 20; i++) expect(newHistoryId()).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("origin of an imported chat (#492)", () => {
  const origin = "649b28cc-0000-4000-8000-000000000001";
  it("keeps a uuid-shaped origin on an imported chat only, and drops every other shape", async () => {
    desktop({ outcome: "ok", notice: "none", generation: 1, entries: [
      stored(1, { source: "imported-codex", number: 0, origin }),
      stored(2, { origin }),
      stored(3, { source: "imported-codex", number: 0, origin: "/Users/x/chat.jsonl" }),
      stored(4, { source: "imported-claude-code", number: 0 }),
    ] });
    const listing = await listHistory();
    if (listing === null || listing === "unavailable") throw new Error("no listing");
    expect(listing.entries.map((e) => e.origin)).toEqual([origin, undefined, undefined, undefined]);
  });

  it("writes the origin along with the chat", async () => {
    const invoke = desktop({ outcome: "saved" });
    await putHistory(stored(5, { source: "imported-codex", number: 0, origin }) as unknown as HistoryEntry, 0);
    const request = (invoke.mock.calls[0]![1] as { request: { entry: { origin?: string } } }).request;
    expect(request.entry.origin).toBe(origin);
  });

  // #488: the restored chats of this launch, and the two small requests that go with them.
  it("lists the restored chats still kept, reads a recovered mark only on a closed chat, and sends label and dismiss_restored as closed requests", async () => {
    const summary = (n: number, extra: object = {}) => ({ ...stored(n), messages: undefined, messageCount: 2, ...extra });
    desktop({ outcome: "ok", notice: "none", generation: 3, entries: [summary(1, { recovered: true }), summary(2, { source: "imported-codex", number: 0, origin: "0b1f3a52-0000-4000-8000-000000000001", recovered: true })], restored: [id(1), id(2), id(9), 7, "x"] });
    const listed = await listHistory();
    if (listed === null || listed === "unavailable") throw new Error("not listed");
    // A restored id counts only while its chat is in the list; an imported row never carries the mark.
    expect(listed.restored).toEqual([id(1), id(2)]);
    expect(listed.entries.map((entry) => entry.recovered)).toEqual([true, undefined]);
    desktop({ outcome: "ok", notice: "none", entries: [] });
    expect((await listHistory() as { restored: string[] }).restored).toEqual([]);
    const invoke = desktop({ outcome: "saved" });
    await labelHistory(id(1), 2, "Name");
    await labelHistory(id(1), 3, null);
    await dismissRestored();
    await dismissRestored(id(2));
    const sent = invoke.mock.calls.map(([, args]) => (args as { request: unknown }).request);
    expect(sent).toEqual([{ action: "label", id: id(1), number: 2, name: "Name" }, { action: "label", id: id(1), number: 3, name: null }, { action: "dismiss_restored" }, { action: "dismiss_restored", id: id(2) }]);
  });
});

it("asks whether a chat can be carried on by history id only, and reads anything unexpected as no", async () => {
  const invoke = desktop({ outcome: "continue_info", state: "yes", folder: "shop", chip: "~/shop" });
  expect(await continueInfo(id(1))).toEqual({ state: "yes", folder: "shop", chip: "~/shop" });
  expect(invoke).toHaveBeenCalledWith("chat_history", { request: { action: "continue_info", id: id(1) } });
  desktop({ outcome: "continue_info", state: "yes", folder: "shop", chip: null, outside_home: true });
  expect(await continueInfo(id(1))).toEqual({ state: "yes", folder: "shop", chip: null, outsideHome: true });
  desktop({ outcome: "continue_info", state: "yes", folder: "shop", chip: "~/shop", outside_home: true });
  expect(await continueInfo(id(1))).toEqual({ state: "yes", folder: "shop", chip: "~/shop" });
  desktop({ outcome: "continue_info", state: "gone", folder: null, outside_home: "true" });
  expect(await continueInfo(id(1))).toEqual({ state: "gone", folder: null, chip: null });
  for (const answer of [{ outcome: "continue_info", state: "maybe" }, { outcome: "failed" }, null, "yes"]) {
    desktop(answer);
    expect(await continueInfo(id(1))).toEqual({ state: "no", folder: null, chip: null });
  }
  // A chip with a hidden character, or that is no text, is not taken.
  for (const chip of ["~/sh\u202eop", 7, ""]) {
    desktop({ outcome: "continue_info", state: "yes", folder: "shop", chip });
    expect(await continueInfo(id(1))).toEqual({ state: "yes", folder: "shop", chip: null });
  }
  delete w.__TAURI_INTERNALS__;
  expect(await continueInfo(id(1))).toEqual({ state: "no", folder: null, chip: null });
});
