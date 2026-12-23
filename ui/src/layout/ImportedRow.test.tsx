// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
// An imported chat keeps its title and the folder it was started in: its row, its page, the history entry, and Continue's default folder.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { importChat } from "../bridge/desktop";
import { importSources } from "../bridge/chat-sources";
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
vi.mock("../bridge/chat-sources", async (importOriginal) => ({ ...(await importOriginal<typeof import("../bridge/chat-sources")>()), importSources: vi.fn() }));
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

it("Continue starts in the folder the chat was started in, and shows it on the chip", async () => {
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Downloads" }), turn("assistant", "Done")));
  expect(chip()).toHaveTextContent("Downloads");
  await user.type(box(), "Next{Enter}");
  expect(creates(management)).toHaveLength(1);
  expect(creates(management)[0]!.folder).toBe("/Users/a/Downloads");
});

it("a chat with no folder continues in Home's folder, as before", async () => {
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page"), turn("assistant", "Done")));
  expect(chip()).toHaveTextContent("shop");
  await user.type(box(), "Next{Enter}");
  expect(creates(management)[0]!.folder).toBe("~/shop");
});

it("a folder the person picks on the chat's page wins over the chat's own", async () => {
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/Downloads" }), turn("assistant", "Done")));
  await user.click(chip());
  await user.click(await screen.findByRole("radio", { name: "~/shop" }));
  expect(chip()).toHaveTextContent("shop");
  await user.type(box(), "Next{Enter}");
  expect(creates(management)[0]!.folder).toBe("~/shop");
});

it("when the bridge refuses the chat's own folder, the page falls back to Home's folder and says why; the next Send uses it", async () => {
  const { user, management } = setup();
  await pickFile(user, jl(turn("user", "Fix the login page", { cwd: "/Users/a/gone" }), turn("assistant", "Done")));
  expect(chip()).toHaveTextContent("gone");
  await user.type(box(), "Next{Enter}");
  expect(creates(management)[0]!.folder).toBe("/Users/a/gone");
  act(() => management.frame({ type: "rejected", reason: "folder_missing" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(en["folder.error.missing"]);
  expect(chip()).toHaveTextContent("shop");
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
