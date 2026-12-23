import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CLOSED_CHAT_BYTES, CLOSED_LIMIT, createClosedTasks } from "./closed-tasks";
import type { TaskId } from "./management";

const id = (n: number) => n.toString(16).padStart(16, "0") as TaskId;
const msgs = (text = "hi") => [{ id: "u", role: "user" as const, text }, { id: "a", role: "assistant" as const, text: "reply" }];
const row = (n: number, messages = msgs(), extra = {}) => ({ id: id(n), number: n, name: null, folder: null, messages, closedAt: 1000 + n, ...extra });

it("snapshots only role, id, text and the incomplete / prompt status, and stamps the close time", () => {
  const store = createClosedTasks();
  store.add(row(1, [{ id: "u", role: "user", text: "hi", promptStatus: "queued" } as never], { name: "Mine", folder: "shop", closedAt: 42 }));
  expect(store.getState()).toEqual([{ id: id(1), source: "closed", number: 1, name: "Mine", folder: "shop", closedAt: 42, messages: [{ id: "u", role: "user", text: "hi", promptStatus: "queued" }] }]);
});

it("keeps newest first and evicts the oldest past the limit", () => {
  const store = createClosedTasks();
  for (let n = 1; n <= CLOSED_LIMIT + 2; n++) store.add(row(n));
  const kept = store.getState();
  expect(kept).toHaveLength(CLOSED_LIMIT);
  expect(kept[0]!.id).toBe(id(CLOSED_LIMIT + 2));
  expect(kept[CLOSED_LIMIT - 1]!.id).toBe(id(3));
});

it("keeps the row without messages when the chat is over 2 MB of UTF-8, counting bytes not characters", () => {
  const store = createClosedTasks();
  store.add(row(1, msgs("a".repeat(CLOSED_CHAT_BYTES - 5))));
  expect(store.getState()[0]!.messages).not.toBeNull();
  // 700k three-byte characters is 2.1 MB although only 700k characters.
  store.add(row(2, msgs("あ".repeat(700_000))));
  expect(store.getState()[0]).toMatchObject({ id: id(2), messages: null });
  store.add(row(3, msgs("a".repeat(CLOSED_CHAT_BYTES))));
  expect(store.getState()[0]!.messages).toBeNull();
});

it("does not keep a task with no messages or only blank ones", () => {
  const store = createClosedTasks();
  store.add(row(1, []));
  store.add(row(2, [{ id: "u", role: "user", text: "  \n" }]));
  expect(store.getState()).toEqual([]);
});

it("removes one row and tells subscribers", () => {
  const store = createClosedTasks();
  const listener = vi.fn();
  store.subscribe(listener);
  store.add(row(1));
  store.add(row(2));
  store.remove(id(1));
  expect(store.getState().map((r) => r.id)).toEqual([id(2)]);
  expect(listener).toHaveBeenCalledTimes(3);
  store.remove(id(9));
  expect(listener).toHaveBeenCalledTimes(3);
});

const imp = (text = "hi", extra = {}) => ({ source: "claude-code" as const, messages: [{ id: "imp-0", role: "user" as const, text }], truncated: false, ...extra });

it("keeps imported chats as rows in the same list: a source, an import id and the import time, newest first, same cap", () => {
  const store = createClosedTasks();
  const first = store.addImported(imp("one", { importId: 7, importedAt: 5 }));
  const second = store.addImported({ ...imp("two"), source: "codex", truncated: true });
  expect(first).not.toBe(second);
  const [newest, oldest] = store.getState();
  expect(newest).toMatchObject({ id: second, source: "imported-codex", truncated: true, number: 0, name: null, folder: null });
  expect(newest).not.toHaveProperty("importId");
  expect(oldest).toMatchObject({ id: first, source: "imported-claude-code", importId: 7, closedAt: 5, truncated: false });
  for (let n = 0; n < CLOSED_LIMIT; n++) store.addImported(imp());
  expect(store.getState()).toHaveLength(CLOSED_LIMIT);
  expect(store.getState().some((r) => r.id === first)).toBe(false);
});

it("shares the row cap with closed tasks", () => {
  const store = createClosedTasks();
  store.add(row(1));
  for (let n = 0; n < CLOSED_LIMIT; n++) store.addImported(imp());
  expect(store.getState().every((r) => r.source !== "closed")).toBe(true);
});

it("replaces an imported row's messages in place and ignores closed rows and unknown ids", () => {
  const store = createClosedTasks();
  store.add(row(1, msgs(), { closedAt: 1 }));
  const a = store.addImported(imp("old", { importId: 3, importedAt: 9 }));
  const b = store.addImported(imp("other"));
  store.replaceImported(a, { messages: [{ id: "imp-0", role: "user", text: "new" }], truncated: true });
  const rows = store.getState();
  expect(rows.map((r) => r.id)).toEqual([b, a, id(1)]);
  expect(rows[1]).toMatchObject({ importId: 3, closedAt: 9, truncated: true, messages: [{ id: "imp-0", role: "user", text: "new" }] });
  const before = store.getState();
  store.replaceImported(id(1), { messages: [], truncated: false });
  store.replaceImported("nope" as TaskId, { messages: [], truncated: false });
  expect(store.getState()).toBe(before);
});

const stored = (n: number, closedAt: number, extra = {}) => ({
  id: `history-${n}` as TaskId, source: "closed" as const, number: n, name: null, folder: null, closedAt, messages: msgs(), historyId: n.toString(16).padStart(32, "0"), ...extra,
});

it("loads stored rows newest first with ties by id, capped at the limit like the host", () => {
  const store = createClosedTasks();
  store.load([stored(1, 5), stored(2, 9), stored(3, 5), stored(4, 7)]);
  expect(store.getState().map((r) => r.number)).toEqual([2, 4, 1, 3]);
  store.load(Array.from({ length: CLOSED_LIMIT + 2 }, (_, i) => stored(100 + i, 50)));
  expect(store.getState()).toHaveLength(CLOSED_LIMIT);
  expect(store.getState().at(-1)?.closedAt).toBeGreaterThanOrEqual(5);
});

it("keeps a row of this session over its stored copy and adds the others", () => {
  const store = createClosedTasks();
  store.add(row(1, msgs("mine"), { closedAt: 20 }));
  store.setHistoryId(id(1), "a".repeat(32));
  store.load([stored(9, 3, { historyId: "a".repeat(32) }), stored(2, 10)]);
  expect(store.getState().map((r) => r.id)).toEqual([id(1), "history-2"]);
  expect(store.getState()[0]!.messages![1]!.text).toBe("reply");
});

it("clears, marks unsaved and sets the history id without touching other rows", () => {
  const store = createClosedTasks();
  store.add(row(1));
  store.add(row(2));
  store.markUnsaved(id(1), true);
  expect(store.getState().find((r) => r.id === id(1))?.unsaved).toBe(true);
  expect(store.getState().find((r) => r.id === id(2))?.unsaved).toBeUndefined();
  store.markUnsaved(id(1), false);
  expect(store.getState().find((r) => r.id === id(1))).not.toHaveProperty("unsaved");
  const listener = vi.fn();
  store.subscribe(listener);
  store.markUnsaved(id(1), false);
  store.setHistoryId(id(2), "b".repeat(32));
  store.setHistoryId(id(2), "b".repeat(32));
  expect(listener).toHaveBeenCalledTimes(1);
  expect(store.getState().find((r) => r.id === id(2))?.historyId).toBe("b".repeat(32));
});

it("keeps the origin of an imported chat found by the desktop, and no other row has one", () => {
  const store = createClosedTasks();
  const origin = "649b28cc-0000-4000-8000-000000000001";
  store.addImported({ source: "codex", messages: msgs(), truncated: false, importId: 3, origin });
  store.addImported({ source: "codex", messages: msgs(), truncated: false });
  store.add(row(1));
  const rows = store.getState();
  expect(rows.filter((r) => r.origin === origin)).toHaveLength(1);
  expect(rows.filter((r) => r.origin !== undefined)).toHaveLength(1);
});

it("keeps 50 chats and the 51st evicts the oldest", () => {
  expect(CLOSED_LIMIT).toBe(50);
  const store = createClosedTasks();
  for (let n = 1; n <= 50; n++) store.add(row(n));
  expect(store.getState()).toHaveLength(50);
  expect(store.getState().at(-1)!.id).toBe(id(1));
  store.add(row(51));
  const kept = store.getState();
  expect(kept).toHaveLength(50);
  expect(kept[0]!.id).toBe(id(51));
  expect(kept.some((r) => r.id === id(1))).toBe(false);
  expect(kept.at(-1)!.id).toBe(id(2));
});

it("keeps the same limit as the desktop host", () => {
  const rust = readFileSync(resolve(process.cwd(), "..", "desktop/src-tauri/src/chat_history.rs"), "utf8");
  const host = /pub\(crate\) const CLOSED_LIMIT: usize = (\d+);/.exec(rust);
  expect(host).not.toBeNull();
  expect(Number(host![1])).toBe(CLOSED_LIMIT);
});
