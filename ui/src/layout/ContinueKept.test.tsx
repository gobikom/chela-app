// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearHistory, continueInfo, dismissRestored, getHistory, labelHistory, listHistory, putHistory, quitReady, removeHistory, type ContinueInfo, type HistoryEntry, type StoredChat, type StoredSummary } from "../bridge/chat-history";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import zh from "../i18n/zh-Hans.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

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
  const snapshot = (list: object[], extra: object = {}) => act(() => management.frame({ type: "snapshot", tasks: list, sandbox_choice: true, ...extra }));
  snapshot(tasks);
  const creates = () => management.sent.map((l) => JSON.parse(l) as Record<string, unknown>).filter((c) => c.type === "create");
  const closes = () => management.sent.map((l) => JSON.parse(l) as Record<string, unknown>).filter((c) => c.type === "close");
  const result = (disposition: string, operation = "create", id = creates().at(-1)!.request as string) => act(() => management.frame({ type: "result", operation, id, disposition }));
  const socket = (task = first) => sockets.get(`ws://127.0.0.1:44125/task/${task}/ws`)!;
  return { management, sockets, snapshot, creates, closes, result, socket };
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
  act(() => { socket.frame({ type: "managed_prompt_queued", id }); });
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
    await waitFor(() => expect(screen.getByRole("tab", { name: /^Task 1/ })).toHaveAttribute("aria-selected", "true"));
    const panel = q(`#panel-${first}`);
    expect(within(panel).getByText("the code word is teal")).toBeInTheDocument();
    expect(within(panel).getByText("Noted.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message to chela" })).toHaveFocus());
    // Nothing of the old chat is sent again: chela has it.
    expect(socket.sent.some((l) => l.includes("managed_prompt"))).toBe(false);
    await userEvent.click(q('[data-rail="home"]'));
    expect(rows()).toHaveLength(0);
  });

  it("closes into one row, under the same id, holding old and new messages; and can be carried on again", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await say(socket, "what is it?", "teal");
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]!.id).toBe(H);
    expect(texts()).toEqual(["what is it?", "teal"]);
    await home();
    expect(rows()).toHaveLength(1);
    // Carried on again from that row.
    await openChat();
    const again = await carryOn(it_, second);
    await say(again, "and now?", "still teal");
    await close(it_, second);
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(texts(1)).toEqual(["and now?", "still teal"]);
    expect(parts()[1]).toEqual({ kept: true, whole: true, unsent: [] });
    await home();
    expect(rows()).toHaveLength(1);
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
    expect(await screen.findByText("the code word is teal")).toBeVisible();
    expect(screen.getByText("more")).toBeVisible();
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
    expect(await screen.findByText("the code word is teal")).toBeVisible();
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
    await userEvent.click(screen.getByRole("tab", { name: /^Task 1/ }));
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
    await waitFor(() => expect(it_.closes()).toEqual([{ type: "close", task: first }]));
    it_.result("accepted", "close", first);
    it_.snapshot([], { failed: first, continue_failed: [{ task: first, reason: "unknown" }] });
    await waitFor(() => expect(q('[data-resume-notice="gone"]')).not.toBeNull());
    expect(q("[data-continue]")).not.toBeNull();
    expect(screen.queryByText(en["tabs.phase.failed"])).toBeNull();
    expect(putHistory).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(0);
  });

  it("open somewhere else: Try again presses again, Start a copy instead brings the box", async () => {
    const it_ = app();
    await openChat();
    await refuse(it_, "in_use");
    await waitFor(() => expect(it_.closes()).toHaveLength(1));
    it_.result("accepted", "close", first);
    it_.snapshot([], { continue_failed: [{ task: first, reason: "in_use" }] });
    await waitFor(() => expect(q('[data-resume-notice="in_use"]')).toHaveTextContent(en["resume.busy_title"]));
    expect(q("[data-continue]")).toBeNull();
    await userEvent.click(q("[data-resume-retry]"));
    expect(it_.creates()).toHaveLength(2);
    // The same refusal still listed is not read as this press's answer.
    it_.result("accepted");
    const request = it_.creates()[1]!.request as string;
    it_.snapshot([{ task: second, request, phase: "failed" }], { continue_failed: [{ task: first, reason: "in_use" }, { task: second, reason: "in_use" }] });
    await waitFor(() => expect(it_.closes()).toHaveLength(2));
    it_.result("accepted", "close", second);
    it_.snapshot([]);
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
    await waitFor(() => expect(screen.getByRole("tab", { name: /^Task 1/ })).toHaveAttribute("aria-selected", "true"));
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
/** Press, the host takes it, chela refuses, the app closes the failed task. */
async function refusedAndClosed(it_: App, reason: "unknown" | "in_use", meanwhile = () => {}) {
  await press();
  const request = it_.creates().at(-1)!.request as string;
  it_.result("accepted");
  it_.snapshot([{ task: first, request, phase: "starting" }]);
  meanwhile();
  it_.snapshot([{ task: first, request, phase: "failed" }], { failed: first, continue_failed: [{ task: first, reason }] });
  await waitFor(() => expect(it_.closes()).toHaveLength(1));
  it_.result("accepted", "close", first);
  it_.snapshot([], { continue_failed: [{ task: first, reason }] });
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
    await waitFor(() => expect(it_.closes()).toHaveLength(1));
    it_.result("accepted", "close", first);
    it_.snapshot([], { continue_failed: [{ task: first, reason }] });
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
    await waitFor(() => expect(screen.getByRole("tab", { name: /^Task 1/ })).toHaveAttribute("aria-selected", "true"));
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

const parts = () => vi.mocked(putHistory).mock.calls.map((call) => (call as unknown[])[2] as { kept: boolean; whole: boolean; unsent: number[] } | undefined);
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
  act(() => { socket.frame({ type: "managed_prompt_queued", id }); socket.frame({ type: "turn_started" }); });
}

describe("what the page hands the host at close", () => {
  it.each([["a carried-on chat", H, true], ["an ordinary chat", OTHER, false]] as const)("R4 %s, page loaded again: says it has not seen it all, and sends only what came since", async (_, id, kept) => {
    const { it_, socket } = await reloaded(id);
      await say(socket, "after the reload", "yes");
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(texts()).toEqual(["after the reload", "yes"]);
    expect(parts()[0]).toEqual({ kept, whole: false, unsent: [] });
    expect(puts()[0]!.closedAt).toBeGreaterThan(Date.now() - 30_000);
  });

  it("R4: loaded again with nothing said since, the host is still asked to write what it has", async () => {
    const { it_ } = await reloaded(H);
      await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(texts()).toEqual([]);
    expect(parts()[0]).toEqual({ kept: true, whole: false, unsent: [] });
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
    expect(parts()[0]).toEqual({ kept: true, whole: true, unsent: [] });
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
    expect(parts()[0]).toMatchObject({ kept: true, whole: false });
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
    expect(parts()[0]).toMatchObject({ kept: true, whole: false });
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
    expect(parts()[0]).toMatchObject({ kept: true, whole: false });
  });

  it("says which messages chela never got, by their place", async () => {
    const it_ = app();
    await openChat();
    const socket = await carryOn(it_);
    await ask(socket, "one");
    await userEvent.type(screen.getByRole("textbox", { name: "Message to chela" }), "two{Enter}");
    await close(it_);
    await waitFor(() => expect(puts()).toHaveLength(1));
    const at = texts().indexOf("two");
    expect(at).toBeGreaterThan(0);
    expect(parts()[0]!.unsent).toEqual([at]);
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
    expect(await screen.findByText("more")).toBeVisible();
    expect(screen.getByText("the code word is teal")).toBeVisible();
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
