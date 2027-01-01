import { StrictMode, useLayoutEffect, useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { CLOSED_LIMIT, createClosedTasks, useClosedTasks, type ClosedTasks } from "../bridge/closed-tasks";
import { IMPORT_BATCH, IMPORT_TOTAL_MAX } from "../bridge/chat-sources";
import { ChatImport } from "./ChatImport";
import { useChatHistory, type ChatImportControl } from "./chat-history";
import { useImportFound } from "./import-chat";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
const ORIGIN = (n: number) => `649b28cc-0000-4000-8000-${String(n).padStart(12, "0")}`;
const jl = (...lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n");
const CHAT = jl({ type: "user", message: { role: "user", content: [{ type: "text", text: "short chat" }] } }, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "reply" }] } });
const row = (id: number, extra: object = {}) => ({ id, title: `Chat number ${id}`, modified: 1766400000000 - id * 86400000, bytes: 84000, source: "claude_code", imported: false, ...extra });
const sources = (cc = 2, cx = 0) => [{ source: "claude_code", status: cc ? "found" : "missing", count: cc }, { source: "codex", status: cx ? "found" : "missing", count: cx }];

type Host = {
  rows: object[]; src: object[]; items?: (ids: number[]) => object[]; requests: { action: string; ids?: number[] }[];
  /** Held until released: the answer of the next scan / import. */
  scanGate?: Promise<void>; importGate?: Promise<void>; importAnswer?: object;
  /** #502: per import request (1-based): hold it (resolve to send) and/or answer it with something other than the default. */
  hold?: (n: number) => Promise<void> | undefined; answer?: (n: number, ids: number[]) => object | undefined;
};
function host(h: Partial<Host> = {}) {
  const state: Host = { rows: [row(1), row(2)], src: sources(), requests: [], ...h };
  const invoke = vi.fn(async (_cmd: string, args?: object) => {
    const request = (args as { request: { action: string; ids?: number[] } }).request;
    state.requests.push(request);
    if (request.action === "sources") {
      // What the scan saw is fixed when it starts, like a real folder walk; the answer may come later.
      const { rows, src } = state;
      const token = state.requests.filter((r) => r.action === "sources").length;
      await state.scanGate;
      return { outcome: "sources", scan: token, partial: false, sources: src, rows };
    }
    const n = state.requests.filter((r) => r.action === "import_sources").length;
    await state.importGate;
    await state.hold?.(n);
    const ids = request.ids ?? [];
    const special = state.answer?.(n, ids);
    if (special) return special;
    if (state.importAnswer) return state.importAnswer;
    return { outcome: "imported", items: state.items ? state.items(ids) : ids.map((id) => ({ id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false })) };
  });
  w.__TAURI_INTERNALS__ = { invoke };
  return state;
}
const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { wait, open }; };
const count = (h: Host, action: string) => h.requests.filter((r) => r.action === action).length;

// The deck's part, in miniature: it owns the batch (useImportFound) and the list the batch lands in; the picker can be closed and opened.
let store: ClosedTasks;
const kept = () => store.getState();
function Harness({ rescanKey = 0, preload = 0, ready, saved }: { rescanKey?: number; preload?: number; ready?: boolean; saved?: number }) {
  // The deck's focus fallback in miniature (ManagedDeck's layout effect): when the control that had focus is gone and focus has nowhere to be, it goes to New task.
  const lastFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const previous = lastFocus.current;
    if (previous && !previous.isConnected && document.activeElement === document.body) (document.querySelector("[data-new-task]") as HTMLElement).focus();
  });
  const [tasks] = useState(() => {
    const made = createClosedTasks();
    for (let i = 0; i < preload; i += 1) made.addImported({ source: "claude-code", messages: [], truncated: false, origin: ORIGIN(100 + i), importedAt: 1000 + i });
    return made;
  });
  store = tasks;
  const list = useClosedTasks(tasks);
  const { importFoundBatch, batching, progress, cancel, result: ended, ackResult } = useImportFound(tasks, () => {});
  const [open, setOpen] = useState(true);
  const importer: ChatImportControl = { importFile: () => {}, busy: false, notice: null, importFoundBatch, batching, progress, cancel, result: ended, ackResult, saved: saved ?? list.length, ...(ready !== undefined && { ready }) };
  return (
    <div onFocusCapture={(event) => { if (event.target instanceof HTMLElement) lastFocus.current = event.target; }}>
      <button type="button" data-new-task>New task</button>
      <button type="button" data-toggle onClick={() => setOpen((now) => !now)}>toggle</button>
      {open && <ChatImport importer={importer} rescanKey={rescanKey} fallbackIntro="file only"><button type="button" data-import-file>Choose a file instead…</button></ChatImport>}
    </div>
  );
}
function show(props: { rescanKey?: number; preload?: number; ready?: boolean; saved?: number } = {}, strict = false) {
  const tree = (p: typeof props) => strict ? <StrictMode><Harness {...p} /></StrictMode> : <Harness {...p} />;
  const view = render(tree(props));
  return { ...view, again: (p: typeof props) => view.rerender(tree(p)) };
}
const runButton = () => document.querySelector("[data-import-run]") as HTMLElement;
const result = () => document.querySelector("[data-import-result]") as HTMLElement;
const checks = () => within(document.querySelector("[data-import-list]") as HTMLElement).getAllByRole("checkbox") as HTMLInputElement[];
const ready = () => screen.findByText(en["settings.history.list_heading"]);

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); delete w.__TAURI_INTERNALS__; });

describe("ChatImport picker", () => {
  it("lists Terminal first, never shows its size, and filters only among sources with rows", async () => {
    host({ rows: [row(1, { source: "terminal", bytes: undefined, title: "Terminal chat", folder: "shop" }), row(2), row(3, { source: "codex" })],
      src: [...sources(1, 1), { source: "terminal", status: "found", count: 1 }] });
    const user = userEvent.setup();
    show();
    await ready();
    const sourceBoxes = within(document.querySelector("[data-import-sources]")!).getAllByRole("checkbox");
    expect(sourceBoxes.map((box) => box.getAttribute("data-import-source"))).toEqual(["terminal", "claude_code", "codex"]);
    const filter = () => screen.queryByRole("radiogroup", { name: en["settings.history.provider_label"] });
    expect(within(filter()!).getAllByRole("radio").map((radio) => radio.closest("label")?.textContent)).toEqual(["All", "Terminal", "Claude Code", "Codex"]);
    const terminal = document.querySelector('[data-import-row="1"]')!;
    expect(terminal.querySelector("[data-import-size]")).toBeNull();
    expect(document.querySelector('[data-import-row="2"] [data-import-size]')).not.toBeNull();
    await user.click(within(filter()!).getByRole("radio", { name: "Terminal" }));
    expect(checks()).toHaveLength(1);
    await user.click(sourceBoxes[1]!);
    expect(within(filter()!).queryByRole("radio", { name: "Claude Code" })).toBeNull();
    await user.click(sourceBoxes[2]!);
    expect(filter()).toBeNull();
    expect(checks()).toHaveLength(1);
  });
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
    expect(codex).toHaveAccessibleDescription(en["settings.history.not_found"]);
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
    expect(kept()).toHaveLength(1);
    expect(kept()[0]).toMatchObject({ source: "imported-claude-code", truncated: false, importId: 1, origin: ORIGIN(1) });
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
    await waitFor(() => expect(kept()).toHaveLength(1));
    expect(kept()[0]!.truncated).toBe(true);
  });

  it("an unreadable chat is counted and named in the partial line", async () => {
    host({ items: (ids) => ids.map((id) => id === 2 ? { id, outcome: "failed" } : { id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false }) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 1 of 2. 1 chat couldn't be read."));
    expect(kept()).toHaveLength(1);
  });

  const picked = (id: number) => ({ id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false });
  it.each([
    { batch: "mixed", terminal: true, clear: true },
    { batch: "file-only", terminal: false, clear: true },
    { batch: "mixed", terminal: true, clear: false },
  ])("handles a $batch batch with Clear=$clear while its answer is in flight", async ({ terminal, clear }) => {
    const hold = gate();
    const h = host({
      rows: [row(1), terminal ? row(2, { source: "terminal", bytes: undefined }) : row(2)],
      src: terminal ? [...sources(1), { source: "terminal", status: "found", count: 1 }] : sources(),
      importGate: hold.wait,
      items: (ids) => ids.map((id) => terminal && id === 2 ? {
        id, outcome: "saved", entry: { id: "a".repeat(32), source: "closed", number: 0, closedAt: 100 },
      } : picked(id)),
    });
    const { invoke } = w.__TAURI_INTERNALS__ as { invoke: (_cmd: string, args: object) => Promise<unknown> };
    w.__TAURI_INTERNALS__ = { invoke: async (cmd: string, args: { request: { action: string } }) => {
      const { request } = args;
      if (request.action === "list") return { outcome: "ok", generation: 1, entries: [] };
      if (request.action === "clear") { h.requests.push(request); return { outcome: "cleared", generation: 2 }; }
      if (request.action === "put") { h.requests.push(request); return { outcome: "saved" }; }
      return invoke(cmd, args);
    } };
    const tasks = createClosedTasks();
    function KeptPicker() {
      const history = useChatHistory({ closedTasks: tasks });
      const list = useClosedTasks(tasks);
      const batch = useImportFound(tasks, history.imported, history.importGeneration, history.adoptImport);
      return <>
        <button type="button" onClick={() => void history.clear()}>Clear</button>
        <ChatImport importer={{ ...batch, importFile: () => {}, busy: false, notice: null, ready: history.ready, saved: list.length }} fallbackIntro="">
          <button type="button">Choose a file</button>
        </ChatImport>
      </>;
    }
    await act(async () => { render(<KeptPicker />); });
    fireEvent.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    fireEvent.click(runButton());
    expect(h.requests.find((r) => r.action === "import_sources")).toMatchObject({ generation: 1, ids: [1, 2] });
    if (clear) {
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Clear" })); });
      expect(count(h, "clear")).toBe(1);
    }
    await act(async () => { hold.open(); });
    if (clear) {
      expect(result()).toHaveTextContent(en["settings.history.not_sent"]);
      expect(tasks.getState()).toHaveLength(0);
      expect(count(h, "put")).toBe(0);
      expect(checks().map((box) => box.checked)).toEqual([true, true]);
    } else {
      expect(result()).toHaveTextContent("Imported 2 chats.");
      expect(tasks.getState().map((chat) => chat.source)).toEqual(["imported-claude-code", "closed"]);
      expect(count(h, "put")).toBe(1);
      expect(checks().map((box) => box.checked)).toEqual([false, false]);
    }
  });

  // #523: a chat the host refused as over the import budget is said to be too large, not "couldn't be read".
  it.each([
    ["one", [picked(1), { id: 2, outcome: "too_large" }], "Imported 1 of 2. 1 chat was too large to import."],
    ["several", [{ id: 1, outcome: "too_large" }, { id: 2, outcome: "too_large" }, picked(3)], "Imported 1 of 3. 2 chats were too large to import."],
    ["mixed with unreadable", [picked(1), { id: 2, outcome: "too_large" }, { id: 3, outcome: "failed" }], "Imported 1 of 3. Too large to import: 1. Couldn't be read: 1."],
    ["none readable", [{ id: 1, outcome: "too_large" }, { id: 2, outcome: "too_large" }, { id: 3, outcome: "too_large" }], "Imported 0 of 3. 3 chats were too large to import."],
  ])("the summary names the reason: %s", async (_name, answers, line) => {
    host({ rows: answers.map((a) => row(a.id)), items: (ids) => ids.map((id) => answers.find((a) => a.id === id)!) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent(line));
    expect(result()).not.toHaveTextContent(/too large.*couldn't be read.*too large/);
    if (!line.includes("Couldn't")) expect(result()).not.toHaveTextContent("couldn't be read");
  });

  it("text the app cannot parse counts as unreadable too", async () => {
    host({ items: (ids) => ids.map((id) => ({ id, outcome: "picked", text: "not a chat", import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false })) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 0 of 1. 1 chat couldn't be read."));
    expect(kept()).toHaveLength(0);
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

  it("caps one import at 50 (what Earlier chats keeps): Select all new ticks 50, the rest are aria-disabled and a warning says why", async () => {
    const rows = Array.from({ length: 52 }, (_, i) => row(i + 1));
    const h = host({ rows, src: sources(52) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    expect(checks().filter((box) => box.checked)).toHaveLength(IMPORT_TOTAL_MAX);
    expect(IMPORT_TOTAL_MAX).toBe(CLOSED_LIMIT);
    // The old "20 at a time" warning is replaced by the new number.
    expect(document.querySelector("[data-import-cap]")).toHaveTextContent("You can import up to 50 chats at a time.");
    expect(document.querySelector("[data-import-cap]")).not.toHaveTextContent("20");
    const rest = checks().filter((box) => !box.checked);
    expect(rest).toHaveLength(2);
    expect(rest.every((box) => box.getAttribute("aria-disabled") === "true")).toBe(true);
    await user.click(rest[0]!);
    expect(runButton()).toHaveTextContent("Import 50 chats");
    // Unticking one frees the cap again.
    await user.click(checks()[0]!);
    expect(document.querySelector("[data-import-cap]")).toBeNull();
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 49 chats."));
    // 49 chats go out as three requests of at most 20 each (the host's per-request cap is unchanged).
    const sent = h.requests.filter((r) => r.action === "import_sources").map((r) => r.ids!.length);
    expect(sent).toEqual([20, 20, 9]);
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

  it("a title with emoji, a joiner family, a flag or Thai marks is shown as it is, not as Untitled chat", async () => {
    const family = "👨\u200D👩\u200D👧\u200D👦";
    const titles = ["Review ✈\uFE0F bookings", `Plan ${family} day`, "Fly 🇹🇭 soon", "ก็ต่ำน้ำที่"];
    host({ rows: titles.map((title, i) => row(i + 1, { title })) });
    show();
    await ready();
    for (const title of titles) expect(screen.getAllByText(title).length).toBeGreaterThan(0);
    expect(screen.queryByText(en["settings.history.untitled"])).toBeNull();
  });

  it("a batch that finishes after leaving the tab is still kept, and lands in the list", async () => {
    const hold = gate();
    const h = host({ importGate: hold.wait });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    await user.click(runButton());
    await waitFor(() => expect(count(h, "import_sources")).toBe(1));
    await user.click(document.querySelector("[data-toggle]")!);
    expect(document.querySelector("[data-import-list]")).toBeNull();
    await act(async () => { hold.open(); });
    await waitFor(() => expect(kept()).toHaveLength(1));
    expect(kept()[0]).toMatchObject({ origin: ORIGIN(1) });
  });

  it("a chat whose source and origin are already kept is not added again, even when the store never confirmed the first copy", async () => {
    // `useImportFound` here is given a persist that does nothing: a slow or failed write. The list alone must stop the second copy.
    const h = host();
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    await user.click(runButton());
    await waitFor(() => expect(kept()).toHaveLength(1));
    // The stub host does not know the chat is imported, so a fresh scan offers it again.
    await user.click(document.querySelector("[data-import-refresh]")!);
    await waitFor(() => expect(count(h, "sources")).toBe(2));
    await waitFor(() => expect(within(document.querySelector("[data-import-list]") as HTMLElement).queryByText(en["settings.history.already"])).toBeNull());
    await user.click(checks()[0]!);
    await user.click(runButton());
    await waitFor(() => expect(count(h, "import_sources")).toBe(2));
    await waitFor(() => expect(within(document.querySelector("[data-import-list]") as HTMLElement).getByText(en["settings.history.already"])).toBeVisible());
    expect(kept()).toHaveLength(1);
  });

  it("Check again in the list replaces the rows, clears the selection and keeps the last result line", async () => {
    const h = host();
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 1 chat."));
    await user.click(checks()[1]!);
    h.rows = [row(5), row(6), row(7)];
    const next = gate();
    h.scanGate = next.wait;
    await user.click(document.querySelector("[data-import-refresh]")!);
    // While the new scan runs, the old list and the last result stay.
    expect(screen.getByText("Chat number 2")).toBeVisible();
    expect(result()).toHaveTextContent("Imported 1 chat.");
    await act(async () => { next.open(); });
    expect(await screen.findByText("Chat number 7")).toBeVisible();
    expect(screen.queryByText("Chat number 2")).toBeNull();
    expect(result()).toHaveTextContent("Imported 1 chat.");
    expect(runButton()).toHaveAttribute("aria-disabled", "true");
    expect(checks().some((box) => box.checked)).toBe(false);
  });

  it("a chat that is gone says the list is out of date, and Check again scans again", async () => {
    const h = host({ items: (ids) => ids.map((id) => id === 2 ? { id, outcome: "gone" } : { id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false }) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent(en["settings.history.stale"]));
    expect(result()).toHaveTextContent("Imported 1 of 2.");
    await user.click(document.querySelector("[data-import-refresh]")!);
    await waitFor(() => expect(count(h, "sources")).toBe(2));
  });

  it("looks again after a successful Clear (the key changes)", async () => {
    const h = host();
    const view = show({ rescanKey: 0 });
    await ready();
    expect(count(h, "sources")).toBe(1);
    view.again({ rescanKey: 1 });
    await waitFor(() => expect(count(h, "sources")).toBe(2));
  });

  it("does not start a batch until the stored chats are counted, then the eviction warning is there with import", async () => {
    const h = host({ rows: [row(1), row(2)], src: sources(2) });
    const user = userEvent.setup();
    // The first list is still on its way: the page knows none of the stored chats yet, so its count is short.
    const view = show({ ready: false, saved: 0 });
    // The announcing region is mounted (empty) before the scan resolves, so what goes into it is read out.
    const note = () => document.querySelector("[data-import-ready]")!;
    expect(note()).toHaveAttribute("role", "status");
    expect(note()).toHaveTextContent("");
    await ready();
    await user.click(checks()[0]!);
    await user.click(checks()[1]!);
    expect(document.querySelector("[data-import-counting]")).toHaveTextContent(en["settings.history.counting"]);
    expect(note()).toHaveTextContent(en["settings.history.counting"]);
    // Keyboard: a disabled Import is skipped by Tab.
    const stops = async () => {
      const seen = new Set<Element | null>();
      for (let i = 0; i < 40; i++) { await user.tab(); seen.add(document.activeElement); }
      return seen;
    };
    expect((await stops()).has(runButton())).toBe(false);
    expect(runButton()).toHaveAttribute("aria-disabled", "true");
    // Really disabled (dimmed, not focusable), not just the muted look of an empty selection.
    expect(runButton()).toBeDisabled();
    expect(document.querySelector("[data-import-evict]")).toBeNull();
    await user.click(runButton());
    expect(count(h, "import_sources")).toBe(0);
    // The list has answered with a full history: the warning shows and the batch can start.
    view.again({ ready: true, saved: CLOSED_LIMIT });
    expect(document.querySelector("[data-import-counting]")).toBeNull();
    expect(document.querySelector("[data-import-evict]")).toHaveTextContent(`Earlier chats keep the ${CLOSED_LIMIT} newest chats`);
    expect(runButton()).not.toHaveAttribute("aria-disabled");
    expect(runButton()).toBeEnabled();
    expect(note()).toHaveTextContent(en["settings.history.import_ready"]);
    expect((await stops()).has(runButton())).toBe(true);
    await user.click(runButton());
    await waitFor(() => expect(count(h, "import_sources")).toBe(1));
  });

  it("warns that older saved chats are removed only when the batch would not fit", async () => {
    host({ rows: Array.from({ length: 4 }, (_, i) => row(i + 1)), src: sources(4) });
    const user = userEvent.setup();
    show({ preload: CLOSED_LIMIT - 2 });
    await ready();
    await user.click(checks()[0]!);
    await user.click(checks()[1]!);
    expect(document.querySelector("[data-import-evict]")).toBeNull();
    await user.click(checks()[2]!);
    expect(document.querySelector("[data-import-evict]")).toHaveTextContent(`Earlier chats keep the ${CLOSED_LIMIT} newest chats`);
    await user.click(checks()[2]!);
    expect(document.querySelector("[data-import-evict]")).toBeNull();
  });

  it("a second activation while a batch runs sends one batch", async () => {
    const hold = gate();
    const h = host({ importGate: hold.wait });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    await user.click(runButton());
    await user.click(runButton());
    await user.keyboard("{Enter}");
    await act(async () => { hold.open(); });
    await waitFor(() => expect(result()).toHaveTextContent("Imported 1 chat."));
    expect(count(h, "import_sources")).toBe(1);
  });

  it("a busy or unavailable import keeps the selection and can be retried", async () => {
    const h = host({ importAnswer: { outcome: "busy" } });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent(en["settings.history.import_retry"]));
    expect(runButton()).toHaveTextContent("Import 2 chats");
    expect(runButton()).not.toHaveAttribute("aria-disabled");
    delete h.importAnswer;
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 2 chats."));
    expect(kept()).toHaveLength(2);
  });

  it("two mounts of the picker (Strict Mode) share one scan", async () => {
    const hold = gate();
    const h = host({ scanGate: hold.wait });
    show({}, true);
    await waitFor(() => expect(count(h, "sources")).toBeGreaterThan(0));
    await act(async () => { hold.open(); });
    await ready();
    expect(count(h, "sources")).toBe(1);
  });

  it("the Already imported badge describes its checkbox", async () => {
    host({ rows: [row(1, { imported: true }), row(2)] });
    show();
    await ready();
    const box = checks()[0]!;
    expect(box.getAttribute("aria-describedby")!.split(" ")).toContain("import-already-1");
    expect(document.getElementById("import-already-1")).toHaveTextContent(en["settings.history.already"]);
  });

  it("Space on a row blocked by the cap does not tick it", async () => {
    host({ rows: Array.from({ length: 52 }, (_, i) => row(i + 1)), src: sources(52) });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    const blocked = checks()[51]!;
    blocked.focus();
    await user.keyboard(" ");
    expect(runButton()).toHaveTextContent("Import 50 chats");
    expect(document.querySelector("[data-import-cap]")).toBeVisible();
  });

  it("focus goes to the result only if it was still on Import", async () => {
    const hold = gate();
    host({ importGate: hold.wait });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    await user.click(runButton());
    checks()[1]!.focus();
    await act(async () => { hold.open(); });
    await waitFor(() => expect(result()).toHaveTextContent("Imported 1 chat."));
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    expect(document.activeElement).toBe(checks()[1]);
  });

  it("with a full list, a chat whose origin was the oldest saved one is not re-added and does not evict a second chat", async () => {
    // A full list saved (101 is the second oldest). The batch is [a new chat, the oldest saved chat]: adding the first evicts the oldest, so the live list
    // no longer shows it, but the snapshot taken before the batch does.
    host({ rows: [row(1), row(2)], items: (ids) => ids.map((id) => ({ id, outcome: "picked", text: CHAT, import_id: id, origin: id === 2 ? ORIGIN(100) : ORIGIN(id), source: "claude_code", tail: false })) });
    const user = userEvent.setup();
    show({ preload: CLOSED_LIMIT });
    await ready();
    await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 1 chat."));
    const origins = kept().map((task) => task.origin);
    expect(origins).toHaveLength(CLOSED_LIMIT);
    expect(origins).toContain(ORIGIN(1));
    expect(origins).not.toContain(ORIGIN(100));
    expect(origins).toContain(ORIGIN(101));
  });

  it("a Clear that finishes while a scan runs queues one fresh scan, and the old answer is not shown", async () => {
    const hold = gate();
    const h = host({ rows: [row(1)], src: sources(1), scanGate: hold.wait });
    const view = show({ rescanKey: 0 });
    await waitFor(() => expect(count(h, "sources")).toBe(1));
    h.rows = [row(9)];
    view.again({ rescanKey: 1 });
    // Not sent while the first is still out.
    expect(count(h, "sources")).toBe(1);
    await act(async () => { hold.open(); });
    expect(await screen.findByText("Chat number 9")).toBeVisible();
    expect(screen.queryByText("Chat number 1")).toBeNull();
    expect(count(h, "sources")).toBe(2);
  });

  it("while a batch runs the rows and sources cannot be changed, and an all-kept batch says so", async () => {
    const hold = gate();
    host({ importGate: hold.wait, rows: [row(1), row(2)], src: sources(2, 0) });
    const user = userEvent.setup();
    show();
    await ready();
    // Make chat 1 already kept, so the batch finds nothing new.
    store.addImported({ source: "claude-code", messages: [], truncated: false, origin: ORIGIN(1) });
    await user.click(checks()[0]!);
    await user.click(runButton());
    expect(checks()[1]).toHaveAttribute("aria-disabled", "true");
    expect(document.querySelector("[data-import-source=claude_code]")).toHaveAttribute("aria-disabled", "true");
    await user.click(checks()[1]!);
    await act(async () => { hold.open(); });
    await waitFor(() => expect(result()).toHaveTextContent(en["settings.history.already"]));
    expect(kept()).toHaveLength(1);
    expect(checks()[1]).not.toHaveAttribute("aria-disabled");
  });

  it("after a re-scan a reused row id is a different chat: the next import sends the new token and only the newly ticked ids", async () => {
    const h = host({ rows: [row(1), row(2)] });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    h.rows = [row(1, { title: "A different chat" }), row(3)];
    await user.click(document.querySelector("[data-import-refresh]")!);
    expect(await screen.findByText("A different chat")).toBeVisible();
    await user.click(checks()[1]!);
    expect(runButton()).toHaveTextContent("Import 1 chat");
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 1 chat."));
    expect(h.requests.filter((r) => r.action === "import_sources")).toEqual([{ action: "import_sources", scan: 2, ids: [3] }]);
  });

  it("an unavailable import (an answer of the wrong shape) keeps the selection and can be retried", async () => {
    const h = host({ importAnswer: { outcome: "nonsense" } });
    const user = userEvent.setup();
    show();
    await ready();
    await user.click(checks()[0]!);
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent(en["settings.history.import_retry"]));
    expect(runButton()).toHaveTextContent("Import 1 chat");
    delete h.importAnswer;
    await user.click(runButton());
    await waitFor(() => expect(result()).toHaveTextContent("Imported 1 chat."));
  });

  describe("folder chip and folder filter (#510)", () => {
    const folders = () => document.querySelector("[data-import-folder]") as HTMLSelectElement | null;
    const shownIds = () => [...document.querySelectorAll("[data-import-row]")].map((el) => Number(el.getAttribute("data-import-row")));
    // 1-3 shop, 4-5 docs, 6 without a folder.
    const placed = () => [1, 2, 3, 4, 5, 6].map((id) => row(id, id <= 3 ? { folder: "shop" } : id <= 5 ? { folder: "docs" } : { folder: null }));
    const optionTexts = () => [...folders()!.options].map((o) => o.text);

    it("each row shows its folder name in a chip: the literal ~/…/name tooltip, or No folder; the label is read first", async () => {
      host({ rows: placed(), src: sources(6) });
      show();
      await ready();
      const chips = [...document.querySelectorAll("[data-import-folder-chip]")] as HTMLElement[];
      expect(chips).toHaveLength(6);
      expect(chips[0]).toHaveTextContent(`${en["settings.history.folder_label"]}: shop`);
      expect(chips[0]!.getAttribute("title")).toBe("~/…/shop");
      expect(chips[5]).toHaveTextContent(en["settings.history.folder_none"]);
      expect(chips[5]!.hasAttribute("title")).toBe(false);
    });

    it("the folder select lists All folders, each folder as name (count) by most chats, then No folder; it narrows without changing ticks", async () => {
      host({ rows: placed(), src: sources(6) });
      const user = userEvent.setup();
      show();
      await ready();
      expect(screen.getByLabelText(en["settings.history.folder_label"])).toBe(folders());
      expect(optionTexts()).toEqual([en["settings.history.folder_all"], "shop (3)", "docs (2)", `${en["settings.history.folder_none"]} (1)`]);
      await user.click(checks()[0]!);
      await user.selectOptions(folders()!, "docs (2)");
      expect(shownIds()).toEqual([4, 5]);
      expect(document.querySelector("[data-import-announce]")).toHaveTextContent("2 chats shown");
      expect(runButton()).toHaveTextContent("Import 1 chat");
      await user.selectOptions(folders()!, `${en["settings.history.folder_none"]} (1)`);
      expect(shownIds()).toEqual([6]);
      await user.selectOptions(folders()!, en["settings.history.folder_all"]);
      expect(shownIds()).toEqual([1, 2, 3, 4, 5, 6]);
      expect(checks()[0]!.checked).toBe(true);
    });

    it("Select all new ticks the visible rows of the chosen folder only, keeping what was already ticked", async () => {
      host({ rows: placed(), src: sources(6) });
      const user = userEvent.setup();
      show();
      await ready();
      await user.click(checks()[0]!);
      await user.selectOptions(folders()!, "docs (2)");
      await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
      expect(runButton()).toHaveTextContent("Import 3 chats");
      await user.selectOptions(folders()!, en["settings.history.folder_all"]);
      expect(checks().map((box) => box.checked)).toEqual([true, false, false, true, true, false]);
    });

    it("no folder select when no chat has a folder, and no No folder option when every chat has one", async () => {
      host({ rows: [row(1), row(2)], src: sources(2) });
      show();
      await ready();
      expect(folders()).toBeNull();
      cleanup();
      host({ rows: [row(1, { folder: "shop" }), row(2, { folder: "docs" })], src: sources(2) });
      show();
      await ready();
      expect(optionTexts()).toEqual([en["settings.history.folder_all"], "docs (1)", "shop (1)"]);
    });

    it("the chip comes before the app badge, has a folder icon and a pill shape; the row's checkbox is described by it", async () => {
      host({ rows: placed(), src: sources(6) });
      show();
      await ready();
      const first = document.querySelector("[data-import-row='1']") as HTMLElement;
      const chip = first.querySelector("[data-import-folder-chip]") as HTMLElement;
      expect(chip.nextElementSibling).toHaveTextContent("Claude Code");
      expect(chip.querySelector("svg[aria-hidden=true]")).not.toBeNull();
      expect(chip.className).toContain("rounded-full");
      // #527 / #549: the chip gives way before the title, but never below a readable folder name.
      expect(chip.className).toContain("max-w-[150px]");
      // The title keeps a real share of the row, so when space runs out the chip's shrink takes the squeeze first.
      expect(first.querySelector("label")!.className).toContain("min-w-[120px]");
      expect(chip.className).toContain("min-w-[96px]");
      expect(chip.className).toContain("shrink");
      expect(chip.querySelector("bdi")!.getAttribute("dir")).toBe("auto");
      const box = first.querySelector("input[type=checkbox]") as HTMLInputElement;
      expect(box.getAttribute("aria-describedby")!.split(" ")).toContain(chip.id);
      expect(chip.textContent).toBe(`${en["settings.history.folder_label"]}: shop`);
      expect(chip.querySelector(".sr-only")).not.toBeNull();
    });

    it("#527: the folder select is capped at 200px; find keeps at least 180px", async () => {
      host({ rows: Array.from({ length: 21 }, (_, i) => row(i + 1, { folder: i === 0 ? "a-very-long-quarterly-sales-meeting-summary-2026" : "shop" })), src: sources(21) });
      show();
      await ready();
      expect(folders()!.className).toContain("max-w-[200px]");
      expect(folders()!.className).toContain("text-ellipsis");
      expect(document.querySelector("[data-import-find]")!.parentElement!.className).toContain("min-w-[180px]");
    });

    it("#527: a row title wraps to two lines at most, carries the full title as a tooltip, and the name of the checkbox is unchanged", async () => {
      const long = "Plan the Q1 invoice follow-up emails for overdue customers and also the reminders";
      host({ rows: [row(1, { title: long, folder: "shop" }), row(2)], src: sources(2) });
      show();
      await ready();
      const label = screen.getByText(long);
      expect(label).toHaveAttribute("title", long);
      expect(label.className).toContain("line-clamp-2");
      expect(label.className).not.toContain("truncate");
      expect(checks()[0]).toHaveAccessibleName(long);
    });

    it("#527: folders with no chat under the current filter stay in place but are disabled; the chosen one stays enabled", async () => {
      host({ rows: [row(1, { folder: "shop" }), row(2, { folder: "docs", source: "codex" }), row(3, { folder: "docs", source: "codex" }), row(4, { folder: null })], src: sources(2, 2) });
      const user = userEvent.setup();
      show();
      await ready();
      const states = () => [...folders()!.options].map((o) => `${o.text}:${o.disabled ? "off" : "on"}`);
      expect(states()).toEqual([`${en["settings.history.folder_all"]}:on`, "docs (2):on", "shop (1):on", `${en["settings.history.folder_none"]} (1):on`]);
      await user.click(within(document.querySelector("[data-import-provider]") as HTMLElement).getByText("Codex"));
      // The order does not move; the ones with no chat now are dimmed, including No folder.
      expect(states()).toEqual([`${en["settings.history.folder_all"]}:on`, "docs (2):on", "shop (0):off", `${en["settings.history.folder_none"]} (0):off`]);
      // A chosen folder keeps being selectable even when its count drops to 0.
      await user.click(within(document.querySelector("[data-import-provider]") as HTMLElement).getByText("Claude Code"));
      await user.selectOptions(folders()!, "shop (1)");
      await user.click(within(document.querySelector("[data-import-provider]") as HTMLElement).getByText("Codex"));
      expect(folders()!.value).toBe("f:shop");
      expect(states()).toEqual([`${en["settings.history.folder_all"]}:on`, "docs (2):on", "shop (0):on", `${en["settings.history.folder_none"]} (0):off`]);
    });

    it("#527: No folder stays enabled when it is the chosen one and its count drops to 0", async () => {
      host({ rows: [row(1, { folder: "shop" }), row(2, { folder: "docs", source: "codex" }), row(3, { folder: null })], src: sources(2, 1) });
      const user = userEvent.setup();
      show();
      await ready();
      await user.selectOptions(folders()!, `${en["settings.history.folder_none"]} (1)`);
      await user.click(within(document.querySelector("[data-import-provider]") as HTMLElement).getByText("Codex"));
      expect(folders()!.value).toBe("none");
      const none = [...folders()!.options].find((o) => o.value === "none")!;
      expect(none.text).toBe(`${en["settings.history.folder_none"]} (0)`);
      expect(none.disabled).toBe(false);
      expect([...folders()!.options].filter((o) => o.disabled).map((o) => o.text)).toEqual(["shop (0)"]);
    });

    it("#527: chats imported together reach the list newest first by their own date, ties by title, whatever order they were ticked in", async () => {
      const titles: Record<number, string> = { 1: "Zeta", 2: "Beta", 3: "Gamma", 4: "Alpha" };
      const dates: Record<number, number> = { 1: 1766000000000, 2: 1766300000000, 3: 1766100000000, 4: 1766300000000 };
      const h = host({
        rows: [1, 2, 3, 4].map((id) => row(id, { title: titles[id], modified: dates[id] })), src: sources(4),
        items: (ids) => ids.map((id) => ({ id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false, title: titles[id], folder: null })),
      });
      const user = userEvent.setup();
      show();
      await ready();
      // Ticked in an order that is not the date order.
      for (const box of [...checks()].reverse()) await user.click(box);
      await user.click(runButton());
      await waitFor(() => expect(result()).toHaveTextContent("Imported 4 chats."));
      expect(h.requests.find((r) => r.action === "import_sources")!.ids).toEqual([4, 2, 3, 1]);
      expect(kept().map((task) => task.name)).toEqual(["Alpha", "Beta", "Gamma", "Zeta"]);
      expect(new Set(kept().map((task) => task.closedAt)).size).toBe(4);
    });

    it("the counts in the select follow the provider filter and find, the order does not move", async () => {
      host({ rows: [row(1, { folder: "shop" }), row(2, { folder: "shop", source: "codex" }), row(3, { folder: "docs" }), row(4, { folder: "docs" }), row(5, { folder: "docs", source: "codex" })], src: sources(3, 2) });
      const user = userEvent.setup();
      show();
      await ready();
      expect(optionTexts()).toEqual([en["settings.history.folder_all"], "docs (3)", "shop (2)"]);
      await user.click(within(document.querySelector("[data-import-provider]") as HTMLElement).getByText("Codex"));
      expect(optionTexts()).toEqual([en["settings.history.folder_all"], "docs (1)", "shop (1)"]);
      await user.selectOptions(folders()!, "docs (1)");
      expect(shownIds()).toEqual([5]);
    });

    it("a name with an ideographic or no-break space shows as a real name, not No folder; control and bidi characters are refused", async () => {
      host({ rows: [
        row(1, { folder: "会議\u3000メモ" }), row(2, { folder: "my\u00A0shop" }), row(3, { folder: "evil\u202Efdp.exe" }), row(4, { folder: "zero\u200Bwidth" }),
      ], src: sources(4) });
      show();
      await ready();
      const chips = [...document.querySelectorAll("[data-import-folder-chip]")] as HTMLElement[];
      expect(chips[0]).toHaveTextContent("会議 メモ");
      expect(chips[0]!.getAttribute("title")).toBe("~/…/会議 メモ");
      expect(chips[1]).toHaveTextContent("my shop");
      expect(chips[2]).toHaveTextContent(en["settings.history.folder_none"]);
      expect(chips[3]).toHaveTextContent(en["settings.history.folder_none"]);
      expect(optionTexts()).toEqual([en["settings.history.folder_all"], "my shop (1)", "会議 メモ (1)", `${en["settings.history.folder_none"]} (2)`]);
    });

    it("a markup-looking name is text, and folders called all or none stay distinct from the fixed options", async () => {
      const user = userEvent.setup();
      host({ rows: [row(1, { folder: "<img src=x onerror=alert(1)>" }), row(2, { folder: "all" }), row(3, { folder: "none" }), row(4)], src: sources(4) });
      show();
      await ready();
      expect(document.querySelector("[data-import-list] img")).toBeNull();
      expect(screen.getAllByText("<img src=x onerror=alert(1)>").length).toBeGreaterThan(0);
      await user.selectOptions(folders()!, "all (1)");
      expect(shownIds()).toEqual([2]);
      await user.selectOptions(folders()!, "none (1)");
      expect(shownIds()).toEqual([3]);
      await user.selectOptions(folders()!, `${en["settings.history.folder_none"]} (1)`);
      expect(shownIds()).toEqual([4]);
      await user.selectOptions(folders()!, en["settings.history.folder_all"]);
      expect(shownIds()).toEqual([1, 2, 3, 4]);
    });

    it("a folder the unticked source took away falls back to All folders", async () => {
      host({ rows: [row(1, { folder: "shop" }), row(2, { folder: "docs", source: "codex" })], src: sources(1, 1) });
      const user = userEvent.setup();
      show();
      await ready();
      await user.selectOptions(folders()!, "docs (1)");
      await user.click(document.querySelector("[data-import-source=codex]") as HTMLElement);
      expect(folders()!.value).toBe("all");
      expect(shownIds()).toEqual([1]);
    });
  });

  describe("find, provider filter and large lists", () => {
    const many = (n: number, mixed = false) => Array.from({ length: n }, (_, i) => row(i + 1, mixed && i % 2 === 1 ? { source: "codex" } : {}));
    const find = () => document.querySelector("[data-import-find]") as HTMLInputElement | null;
    const provider = () => document.querySelector("[data-import-provider]") as HTMLElement | null;
    const shownIds = () => [...document.querySelectorAll("[data-import-row]")].map((el) => el.getAttribute("data-import-row"));

    it("shows the find field over 20 rows and not at 20; the list sits in a 300px scroller and the footer outside it", async () => {
      host({ rows: many(21), src: sources(21) });
      show();
      await ready();
      expect(find()).not.toBeNull();
      expect(screen.getByText(en["settings.history.find_label"])).toBeVisible();
      const scroller = document.querySelector("[data-import-scroll]") as HTMLElement;
      expect(scroller.className).toContain("max-h-[300px]");
      expect(scroller.contains(runButton())).toBe(false);
      cleanup();
      host({ rows: many(20), src: sources(20) });
      show();
      await ready();
      expect(find()).toBeNull();
    });

    it("the provider filter shows only when both sources have rows, narrows the list and does not untick a source", async () => {
      host({ rows: many(4), src: sources(4) });
      show();
      await ready();
      expect(provider()).toBeNull();
      cleanup();
      host({ rows: many(4, true), src: sources(2, 2) });
      const user = userEvent.setup();
      show();
      await ready();
      expect(provider()).not.toBeNull();
      await user.click(within(provider()!).getByText("Codex"));
      expect(shownIds()).toEqual(["2", "4"]);
      expect(document.querySelector("[data-import-source=claude_code]")).toBeChecked();
      await user.click(within(provider()!).getByText(en["settings.history.provider_all"]));
      expect(shownIds()).toHaveLength(4);
    });

    it("find and the provider filter combine; the selection survives both", async () => {
      host({ rows: many(30, true), src: sources(15, 15) });
      const user = userEvent.setup();
      show();
      await ready();
      await user.click(checks()[0]!);
      await user.type(find()!, "number 2");
      // "number 2" matches 2, 12 and 20..29; the even ids are Codex chats.
      expect(shownIds()).toEqual(["2", "12", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29"]);
      await user.click(within(provider()!).getByText("Codex"));
      expect(shownIds()).toEqual(["2", "12", "20", "22", "24", "26", "28"]);
      expect(runButton()).toHaveTextContent("Import 1 chat");
      await user.clear(find()!);
      await user.click(within(provider()!).getByText(en["settings.history.provider_all"]));
      expect(shownIds()).toHaveLength(30);
      expect(runButton()).toHaveTextContent("Import 1 chat");
      expect(checks()[0]!.checked).toBe(true);
    });

    it("Select all new acts on what is shown, adds to what is ticked and respects the cap", async () => {
      host({ rows: many(60), src: sources(60) });
      const user = userEvent.setup();
      show();
      await ready();
      await user.type(find()!, "number 3");
      // ids 3, 13, 23, 30..39, 43 and 53
      expect(shownIds()).toHaveLength(15);
      await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
      expect(runButton()).toHaveTextContent("Import 15 chats");
      expect(document.querySelector("[data-import-cap]")).toBeNull();
      await user.clear(find()!);
      await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
      expect(runButton()).toHaveTextContent("Import 50 chats");
      expect(document.querySelector("[data-import-cap]")).toBeVisible();
      await user.click(checks()[0]!);
      expect(runButton()).toHaveTextContent("Import 49 chats");
    });

    it("none matching says so and the list comes back when the find is cleared", async () => {
      host({ rows: many(25), src: sources(25) });
      const user = userEvent.setup();
      show();
      await ready();
      await user.type(find()!, "zzzz");
      expect(await screen.findByText(en["settings.history.find_none"])).toBeVisible();
      await user.clear(find()!);
      expect(shownIds()).toHaveLength(25);
    });

    it("typing in find while a batch runs does not change the selection", async () => {
      const hold = gate();
      host({ rows: many(25), src: sources(25), importGate: hold.wait });
      const user = userEvent.setup();
      show();
      await ready();
      await user.click(checks()[0]!);
      await user.click(runButton());
      await user.type(find()!, "number 2");
      await act(async () => { hold.open(); });
      await waitFor(() => expect(result()).toHaveTextContent("Imported 1 chat."));
      expect(kept()).toHaveLength(1);
    });

    it("a partial scan says some chats may not be listed", async () => {
      const h = host({ rows: many(3), src: sources(3) });
      const base = (w.__TAURI_INTERNALS__ as { invoke: (c: string, a?: object) => Promise<unknown> }).invoke;
      w.__TAURI_INTERNALS__ = { invoke: async (c: string, a?: object) => { const r = await base(c, a) as Record<string, unknown>; return r.outcome === "sources" ? { ...r, partial: true } : r; } };
      void h;
      show();
      expect(await screen.findByText(en["settings.history.partial"])).toBeVisible();
    });

    const announce = () => (document.querySelector("[data-import-announce]") as HTMLElement).textContent!.replace(/\u00a0/g, "");

    it("the count is announced after typing settles (about half a second), not on every key; the list narrows at once", async () => {
      host({ rows: many(30), src: sources(30) });
      show();
      await ready();
      // Testing Library's async wrapper stalls under vitest fake timers unless it can see a `jest` that advances them.
      const shim = globalThis as unknown as { jest?: unknown };
      shim.jest = { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
        await user.type(find()!, "number 2");
        // Narrowed at once; nothing announced yet.
        expect(shownIds()).toHaveLength(12);
        expect(announce()).toBe("");
        await act(async () => { vi.advanceTimersByTime(499); });
        expect(announce()).toBe("");
        await act(async () => { vi.advanceTimersByTime(1); });
        expect(announce()).toBe("12 chats shown");
      } finally { vi.useRealTimers(); delete shim.jest; }
    });

    it("a provider change is announced at once, going back to All too, even when find was never used", async () => {
      host({ rows: many(6, true), src: sources(3, 3) });
      const user = userEvent.setup();
      show();
      await ready();
      expect(announce()).toBe("");
      await user.click(within(provider()!).getByText("Codex"));
      expect(announce()).toBe("3 chats shown");
      await user.click(within(provider()!).getByText(en["settings.history.provider_all"]));
      expect(announce()).toBe("6 chats shown");
    });

    it("find matches the title the row shows: an untitled row matches 'Untitled chat', a refused title matches nothing", async () => {
      host({ rows: [...many(21).slice(0, 19), row(20, { title: null }), row(21, { title: "secret\u202Ewords" })], src: sources(21) });
      const user = userEvent.setup();
      show();
      await ready();
      await user.type(find()!, "untitled");
      expect(shownIds()).toEqual(["20", "21"]);
      await user.clear(find()!);
      await user.type(find()!, "secret");
      expect(shownIds()).toEqual([]);
    });

    it("Import sends exactly the ticked ids even while they are hidden by find", async () => {
      const h = host({ rows: many(30, true), src: sources(15, 15) });
      const user = userEvent.setup();
      show();
      await ready();
      await user.click(checks()[0]!);
      await user.click(checks()[2]!);
      await user.type(find()!, "number 29");
      expect(shownIds()).toEqual(["29"]);
      await user.click(runButton());
      await waitFor(() => expect(result()).toHaveTextContent("Imported 2 chats."));
      expect(h.requests.find((r) => r.action === "import_sources")!.ids).toEqual([1, 3]);
    });

    it("unticking the filtered provider's source while find is active drops its ticks and the filter, and keeps the other provider's", async () => {
      host({ rows: many(30, true), src: sources(15, 15) });
      const user = userEvent.setup();
      show();
      await ready();
      await user.click(checks()[0]!); // id 1, Claude Code
      await user.click(checks()[1]!); // id 2, Codex
      await user.type(find()!, "Chat");
      await user.click(within(provider()!).getByText("Codex"));
      expect(runButton()).toHaveTextContent("Import 2 chats");
      await user.click(document.querySelector("[data-import-source=codex]")!);
      expect(provider()).toBeNull();
      expect(runButton()).toHaveTextContent("Import 1 chat");
      expect(shownIds().every((id) => Number(id) % 2 === 1)).toBe(true);
      expect(checks()[0]!.checked).toBe(true);
    });
  });
  describe("an import in batches (#502)", () => {
    const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1));
    const imports = (h: { requests: { action: string; ids?: number[] }[] }) => h.requests.filter((r) => r.action === "import_sources").map((r) => r.ids!.length);
    const pickAll = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByRole("button", { name: en["settings.history.select_new"] }));
    };
    const progressLine = () => document.querySelector("[data-import-progress]") as HTMLElement;

    it.each([
      [1, [1]],
      [IMPORT_BATCH - 1, [19]],
      [IMPORT_BATCH, [20]],
      [IMPORT_BATCH + 1, [20, 1]],
      [2 * IMPORT_BATCH, [20, 20]],
      [IMPORT_TOTAL_MAX, [20, 20, 10]],
    ])("%i chats go out as batches %j, each at most the host's per-request cap", async (n, expected) => {
      const h = host({ rows: rowsOf(n), src: sources(n) });
      const user = userEvent.setup();
      show();
      await ready();
      await pickAll(user);
      await user.click(runButton());
      await waitFor(() => expect(result()).toHaveTextContent(`Imported ${n} chat`));
      expect(imports(h)).toEqual(expected);
      expect(kept()).toHaveLength(n);
      // Whole list in the order the picker sent, across batches.
      const order = h.requests.filter((r) => r.action === "import_sources").flatMap((r) => r.ids!);
      expect(new Set(order).size).toBe(n);
    });

    // #541: the import lives in the deck; the picker that started it may be gone when it ends, or a new one opened while it runs.
    describe("focus at the end and a return to the tab (#541)", () => {
      it("when the last request ends with focus on Cancel, focus lands on the result line, not on New task", async () => {
        const second = gate();
        const third = gate();
        host({ rows: rowsOf(45), src: sources(45), hold: (n) => (n === 2 ? second.wait : n === 3 ? third.wait : undefined) });
        const user = userEvent.setup();
        show();
        await ready();
        await pickAll(user);
        await user.click(runButton());
        await waitFor(() => expect(progressLine()).toHaveTextContent("Importing 20 of 45…"));
        const cancel = document.querySelector("[data-import-cancel]") as HTMLElement;
        cancel.focus();
        expect(document.activeElement).toBe(cancel);
        second.open();
        await waitFor(() => expect(progressLine()).toHaveTextContent("Importing 40 of 45…"));
        expect(document.activeElement).toBe(cancel);
        third.open();
        await waitFor(() => expect(result()).toHaveTextContent("Imported 45 chats."));
        expect(document.activeElement).toBe(result());
        // And it stays there once the frame after the result has run.
        await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
        expect(document.activeElement).toBe(result());
      });

      it("focus that was not on Cancel is left where it was when the import ends", async () => {
        const second = gate();
        host({ rows: rowsOf(25), src: sources(25), hold: (n) => (n === 2 ? second.wait : undefined) });
        const user = userEvent.setup();
        show();
        await ready();
        await pickAll(user);
        await user.click(runButton());
        await waitFor(() => expect(progressLine()).toHaveTextContent("Importing 20 of 25…"));
        const other = document.querySelector("[data-import-select-new]") as HTMLElement;
        other.focus();
        second.open();
        await waitFor(() => expect(result()).toHaveTextContent("Imported 25 chats."));
        expect(document.activeElement).toBe(other);
      });

      it("leaving mid-import and coming back: no scan renumbers the chats under the import, then the list and the result line show the finished import", async () => {
        const second = gate();
        const h = host({ rows: rowsOf(40), src: sources(40), hold: (n) => (n === 2 ? second.wait : undefined) });
        const user = userEvent.setup();
        show();
        await ready();
        await pickAll(user);
        await user.click(runButton());
        await waitFor(() => expect(kept()).toHaveLength(20));
        await user.click(document.querySelector("[data-toggle]")!);
        expect(document.querySelector("[data-import-list]")).toBeNull();
        await user.click(document.querySelector("[data-toggle]")!);
        // Back in the tab: it says how far the import is, and asks the host for nothing (a scan now would make the rest of the ids "gone").
        expect(await screen.findByText("Importing 20 of 40…")).toBeVisible();
        expect(document.querySelector("[data-import-list]")).toBeNull();
        expect(count(h, "sources")).toBe(1);
        // The host now calls all 40 imported; the list is read once the import is over.
        h.rows = rowsOf(40).map((r) => ({ ...r, imported: true }));
        await act(async () => { second.open(); });
        await waitFor(() => expect(result()).toHaveTextContent("Imported 40 chats."));
        await ready();
        expect(count(h, "sources")).toBe(2);
        expect(kept()).toHaveLength(40);
        expect(document.querySelectorAll("[data-import-row]")).toHaveLength(40);
        expect(screen.getAllByText(en["settings.history.already"])).toHaveLength(40);
        expect(imports(h)).toEqual([20, 20]);
        // Shown once: closing and opening the tab again does not repeat an old result.
        await user.click(document.querySelector("[data-toggle]")!);
        await user.click(document.querySelector("[data-toggle]")!);
        await ready();
        expect(result()).toHaveTextContent("");
      });

      it("an import that ended while the tab was closed is reported when it opens, next to a list that has all of it", async () => {
        const second = gate();
        const h = host({ rows: rowsOf(40), src: sources(40), hold: (n) => (n === 2 ? second.wait : undefined) });
        const user = userEvent.setup();
        show();
        await ready();
        await pickAll(user);
        await user.click(runButton());
        await waitFor(() => expect(kept()).toHaveLength(20));
        await user.click(document.querySelector("[data-toggle]")!);
        await act(async () => { second.open(); });
        await waitFor(() => expect(kept()).toHaveLength(40));
        h.rows = rowsOf(40).map((r) => ({ ...r, imported: true }));
        await user.click(document.querySelector("[data-toggle]")!);
        await ready();
        await waitFor(() => expect(result()).toHaveTextContent("Imported 40 chats."));
        expect(screen.getAllByText(en["settings.history.already"])).toHaveLength(40);
      });

      it("a stopped import reported by a picker opened later does not claim the rest are still selected", async () => {
        const second = gate();
        host({ rows: rowsOf(45), src: sources(45), hold: (n) => (n === 2 ? second.wait : undefined) });
        const user = userEvent.setup();
        show();
        await ready();
        await pickAll(user);
        await user.click(runButton());
        await waitFor(() => expect(progressLine()).toHaveTextContent("Importing 20 of 45…"));
        await user.click(document.querySelector("[data-import-cancel]")!);
        await user.click(document.querySelector("[data-toggle]")!);
        await user.click(document.querySelector("[data-toggle]")!);
        expect(await screen.findByText(/Stopping after the current set… 20 of 45 done\./)).toBeVisible();
        await act(async () => { second.open(); });
        await waitFor(() => expect(result()).toHaveTextContent("Stopped. Imported 40 of 45."));
        expect(result().textContent).not.toMatch(/still selected/);
      });

      it("back on the tab mid-import there is a Cancel under the progress line, and it stops the import (#545)", async () => {
        const second = gate();
        host({ rows: rowsOf(45), src: sources(45), hold: (n) => (n === 2 ? second.wait : undefined) });
        const user = userEvent.setup();
        show();
        await ready();
        await pickAll(user);
        await user.click(runButton());
        await waitFor(() => expect(progressLine()).toHaveTextContent("Importing 20 of 45…"));
        await user.click(document.querySelector("[data-toggle]")!);
        await user.click(document.querySelector("[data-toggle]")!);
        expect(await screen.findByText("Importing 20 of 45…")).toBeVisible();
        expect(document.querySelector("[data-import-list]")).toBeNull();
        const cancel = document.querySelector("[data-import-cancel]") as HTMLElement;
        expect(cancel).toBeVisible();
        expect(cancel).not.toHaveAttribute("aria-disabled");
        await user.click(cancel);
        expect(await screen.findByText(/Stopping after the current set… 20 of 45 done\./)).toBeVisible();
        await act(async () => { second.open(); });
        await waitFor(() => expect(result()).toHaveTextContent("Stopped. Imported 40 of 45."));
      });

      it("Check again drops an import result the deck still holds, so an old line never sits under the fresh list", async () => {
        host({ rows: rowsOf(2), src: sources(2) });
        const ackResult = vi.fn();
        const importer: ChatImportControl = { importFile: () => {}, busy: false, notice: null, importFoundBatch: async () => "busy", batching: false, ackResult,
          result: { answer: { added: [1], already: [], failed: 0, tooLarge: 0, gone: 0, cancelled: false, interrupted: false, unread: [] }, asked: 1 } };
        const user = userEvent.setup();
        render(<ChatImport importer={importer} fallbackIntro="" ><span /></ChatImport>);
        await ready();
        // Shown once at open and handed back, then dropped again at Check again (the deck would otherwise keep it for a later picker).
        expect(result()).toHaveTextContent("Imported 1 chat.");
        expect(ackResult).toHaveBeenCalled();
        ackResult.mockClear();
        await user.click(screen.getByRole("button", { name: en["settings.history.again"] }));
        expect(ackResult).toHaveBeenCalledTimes(1);
      });

      it("the picker that ran the import reports it itself, and the deck keeps nothing for another one", async () => {
        host({ rows: rowsOf(2), src: sources(2) });
        const user = userEvent.setup();
        show();
        await ready();
        await pickAll(user);
        await user.click(runButton());
        await waitFor(() => expect(result()).toHaveTextContent("Imported 2 chats."));
        await user.click(document.querySelector("[data-toggle]")!);
        await user.click(document.querySelector("[data-toggle]")!);
        await ready();
        expect(result()).toHaveTextContent("");
      });
    });

    it("sends nothing when nothing is ticked", async () => {
      const h = host({ rows: rowsOf(3), src: sources(3) });
      show();
      await ready();
      await userEvent.setup().click(runButton());
      expect(imports(h)).toEqual([]);
    });

    it("says how far it is in a polite live region, and the Cancel button is there only while another batch is to come", async () => {
      const second = gate();
      const third = gate();
      const h = host({ rows: rowsOf(45), src: sources(45), hold: (n) => (n === 2 ? second.wait : n === 3 ? third.wait : undefined) });
      const user = userEvent.setup();
      show();
      await ready();
      // Mounted and empty before an import, and announced as a status.
      expect(progressLine()).toHaveAttribute("role", "status");
      expect(progressLine()).toHaveTextContent("");
      expect(document.querySelector("[data-import-cancel]")).toBeNull();
      await pickAll(user);
      await user.click(runButton());
      await waitFor(() => expect(progressLine()).toHaveTextContent("Importing 20 of 45…"));
      expect(document.querySelector("[data-import-cancel]")).toBeVisible();
      // 20 chats are kept already and all 45 are still ticked: the room warning must not count them twice.
      expect(kept()).toHaveLength(20);
      expect(document.querySelector("[data-import-evict]")).toBeNull();
      second.open();
      await waitFor(() => expect(progressLine()).toHaveTextContent("Importing 40 of 45…"));
      // The last batch is in flight: nothing left to cancel, but the button stays (focus is never dropped) and says so.
      expect(document.querySelector("[data-import-cancel]")).toHaveAttribute("aria-disabled", "true");
      third.open();
      await waitFor(() => expect(result()).toHaveTextContent("Imported 45 chats."));
      expect(progressLine()).toHaveTextContent("");
      expect(imports(h)).toEqual([20, 20, 5]);
    });

    it("Cancel stops after the batch in flight, keeps what was read, reports it and leaves the rest ticked", async () => {
      const second = gate();
      const h = host({ rows: rowsOf(45), src: sources(45), hold: (n) => (n === 2 ? second.wait : undefined) });
      const user = userEvent.setup();
      show();
      await ready();
      await pickAll(user);
      await user.click(runButton());
      await waitFor(() => expect(progressLine()).toHaveTextContent("Importing 20 of 45…"));
      await user.click(document.querySelector("[data-import-cancel]")!);
      expect(progressLine()).toHaveTextContent("Stopping after the current set… 20 of 45 done.");
      expect(progressLine().textContent).not.toMatch(/batch/i);
      expect(document.querySelector("[data-import-cancel]")).toHaveAttribute("aria-disabled", "true");
      second.open();
      await waitFor(() => expect(result()).toHaveTextContent("Stopped. Imported 40 of 45. The rest weren't read and are still selected."));
      // The third request was never sent; the 40 chats stay kept and the last 5 stay ticked, so the person can carry on.
      expect(imports(h)).toEqual([20, 20]);
      expect(kept()).toHaveLength(40);
      expect(runButton()).toHaveTextContent("Import 5 chats");
      expect(progressLine()).toHaveTextContent("");
      // Carrying on imports only those.
      await user.click(runButton());
      await waitFor(() => expect(result()).toHaveTextContent("Imported 5 chats."));
      expect(imports(h)).toEqual([20, 20, 5]);
      expect(kept()).toHaveLength(45);
    });

    it("a chat that fails does not stop the others in its batch or the next batches", async () => {
      const h = host({ rows: rowsOf(45), src: sources(45), items: (ids) => ids.map((id) => (id === 5 || id === 30
        ? { id, outcome: "failed" } : { id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false })) });
      const user = userEvent.setup();
      show();
      await ready();
      await pickAll(user);
      await user.click(runButton());
      await waitFor(() => expect(result()).toHaveTextContent("Imported 43 of 45. 2 chats couldn't be read."));
      expect(imports(h)).toEqual([20, 20, 5]);
      expect(kept()).toHaveLength(43);
    });

    it("a later batch the host cannot answer (then busy for the next) stops the import and leaves the rest ticked, not 'couldn't be read'", async () => {
      // A slow batch times out (unavailable) and the host is still busy with it for the next request: asking on would count good chats as unreadable.
      const h = host({ rows: rowsOf(45), src: sources(45), answer: (n) => (n === 2 ? { outcome: "nonsense" } : n === 3 ? { outcome: "busy" } : undefined) });
      const user = userEvent.setup();
      show();
      await ready();
      await pickAll(user);
      await user.click(runButton());
      await waitFor(() => expect(result()).toHaveTextContent("Couldn't finish. Imported 20 of 45. The rest weren't read and are still selected."));
      // Only the answered batch and the unanswered one were sent; nothing after.
      expect(imports(h)).toEqual([20, 20]);
      expect(result()).not.toHaveTextContent("couldn't be read");
      expect(kept()).toHaveLength(20);
      // The 25 chats not read stay ticked.
      expect(runButton()).toHaveTextContent("Import 25 chats");
    });

    it("a stopped import also reports what failed or was too large in the batches it did read", async () => {
      const h = host({ rows: rowsOf(45), src: sources(45), items: (ids) => ids.map((id) => (id === 5 ? { id, outcome: "failed" } : id === 6 ? { id, outcome: "too_large" }
        : { id, outcome: "picked", text: CHAT, import_id: id, origin: ORIGIN(id), source: "claude_code", tail: false })), answer: (n) => (n === 2 ? { outcome: "nonsense" } : undefined) });
      const user = userEvent.setup();
      show();
      await ready();
      await pickAll(user);
      await user.click(runButton());
      await waitFor(() => expect(result()).toHaveTextContent(/^Couldn't finish\. Imported 18 of 45\. 1 chat couldn't be read\. 1 chat was too large to import\. The rest weren't read and are still selected\.$/));
      expect(imports(h)).toEqual([20, 20]);
    });

    it("Check again cannot start a scan while an import runs", async () => {
      const second = gate();
      const h = host({ rows: rowsOf(45), src: sources(45), hold: (n) => (n === 2 ? second.wait : undefined) });
      const user = userEvent.setup();
      show();
      await ready();
      await pickAll(user);
      await user.click(runButton());
      await waitFor(() => expect(progressLine()).toHaveTextContent("Importing 20 of 45…"));
      const scans = () => h.requests.filter((r) => r.action === "sources").length;
      const before = scans();
      for (const again of document.querySelectorAll<HTMLElement>("[data-import-refresh], [data-import-again]")) {
        expect(again).toHaveAttribute("aria-disabled", "true");
        await user.click(again);
      }
      expect(scans()).toBe(before);
      second.open();
      await waitFor(() => expect(result()).toHaveTextContent("Imported 45 chats."));
    });

    it("when the very first batch cannot be answered nothing is kept, the selection stays and the person can retry", async () => {
      const h = host({ rows: rowsOf(45), src: sources(45), answer: (n) => (n === 1 ? { outcome: "nonsense" } : undefined) });
      const user = userEvent.setup();
      show();
      await ready();
      await pickAll(user);
      await user.click(runButton());
      await waitFor(() => expect(result()).toHaveTextContent(en["settings.history.import_retry"]));
      expect(imports(h)).toEqual([20]);
      expect(kept()).toHaveLength(0);
      expect(runButton()).toHaveTextContent("Import 45 chats");
    });

    it("a progress line and a Cancel in Thai", async () => {
      const second = gate();
      host({ rows: rowsOf(45), src: sources(45), hold: (n) => (n === 2 ? second.wait : undefined) });
      await i18n.changeLanguage("th");
      const user = userEvent.setup();
      show();
      await waitFor(() => expect(document.querySelector("[data-import-list]")).not.toBeNull());
      await user.click(screen.getByRole("button", { name: th["settings.history.select_new"] }));
      await user.click(runButton());
      await waitFor(() => expect(progressLine()).toHaveTextContent("กำลังนำเข้า 20 จาก 45 แชท…"));
      expect(document.querySelector("[data-import-cancel]")).toHaveTextContent("ยกเลิก");
      second.open();
      await waitFor(() => expect(progressLine()).toHaveTextContent("กำลังนำเข้า 40 จาก 45 แชท…"));
      await act(async () => { await i18n.changeLanguage("en"); });
    });
  });
});
