import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import type { ImportedInput } from "../bridge/closed-tasks";
import { ChatImport } from "./ChatImport";
import type { ChatImportControl } from "./chat-history";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
const ORIGIN = (n: number) => `649b28cc-0000-4000-8000-${String(n).padStart(12, "0")}`;
const jl = (...lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n");
const CHAT = jl({ type: "user", message: { role: "user", content: [{ type: "text", text: "short chat" }] } }, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "reply" }] } });
const row = (id: number, extra: object = {}) => ({ id, title: `Chat number ${id}`, modified: 1766400000000 - id * 86400000, bytes: 84000, source: "claude_code", imported: false, ...extra });
const sources = (cc = 2, cx = 0) => [{ source: "claude_code", status: cc ? "found" : "missing", count: cc }, { source: "codex", status: cx ? "found" : "missing", count: cx }];

type Host = { rows: object[]; src: object[]; items?: (ids: number[]) => object[]; requests: { action: string; ids?: number[] }[] };
function host(h: Partial<Host> = {}) {
  const state: Host = { rows: [row(1), row(2)], src: sources(), requests: [], ...h };
  const invoke = vi.fn(async (_cmd: string, args?: object) => {
    const request = (args as { request: { action: string; ids?: number[] } }).request;
    state.requests.push(request);
    if (request.action === "sources") return { outcome: "sources", scan: state.requests.length, partial: false, sources: state.src, rows: state.rows };
    const ids = request.ids ?? [];
    return { outcome: "imported", items: state.items ? state.items(ids) : ids.map((id) => ({ id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false })) };
  });
  w.__TAURI_INTERNALS__ = { invoke };
  return state;
}
const found: ImportedInput[] = [];
const control = (): ChatImportControl => ({ importFile: () => {}, busy: false, notice: null, importFound: (chat) => { found.push(chat); } });
function show(importer = control()) {
  return render(<ChatImport importer={importer} fallbackIntro="file only"><button data-import-file>Choose a file instead…</button></ChatImport>);
}
const runButton = () => document.querySelector("[data-import-run]") as HTMLElement;
const result = () => document.querySelector("[data-import-result]") as HTMLElement;
const checks = () => within(document.querySelector("[data-import-list]") as HTMLElement).getAllByRole("checkbox") as HTMLInputElement[];
const ready = () => screen.findByText(en["settings.history.list_heading"]);

beforeEach(async () => { await i18n.changeLanguage("en"); found.length = 0; });
afterEach(() => { cleanup(); delete w.__TAURI_INTERNALS__; });

describe("ChatImport picker", () => {
  it("is not offered on plain web: only the intro and the file link", () => {
    show();
    expect(screen.getByText("file only")).toBeVisible();
    expect(document.querySelector("[data-import-list]")).toBeNull();
    expect(screen.getByRole("button", { name: "Choose a file instead…" })).toBeVisible();
  });

  it("shows the empty state when no source is found, and Check again scans again", async () => {
    const h = host({ rows: [], src: sources(0, 0) });
    const user = userEvent.setup();
    show();
    expect(await screen.findByText(en["settings.history.empty_title"])).toBeVisible();
    expect(screen.getAllByRole("checkbox").every((box) => (box as HTMLInputElement).disabled)).toBe(true);
    h.rows = [row(1)]; h.src = sources(1);
    await user.click(screen.getByRole("button", { name: en["settings.history.again"] }));
    expect(await screen.findByText("Chat number 1")).toBeVisible();
    expect(h.requests.filter((r) => r.action === "sources")).toHaveLength(2);
  });

  it("one source found: the other is disabled and says so in words", async () => {
    host();
    show();
    await ready();
    const codex = document.querySelector("[data-import-source=codex]") as HTMLInputElement;
    expect(codex.disabled).toBe(true);
    expect(codex.checked).toBe(false);
    expect(screen.getByText(en["settings.history.not_found"])).toBeVisible();
    expect(screen.getByText("Claude Code — 2 chats")).toBeVisible();
  });

  it("Import is disabled at 0, imports the ticked rows as one request, stays put and says how many", async () => {
    const h = host();
    const user = userEvent.setup();
    show();
    await ready();
    expect(runButton()).toHaveAttribute("aria-disabled", "true");
    await user.click(runButton());
    expect(h.requests.some((r) => r.action === "import_sources")).toBe(false);
    await user.click(checks()[0]!);
    expect(runButton()).toHaveTextContent("Import 1 chat");
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 1 chat."));
    expect(h.requests.filter((r) => r.action === "import_sources")).toEqual([{ action: "import_sources", scan: 1, ids: [1] }]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ source: "claude-code", truncated: false, importId: 1, origin: ORIGIN(1) });
    expect(screen.getByText(en["settings.history.already"])).toBeVisible();
    expect(runButton()).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(document.activeElement).toBe(result()));
  });

  it("a chat read from the tail of a big file is stored truncated", async () => {
    host({ items: (ids) => ids.map((id) => ({ id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: true })) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    await user.click(runButton());
    await waitFor(() => expect(found).toHaveLength(1));
    expect(found[0]!.truncated).toBe(true);
  });

  it("an unreadable chat is counted and named in the partial line", async () => {
    host({ items: (ids) => ids.map((id) => id === 2 ? { id, outcome: "failed" } : { id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false }) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 1 of 2. 1 chat couldn't be read."));
    expect(found).toHaveLength(1);
  });

  it("text the app cannot parse counts as unreadable too", async () => {
    host({ items: (ids) => ids.map((id) => ({ id, outcome: "picked", text: "not a chat", import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false })) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 0 of 1. 1 chat couldn't be read."));
    expect(found).toHaveLength(0);
  });

  it("an already imported row is disabled with a badge and skipped by Select all new", async () => {
    host({ rows: [row(1, { imported: true }), row(2)] });
    const user = userEvent.setup();
    show();
    await ready();
    expect(screen.getByText(en["settings.history.already"])).toBeVisible();
    expect(checks()[0]).toHaveAttribute("aria-disabled", "true");
    await user.click(checks()[0]!);
    expect(runButton()).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    expect(checks().map((box) => box.checked)).toEqual([false, true]);
    expect(screen.getByText(en["settings.history.selected_other"].replace("{{count}}", "1"))).toBeVisible();
  });

  it("unticking a source hides its rows and drops them from the selection", async () => {
    host({ rows: [row(1), row(2, { source: "codex" })], src: sources(1, 1) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    expect(runButton()).toHaveTextContent("Import 2 chats");
    await user.click(document.querySelector("[data-import-source=codex]")!);
    expect(screen.queryByText("Chat number 2")).toBeNull();
    expect(runButton()).toHaveTextContent("Import 1 chat");
    await user.click(document.querySelector("[data-import-source=codex]")!);
    expect(screen.getByText("Chat number 2")).toBeVisible();
    expect(runButton()).toHaveTextContent("Import 1 chat");
  });

  it("caps one import at 10: Select all new ticks 10, the rest are aria-disabled and a warning says why", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(i + 1));
    const h = host({ rows, src: sources(12) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    expect(checks().filter((box) => box.checked)).toHaveLength(10);
    expect(document.querySelector("[data-import-cap]")).toHaveTextContent("up to 10 chats");
    const rest = checks().filter((box) => !box.checked);
    expect(rest).toHaveLength(2);
    expect(rest.every((box) => box.getAttribute("aria-disabled") === "true")).toBe(true);
    await user.click(rest[0]!);
    expect(runButton()).toHaveTextContent("Import 10 chats");
    // Unticking one frees the cap again.
    await user.click(checks()[0]!);
    expect(document.querySelector("[data-import-cap]")).toBeNull();
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 9 chats."));
    expect(h.requests.find((r) => r.action === "import_sources")!.ids).toHaveLength(9);
  });

  it("shows a fixed line when the scan fails, and never a path from a hostile host", async () => {
    const h = host({ rows: [{ ...row(1), path: "/Users/someone/.claude/projects/x.jsonl", file: "secret.jsonl" }] });
    show();
    await ready();
    expect(document.body.textContent).not.toMatch(/\/Users|secret\.jsonl|\.jsonl/);
    cleanup();
    h.rows = [];
    w.__TAURI_INTERNALS__ = { invoke: vi.fn(async () => { throw new Error("/Users/someone/x"); }) };
    show();
    expect(await screen.findByText(en["settings.history.unavailable"])).toBeVisible();
    expect(document.body.textContent).not.toMatch(/\/Users/);
  });

  it("a title with control or bidi characters is not shown; the row is Untitled chat", async () => {
    host({ rows: [row(1, { title: "evil\u202Etitle" }), row(2, { title: null })] });
    show();
    await ready();
    expect(screen.getAllByText(en["settings.history.untitled"])).toHaveLength(2);
  });
});
