// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearHistory, continueInfo, dismissRestored, getHistory, labelHistory, listHistory, putHistory, quitReady, removeHistory, type PagePart, type ContinueInfo, type HistoryEntry, type StoredChat, type StoredSummary } from "../bridge/chat-history";
import { saveChat } from "../bridge/desktop";
import { TERMINAL_DRAIN_MS } from "../bridge/client";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import zh from "../i18n/zh-Hans.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

vi.mock("../bridge/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/desktop")>()), saveChat: vi.fn(),
}));
vi.mock("../bridge/chat-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/chat-history")>()),
  listHistory: vi.fn(), getHistory: vi.fn(), putHistory: vi.fn(), removeHistory: vi.fn(), clearHistory: vi.fn(), dismissHistoryNotice: vi.fn(), quitReady: vi.fn(), labelHistory: vi.fn(), dismissRestored: vi.fn(), continueInfo: vi.fn(),
}));

const first = "0000000000000001";
const second = "0000000000000002";
const H = "1".padStart(32, "0");
const chat = (extra: Partial<StoredChat> = {}): StoredChat => ({
  version: 1, id: H, source: "closed", number: 7, name: null, folder: "~/shop", closedAt: Date.now() - 60_000,
  truncated: false, tooLong: false, messages: [{ role: "user", text: "the code word is teal" }, { role: "assistant", text: "Noted." }], ...extra,
});
const summaryOf = ({ messages, ...rest }: StoredChat): StoredSummary => ({ ...rest, messageCount: messages.length });
function host(chats: StoredChat[] = [chat()]) {
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: chats.map(summaryOf), restored: [] });
  vi.mocked(getHistory).mockImplementation(async (id) => chats.find((c) => c.id === id) ?? "failed");
}
const says = (state: ContinueInfo["state"], folder: string | null = "shop", chip: string | null = state === "yes" ? "~/shop" : null) => vi.mocked(continueInfo).mockResolvedValue({ state, folder, chip });

beforeEach(async () => {
  sessionStorage.clear();
  await i18n.changeLanguage("en");
  host();
  says("yes");
  vi.mocked(putHistory).mockResolvedValue("saved");
  vi.mocked(removeHistory).mockResolvedValue("removed");
  vi.mocked(clearHistory).mockResolvedValue({ cleared: true, generation: 2 });
  vi.mocked(quitReady).mockResolvedValue(undefined);
  vi.mocked(labelHistory).mockResolvedValue(undefined);
  vi.mocked(dismissRestored).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function app(tasks: object[] = []) {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  let recent: string[] | undefined;
  const snapshot = (list: object[], extra: { recent_folders?: string[]; [key: string]: unknown } = {}) => {
    recent = extra.recent_folders ?? recent;
    act(() => management.frame({ type: "snapshot", tasks: list, sandbox_choice: true, recent_folders: recent, ...extra }));
  };
  snapshot(tasks);
  const creates = () => management.sent.map((l) => JSON.parse(l) as Record<string, unknown>).filter((c) => c.type === "create");
  const closes = () => management.sent.map((l) => JSON.parse(l) as Record<string, unknown>).filter((c) => c.type === "close");
  const result = (disposition: string, operation = "create", id = creates().at(-1)!.request as string) => act(() => management.frame({ type: "result", operation, id, disposition }));
  // Refused startups are already being torn down by the host. A redundant UI Close, if sent, is denied.
  const finishRefusal = (task: string, reason: "unknown" | "in_use") => {
    if (closes().some((command) => command.task === task)) result("denied", "close", task);
    snapshot([], { failed: task, continue_failed: [{ task, reason }] });
  };
  const socket = (task = first) => sockets.get(`ws://127.0.0.1:44125/task/${task}/ws`)!;
  return { management, sockets, snapshot, creates, closes, result, socket, finishRefusal };
}
type App = ReturnType<typeof app>;

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector(selector) as unknown as T;
const rows = () => Array.from(document.querySelectorAll<HTMLElement>("[data-closed-task]"));
const bar = () => q("[data-resume-continue]");
const box = () => within(q("[data-closed-view]")).queryByRole("textbox", { name: "Message to chela" });
async function openChat(index = 0) {
  await waitFor(() => expect(rows().length).toBeGreaterThan(index));
  await userEvent.click(rows()[index]!);
  await screen.findByText("Noted.");
}
async function press() {
  await waitFor(() => expect(bar()).not.toBeNull());
  await userEvent.click(bar());
}
/** Press, and the host takes it: the task is listed ready and its socket is open and has said which chat it carries. */
async function carryOn(it: App, task = first, history: string | undefined = H) {
  await press();
  const request = it.creates().at(-1)!.request as string;
  it.result("accepted");
  it.snapshot([{ task, request, phase: "ready" }]);
  const socket = it.socket(task);
  act(() => {
    socket.onopen?.();
    socket.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "m1", provider: "anthropic", skills: null, connectors: null, ...(history && { history_id: history }) });
  });
  return socket;
}
const say = async (socket: FixtureSocket, text: string, reply: string) => {
  await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), `${text}{Enter}`);
  const id = socket.sent.map((l) => JSON.parse(l) as { type: string; id?: number }).filter((c) => c.type === "managed_prompt").at(-1)!.id!;
  act(() => { socket.frame({ type: "managed_prompt_queued", id }); socket.frame({ type: "managed_prompt_state", id, state: "sent" }); });
  act(() => { socket.frame({ type: "turn_started" }); socket.frame({ type: "text", text: reply }); socket.frame({ type: "turn_ended", stop_reason: "done" }); });
};
async function close(it: App, task = first) {
  await userEvent.click(q('[data-task-action="close"]'));
  it.result("accepted", "close", task);
  it.snapshot([]);
}
const puts = () => vi.mocked(putHistory).mock.calls.map(([entry]) => entry as HistoryEntry);
const home = async () => {
  await waitFor(() => expect(screen.queryAllByRole("tab")).toHaveLength(0));
  await waitFor(() => expect(rows().length).toBeGreaterThan(0));
};

describe("a chat chela can carry on", () => {
  it("offers one button with the folder's short name, and no copy box", async () => {
    app();
    await openChat();
    await waitFor(() => expect(bar()).toHaveTextContent(en["resume.button"]));
    expect(q("[data-resume-bar]")).toHaveTextContent(en["resume.title"]);
    expect(q("[data-resume-bar]")).toHaveTextContent(en["resume.body"].replace("{{folder}}", "shop"));
    expect(box()).toBeNull();
    expect(continueInfo).toHaveBeenCalledWith(H);
  });

  it("asks the host by history id only, once, however often it is pressed", async () => {
    const it_ = app();
    await openChat();
    await press();
    await userEvent.click(bar());
    await userEvent.click(bar());
    expect(it_.creates()).toHaveLength(1);
    const sent = it_.creates()[0]!;
    expect(sent.continue_chat).toBe(H);
    expect(sent).not.toHaveProperty("folder");
    expect(sent.sandbox).toBe("workspace-write");
    expect(bar()).toHaveTextContent(en["resume.starting"]);
    expect(bar()).toHaveAttribute("aria-disabled", "true");
  });

  it("two presses before the screen has changed still start one chela", async () => {
    const it_ = app();
    await openChat();
    await waitFor(() => expect(bar()).not.toBeNull());
    act(() => { bar().click(); bar().click(); });
    expect(it_.creates()).toHaveLength(1);
  });

  it("shows the earlier messages above a ready message box, and lists no second row", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await waitFor(() => expect(screen.getByRole("tab", { name: /^Task 7/ })).toHaveAttribute("aria-selected", "true"));
    const panel = q(`#panel-${first}`);
    expect(within(panel).getByText("the code word is teal")).toBeInTheDocument();
    expect(within(panel).getByText("Noted.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message to chela" })).toHaveFocus());
    // Nothing of the old chat is sent again: chela has it.
    expect(socket.sent.some((l) => l.includes("managed_prompt"))).toBe(false);
    await userEvent.click(q('[data-rail="home"]'));
    expect(rows()).toHaveLength(0);
  });

  it("keeps a never-written message visible above the continued task without sending or blocking on it", async () => {
    host([chat({ messages: [...chat().messages!, { role: "user", text: "Still waiting", incomplete: true, promptStatus: "pending" }] })]);
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    const panel = within(q(`#panel-${first}`));
    expect(await panel.findByText("Still waiting")).toBeVisible();
    expect(panel.getByText(en["chat.prompt_not_sent"])).toBeVisible();
    expect(panel.queryByText(en["chat.prompt_unknown"])).toBeNull();
    expect(socket.sent.filter((line) => line.includes("managed_prompt"))).toEqual([]);
    await say(socket, "A new question", "A new reply");
    expect(await panel.findByText("A new reply")).toBeVisible();
    expect(socket.sent.map((line) => JSON.parse(line) as { type: string; text?: string })
      .filter((command) => command.type === "managed_prompt").map((command) => command.text)).toEqual(["A new question"]);
  });

  it("keeps the same row and does not question an answered prompt through repeated Continues", async () => {
    const uncertain = [
      { role: "user", text: "No receipt", promptStatus: "pending" },
      { role: "user", text: "Lost receipt", promptStatus: "unknown" },
    ] as const;
    const chats = [chat({ messages: [...chat().messages, ...uncertain] })];
    host(chats);
    // The host keeps the earlier messages as-is and appends the new part.
    vi.mocked(putHistory).mockImplementation(async (entry) => {
      chats[0] = { ...entry, messages: [...chats[0]!.messages, ...entry.messages] };
      return { outcome: "saved", entry: summaryOf(chats[0]) };
    });
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "what is it?", "teal");
    const note = en["chat.prompt_unknown"];
    const checkNotes = (root: HTMLElement) => {
      const view = within(root);
      for (const { text } of uncertain) expect(view.getByText(text)).toBeVisible();
      expect(view.getAllByText(note)).toHaveLength(2);
    };
    checkNotes(q(`#panel-${first}`));
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.id).toBe(H);
    expect(puts()[0]!.messages).toEqual([
      { role: "user", text: "what is it?", promptStatus: "queued" }, { role: "assistant", text: "teal" },
    ]);
    await home();
    expect(rows()).toHaveLength(1);
    await openChat();
    const closed = () => q("[data-closed-view]");
    expect(within(closed()).getByText("teal", { exact: true })).toBeVisible();
    checkNotes(closed());
    const again = await carryOn(it_, second);
    expect(await within(q(`#panel-${second}`)).findByText("teal", { exact: true })).toBeVisible();
    checkNotes(q(`#panel-${second}`));
    await say(again, "and now?", "still teal");
    await close(it_, second);
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(texts(1)).toEqual(["and now?", "still teal"]);
    expect(parts()[1]).toEqual(identified(1, true));
    await home();
    expect(rows()).toHaveLength(1);
    await openChat();
    expect(within(closed()).getByText("still teal")).toBeVisible();
    checkNotes(closed());
    const third = "0000000000000003";
    await carryOn(it_, third);
    const panel = q(`#panel-${third}`);
    expect(await within(panel).findByText("still teal")).toBeVisible();
    checkNotes(panel);
  });

  it("keeps the name and number the chat had in Recent, even after a new prompt and close", async () => {
    host([chat({ number: 7, name: "Weekly report" })]);
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    const tab = () => screen.getByRole("tab", { name: /^Task 7 · \u2068Weekly report\u2069/ });
    await waitFor(() => expect(tab()).toHaveAttribute("aria-selected", "true"));
    await say(socket, "Next week", "Noted again.");
    expect(tab().querySelector(".page-tab-label")).toHaveTextContent(/^Weekly report$/);
    expect(tab()).toHaveAttribute("title", "\u2068Weekly report\u2069 — Done");
    await close(it_);
    await waitFor(() => expect(puts().at(-1)).toMatchObject({ name: "Weekly report" }));
  });

  it("keeps a first-message title on close and continue without giving it to the journal label", async () => {
    host([]);
    const firstPage = app([{ task: first, request: null, phase: "ready" }]);
    const socket = firstPage.socket();
    act(() => {
      socket.onopen?.();
      socket.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: null, provider: "anthropic", history_id: H });
    });
    await say(socket, "Private first words", "Noted.");
    await close(firstPage);
    await waitFor(() => expect(puts().at(-1)?.name).toBe("Private first words"));
    const saved = puts().at(-1)!;
    cleanup();
    host([saved]);
    const next = app();
    await openChat();
    await carryOn(next, second);
    expect(screen.getByRole("tab", { name: /Private first words/ })).toBeVisible();
    await waitFor(() => expect(labelHistory).toHaveBeenCalledWith(H, 1, null));
    expect(vi.mocked(labelHistory).mock.calls.every(([, , label]) => label === null)).toBe(true);
  });

  it.each([null, "My new first message"])("resets a kept title in the tab, Recent and at close (own title: %s)", async (expected) => {
    host([chat({ name: "Old name" })]);
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    if (expected !== null) await say(socket, expected, "New reply.");
    await userEvent.click(screen.getByRole("button", { name: /^More actions/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
    await userEvent.click(screen.getByRole("button", { name: "Use automatic name" }));
    const title = expected ?? "Task 7";
    expect(screen.getByRole("tab", { name: /^Task 7/ }).querySelector(".page-tab-label")).toHaveTextContent(title);
    expect(q("[data-recent-item] bdi")).toHaveTextContent(title);
    expect(q("[data-recent-item]")).not.toHaveTextContent("Old name");
    await close(it_);
    await waitFor(() => expect(puts().at(-1)?.name).toBe(expected));
    expect(vi.mocked(putHistory).mock.calls.at(-1)?.[2]).toMatchObject({ nameReset: true });
    expect(q("[data-recent-item] bdi")).toHaveTextContent(title);
  });

  it("saves a kept chat under the name it shows, after a restart too", async () => {
    vi.mocked(saveChat).mockResolvedValue("saved");
    host([chat({ name: "Invoices" })]);
    app();
    await openChat();
    await userEvent.click(screen.getByRole("button", { name: en["closed.save"] }));
    expect(vi.mocked(saveChat).mock.calls.at(-1)![0]).toMatch(/^# Invoices\n/);
  });

  it("uses the kept absence of a title instead of promoting a stored skill-only message", async () => {
    host([chat({ messages: [{ role: "user", text: "/format" }, { role: "assistant", text: "Noted." }] })]);
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "A later request", "Done.");
    expect(screen.getByRole("tab", { name: /^Task 7/ }).querySelector(".page-tab-label")).toHaveTextContent(/^Task 7$/);
    expect(q("[data-recent-item] bdi")).toHaveTextContent(/^Task 7$/);
    await close(it_);
    await waitFor(() => expect(puts().at(-1)?.name).toBeNull());
  });

  it("tells the safety copy of an untitled chat the number it kept", async () => {
    host([chat({ number: 7, name: null })]);
    const it_ = app();
    await openChat();
    await carryOn(it_);
    await waitFor(() => expect(vi.mocked(labelHistory).mock.calls.filter(([id]) => id === H).at(-1)).toEqual([H, 7, null]));
  });

  it("keeps the one row under the chat's id even before the task has said it", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_, first, undefined);
    await say(socket, "more", "ok");
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.id).toBe(H);
    await home();
    expect(rows()).toHaveLength(1);
  });

  it("a failed save keeps the whole chat in memory, on its one row", async () => {
    vi.mocked(putHistory).mockResolvedValue("not_saved");
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "more", "ok");
    await close(it_);
    await home();
    expect(rows()).toHaveLength(1);
    await userEvent.click(rows()[0]!);
    const transcript = within(q("[data-closed-scroll]"));
    expect(await transcript.findByText("the code word is teal")).toBeVisible();
    expect(transcript.getByText("more")).toBeVisible();
  });

  it("a new part over the size cap: its oldest messages go and the newest stay", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "big", "x".repeat(1_100_000));
    await say(socket, "again", "y".repeat(1_100_000));
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.tooLong).toBe(false);
    expect(puts()[0]!.truncated).toBe(true);
    expect(texts().map((t) => t.slice(0, 6))).toEqual(["again", "yyyyyy"]);
    expect(parts()[0]).toEqual(identified(0, true));
  });

  it.each([false, true])("keeps the oldest reopened row while another task closes (large base: %s)", async (large) => {
    const remembered = chat({ truncated: true, closedAt: 1, messages: [
      { role: "user", text: large ? "x".repeat(1_100_000) : "old question" }, { role: "assistant", text: "Noted." },
    ] });
    host([remembered, ...Array.from({ length: 49 }, (_, i) => chat({ id: (i + 2).toString(16).padStart(32, "0"), closedAt: i + 2 }))]);
    const it_ = app();
    await openChat(49);
    const continued = await carryOn(it_);
    const firstTask = { task: first, request: it_.creates()[0]!.request, phase: "ready" };
    it_.snapshot([firstTask, { task: second, request: "00000000000000aa", phase: "ready" }]);
    await userEvent.click(document.getElementById(`tab-${second}`)!);
    const another = it_.socket(second);
    act(() => another.onopen?.());
    await say(another, "other question", "Other reply.");
    await userEvent.click(q('[data-task-action="close"]'));
    it_.snapshot([firstTask, { task: second, request: "00000000000000aa", phase: "closing" }]);
    it_.result("accepted", "close", second);
    it_.snapshot([firstTask]);
    await waitFor(() => expect(puts()).toHaveLength(1));
    await say(continued, "more", large ? "y".repeat(1_100_000) : "More reply.");
    // If the close cannot be saved, the optimistic row still carries the earlier truncation flag.
    vi.mocked(putHistory).mockResolvedValueOnce("not_saved");
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts()[1]).toMatchObject({ id: H, tooLong: false });
    expect(parts()[1]).toEqual(identified(1, true));
    expect(texts(1)).toEqual(["more", large ? "y".repeat(1_100_000) : "More reply."]);
    await home();
    await userEvent.click(rows()[0]!);
    expect(await screen.findByText(en["closed.imported_truncated"])).toBeVisible();
  });

  it("a latest message too large to send asks the host to keep the journal prefix", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "big", "x".repeat(2_100_000));
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.tooLong).toBe(true);
    expect(texts()).toEqual([]);
    expect(parts()[0]).toEqual({ whole: true, promptIds: [] });
  });

  it("after the page was loaded again, the saved chat is read back from the host, not shown with its newest part only", async () => {
    // A task already open that carries H: this page never had its earlier messages.
    const it_ = app([{ task: first, request: null, phase: "ready" }]);
    const socket = it_.socket();
    act(() => { socket.onopen?.(); socket.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "m1", provider: "anthropic", skills: null, connectors: null, history_id: H }); });
    act(() => { socket.frame({ type: "turn_started" }); socket.frame({ type: "text", text: "new reply" }); socket.frame({ type: "turn_ended", stop_reason: "done" }); });
    await userEvent.click(q('[data-rail="home"]'));
    await waitFor(() => expect(listHistory).toHaveBeenCalled());
    expect(rows()).toHaveLength(0);
    await userEvent.click(screen.getByRole("tab"));
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    host([chat({ messages: [...chat().messages, { role: "assistant", text: "new reply" }] })]);
    await home();
    expect(rows()).toHaveLength(1);
    await userEvent.click(rows()[0]!);
    expect(await within(q("[data-closed-scroll]")).findByText("the code word is teal")).toBeVisible();
    expect(getHistory).toHaveBeenCalledWith(H);
  });

  it("Clear while it is open removes the earlier chat; closing the task saves it whole again", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    await userEvent.click(screen.getByRole("tab", { name: "Chat history" }));
    await userEvent.click(screen.getByRole("button", { name: en["settings.history_clear"] }));
    expect(screen.getByRole("dialog")).toHaveTextContent("chela keeps its own copy");
    await userEvent.click(screen.getByRole("button", { name: en["settings.history_clear_yes"] }));
    await waitFor(() => expect(clearHistory).toHaveBeenCalled());
    await userEvent.click(screen.getByRole("tab", { name: /^Task 7/ }));
    await say(socket, "after clear", "ok");
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.messages.map((m) => m.text)).toEqual(["the code word is teal", "Noted.", "after clear", "ok"]);
  });

  it("Remove says that chela keeps its own copy", async () => {
    app();
    await openChat();
    expect(q("[data-closed-own-copy]")).toHaveTextContent(en["resume.remove_note"]);
  });
});

describe("a chat chela cannot carry on", () => {
  it("with no usable id file: today's copy box, unchanged", async () => {
    says("no", null);
    app();
    await openChat();
    await waitFor(() => expect(box()).not.toBeNull());
    expect(bar()).toBeNull();
    expect(q("[data-resume-notice]")).toBeNull();
    expect(q("[data-continue]")).not.toBeNull();
  });

  it("with the folder gone: says chela no longer remembers, above the copy box, in Thai too", async () => {
    await i18n.changeLanguage("th");
    says("gone");
    app();
    await openChat();
    await waitFor(() => expect(q('[data-resume-notice="gone"]')).toHaveTextContent(th["resume.gone_title"]));
    expect(bar()).toBeNull();
    expect(q("[data-continue]")).not.toBeNull();
  });

  /** The host takes the press, then chela refuses the start. */
  async function refuse(it_: App, reason: "unknown" | "in_use", task = first) {
    await press();
    const request = it_.creates().at(-1)!.request as string;
    it_.result("accepted");
    it_.snapshot([{ task, request, phase: "failed" }], { failed: task, continue_failed: [{ task, reason }] });
  }

  it("chela no longer knows it: the failed task goes away by itself and the notice stands above the copy box", async () => {
    const it_ = app();
    await openChat();
    await refuse(it_, "unknown");
    it_.finishRefusal(first, "unknown");
    expect(it_.closes()).toEqual([]);
    expect(screen.queryByText(/The task action was declined/)).not.toBeInTheDocument();
    await waitFor(() => expect(q('[data-resume-notice="gone"]')).not.toBeNull());
    expect(q("[data-continue]")).not.toBeNull();
    expect(screen.queryByText(en["tabs.phase.failed"])).toBeNull();
    expect(putHistory).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(0);
  });

  it("keeps the generic decline for a Close the person requested", async () => {
    const it_ = app();
    await openChat();
    await carryOn(it_);
    await waitFor(() => expect(q('[data-task-action="close"]')).toBeVisible());
    await userEvent.click(q('[data-task-action="close"]'));
    expect(it_.closes()).toEqual([{ type: "close", task: first }]);
    it_.result("denied", "close", first);
    expect(screen.getByText(/The task action was declined/)).toBeVisible();
  });

  it("open somewhere else: Try again presses again, Start a copy instead brings the box", async () => {
    const it_ = app();
    await openChat();
    await refuse(it_, "in_use");
    it_.finishRefusal(first, "in_use");
    await waitFor(() => expect(q('[data-resume-notice="in_use"]')).toHaveTextContent(en["resume.busy_title"]));
    expect(q("[data-continue]")).toBeNull();
    await userEvent.click(q("[data-resume-retry]"));
    expect(it_.creates()).toHaveLength(2);
    // The same refusal still listed is not read as this press's answer.
    it_.result("accepted");
    const request = it_.creates()[1]!.request as string;
    it_.snapshot([{ task: second, request, phase: "failed" }], { continue_failed: [{ task: first, reason: "in_use" }, { task: second, reason: "in_use" }] });
    it_.finishRefusal(second, "in_use");
    await waitFor(() => expect(q("[data-resume-copy]")).not.toBeNull());
    await userEvent.click(q("[data-resume-copy]"));
    await waitFor(() => expect(box()).toHaveFocus());
    expect(q('[data-resume-notice="in_use"]')).not.toBeNull();
    expect(q("[data-resume-retry]")).toBeNull();
  });

  it.each([
    ["gone", "gone"],
    ["no", "in_use"],
  ] as const)("a create that is not taken asks the host why (%s)", async (state, shown) => {
    const it_ = app();
    await openChat();
    await press();
    says(state);
    it_.management.manual = true;
    act(() => it_.management.frame({ type: "rejected", reason: "invalid" }));
    await waitFor(() => expect(q(`[data-resume-notice="${shown}"]`)).not.toBeNull());
  });

  it("any other refusal is told in the app's usual words, and the button stays", async () => {
    const it_ = app();
    await openChat();
    await press();
    it_.management.manual = true;
    act(() => it_.management.frame({ type: "rejected", reason: "invalid" }));
    await waitFor(() => expect(within(q("[data-closed-view]")).getByRole("alert")).toHaveTextContent(en["tabs.manager.invalid"]));
    expect(bar()).toHaveTextContent(en["resume.button"]);
    await userEvent.click(bar());
    expect(it_.creates()).toHaveLength(2);
  });

  it("a task that could not start for another reason is shown with its own error", async () => {
    const it_ = app();
    await openChat();
    await press();
    const request = it_.creates()[0]!.request as string;
    it_.result("accepted");
    it_.snapshot([{ task: first, request, phase: "starting" }]);
    it_.snapshot([{ task: first, request, phase: "failed" }], { failed: first });
    await waitFor(() => expect(screen.getByRole("tab", { name: /^Task 7/ })).toHaveAttribute("aria-selected", "true"));
    expect(q("[data-closed-view]")).toBeNull();
    expect(it_.closes()).toHaveLength(0);
  });

  it("accepted and then not listed: says it did not start", async () => {
    const it_ = app();
    await openChat();
    await press();
    it_.result("accepted");
    it_.snapshot([]);
    await waitFor(() => expect(within(q("[data-closed-view]")).getByRole("alert")).toHaveTextContent(en["home.not_started"]));
    expect(bar()).toHaveTextContent(en["resume.button"]);
  });

  it("with two tasks open the button says why it cannot run", async () => {
    const it_ = app();
    await userEvent.click(q('[data-rail="home"]'));
    await openChat();
    await waitFor(() => expect(bar()).not.toBeNull());
    // Two tasks appear (another window) while the chat's page is open.
    it_.snapshot([{ task: first, request: first, phase: "ready" }, { task: second, request: second, phase: "ready" }]);
    await waitFor(() => expect(bar()).toHaveAttribute("aria-disabled", "true"));
    expect(q("[data-resume]")).toHaveTextContent(en["tabs.reason.limit"]);
    await userEvent.click(bar());
    expect(it_.creates()).toHaveLength(0);
  });
});

const railNow = () => Array.from(document.querySelectorAll('[data-rail][aria-current="page"]')).map((el) => el.getAttribute("data-rail"));
/** Press, the host takes it, then chela refuses and the host tears down the task. */
async function refusedAndClosed(it_: App, reason: "unknown" | "in_use", meanwhile = () => {}) {
  await press();
  const request = it_.creates().at(-1)!.request as string;
  it_.result("accepted");
  it_.snapshot([{ task: first, request, phase: "starting" }]);
  meanwhile();
  it_.snapshot([{ task: first, request, phase: "failed" }], { failed: first, continue_failed: [{ task: first, reason }] });
  it_.finishRefusal(first, reason);
}
const chipOfCopy = () => q('[data-continue] [data-chip="folder"]');

describe("after a refusal", () => {
  it("open somewhere else: the focus is on Try again, and the sidebar has not moved", async () => {
    const it_ = app();
    await openChat();
    const before = railNow();
    await refusedAndClosed(it_, "in_use", () => {
      expect(railNow()).toEqual(before);
      expect(q("[data-closed-view]")).not.toBeNull();
    });
    await waitFor(() => expect(q("[data-resume-retry]")).toHaveFocus());
    expect(railNow()).toEqual(before);
    // Said by one live region only; the focus is on the control, not on the text that region says.
    const notice = q('[data-resume-notice="in_use"]');
    expect(notice.closest("[aria-live]")).not.toBeNull();
    expect(document.activeElement!.contains(notice)).toBe(false);
  });

  it("no longer remembered: the focus is on the copy's message box", async () => {
    const it_ = app();
    await openChat();
    const before = railNow();
    await refusedAndClosed(it_, "unknown");
    await waitFor(() => expect(box()).toHaveFocus());
    expect(railNow()).toEqual(before);
  });

  it("Try again keeps the focus on the button that says it is starting", async () => {
    const it_ = app();
    await openChat();
    await refusedAndClosed(it_, "in_use");
    await waitFor(() => expect(q("[data-resume-retry]")).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    expect(it_.creates()).toHaveLength(2);
    await waitFor(() => expect(bar()).toHaveFocus());
  });

  it("the focus is not taken from where the person moved it", async () => {
    const it_ = app();
    await openChat();
    await refusedAndClosed(it_, "in_use", () => act(() => q('[data-rail="home"]').focus()));
    await waitFor(() => expect(q('[data-resume-notice="in_use"]')).not.toBeNull());
    expect(q('[data-rail="home"]')).toHaveFocus();
  });
});

describe("the copy box's folder", () => {
  it("starts on the chat's own folder, and says so to the host", async () => {
    const it_ = app();
    await openChat();
    await refusedAndClosed(it_, "unknown");
    await waitFor(() => expect(chipOfCopy()).toHaveTextContent("shop"));
    expect(q("[data-resume-folder-gone]")).toBeNull();
    await userEvent.type(box()!, "go on{Enter}");
    expect(it_.creates().at(-1)).toMatchObject({ folder: "~/shop", folder_from_chat: true });
  });

  it("with the folder gone: Home's folder, and one line that says so", async () => {
    says("gone");
    app();
    await openChat();
    await waitFor(() => expect(q("[data-resume-folder-gone]")).toHaveTextContent(en["resume.folder_gone"]));
    expect(chipOfCopy()).not.toHaveTextContent("shop");
  });

  it("asks for a fresh folder choice when the existing folder is outside home", async () => {
    vi.mocked(continueInfo).mockResolvedValue({ state: "yes", folder: "shop", chip: null, outsideHome: true });
    const it_ = app();
    it_.snapshot([], { recent_folders: ["~/other"] });
    await openChat();
    await refusedAndClosed(it_, "unknown");
    await waitFor(() => expect(q("[data-resume-folder-outside-home]")).toHaveTextContent(en["resume.folder_outside_home"]));
    expect(q("[data-resume-folder-gone]")).toBeNull();
    expect(chipOfCopy()).toHaveTextContent(en["ctx.choose_short"]);
    await userEvent.type(box()!, "go on{Enter}");
    expect(it_.creates()).toHaveLength(1); // Only the original Continue attempt, not a copy to an unchosen folder.
    await userEvent.click(chipOfCopy());
    await userEvent.click(screen.getByRole("radio", { name: /other/ }));
    expect(chipOfCopy()).toHaveTextContent("other");
    await userEvent.type(box()!, "{Enter}");
    expect(it_.creates()).toHaveLength(2);
    expect(it_.creates()[1]).toMatchObject({ folder: "~/other" });
    expect(it_.creates()[1]).not.toHaveProperty("folder_from_chat");
  });

  it("clears the earlier chip when the latest host check says not to prefill it", async () => {
    const it_ = app();
    it_.snapshot([], { recent_folders: ["~/other"] });
    await openChat();
    await press();
    vi.mocked(continueInfo).mockResolvedValue({ state: "gone", folder: "shop", chip: null });
    it_.result("denied");
    await waitFor(() => expect(chipOfCopy()).toHaveTextContent("other"));
    expect(q("[data-resume-folder-gone]")).toHaveTextContent(en["resume.folder_gone"]);
  });

  it("with no usable id file: nothing is preselected and nothing is said", async () => {
    says("no", null);
    app();
    await openChat();
    await waitFor(() => expect(box()).not.toBeNull());
    expect(q("[data-resume-folder-gone]")).toBeNull();
  });
});

describe("Remove while the chat is starting", () => {
  it("is off until the start is over", async () => {
    const it_ = app();
    await openChat();
    const remove = () => screen.getByRole("button", { name: en["closed.remove"] });
    await press();
    expect(remove()).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(remove());
    const request = it_.creates().at(-1)!.request as string;
    it_.result("accepted");
    it_.snapshot([{ task: first, request, phase: "starting" }]);
    expect(remove()).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(remove());
    expect(removeHistory).not.toHaveBeenCalled();
  });
});

describe("a refusal that arrives after the person left the chat's page", () => {
  it.each([["in_use", "in_use"], ["unknown", "gone"]] as const)("%s: said where they are, and still on the chat on return", async (reason, shown) => {
    const it_ = app();
    await openChat();
    await press();
    const request = it_.creates().at(-1)!.request as string;
    it_.result("accepted");
    it_.snapshot([{ task: first, request, phase: "starting" }]);
    await userEvent.click(screen.getByRole("button", { name: en["closed.back"] }));
    const before = document.activeElement;
    it_.snapshot([{ task: first, request, phase: "failed" }], { continue_failed: [{ task: first, reason }] });
    it_.finishRefusal(first, reason);
    await waitFor(() => expect(screen.getByText(en["resume.not_continued"])).not.toHaveClass("sr-only"));
    expect(screen.getByText(en["resume.not_continued"]).closest('[role="status"]')).not.toBeNull();
    expect(document.activeElement).toBe(before);
    await openChat();
    expect(screen.queryByText(en["resume.not_continued"])).toBeNull();
    await waitFor(() => expect(q(`[data-resume-notice="${shown}"]`)).not.toBeNull());
  });
});

describe("the connection drops after the start went out", () => {
  async function dropped() {
    const it_ = app();
    await openChat();
    await press();
    says("no", null); // the start this press made holds the chat
    const request = it_.creates().at(-1)!.request as string;
    act(() => it_.management.onclose?.());
    return { it_, request };
  }
  const reconnect = async (it_: App, list: object[]) => {
    await waitFor(() => expect(it_.sockets.get("ws://127.0.0.1:44125/manage")).not.toBe(it_.management));
    const next = it_.sockets.get("ws://127.0.0.1:44125/manage")!;
    act(() => { next.onopen?.(); next.frame({ type: "snapshot", tasks: list, sandbox_choice: true }); });
  };

  it("is not said to be open somewhere else, and the task that did start opens with the earlier messages", async () => {
    const { it_, request } = await dropped();
    expect(q("[data-resume-notice]")).toBeNull();
    expect(bar()).toHaveTextContent(en["resume.starting"]);
    await reconnect(it_, [{ task: first, request, phase: "ready" }]);
    await waitFor(() => expect(screen.getByRole("tab", { name: /^Task 7/ })).toHaveAttribute("aria-selected", "true"));
    expect(q(`#panel-${first}`)).toHaveTextContent("the code word is teal");
  });

  it("with no such task afterwards, says it did not start", async () => {
    const { it_ } = await dropped();
    says("yes");
    await reconnect(it_, []);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(en["home.not_started"]));
    expect(q("[data-resume-notice]")).toBeNull();
    expect(bar()).toHaveTextContent(en["resume.button"]);
  });
});

describe("Chinese wording", () => {
  it("calls it what the lines around it call it", () => {
    const wrong = Object.entries(zh).filter(([key, value]) => key.startsWith("resume.") && value.includes("对话"));
    expect(wrong).toEqual([]);
  });
});

const parts = () => vi.mocked(putHistory).mock.calls.map(([, , part]) => part);
const identified = (n: number, whole: boolean): PagePart => ({ whole, promptIds: puts()[n]!.messages.map((m) => m.role === "user" ? expect.stringMatching(/^[a-f0-9]{32}$/) : null) });
const texts = (n = 0) => puts()[n]!.messages.map((m) => m.text);
const OTHER = "2".padStart(32, "0");

/** The page was loaded again: the host lists a task this page never started, and its socket has only what comes now. */
async function reloaded(history: string) {
  const it_ = app();
  await waitFor(() => expect(rows().length).toBeGreaterThan(0));
  it_.snapshot([{ task: first, request: "00000000000000aa", phase: "ready" }]);
  await userEvent.click(q("[data-brand]"));
  await waitFor(() => expect(it_.socket(first)).toBeDefined());
  const socket = it_.socket(first);
  act(() => {
    socket.onopen?.();
    socket.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "m1", provider: "anthropic", skills: null, connectors: null, history_id: history });
  });
  await screen.findByRole("textbox", { name: "Message to chela" });
  return { it_, socket };
}
async function ask(socket: FixtureSocket, text: string) {
  await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), `${text}{Enter}`);
  const id = socket.sent.map((l) => JSON.parse(l) as { type: string; id?: number }).filter((c) => c.type === "managed_prompt").at(-1)!.id!;
  act(() => { socket.frame({ type: "managed_prompt_queued", id }); socket.frame({ type: "managed_prompt_state", id, state: "sent" }); socket.frame({ type: "turn_started" }); });
}

describe("what the page hands the host at close", () => {
  it.each(["not_sent", "unsure", "lost", "quit", "natural"] as const)("waits for a receipted prompt's close disposition (%s)", async (fate) => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "delivered", "reply");
    await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), "accepted only{Enter}");
    const prompts = socket.sent.map((line) => JSON.parse(line) as { type: string; id: number; prompt_id: string }).filter((frame) => frame.type === "managed_prompt");
    const last = prompts[1]!;
    act(() => socket.frame({ type: "managed_prompt_queued", id: last.id }));
    const request = it_.creates()[0]!.request;
    if (fate === "quit") {
      act(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
    } else if (fate !== "natural") {
      await userEvent.click(q('[data-task-action="close"]'));
      it_.result("accepted", "close", first);
      it_.snapshot([{ task: first, request, phase: "closing" }]);
      it_.snapshot([]); // The management socket can win the race with the task socket.
    }
    expect(puts()).toHaveLength(0);
    expect(socket.closed).toBe(false);
    const neverWritten = fate !== "unsure" && fate !== "lost";
    act(() => {
      if (fate !== "lost") {
        // Give it the earlier prompt's socket sequence to verify that the stable id takes precedence.
        socket.frame({ type: "managed_prompt_state", id: prompts[0]!.id, prompt_id: last.prompt_id, state: neverWritten ? "not_sent" : "unsure" });
        socket.frame(fate === "natural" ? { type: "agent_stopped", reason: "chela_ended" } : { type: "managed_prompt_tail" });
      }
      if (fate !== "natural") socket.onclose?.({ code: fate === "lost" ? 1006 : 4001 });
    });
    if (fate === "natural") {
      it_.snapshot([{ task: first, request, phase: "stopped" }]);
      await close(it_);
    }
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.messages).toEqual([
      { role: "user", text: "delivered", promptStatus: "queued" },
      { role: "assistant", text: "reply" },
      { role: "user", text: "accepted only", ...(neverWritten ? { promptStatus: "pending", incomplete: true } : { promptStatus: "unknown" }) },
    ]);
    expect(parts()[0]).toEqual({ whole: fate !== "lost", promptIds: [prompts[0]!.prompt_id, null, last.prompt_id],
      ...(fate === "unsure" && { unsurePromptIds: [last.prompt_id] }) });
  });
  it.each(["socket already gone", "no tail on Close", "no tail on Quit"] as const)("saves a receipted prompt without a disposition: %s", async (scenario) => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), "delivery unknown{Enter}");
    const prompt = socket.sent.map((line) => JSON.parse(line) as { type: string; id: number; prompt_id: string }).find((frame) => frame.type === "managed_prompt")!;
    act(() => socket.frame({ type: "managed_prompt_queued", id: prompt.id }));

    vi.useFakeTimers();
    try {
      if (scenario === "socket already gone") act(() => socket.onclose?.({ code: 1006 }));
      if (scenario === "no tail on Quit") {
        act(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
      } else {
        fireEvent.click(q('[data-task-action="close"]'));
        expect(it_.closes()).toHaveLength(1);
        it_.result("accepted", "close", first);
        it_.snapshot([]);
      }
      await act(async () => {});
      if (scenario !== "socket already gone") {
        expect(puts()).toHaveLength(0);
        await act(() => vi.advanceTimersByTimeAsync(TERMINAL_DRAIN_MS - 1));
        expect(puts()).toHaveLength(0);
        await act(() => vi.advanceTimersByTimeAsync(1));
        if (scenario === "no tail on Close") expect(socket.closed).toBe(true);
        else expect(quitReady).toHaveBeenCalledTimes(1);
      }
      expect(puts()).toHaveLength(1);
      expect(puts()[0]!.messages).toEqual([{ role: "user", text: "delivery unknown", promptStatus: "unknown" }]);
      expect(parts()[0]).toEqual({ whole: false, promptIds: [prompt.prompt_id] });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])("Quit waits for a sent prompt's running reply (tail: %s)", async (tail) => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await ask(socket, "written");

    vi.useFakeTimers();
    try {
      act(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
      await act(async () => {});
      expect(puts()).toHaveLength(0);
      await act(async () => {
        socket.frame({ type: "text", text: "last reply" });
        socket.frame({ type: "turn_ended", stop_reason: "done" });
      });
      expect(puts()).toHaveLength(0);
      if (tail) await act(async () => socket.frame({ type: "managed_prompt_tail" }));
      else await act(() => vi.advanceTimersByTimeAsync(TERMINAL_DRAIN_MS));
      expect(puts()).toHaveLength(1);
      expect(texts()).toEqual(["written", "last reply"]);
      expect(parts()[0]).toEqual(identified(0, tail));
      expect(quitReady).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["tail", "timeout", "quit", "agent_stopped"] as const)("keeps the reply after the task row is removed (%s)", async (end) => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await ask(socket, "written");

    vi.useFakeTimers();
    try {
      fireEvent.click(q('[data-task-action="close"]'));
      expect(it_.closes()).toHaveLength(1);
      it_.result("accepted", "close", first);
      it_.snapshot([]);
      expect(socket.closed).toBe(false);
      await act(async () => {
        socket.frame({ type: "text", text: "last reply" });
        socket.frame({ type: "turn_ended", stop_reason: "done" });
      });
      if (end === "quit") {
        act(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
        await act(async () => {});
      }
      expect(puts()).toHaveLength(0);
      expect(quitReady).not.toHaveBeenCalled();
      if (end === "timeout") {
        await act(() => vi.advanceTimersByTimeAsync(TERMINAL_DRAIN_MS - 1));
        expect(puts()).toHaveLength(0);
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(socket.closed).toBe(true);
      } else await act(async () => {
        if (end === "agent_stopped") socket.frame({ type: "agent_stopped", reason: "chela_ended" });
        else socket.frame({ type: "managed_prompt_tail" });
        socket.onclose?.({ code: 4001 });
      });
      expect(puts()).toHaveLength(1);
      expect(texts()).toEqual(["written", "last reply"]);
      expect(parts()[0]).toEqual(identified(0, end !== "timeout"));
      expect(quitReady).toHaveBeenCalledTimes(end === "quit" ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves the bridge's unsure ID even after the notice is dismissed", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    const prompts = () => socket.sent.map((line) => JSON.parse(line) as { type: string; id: number; prompt_id: string }).filter((frame) => frame.type === "managed_prompt");
    const box = screen.getByRole("textbox", { name: "Message to chela" });
    await userEvent.type(box, "unsure before restart{Enter}");
    const [firstPrompt] = prompts();
    const { id, prompt_id } = firstPrompt!;
    act(() => {
      socket.frame({ type: "managed_prompt_queued", id });
      socket.frame({ type: "managed_prompt_state", id, prompt_id, state: "sent" });
      // A Safety replacement can retire the child before it confirms the turn started.
      socket.frame({ type: "managed_prompt_state", id, prompt_id, state: "unsure" });
    });
    await userEvent.click(screen.getByRole("button", { name: en["notsent.dismiss_label"] }));
    expect(q("[data-given-back]")).toBeNull();
    await userEvent.type(box, "later prompt{Enter}");
    expect(prompts()).toHaveLength(2);
    const later = prompts()[1]!;
    act(() => socket.frame({ type: "managed_prompt_queued", id: later.id }));
    await userEvent.click(q('[data-task-action="close"]'));
    it_.result("accepted", "close", first);
    it_.snapshot([]);
    await act(async () => socket.onclose?.({ code: 1006 }));
    expect(puts()).toHaveLength(1);
    expect(puts()[0]!.messages).toEqual([{ role: "user", text: "later prompt", promptStatus: "unknown" }]);
    expect(parts()[0]).toEqual({ whole: false, promptIds: [later.prompt_id], unsurePromptIds: [prompt_id] });
  });

  it("does not send from Home or a task that becomes ready during Quit", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    const request = it_.creates()[0]!.request;
    await ask(socket, "running");
    await userEvent.click(within(screen.getByRole("navigation")).getByRole("button", { name: "New task" }));
    it_.snapshot([{ task: first, request, phase: "ready" }], { recent_folders: ["~/shop"] });
    await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), "first draft{Enter}");
    expect(it_.creates()).toHaveLength(2);
    const late = it_.creates()[1]!.request;
    it_.result("accepted");
    const running = { task: first, request, phase: "ready" };
    it_.snapshot([running, { task: second, request: late, phase: "starting" }]);

    vi.useFakeTimers();
    try {
      act(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
      it_.snapshot([running, { task: second, request: late, phase: "ready" }]);
      const newSocket = it_.socket(second);
      act(() => {
        newSocket.onopen?.();
        newSocket.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "m1", provider: "anthropic", skills: null, connectors: null, history_id: OTHER });
      });
      const lateBox = screen.getByRole("textbox", { name: "Message to chela" });
      fireEvent.change(lateBox, { target: { value: "late draft" } });
      const send = screen.getByRole("button", { name: en["chat.send"] });
      expect(send).toBeEnabled();
      await act(async () => { send.click(); });
      // The refused draft goes back into the box on a zero timer.
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(newSocket.sent.map((line) => JSON.parse(line).type)).not.toContain("managed_prompt");
      expect(lateBox).toHaveValue("late draft");
      expect(puts()).toHaveLength(0);
      expect(quitReady).not.toHaveBeenCalled();
      await act(async () => {
        socket.frame({ type: "managed_prompt_tail" });
        socket.onclose?.({ code: 4001 });
      });
      expect(puts().find((entry) => entry.id === OTHER)?.messages).toEqual([
        { role: "user", text: "first draft", incomplete: true, promptStatus: "pending" },
      ]);
      expect(quitReady).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    await userEvent.click(within(screen.getByRole("navigation")).getByRole("button", { name: "New task" }));
    // With one slot again, Home could start a task if the page-wide fence were missing.
    it_.snapshot([running]);
    const homeBox = screen.getByRole("textbox", { name: "Message to chela" });
    await userEvent.type(homeBox, "home draft{Enter}");
    expect(it_.creates()).toHaveLength(2);
    expect(homeBox).toHaveValue("home draft");
  });

  it.each([[H, "held"], [H, "pending"], [OTHER, "held"], [OTHER, "pending"]] as const)("close after a drop preserves prompt identity (%s, %s)", async (history, fate) => {
    const { it_, socket } = await reloaded(history);
    await say(socket, "delivered", "reply");
    await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), "not delivered{Enter}");
    const prompts = socket.sent.map((line) => JSON.parse(line) as { type: string; id: number; prompt_id?: string }).filter((frame) => frame.type === "managed_prompt");
    if (fate === "held") act(() => socket.frame({ type: "managed_prompt_state", id: prompts[1]!.id, state: "held" }));
    act(() => socket.onclose?.({ code: 1006 }));
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(texts()).toEqual(["delivered", "reply", "not delivered"]);
    expect(prompts[0]!.prompt_id).toMatch(/^[0-9a-f]{32}$/);
    expect(prompts[1]!.prompt_id).toMatch(/^[0-9a-f]{32}$/);
    expect(parts()[0]).toEqual({ whole: false, promptIds: [prompts[0]!.prompt_id, null, prompts[1]!.prompt_id] });
  });

  it("passes the ids and never-written marks of waiting messages to the host at close", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await ask(socket, "Working now");
    await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), "Waiting one{Enter}Waiting two{Enter}");
    await userEvent.click(q('[data-task-action="close"]'));
    const dialog = screen.getByRole("dialog", { name: en["queue.close_title"] });
    await userEvent.click(within(dialog).getByRole("button", { name: en["queue.close_confirm"] }));
    it_.result("accepted", "close", first);
    it_.snapshot([]);
    await act(async () => {
      socket.frame({ type: "managed_prompt_tail" });
      socket.onclose?.({ code: 4001 });
    });

    expect(puts()).toHaveLength(1);
    const prompts = socket.sent.map((line) => JSON.parse(line) as { type: string; prompt_id: string }).filter((command) => command.type === "managed_prompt");
    expect(prompts).toHaveLength(1);
    expect(puts()[0]!.messages.slice(-2)).toEqual([
      { role: "user", text: "Waiting one", incomplete: true, promptStatus: "pending" },
      { role: "user", text: "Waiting two", incomplete: true, promptStatus: "pending" },
    ]);
    const part = parts()[0]!;
    expect(part).toEqual(identified(0, true));
    expect(part.promptIds[0]).toBe(prompts[0]!.prompt_id);
    const ids = part.promptIds.filter((id) => id !== null);
    expect(new Set(ids).size).toBe(3);
  });

  it("a fresh page does not reuse the first prompt identity", async () => {
    const promptId = async () => {
      const { socket } = await reloaded(OTHER);
      await say(socket, "same", "reply");
      return socket.sent.map((line) => JSON.parse(line) as { type: string; prompt_id?: string }).find((frame) => frame.type === "managed_prompt")?.prompt_id;
    };
    const before = await promptId();
    cleanup();
    const after = await promptId();
    expect(before).toMatch(/^[0-9a-f]{32}$/);
    expect(after).toMatch(/^[0-9a-f]{32}$/);
    expect(after).not.toBe(before);
  });

  it("an ordinary journal with nothing said after reload is saved and listed immediately, then Clear removes it", async () => {
    const { it_ } = await reloaded(OTHER);
    vi.mocked(putHistory).mockResolvedValue({ outcome: "saved", entry: summaryOf(chat({ id: OTHER, name: "journal chat" })) });
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(texts()).toEqual([]);
    expect(parts()[0]).toEqual({ whole: false, promptIds: [] });
    const recent = within(screen.getByRole("navigation"));
    expect(await recent.findByText("journal chat", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    await userEvent.click(screen.getByRole("tab", { name: "Chat history" }));
    await userEvent.click(screen.getByRole("button", { name: en["settings.history_clear"] }));
    await userEvent.click(screen.getByRole("button", { name: en["settings.history_clear_yes"] }));
    await waitFor(() => expect(clearHistory).toHaveBeenCalled());
    await userEvent.click(q('[data-rail="home"]'));
    expect(rows()).toHaveLength(0);
  });
  it.each([["a carried-on chat", H], ["an ordinary chat", OTHER]] as const)("R4 %s, page loaded again: says it has not seen it all, and sends only what came since", async (_, id) => {
    const { it_, socket } = await reloaded(id);
      await say(socket, "after the reload", "yes");
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(texts()).toEqual(["after the reload", "yes"]);
    expect(parts()[0]).toEqual(identified(0, false));
    expect(puts()[0]!.closedAt).toBeGreaterThan(Date.now() - 30_000);
  });

  it("R4: loaded again with nothing said since, the host is still asked to write what it has", async () => {
    const { it_ } = await reloaded(H);
      await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(texts()).toEqual([]);
    expect(parts()[0]).toEqual({ whole: false, promptIds: [] });
    // There may be new words the page never saw, so this close dates the chat.
    expect(puts()[0]!.closedAt).toBeGreaterThan(Date.now() - 30_000);
  });

  it("seen from the start: only the new part is sent, never the kept part to match", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "what is it?", "teal");
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(texts()).toEqual(["what is it?", "teal"]);
    expect(parts()[0]).toEqual(identified(0, true));
  });

  it("new words equal to the kept ones are sent all the same", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "the code word is teal", "Noted.");
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(texts()).toEqual(["the code word is teal", "Noted."]);
  });

  it("a dropped connection: the page no longer says it has seen it all", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "one", "1");
    act(() => socket.onclose?.({ code: 1006 }));
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(parts()[0]).toMatchObject({ whole: false });
  });

  it("a task whose socket the page took down and put back: not seen it all", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "one", "1");
    const request = it_.creates().at(-1)!.request as string;
    it_.snapshot([{ task: first, request, phase: "starting" }]);
    it_.snapshot([{ task: first, request, phase: "ready" }]);
    await waitFor(() => expect(it_.socket(first)).not.toBe(socket));
    act(() => { it_.socket(first).onopen?.(); });
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(parts()[0]).toMatchObject({ whole: false });
  });

  it("closed with nothing new said: the kept chat keeps its date", async () => {
    const at = Date.now() - 3_600_000;
    host([chat({ closedAt: at })]);
    const it_ = app();
    await openChat();
    await carryOn(it_);
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.closedAt).toBe(at);
    expect(texts()).toEqual([]);
    await home();
    expect(rows()).toHaveLength(1);
  });

  it("lost events: the page no longer says it has seen it all", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "one", "1");
    act(() => { socket.frame({ type: "error", code: "events_lost" }); });
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(parts()[0]).toMatchObject({ whole: false });
  });

  it("identifies both sent prompts and prompts still waiting in the page queue", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await ask(socket, "one");
    await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), "two{Enter}");
    await userEvent.click(q('[data-task-action="close"]'));
    // Something still waits, so closing asks first.
    await userEvent.click(within(screen.getByRole("dialog", { name: en["queue.close_title"] })).getByRole("button", { name: en["queue.close_confirm"] }));
    it_.result("accepted", "close", first);
    it_.snapshot([]);
    await act(async () => {
      socket.frame({ type: "managed_prompt_tail" });
      socket.onclose?.({ code: 4001 });
    });
    expect(puts()).toHaveLength(1);
    const at = texts().indexOf("two");
    expect(at).toBeGreaterThan(0);
    expect(parts()[0]).toEqual(identified(0, true));
  });

  it("a chat saved apart is saved: no mark, and the kept chat stays listed once", async () => {
    vi.mocked(putHistory).mockResolvedValue("saved_apart");
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "more", "ok");
    await close(it_);
    await home();
    expect(rows()).toHaveLength(1);
    expect(screen.queryByText(en["closed.unsaved"])).toBeNull();
    // The row is not read back from the kept chat, which does not have these words.
    await userEvent.click(rows()[0]!);
    const transcript = within(q("[data-closed-scroll]"));
    expect(await transcript.findByText("more")).toBeVisible();
    expect(transcript.getByText("the code word is teal")).toBeVisible();
  });

  it("a chat that is missing its newest part says so, in its own words", async () => {
    vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [{ ...summaryOf(chat()), cut: true }], restored: [] });
    app();
    await openChat();
    expect(q("[data-closed-cut]")).toHaveTextContent(en["closed.cut"]);
    expect(screen.queryByText(en["closed.imported_truncated"])).toBeNull();
  });
});

describe("a start refused after the person left", () => {
  it.each(["folder_missing", "invalid"])("%s: said where they are", async (outcome) => {
    const it_ = app();
    await openChat();
    await press();
    await userEvent.click(screen.getByRole("button", { name: en["closed.back"] }));
    it_.management.manual = true;
    act(() => it_.management.frame({ type: "rejected", reason: outcome }));
    await waitFor(() => expect(screen.getByText(en["resume.not_continued"])).toBeInTheDocument());
  });

  it("the line goes when Clear chat history removes its row", async () => {
    const it_ = app();
    await openChat();
    await press();
    await userEvent.click(screen.getByRole("button", { name: en["closed.back"] }));
    it_.management.manual = true;
    act(() => it_.management.frame({ type: "rejected", reason: "invalid" }));
    await waitFor(() => expect(screen.getByText(en["resume.not_continued"])).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    await userEvent.click(screen.getByRole("tab", { name: "Chat history" }));
    await userEvent.click(screen.getByRole("button", { name: en["settings.history_clear"] }));
    await userEvent.click(screen.getByRole("button", { name: en["settings.history_clear_yes"] }));
    await waitFor(() => expect(clearHistory).toHaveBeenCalled());
    await userEvent.click(q('[data-rail="home"]'));
    await waitFor(() => expect(screen.queryByText(en["resume.not_continued"])).toBeNull());
  });
});
