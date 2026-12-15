import { expect, it, vi } from "vitest";
import { CLOSED_CHAT_BYTES, CLOSED_LIMIT, createClosedTasks } from "./closed-tasks";
import type { TaskId } from "./management";

const id = (n: number) => n.toString(16).padStart(16, "0") as TaskId;
const msgs = (text = "hi") => [{ id: "u", role: "user" as const, text }, { id: "a", role: "assistant" as const, text: "reply" }];
const row = (n: number, messages = msgs(), extra = {}) => ({ id: id(n), number: n, name: null, folder: null, messages, ...extra });

it("snapshots only role, id, text and the incomplete / prompt status, and stamps the close time", () => {
  const store = createClosedTasks();
  store.add(row(1, [{ id: "u", role: "user", text: "hi", promptStatus: "queued" } as never], { name: "Mine", folder: "shop", closedAt: 42 }));
  expect(store.getState()).toEqual([{ id: id(1), number: 1, name: "Mine", folder: "shop", closedAt: 42, messages: [{ id: "u", role: "user", text: "hi", promptStatus: "queued" }] }]);
});

it("keeps newest first and evicts the oldest past ten", () => {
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
