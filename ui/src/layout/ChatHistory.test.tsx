import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearHistory, dismissHistoryNotice, getHistory, listHistory, putHistory, quitReady, removeHistory, type HistoryEntry, type HistoryListing, type StoredChat, type StoredSummary } from "../bridge/chat-history";
import { createClosedTasks } from "../bridge/closed-tasks";
import type { TaskId } from "../bridge/management";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ChatHistoryNotices, ChatHistoryStatus, useChatHistory } from "./chat-history";

vi.mock("../bridge/chat-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/chat-history")>()),
  listHistory: vi.fn(), getHistory: vi.fn(), putHistory: vi.fn(), removeHistory: vi.fn(), clearHistory: vi.fn(), dismissHistoryNotice: vi.fn(), quitReady: vi.fn(),
}));

const SENTINEL = "SENTINEL-ก-𝔘";
const hex = (n: number) => n.toString(16).padStart(32, "0");
const task = (n: number) => String(n).padStart(16, "0") as TaskId;
const chat = (n: number, extra: Partial<StoredChat> = {}): StoredChat => ({
  version: 1, id: hex(n), source: "closed", number: n, name: null, folder: "~/p", closedAt: 100 + n,
  truncated: false, tooLong: false, messages: [{ role: "user", text: `q${n}` }, { role: "assistant", text: `a${n}` }], ...extra,
});
const live = (...texts: string[]) => texts.map((text, i) => ({ id: `m${i}`, role: i % 2 === 0 ? "user" as const : "assistant" as const, text }));

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.mocked(putHistory).mockResolvedValue("saved");
  vi.mocked(removeHistory).mockResolvedValue("removed");
  vi.mocked(clearHistory).mockResolvedValue({ cleared: true, generation: 1 });
  vi.mocked(dismissHistoryNotice).mockResolvedValue(undefined);
  vi.mocked(quitReady).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.restoreAllMocks(); });

type Listing = null | "unavailable" | (Omit<HistoryListing, "generation" | "entries"> & { generation?: number; entries: StoredChat[] });
const summaryOf = (c: StoredChat): StoredSummary => { const { messages, ...rest } = c; return { ...rest, messageCount: messages.length }; };
type ListArg = Listing | Promise<Listing>;
const withGeneration = (list: Listing): HistoryListing | "unavailable" | null => (list !== null && typeof list === "object" ? { generation: 1, ...list, entries: list.entries.map(summaryOf) } : list);
const pending = () => {
  let resolve: (value: Listing) => void = () => {};
  const promise = new Promise<Listing>((done) => { resolve = done; });
  return { promise, resolve };
};
function setup(list: ListArg) {
  vi.mocked(listHistory).mockImplementation(() => (list instanceof Promise ? list.then(withGeneration) : Promise.resolve(withGeneration(list))));
  vi.mocked(getHistory).mockImplementation(async (id) => {
    const found = (list instanceof Promise ? undefined : list);
    return (found !== null && typeof found === "object" ? found.entries.find((c) => c.id === id) : undefined) ?? "failed";
  });
  const closedTasks = createClosedTasks();
  const view = renderHook(() => useChatHistory({ closedTasks }));
  return { closedTasks, view };
}
const puts = () => vi.mocked(putHistory).mock.calls.map(([entry]) => entry);
const lastPut = () => puts().at(-1) as HistoryEntry;
const settled = async (view: ReturnType<typeof setup>["view"], wanted: boolean) => { await waitFor(() => expect(view.result.current.kept).toBe(wanted)); };
const close = (n: number, ...texts: string[]) => ({ id: task(n), number: n, name: null, folder: "~/p", messages: live(...(texts.length ? texts : ["hi", "yo"])) });
const importedRow = (closedTasks: ReturnType<typeof createClosedTasks>, n: number, text = "hello") =>
  closedTasks.addImported({ historyId: hex(n), source: "codex", messages: [{ id: "a", role: "user", text }], truncated: false, importId: n });
const turn = () => act(async () => { await Promise.resolve(); });

describe("useChatHistory", () => {
  it("stays in memory where the host keeps no history: nothing is sent, Remove is at once", async () => {
    const { closedTasks, view } = setup(null);
    await waitFor(() => expect(listHistory).toHaveBeenCalled());
    act(() => view.result.current.closeTask(close(1)));
    expect(closedTasks.getState()).toHaveLength(1);
    expect(view.result.current.kept).toBe(false);
    await expect(Promise.resolve(view.result.current.remove(closedTasks.getState()[0]!))).resolves.toBe("ok");
    expect(closedTasks.getState()).toHaveLength(0);
    expect(putHistory).not.toHaveBeenCalled();
    expect(removeHistory).not.toHaveBeenCalled();
  });

  it("lists stored chats as rows, newest first", async () => {
    const { closedTasks, view } = setup({ notice: "set_aside", entries: [chat(1), chat(2), chat(3, { tooLong: true, messages: [] })] });
    await settled(view, true);
    expect(view.result.current.notices).toMatchObject({ setAside: true, notKept: false, unavailable: false, saveFailed: false });
    const rows = closedTasks.getState();
    expect(rows.map((r) => r.number)).toEqual([3, 2, 1]);
    // The list carries no text: a listed row is empty and marked until its chat is opened.
    expect(rows[1]).toMatchObject({ historyId: hex(2), unloaded: true, messages: [] });
    expect(rows[0]!.messages).toBeNull();
    expect(rows[0]).not.toHaveProperty("unloaded");
    expect(getHistory).not.toHaveBeenCalled();
    await expect(view.result.current.load(rows[1]!)).resolves.toBe("ok");
    expect(getHistory).toHaveBeenCalledWith(hex(2));
    expect(closedTasks.getState()[1]).toMatchObject({ messages: [{ id: "h0", role: "user", text: "q2" }, { id: "h1", role: "assistant", text: "a2" }] });
    expect(closedTasks.getState()[1]).not.toHaveProperty("unloaded");
    vi.mocked(getHistory).mockResolvedValueOnce("failed");
    await expect(view.result.current.load(closedTasks.getState()[2]!)).resolves.toBe("failed");
    expect(closedTasks.getState()[2]).toMatchObject({ unloaded: true, messages: [] });
    expect(rows[2]).not.toHaveProperty("importId");
  });

  it("says unavailable and keeps memory rows when the folder cannot be read", async () => {
    const { closedTasks, view } = setup("unavailable");
    await waitFor(() => expect(view.result.current.notices.unavailable).toBe(true));
    act(() => view.result.current.closeTask(close(1)));
    expect(closedTasks.getState()).toHaveLength(1);
    expect(putHistory).not.toHaveBeenCalled();
  });

  it("saves a closed task once, with a fresh id and no message ids, and ties the row to it", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    act(() => view.result.current.closeTask({ ...close(7), name: "Mine", folder: "~/proj", messages: [...live("hi", "yo"), { id: "m9", role: "assistant", text: "", incomplete: true }] }));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    const entry = lastPut();
    expect(entry).toMatchObject({ version: 1, source: "closed", number: 7, name: "Mine", folder: "~/proj", tooLong: false });
    expect(entry).not.toHaveProperty("state");
    expect(entry).not.toHaveProperty("task");
    expect(entry.id).toMatch(/^[0-9a-f]{32}$/);
    expect(entry.messages).toEqual([{ role: "user", text: "hi" }, { role: "assistant", text: "yo" }, { role: "assistant", text: "", incomplete: true }]);
    expect(closedTasks.getState()[0]!.historyId).toBe(entry.id);
    // A second close of the same task (Quit after a close under way) finds its row and writes nothing more.
    act(() => view.result.current.closeTask(close(7)));
    await turn();
    expect(putHistory).toHaveBeenCalledTimes(1);
  });

  it("a closed chat over the byte cap is kept as a row with no messages and sent as tooLong", async () => {
    const { view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    act(() => view.result.current.closeTask(close(1, "a".repeat(2 * 1024 * 1024 + 1), "x")));
    await waitFor(() => expect(putHistory).toHaveBeenCalled());
    expect(lastPut()).toMatchObject({ tooLong: true, messages: [] });
  });

  it("an imported chat is stored closed, with no file path and no Refresh handle", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    const id = closedTasks.addImported({ historyId: hex(4), source: "claude-code", messages: [{ id: "a", role: "user", text: "hello" }, { id: "b", role: "assistant", text: "hi" }], truncated: true, importId: 4 });
    act(() => view.result.current.imported(id));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    expect(lastPut()).toMatchObject({ id: hex(4), source: "imported-claude-code", number: 0, name: null, folder: null, truncated: true });
    expect(JSON.stringify(lastPut())).not.toMatch(/importId|"path"/);
  });

  it("a save that fails marks the chat and says so; a later good save of it (Refresh) clears both", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    vi.mocked(putHistory).mockResolvedValueOnce("not_saved");
    act(() => view.result.current.closeTask(close(2)));
    await waitFor(() => expect(closedTasks.getState()[0]?.unsaved).toBe(true));
    expect(view.result.current.notices.saveFailed).toBe(true);
    act(() => view.result.current.refreshed(task(2)));
    await waitFor(() => expect(view.result.current.notices.saveFailed).toBe(false));
    expect(closedTasks.getState()[0]?.unsaved).toBeUndefined();
    expect(puts().map((e) => e.id)).toEqual([puts()[0]!.id, puts()[0]!.id]);
  });

  it("a refreshed import is written again under its existing id", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    const row = importedRow(closedTasks, 8, "old");
    act(() => view.result.current.imported(row));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    closedTasks.replaceImported(row, { messages: [{ id: "a", role: "user", text: "new" }], truncated: false });
    act(() => view.result.current.refreshed(row));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(2));
    expect(lastPut()).toMatchObject({ id: hex(8) });
    expect(lastPut().messages.map((m) => m.text)).toEqual(["new"]);
  });

  it("Remove deletes the stored copy first; a failure keeps the row, and a Refresh of it is still saved", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [chat(1), chat(2)] });
    await settled(view, true);
    const [newer, older] = closedTasks.getState();
    vi.mocked(removeHistory).mockResolvedValueOnce("failed");
    const failed = view.result.current.remove(newer!);
    expect(failed).toBeInstanceOf(Promise);
    await expect(failed).resolves.toBe("failed");
    expect(closedTasks.getState()).toHaveLength(2);
    // A listed row has no text yet: it is never written back empty, and once its chat is read it can be.
    act(() => view.result.current.refreshed(newer!.id));
    await turn();
    expect(putHistory).not.toHaveBeenCalled();
    await expect(view.result.current.load(newer!)).resolves.toBe("ok");
    // Nothing is held against the chat after a failed Remove: writing it again goes through.
    act(() => view.result.current.refreshed(newer!.id));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    expect(lastPut().id).toBe(newer!.historyId);
    await expect(view.result.current.remove(older!)).resolves.toBe("ok");
    expect(removeHistory).toHaveBeenLastCalledWith(hex(1));
    expect(closedTasks.getState().map((r) => r.number)).toEqual([2]);
  });

  it("Remove does not wait for a save of that chat that is in flight: the host orders them and refuses a later write", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [] });
    await settled(view, true);
    let release: (value: "stale") => void = () => {};
    vi.mocked(putHistory).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    act(() => view.result.current.closeTask(close(1)));
    await waitFor(() => expect(putHistory).toHaveBeenCalled());
    const id = lastPut().id;
    await expect(view.result.current.remove(closedTasks.getState()[0]!)).resolves.toBe("ok");
    expect(removeHistory).toHaveBeenCalledWith(id);
    await act(async () => { release("stale"); });
    // The host dropped the write on purpose: no failure line, no mark.
    expect(view.result.current.notices.saveFailed).toBe(false);
  });

  describe("with the list still unresolved", () => {
    it("a close waits for the list, then is written once", async () => {
      const list = pending();
      const { closedTasks, view } = setup(list.promise);
      act(() => view.result.current.closeTask(close(1)));
      expect(closedTasks.getState()).toHaveLength(1);
      await turn();
      expect(putHistory).not.toHaveBeenCalled();
      await act(async () => { list.resolve({ notice: "none", entries: [], generation: 6 }); });
      await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
      expect(vi.mocked(putHistory).mock.calls[0]![1]).toBe(6);
    });

    it("an import waits for the list, under the id its row was given", async () => {
      const list = pending();
      const { closedTasks, view } = setup(list.promise);
      act(() => view.result.current.imported(importedRow(closedTasks, 7)));
      await turn();
      expect(putHistory).not.toHaveBeenCalled();
      await act(async () => { list.resolve({ notice: "none", entries: [] }); });
      await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
      expect(lastPut()).toMatchObject({ id: hex(7), source: "imported-codex" });
    });

    it("Remove waits for the list, drops the write that was queued, and then the host deletes it", async () => {
      const list = pending();
      const { closedTasks, view } = setup(list.promise);
      const row = importedRow(closedTasks, 7);
      act(() => view.result.current.imported(row));
      const removal = view.result.current.remove(closedTasks.getState()[0]!) as Promise<string>;
      await turn();
      expect(removeHistory).not.toHaveBeenCalled();
      await act(async () => { list.resolve({ notice: "none", entries: [] }); });
      await expect(removal).resolves.toBe("ok");
      expect(removeHistory).toHaveBeenCalledWith(hex(7));
      expect(closedTasks.getState()).toHaveLength(0);
      expect(putHistory).not.toHaveBeenCalled();
    });

    it("nothing is written when the host turns out to keep no history", async () => {
      const list = pending();
      const { closedTasks, view } = setup(list.promise);
      act(() => view.result.current.closeTask(close(1)));
      await act(async () => { list.resolve(null); });
      await waitFor(() => expect(closedTasks.getState()).toHaveLength(1));
      expect(putHistory).not.toHaveBeenCalled();
    });
  });

  it("Clear pauses the queue, then resumes it with the generation the host returned; a chat closed meanwhile survives", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [], generation: 3 });
    await settled(view, true);
    let release: (value: "saved") => void = () => {};
    vi.mocked(putHistory).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    act(() => view.result.current.closeTask(close(1)));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    expect(vi.mocked(putHistory).mock.calls[0]![1]).toBe(3);
    let finish: (value: { cleared: boolean; generation?: number }) => void = () => {};
    vi.mocked(clearHistory).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let cleared: Promise<string> = Promise.resolve("");
    act(() => { cleared = view.result.current.clear(); });
    // A close that arrives while the host clears waits in the queue; the Clear does not take it.
    act(() => view.result.current.closeTask(close(2)));
    await act(async () => { release("saved"); });
    expect(putHistory).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ cleared: true, generation: 4 }); });
    await expect(cleared).resolves.toBe("cleared");
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(2));
    expect(vi.mocked(putHistory).mock.calls[1]![1]).toBe(4);
    expect(lastPut().number).toBe(2);
    expect(closedTasks.getState().map((r) => r.number)).toEqual([2]);
  });

  it("a partial Clear keeps the rows, takes the host's new generation, and the queue goes on with it", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [chat(1)], generation: 1 });
    await settled(view, true);
    vi.mocked(clearHistory).mockResolvedValueOnce({ cleared: false, generation: 2 });
    await act(async () => { await expect(view.result.current.clear()).resolves.toBe("failed"); });
    expect(closedTasks.getState()).toHaveLength(1);
    act(() => view.result.current.closeTask(close(2)));
    await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
    expect(vi.mocked(putHistory).mock.calls[0]![1]).toBe(2);
  });

  it("Clear during Quit targets only the rows there were: the chats Quit closes meanwhile survive and are written with the new generation, before the host is told", async () => {
    const { closedTasks, view } = setup({ notice: "none", entries: [chat(1)], generation: 3 });
    await settled(view, true);
    let finish: (value: { cleared: boolean; generation?: number }) => void = () => {};
    vi.mocked(clearHistory).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let cleared: Promise<string> = Promise.resolve("");
    act(() => { cleared = view.result.current.clear(); });
    let quitting: Promise<void> = Promise.resolve();
    act(() => { quitting = view.result.current.quit([close(2), close(3)]); });
    await turn();
    // Paused while the host clears: nothing written, the host not told.
    expect(putHistory).not.toHaveBeenCalled();
    expect(quitReady).not.toHaveBeenCalled();
    await act(async () => { finish({ cleared: true, generation: 9 }); });
    await expect(cleared).resolves.toBe("cleared");
    await act(async () => { await quitting; });
    expect(puts().map((e) => e.number).sort()).toEqual([2, 3]);
    expect(vi.mocked(putHistory).mock.calls.every(([, generation]) => generation === 9)).toBe(true);
    expect(quitReady).toHaveBeenCalledTimes(1);
    expect(vi.mocked(quitReady).mock.invocationCallOrder[0]!).toBeGreaterThan(Math.max(...vi.mocked(putHistory).mock.invocationCallOrder));
    expect(closedTasks.getState().map((r) => r.number).sort()).toEqual([2, 3]);
  });

  describe("Quit", () => {
    it("closes every open task, waits for the writes, and only then tells the host", async () => {
      const { closedTasks, view } = setup({ notice: "none", entries: [] });
      await settled(view, true);
      let held: (value: "saved") => void = () => {};
      vi.mocked(putHistory).mockImplementationOnce(() => new Promise((resolve) => { held = resolve; }));
      let done: Promise<void> = Promise.resolve();
      act(() => { done = view.result.current.quit([close(1), close(2)]); });
      await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
      expect(quitReady).not.toHaveBeenCalled();
      await act(async () => { held("saved"); });
      await act(async () => { await done; });
      expect(putHistory).toHaveBeenCalledTimes(2);
      expect(puts().map((e) => e.number).sort()).toEqual([1, 2]);
      expect(quitReady).toHaveBeenCalledTimes(1);
      expect(closedTasks.getState()).toHaveLength(2);
    });

    it("completes when a write fails or throws: that chat is just not kept", async () => {
      const { closedTasks, view } = setup({ notice: "none", entries: [] });
      await settled(view, true);
      vi.mocked(putHistory).mockRejectedValueOnce(new Error("disk")).mockResolvedValueOnce("not_saved");
      await act(async () => { await view.result.current.quit([close(1), close(2)]); });
      expect(quitReady).toHaveBeenCalledTimes(1);
      expect(closedTasks.getState().every((row) => row.unsaved === true)).toBe(true);
    });

    it("writes nothing where history is not kept, and still answers the host", async () => {
      const { view } = setup(null);
      await waitFor(() => expect(listHistory).toHaveBeenCalled());
      await act(async () => { await view.result.current.quit([close(1)]); });
      expect(putHistory).not.toHaveBeenCalled();
      expect(quitReady).toHaveBeenCalledTimes(1);
    });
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
    act(() => view.result.current.closeTask({ ...close(1, SENTINEL, "yo"), name: SENTINEL }));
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
