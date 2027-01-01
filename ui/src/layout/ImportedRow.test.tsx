// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
// An imported chat keeps its title and the folder it was started in: its row, its page, the history entry, and Continue's default folder.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { importChat } from "../bridge/desktop";
import { continueFolder, importSources } from "../bridge/chat-sources";
import { getHistory, listHistory, putHistory, type StoredSummary } from "../bridge/chat-history";
import i18n from "../i18n";
import en from "../i18n/en.json";
import ja from "../i18n/ja.json";
import th from "../i18n/th.json";
import zh from "../i18n/zh-Hans.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

vi.mock("../bridge/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/desktop")>()),
  importChat: vi.fn(),
  canRereadChat: vi.fn(() => false),
  desktopInvoke: vi.fn(() => undefined),
}));
vi.mock("../bridge/chat-sources", async (importOriginal) => ({ ...(await importOriginal<typeof import("../bridge/chat-sources")>()), importSources: vi.fn(), continueFolder: vi.fn(async () => null) }));
vi.mock("../bridge/chat-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/chat-history")>()),
  listHistory: vi.fn(), getHistory: vi.fn(), putHistory: vi.fn(),
}));

const jl = (...records: unknown[]) => records.map((r) => JSON.stringify(r)).join("\n");
const turn = (role: string, text: string, extra: object = {}) => ({ type: role, message: { role, content: [{ type: "text", text }] }, ...extra });
const hex = (n: number) => n.toString(16).padStart(32, "0");

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.mocked(listHistory).mockResolvedValue(null);
  vi.mocked(continueFolder).mockResolvedValue(null);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function setup() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const snapshot = (tasks: object[]) => act(() => management.frame({ type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/shop"] }));
  snapshot([]);
  return { management, snapshot, user: userEvent.setup() };
}
const creates = (m: FixtureSocket) => m.sent.filter((l) => l.includes('"create"')).map((l) => JSON.parse(l) as { request: string; folder: string });
const rows = () => Array.from(document.querySelectorAll<HTMLElement>("[data-closed-task]"));
const chip = () => document.querySelector('[data-continue] [data-chip="folder"]') as HTMLElement;
const box = () => screen.getByRole("textbox", { name: "Message to chela" });

async function pickFile(user: ReturnType<typeof userEvent.setup>, text: string) {
  vi.mocked(importChat).mockResolvedValue({ outcome: "picked", text });
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  await user.click(await screen.findByRole("tab", { name: en["settings.tab.history"] }));
  await user.click(await screen.findByRole("button", { name: en["settings.history.import_file"] }));
  await waitFor(() => expect(document.querySelector("[data-closed-view] h1")).not.toBeNull());
}
async function backToRow(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: en["closed.back"] }));
  return rows();
}

it("an imported file's row shows its title and folder like a closed task, with its source in a chip", async () => {
  const { user } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page\nand the footer", { cwd: "/Users/a/Downloads" }), turn("assistant", "Done")));
  // The page (#522): the chat's title is the heading; the source and the folder are under it.
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Fix the login page");
  const detail = document.querySelector("[data-closed-detail]") as HTMLElement;
  expect(detail).toHaveTextContent(`${en["closed.imported_claude_code"]} · Downloads`);
  expect(detail).not.toHaveTextContent("Fix the login page");
  const [row] = await backToRow(user);
  expect(row).toHaveTextContent("Fix the login page · Downloads");
  expect(row!.querySelector("[data-task-name]")).toHaveTextContent("Fix the login page");
  expect(row!.querySelector("[data-folder]")).toHaveTextContent("Downloads");
  expect(row!.querySelector("[data-closed-source]")).toHaveTextContent(en["chat.claude_code"]);
  expect(row).not.toHaveTextContent(en["closed.imported_claude_code"]);
  // The whole path is never drawn, only the folder's name.
  expect(document.body).not.toHaveTextContent("/Users/a");
  // Recent keeps the title separate and shows the source and folder beneath it.
  const recent = document.querySelector<HTMLElement>(`[data-recent-item="${row!.dataset.closedTask}"]`)!;
  expect(recent).toHaveAttribute("title", "Fix the login page");
  expect(recent).toHaveAccessibleName(/^Fix the login page Claude Code · \u2068Downloads\u2069 · .+, closed$/);
});

it("a chat with no title and no folder keeps the fixed label and no chip (an older row looks as it did)", async () => {
  const { user } = setup();
  await pickFile(user, jl(turn("assistant", "Hello from the assistant")));
  const [row] = await backToRow(user);
  expect(row).toHaveTextContent(en["closed.imported_claude_code"]);
  expect(row!.querySelector("[data-closed-source]")).toBeNull();
  expect(row!.querySelector("[data-task-name]")).toBeNull();
  expect(document.querySelector("[data-closed-detail]")).toBeNull();
});

it("invisible characters are dropped from a title when it is derived", async () => {
  const { user } = setup();
  await pickFile(user, jl(turn("user", "a\u200Bb\u202Ec", { cwd: "/Users/a/shop" }), turn("assistant", "ok")));
  const [row] = await backToRow(user);
  expect(row).toHaveTextContent("abc · shop");
});

it("a title with emoji, a joiner family or Thai marks is drawn as it is, and a bidi control is not", async () => {
  const family = "👨\u200D👩\u200D👧\u200D👦";
  const entry = (n: number, name: string): StoredSummary => ({ version: 1 as const, id: hex(n), source: "imported-claude-code", number: 0, name, folder: null, closedAt: Date.now() - n, truncated: false, tooLong: false, messageCount: 1 });
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [entry(1, "Review ✈\uFE0F bookings"), entry(2, `Trip ${family} 🇹🇭`), entry(3, "ก็ต่ำน้ำที่"), entry(4, "bad\u202Etitle")] });
  setup();
  await waitFor(() => expect(rows()).toHaveLength(4));
  expect(rows()[0]!.querySelector("[data-task-name]")!.textContent).toBe("Review ✈\uFE0F bookings");
  expect(rows()[1]!.querySelector("[data-task-name]")!.textContent).toBe(`Trip ${family} 🇹🇭`);
  expect(rows()[2]!.querySelector("[data-task-name]")!.textContent).toBe("ก็ต่ำน้ำที่");
  expect(rows()[3]).toHaveTextContent(en["closed.imported_claude_code"]);
});

it("a stored title or folder that cannot be drawn safely falls back to the fixed label", async () => {
  const entry = (n: number, name: string | null, folder: string | null): StoredSummary => ({ version: 1 as const, id: hex(n), source: "imported-codex" as const, number: 0, name, folder, closedAt: Date.now() - n, truncated: false, tooLong: false, messageCount: 1 });
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [entry(1, "a\u202Eb", "/Users/a/shop\u202E"), entry(2, "Fine title", "/Users/a/ok")] });
  setup();
  await waitFor(() => expect(rows()).toHaveLength(2));
  // Newest first: entry 1 (unsafe) then entry 2.
  expect(rows()[0]).toHaveTextContent(en["closed.imported_codex"]);
  expect(rows()[0]!.querySelector("[data-folder]")).toBeNull();
  expect(rows()[1]).toHaveTextContent("Fine title · ok");
});

/** The host's check of a stored folder: an ordinary one comes back in display form, anything else as null. */
const hostPrefills = (answers: Record<string, string | null>) => vi.mocked(continueFolder).mockImplementation(async (folder) => answers[folder] ?? null);

it("Continue starts in the folder the host says is ordinary, shows where it is, and offers it in the folder list", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  // The host was asked about the stored path, and the chip's label and tooltip name the place, not just the last part.
  expect(continueFolder).toHaveBeenCalledWith("/Users/a/Work/shop");
  expect(chip()).toHaveAccessibleName(/~\/Work\/shop/);
  await user.click(chip());
  expect(await screen.findByRole("radio", { name: "~/Work/shop" })).toBeChecked();
  await user.keyboard("{Escape}");
  await user.type(box(), "Next{Enter}");
  expect(creates(management)).toHaveLength(1);
  expect(creates(management)[0]!.folder).toBe("~/Work/shop");
});

it("a folder the host does not call ordinary (a link, a dot folder, outside home, home itself, gone) is not prefilled: Home's folder, as today", async () => {
  hostPrefills({});
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/.ssh" }), turn("assistant", "Done")));
  await waitFor(() => expect(continueFolder).toHaveBeenCalledWith("/Users/a/.ssh"));
  expect(chip()).toHaveTextContent("shop");
  await user.type(box(), "Next{Enter}");
  expect(creates(management)[0]!.folder).toBe("~/shop");
});

it("the heading is the whole title as its text, cut visually at two lines (M2); the sub-line keeps the source whole, cuts only the folder and offers both whole as a tooltip (#522)", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user } = setup();
  const long = "Fix the login page ".repeat(20).trim();
  await pickFile(user, jl(turn("user", long, { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  const heading = screen.getByRole("heading", { level: 1 });
  expect(heading.textContent!.length).toBeGreaterThan(70);
  // QA7 M2: two lines at most on screen, but nothing is removed from the page: the whole title is the heading's text and its tooltip.
  expect(heading.className).toContain("line-clamp-2");
  const whole = heading.textContent!;
  expect(heading).toHaveAccessibleName(whole);
  expect(heading).toHaveAttribute("title", whole);
  const detail = document.querySelector("[data-closed-detail]")!;
  expect(detail.querySelector("[data-folder]")!.textContent).toBe("shop");
  expect(detail.querySelector("[data-folder]")!.className).toMatch(/truncate/);
  expect(detail.querySelector("[data-closed-source-line]")!.className).toMatch(/shrink-0/);
  expect(detail.getAttribute("title")).toBe(`${en["closed.imported_claude_code"]} · shop`);
});

it("a chat with a folder but no safe title keeps the source as its heading and the folder alone under it (#522)", async () => {
  const { user } = setup();
  await pickFile(user, jl(turn("assistant", "Hello", { cwd: "/Users/a/Work/shop" })));
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(en["closed.imported_claude_code"]);
  const detail = document.querySelector("[data-closed-detail]")!;
  expect(detail).toHaveTextContent(/^shop$/);
  expect(detail.querySelector("[data-closed-source-line]")).toBeNull();
});

const sentCreates = (m: FixtureSocket) => m.sent.filter((l) => l.includes('"create"')).map((l) => JSON.parse(l) as Record<string, unknown>);
const refuse = (m: FixtureSocket, reason: string) => act(() => m.frame({ type: "rejected", reason }));
const line = () => document.getElementById("continue-error")!;

it("Send with the untouched prefill says so in the create; the page asks the host nothing at Send", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.type(box(), "Next{Enter}");
  await waitFor(() => expect(creates(management)).toHaveLength(1));
  expect(sentCreates(management)[0]).toMatchObject({ folder: "~/Work/shop", folder_from_chat: true });
  // Asked once, when the chat was opened (that is what filled the chip).
  expect(continueFolder).toHaveBeenCalledTimes(1);
});

it("a folder the person picked, a chat with no folder and Home's own Send do not carry the flag", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.click(chip());
  await user.click(await screen.findByRole("radio", { name: "~/shop" }));
  await user.type(box(), "Next{Enter}");
  await waitFor(() => expect(creates(management)).toHaveLength(1));
  expect(sentCreates(management)[0]).toMatchObject({ folder: "~/shop" });
  expect(sentCreates(management)[0]).not.toHaveProperty("folder_from_chat");
});

it("when the bridge refuses the prefill as not ordinary: an alert next to the box, the draft and the chip stay, nothing else is created; Send again asks again and works once it recovers", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.type(box(), "Next{Enter}");
  await waitFor(() => expect(creates(management)).toHaveLength(1));
  refuse(management, "folder_not_ordinary");
  await waitFor(() => expect(line()).toHaveTextContent(en["folder.error.continue_refused"]));
  expect(line()).toHaveAttribute("role", "alert");
  expect(box()).toHaveValue("Next");
  // The chip is not switched for the person.
  expect(chip()).toHaveAttribute("title", "~/Work/shop");
  // No client-side memory: the next Send goes to the bridge again, with the same folder and the flag.
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(creates(management)).toHaveLength(2));
  expect(sentCreates(management)[1]).toMatchObject({ folder: "~/Work/shop", folder_from_chat: true });
  act(() => management.frame({ type: "accepted" }));
});

it("the refusal alert goes away when a folder is picked, and with Back (reopening the chat shows none)", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.type(box(), "Next{Enter}");
  await waitFor(() => expect(creates(management)).toHaveLength(1));
  refuse(management, "folder_not_ordinary");
  await waitFor(() => expect(line()).toHaveTextContent(en["folder.error.continue_refused"]));
  await user.click(chip());
  await user.click(await screen.findByRole("radio", { name: "~/shop" }));
  expect(line()).not.toHaveTextContent(en["folder.error.continue_refused"]);
  // Again: refuse, then Back and reopen.
  await user.type(box(), "{Enter}");
  await waitFor(() => expect(creates(management)).toHaveLength(2));
  refuse(management, "folder_not_ordinary");
  await waitFor(() => expect(line()).toHaveTextContent(en["folder.error.continue_refused"]));
  await user.click(screen.getByRole("button", { name: en["closed.back"] }));
  await user.click(rows()[0]!);
  await waitFor(() => expect(document.querySelector("[data-closed-view] h1")).not.toBeNull());
  expect(line()).not.toHaveTextContent(en["folder.error.continue_refused"]);
});

it("a refusal that arrives after the person moved to another chat is dropped: nothing shows on that chat and it is not left sending", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop", "/Users/a/Work/other": "~/Work/other" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.type(box(), "Next{Enter}");
  await waitFor(() => expect(creates(management)).toHaveLength(1));
  // The reply is still out: open another chat.
  await backToRow(user);
  await pickFile(user, jl(turn("user", "Tidy the invoices", { cwd: "/Users/a/Work/other" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/other"));
  refuse(management, "folder_not_ordinary");
  // Let the page handle the frame, then look: nothing is said on chat B.
  await act(async () => { await Promise.resolve(); });
  expect(line()).not.toHaveTextContent(en["folder.error.continue_refused"]);
  expect(screen.queryByRole("alert")).toBeNull();
  // And chat B can send: the refusal did not leave it stuck as "sending".
  await user.type(box(), "Go{Enter}");
  await waitFor(() => expect(creates(management)).toHaveLength(2));
});

it("pressing Send twice starts one task", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.type(box(), "Next");
  const send = screen.getByRole("button", { name: "Send" });
  await user.click(send);
  await user.click(send);
  await user.keyboard("{Enter}");
  expect(creates(management)).toHaveLength(1);
});

it("a folder name with a backslash is shown whole on macOS (only / separates)", async () => {
  const entry: StoredSummary = { version: 1 as const, id: hex(1), source: "imported-codex", number: 0, name: "Fine title", folder: "/Users/a/we\\ird", closedAt: Date.now(), truncated: false, tooLong: false, messageCount: 1 };
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [entry] });
  setup();
  await waitFor(() => expect(rows()).toHaveLength(1));
  expect(rows()[0]!.querySelector("[data-folder]")!.textContent).toBe("we\\ird");
});

it("on the web (no host to check it) a stored folder is never prefilled", async () => {
  // The bridge function answers null without a desktop; the page asks once and keeps Home's folder.
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  expect(chip()).toHaveTextContent("shop");
  await user.type(box(), "Next{Enter}");
  expect(creates(management)[0]!.folder).toBe("~/shop");
});

it("a chat with no folder continues in Home's folder, as before, and the host is not asked", async () => {
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page"), turn("assistant", "Done")));
  expect(chip()).toHaveTextContent("shop");
  await user.type(box(), "Next{Enter}");
  expect(creates(management)[0]!.folder).toBe("~/shop");
  expect(continueFolder).not.toHaveBeenCalled();
});

it("a folder the person picks on the chat's page wins over the chat's own", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.click(chip());
  await user.click(await screen.findByRole("radio", { name: "~/shop" }));
  expect(chip()).toHaveAttribute("title", "~/shop");
  await user.type(box(), "Next{Enter}");
  expect(creates(management)[0]!.folder).toBe("~/shop");
});

it("a closed task's page keeps using Home's folder (it keeps only a folder name, not a path)", async () => {
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [{
    version: 1, id: hex(1), source: "closed", number: 1, name: null, folder: "Downloads", closedAt: Date.now(), truncated: false, tooLong: false, messageCount: 2,
  } satisfies StoredSummary] });
  vi.mocked(getHistory).mockResolvedValue({ version: 1, id: hex(1), source: "closed", number: 1, name: null, folder: "Downloads", closedAt: Date.now(), truncated: false, tooLong: false, messages: [{ role: "user", text: "q" }, { role: "assistant", text: "a" }] });
  const { user, management } = setup();
  await waitFor(() => expect(rows()).toHaveLength(1));
  await user.click(rows()[0]!);
  await waitFor(() => expect(chip()).toHaveTextContent("shop"));
  await user.type(box(), "Next{Enter}");
  expect(creates(management)[0]!.folder).toBe("~/shop");
});

it("two chats found on this Mac keep their own titles on their rows", async () => {
  const { useImportFound } = await import("./import-chat");
  const { createClosedTasks } = await import("../bridge/closed-tasks");
  const { renderHook } = await import("@testing-library/react");
  vi.mocked(importSources).mockResolvedValue({ items: [
    { id: 1, outcome: "picked", text: jl(turn("user", "Fix the login page"), turn("assistant", "ok")), importId: 4, origin: "649b28cc-0000-4000-8000-000000000001", source: "claude_code", tail: false, title: "Fix the login page", folder: "/Users/a/shop" },
    { id: 2, outcome: "picked", text: jl({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Draft the report" }] } }), importId: 5, origin: "649b28cc-0000-4000-8000-000000000002", source: "codex", tail: false, title: "Draft the report", folder: null },
    // The host ran out of time before it read this chat's head: the parser's own title stands in; its folder is the host's alone.
    { id: 3, outcome: "picked", text: jl(turn("user", "Third chat", { cwd: "/Users/a/not-checked" }), turn("assistant", "ok")), importId: 6, origin: "649b28cc-0000-4000-8000-000000000003", source: "claude_code", tail: false, title: null, folder: null },
  ] });
  const closed = createClosedTasks();
  const { result } = renderHook(() => useImportFound(closed, () => {}));
  const batch = await act(async () => result.current.importFoundBatch(1, [1, 2, 3]));
  expect(batch).toEqual({ added: [1, 2, 3], already: [], failed: 0, tooLarge: 0, gone: 0, cancelled: false, interrupted: false, unread: [] });
  expect(closed.getState().map((row) => [row.source, row.name, row.folder]).sort()).toEqual([
    ["imported-claude-code", "Fix the login page", "/Users/a/shop"], ["imported-claude-code", "Third chat", null], ["imported-codex", "Draft the report", null],
  ]);
});

it("an import of nothing sends nothing, and a second one while one runs answers busy without sending (#502)", async () => {
  const { useImportFound } = await import("./import-chat");
  const { createClosedTasks } = await import("../bridge/closed-tasks");
  const { renderHook } = await import("@testing-library/react");
  vi.mocked(importSources).mockReset();
  let release!: () => void;
  vi.mocked(importSources).mockImplementation((_scan, ids) => new Promise((resolve) => {
    release = () => resolve({ items: ids.map((id) => ({ id, outcome: "gone" as const })) });
  }));
  const { result } = renderHook(() => useImportFound(createClosedTasks(), () => {}));
  expect(await act(async () => result.current.importFoundBatch(1, []))).toEqual({ added: [], already: [], failed: 0, tooLarge: 0, gone: 0, cancelled: false, interrupted: false, unread: [] });
  expect(importSources).not.toHaveBeenCalled();
  let first!: Promise<unknown>;
  act(() => { first = result.current.importFoundBatch(1, [1, 2]); });
  expect(await result.current.importFoundBatch(1, [3])).toBe("busy");
  expect(importSources).toHaveBeenCalledTimes(1);
  await act(async () => { release(); await first; });
  expect(result.current.progress).toBeNull();
  expect(result.current.batching).toBe(false);
});

it("the stored entry of an imported chat carries its title as `name` and its folder, capped, and the file's path nowhere", async () => {
  vi.mocked(putHistory).mockResolvedValue("saved");
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [] });
  const { user } = setup();
  const long = "ก".repeat(120);
  await pickFile(user, jl(turn("user", long, { cwd: "/Users/a/Downloads" }), turn("assistant", "ok")));
  await waitFor(() => expect(putHistory).toHaveBeenCalled());
  const entry = vi.mocked(putHistory).mock.calls[0]![0] as unknown as Record<string, unknown>;
  expect(entry.name).toBe("ก".repeat(80));
  expect(entry.folder).toBe("/Users/a/Downloads");
  expect(entry.number).toBe(0);
  expect(Object.keys(entry).sort()).toEqual(["closedAt", "folder", "id", "messages", "name", "number", "source", "tooLong", "truncated", "version"]);
  expect(JSON.stringify(entry)).not.toContain(".jsonl");
});

it.each([["en", en], ["th", th], ["ja", ja], ["zh-Hans", zh]] as const)("renders the imported row and its accessible name in %s", async (lang, locale) => {
  const closedAt = Date.now();
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [{
    version: 1, id: hex(1), source: "imported-codex", name: "Plan my folder", folder: "~/shop", number: 0,
    closedAt, truncated: false, tooLong: false, messageCount: 1,
  }] });
  await i18n.changeLanguage(lang);
  setup();
  const row = await screen.findByRole("button", { name: new RegExp(`Plan my folder.*shop.*${locale["chat.codex"]}`) });
  const time = new Intl.DateTimeFormat(lang, { timeStyle: "short" }).format(closedAt);
  const importedAt = locale["home.closed.imported_at"].replace("{{time}}", time);
  expect(row.querySelector("[data-task-name]")).toHaveTextContent(/^Plan my folder$/);
  expect(row).toHaveTextContent(importedAt);
  // jsdom does not put the spaces a browser puts between flex items, so only the words and their order are compared.
  const words = `Plan my folder · shop ${locale["chat.codex"]} ${importedAt} ${locale["home.closed.open"]}`.split(/\s+/);
  expect(row).toHaveAccessibleName(expect.stringMatching(new RegExp(`^${words.join("\\s*")}$`)));
});
