import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearHistory, dismissHistoryNotice, listHistory, putHistory, removeHistory, type HistoryEntry, type HistoryListing, type StoredChat } from "../bridge/chat-history";
import { createClosedTasks } from "../bridge/closed-tasks";
import type { ManagedTask, TaskId } from "../bridge/management";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ChatHistoryNotices, ChatHistoryStatus, useChatHistory } from "./chat-history";

vi.mock("../bridge/chat-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/chat-history")>()),
  listHistory: vi.fn(), putHistory: vi.fn(), removeHistory: vi.fn(), clearHistory: vi.fn(), dismissHistoryNotice: vi.fn(),
}));

const SENTINEL = "SENTINEL-ก-𝔘";
const hex = (n: number) => n.toString(16).padStart(32, "0");
const task = (n: number) => String(n).padStart(16, "0") as TaskId;
const managed = (n: number) => ({ task: task(n), phase: "ready" }) as unknown as ManagedTask;
const chat = (n: number, extra: Partial<StoredChat> = {}): StoredChat => ({
  version: 1, id: hex(n), source: "closed", state: "closed", task: null, number: n, name: null, folder: "~/p", closedAt: 100 + n,
  truncated: false, tooLong: false, endedAtQuit: false, messages: [{ role: "user", text: `q${n}` }, { role: "assistant", text: `a${n}` }], ...extra,
});
const live = (...texts: string[]) => texts.map((text, i) => ({ id: `m${i}`, role: i % 2 === 0 ? "user" as const : "assistant" as const, text }));

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.mocked(putHistory).mockResolvedValue("saved");
  vi.mocked(removeHistory).mockResolvedValue("removed");
  vi.mocked(clearHistory).mockResolvedValue({ cleared: true, generation: 1 });
  vi.mocked(dismissHistoryNotice).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.restoreAllMocks(); });

type Listing = null | "unavailable" | (Omit<HistoryListing, "generation"> & { generation?: number });
type ListArg = Listing | Promise<Listing>;
const withGeneration = (list: Listing) => (list !== null && typeof list === "object" ? { generation: 1, ...list } : list);
function setup(list: ListArg, tasks: ManagedTask[] = [], snapshotSeq = 1) {
  vi.mocked(listHistory).mockImplementation(() => (list instanceof Promise ? list.then(withGeneration) : Promise.resolve(withGeneration(list))));
  const closedTasks = createClosedTasks();
  const metas = new Map<TaskId, { number: number; name: string | null; folder: string | null }>(tasks.map((t, i) => [t.task, { number: i + 1, name: null, folder: "~/proj" }]));
  const view = renderHook((props: { tasks: ManagedTask[]; snapshotSeq: number }) => useChatHistory({ closedTasks, tasks: props.tasks, snapshotSeq: props.snapshotSeq, getMeta: (id) => metas.get(id) }),
    { initialProps: { tasks, snapshotSeq } });
  return { closedTasks, metas, view };
}
const puts = () => vi.mocked(putHistory).mock.calls.map(([entry]) => entry);
const lastPut = () => puts().at(-1) as HistoryEntry;
const settled = async (view: ReturnType<typeof setup>["view"], wanted: boolean) => { await waitFor(() => expect(view.result.current.kept).toBe(wanted)); };

describe("useChatHistory", () => {
  it("stays in memory where the host keeps no history: nothing is sent, Remove is at once", async () => {
    const { closedTasks, view } = setup(null);
    await waitFor(() => expect(listHistory).toHaveBeenCalled());
    act(() => view.result.current.closeTask({ id: task(1), number: 1, name: null, folder: "~/p", messages: live("hi", "yo") }));
    expect(closedTasks.getState()).toHaveLength(1);
    expect(view.result.current.kept).toBe(false);
    expect(view.result.current.remove(closedTasks.getState()[0]!)).toBe("ok");
    expect(closedTasks.getState()).toHaveLength(0);
    expect(putHistory).not.toHaveBeenCalled();
    expect(removeHistory).not.toHaveBeenCalled();
  });

  it("lists stored chats as rows, with a task that was open at quit marked and read-only", async () => {
    const { closedTasks, view } = setup({ notice: "set_aside", entries: [chat(1), chat(2, { endedAtQuit: true }), chat(3, { tooLong: true, messages: [] })] });
    await settled(view, true);
    expect(view.result.current.notices).toMatchObject({ setAside: true, notKept: false, unavailable: false, saveFailed: false });
    const rows = closedTasks.getState();
    expect(rows.map((r) => r.number)).toEqual([3, 2, 1]);
    expect(rows[1]).toMatchObject({ endedAtQuit: true, historyId: hex(2), messages: [{ id: "h0", role: "user", text: "q2" }, { id: "h1", role: "assistant", text: "a2" }] });
    expect(rows[0]!.messages).toBeNull();
    expect(rows[2]).not.toHaveProperty("importId");
  });

  it("says unavailable and keeps memory rows when the folder cannot be read", async () => {
    const { closedTasks, view } = setup("unavailable");
    await waitFor(() => expect(view.result.current.notices.unavailable).toBe(true));
    act(() => view.result.current.closeTask({ id: task(1), number: 1, name: null, folder: null, messages: live("hi", "yo") }));
    expect(closedTasks.getState()).toHaveLength(1);
    expect(putHistory).not.toHaveBeenCalled();
  });

  it("saves a closed task with a fresh id, no message ids, and ties the row to it", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    act(() => view.result.current.closeTask({ id: task(7), number: 7, name: "Mine", folder: "~/proj", messages: [...live("hi", "yo"), { id: "m9", role: "assistant", text: "", incomplete: true }] }));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    const entry = lastPut();
    expect(entry).toMatchObject({ version: 1, state: "closed", source: "closed", task: null, number: 7, name: "Mine", folder: "~/proj", tooLong: false });
    expect(entry.id).toMatch(/^[0-9a-f]{32}$/);
    expect(entry.messages).toEqual([{ role: "user", text: "hi" }, { role: "assistant", text: "yo" }, { role: "assistant", text: "", incomplete: true }]);
    expect(closedTasks.getState()[0]!.historyId).toBe(entry.id);
  });

  it("a closed chat over the byte cap is kept as a row with no messages and sent as tooLong", async () => {
    const { view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    act(() => view.result.current.closeTask({ id: task(1), number: 1, name: null, folder: null, messages: live("a".repeat(2 * 1024 * 1024 + 1), "x") }));
    await waitFor(() => expect(putHistory).toHaveBeenCalled());
    expect(lastPut()).toMatchObject({ tooLong: true, messages: [] });
  });

  it("saves an open task at each reply end, newest wins while one save is in flight", async () => {
    const { view } = setup({ notice: "none", entries: [] }, [managed(1)]);
    await settled(view, true);
    const store = createTaskStore();
    act(() => view.result.current.watch(task(1), store));
    let release: (value: "saved") => void = () => {};
    vi.mocked(putHistory).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    act(() => { store.setState({ messages: live("one", "two"), running: true }); store.setState({ running: false }); });
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    act(() => { store.setState({ messages: live("one", "two", "three", "four"), running: true }); store.setState({ running: false }); });
    act(() => { store.setState({ messages: live("one", "two", "three", "four", "five", "six"), running: true }); store.setState({ running: false }); });
    expect(putHistory).toHaveBeenCalledTimes(1);
    await act(async () => { release("saved"); });
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(2));
    expect(puts()[0]).toMatchObject({ state: "open", task: task(1), number: 1 });
    expect(puts()[1]!.messages.map((m) => m.text)).toEqual(["one", "two", "three", "four", "five", "six"]);
    expect(puts()[1]!.id).toBe(puts()[0]!.id);
  });

  it("does not save an empty open chat or a task it knows nothing about", async () => {
    const { view } = setup({ notice: "none", entries: [] }, [managed(1)]);
    await settled(view, true);
    const store = createTaskStore();
    act(() => { view.result.current.watch(task(1), store); view.result.current.watch(task(2), store); });
    act(() => { store.setState({ messages: live("   "), running: true }); store.setState({ running: false }); });
    expect(putHistory).not.toHaveBeenCalled();
  });

  it("after a reload the stored messages of a listed task are the start of its chat, not a second row (B16)", async () => {
    const stored = chat(5, { state: "open", task: task(1), messages: [{ role: "user", text: "before" }, { role: "assistant", text: "earlier reply" }] });
    const { closedTasks, view } = setup({ notice: "none", entries: [stored] }, [managed(1)]);
    await settled(view, true);
    await waitFor(() => expect(view.result.current.kept).toBe(true));
    expect(closedTasks.getState()).toHaveLength(0);
    const store = createTaskStore();
    act(() => view.result.current.watch(task(1), store));
    act(() => { store.setState({ messages: live("after", "later reply"), running: true }); store.setState({ running: false }); });
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    expect(lastPut().id).toBe(hex(5));
    expect(lastPut().messages.map((m) => m.text)).toEqual(["before", "earlier reply", "after", "later reply"]);
    act(() => view.result.current.closeTask({ id: task(1), number: 1, name: null, folder: "~/proj", messages: live("after", "later reply") }));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(2));
    expect(lastPut()).toMatchObject({ id: hex(5), state: "closed" });
    expect(closedTasks.getState()[0]!.messages!.map((m) => m.text)).toEqual(["before", "earlier reply", "after", "later reply"]);
    expect(closedTasks.getState()[0]!.messages!.map((m) => m.id)).toEqual(["h0", "h1", "m0", "m1"]);
    // A reply end that lands after the close cannot turn the closed chat back into an open one.
    act(() => { store.setState({ messages: live("x", "y"), running: true }); store.setState({ running: false }); });
    expect(putHistory).toHaveBeenCalledTimes(2);
  });

  it("waits for the first task list before deciding a stored open chat's task is gone, then lists and closes it", async () => {
    const stored = chat(5, { state: "open", task: task(9) });
    const { closedTasks, view } = setup({ notice: "none", entries: [stored] }, [], 0);
    await settled(view, true);
    expect(closedTasks.getState()).toHaveLength(0);
    expect(putHistory).not.toHaveBeenCalled();
    view.rerender({ tasks: [], snapshotSeq: 1 });
    await waitFor(() => expect(closedTasks.getState()).toHaveLength(1));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    expect(lastPut()).toMatchObject({ id: hex(5), state: "closed", task: null });
    expect(closedTasks.getState()[0]!.endedAtQuit).toBeUndefined();
  });

  it("a save that fails marks the chat and says so; the next good save of it clears both", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] }, [managed(1)]);
    await settled(view, true);
    const store = createTaskStore();
    act(() => view.result.current.watch(task(1), store));
    vi.mocked(putHistory).mockResolvedValueOnce("not_saved");
    act(() => { store.setState({ messages: live("a", "b"), running: true }); store.setState({ running: false }); });
    await waitFor(() => expect(view.result.current.notices.saveFailed).toBe(true));
    act(() => { store.setState({ messages: live("a", "b", "c", "d"), running: true }); store.setState({ running: false }); });
    await waitFor(() => expect(view.result.current.notices.saveFailed).toBe(false));
    // A closed row whose save fails carries the mark until it is saved or removed.
    vi.mocked(putHistory).mockResolvedValueOnce("not_saved");
    act(() => view.result.current.closeTask({ id: task(2), number: 2, name: null, folder: null, messages: live("hi", "yo") }));
    await waitFor(() => expect(closedTasks.getState()[0]?.unsaved).toBe(true));
    expect(view.result.current.notices.saveFailed).toBe(true);
  });

  it("an imported chat is stored closed, with no file path and no Refresh handle", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    const id = closedTasks.addImported({ source: "claude-code", messages: [{ id: "a", role: "user", text: "hello" }, { id: "b", role: "assistant", text: "hi" }], truncated: true, importId: 4 });
    act(() => view.result.current.imported(id));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    expect(lastPut()).toMatchObject({ source: "imported-claude-code", state: "closed", task: null, number: 0, name: null, folder: null, truncated: true });
    expect(JSON.stringify(lastPut())).not.toMatch(/importId|"path"/);
  });

  it("Remove deletes the stored copy first; a failure keeps the row", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [chat(1), chat(2)] });
    await settled(view, true);
    const [newer, older] = closedTasks.getState();
    vi.mocked(removeHistory).mockResolvedValueOnce("failed");
    const failed = view.result.current.remove(newer!);
    expect(failed).toBeInstanceOf(Promise);
    await expect(failed).resolves.toBe("failed");
    expect(closedTasks.getState()).toHaveLength(2);
    await expect(view.result.current.remove(older!)).resolves.toBe("ok");
    expect(removeHistory).toHaveBeenLastCalledWith(hex(1));
    expect(closedTasks.getState().map((r) => r.number)).toEqual([2]);
  });

  it("Remove does not wait for a save of that chat that is in flight: the host orders them and refuses a later write", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    let release: (value: "stale") => void = () => {};
    vi.mocked(putHistory).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    act(() => view.result.current.closeTask({ id: task(1), number: 1, name: null, folder: null, messages: live("hi", "yo") }));
    await waitFor(() => expect(putHistory).toHaveBeenCalled());
    const id = lastPut().id;
    const removal = view.result.current.remove(closedTasks.getState()[0]!) as Promise<string>;
    await expect(removal).resolves.toBe("ok");
    expect(removeHistory).toHaveBeenCalledWith(id);
    await act(async () => { release("stale"); });
    // The host dropped the write on purpose: no failure line, no mark.
    expect(view.result.current.notices.saveFailed).toBe(false);
  });

  describe("with the list still unresolved (the host is the one authority over order)", () => {
    const pending = () => {
      let resolve: (value: Listing) => void = () => {};
      const promise = new Promise<Listing>((done) => { resolve = done; });
      return { promise, resolve };
    };
    const stored5 = () => chat(5, { state: "open", task: task(1), messages: [{ role: "user", text: "before" }, { role: "assistant", text: "earlier reply" }] });
    const settleTurn = () => act(async () => { await Promise.resolve(); });

    it("a reply end waits, then continues the stored chat under its id with its messages first", async () => {
      const list = pending();
      const { view } = setup(list.promise, [managed(1)]);
      const store = createTaskStore();
      act(() => view.result.current.watch(task(1), store));
      act(() => { store.setState({ messages: live("after", "later"), running: true }); store.setState({ running: false }); });
      await settleTurn();
      expect(putHistory).not.toHaveBeenCalled();
      await act(async () => { list.resolve({ notice: "none", entries: [stored5()] }); });
      await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
      expect(lastPut().id).toBe(hex(5));
      expect(lastPut().messages.map((m) => m.text)).toEqual(["before", "earlier reply", "after", "later"]);
    });

    it("a close waits too: the row and the stored chat are the stored chat plus the close, not a second chat", async () => {
      const list = pending();
      const { closedTasks, view } = setup(list.promise, [managed(1)]);
      act(() => view.result.current.closeTask({ id: task(1), number: 1, name: null, folder: null, messages: live("after", "later") }));
      await settleTurn();
      expect(putHistory).not.toHaveBeenCalled();
      await act(async () => { list.resolve({ notice: "none", entries: [stored5()] }); });
      await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
      expect(lastPut()).toMatchObject({ id: hex(5), state: "closed", task: null });
      expect(lastPut().messages.map((m) => m.text)).toEqual(["before", "earlier reply", "after", "later"]);
      expect(closedTasks.getState()).toHaveLength(1);
    });

    it("an import is written only after the list, under the id its row was given", async () => {
      const list = pending();
      const { closedTasks, view } = setup(list.promise);
      const row = closedTasks.addImported({ historyId: hex(7), source: "codex", messages: [{ id: "a", role: "user", text: "hello" }], truncated: false });
      act(() => view.result.current.imported(row));
      await settleTurn();
      expect(putHistory).not.toHaveBeenCalled();
      await act(async () => { list.resolve({ notice: "none", entries: [] }); });
      await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
      expect(lastPut()).toMatchObject({ id: hex(7), source: "imported-codex", state: "closed" });
    });

    it("Remove is sent to the host at once, drops the queued write, and the late list does not bring the chat back", async () => {
      const list = pending();
      const { closedTasks, view } = setup(list.promise);
      const row = closedTasks.addImported({ historyId: hex(7), source: "codex", messages: [{ id: "a", role: "user", text: "hello" }], truncated: false });
      act(() => view.result.current.imported(row));
      await expect(view.result.current.remove(closedTasks.getState()[0]!)).resolves.toBe("ok");
      expect(removeHistory).toHaveBeenCalledWith(hex(7));
      expect(closedTasks.getState()).toHaveLength(0);
      await act(async () => { list.resolve({ notice: "none", entries: [chat(7)] }); });
      await settled(view, true);
      expect(putHistory).not.toHaveBeenCalled();
      expect(closedTasks.getState()).toHaveLength(0);
    });

    it("nothing is written when the host turns out to keep no history", async () => {
      const list = pending();
      const { closedTasks, view } = setup(list.promise);
      act(() => view.result.current.closeTask({ id: task(1), number: 1, name: null, folder: null, messages: live("hi", "yo") }));
      await act(async () => { list.resolve(null); });
      await waitFor(() => expect(closedTasks.getState()).toHaveLength(1));
      expect(putHistory).not.toHaveBeenCalled();
    });
  });

  it("Clear racing a first save: it blocks new writes until it returns, then writes carry the new generation", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [], generation: 3 });
    await settled(view, true);
    let release: (value: "saved") => void = () => {};
    vi.mocked(putHistory).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    act(() => view.result.current.closeTask({ id: task(1), number: 1, name: null, folder: null, messages: live("hi", "yo") }));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    expect(vi.mocked(putHistory).mock.calls[0]![1]).toBe(3);
    let finish: (value: { cleared: boolean; generation?: number }) => void = () => {};
    vi.mocked(clearHistory).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let cleared: Promise<string> = Promise.resolve("");
    act(() => { cleared = view.result.current.clear(); });
    // A save that arrives while the host clears is not queued.
    act(() => view.result.current.closeTask({ id: task(2), number: 2, name: null, folder: null, messages: live("a", "b") }));
    await act(async () => { release("saved"); });
    await act(async () => { finish({ cleared: true, generation: 4 }); });
    await expect(cleared).resolves.toBe("cleared");
    expect(putHistory).toHaveBeenCalledTimes(1);
    expect(closedTasks.getState()).toHaveLength(0);
    act(() => view.result.current.closeTask({ id: task(3), number: 3, name: null, folder: null, messages: live("c", "d") }));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(2));
    expect(vi.mocked(putHistory).mock.calls[1]![1]).toBe(4);
  });

  it("a failed Clear still takes the host's new generation, so later saves are not all dropped", async () => {
    const { view } = setup({ notice: "none", entries: [], generation: 1 });
    await settled(view, true);
    vi.mocked(clearHistory).mockResolvedValueOnce({ cleared: false, generation: 2 });
    await act(async () => { await expect(view.result.current.clear()).resolves.toBe("failed"); });
    act(() => view.result.current.closeTask({ id: task(1), number: 1, name: null, folder: null, messages: live("hi", "yo") }));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    expect(vi.mocked(putHistory).mock.calls[0]![1]).toBe(2);
  });

  it("a refreshed import is written again under its existing id; a failure shows the not-saved state", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    const row = closedTasks.addImported({ historyId: hex(8), source: "claude-code", messages: [{ id: "a", role: "user", text: "old" }], truncated: false, importId: 2 });
    act(() => view.result.current.imported(row));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    closedTasks.replaceImported(row, { messages: [{ id: "a", role: "user", text: "new" }], truncated: false });
    vi.mocked(putHistory).mockResolvedValueOnce("not_saved");
    act(() => view.result.current.refreshed(row));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(2));
    expect(lastPut()).toMatchObject({ id: hex(8) });
    expect(lastPut().messages.map((m) => m.text)).toEqual(["new"]);
    await waitFor(() => expect(closedTasks.getState()[0]!.unsaved).toBe(true));
  });

  it("stops watching a task that left the deck", async () => {
    const { view } = setup({ notice: "none", entries: [] }, [managed(1)]);
    await settled(view, true);
    const store = createTaskStore();
    act(() => view.result.current.watch(task(1), store));
    view.rerender({ tasks: [], snapshotSeq: 1 });
    act(() => { store.setState({ messages: live("a", "b"), running: true }); store.setState({ running: false }); });
    expect(putHistory).not.toHaveBeenCalled();
  });

  it("Clear empties the list and the page's memory of ids, so an open task is saved again under a new id", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [chat(1)] }, [managed(1)]);
    await settled(view, true);
    const store = createTaskStore();
    act(() => view.result.current.watch(task(1), store));
    act(() => { store.setState({ messages: live("a", "b"), running: true }); store.setState({ running: false }); });
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    const before = lastPut().id;
    await act(async () => { await expect(view.result.current.clear()).resolves.toBe("cleared"); });
    expect(closedTasks.getState()).toHaveLength(0);
    act(() => { store.setState({ messages: live("a", "b", "c", "d"), running: true }); store.setState({ running: false }); });
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(2));
    expect(lastPut().id).not.toBe(before);
    vi.mocked(clearHistory).mockResolvedValueOnce({ cleared: false });
    closedTasks.add({ id: task(8), number: 8, name: null, folder: null, messages: live("x", "y") });
    await act(async () => { await expect(view.result.current.clear()).resolves.toBe("failed"); });
    expect(closedTasks.getState()).toHaveLength(1);
  });

  it("Dismiss ends the set-aside notice and tells the host", async () => {
    const { view } = setup({ notice: "set_aside", entries: [] });
    await waitFor(() => expect(view.result.current.notices.setAside).toBe(true));
    act(() => view.result.current.dismiss());
    expect(view.result.current.notices.setAside).toBe(false);
    expect(dismissHistoryNotice).toHaveBeenCalled();
  });

  it("never logs, even when the host fails with chat text in play", async () => {
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    vi.mocked(putHistory).mockRejectedValueOnce(new Error(SENTINEL));
    const { view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    act(() => view.result.current.closeTask({ id: task(1), number: 1, name: SENTINEL, folder: null, messages: live(SENTINEL, "yo") }));
    await waitFor(() => expect(putHistory).toHaveBeenCalled());
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("ChatHistoryNotices", () => {
  const all = { setAside: true, notKept: true, unavailable: true, saveFailed: true };
  it("shows each fixed line, announces them in one always-mounted status, and only set aside can be dismissed", async () => {
    const onDismiss = vi.fn();
    const none = { setAside: false, notKept: false, unavailable: false, saveFailed: false };
    const view = (notices: typeof all) => <><ChatHistoryStatus notices={notices} /><ChatHistoryNotices notices={notices} onDismiss={onDismiss} /></>;
    const { rerender } = render(view(none));
    expect(screen.getByRole("status")).toHaveTextContent("");
    rerender(view(all));
    for (const key of ["history.unavailable", "history.save_failed", "history.set_aside", "history.not_kept"] as const) {
      expect(screen.getAllByText(en[key]).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("status")).toHaveTextContent(en["history.set_aside"]);
    expect(screen.getAllByRole("button", { name: en["history.dismiss"] })).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: en["history.dismiss"] }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
