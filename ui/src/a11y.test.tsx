// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
// Permanent axe check (WCAG 2.0/2.1 A/AA) over every screen and state, in every offered language. Color-contrast is not
// measured here (jsdom has no layout): see theme.test.ts for the token math.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance } from "./appearance";
import { SHOW_APPROVAL_DETAILS } from "./chat/approval-details";
import i18n, { OFFERED } from "./i18n";
import { App } from "./App";
import { ManagedApp } from "./ManagedApp";
import { BOT, DeckOnBots } from "./test/bots-app";
import { createTaskStore } from "./bridge/store";
import { FixtureSocket } from "./test/fixture-socket";
import { plusButton } from "./test/header";
import axe from "axe-core";
import { a11yViolations, expectNoA11yViolations } from "./test/axe";
import { TURN_FAILURE_REASONS } from "./protocol";
import { PICKER_COOLDOWN_MS, resetPickerWait } from "./bridge/desktop";

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const GPT = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" };
const GROK = { id: "grok-sub/grok-4.7", provider: "grok" };
const choice = { models: [CLAUDE, GPT, GROK], default_model: CLAUDE.id, sandbox_choice: true, recent_folders: ["~/Downloads", "~/shop"] };
const info = { type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: GPT.id, provider: "chatgpt" };

const URL_BASE = "ws://127.0.0.1:44125";
function managed(extra: object = choice, tasks: object[] = [initial]) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = () => sockets.get(`${URL_BASE}/manage`)!;
  const task = (id: string) => sockets.get(`${URL_BASE}/task/${id}/ws`)!;
  act(() => management().frame({ type: "snapshot", tasks, ...extra }));
  for (const t of tasks) act(() => task((t as { task: string }).task).onopen?.());
  return { management, task };
}
const press = (name: string) => userEvent.setup().click(screen.getByRole("button", { name }));
const pressNav = (name: string) => userEvent.setup().click(within(screen.getByRole("navigation", { name: i18n.t("rail.label") })).getByRole("button", { name }));
const pickTab = (name: string) => userEvent.setup().click(screen.getByRole("tab", { name }));
/** A screen by its key: Skills and Connectors are sidebar slots, Instructions and AI services are Settings tabs. */
async function rail(key: string) {
  if (key === "settings") return pressNav(i18n.t("rail.settings"));
  if (key === "ai_services") { await pressNav(i18n.t("rail.settings")); return pickTab(i18n.t("settings.tab.ai")); }
  if (key === "instructions") { await pressNav(i18n.t("rail.settings")); return pickTab(i18n.t("settings.tab.instructions")); }
  return pressNav(i18n.t(`rail.${key}`));
}

function cli(token: string | null = "tok") {
  const store = createTaskStore();
  const sockets: FixtureSocket[] = [];
  const open = () => {
    const socket = new FixtureSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  };
  render(<App store={store} token={token} open={open} />);
  return { store, socket: () => sockets[0] };
}
const check = () => expectNoA11yViolations(document.body);

const ipc = window as unknown as { __TAURI_INTERNALS__?: unknown };
const stubIpc = (invoke: () => Promise<unknown>) => { ipc.__TAURI_INTERNALS__ = { invoke }; };

describe.each(OFFERED)("axe (%s)", (lang) => {
  beforeEach(async () => {
    localStorage.clear();
    await i18n.changeLanguage(lang);
  });
  afterEach(() => { delete ipc.__TAURI_INTERNALS__; resetPickerWait(); applyAppearance({ theme: null, size: null }); });

  it("task labels: pinned and renamed, actions menu, rename error, hidden row and full note", async () => {
    const { task } = managed(choice, [initial, other]);
    act(() => {
      task(first).frame({ type: "turn_started" });
      task(first).frame({ type: "turn_ended", stop_reason: "done" });
    });
    const u = userEvent.setup();
    const title = (name?: string) => name ? i18n.t("tabs.titled", { number: 1, folder: `\u2068${name}\u2069` }) : i18n.t("tabs.named", { number: 1 });
    const more = (name?: string) => screen.getByRole("button", { name: i18n.t("tasks.menu.label", { title: title(name) }) });
    const select = (key: string) => u.click(screen.getByRole("menuitem", { name: i18n.t(key) }));
    await u.click(plusButton());
    await u.click(more());
    await select("tasks.menu.pin");
    await u.click(more());
    await select("tasks.menu.rename");
    const name = lang === "th" ? "ใบแจ้งหนี้" : "Invoices";
    fireEvent.change(screen.getByRole("textbox", { name: i18n.t("tasks.rename.field") }), { target: { value: name } });
    await press(i18n.t("tasks.rename.save"));
    expect(screen.getByText(i18n.t("tasks.pinned"))).toBeInTheDocument();
    expect(screen.getByText(name)).toBeVisible();
    await check();
    await u.click(more(name));
    expect(screen.getByRole("menu")).toBeVisible();
    await check();
    await select("tasks.menu.rename");
    fireEvent.change(screen.getByRole("textbox", { name: i18n.t("tasks.rename.field") }), { target: { value: "Name\u200b" } });
    await press(i18n.t("tasks.rename.save"));
    expect(screen.getByRole("alert")).toHaveTextContent(i18n.t("tasks.rename.unsafe"));
    await check();
    await u.keyboard("{Escape}");
    await u.click(more(name));
    await select("tasks.menu.hide");
    expect(screen.getByText(i18n.t("home.full_hidden", { count: 1 }))).toBeVisible();
    await check();
    await u.click(screen.getByRole("checkbox", { name: i18n.t("home.tasks.show_hidden", { count: 1 }) }));
    expect(screen.getByText(i18n.t("tasks.hidden_badge"))).toBeVisible();
    await check();
  });

  describe("page level", () => {
    it("<html> has a valid lang after changeLanguage (html-has-lang runs on documentElement, not body)", async () => {
      cli();
      const result = await axe.run(document.documentElement, { runOnly: { type: "rule", values: ["html-has-lang", "html-lang-valid"] } });
      expect(result.violations).toEqual([]);
      expect(result.passes.map((r) => r.id)).toContain("html-has-lang");
      expect(document.documentElement.lang).toBe(lang);
    });
    it("no best-practice findings: the soft set is empty (Tasks has an h1)", async () => {
      cli();
      expect((await a11yViolations(document.body)).soft.map((f) => f.id)).toEqual([]);
      cleanup();
      managed(choice, [initial, other]);
      expect((await a11yViolations(document.body)).soft.map((f) => f.id)).toEqual([]);
    });
  });

  describe("CLI page", () => {
    it("connected", async () => {
      const { socket } = cli();
      act(() => socket()!.onopen?.());
      await check();
    });
    it.each([["sample", "find.count"], ["absent", "find.none"]])("find bar after searching for %s", async (query, key) => {
      const { socket } = cli();
      act(() => socket()!.onopen?.());
      act(() => socket()!.frame({ type: "text", text: "sample reply" }));
      fireEvent.keyDown(document, { key: "f", metaKey: true });
      const bar = screen.getByRole("search", { name: i18n.t("find.label") });
      fireEvent.change(within(bar).getByRole("searchbox"), { target: { value: query } });
      expect(within(bar).getByText(i18n.t(key, { current: 1, total: 1 }))).toBeVisible();
      await check();
    });
    it("markdown reply", async () => {
      const { socket } = cli();
      act(() => socket()!.onopen?.());
      act(() => socket()!.frame({ type: "text", text: "# หัวข้อ\n\n- item\n\n| ชื่อ |\n| --- |\n| ค่า |\n\n```ts\nconst x = 1;\n```\n\n[docs](https://example.com)\n\n![alt](/api/x)" }));
      expect(screen.getByRole("heading", { level: 3, name: "หัวข้อ" })).toBeVisible();
      expect(screen.getByRole("table")).toBeVisible();
      await check();
      expect((await a11yViolations(document.body)).soft.map((f) => f.id)).toEqual([]);
    });
    it("reply with a Copied toast", async () => {
      userEvent.setup();
      const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      try {
        const { socket } = cli();
        act(() => socket()!.onopen?.());
        act(() => socket()!.frame({ type: "text", text: "sample reply" }));
        vi.useFakeTimers();
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: i18n.t("copy.reply_label") })); });
        // Discard the feedback timers without firing them; axe itself uses real timers.
        vi.useRealTimers();
        const toast = screen.getByText(i18n.t("copy.copied"), { selector: '[role="status"]' });
        expect(toast).toBeVisible();
        await check();
        expect(toast).toBeVisible();
        expect(toast).toHaveTextContent(i18n.t("copy.copied"));
      } finally {
        vi.useRealTimers();
        write.mockRestore();
      }
    });
    it("connection failed with Retry", async () => {
      const { store } = cli();
      act(() => store.getState().setConnection("failed"));
      await check();
    });
    it("no token", async () => {
      cli(null);
      await check();
    });
    it("agent stopped", async () => {
      const { socket } = cli();
      act(() => socket()!.onopen?.());
      act(() => socket()!.frame({ type: "agent_stopped", reason: "chela_ended" }));
      screen.getByRole("alert");
      await check();
    });
    const changed = { type: "changed_files", files: ["a.txt"], more: 0, outside: 0, unshown: 0, unlisted: false };
    it("Changed files, empty", async () => {
      const { socket } = cli();
      act(() => socket()!.onopen?.());
      act(() => socket()!.frame({ ...changed, files: [] }));
      screen.getByRole("region", { name: i18n.t("workspace.changes.title") });
      await check();
    });
    it("Changed files, counts with unlisted, outside and unshown", async () => {
      const { socket } = cli();
      act(() => socket()!.onopen?.());
      act(() => socket()!.frame({ ...changed, more: 2, outside: 1, unshown: 2, unlisted: true }));
      await check();
    });
    it("Changed files, Read only", async () => {
      const { socket } = cli();
      act(() => socket()!.onopen?.());
      act(() => socket()!.frame({ ...info, sandbox: "read-only" }));
      act(() => socket()!.frame(changed));
      await check();
    });
    it("Settings (fixed Safety)", async () => {
      cli();
      await rail("settings");
      await check();
    });
  });

  describe("Managed", () => {
    it.each(["results", "filtered", "empty"])("open Palette: %s", async (state) => {
      managed();
      fireEvent.keyDown(document, { key: "k", metaKey: true });
      const dialog = within(screen.getByRole("dialog", { name: i18n.t("palette.label") }));
      const initialCount = dialog.getAllByRole("option").length;
      if (state !== "results") {
        fireEvent.change(dialog.getByRole("combobox"), { target: { value: state === "empty" ? "zzz" : i18n.t("settings.tab.safety") } });
        if (state === "empty") {
          expect(dialog.queryByRole("option")).toBeNull();
          expect(dialog.getByText(i18n.t("palette.empty"))).toBeVisible();
        } else {
          expect(dialog.getAllByRole("option").length).toBeLessThan(initialCount);
        }
      }
      await check();
    });
    it.each([false, true])("first prompt notice, written: %s", async (written) => {
      const { management, task } = managed(choice, []);
      await userEvent.setup().type(screen.getByRole("textbox", { name: i18n.t("chat.input_label") }), "Fixture prompt{Enter}");
      const socket = management();
      const { request } = JSON.parse(socket.sent.find((line) => line.includes('"create"'))!);
      const snapshot = (phase: string) => act(() => socket.frame({ type: "snapshot", ...choice, tasks: [{ task: first, request, phase }] }));
      act(() => socket.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
      snapshot(written ? "ready" : "unconfirmed");
      if (written) {
        act(() => task(first).onopen?.());
        await vi.waitFor(() => expect(task(first).sent.some((line) => line.includes('"managed_prompt"'))).toBe(true));
        snapshot("failed");
      }
      const title = i18n.t(written ? "notsent.maybe_title" : "notsent.title");
      const card = within(await screen.findByRole("region", { name: title }));
      expect(card.getByRole("heading", { level: 2, name: title })).toBeVisible();
      expect(card.getByRole("alert")).toHaveTextContent(title);
      await check();
    });
    it("Settings Safety with a fixed bridge policy", async () => {
      managed({ ...choice, sandbox_choice: false });
      await rail("settings");
      await pickTab(i18n.t("settings.tab.safety"));
      expect(screen.getByRole("tab", { name: i18n.t("settings.tab.safety") })).toHaveAttribute("aria-selected", "true");
      await check();
    });
    it("Settings Display before changing preferences", async () => {
      managed();
      await rail("settings");
      await pickTab(i18n.t("settings.tab.display"));
      expect(screen.getByRole("radio", { name: i18n.t("settings.theme_system") })).toBeChecked();
      await check();
    });
    it("Home in light appearance", async () => {
      managed();
      applyAppearance({ theme: "light" });
      await userEvent.setup().click(plusButton());
      expect(screen.getByRole("heading", { level: 1, name: i18n.t("home.title") })).toBeVisible();
      await check();
    });
    it("FindBar with no match", async () => {
      managed();
      fireEvent.keyDown(document, { key: "f", metaKey: true });
      const find = within(screen.getByRole("search", { name: i18n.t("find.label") }));
      await userEvent.setup().type(find.getByRole("searchbox", { name: i18n.t("find.input") }), "zzz");
      expect(find.getByText(i18n.t("find.none"))).toBeVisible();
      await check();
    });
    it("no task", async () => {
      managed(choice, []);
      await check();
    });
    it("find bar on the visible task with another task hidden", async () => {
      managed(choice, [initial, other]);
      fireEvent.keyDown(document, { key: "f", metaKey: true });
      const panel = screen.getByRole("tabpanel");
      expect(within(panel).getByRole("search", { name: i18n.t("find.label") })).toBeVisible();
      expect(screen.getAllByRole("search", { hidden: true })).toHaveLength(1);
      await check();
    });
    it("two tasks, attention chip on the hidden one", async () => {
      const { task } = managed(choice, [initial, other]);
      act(() => task(first).frame(info));
      act(() => task(second).frame({ type: "approval_status", waiting: true }));
      await check();
    });
    it("manager failed with Retry", async () => {
      const open = () => { throw new Error("no socket"); };
      render(<ManagedApp token="fixture" open={open as unknown as () => WebSocket} />);
      await check();
    });
    it.each([["no save in flight", false], ["a save with no answer", true]] as const)("bot form with the link lost, %s", async (_name, unknown) => {
      const props = {
        token: "fixture", open: () => new FixtureSocket() as unknown as WebSocket, inFlight: false, startupFailures: [], create: vi.fn(), close: vi.fn(),
        tasks: [], bots: [BOT], savingBots: false, snapshotSeq: 1, saveBots: vi.fn(() => "sent" as const),
      };
      const view = render(<DeckOnBots {...props} connected botsOutcome={null} />);
      const u = userEvent.setup();
      await u.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-menu]`)!);
      await u.click(screen.getByRole("menuitem", { name: i18n.t("bots.edit") }));
      if (unknown) {
        await u.type(screen.getByRole("dialog").querySelector<HTMLElement>("[data-field=name]")!, " 2");
        await u.click(within(screen.getByRole("dialog")).getByRole("button", { name: i18n.t("bots.save") }));
        view.rerender(<DeckOnBots {...props} connected savingBots botsOutcome={null} />);
        view.rerender(<DeckOnBots {...props} connected={false} botsOutcome="unknown" botsUnknownAt={1} link="failed" retry={vi.fn()} />);
      } else {
        view.rerender(<DeckOnBots {...props} connected={false} botsOutcome={null} link="failed" retry={vi.fn()} />);
      }
      expect(screen.getByRole("dialog").querySelector("[data-bot-link-lost]")).not.toBeNull();
      await check();
    });
    it("Home folder popover, two columns", async () => {
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} }));
      managed(choice, []);
      await userEvent.setup().click(plusButton());
      await userEvent.setup().click(screen.getByRole("button", { name: new RegExp(`^${i18n.t("ctx.safety_label")}:`) }));
      expect(screen.getByRole("dialog").querySelector('[data-popover-columns="2"]')).not.toBeNull();
      await check();
      vi.unstubAllGlobals();
    });
    it.each([["choose", choice], ["unavailable", { sandbox_choice: false }]] as const)("Settings, Safety %s", async (_name, extra) => {
      managed(extra);
      await rail("settings");
      await check();
    });
    it.each(["safety", "about"])("Settings tab: %s", async (id) => {
      managed();
      await rail("settings");
      await pickTab(i18n.t(`settings.tab.${id}`));
      await check();
    });
    it.each([
      ["dark", "m"], ["light", "l"], ["system", "s"],
    ])("Settings Display: %s / %s", async (theme, size) => {
      managed(choice);
      await rail("settings");
      await pickTab(i18n.t("settings.tab.display"));
      const radio = screen.getByRole("radio", { name: i18n.t(`settings.theme_${theme}`) });
      const textSize = screen.getByRole("radio", { name: i18n.t(`settings.text_${size}`) });
      const user = userEvent.setup();
      await user.click(radio);
      await user.click(textSize);
      expect(radio).toBeChecked();
      expect(textSize).toBeChecked();
      await check();
    });
    it("Changes page with a count, and the rail with its badge and a tooltip shown", async () => {
      const { task } = managed(choice, [initial, other]);
      act(() => task(first).frame({ type: "changed_files", files: ["a"], more: 3, outside: 0, unshown: 0, unlisted: false }));
      const u = userEvent.setup();
      await u.hover(screen.getByRole("button", { name: i18n.t("rail.changes_count", { count: 4 }) }));
      await check();
      await u.click(screen.getByRole("button", { name: i18n.t("rail.changes_count", { count: 4 }) }));
      await check();
    });
    it("Changes: Files and Folders views, the task filter, fixed lines, a Read only task and nothing yet", async () => {
      const { task } = managed(choice, [initial, other]);
      act(() => task(first).frame(info));
      act(() => task(first).frame({ type: "changed_files", files: ["menu.txt", "docs/price list.txt", "docs/notes/a.md"], more: 2, outside: 1, unshown: 1, unlisted: true }));
      act(() => task(second).frame({ ...info, folder: "~/blog", sandbox: "read-only" }));
      act(() => task(second).frame({ type: "changed_files", files: [], more: 0, outside: 0, unshown: 0, unlisted: false }));
      const u = userEvent.setup();
      await u.click(screen.getByRole("button", { name: i18n.t("rail.changes_count", { count: 5 }) }));
      await check();
      await u.click(screen.getByRole("button", { name: i18n.t("changes.view_folders") }));
      expect(screen.getByRole("button", { name: i18n.t("changes.view_folders") })).toHaveAttribute("aria-pressed", "true");
      await check();
      await u.selectOptions(screen.getByRole("combobox", { name: i18n.t("changes.task_filter") }), second);
      await check();
    });
    it("Changes preview pane: pick, loading, text with hidden characters, refusals and chela stopped", async () => {
      const { task } = managed(choice, [initial]);
      act(() => task(first).frame(info));
      act(() => task(first).frame({ type: "changed_files", files: ["notes.md", ".env", "big.log"], more: 0, outside: 0, unshown: 0, unlisted: false }));
      const u = userEvent.setup();
      await u.click(screen.getByRole("button", { name: i18n.t("rail.changes_count", { count: 3 }) }));
      const pane = () => within(screen.getByRole("complementary", { name: i18n.t("changes.preview_label") }));
      expect(pane().getByText(i18n.t("changes.preview.pick"))).toBeInTheDocument();
      await check();
      // Enter on a focused row asks for exactly that file, over this task's own socket.
      const row = screen.getByRole("button", { name: new RegExp("^notes\\.md") });
      row.focus();
      await u.keyboard("{Enter}");
      const asked = () => task(first).sent.map((frame) => JSON.parse(frame) as { type: string; id: string; path: string }).filter((c) => c.type === "preview");
      expect(asked()).toEqual([{ type: "preview", id: expect.stringMatching(/^[A-Za-z0-9_-]{1,32}$/), path: "notes.md" }]);
      expect(row).toHaveAttribute("aria-current", "true");
      expect(pane().getByText(i18n.t("changes.preview.loading"))).toBeInTheDocument();
      await check();
      act(() => task(first).frame({ type: "preview", id: asked()[0]!.id, path: "notes.md", text: "# Title <b>x</b>\n\u202Eevil\u200B\n" }));
      expect(pane().getByText(i18n.t("changes.preview.note"))).toBeInTheDocument();
      const text = pane().getByRole("region").querySelector("pre")!;
      expect(text.textContent).toBe("# Title <b>x</b>\n⟨U+202E⟩evil⟨U+200B⟩\n");
      expect(text.querySelector("b, a, img")).toBeNull();
      await check();
      await u.click(screen.getByRole("button", { name: new RegExp("^\\.env") }));
      act(() => task(first).frame({ type: "preview", id: asked()[1]!.id, path: ".env", refused: "secret" }));
      expect(pane().getByText(i18n.t("changes.preview.secret"))).toBeInTheDocument();
      await check();
      // A file that leaves the list takes its preview with it.
      act(() => task(first).frame({ type: "changed_files", files: ["notes.md"], more: 0, outside: 0, unshown: 0, unlisted: false }));
      expect(pane().getByText(i18n.t("changes.preview.pick"))).toBeInTheDocument();
      await u.click(screen.getByRole("button", { name: new RegExp("^notes\\.md") }));
      act(() => task(first).frame({ type: "agent_stopped", reason: "chela_ended" }));
      // The request is still out: it settles with its reply, whether chela has ended or not (#268).
      expect(pane().getByText(i18n.t("changes.preview.loading"))).toBeInTheDocument();
      await check();
    });
    it("sidebar expanded with Recent, then collapsed with a tooltip shown", async () => {
      managed(choice, [initial, other]);
      await check();
      const u = userEvent.setup();
      await u.click(screen.getByRole("button", { name: i18n.t("rail.collapse") }));
      await u.hover(screen.getByRole("button", { name: i18n.t("rail.settings") }));
      await check();
    });
    it("Bots screen: empty, then with a bot selected", async () => {
      managed({ ...choice, bots: [] }, []);
      await pressNav(i18n.t("rail.bots"));
      await check();
    });
    it("Bots screen with a list and the detail pane", async () => {
      managed({ ...choice, bots: [BOT] }, []);
      await pressNav(i18n.t("rail.bots"));
      await userEvent.setup().click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-select]`)!);
      await check();
    });
    it("Changes with no open task", async () => {
      managed(choice, []);
      await userEvent.setup().keyboard("{Control>}k{/Control}changes{Enter}"); // the Changes slot shows only while files changed
      await check();
    });
    it("every task tab state: needs OK, working, done, can't continue", async () => {
      const { task } = managed(choice, [initial, other]);
      act(() => task(first).frame({ type: "turn_started" }));
      act(() => task(second).frame({ type: "approval_status", waiting: true }));
      await check();
      act(() => task(first).frame({ type: "turn_ended", stop_reason: "done" }));
      act(() => task(second).frame({ type: "approval_status", waiting: false }));
      await check();
    });
    describe("approval card (AC3.7)", () => {
      const ask = (id = "ap1", tool = "bash", action = "mkdir -p 2026-01 && mv IMG_4012.jpg 2026-01/") =>
        ({ type: "approval_asked", id, nonce: `n-${id}`, tool, action, action_masked: true, reason: "r" });
      const waiting = () => {
        const { task } = managed(choice, [initial, other]);
        act(() => task(first).frame(info));
        act(() => task(first).frame({ type: "turn_started" }));
        act(() => task(first).frame(ask()));
        return task(first);
      };
      it.each(["command", "file", "web", "connector", "other"])("collapsed, %s", async (kind) => {
        const tool = { command: "bash", file: "edit_file", web: "web_fetch", connector: "mcp__a__b", other: "x" }[kind]!;
        const { task } = managed(choice, [initial]);
        act(() => task(first).frame({ type: "turn_started" }));
        act(() => task(first).frame(ask("ap1", tool)));
        screen.getByRole("group");
        await check();
      });
      it("task with an approval card in light appearance", async () => {
        waiting();
        applyAppearance({ theme: "light" });
        expect(screen.getByRole("heading", { level: 3, name: i18n.t("approval.title.command") })).toBeVisible();
        await check();
      });
      /** The card ignores clicks until it is armed (#251). */
      const armed = () => vi.waitFor(() => expect(document.querySelector("[data-approval-card][data-armed]")).not.toBeNull(), { timeout: 3000 });
      it("expanded (when details are on), then sending", async () => {
        waiting();
        if (SHOW_APPROVAL_DETAILS) {
          await press(i18n.t("approval.show"));
          screen.getByText(/mkdir -p/);
          await check();
        }
        await armed();
        await press(i18n.t("approval.allow"));
        within(screen.getByRole("log")).getByText(i18n.t("approval.sending"));
        await check();
      });
      it.runIf(SHOW_APPROVAL_DETAILS)("expanded with unsafe characters, and with a cut action", async () => {
        const { task } = managed(choice, [initial]);
        act(() => task(first).frame({ type: "turn_started" }));
        act(() => task(first).frame(ask("ap1", "bash", "rm\u202ex")));
        await press(i18n.t("approval.show"));
        await check();
        cleanup();
        const again = managed(choice, [initial]);
        act(() => again.task(first).frame({ type: "turn_started" }));
        act(() => again.task(first).frame(ask("ap2", "bash", "x".repeat(2100))));
        screen.getByText(i18n.t("approval.partial"));
        await press(i18n.t("approval.show"));
        screen.getByText(i18n.t("approval.hidden_chars", { count: 100 }));
        await check();
      });
      it.runIf(SHOW_APPROVAL_DETAILS)("an ask chela sent unmasked: expanded, shown with the raw note (Q1 = A)", async () => {
        const { task } = managed(choice, [initial]);
        act(() => task(first).frame({ type: "turn_started" }));
        act(() => task(first).frame({ ...ask(), action_masked: false }));
        await press(i18n.t("approval.show"));
        screen.getByText(i18n.t("approval.raw_note"));
        await check();
      });
      it("two open asks: one card, '1 of 2'", async () => {
        const task = waiting();
        act(() => task.frame(ask("ap2", "edit_file")));
        expect(screen.getAllByRole("group", { name: new RegExp(i18n.t("approval.position", { index: 1, total: 2 })) })).toHaveLength(1);
        await check();
      });
      it("after Stop, waiting for chela to stop", async () => {
        waiting();
        await press(i18n.t("chat.interrupt"));
        within(screen.getByRole("log")).getByText(i18n.t("approval.stopping"));
        await check();
      });
      it.each([["allowed", "once", null], ["denied", "reject", null], ["closed", "once", "ack"]] as const)("outcome %s", async (_o, decision, error) => {
        const task = waiting();
        act(() => task.frame({ type: "approval_resolved", id: "ap1", decision, error }));
        act(() => task.frame({ type: "turn_ended", stop_reason: "done" }));
        await check();
      });
      it("outcome: Stopped by you", async () => {
        const task = waiting();
        await press(i18n.t("chat.interrupt"));
        act(() => task.frame({ type: "turn_ended", stop_reason: "interrupted" }));
        screen.getByText(i18n.t("chat.stopped_by_you"), { selector: "p" });
        await check();
      });
      it("auto-denied and the unanswerable malformed id (#200)", async () => {
        const task = waiting();
        act(() => task.frame({ type: "approval_auto_denied", id: "bridge-malformed-approval", code: "malformed_approval" }));
        await check();
        act(() => task.frame({ type: "approval_resolved", id: "ap1", decision: "once", error: null }));
        act(() => task.frame(ask("bridge-malformed-approval")));
        screen.getByText(i18n.t("approval.unanswerable"));
        await check();
      });
    });
    it("AI services with models and copy commands", async () => {
      const { task } = managed();
      act(() => task(first).frame(info));
      await rail("ai_services");
      await check();
    });
    it("AI services with two API-key providers (unique copy-row ids)", async () => {
      const keys = { ...choice, models: [{ id: "deepseek-v4", provider: "deepseek" }, { id: "glm-5.2", provider: "zai" }], default_model: "deepseek-v4" };
      const { task } = managed(keys);
      act(() => task(first).frame(info));
      await rail("ai_services");
      const ids = [...document.querySelectorAll("code[id]")].map((el) => el.id);
      // Two device-code commands (ChatGPT, Grok): unique ids for aria-describedby.
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      await check();
    });
    it("AI services v6 rows: every state of the one chip (setup, Didn't work), the model select and a long service name", async () => {
      const long = { id: "deepseek-v4", provider: "deepseek" };
      const { task } = managed({ ...choice, models: [...choice.models, long] });
      act(() => task(first).frame(info));
      await rail("ai_services");
      await check();
      act(() => { task(first).frame({ type: "turn_started" }); task(first).frame({ type: "turn_failed", reason: "usage_limit" }); });
      screen.getByText(i18n.t("ai.chip.failed"));
      screen.getByRole("combobox", { name: i18n.t("ai.new_tasks") });
      await check();
    });
    it("AI services with the key fields, live pills, Test and its result (#469)", async () => {
      const keyed = { ...choice, models: [...choice.models, { id: "claude-sonnet-5", provider: "anthropic" }, { id: "gpt-6", provider: "openai" }] };
      const saved = [{ provider: "anthropic", last4: "a1F4" }];
      stubIpc(async (...args: unknown[]) => {
        const request = (args[1] as { request?: { action?: string } } | undefined)?.request;
        if (request?.action === "test") return { outcome: "tested", result: "key_rejected" };
        return {
          outcome: "status", keys: true, checkable: true, problem: "store_unreadable", saved,
          services: [{ provider: "chatgpt", state: "signed_in" }, { provider: "grok", state: "needs_sign_in" }, { provider: "anthropic", state: "key_saved" }, { provider: "openai", state: "not_set_up" }],
          models: [{ provider: "grok", key_present: true, addable: [], added: [] }, { provider: "chatgpt", key_present: true, addable: [], added: [] }],
        };
      });
      const { task } = managed(keyed);
      act(() => task(first).frame(info));
      await rail("ai_services");
      await screen.findByText(i18n.t("ai.status.signed_in"));
      screen.getByLabelText(i18n.t("ai.key.label", { service: i18n.t("ai.provider.openai") }));
      screen.getByText(i18n.t("ai.key.problem.store_unreadable"));
      await check();
      // ChatGPT is signed in: its model is tested from its own row, inside "Add a model"; Grok is not, so it only asks to sign in.
      screen.getByText(i18n.t("ai.models.need_signin", { service: i18n.t("ai.provider.grok") }));
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: new RegExp(`^${i18n.t("ai.models.add")}`) }));
      await check();
      await user.click(screen.getByRole("button", { name: new RegExp(`^${i18n.t("ai.test.button")} chatgpt-codex/`) }));
      await screen.findByText(i18n.t("ai.test.fail.key_rejected"));
      await check();
    });
    it("AI services v6 rows on the single-task page", async () => {
      const { socket } = cli();
      act(() => socket()!.onopen?.());
      await rail("ai_services");
      screen.getByText(i18n.t("ai.keys.note"));
      await check();
    });
    it.each(["skills", "instructions", "connectors"])("%s screen with counts", async (key) => {
      const { task } = managed();
      act(() => task(first).frame({ ...info, skills: 3, connectors: 2 }));
      await rail(key);
      await check();
    });
    it("Skills with on/off switches (#225): the list, a saving row, an error, the confirmation line and the details switch", async () => {
      let release: (reply: unknown) => void = () => {};
      let call = 0;
      stubIpc(async (...args: unknown[]) => {
        if (args[0] !== "skills") return null;
        const request = (args[1] as { request?: { action?: string; name?: string } } | undefined)?.request;
        if (request?.action === "list") {
          return {
            outcome: "listed", hidden: 1, truncated: false, builtins: [{ name: "plan", enabled: true }], unknown: ["old-importer"],
            skills: [{ name: "format", source: "project_skills", enabled: true }, { name: "lint", source: "project_commands", enabled: false }],
          };
        }
        if (request?.action === "import_support") return { outcome: "import_support", supported: false };
        call += 1;
        if (call === 1) return new Promise((resolve) => { release = resolve; });
        if (call === 2) return { outcome: "refused", code: "config_locked" };
        return { outcome: "done", enabled: false, changed: true };
      });
      const { task } = managed();
      act(() => task(first).frame({ ...info, skills: 2, connectors: 0, skill_details: true, skill_list: { items: [{ name: "format", source: "project_skills" }], hidden: 0 } }));
      await rail("skills");
      const user = userEvent.setup();
      const format = await screen.findByRole("switch", { name: "format" });
      await check();
      await user.click(format);
      expect(format).toHaveAttribute("aria-busy", "true");
      await check();
      await act(async () => release({ outcome: "done", enabled: false, changed: true }));
      await screen.findByText(i18n.t("skills.sw.done_off"));
      await check();
      await user.click(screen.getByRole("switch", { name: "lint" }));
      await screen.findByRole("alert");
      await check();
      await user.click(screen.getByRole("button", { name: "format" }));
      await screen.findByRole("switch", { name: i18n.t("skills.sw.use_label") });
      await check();
    });
    it("Skills \"Import skill…\" (#225): the button, the choices, the sheet, importing, exists, confirm, an error and the result", async () => {
      let release: (reply: unknown) => void = () => {};
      stubIpc(async (...args: unknown[]) => {
        if (args[0] !== "skills") return null;
        const action = (args[1] as { request?: { action?: string } } | undefined)?.request?.action;
        if (action === "list") return { outcome: "listed", hidden: 0, truncated: false, builtins: [], unknown: [], skills: [{ name: "format", source: "project_skills", enabled: true }] };
        if (action === "import_support") return { outcome: "import_support", supported: true };
        if (action === "pick") return { outcome: "picked", pick: 1, label: "format" };
        return new Promise((resolve) => { release = resolve; });
      });
      const { task } = managed();
      act(() => task(first).frame({ ...info, skills: 1, connectors: 0, skill_details: true, skill_list: { items: [{ name: "format", source: "project_skills" }], hidden: 0 } }));
      await rail("skills");
      const user = userEvent.setup();
      const button = (key: string) => screen.getByRole("button", { name: i18n.t(`skills.imp.${key}`) });
      await user.click(await screen.findByRole("button", { name: i18n.t("skills.imp.btn") }));
      await check();
      await user.click(screen.getByRole("button", { name: new RegExp(`^${i18n.t("skills.imp.pick_folder")}`) }));
      await screen.findByRole("dialog", { name: i18n.t("skills.imp.sheet_title") });
      await check();
      await user.clear(screen.getByRole("textbox", { name: i18n.t("skills.imp.name_label") }));
      await user.click(button("do_import"));
      await check();
      await user.type(screen.getByRole("textbox", { name: i18n.t("skills.imp.name_label") }), "format");
      await user.click(button("do_import"));
      await check();
      await act(async () => release({ outcome: "import_refused", code: "exists" }));
      await check();
      await user.click(button("replace"));
      await check();
      await user.click(button("rep_do"));
      await act(async () => release({ outcome: "import_refused", code: "too_large" }));
      await check();
      await user.click(button("choose_another"));
      await user.click(await screen.findByRole("button", { name: i18n.t("skills.imp.do_import") }));
      await act(async () => release({ outcome: "imported", files: 2, replaced: false, enabled: false }));
      await screen.findByRole("button", { name: i18n.t("skills.imp.goto_switch") });
      await check();
    });
    it("Skills and Connectors screens when counts are not reported", async () => {
      const { task } = managed();
      act(() => task(first).frame({ ...info, skills: null, connectors: null }));
      await rail("skills");
      await check();
      await rail("connectors");
      await check();
    });
    it.each([
      ["with Safety choice", choice],
      ["Safety unavailable", { ...choice, sandbox_choice: false }],
    ] as const)("first-run Welcome, every step (%s)", async (_name, extra) => {
      const preferences = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: true };
      const { task } = managed({ ...extra, preferences });
      act(() => task(first).frame(info));
      const u = userEvent.setup();
      expect(screen.getByRole("dialog")).toBeVisible();
      await check(); // step 0: language
      await u.click(screen.getByRole("button", { name: i18n.t("welcome.continue") }));
      await check(); // step 1: AI
      await u.click(screen.getByRole("button", { name: i18n.t("welcome.ai_keys") }));
      await check(); // step 1 with the API-key disclosure open
      await u.click(screen.getByRole("button", { name: i18n.t("welcome.continue") }));
      await check(); // step 2: folder
      await u.click(screen.getByRole("button", { name: i18n.t("welcome.continue") }));
      await check(); // step 3: Safety
    });
    it("first-run Welcome step 1 with an API-key service in the catalog, disclosure open", async () => {
      const preferences = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: true };
      const { task } = managed({ ...choice, models: [CLAUDE, GPT, GROK, { id: "api/gpt-6", provider: "openai" }], preferences });
      act(() => task(first).frame(info));
      const u = userEvent.setup();
      await u.click(screen.getByRole("button", { name: i18n.t("welcome.continue") }));
      await u.click(screen.getByRole("button", { name: i18n.t("welcome.ai_keys") }));
      await check();
    });
    it("Welcome replayed from Settings > About, every step", async () => {
      const preferences = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false };
      const { task } = managed({ ...choice, preferences });
      act(() => task(first).frame(info));
      await rail("settings");
      await pickTab(i18n.t("settings.tab.about"));
      await check();
      await press(i18n.t("settings.replay_button"));
      const u = userEvent.setup();
      for (let i = 0; i < 4; i++) {
        await check();
        if (i < 3) await u.click(screen.getByRole("button", { name: i18n.t("welcome.continue") }));
      }
    });
    it("first-run Welcome step 2 with the native picker: button, failure, then a chosen folder", async () => {
      const preferences = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: true };
      let pick: () => Promise<unknown> = () => Promise.reject(new Error("denied"));
      stubIpc(() => pick());
      const { task } = managed({ ...choice, preferences });
      act(() => task(first).frame(info));
      const u = userEvent.setup();
      await u.click(screen.getByRole("button", { name: i18n.t("welcome.continue") }));
      await u.click(screen.getByRole("button", { name: i18n.t("welcome.continue") }));
      const choose = screen.getByRole("button", { name: i18n.t("newtask.choose") });
      await check();
      vi.useFakeTimers();
      try {
        await act(async () => { fireEvent.click(choose); });
        expect(screen.getByRole("alert")).toBeVisible();
        expect(screen.getByText(i18n.t("newtask.picker_wait"))).toBeVisible();
        expect(choose).toBeDisabled();
        act(() => vi.advanceTimersByTime(PICKER_COOLDOWN_MS + 10));
        expect(choose).toBeEnabled();
      } finally {
        vi.useRealTimers(); // axe uses real timers
      }
      await check(); // failed pick, after the controlled cooldown
      pick = () => Promise.resolve("/Users/a/shop2");
      await u.click(choose);
      screen.getByText(i18n.t("welcome.folder_chosen"));
      await check();
    });
    it("Home with the native picker, after a failed pick", async () => {
      stubIpc(() => Promise.reject(new Error("denied")));
      managed();
      const u = userEvent.setup();
      await u.click(plusButton());
      await u.click(screen.getByRole("button", { name: (name) => name.startsWith(`${i18n.t("ctx.folder_label")}:`) }));
      await u.click(screen.getByRole("button", { name: i18n.t("ctx.choose") }));
      screen.getByText(i18n.t("newtask.picker_failed"));
      // Also the picker's cooldown (#242): Choose folder… disabled, with the wait reason.
      screen.getByText(i18n.t("newtask.picker_wait"));
      await check();
    });
    it("AI services, legacy bridge without models", async () => {
      const { task } = managed({});
      act(() => task(first).frame(info));
      await rail("ai_services");
      await check();
    });
    it("Home", async () => {
      managed();
      await userEvent.setup().click(plusButton());
      screen.getByRole("heading", { level: 1, name: i18n.t("home.title") });
      await check();
    });
    it("Home with a draft, Send ready", async () => {
      managed();
      const u = userEvent.setup();
      await u.click(plusButton());
      await u.click(screen.getByRole("button", { name: new RegExp(i18n.t("home.suggest.sort.title")) }));
      await check();
    });
    it("Home, two tasks open", async () => {
      managed(choice, [initial, other]);
      await userEvent.setup().click(plusButton());
      expect(document.querySelector("[data-home-full]")).toHaveTextContent(i18n.t("home.full"));
      await check();
    });
    it("Home, folder and Safety popover", async () => {
      managed();
      const u = userEvent.setup();
      await u.click(plusButton());
      await u.click(screen.getByRole("button", { name: (name) => name.startsWith(`${i18n.t("ctx.folder_label")}:`) }));
      screen.getByRole("dialog");
      await check();
    });
    it("Home, typed-path popover with the empty-path error", async () => {
      managed({ ...choice, recent_folders: [] });
      const u = userEvent.setup();
      await u.click(plusButton());
      await u.click(screen.getByRole("button", { name: (name) => name.startsWith(`${i18n.t("ctx.folder_label")}:`) }));
      await u.click(screen.getByRole("button", { name: i18n.t("ctx.use_path") }));
      screen.getByRole("alert");
      await check();
    });
    it("Home, model popover", async () => {
      managed();
      const u = userEvent.setup();
      await u.click(plusButton());
      await u.click(screen.getByRole("button", { name: (name) => name.startsWith(`${i18n.t("model.chip_label")}:`) }));
      screen.getByRole("dialog");
      await check();
    });
    it("Home, model error", async () => {
      const { management } = managed();
      const u = userEvent.setup();
      await u.click(plusButton());
      await u.type(screen.getByRole("textbox", { name: i18n.t("chat.input_label") }), "hello{Enter}");
      act(() => management().frame({ type: "rejected", reason: "model_not_offered" }));
      screen.getByText(i18n.t("ai.error.model_not_offered"));
      await check();
    });
    it("Home, open-tasks list (two tasks, one working)", async () => {
      const { task } = managed(choice, [initial, other]);
      act(() => task(first).frame(info));
      act(() => task(first).frame({ type: "turn_started" }));
      act(() => task(second).frame({ ...info, folder: "~/งานบัญชี" }));
      await userEvent.setup().click(plusButton());
      expect(document.querySelectorAll("[data-open-task]")).toHaveLength(2);
      await check();
    });
    it("Home, open-tasks list filtered, then with no match", async () => {
      const { task } = managed(choice, [initial, other]);
      act(() => task(first).frame(info));
      act(() => task(second).frame({ ...info, folder: "~/Downloads" }));
      const u = userEvent.setup();
      await u.click(plusButton());
      const box = screen.getByRole("textbox", { name: i18n.t("home.tasks.search") });
      await u.type(box, "down");
      expect(document.querySelectorAll("[data-open-task]")).toHaveLength(1);
      await check();
      await u.type(box, "zzz");
      expect(document.querySelector("[data-home-tasks-none]")).not.toBeNull();
      await check();
    });
    it("Home, no open task (empty line, history line)", async () => {
      managed(choice, []);
      expect(document.querySelector("[data-home-tasks-empty]")).not.toBeNull();
      await check();
    });
    it("Home, no AI service set up (the note with its action)", async () => {
      managed({ ...choice, models: [], default_model: null }, []);
      expect(document.querySelector("[data-home-noservice]")).not.toBeNull();
      await check();
    });
    it("a task's locked chip and its popover", async () => {
      const { task } = managed();
      act(() => task(first).frame(info));
      await userEvent.setup().click(screen.getByRole("button", { name: new RegExp(`${i18n.t("ctx.locked_chip")}$`) }));
      screen.getByRole("dialog");
      await check();
    });
    it.each(TURN_FAILURE_REASONS)("failed reply bubble: %s", async (reason) => {
      const { task } = managed();
      act(() => task(first).frame(info));
      for (const frame of [{ type: "turn_started" }, { type: "text", text: "Hello" }, { type: "turn_failed", reason }, { type: "turn_ended", stop_reason: "error" }]) {
        act(() => task(first).frame(frame));
      }
      screen.getAllByText(i18n.t(`err.${reason}.title`));
      await check();
    });
    it.each([["chatgpt", GPT.id], ["claude_code", CLAUDE.id], ["deepseek", "deepseek-v4"]])("sign-in error card for %s (command, app or key wording)", async (provider, model) => {
      const { task } = managed();
      act(() => task(first).frame({ ...info, provider, model }));
      for (const frame of [{ type: "turn_started" }, { type: "turn_failed", reason: "sign_in_required" }, { type: "turn_ended", stop_reason: "error" }]) {
        act(() => task(first).frame(frame));
      }
      // A key service (no sign-in command) says "key" in its title too (M3).
      screen.getByRole("region", { name: i18n.t(provider === "deepseek" ? "err.sign_in_required.title_key" : "err.sign_in_required.title") });
      await check();
    });
    it("error card action: Home with the model picker open", async () => {
      const { task } = managed();
      act(() => task(first).frame(info));
      for (const frame of [{ type: "turn_started" }, { type: "turn_failed", reason: "usage_limit" }, { type: "turn_ended", stop_reason: "error" }]) {
        act(() => task(first).frame(frame));
      }
      await press(i18n.t("err.new_task"));
      screen.getByRole("dialog");
      await check();
    });
    it("offline: banner, header chip and a refused Send (task and Home)", async () => {
      const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      try {
        const { task } = managed();
        act(() => task(first).frame(info));
        act(() => { window.dispatchEvent(new Event("offline")); });
        expect(document.querySelector("[data-offline-banner]")).not.toBeNull();
        expect(screen.getByRole("button", { name: i18n.t("chat.send") })).toHaveAttribute("aria-disabled", "true");
        await check();
        await userEvent.setup().click(plusButton());
        expect(document.querySelector('[data-task-action="send"]')).toHaveAttribute("aria-disabled", "true");
        await check();
      } finally {
        online.mockRestore();
      }
    });
    it("Thinking", async () => {
      const { task } = managed();
      act(() => task(first).frame(info));
      act(() => task(first).frame({ type: "turn_started" }));
      await check();
    });
  });
});
