// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearHistory, dismissHistoryNotice, getHistory, listHistory, putHistory, quitReady, removeHistory, type StoredChat, type StoredSummary } from "../bridge/chat-history";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

vi.mock("../bridge/chat-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/chat-history")>()),
  listHistory: vi.fn(), getHistory: vi.fn(), putHistory: vi.fn(), removeHistory: vi.fn(), clearHistory: vi.fn(), dismissHistoryNotice: vi.fn(), quitReady: vi.fn(),
}));

const first = "0000000000000001";
const initial = { task: first, request: null, phase: "ready" };
const hex = (n: number) => n.toString(16).padStart(32, "0");
const stored = (n: number, extra: Partial<StoredChat> = {}): StoredChat => ({
  version: 1, id: hex(n), source: "closed", number: n, name: null, folder: `~/proj${n}`, closedAt: Date.now() - n * 60_000,
  truncated: false, tooLong: false, messages: [{ role: "user", text: `question ${n}` }, { role: "assistant", text: `answer ${n}` }], ...extra,
});

const summaryOf = (c: StoredChat): StoredSummary => { const { messages, ...rest } = c; return { ...rest, messageCount: messages.length }; };
/** The host's list (no text) and its one-chat read, from whole chats. */
function host(chats: StoredChat[], notice: "none" | "set_aside" | "not_kept" = "none") {
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice, entries: chats.map(summaryOf) });
  vi.mocked(getHistory).mockImplementation(async (id) => chats.find((c) => c.id === id) ?? "failed");
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.mocked(putHistory).mockResolvedValue("saved");
  vi.mocked(removeHistory).mockResolvedValue("removed");
  vi.mocked(clearHistory).mockResolvedValue({ cleared: true, generation: 1 });
  vi.mocked(dismissHistoryNotice).mockResolvedValue(undefined);
  vi.mocked(quitReady).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function app(tasks: object[] = []) {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks }));
  return { management, sockets };
}
const rows = () => Array.from(document.querySelectorAll<HTMLElement>("[data-closed-task]"));
const hint = () => document.querySelector("[data-home-history-soon]") as HTMLElement;

it("a desktop that keeps history lists the stored chats after a launch and says they are kept on this computer", async () => {
  host([stored(1), stored(2), stored(3, { source: "imported-codex", number: 0, folder: null })], "none");
  app();
  await waitFor(() => expect(rows()).toHaveLength(3));
  expect(hint()).toHaveTextContent(en["home.history.kept"].replace("{{max}}", "50"));
  expect(rows()[0]).toHaveTextContent(/Closed .*\d/);
  expect(rows()[2]).toHaveTextContent(en["closed.imported_codex"]);
  await userEvent.click(rows()[1]!);
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  expect(within(view).getByText("answer 2")).toBeVisible();
  // #509: a restored closed chat can be continued; the chat itself is still read-only (one box, in the Continue section).
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(screen.getByRole("textbox").closest("[data-continue]")).not.toBeNull();
});

// #509: Continue on a chat restored after a relaunch attaches only its user/assistant text, as a closed-source prompt with its own note.
it("Continue on a restored closed chat starts a task with the chat attached and the 'Earlier chat attached' note", async () => {
  host([stored(1, { messages: [{ role: "user", text: "question 1" }, { role: "assistant", text: "" , incomplete: true }, { role: "assistant", text: "answer 1" }] })]);
  const { management, sockets } = app();
  act(() => management.frame({ type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/shop"] }));
  await openRow(0);
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  const box = await within(view).findByRole("textbox", { name: "Message to chela" });
  await userEvent.type(box, "Do the next part{Enter}");
  const create = management.sent.filter((l) => l.includes('"create"'));
  expect(create).toHaveLength(1);
  const request = (JSON.parse(create[0]!) as { request: string }).request;
  act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [{ task: first, request, phase: "ready" }] }));
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => task.onopen?.());
  await waitFor(() => expect(task.sent.some((l) => l.includes("managed_prompt"))).toBe(true));
  const sent = (JSON.parse(task.sent.find((l) => l.includes("managed_prompt"))!) as { text: string }).text;
  expect(sent).toContain("an earlier chela chat the user had, attached for context");
  expect(sent).toContain("User: question 1\n\nchela: answer 1");
  expect(sent).not.toContain("chela: \n");
  expect(sent.endsWith("Do the next part")).toBe(true);
  expect(await screen.findByText(en["chat.closed_note"])).toBeVisible();
  // 2C: what was sent shows above the new message as reference only (the text is the chat's own).
  expect(document.querySelector("[data-earlier]")).toHaveTextContent("question 1");
});

it("keeps the old hint and sends nothing when the host keeps no history", async () => {
  vi.mocked(listHistory).mockResolvedValue(null);
  app();
  await waitFor(() => expect(listHistory).toHaveBeenCalled());
  expect(hint()).toHaveTextContent(en["home.history.soon"].replace("{{max}}", "50"));
  expect(document.querySelector("[data-history-notice]")).toBeNull();
});

it("shows the set-aside notice once with Dismiss, and Dismiss tells the host", async () => {
  host([stored(1)], "set_aside");
  app();
  expect(await screen.findByText(en["history.set_aside"], { selector: "[data-history-notice] *" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: en["history.dismiss"] }));
  expect(document.querySelector("[data-history-notice]")).toBeNull();
  expect(dismissHistoryNotice).toHaveBeenCalledTimes(1);
});

it("says the history cannot be read, in Thai too, and keeps working in memory", async () => {
  await i18n.changeLanguage("th");
  vi.mocked(listHistory).mockResolvedValue("unavailable");
  app();
  expect(await screen.findByText(th["history.unavailable"], { selector: "[data-history-notice] *" })).toBeVisible();
  expect(hint()).toHaveTextContent(th["home.history.soon"].replace("{{max}}", "50"));
});

it("Remove deletes the stored copy and drops the row; a failure keeps the row and says why", async () => {
  host([stored(1), stored(2)], "none");
  app();
  await waitFor(() => expect(rows()).toHaveLength(2));
  vi.mocked(removeHistory).mockResolvedValueOnce("failed");
  await userEvent.click(rows()[0]!);
  await userEvent.click(document.querySelector("[data-closed-remove]") as HTMLElement);
  await waitFor(() => expect(document.querySelector("[data-closed-remove-failed]")).toHaveTextContent(en["closed.remove_failed"]));
  expect(document.querySelector("[data-closed-view]")).not.toBeNull();
  await userEvent.click(document.querySelector("[data-closed-remove]") as HTMLElement);
  await waitFor(() => expect(document.querySelector("[data-closed-view]")).toBeNull());
  expect(removeHistory).toHaveBeenCalledTimes(2);
  expect(removeHistory).toHaveBeenLastCalledWith(hex(1));
  expect(rows()).toHaveLength(1);
});

// #509: the on-disk note kinds stay the ones older builds accept, so a "closed" note is never written: the text is kept, the note is not.
it("a continued closed chat is written to the host with its text and no note field, and the saved row shows no note line", async () => {
  host([stored(1)]);
  vi.mocked(putHistory).mockResolvedValue("saved");
  const { management, sockets } = app();
  act(() => management.frame({ type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/shop"] }));
  await openRow(0);
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  await userEvent.type(await within(view).findByRole("textbox", { name: "Message to chela" }), "Do the next part{Enter}");
  const request = (JSON.parse(management.sent.find((l) => l.includes('"create"'))!) as { request: string }).request;
  act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [{ task: first, request, phase: "ready" }] }));
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => { task.onopen?.(); });
  await waitFor(() => expect(task.sent.some((l) => l.includes("managed_prompt"))).toBe(true));
  // While live, the bubble carries the note.
  expect(await screen.findByText(en["chat.closed_note"])).toBeVisible();
  act(() => { task.frame({ type: "turn_started" }); task.frame({ type: "text", text: "Finished" }); task.frame({ type: "turn_ended", stop_reason: "done" }); });
  await screen.findByText("Finished");
  await userEvent.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
  act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
  const entry = vi.mocked(putHistory).mock.calls[0]![0];
  const user = entry.messages!.find((m) => m.role === "user")!;
  expect(user.text).toBe("Do the next part");
  expect(user).not.toHaveProperty("note");
  expect(JSON.stringify(entry.messages)).not.toContain("note");
  expect(entry.messages!.every((m) => !("note" in m) || m.note === "claude-code" || m.note === "codex")).toBe(true);
});

it("a task closed through the real close path is saved as a closed chat, and a failed save is a warn badge plus one line", async () => {
  host([], "none");
  const { management, sockets } = app([initial]);
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => { task.onopen?.(); task.frame({ type: "turn_started" }); task.frame({ type: "text", text: "All done" }); task.frame({ type: "turn_ended", stop_reason: "done" }); });
  await screen.findByText("All done");
  // A reply end writes nothing: a chat is kept when its task closes (or at Quit).
  expect(putHistory).not.toHaveBeenCalled();
  vi.mocked(putHistory).mockResolvedValue("not_saved");
  await userEvent.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
  act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  await waitFor(() => expect(rows()).toHaveLength(1));
  await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
  expect(vi.mocked(putHistory).mock.calls[0]![0]).toMatchObject({ source: "closed", number: 1 });
  await waitFor(() => expect(rows()[0]).toHaveTextContent(en["closed.unsaved"]));
  expect(document.querySelector("[data-history-notice='save_failed']")).toHaveTextContent(en["history.save_failed"]);
});

const second = "0000000000000002";
const quitSave = () => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave();

it("Quit closes every open task through the close path: both are saved as Earlier chats, then the host is told", async () => {
  host([], "none");
  const { sockets } = app([initial, { task: second, request: "001122aabbccddee", phase: "ready" }]);
  for (const id of [first, second]) {
    await waitFor(() => expect(sockets.has(`ws://127.0.0.1:44125/task/${id}/ws`)).toBe(true));
    const task = sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!;
    act(() => { task.onopen?.(); task.frame({ type: "turn_started" }); task.frame({ type: "text", text: `reply ${id}` }); task.frame({ type: "turn_ended", stop_reason: "done" }); });
    await waitFor(() => expect(document.body.textContent).toContain(`reply ${id}`));
  }
  await waitFor(() => expect("__chelaQuitSave" in window).toBe(true));
  let held: (value: "saved") => void = () => {};
  vi.mocked(putHistory).mockImplementationOnce(() => new Promise((resolve) => { held = resolve; }));
  act(() => quitSave());
  // The host is not told while a write is still on its way.
  await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
  expect(quitReady).not.toHaveBeenCalled();
  await act(async () => { held("saved"); });
  await waitFor(() => expect(quitReady).toHaveBeenCalledTimes(1));
  expect(putHistory).toHaveBeenCalledTimes(2);
  expect(vi.mocked(putHistory).mock.calls.map(([entry]) => entry.number).sort()).toEqual([1, 2]);
  expect(vi.mocked(putHistory).mock.calls.every(([entry]) => entry.source === "closed")).toBe(true);
});

it("Quit still completes when a write fails: that chat is just not kept", async () => {
  host([], "none");
  const { sockets } = app([initial]);
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => { task.onopen?.(); task.frame({ type: "turn_started" }); task.frame({ type: "text", text: "All done" }); task.frame({ type: "turn_ended", stop_reason: "done" }); });
  await screen.findByText("All done");
  vi.mocked(putHistory).mockRejectedValue(new Error("disk"));
  act(() => quitSave());
  await waitFor(() => expect(quitReady).toHaveBeenCalledTimes(1));
  expect(putHistory).toHaveBeenCalledTimes(1);
});

const openRow = async (n: number) => { await waitFor(() => expect(rows().length).toBeGreaterThan(n)); await userEvent.click(rows()[n]!); };

it("a listed chat shows a loading line while its text is read, then the chat; Save and Continue wait for it (#511)", async () => {
  host([stored(1), stored(2, { source: "imported-codex", number: 0, folder: null })]);
  let release: (chat: StoredChat) => void = () => {};
  vi.mocked(getHistory).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  app();
  await openRow(1);
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  expect(view.querySelector("[data-closed-loading]")).toHaveTextContent(en["closed.loading"]);
  expect(view.querySelector("[data-closed-save]")).toBeNull();
  expect(view.querySelector("[data-continue]")).toBeNull();
  expect(within(view).queryByText("answer 2")).toBeNull();
  await act(async () => { release(stored(2, { source: "imported-codex", number: 0, folder: null })); });
  expect(await within(view).findByText("answer 2")).toBeVisible();
  expect(view.querySelector("[data-closed-loading]")).toBeNull();
  expect(view.querySelector("[data-closed-save]")).not.toBeNull();
  expect(view.querySelector("[data-continue]")).not.toBeNull();
  expect(getHistory).toHaveBeenCalledTimes(1);
});

it("a chat the desktop cannot read says so, keeps Remove, and Try again reads it (#511)", async () => {
  host([stored(1), stored(2)]);
  const chat = stored(2);
  vi.mocked(getHistory).mockResolvedValueOnce("failed").mockResolvedValue(chat);
  app();
  await openRow(1);
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  expect(await within(view).findByRole("alert")).toHaveTextContent(en["closed.load_failed"]);
  expect(view.querySelector("[data-closed-remove]")).not.toBeNull();
  expect(view.querySelector("[data-closed-save]")).toBeNull();
  await userEvent.click(within(view).getByRole("button", { name: en["closed.load_retry"] }));
  expect(await within(view).findByText("answer 2")).toBeVisible();
  expect(view.querySelector("[data-closed-load-failed]")).toBeNull();
  expect(getHistory).toHaveBeenCalledTimes(2);
});
