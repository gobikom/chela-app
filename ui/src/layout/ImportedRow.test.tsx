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
  await screen.findByRole("heading", { name: en["closed.imported_claude_code"] });
}
async function backToRow(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: en["closed.back"] }));
  return rows();
}

it("an imported file's row shows its title and folder like a closed task, with its source in a chip", async () => {
  const { user } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page\nand the footer", { cwd: "/Users/a/Downloads" }), turn("assistant", "Done")));
  // The page: the fixed heading, then the title and the folder under it.
  const detail = document.querySelector("[data-closed-detail]") as HTMLElement;
  expect(detail).toHaveTextContent("Fix the login page · Downloads");
  const [row] = await backToRow(user);
  expect(row).toHaveTextContent("Fix the login page · Downloads");
  expect(row!.querySelector("[data-task-name]")).toHaveTextContent("Fix the login page");
  expect(row!.querySelector("[data-folder]")).toHaveTextContent("Downloads");
  expect(row!.querySelector("[data-closed-source]")).toHaveTextContent(en["chat.claude_code"]);
  expect(row).not.toHaveTextContent(en["closed.imported_claude_code"]);
  // The whole path is never drawn, only the folder's name.
  expect(document.body).not.toHaveTextContent("/Users/a");
  // Recent (the sidebar): the title and folder, then the source.
  expect(document.body).toHaveTextContent("Fix the login page · Downloads · Claude Code");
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

it("the prefill stops being ordinary before Send: Home's folder is back, the draft stays, nothing is created, and the next Send uses Home's folder", async () => {
  vi.mocked(continueFolder).mockResolvedValueOnce("~/Work/shop").mockResolvedValue(null);
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.type(box(), "Next{Enter}");
  // The host was asked again at Send, said no, and no create went out.
  await waitFor(() => expect(continueFolder).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/shop"));
  expect(creates(management)).toHaveLength(0);
  expect(box()).toHaveValue("Next");
  // A polite notice (not an alert) says what changed, in words that match the cause; no Privacy-settings advice.
  await waitFor(() => expect(document.getElementById("continue-error")).toHaveTextContent(en["closed.continue_folder_fallback"]));
  expect(document.getElementById("continue-error")).toHaveAttribute("role", "status");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.getElementById("continue-error")!.textContent).not.toMatch(/Privacy/i);
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(creates(management)).toHaveLength(1);
  expect(creates(management)[0]!.folder).toBe("~/shop");
  expect(document.getElementById("continue-error")).not.toHaveTextContent(en["closed.continue_folder_fallback"]);
});

it("a late re-check of chat A cannot overwrite the folder picked on chat B meanwhile, and sends nothing", async () => {
  let release: (answer: string | null) => void = () => {};
  const late = new Promise<string | null>((resolve) => { release = resolve; });
  const asked = new Map<string, number>();
  vi.mocked(continueFolder).mockImplementation(async (folder) => {
    const n = (asked.get(folder) ?? 0) + 1;
    asked.set(folder, n);
    if (folder === "/Users/a/Work/shop") return n === 1 ? "~/Work/shop" : late;
    return folder === "/Users/a/Work/other" ? "~/Work/other" : null;
  });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.type(box(), "Next{Enter}");
  await waitFor(() => expect(asked.get("/Users/a/Work/shop")).toBe(2));
  // Chat B, while A's check is still out: the person picks Home's folder on it.
  await backToRow(user);
  await pickFile(user, jl(turn("user", "Tidy the invoices", { cwd: "/Users/a/Work/other" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/other"));
  await user.click(chip());
  await user.click(await screen.findByRole("radio", { name: "~/shop" }));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/shop"));
  await act(async () => { release(null); await late; });
  // A's answer is dropped: B keeps its own choice, nothing was created.
  expect(chip()).toHaveAttribute("title", "~/shop");
  expect(creates(management)).toHaveLength(0);
  expect(document.getElementById("continue-error")).not.toHaveTextContent(en["closed.continue_folder_fallback"]);
});

it("when Home's folder is the very folder the re-check refused, nothing is claimed as a fallback and Send into it stays blocked", async () => {
  // Home's folder (the recent list's first) is "~/shop"; the chat started there and the folder stops being ordinary before Send.
  vi.mocked(continueFolder).mockResolvedValueOnce("~/shop").mockResolvedValue(null);
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/shop"));
  await user.type(box(), "Next{Enter}");
  const line = () => document.getElementById("continue-error")!;
  await waitFor(() => expect(line()).toHaveTextContent(en["folder.error.continue_refused"]));
  expect(line()).not.toHaveTextContent(en["closed.continue_folder_fallback"]);
  expect(line()).toHaveAttribute("role", "alert");
  expect(creates(management)).toHaveLength(0);
  // Pressing Send again does not submit the same path.
  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(line()).toHaveTextContent(en["folder.error.continue_refused"]));
  expect(creates(management)).toHaveLength(0);
  expect(box()).toHaveValue("Next");
});

it("the fallback line goes away with Back: reopening the chat does not show it again", async () => {
  vi.mocked(continueFolder).mockResolvedValueOnce("~/Work/shop").mockResolvedValue(null);
  const { user } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.type(box(), "Next{Enter}");
  await waitFor(() => expect(document.getElementById("continue-error")).toHaveTextContent(en["closed.continue_folder_fallback"]));
  await user.click(screen.getByRole("button", { name: en["closed.back"] }));
  await user.click(rows()[0]!);
  await screen.findByRole("heading", { name: en["closed.imported_claude_code"] });
  expect(document.getElementById("continue-error")).not.toHaveTextContent(en["closed.continue_folder_fallback"]);
});

it("the header sub-line truncates the title, keeps the folder in view and offers both whole as a tooltip", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user } = setup();
  const long = "Fix the login page ".repeat(20).trim();
  await pickFile(user, jl(turn("user", long, { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  const detail = document.querySelector("[data-closed-detail]")!;
  const folder = detail.querySelector("[data-folder]")!;
  expect(folder.textContent).toBe("shop");
  expect(detail.querySelector("bdi")!.className).toMatch(/truncate/);
  expect(detail.getAttribute("title")).toMatch(/ · shop$/);
  expect(detail.getAttribute("title")!.length).toBeGreaterThan(80);
});

it("a prefill that is still ordinary at Send is checked again and then used", async () => {
  hostPrefills({ "/Users/a/Work/shop": "~/Work/shop" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/shop" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/shop"));
  await user.type(box(), "Next{Enter}");
  await waitFor(() => expect(creates(management)).toHaveLength(1));
  expect(continueFolder).toHaveBeenCalledTimes(2);
  expect(creates(management)[0]!.folder).toBe("~/Work/shop");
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

it("when the bridge still refuses the prefilled folder, the page falls back to Home's folder and says why; the next Send uses it", async () => {
  hostPrefills({ "/Users/a/Work/gone": "~/Work/gone" });
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Work/gone" }), turn("assistant", "Done")));
  await waitFor(() => expect(chip()).toHaveAttribute("title", "~/Work/gone"));
  await user.type(box(), "Next{Enter}");
  expect(creates(management)[0]!.folder).toBe("~/Work/gone");
  act(() => management.frame({ type: "rejected", reason: "folder_missing" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(en["folder.error.missing"]);
  expect(chip()).toHaveAttribute("title", "~/shop");
  expect(box()).toHaveValue("Next");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(creates(management)).toHaveLength(2);
  expect(creates(management)[1]!.folder).toBe("~/shop");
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
  expect(batch).toEqual({ added: [1, 2, 3], already: [], failed: 0, gone: 0 });
  expect(closed.getState().map((row) => [row.source, row.name, row.folder]).sort()).toEqual([
    ["imported-claude-code", "Fix the login page", "/Users/a/shop"], ["imported-claude-code", "Third chat", null], ["imported-codex", "Draft the report", null],
  ]);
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

it("every language has the two new labels", () => {
  for (const locale of [en, th, ja, zh] as Record<string, string>[]) {
    expect(locale["closed.imported_folder"]).toContain("{{title}}");
    expect(locale["closed.imported_folder"]).toContain("{{folder}}");
    expect(locale["closed.imported_row"]).toContain("{{name}}");
    expect(locale["closed.imported_row"]).toContain("{{source}}");
  }
});
