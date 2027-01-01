// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearHistory, dismissHistoryNotice, dismissRestored, getHistory, labelHistory, listHistory, putHistory, quitReady, removeHistory, type StoredChat, type StoredSummary } from "../bridge/chat-history";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

vi.mock("../bridge/chat-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/chat-history")>()),
  listHistory: vi.fn(), getHistory: vi.fn(), putHistory: vi.fn(), removeHistory: vi.fn(), clearHistory: vi.fn(), dismissHistoryNotice: vi.fn(), quitReady: vi.fn(), labelHistory: vi.fn(), dismissRestored: vi.fn(),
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
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice, entries: chats.map(summaryOf), restored: chats.filter((c) => c.recovered === true).map((c) => c.id) });
  vi.mocked(getHistory).mockImplementation(async (id) => chats.find((c) => c.id === id) ?? "failed");
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.mocked(putHistory).mockResolvedValue("saved");
  vi.mocked(removeHistory).mockResolvedValue("removed");
  vi.mocked(clearHistory).mockResolvedValue({ cleared: true, generation: 1 });
  vi.mocked(dismissHistoryNotice).mockResolvedValue(undefined);
  vi.mocked(quitReady).mockResolvedValue(undefined);
  vi.mocked(labelHistory).mockResolvedValue(undefined);
  vi.mocked(dismissRestored).mockResolvedValue(undefined);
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
  const prompt = task.sent.map((line) => JSON.parse(line) as { type: string; id: number }).find((frame) => frame.type === "managed_prompt")!;
  act(() => {
    task.frame({ type: "managed_prompt_queued", id: prompt.id });
    task.frame({ type: "managed_prompt_state", id: prompt.id, state: "sent" });
    task.frame({ type: "turn_started" });
    task.frame({ type: "text", text: "Finished" });
    task.frame({ type: "turn_ended", stop_reason: "done" });
  });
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

it("Quit saves both open tasks as Earlier chats, then tells the host", async () => {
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

it.each(["close", "quit"])("a message given back as not sent, or maybe not, is in the chat saved at %s, in its place", async (how) => {
  host([], "none");
  const { management, sockets } = app([initial]);
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => { task.onopen?.(); task.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "agent/claude-sonnet-5", provider: "claude_code", skills: null, connectors: null }); });
  const box = await screen.findByRole("textbox", { name: "Message to chela" });
  const send = async (text: string) => {
    await userEvent.type(box, `${text}{Enter}`);
    const ids = task.sent.map((line) => JSON.parse(line) as { type: string; id?: number }).filter((c) => c.type === "managed_prompt");
    const id = ids.at(-1)!.id!;
    act(() => { task.frame({ type: "managed_prompt_queued", id }); });
    return id;
  };
  const reply = (id: number, text: string) => act(() => { task.frame({ type: "managed_prompt_state", id, state: "sent" }); task.frame({ type: "turn_started" }); task.frame({ type: "text", text }); task.frame({ type: "turn_ended", stop_reason: "done" }); });
  reply(await send("first"), "one");
  const never = await send("never sent");
  act(() => { task.frame({ type: "managed_prompt_state", id: never, state: "not_sent" }); });
  const maybe = await send("maybe sent");
  act(() => { task.frame({ type: "managed_prompt_state", id: maybe, state: "unsure" }); });
  reply(await send("last"), "two");
  await screen.findByText("two");
  if (how === "quit") {
    await waitFor(() => expect("__chelaQuitSave" in window).toBe(true));
    act(() => quitSave());
  } else {
    await userEvent.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
    act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
    act(() => management.frame({ type: "snapshot", tasks: [] }));
  }
  await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
  expect(vi.mocked(putHistory).mock.calls[0]![0].messages!.map((m) => [m.text, m.promptStatus])).toEqual([
    ["first", "queued"], ["one", undefined], ["never sent", "pending"], ["maybe sent", "unknown"], ["last", "queued"], ["two", undefined],
  ]);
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

it("opens a listed chat at its last message once its text arrives, keeping focus and Find working", async () => {
  host([stored(1)]);
  const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-closed-scroll") && this.querySelector("[data-closed-message]") !== null ? 700 : 0;
  });
  try {
    app();
    await openRow(0);
    const view = document.querySelector("[data-closed-view]") as HTMLElement;
    await within(view).findByText("answer 1");
    const scroller = view.querySelector("[data-closed-scroll]") as HTMLElement;
    await waitFor(() => expect(scroller.scrollTop).toBe(700));
    expect(view.querySelector("h1")).toHaveFocus();
    const user = userEvent.setup();
    fireEvent.keyDown(document, { key: "f", metaKey: true });
    const field = screen.getByRole("searchbox", { name: en["find.input"] });
    await user.keyboard("answer");
    expect(within(screen.getByRole("search")).getByText("1 of 1")).toBeVisible();
    expect(field).toHaveFocus();
  } finally {
    tall.mockRestore();
  }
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

// #488: chats that were still open when the app closed come back as Earlier chats; the page says so once, in neutral words.
/** A banner button's name is "View" and then the chat it opens. */
const OPEN_ROW = new RegExp(`^${en["home.closed.open"]}\\b`);
const banner = () => document.querySelector("[data-recover-banner]") as HTMLElement | null;
const restoredChats = () => [
  stored(1, { number: 2, name: "Invoices", recovered: true, closedAt: Date.now() - 60_000 }),
  stored(2, { number: 1, name: "Weekly report", recovered: true, closedAt: Date.now() - 120_000 }),
  stored(3, { closedAt: Date.now() - 600_000 }),
];

it("a launch that restored chats shows one info banner on Home that counts them, lists each with View, and says what is not kept", async () => {
  host(restoredChats());
  app();
  await waitFor(() => expect(banner()).not.toBeNull());
  const box = banner()!;
  expect(box).toHaveAttribute("data-notice", "info");
  expect(within(box).getByText(en["recover.banner_title_other"].replace("{{count}}", "2"))).toBeVisible();
  expect(within(box).getByText(en["recover.banner_body"])).toBeVisible();
  // One line per restored chat (never the one that was closed normally), each with its own View and a "Last active" time.
  expect(within(box).getAllByRole("button", { name: OPEN_ROW })).toHaveLength(2);
  // Each View has a name of its own: the visible word first, then the chat it opens.
  expect(within(box).getByRole("button", { name: /^View.*Task 2.*Invoices/ })).toBeVisible();
  expect(within(box).getByRole("button", { name: /^View.*Task 1.*Weekly report/ })).toBeVisible();
  expect(box).toHaveTextContent("Task 2 (restored) · Invoices");
  expect(box).toHaveTextContent(/Last active .*\d/);
  expect(box).not.toHaveTextContent("proj3");
  // The wording is neutral: the app may have been quit, not only crashed.
  expect(box.textContent).not.toMatch(/unexpected|crash/i);
  // The announcement is the always-mounted status region's, not a region that appears already filled.
  expect(document.querySelector("[data-history-status]")).toHaveTextContent(en["recover.banner_title_other"].replace("{{count}}", "2"));
  expect(box.querySelector("[role=status]")).toBeNull();
  // The rows say so too, on their own line and with "Last active" instead of "Closed".
  const notes = Array.from(document.querySelectorAll("[data-recovered-note]"));
  expect(notes.map((n) => n.textContent)).toEqual([en["recover.row_note"], en["recover.row_note"]]);
  expect(rows()[0]).toHaveTextContent(/Last active/);
  expect(rows()[2]).toHaveTextContent(/Closed /);
  expect(rows()[2]).not.toHaveTextContent(en["recover.row_note"]);
  // It takes no focus and is not a dialog.
  expect(box.closest("[role=dialog]")).toBeNull();
  expect(document.activeElement).not.toBe(within(box).getAllByRole("button")[0]);
});

it("View opens the restored chat read-only with its own notice, and its line leaves the banner; the last line takes the banner with it", async () => {
  host(restoredChats());
  app();
  await waitFor(() => expect(banner()).not.toBeNull());
  await userEvent.click(within(banner()!).getAllByRole("button", { name: OPEN_ROW })[0]!);
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  expect(await within(view).findByText("answer 1")).toBeVisible();
  const notice = view.querySelector("[data-recover-chat-notice]") as HTMLElement;
  expect(notice).toHaveAttribute("data-notice", "info");
  expect(notice).toHaveTextContent(en["recover.chat_title"]);
  expect(notice).toHaveTextContent(en["recover.chat_body"]);
  expect(notice).toHaveTextContent(en["recover.chat_files"]);
  // The heading takes focus when the view opens, as for every closed chat; the notice does not steal it.
  expect(document.activeElement).toBe(view.querySelector("h1"));
  // The desktop is told, so a reload does not bring the line back; the count is not read out again.
  expect(dismissRestored).toHaveBeenCalledWith(hex(1));
  expect(document.querySelector("[data-history-status]")).toHaveTextContent(en["recover.banner_title_other"].replace("{{count}}", "2"));
  await userEvent.click(view.querySelector("[data-closed-back]") as HTMLElement);
  await waitFor(() => expect(banner()).not.toBeNull());
  expect(within(banner()!).getByText(en["recover.banner_title_one"].replace("{{count}}", "1"))).toBeVisible();
  expect(within(banner()!).getAllByRole("button", { name: OPEN_ROW })).toHaveLength(1);
  await userEvent.click(within(banner()!).getByRole("button", { name: OPEN_ROW }));
  await userEvent.click(document.querySelector("[data-closed-back]") as HTMLElement);
  await waitFor(() => expect(document.querySelector("[data-home]")).not.toBeNull());
  expect(banner()).toBeNull();
  // A chat closed normally has no such notice.
  await userEvent.click(rows()[2]!);
  expect(document.querySelector("[data-recover-chat-notice]")).toBeNull();
});

it("Dismiss hides the banner for this launch, tells the host once, keeps the row notes and puts focus on Earlier chats", async () => {
  host(restoredChats());
  app();
  await waitFor(() => expect(banner()).not.toBeNull());
  await userEvent.click(within(banner()!).getByRole("button", { name: en["history.dismiss"] }));
  expect(banner()).toBeNull();
  expect(dismissRestored).toHaveBeenCalledTimes(1);
  expect(document.querySelectorAll("[data-recovered-note]")).toHaveLength(2);
  expect(document.activeElement).toBe(document.getElementById("closed-tasks-title"));
  expect(document.querySelector("[data-history-status]")).toHaveTextContent("");
  // The set-aside line is a different thing: Dismiss on the banner never touched it.
  expect(dismissHistoryNotice).not.toHaveBeenCalled();
});

it("a restored chat the page never numbered is called by its name, or just Chat", async () => {
  host([stored(1, { number: 0, name: "Invoices", recovered: true }), stored(2, { number: 0, name: null, folder: null, recovered: true })]);
  app();
  await waitFor(() => expect(banner()).not.toBeNull());
  expect(rows()[0]).toHaveTextContent("Invoices");
  expect(rows()[0]).not.toHaveTextContent("Task 0");
  expect(rows()[1]).toHaveTextContent(en["closed.recovered_untitled"]);
  expect(rows()[1]).not.toHaveTextContent("Task 0");
  await userEvent.click(rows()[1]!);
  expect(document.querySelector("[data-closed-view] h1")).toHaveTextContent(en["closed.recovered_untitled"]);
});

it("says it in Thai too: neutral title, row note and in-chat notice", async () => {
  await i18n.changeLanguage("th");
  host(restoredChats());
  app();
  await waitFor(() => expect(banner()).not.toBeNull());
  expect(within(banner()!).getByText(th["recover.banner_title_other"].replace("{{count}}", "2"))).toBeVisible();
  expect(document.querySelector("[data-recovered-note]")).toHaveTextContent(th["recover.row_note"]);
  await userEvent.click(within(banner()!).getAllByRole("button", { name: new RegExp(`^${th["home.closed.open"]}`) })[0]!);
  expect(await screen.findByText(th["recover.chat_title"])).toBeVisible();
  expect(screen.getByText(th["recover.chat_body"])).toBeVisible();
});

it("a launch that restored nothing shows no banner and no row note", async () => {
  host([stored(1), stored(2)]);
  app();
  await waitFor(() => expect(rows()).toHaveLength(2));
  expect(banner()).toBeNull();
  expect(document.querySelector("[data-recovered-note]")).toBeNull();
});

it("an open task is saved under the id the desktop made for its safety copy, and the desktop is told its number and name", async () => {
  host([], "none");
  const { management, sockets } = app([initial]);
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const historyId = hex(0xabc);
  act(() => { task.onopen?.(); task.frame({ type: "task_info", folder: "~/shop", sandbox: null, confined: true, model: "m1", provider: "anthropic", skills: null, connectors: null, history_id: historyId }); });
  await waitFor(() => expect(labelHistory).toHaveBeenCalledWith(historyId, 1, null));
  act(() => { task.frame({ type: "turn_started" }); task.frame({ type: "text", text: "All done" }); task.frame({ type: "turn_ended", stop_reason: "done" }); });
  await screen.findByText("All done");
  await userEvent.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
  act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
  expect(vi.mocked(putHistory).mock.calls[0]![0]).toMatchObject({ id: historyId, source: "closed" });
  // A second `task_info` (a reconnect) does not repeat the label.
  expect(vi.mocked(labelHistory).mock.calls.filter(([id]) => id === historyId)).toHaveLength(1);
});

// #547: the restore must be seen, counted honestly, dated, and told apart from the live run.
it("with restored chats at launch and a task already open, the app starts on Home once so the banner is seen", async () => {
  host(restoredChats());
  const { management } = app([initial]);
  await waitFor(() => expect(banner()).not.toBeNull());
  expect(document.querySelector("[data-home]")).not.toBeNull();
  // Once only: going back to the task is not undone by a later list.
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  expect(document.querySelector("[data-home]")).not.toBeNull();
});

it("a normal launch with a task open stays on the task (nothing restored)", async () => {
  host([stored(1), stored(2)]);
  app([initial]);
  await waitFor(() => expect(listHistory).toHaveBeenCalled());
  await waitFor(() => expect(document.querySelector(`#panel-${first}`)).not.toBeNull());
  expect(document.querySelector("[data-home]")).toBeNull();
});

it("a restored chat that is too long to keep is not counted in the banner and has no line there", async () => {
  host([
    stored(1, { number: 2, name: "Invoices", recovered: true }),
    stored(2, { number: 1, name: "Huge", recovered: true, tooLong: true, messages: [] }),
  ]);
  app();
  await waitFor(() => expect(banner()).not.toBeNull());
  expect(within(banner()!).getByText(en["recover.banner_title_one"].replace("{{count}}", "1"))).toBeVisible();
  expect(within(banner()!).getAllByRole("button", { name: OPEN_ROW })).toHaveLength(1);
  expect(banner()).not.toHaveTextContent("Huge");
  expect(document.querySelector("[data-history-status]")).toHaveTextContent(en["recover.banner_title_one"].replace("{{count}}", "1"));
});

it("a launch whose only restored chat is too long to keep shows no banner and does not leave Task 1", async () => {
  host([stored(1, { number: 1, recovered: true, tooLong: true, messages: [] })]);
  app([initial]);
  await waitFor(() => expect(listHistory).toHaveBeenCalled());
  await waitFor(() => expect(document.querySelector(`#panel-${first}`)).not.toBeNull());
  expect(banner()).toBeNull();
  expect(document.querySelector("[data-home]")).toBeNull();
});

it("a restored chat from another day shows its date; one from today shows only the time", async () => {
  const yesterday = Date.now() - 36 * 3_600_000;
  host([stored(1, { number: 2, name: "Old", recovered: true, closedAt: yesterday }), stored(2, { number: 1, name: "New", recovered: true, closedAt: Date.now() - 1000 })]);
  app();
  await waitFor(() => expect(banner()).not.toBeNull());
  // Newest first: today's chat, then the older one.
  const lines = Array.from(banner()!.querySelectorAll("li")).reverse();
  const dated = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(yesterday);
  expect(lines[0]).toHaveTextContent(en["recover.last_active"].replace("{{time}}", dated));
  expect(lines[1]).toHaveTextContent(/Last active \d{1,2}:\d{2}\s?[AP]M$|Last active \d{1,2}:\d{2}\s?[AP]M/);
  expect(lines[1]!.textContent).not.toMatch(/\d{4}/);
  // The same words on the Earlier chats rows.
  expect(rows()[1]).toHaveTextContent(dated);
});

it("a closed chat from another day shows its date too, not only restored ones", async () => {
  const earlier = Date.now() - 36 * 3_600_000;
  host([stored(1, { number: 1, closedAt: earlier })]);
  app();
  await waitFor(() => expect(rows()).toHaveLength(1));
  const dated = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(earlier);
  expect(rows()[0]).toHaveTextContent(en["home.closed.at"].replace("{{time}}", dated));
});

it("restored labels say so, so they never read as the live Task N", async () => {
  host(restoredChats());
  app();
  await waitFor(() => expect(banner()).not.toBeNull());
  expect(rows()[0]).toHaveTextContent("Task 2 (restored) · Invoices");
  // A chat closed normally keeps the plain label.
  expect(rows()[2]).not.toHaveTextContent("(restored)");
  await userEvent.click(rows()[0]!);
  expect(document.querySelector("[data-closed-view] h1")).toHaveTextContent("Task 2 (restored)");
});

it("the date of a restored chat follows the language (Thai)", async () => {
  await i18n.changeLanguage("th");
  const earlier = Date.now() - 48 * 3_600_000;
  host([stored(1, { number: 1, name: "Old", recovered: true, closedAt: earlier })]);
  app();
  await waitFor(() => expect(banner()).not.toBeNull());
  const dated = new Intl.DateTimeFormat("th", { dateStyle: "medium", timeStyle: "short" }).format(earlier);
  expect(banner()).toHaveTextContent(th["recover.last_active"].replace("{{time}}", dated));
});

it("a restored chat that is too long to keep is not labelled restored in its row or its view, which say only that it is too long", async () => {
  host([
    stored(1, { number: 2, name: "Invoices", recovered: true, closedAt: Date.now() - 60_000 }),
    stored(2, { number: 1, name: "Huge", recovered: true, tooLong: true, messages: [], closedAt: Date.now() - 120_000 }),
  ]);
  app();
  await waitFor(() => expect(rows()).toHaveLength(2));
  const [normal, huge] = rows();
  expect(normal).toHaveTextContent(en["recover.row_note"]);
  expect(huge).toHaveTextContent("Huge");
  expect(huge).not.toHaveTextContent(en["recover.row_note"]);
  expect(huge).not.toHaveTextContent("(restored)");
  expect(huge!.querySelector("[data-recovered-note]")).toBeNull();
  // Nobody closed it: the app was closed.
  expect(huge).toHaveTextContent(/Last active/);
  expect(huge).not.toHaveTextContent(/Closed/);
  await userEvent.click(huge!);
  const view = document.querySelector("[data-closed-view]") as HTMLElement;
  expect(view.querySelector("[data-closed-too-long]")).toHaveTextContent(en["recover.too_long"]);
  expect(view).not.toHaveTextContent(en["closed.too_long"]);
  expect(view.querySelector("[data-recover-chat-notice]")).toBeNull();
  expect(view).not.toHaveTextContent(en["recover.chat_body"]);
  expect(view.querySelector("h1")).not.toHaveTextContent("(restored)");
});

// QA minor 3: a restore result that lands late never pulls the person out of a task they have already started.
it("a late restore result leaves a person who has already started typing in their task", async () => {
  let arrive!: () => void;
  const entries = restoredChats();
  vi.mocked(listHistory).mockImplementation(() => new Promise((resolve) => {
    arrive = () => resolve({ generation: 1, notice: "none", entries: entries.map(summaryOf), restored: entries.filter((c) => c.recovered === true).map((c) => c.id) });
  }));
  vi.mocked(getHistory).mockImplementation(async (id) => entries.find((c) => c.id === id) ?? "failed");
  const { sockets } = app([initial]);
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => { task.onopen?.(); task.frame({ type: "task_info", folder: "~/shop", sandbox: null, confined: true, model: "m1", provider: "anthropic", skills: null, connectors: null }); });
  await userEvent.type(await screen.findByRole("textbox", { name: "Message to chela" }), "Next I want");
  expect(screen.getByRole("textbox", { name: "Message to chela" })).toHaveValue("Next I want");
  await act(async () => arrive());
  // The list is in (the Earlier chats are known) but the person stays where they typed; the draft is still there.
  await waitFor(() => expect(vi.mocked(listHistory)).toHaveBeenCalled());
  expect(document.querySelector("[data-home]")).toBeNull();
  expect(screen.getByRole("textbox", { name: "Message to chela" })).toHaveValue("Next I want");
});

it("uses an already-listed title when a fresh task socket supplies its matching history id", async () => {
  host([stored(1, { name: "Kept across windows" })]);
  const { sockets } = app([initial]);
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => {
    task.onopen?.();
    task.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: null, provider: "chatgpt", history_id: hex(1) });
  });
  const tab = await screen.findByRole("tab", { name: /^Task 1 · \u2068Kept across windows\u2069/ });
  expect(tab).toHaveAttribute("title", "\u2068Kept across windows\u2069 — Ready");
});

// QA minor 1: the sidebar's Recent list says "(restored)" too, so a restored "Task 1" is not mistaken for the live one.
it("the sidebar Recent list labels a restored chat as restored, and a normal closed chat as before", async () => {
  host(restoredChats());
  app([initial]);
  const recent = await screen.findByRole("button", { name: /^Invoices Task 2 \(restored\).*, closed$/ });
  expect(recent).toBeVisible();
  expect(screen.getByRole("button", { name: /^Weekly report Task 1 \(restored\).*, closed$/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /Task 3 \(restored\)/ })).toBeNull();
});
