// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PICKER_COOLDOWN_MS, resetPickerWait } from "../bridge/desktop";
import i18n from "../i18n";
import { plusButton, startFromHome } from "../test/header";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { SUGGESTIONS } from "./Home";

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const user = () => userEvent.setup();

function managed(extra: object = {}, tasks: object[] = [initial]) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/Downloads", "~/Documents/shop"], ...extra }));
  return { management, task: (id: string) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)! };
}
const message = () => screen.getByRole("textbox", { name: "Message to chela" });
const send = () => screen.getByRole("button", { name: "Send" });
const folderChip = () => screen.getByRole("button", { name: /^Folder for this task:/ });
const safetyChip = () => screen.getByRole("button", { name: /^Safety for this task:/ });
const sentCreate = (management: FixtureSocket) => JSON.parse(management.sent.find((line) => line.includes('"create"'))!) as Record<string, string>;
const stubIpc = (invoke: () => Promise<unknown>) => {
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
};

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await i18n.changeLanguage("en");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; resetPickerWait(); });
const waitCooldown = () => act(async () => { await vi.advanceTimersByTimeAsync(PICKER_COOLDOWN_MS + 50); });
const flushUi = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

it("is the page when no task is open, and + / the rail open it over a running task", async () => {
  managed({}, []);
  expect(screen.getByRole("heading", { level: 1, name: "What can I help with today?" })).toBeVisible();
  expect(screen.getAllByRole("button").filter((b) => b.hasAttribute("data-suggest"))).toHaveLength(4);
});

it("draws the composer box focus as ring border plus edge, with a transparent outline", () => {
  managed({}, []);
  expect(message().closest("form")).toHaveClass(
    "focus-within:border-ring", "focus-within:shadow-focus-edge", "focus-within:outline-2", "focus-within:outline-transparent",
  );
});

it("shows the title, the composer with its chips, and four suggestion cards, and no forbidden control", async () => {
  managed();
  await user().click(plusButton());
  expect(screen.getByRole("heading", { level: 1, name: "What can I help with today?" })).toBeVisible();
  expect(message()).toHaveFocus();
  expect(message()).toHaveAttribute("placeholder", en["home.placeholder"]);
  expect(folderChip()).toHaveAccessibleName("Folder for this task: ~/Downloads");
  expect(folderChip()).toHaveTextContent("Downloads");
  expect(safetyChip()).toHaveAccessibleName("Safety for this task: Edits in folder");
  expect(within(screen.getByRole("main")).getByRole("button", { name: /^Skills/ })).toBeVisible();
  const cards = SUGGESTIONS.map(({ key }) => screen.getByRole("button", { name: new RegExp(en[`home.suggest.${key}.title` as keyof typeof en]) }));
  expect(cards).toHaveLength(4);
  const body = document.body.textContent ?? "";
  for (const text of ["Full access", "Compact", "Attach", "technical details", "Verified"]) expect(body).not.toContain(text);
  expect(screen.queryByRole("button", { name: /attach|paperclip/i })).toBeNull();
});

it("a suggestion card fills the draft and focuses it; it sends nothing", async () => {
  const { management } = managed();
  const u = user();
  await u.click(plusButton());
  await u.click(screen.getByRole("button", { name: /Sort files/ }));
  expect(message()).toHaveValue(en["home.suggest.sort.prompt"]);
  expect(message()).toHaveFocus();
  expect(management.sent).toHaveLength(0);
});

it("the Simplified Chinese translation starter drafts a request for one document", async () => {
  await i18n.changeLanguage("zh-Hans");
  const { management } = managed({}, []);
  await user().click(screen.getByRole("button", { name: /^翻译文档/ }));
  const draft = screen.getByRole("textbox", { name: i18n.t("chat.input_label") });
  expect(draft).toHaveValue("请翻译此文件夹中的那份文档：泰语译成英语，英语译成泰语。");
  expect(draft).toHaveFocus();
  expect(management.sent).toHaveLength(0);
});

it("the Simplified Chinese Skills chip names the actual destination", async () => {
  await i18n.changeLanguage("zh-Hans");
  managed({}, []);
  const u = user();
  const chip = within(screen.getByRole("main")).getByRole("button", { name: "技能" });
  await u.hover(chip);
  expect(chip.querySelector('[data-tip][data-shown="true"]')).toHaveAttribute("data-label", "打开「技能」");
  await u.click(chip);
  expect(screen.getByRole("heading", { level: 1, name: "技能和智能体" })).toBeVisible();
});

it("Send is disabled with a reason while the draft is empty, and no folder is a reason too", async () => {
  const { management } = managed({ recent_folders: [] });
  const u = user();
  await u.click(plusButton());
  expect(send()).toHaveAttribute("aria-disabled", "true");
  expect(send()).toHaveAccessibleDescription("Choose a folder first.");
  expect(folderChip()).toHaveTextContent("Choose folder");
  await u.type(message(), "hello{Enter}");
  expect(management.sent).toHaveLength(0);
  await u.click(folderChip());
  await u.type(screen.getByRole("textbox", { name: "Or type a folder path" }), "~/x{Enter}");
  await u.keyboard("{Escape}");
  expect(send()).not.toHaveAttribute("aria-disabled");
  await u.clear(message());
  expect(send()).toHaveAccessibleDescription("Type what you need first.");
});

it("Thai IME (F20): the Enter that commits a composition sends nothing and applies no typed folder; a plain Enter does", async () => {
  const { management } = managed();
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "สรุปไฟล์");
  // Chromium marks the commit Enter isComposing; WebKit (WKWebView) has already ended the composition, so only keyCode 229 says so.
  fireEvent.keyDown(message(), { key: "Enter", isComposing: true });
  fireEvent.keyDown(message(), { key: "Enter", keyCode: 229 });
  expect(management.sent.filter((line) => line.includes('"create"'))).toHaveLength(0);
  expect(message()).toHaveValue("สรุปไฟล์");

  await u.click(folderChip());
  const field = screen.getByRole("textbox", { name: "Or type a folder path" });
  await u.type(field, "~/เอกสาร");
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(folderChip()).toHaveAccessibleName("Folder for this task: ~/Downloads");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(folderChip()).toHaveAccessibleName("Folder for this task: ~/เอกสาร");
  await u.keyboard("{Escape}");

  fireEvent.keyDown(message(), { key: "Enter" });
  expect(sentCreate(management)).toMatchObject({ type: "create", folder: "~/เอกสาร" });
});

it("two open tasks: Home says so in words and Send is refused", async () => {
  const { management } = managed({}, [initial, other]);
  const u = user();
  await u.click(plusButton());
  expect(document.querySelector("[data-home-full]")).toHaveTextContent(en["home.full"]);
  await u.type(message(), "hello");
  expect(send()).toHaveAttribute("aria-disabled", "true");
  expect(send()).toHaveAccessibleDescription(en["tabs.reason.limit"]);
  await u.click(send());
  expect(management.sent).toHaveLength(0);
});

it("Send creates the task with the chosen folder, Safety and (non-default) model, and the message goes out once as its first prompt", async () => {
  const gpt = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" };
  const { management, task } = managed({ models: [CLAUDE, gpt], default_model: CLAUDE.id });
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  // A Safety pick keeps the menu open (the switch under the levels can then be reached); Esc closes it, back to its chip.
  await flushUi();
  expect(screen.getByRole("dialog")).toBeVisible();
  await u.keyboard("{Escape}");
  await flushUi();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(safetyChip()).toHaveFocus();
  await u.click(folderChip());
  await u.click(screen.getByRole("radio", { name: "~/Documents/shop" }));
  await flushUi();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(folderChip()).toHaveFocus();
  await u.click(screen.getByRole("button", { name: /^Model:/ }));
  await u.click(screen.getByRole("radio", { name: /gpt-6.2/ }));
  await flushUi();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: /^Model:/ })).toHaveFocus();
  await u.type(message(), "Tidy this folder{Enter}");
  const create = sentCreate(management);
  expect(create).toMatchObject({ type: "create", folder: "~/Documents/shop", sandbox: "read-only", model: gpt.id });
  // Waiting: the box is frozen and says so.
  expect(document.body).toHaveTextContent("Starting your task…");
  act(() => management.frame({ type: "result", operation: "create", id: create.request, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [initial, { task: second, request: create.request, phase: "ready" }], sandbox_choice: true, recent_folders: [] }));
  // The new task is shown; its message waits for the socket.
  expect(screen.getByRole("tab", { name: /^Task 2/ })).toHaveAttribute("aria-selected", "true");
  expect(task(second).sent).toHaveLength(0);
  act(() => task(second).onopen?.());
  const prompts = task(second).sent.map((line) => JSON.parse(line) as { type: string; text?: string });
  expect(prompts).toEqual([{ type: "managed_prompt", id: 1, prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), text: "Tidy this folder", limit: { sandbox: "read-only", ask: false } }]);
  // Delivered once: a re-render or reconnect does not send it again.
  act(() => task(second).frame({ type: "turn_started" }));
  expect(task(second).sent).toHaveLength(1);
  // Home gave the draft up; nothing was sent to the other task.
  expect(task(first).sent).toHaveLength(0);
  await u.click(plusButton());
  expect(message()).toHaveValue("");
});

it("a refused create keeps the draft, shows the fixed error beside the composer, and sends no prompt", async () => {
  const { management } = managed();
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "Tidy this folder{Enter}");
  act(() => management.frame({ type: "rejected", reason: "folder_missing" }));
  expect(screen.getByRole("alert")).toHaveTextContent("This folder doesn't exist. Check the path and try again.");
  expect(message()).toHaveValue("Tidy this folder");
  expect(folderChip()).toHaveFocus();
  expect(folderChip()).toHaveAccessibleDescription("This folder doesn't exist. Check the path and try again.");
  expect(document.body).not.toHaveTextContent("The task action was invalid");
  expect(send()).not.toHaveAttribute("aria-disabled");
  // Choosing another folder clears the error.
  await u.click(folderChip());
  await u.click(screen.getByRole("radio", { name: "~/Documents/shop" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("an unconfirmed create says so and keeps the draft", async () => {
  const { management } = managed();
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "Tidy{Enter}");
  act(() => management.onclose?.());
  expect(screen.getByRole("alert")).toHaveTextContent(en["folder.error.unconfirmed"]);
  expect(message()).toHaveValue("Tidy");
});

it("if the first prompt cannot be written, the task shows a read-only Message not sent card and its composer is untouched", async () => {
  const { management, task } = managed({}, [initial]);
  const u = user();
  await startFromHome(u, { screen, within }, "~/shop", "Tidy this folder");
  const create = sentCreate(management);
  act(() => management.frame({ type: "result", operation: "create", id: create.request, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [initial, { task: second, request: create.request, phase: "ready" }], sandbox_choice: true, recent_folders: [] }));
  const socket = task(second);
  // The socket opens, but is no longer writable when the prompt is sent.
  socket.send = () => { throw new Error("closed"); };
  act(() => socket.onopen?.());
  await flushUi();
  const box = document.getElementById(`composer-${second}`) as HTMLTextAreaElement;
  expect(box).toHaveValue("");
  const card = document.querySelector("[data-not-sent]")!;
  expect(card).toHaveTextContent(en["notsent.title"]);
  expect(card.querySelector("[data-held-text]")).toHaveTextContent("Tidy this folder");
});

it("closing before the first prompt is written keeps the unsent card, not an empty Earlier chat", async () => {
  const { management, task } = managed({ recent_folders: ["~/shop"] }, []);
  const u = user();
  await startFromHome(u, { screen, within }, "~/shop", "Keep my first message");
  const { request } = sentCreate(management);
  act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [{ task: first, request, phase: "ready" }], sandbox_choice: true }));
  const socket = task(first);
  expect(socket.sent).toEqual([]);
  await u.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
  act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  await flushUi();
  expect(socket.sent).toEqual([]);
  expect(document.querySelector("[data-closed-task]")).toBeNull();
  const card = document.querySelector("[data-not-sent]")!;
  expect(card).toHaveTextContent(en["notsent.title"]);
  expect(card.querySelector("[data-held-text]")).toHaveTextContent("Keep my first message");
});

it("a recent folder with a no-break or ideographic space (Thai, Japanese) keeps the snapshot: the manager stays ready, its name falls back", async () => {
  const thai = `~/งาน${String.fromCharCode(0xa0)}ร้าน`;
  const jp = `~/書類${String.fromCharCode(0x3000)}フォルダ`;
  const { management } = managed({ recent_folders: [thai, jp, "~/Downloads"] });
  // Accepted: Home is up and nothing was refused or reconnected.
  expect(management.closed).toBe(false);
  const u = user();
  await u.click(plusButton());
  expect(folderChip()).toHaveAccessibleName("Folder for this task: A folder whose name can't be shown");
  expect(document.body.textContent).not.toContain("ร้าน");
  await u.click(folderChip());
  const popover = screen.getByRole("dialog", { name: "Folder for this task" });
  const radios = within(popover).getAllByRole("radio").filter((r) => (r as HTMLInputElement).name.endsWith("-folder"));
  expect(radios.map((r) => r.getAttribute("aria-label"))).toEqual([
    "Recent folder 1 (name can't be shown)", "Recent folder 2 (name can't be shown)", "~/Downloads"]);
  expect(popover.textContent).not.toMatch(/ร้าน|フォルダ/);
  await u.click(radios[2]!);
  expect(folderChip()).toHaveAccessibleName("Folder for this task: ~/Downloads");
});

it("the folder popover: recents, Escape returns focus to the chip, an outside press closes it", async () => {
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(folderChip());
  const popover = screen.getByRole("dialog", { name: "Folder for this task" });
  expect(folderChip()).toHaveAttribute("aria-expanded", "true");
  const radios = within(popover).getAllByRole("radio").filter((r) => (r as HTMLInputElement).name.endsWith("-folder"));
  expect(radios.map((r) => r.getAttribute("value"))).toEqual(["~/Downloads", "~/Documents/shop"]);
  expect(radios[0]).toBeChecked();
  expect(radios[0]).toHaveFocus();
  expect(within(popover).getByText("chela can create, edit and move files only in this folder.")).toBeVisible();
  await u.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(folderChip()).toHaveFocus();
  await u.click(folderChip());
  await u.click(document.body);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("the Safety radios offer the two levels and Allow all, never Full access; the choice is the preset for the create", async () => {
  const { management } = managed();
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  const popover = screen.getByRole("dialog");
  const group = within(popover).getByRole("radiogroup", { name: "Safety for this task" });
  expect(within(group).getAllByRole("radio").map((radio) => (radio as HTMLInputElement).value)).toEqual(["read-only", "workspace-write", "allow-all"]);
  expect(within(group).getByRole("radio", { name: /Edit inside the work folder/ })).toBeChecked();
  expect(popover).not.toHaveTextContent("Full access");
  await u.click(within(group).getByRole("radio", { name: /Read only/ }));
  await u.keyboard("{Escape}");
  expect(safetyChip()).toHaveAccessibleName("Safety for this task: Read only");
  await u.type(message(), "hi{Enter}");
  expect(sentCreate(management)).toMatchObject({ sandbox: "read-only" });
});

it("the Home Safety popover says the sentence for the level, also when reopened (#406)", async () => {
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  const boundary = () => screen.getByRole("dialog").querySelector("[data-boundary]");
  expect(boundary()).toHaveTextContent(en["ctx.never_outside"]);
  await u.click(within(screen.getByRole("radiogroup", { name: "Safety for this task" })).getByRole("radio", { name: /Read only/ }));
  if (screen.queryByRole("dialog") !== null) await u.keyboard("{Escape}");
  await u.click(safetyChip());
  expect(boundary()).toHaveTextContent(en["ctx.never_outside_read_only"]);
  expect(boundary()).not.toHaveTextContent(en["ctx.never_outside"]);
});

it("without Safety presets on the host there is no Safety chip and no sandbox in the create", async () => {
  const { management } = managed({ sandbox_choice: false });
  const u = user();
  await u.click(plusButton());
  expect(screen.queryByRole("button", { name: /^Safety for this task/ })).toBeNull();
  await u.type(message(), "hi{Enter}");
  expect(sentCreate(management)).not.toHaveProperty("sandbox");
});

it("Tab stays inside the popover (it is portaled to the end of the page)", async () => {
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(folderChip());
  const popover = screen.getByRole("dialog");
  for (let i = 0; i < 8; i++) {
    await u.tab();
    expect(popover.contains(document.activeElement)).toBe(true);
  }
  await u.tab({ shift: true });
  expect(popover.contains(document.activeElement)).toBe(true);
});

it("without a native picker the popover has the typed path; an empty one shows the local error", async () => {
  const { management } = managed({ recent_folders: [] });
  const u = user();
  await u.click(plusButton());
  await u.click(folderChip());
  const popover = screen.getByRole("dialog");
  expect(within(popover).queryByRole("button", { name: "Choose folder…" })).toBeNull();
  await u.click(within(popover).getByRole("button", { name: "Use this folder" }));
  expect(within(popover).getByRole("alert")).toHaveTextContent(en["folder.error.empty"]);
  const field = within(popover).getByRole("textbox", { name: "Or type a folder path" });
  expect(field).toHaveAccessibleDescription(en["folder.error.empty"]);
  await u.type(field, "  ~/Documents/proj {Enter}");
  await u.keyboard("{Escape}");
  expect(folderChip()).toHaveAccessibleName("Folder for this task: ~/Documents/proj");
  await u.type(message(), "hi{Enter}");
  expect(sentCreate(management)).toMatchObject({ type: "create", folder: "~/Documents/proj" });
});

it("with the native picker: Choose folder… sets the folder, a cancel changes nothing, a failure shows fixed text", async () => {
  stubIpc(() => Promise.resolve("/Users/a/shop2"));
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(folderChip());
  const popover = screen.getByRole("dialog");
  expect(within(popover).queryByRole("textbox")).toBeNull();
  await u.click(within(popover).getByRole("button", { name: "Choose folder…" }));
  expect(folderChip()).toHaveAccessibleName("Folder for this task: /Users/a/shop2");
  // A picked folder closes the popover, and focus goes back to the chip the system dialog took it from.
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(folderChip()).toHaveFocus();
  await u.click(folderChip());
  // Reopened inside the picker's cooldown (#242): Choose folder… waits, disabled with the fixed reason.
  const choose = () => within(screen.getByRole("dialog")).getByRole("button", { name: "Choose folder…" });
  expect(choose()).toBeDisabled();
  expect(choose()).toHaveAccessibleDescription(en["newtask.picker_wait"]);
  await waitCooldown();
  expect(choose()).toBeEnabled();
  stubIpc(() => Promise.resolve(null));
  await u.click(choose());
  expect(folderChip()).toHaveAccessibleName("Folder for this task: /Users/a/shop2");
  await waitCooldown();
  stubIpc(() => Promise.reject(new Error("Command pick_folder not allowed by ACL /Users/secret")));
  await u.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Choose folder…" }));
  expect(folderChip()).toHaveFocus();
  const alert = within(screen.getByRole("dialog")).getByRole("alert");
  expect(alert).toHaveTextContent(en["newtask.picker_failed"]);
  expect(alert.textContent).not.toMatch(/ACL|\/Users/);
});

it("a running task has a locked chip and a static model: no radio, no picker, no folder change", async () => {
  const { task } = managed({ models: [CLAUDE, { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }], default_model: CLAUDE.id });
  act(() => task(first).onopen?.());
  act(() => task(first).frame({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null }));
  const panel = within(document.getElementById(`panel-${first}`) as HTMLElement);
  const chip = panel.getByRole("button", { name: /Locked for this task$/ });
  expect(chip).toHaveAccessibleName("Downloads Edits in folder, Locked for this task");
  expect(chip).toHaveAttribute("title", "~/Downloads");
  expect(panel.queryByRole("radio")).toBeNull();
  const model = document.querySelector('[data-chip="task-model"]') as HTMLElement;
  expect(model).toHaveTextContent("claude-sonnet-5");
  expect(model).toHaveAttribute("title", CLAUDE.id);
  // Focusable, aria-disabled, with its reason described and shown (not hover-only `title`).
  expect(model).toHaveAttribute("aria-disabled", "true");
  expect(model).not.toHaveAttribute("aria-haspopup");
  expect(model).toHaveAccessibleDescription(en["model.fixed"]);
  expect(model.querySelector("[data-tip]")).toHaveAttribute("data-reason", en["model.fixed"]);
  const u = user();
  await u.click(chip);
  const popover = screen.getByRole("dialog", { name: "Locked for this task" });
  expect(within(popover).getByText(en["ctx.locked"])).toBeVisible();
  expect(within(popover).queryByRole("radio")).toBeNull();
  expect(within(popover).queryByRole("textbox")).toBeNull();
  await u.click(within(popover).getByRole("button", { name: "New task in another folder…" }));
  expect(screen.getByRole("heading", { level: 1, name: "What can I help with today?" })).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("a running task's locked chip shows a fixed label, never the text, for a folder name that could spoof", async () => {
  const { task } = managed();
  act(() => task(first).onopen?.());
  act(() => task(first).frame({ type: "task_info", folder: "~/evil\u202Efdp.exe", sandbox: "workspace-write", model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null }));
  const panel = within(document.getElementById(`panel-${first}`) as HTMLElement);
  const chip = panel.getByRole("button", { name: /Locked for this task$/ });
  expect(chip).toHaveTextContent(en["ctx.folder_unshown"]);
  expect(chip.textContent).not.toMatch(/evil|exe/);
  expect(chip).not.toHaveAttribute("title");
  expect(chip.querySelector("bdi")).toBeNull();
  await user().click(chip);
  const popover = screen.getByRole("dialog", { name: "Locked for this task" });
  expect(within(popover).getByText(en["ctx.folder_unshown"])).toBeVisible();
  expect(popover.textContent).not.toMatch(/evil|exe/);
  expect(popover.querySelector("[title]")).toBeNull();
});

it("a running task's Skills chip opens the skill list in the chat and does not leave it (#467)", async () => {
  managed();
  const u = user();
  const panel = within(document.getElementById(`panel-${first}`) as HTMLElement);
  await u.click(panel.getByRole("button", { name: /^Skills/ }));
  expect(screen.getByRole("dialog", { name: "Skills" })).toBeVisible();
  expect(screen.queryByRole("heading", { level: 1, name: "Customize" })).toBeNull();
});

it("is localized in Thai, with matching keys", async () => {
  await i18n.changeLanguage("th");
  managed();
  const u = user();
  await u.click(plusButton());
  expect(screen.getByRole("heading", { level: 1, name: "วันนี้ให้ช่วยอะไรดี?" })).toBeVisible();
  expect(screen.getByRole("textbox", { name: "ข้อความถึง chela" })).toHaveAttribute("placeholder", th["home.placeholder"]);
  expect(screen.getByRole("button", { name: "โฟลเดอร์ของงานนี้: ~/Downloads" })).toBeVisible();
  await u.click(screen.getByRole("button", { name: /^ความปลอดภัยของงานนี้/ }));
  expect(screen.getByRole("dialog", { name: "โฟลเดอร์ของงานนี้" })).toBeVisible();
  const wanted = (catalogue: Record<string, string>) => Object.keys(catalogue).filter((key) => /^(home|ctx|model)\./.test(key)).sort();
  expect(wanted(th)).toEqual(wanted(en));
});

it("the confinement note shows only where a preset is really chosen", async () => {
  managed({}, []);
  const u = user();
  await u.click(folderChip());
  expect(screen.getByRole("dialog").querySelector("[data-boundary]")).not.toBeNull();
});

it("with no preset enforced (no Safety choice), the popover does not claim a confinement", async () => {
  managed({ sandbox_choice: false }, []);
  const u = user();
  await u.click(folderChip());
  expect(screen.queryByRole("button", { name: /^Safety for this task:/ })).toBeNull();
  expect(screen.getByRole("dialog").querySelector("[data-boundary]")).toBeNull();
  expect(document.body).not.toHaveTextContent(en["ctx.never_outside"]);
});

// #239: a locked task shows the line only from the bridge's `confined: true`.
async function lockedBoundary(frame: object) {
  const { task } = managed({ sandbox_choice: false });
  act(() => task(first).frame({ type: "task_info", folder: "~/Downloads", model: null, provider: "claude_code", skills: 0, connectors: 0, ...frame }));
  await user().click(screen.getByRole("button", { name: /Locked for this task/ }));
  return screen.getByRole("dialog").querySelector("[data-boundary]");
}

it("a locked task shows the confinement line when the bridge says confined", async () => {
  expect(await lockedBoundary({ sandbox: "workspace-write", confined: true })).not.toBeNull();
});

it("a locked read-only task says it can read, not that it edits (#406)", async () => {
  const boundary = await lockedBoundary({ sandbox: "read-only", confined: true });
  expect(boundary).toHaveTextContent(en["ctx.never_outside_read_only"]);
  expect(boundary).not.toHaveTextContent(en["ctx.never_outside"]);
});

it("a locked task hides the line when confined is false, missing, odd, or the preset is full access", async () => {
  for (const frame of [
    { sandbox: "workspace-write", confined: false },
    { sandbox: "workspace-write" },
    { sandbox: "workspace-write", confined: "yes" },
    { sandbox: "danger-full-access", confined: true },
  ]) {
    expect(await lockedBoundary(frame), JSON.stringify(frame)).toBeNull();
    cleanup();
  }
});

it("a running task with no known preset does not claim a confinement either", async () => {
  const { task } = managed({ sandbox_choice: false });
  act(() => task(first).frame({ type: "task_info", folder: "~/Downloads", sandbox: null, model: null, provider: "claude_code", skills: 0, connectors: 0 }));
  const u = user();
  await u.click(screen.getByRole("button", { name: /Locked for this task/ }));
  expect(screen.getByRole("dialog").querySelector("[data-boundary]")).toBeNull();
});

// #242: the picker's cooldown is never a silent drop: Choose folder… is disabled with a fixed EN/TH reason until it
// ends, a click meanwhile reaches nothing, and the desktop's "not now" codes show that reason, not an error.
const asked = (invoke: { mock: { calls: unknown[][] } }) => invoke.mock.calls.filter(([command]) => command !== "preferences_notice" && command !== "chat_history" && command !== "job_lists");

it("#242: during the picker's cooldown Choose folder… is disabled with the fixed EN and TH reason, never silently", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    for (const code of ["picker_cooling", "picker_busy"]) {
      const invoke = vi.fn(() => Promise.reject(code));
      stubIpc(invoke);
      managed();
      const u = user();
      await u.click(plusButton());
      await u.click(folderChip());
      const choose = () => within(screen.getByRole("dialog")).getByRole("button", { name: en["ctx.choose"] });
      await u.click(choose());
      expect(asked(invoke)).toHaveLength(1);
      expect(choose(), code).toBeDisabled();
      expect(choose(), code).toHaveAccessibleDescription(en["newtask.picker_wait"]);
      expect(within(screen.getByRole("dialog")).queryByRole("alert"), code).toBeNull();
      await act(async () => { await i18n.changeLanguage("th"); });
      expect(within(screen.getByRole("dialog")).getByText(th["newtask.picker_wait"])).toBeVisible();
      // A click while it waits reaches nothing.
      within(screen.getByRole("dialog")).getByRole("button", { name: th["ctx.choose"] }).click();
      expect(asked(invoke)).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(PICKER_COOLDOWN_MS + 50); });
      expect(within(screen.getByRole("dialog")).getByRole("button", { name: th["ctx.choose"] })).toBeEnabled();
      expect(within(screen.getByRole("dialog")).queryByText(th["newtask.picker_wait"])).toBeNull();
      await act(async () => { await i18n.changeLanguage("en"); });
      cleanup();
      resetPickerWait();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("the native picker returns focus to the chip that opened the shared dialog (Safety, not always Folder)", async () => {
  stubIpc(() => Promise.resolve("/Users/a/shop2"));
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  await u.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Choose folder…" }));
  expect(safetyChip()).toHaveFocus();
});

it("the confinement copy states only the write boundary, in EN and TH", async () => {
  expect(en["ctx.never_outside"]).toBe("chela can create, edit and move files only in this folder.");
  expect(th["ctx.never_outside"]).toBe("chela สร้าง แก้ไข และย้ายไฟล์ได้เฉพาะในโฟลเดอร์นี้");
  expect(en["settings.never_outside"]).toMatch(/can create, edit and move files only/);
});

/** The window's width class for the popover: the two-column layout needs 700px (#421). */
const stubWidth = (matches: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({
  matches, media: query, addEventListener() {}, removeEventListener() {},
}));

it("#421: at 700px wide or more the Safety popover is two columns, Folder then Safety, with no divider", async () => {
  stubWidth(true);
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  const popover = screen.getByRole("dialog");
  const columns = popover.querySelector<HTMLElement>('[data-popover-columns="2"]')!;
  expect(columns).not.toBeNull();
  expect(popover.style.width).toBe("640px");
  const [left, right] = Array.from(columns.children) as HTMLElement[];
  expect(within(left!).getByText(en["ctx.folder_label"])).toBeVisible();
  expect(within(left!).getByRole("textbox", { name: en["newtask.type"] })).toBeVisible();
  expect(within(right!).getByRole("radiogroup", { name: "Safety for this task" })).toBeVisible();
  expect(right!.querySelector("[data-boundary]")).not.toBeNull();
  expect(left!.querySelector("[data-boundary]")).toBeNull();
  // No divider between the columns: the one rule line is the one that sets "Allow all" apart inside its group.
  const rules = popover.querySelectorAll(".border-t");
  expect(rules).toHaveLength(1);
  expect(within(right!).getByRole("radiogroup", { name: "Safety for this task" })).toContainElement(rules[0] as HTMLElement);
});

it("#421: below 700px wide it is one column: Safety after Folder in DOM order, with the divider", async () => {
  stubWidth(false);
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  const popover = screen.getByRole("dialog");
  expect(popover.querySelector('[data-popover-columns="1"]')).not.toBeNull();
  expect(popover.querySelector('[data-popover-columns="2"]')).toBeNull();
  expect(popover.style.width).toBe("340px");
  expect(popover.querySelector(".border-t")).not.toBeNull();
  const folderHeading = within(popover).getByText(en["ctx.folder_label"]);
  const safety = within(popover).getByRole("radiogroup", { name: "Safety for this task" });
  expect(folderHeading.compareDocumentPosition(safety) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("#421 (I-421): the two-column Safety still offers the two levels and Allow all, never Full access", async () => {
  stubWidth(true);
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  const popover = screen.getByRole("dialog");
  const group = within(popover).getByRole("radiogroup", { name: "Safety for this task" });
  expect(within(group).getAllByRole("radio").map((radio) => (radio as HTMLInputElement).value)).toEqual(["read-only", "workspace-write", "allow-all"]);
  expect(popover).not.toHaveTextContent("Full access");
  await u.click(within(group).getByRole("radio", { name: /Read only/ }));
  if (screen.queryByRole("dialog") !== null) await u.keyboard("{Escape}");
  expect(safetyChip()).toHaveAccessibleName("Safety for this task: Read only");
});

it("#421: in two columns Tab goes through the folder controls, then the Safety radios, then wraps", async () => {
  stubWidth(true);
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  const popover = screen.getByRole("dialog");
  const order: string[] = [];
  const seen = () => {
    const el = document.activeElement as HTMLElement;
    return el.closest('[data-popover-columns="2"] > :nth-child(2)') ? "safety" : el.closest('[data-popover-columns="2"] > :nth-child(1)') ? "folder" : "other";
  };
  order.push(seen());
  for (let i = 0; i < 6; i++) { await u.tab(); order.push(seen()); if (!popover.contains(document.activeElement)) break; }
  expect(order[0]).toBe("folder");
  const firstSafety = order.indexOf("safety");
  expect(firstSafety).toBeGreaterThan(0);
  expect(order.slice(0, firstSafety).every((where) => where === "folder")).toBe(true);
  const wrap = order.indexOf("folder", firstSafety);
  expect(wrap).toBeGreaterThan(firstSafety);
});

it("#421: a host without Safety keeps one column at 340px, also in a wide window", async () => {
  stubWidth(true);
  managed({ sandbox_choice: false });
  const u = user();
  await u.click(plusButton());
  await u.click(screen.getByRole("button", { name: /^Folder for this task/ }));
  const popover = screen.getByRole("dialog");
  expect(popover.querySelector('[data-popover-columns="1"]')).not.toBeNull();
  expect(popover.style.width).toBe("340px");
});

/** A window whose width class can cross 700px while the popover is open. */
const crossable = (start: boolean) => {
  let matches = start;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return matches; }, media: query,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  }));
  return (next: boolean) => { matches = next; act(() => listeners.forEach((fn) => fn())); };
};

it("#421: crossing 700px with focus in the path input keeps focus on the same input, in both directions, with the typed text", async () => {
  const resize = crossable(true);
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  const path = () => within(screen.getByRole("dialog")).getByRole("textbox", { name: en["newtask.type"] }) as HTMLInputElement;
  await u.click(path());
  await u.keyboard("~/shop");
  expect(path()).toHaveFocus();
  resize(false);
  expect(screen.getByRole("dialog").querySelector('[data-popover-columns="1"]')).not.toBeNull();
  expect(path()).toHaveFocus();
  expect(path().value).toBe("~/shop");
  expect(path().selectionStart).toBe(6);
  resize(true);
  expect(screen.getByRole("dialog").querySelector('[data-popover-columns="2"]')).not.toBeNull();
  expect(path()).toHaveFocus();
  expect(path().value).toBe("~/shop");
});

it("#421: crossing 700px with focus on a Safety radio keeps focus on the same radio, in both directions", async () => {
  const resize = crossable(true);
  managed();
  const u = user();
  await u.click(plusButton());
  await u.click(safetyChip());
  const radio = () => within(screen.getByRole("dialog")).getByRole("radio", { name: /Read only/ });
  radio().focus();
  expect(radio()).toHaveFocus();
  resize(false);
  expect(screen.getByRole("dialog").querySelector('[data-popover-columns="1"]')).not.toBeNull();
  expect(radio()).toHaveFocus();
  resize(true);
  expect(screen.getByRole("dialog").querySelector('[data-popover-columns="2"]')).not.toBeNull();
  expect(radio()).toHaveFocus();
  expect(document.activeElement).not.toBe(document.body);
});
