// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PICKER_COOLDOWN_MS, resetPickerWait } from "../bridge/desktop";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import { App } from "../App";
import { ManagedApp } from "../ManagedApp";
import { createTaskStore } from "../bridge/store";
import { FixtureSocket } from "../test/fixture-socket";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import ja from "../i18n/ja.json";

const first = "0000000000000001";
const initial = { task: first, request: null, phase: "ready" };
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const GPT = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" };
const prefs = (extra: object = {}) => ({ language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: true, ...extra });
const info = { type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: GPT.id, provider: "chatgpt" };

function setup({ preferences = prefs() as object | null, sandboxChoice = true, models = [CLAUDE, GPT] as object[], taskInfo = info as object } = {}) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: sandboxChoice,
    models, default_model: models.length > 0 ? CLAUDE.id : null, ...(preferences && { preferences }),
  }));
  const taskSocket = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => taskSocket.onopen?.());
  act(() => taskSocket.frame(taskInfo));
  return { management, snapshot: (next: object) => act(() => management.frame({ type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: sandboxChoice, models: [CLAUDE, GPT], default_model: CLAUDE.id, preferences: next })) };
}
const saves = (management: FixtureSocket) =>
  management.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((c) => c.type === "preferences");
const answer = (management: FixtureSocket, disposition: string) => act(() => management.frame({
  type: "result", operation: "preferences", id: saves(management).at(-1)!.request, disposition,
}));
const dialog = () => screen.getByRole("dialog");
const click = (name: string) => userEvent.setup().click(screen.getByRole("button", { name }));
const heading = (name: string) => screen.getByRole("heading", { level: 1, name });

beforeEach(async () => {
  localStorage.clear();
  await i18n.changeLanguage("en");
});

it("does not show when the host says it is not the first run", () => {
  setup({ preferences: prefs({ first_run: false }) });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows on first run as a labelled modal dialog over the mounted task", () => {
  setup();
  expect(dialog()).toHaveAttribute("aria-modal", "true");
  expect(screen.getByRole("dialog", { name: "Welcome to chela" })).toBe(dialog());
  expect(screen.getByText("Step 1 of 4")).toBeVisible();
  // The task stays mounted behind it (inert, so unreachable).
  expect(document.getElementById(`panel-${first}`)).not.toBeNull();
});

it("shows nothing when the host cannot save preferences", () => {
  setup({ preferences: null });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("never shows on the single-task CLI page", () => {
  render(<App store={createTaskStore()} token="tok" open={() => new FixtureSocket() as unknown as WebSocket} />);
  expect(screen.queryByRole("dialog")).toBeNull();
});

const next = (u: ReturnType<typeof userEvent.setup>) =>
  u.click(screen.getByRole("button", { name: i18n.language === "th" ? th["welcome.continue"] : "Continue" }));

it("walks the four steps with Continue and Back, moving focus to each heading", async () => {
  setup();
  const u = userEvent.setup();
  // Step 0: language, a bilingual title, and four big radios.
  expect(heading("Choose your language · เลือกภาษา")).toHaveFocus();
  expect(heading("Choose your language · เลือกภาษา")).toHaveAccessibleDescription("Step 1 of 4");
  expect(within(dialog()).getAllByRole("radio").map((r) => r.getAttribute("value"))).toEqual(["en", "th", "ja", "zh-Hans"]);
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();

  await next(u);
  expect(heading("Connect an AI service")).toHaveFocus();
  expect(screen.getByText("Step 2 of 4")).toBeVisible();
  // Step 1: a row per account service in the catalog (Claude Code, ChatGPT), the honest note, nothing that pretends.
  expect(within(dialog()).getAllByRole("listitem")).toHaveLength(2);
  expect(within(dialog()).getByText(en["welcome.ai_honest"])).toBeVisible();
  expect(within(dialog()).queryByRole("button", { name: /sign in|add key|test|verify/i })).toBeNull();
  expect(within(dialog()).queryByRole("textbox")).toBeNull();
  expect(within(dialog()).queryByText(/verified|connected|usage/i)).toBeNull();
  expect(screen.getByRole("button", { name: "Back" })).toBeVisible();

  await next(u);
  expect(heading("Choose a work folder")).toHaveFocus();
  expect(screen.getByText("Step 3 of 4")).toBeVisible();
  expect(within(dialog()).getByText("~/shop")).toBeVisible();
  expect(within(dialog()).getByText(/You can pick a different folder for each task later/)).toBeVisible();
  expect(within(dialog()).queryByText(/\d+ items?/)).toBeNull(); // no item count
  expect(within(dialog()).queryByRole("button", { name: /change|choose|browse/i })).toBeNull();

  await next(u);
  expect(heading("What may chela do in that folder?")).toHaveFocus();
  expect(screen.getByText("Step 4 of 4")).toBeVisible();
  const radios = within(dialog()).getAllByRole("radio");
  expect(radios.map((r) => r.getAttribute("value"))).toEqual(["read-only", "workspace-write"]); // no Full access
  expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  expect(screen.getByRole("button", { name: "Get started" })).toBeVisible();

  await u.click(screen.getByRole("button", { name: "Back" }));
  expect(heading("Choose a work folder")).toHaveFocus();
  await u.click(screen.getByRole("button", { name: "Back" }));
  expect(heading("Connect an AI service")).toHaveFocus();
  await u.click(screen.getByRole("button", { name: "Back" }));
  expect(heading("Choose your language · เลือกภาษา")).toHaveFocus();
});

it("step 0 switches every string live, and the choice is saved once with Get started", async () => {
  const { management } = setup();
  const u = userEvent.setup();
  await u.click(within(dialog()).getByRole("radio", { name: /ภาษาไทย/ }));
  expect(i18n.language).toBe("th");
  expect(screen.getByRole("button", { name: th["welcome.continue"] })).toBeVisible();
  expect(screen.getByText("ขั้นที่ 1 จาก 4")).toBeVisible();
  expect(saves(management)).toEqual([]); // held: saving now would create preferences.json and close the Welcome
  expect(localStorage.getItem("lang")).toBeNull(); // a reload mid-flow starts from the previous language
  expect(screen.getByRole("dialog")).toBeVisible();
  await u.click(screen.getByRole("button", { name: th["welcome.continue"] }));
  expect(heading(th["welcome.ai_title"])).toHaveFocus();
  await u.click(within(dialog()).getByRole("button", { name: th["welcome.back"] }));
  await u.click(within(dialog()).getByRole("radio", { name: /English/ }));
  expect(i18n.language).toBe("en");
  await u.click(within(dialog()).getByRole("radio", { name: /ภาษาไทย/ }));
  for (let i = 0; i < 4; i++) await u.click(screen.getByRole("button", { name: i === 3 ? th["welcome.start"] : th["welcome.continue"] }));
  const sent = saves(management);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ language: "th", sandbox: null, model: null });
  expect(localStorage.getItem("lang")).toBeNull(); // not until the host accepts it (#395)
  answer(management, "accepted");
  expect(localStorage.getItem("lang")).toBe("th"); // remembered only now
});

it("Skip saves the language picked in step 0", async () => {
  const { management } = setup();
  const u = userEvent.setup();
  await u.click(within(dialog()).getByRole("radio", { name: /ภาษาไทย/ }));
  await u.click(screen.getByRole("button", { name: th["welcome.skip"] }));
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ language: "th" });
  expect(localStorage.getItem("lang")).toBeNull();
  answer(management, "accepted");
  expect(localStorage.getItem("lang")).toBe("th");
});

it("a refused first-run save leaves no language cached and the screen in the saved language (#395)", async () => {
  const { management } = setup();
  const u = userEvent.setup();
  await u.click(within(dialog()).getByRole("radio", { name: /ภาษาไทย/ }));
  await u.click(screen.getByRole("button", { name: th["welcome.skip"] }));
  answer(management, "denied");
  await waitFor(() => expect(i18n.language).toBe("en"));
  expect(localStorage.getItem("lang")).toBeNull();
});

it("Esc after a step 0 pick also remembers it, and an earlier language survives the unfinished pick", async () => {
  localStorage.setItem("lang", "en");
  const { management } = setup();
  const u = userEvent.setup();
  await u.click(within(dialog()).getByRole("radio", { name: /ภาษาไทย/ }));
  expect(localStorage.getItem("lang")).toBe("en");
  await u.keyboard("{Escape}");
  expect(localStorage.getItem("lang")).toBe("en");
  answer(management, "accepted");
  expect(localStorage.getItem("lang")).toBe("th");
});

it("step 1: Continue works with no service at all (an empty catalog and an unknown task), and the API keys sit behind a disclosure", async () => {
  const { management } = setup({ models: [], taskInfo: { ...info, model: null, provider: "other" } });
  const u = userEvent.setup();
  await next(u);
  expect(within(dialog()).queryAllByRole("listitem")).toHaveLength(0);
  expect(within(dialog()).getByText(en["welcome.ai_none"])).toBeVisible();
  const toggle = within(dialog()).getByRole("button", { name: en["welcome.ai_keys"] });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  await u.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  // Only the note: no link, no address to copy, never a key field.
  expect(within(dialog()).getByText(en["ai.keys.note"])).toBeVisible();
  expect(within(dialog()).queryByRole("textbox")).toBeNull();
  expect(within(dialog()).queryByRole("link")).toBeNull();
  expect(within(dialog()).queryByText(/github\.com|documented at this address/)).toBeNull();
  const continueButton = screen.getByRole("button", { name: "Continue" });
  expect(continueButton).toBeEnabled();
  expect(continueButton).not.toHaveAttribute("aria-disabled");
  await u.click(continueButton);
  expect(heading("Choose a work folder")).toHaveFocus();
  expect(saves(management)).toEqual([]);
});

it("navigating the steps saves nothing", async () => {
  const { management } = setup();
  const u = userEvent.setup();
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Back" }));
  expect(saves(management)).toEqual([]);
});

it("Home really offers another folder (the sentence in step 2 is true)", async () => {
  setup({ preferences: prefs({ first_run: false }) });
  const u = userEvent.setup();
  await u.click(plusButton());
  await u.click(screen.getByRole("button", { name: /^Folder for this task:/ }));
  expect(screen.getByRole("radio", { name: "~/shop" })).toBeVisible();
  expect(screen.getByPlaceholderText("~/Documents/my-project")).toBeVisible();
});

it("Get started sends the preferences once with the Safety choice from step 3, then closes", async () => {
  const { management, snapshot } = setup();
  const u = userEvent.setup();
  for (let i = 0; i < 3; i++) await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  await u.click(screen.getByRole("radio", { name: /Edit/ }));
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(saves(management)).toHaveLength(0); // radio clicks inside Welcome do not save on their own
  await u.click(screen.getByRole("button", { name: "Get started" }));
  const sent = saves(management);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ language: null, sandbox: "read-only", model: null });
  expect(screen.queryByRole("dialog")).toBeNull();
  // The host's accepted save clears first_run: it stays closed.
  snapshot(prefs({ sandbox: "read-only", first_run: false }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(saves(management)).toHaveLength(1);
});

it("Skip on any step sends the current values once, without a Safety choice, and closes", async () => {
  const { management } = setup();
  await click("Skip");
  const sent = saves(management);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ language: null, sandbox: null, model: null });
  expect(screen.queryByRole("dialog")).toBeNull();
});

async function pickReadOnly() {
  const u = userEvent.setup();
  for (let i = 0; i < 3; i++) await u.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.getByRole("radio", { name: /Edit/ })).toBeChecked();
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(screen.getByRole("radio", { name: /Read only/ })).toBeChecked();
  return u;
}
async function presetInSettings(u: ReturnType<typeof userEvent.setup>) {
  await u.click(screen.getByRole("button", { name: "Settings" }));
  await u.click(screen.getByRole("tab", { name: "Safety" }));
  return screen.getByRole("radio", { name: /Read only/ });
}

it("Skip after choosing Safety in step 3 undoes the pick: session preset restored, {} saved once", async () => {
  const { management } = setup();
  const u = await pickReadOnly();
  await u.click(screen.getByRole("button", { name: "Skip" }));
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ sandbox: null });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await presetInSettings(u)).not.toBeChecked();
  expect(screen.getByRole("radio", { name: /Edit/ })).toBeChecked();
});

it("Esc after choosing Safety in step 3 undoes the pick the same way", async () => {
  const { management } = setup();
  const u = await pickReadOnly();
  await u.keyboard("{Escape}");
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ sandbox: null });
  expect(await presetInSettings(u)).not.toBeChecked();
});

it("Get started keeps the pick for the session and saves it", async () => {
  const { management } = setup();
  const u = await pickReadOnly();
  await u.click(screen.getByRole("button", { name: "Get started" }));
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ sandbox: "read-only" });
  expect(await presetInSettings(u)).toBeChecked();
});

it("Esc is Skip, once", async () => {
  const { management } = setup();
  await userEvent.setup().keyboard("{Escape}");
  expect(saves(management)).toHaveLength(1);
  expect(screen.queryByRole("dialog")).toBeNull();
  await userEvent.setup().keyboard("{Escape}");
  expect(saves(management)).toHaveLength(1);
});

it.each([{ isComposing: true }, { isComposing: false, keyCode: 229 }])("Esc during IME composition does not skip (%o)", async (ime) => {
  const { management } = setup();
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...ime });
  act(() => { document.activeElement!.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(false);
  expect(dialog()).toBeInTheDocument();
  expect(saves(management)).toHaveLength(0);
  // The guard is only for composition: a plain Esc right after still skips, once.
  await userEvent.setup().keyboard("{Escape}");
  expect(saves(management)).toHaveLength(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("closes for this session when the save fails", async () => {
  const { management } = setup();
  await click("Skip");
  const request = saves(management).at(-1)!.request;
  act(() => management.frame({ type: "result", operation: "preferences", id: request, disposition: "rejected" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("traps Tab inside the dialog and makes the page behind it inert", async () => {
  setup();
  const u = userEvent.setup();
  expect(document.querySelector("[inert]")).not.toBeNull();
  // Step 0: heading, the language radio, Continue, Skip. Tab forward from the last wraps to the first.
  const last = screen.getByRole("button", { name: "Skip" });
  last.focus();
  await u.tab();
  expect(dialog().contains(document.activeElement)).toBe(true);
  expect(document.activeElement).toBe(within(dialog()).getByRole("radio", { name: /English/ }));
  await u.tab({ shift: true });
  expect(document.activeElement).toBe(last);
  heading("Choose your language · เลือกภาษา").focus();
  await u.tab({ shift: true });
  expect(document.activeElement).toBe(last);
});

it.each([["ja", "日本語", "スキップ", "{ArrowRight}{ArrowRight}"], ["zh-Hans", "简体中文", "跳过", "{ArrowLeft}"]] as const)(
  "keeps the %s radio focused through Tab wrap and saves only on Escape", async (lang, endonym, skip, keys) => {
    const { management } = setup();
    const u = userEvent.setup();
    await u.tab();
    expect(within(dialog()).getByRole("radio", { name: /English/ })).toHaveFocus();
    await u.keyboard(keys);
    const selected = within(dialog()).getByRole("radio", { name: new RegExp(endonym) });
    expect(selected).toBeChecked();
    expect(selected).toHaveFocus();
    await u.tab({ shift: true });
    expect(within(dialog()).getByRole("button", { name: skip })).toHaveFocus();
    await u.tab();
    expect(selected).toHaveFocus();
    expect(saves(management)).toEqual([]);
    expect(localStorage.getItem("lang")).toBeNull();
    await u.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(saves(management)).toMatchObject([{ language: lang }]);
    expect(localStorage.getItem("lang")).toBeNull();
    answer(management, "accepted");
    expect(localStorage.getItem("lang")).toBe(lang);
  },
);

it("is translated: Thai labels, step count and buttons", async () => {
  await i18n.changeLanguage("th");
  setup();
  expect(screen.getByRole("dialog", { name: "ยินดีต้อนรับสู่ chela" })).toBeVisible();
  expect(screen.getByText("ขั้นที่ 1 จาก 4")).toBeVisible();
  expect(screen.getByRole("button", { name: "ข้าม" })).toBeVisible();
  expect(screen.getByRole("button", { name: "ต่อไป" })).toBeVisible();
});

// Step 2's native folder picker (desktop only): it records the folder; Get started starts the task.
const ipc = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete ipc.__TAURI_INTERNALS__; resetPickerWait(); });
const stubIpc = (invoke: () => Promise<unknown>) => { ipc.__TAURI_INTERNALS__ = { invoke }; };
const second = "0000000000000002";
const creates = (management: FixtureSocket) =>
  management.sent.map((line) => JSON.parse(line) as Record<string, string>).filter((c) => c.type === "create");
async function toStep2() {
  const u = userEvent.setup();
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Continue" }));
  return u;
}
async function pickIn(u: ReturnType<typeof userEvent.setup>) {
  await u.click(within(dialog()).getByRole("button", { name: "Choose a folder…" }));
}

it("step 2 has no picker without the desktop shell (browser)", async () => {
  setup();
  await toStep2();
  expect(within(dialog()).queryByRole("button", { name: "Choose a folder…" })).toBeNull();
  expect(within(dialog()).queryByText(en["welcome.choose_hint"])).toBeNull();
});

it("step 2 picker only records the folder: it is shown and announced, and nothing is sent", async () => {
  const invoke = vi.fn().mockResolvedValue("/Users/a/shop2");
  stubIpc(invoke);
  const { management } = setup();
  const u = await toStep2();
  const choose = within(dialog()).getByRole("button", { name: "Choose a folder…" });
  expect(choose).toHaveAccessibleDescription(en["welcome.choose_hint"]);
  await pickIn(u);
  expect(invoke).toHaveBeenCalledWith("pick_folder");
  expect(within(dialog()).getByText("/Users/a/shop2")).toBeVisible();
  expect(within(dialog()).getByRole("status")).toHaveTextContent(en["welcome.folder_chosen"]);
  expect(management.sent).toEqual([]);
  // Moving through the steps still sends nothing.
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Back" }));
  expect(management.sent).toEqual([]);
});

it("Get started creates the task once, in the picked folder, with the step-3 Safety choice, then shows it", async () => {
  stubIpc(() => Promise.resolve("/Users/a/shop2"));
  const { management } = setup();
  const u = await toStep2();
  await pickIn(u);
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(within(dialog()).getByRole("radio", { name: /Read only/ }));
  expect(creates(management)).toEqual([]);
  await u.click(screen.getByRole("button", { name: "Get started" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  const sent = creates(management);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ type: "create", folder: "/Users/a/shop2", sandbox: "read-only" });
  expect(sent[0]).not.toHaveProperty("model");
  // The preferences save waits for the create (one command at a time), then goes out once.
  act(() => management.frame({ type: "result", operation: "create", id: sent[0]!.request, disposition: "accepted" }));
  act(() => management.frame({
    type: "snapshot", tasks: [initial, { task: second, request: sent[0]!.request, phase: "starting" }], recent_folders: ["~/shop2", "~/shop"],
    sandbox_choice: true, models: [CLAUDE, GPT], default_model: CLAUDE.id, preferences: prefs({ first_run: false }),
  }));
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ sandbox: "read-only" });
  expect(creates(management)).toHaveLength(1);
  expect(screen.getByRole("tab", { name: /Task 2/ })).toHaveAttribute("aria-selected", "true");
});

it("a Home send in the gap after the Welcome's create receipt takes neither its folder nor its follow (by request id)", async () => {
  stubIpc(() => Promise.resolve("/Users/a/shop2"));
  const { management } = setup();
  const u = await toStep2();
  await pickIn(u);
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Get started" }));
  const welcome = creates(management)[0]!;
  act(() => management.frame({ type: "result", operation: "create", id: welcome.request, disposition: "accepted" }));
  // The receipt is in, the snapshot is not: Home starts another task, in its own folder (the recent one), and sends its message.
  const preferences = management.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((c) => c.type === "preferences");
  for (const save of preferences) act(() => management.frame({ type: "result", operation: "preferences", id: save.request, disposition: "accepted" }));
  await u.click(plusButton());
  await u.type(screen.getByRole("textbox", { name: "Message to chela" }), "Tidy");
  await u.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(creates(management)).toHaveLength(2));
  const home = creates(management)[1]!;
  act(() => management.frame({ type: "result", operation: "create", id: home.request, disposition: "accepted" }));
  const third = "0000000000000003";
  act(() => management.frame({
    type: "snapshot", tasks: [{ task: second, request: welcome.request, phase: "starting" }, { task: third, request: home.request, phase: "starting" }],
    recent_folders: ["~/shop2"], sandbox_choice: true, models: [CLAUDE, GPT], default_model: CLAUDE.id, preferences: prefs({ first_run: false }),
  }));
  const tabs = screen.getAllByRole("tab");
  expect(tabs).toHaveLength(2);
  // Each task keeps the folder of its own start, and the later start is the one shown.
  expect(tabs[0]).toHaveTextContent(/· shop2/);
  expect(tabs[1]).toHaveTextContent(/· shop(?!2)/);
  expect(tabs[1]).toHaveAttribute("aria-selected", "true");
});

it("step 2 shows a fixed label for a launch folder whose name could spoof, instead of dropping the row", async () => {
  setup({ taskInfo: { ...info, folder: "~/evil\u202Efdp.exe" } });
  await toStep2();
  const row = dialog().querySelector("[data-welcome-folder]") as HTMLElement;
  expect(row).toHaveTextContent(en["ctx.folder_unshown"]);
  expect(row.textContent).not.toMatch(/evil|exe/);
  expect(row).not.toHaveAttribute("title");
  expect(row.querySelector("bdi")).toBeNull();
});

it("a picked folder whose name could spoof shows the fixed label, and the create still gets the picked path", async () => {
  const picked = "/Users/a/evil\u202Efdp.exe";
  stubIpc(() => Promise.resolve(picked));
  const { management } = setup();
  const u = await toStep2();
  await pickIn(u);
  const row = dialog().querySelector("[data-welcome-folder]") as HTMLElement;
  expect(row).toHaveTextContent(en["ctx.folder_unshown"]);
  expect(row.textContent).not.toMatch(/evil|exe/);
  expect(row).not.toHaveAttribute("title");
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Get started" }));
  expect(creates(management)).toHaveLength(1);
  expect(creates(management)[0]).toMatchObject({ type: "create", folder: picked });
});

it("Get started without a pick in step 2 creates no task", async () => {
  stubIpc(() => Promise.resolve(null));
  const { management } = setup();
  const u = await toStep2();
  await pickIn(u); // cancelled
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Get started" }));
  expect(creates(management)).toEqual([]);
});

it.each(["Skip", "Escape"])("after a pick, %s creates no task (save nothing new)", async (how) => {
  stubIpc(() => Promise.resolve("/Users/a/shop2"));
  const { management } = setup();
  const u = await toStep2();
  await pickIn(u);
  if (how === "Skip") await u.click(screen.getByRole("button", { name: "Skip" }));
  else await u.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(creates(management)).toEqual([]);
  expect(screen.getByRole("tab", { name: /Task 1/ })).toHaveAttribute("aria-selected", "true");
});

it("step 2 picker: cancel changes nothing", async () => {
  stubIpc(() => Promise.resolve(null));
  const { management } = setup();
  const u = await toStep2();
  await pickIn(u);
  expect(management.sent).toEqual([]);
  expect(within(dialog()).queryByRole("alert")).toBeNull();
  expect(within(dialog()).getByText("~/shop")).toBeVisible();
  expect(within(dialog()).getByRole("status")).toHaveTextContent("");
});

it("step 2 picker: a failure shows the fixed text (no path, no system text) and records nothing", async () => {
  stubIpc(() => Promise.reject(new Error("not allowed by ACL /Users/secret")));
  const { management } = setup();
  const u = await toStep2();
  const choose = within(dialog()).getByRole("button", { name: "Choose a folder…" });
  await pickIn(u);
  const alert = within(dialog()).getByRole("alert");
  expect(alert).toHaveTextContent(en["welcome.picker_failed"]);
  expect(alert.textContent).not.toMatch(/ACL|\/Users/);
  // The cooldown reason follows while the button waits (#242).
  expect(choose).toHaveAccessibleDescription(
    `${en["welcome.choose_hint"]} ${en["welcome.picker_failed"]} ${en["newtask.picker_wait"]}`,
  );
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Get started" }));
  expect(creates(management)).toEqual([]);
});

it("step 2 picker copy is translated to Thai", async () => {
  stubIpc(() => Promise.resolve("/Users/a/shop2"));
  setup();
  await act(async () => { await i18n.changeLanguage("th"); });
  const u = userEvent.setup();
  await u.click(screen.getByRole("button", { name: th["welcome.continue"] }));
  await u.click(screen.getByRole("button", { name: th["welcome.continue"] }));
  const d = screen.getByRole("dialog");
  expect(within(d).getByText(th["welcome.choose_hint"])).toBeVisible();
  await u.click(within(d).getByRole("button", { name: th["newtask.choose"] }));
  expect(within(d).getByRole("status")).toHaveTextContent(th["welcome.folder_chosen"]);
});

// Settings › About › Replay setup: reopens the overlay for this session. UI-only, it never starts a task.
async function openReplay() {
  const u = userEvent.setup();
  await u.click(screen.getByRole("button", { name: "Settings" }));
  await u.click(screen.getByRole("tab", { name: "About" }));
  const replay = screen.getByRole("button", { name: "Replay" });
  await u.click(replay);
  return { u, replay };
}

it("Replay setup is offered in About only where preferences can be saved", async () => {
  setup({ preferences: null });
  await userEvent.setup().click(screen.getByRole("button", { name: "Settings" }));
  await userEvent.setup().click(screen.getByRole("tab", { name: "About" }));
  expect(screen.queryByRole("button", { name: "Replay" })).toBeNull();
});

it("Replay gives focus back to the Replay button even when it was activated without taking focus", async () => {
  setup({ preferences: prefs({ first_run: false }) });
  const u = userEvent.setup();
  await u.click(screen.getByRole("button", { name: "Settings" }));
  await u.click(screen.getByRole("tab", { name: "About" }));
  const replay = screen.getByRole("button", { name: "Replay" });
  expect(replay).not.toHaveFocus();
  fireEvent.click(replay); // no focus move, like a programmatic or assistive activation
  expect(dialog()).toBeVisible();
  await u.keyboard("{Escape}");
  expect(replay).toHaveFocus();
});

it("Replay reopens the four steps from step 0, sends nothing on Skip, and gives focus back to Replay", async () => {
  const { management } = setup({ preferences: prefs({ first_run: false }) });
  expect(screen.queryByRole("dialog")).toBeNull();
  const { u, replay } = await openReplay();
  expect(dialog()).toHaveAttribute("aria-modal", "true");
  expect(heading("Choose your language · เลือกภาษา")).toHaveFocus();
  expect(screen.getByText("Step 1 of 4")).toBeVisible();
  await next(u);
  await next(u);
  expect(heading("Choose a work folder")).toHaveFocus();
  await u.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(management.sent.map((line) => JSON.parse(line).type)).not.toContain("create");
  expect(saves(management)).toEqual([]); // nothing was changed: nothing to save
  expect(replay).toHaveFocus();
  expect(document.querySelector("[inert]")).toBeNull();
});

it("Replay never starts a task, even after a folder was picked elsewhere, and saves only what changed", async () => {
  stubIpc(() => Promise.resolve("/Users/a/shop2"));
  const { management } = setup({ preferences: prefs({ first_run: false }) });
  const { u } = await openReplay();
  await next(u);
  await next(u);
  expect(within(dialog()).queryByRole("button", { name: "Choose a folder…" })).toBeNull(); // nothing would use the folder
  await next(u);
  await u.click(within(dialog()).getByRole("radio", { name: /Read only/ }));
  await u.click(screen.getByRole("button", { name: "Get started" }));
  expect(creates(management)).toEqual([]);
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ sandbox: "read-only" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("Replay in Thai: the button, the dialog and the step count are translated", async () => {
  await i18n.changeLanguage("th");
  setup({ preferences: prefs({ first_run: false }) });
  const u = userEvent.setup();
  await u.click(screen.getByRole("button", { name: th["rail.settings"] }));
  await u.click(screen.getByRole("tab", { name: th["settings.tab.about"] }));
  await u.click(screen.getByRole("button", { name: th["settings.replay_button"] }));
  expect(screen.getByRole("dialog", { name: th["welcome.label"] })).toBeVisible();
  expect(screen.getByText("ขั้นที่ 1 จาก 4")).toBeVisible();
});

it.each(["en", "th"] as const)("step 1 with an API-key service in the catalog (%s): no row, link or address for it, only the note", async (lang) => {
  await i18n.changeLanguage(lang);
  setup({ models: [CLAUDE, GPT, { id: "api/gpt-6", provider: "openai" }] });
  const u = userEvent.setup();
  await next(u);
  const text = lang === "th" ? th : en;
  expect(within(dialog()).getAllByRole("listitem")).toHaveLength(2); // Claude Code and ChatGPT only
  await u.click(within(dialog()).getByRole("button", { name: text["welcome.ai_keys"] }));
  expect(within(dialog()).getByText(text["ai.keys.note"])).toBeVisible();
  expect(within(dialog()).queryByText(text["ai.provider.openai"])).toBeNull();
  expect(within(dialog()).queryByRole("link")).toBeNull();
  expect(within(dialog()).queryByText(/github\.com/)).toBeNull();
});

// #242: after a pick the button waits out the picker's cooldown, disabled with the fixed reason,
// then comes back on its own; a "not now" refusal from the desktop is shown the same way.
it("step 2 picker: disabled with the fixed reason during the cooldown, then enabled again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    stubIpc(() => Promise.reject("picker_cooling"));
    setup();
    const u = await toStep2();
    const choose = within(dialog()).getByRole("button", { name: "Choose a folder…" });
    await pickIn(u);
    expect(choose).toBeDisabled();
    expect(within(dialog()).getByText(en["newtask.picker_wait"])).toBeVisible();
    expect(choose).toHaveAccessibleDescription(`${en["welcome.choose_hint"]} ${en["newtask.picker_wait"]}`);
    // Not a failure: no alert.
    expect(within(dialog()).queryByRole("alert")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(PICKER_COOLDOWN_MS + 50); });
    expect(choose).toBeEnabled();
    expect(within(dialog()).queryByText(en["newtask.picker_wait"])).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("a first run with a host language (the Setup choice) opens in it, pre-selected, and Skip saves it", async () => {
  const { management } = setup({ preferences: prefs({ language: "ja" }) });
  await waitFor(() => expect(i18n.language).toBe("ja"));
  expect(within(dialog()).getByRole("radio", { name: /日本語/ })).toBeChecked();
  await userEvent.setup().click(screen.getByRole("button", { name: ja["welcome.skip"] }));
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ language: "ja" });
});

it("a first run with a host language: Get started saves it too", async () => {
  const { management } = setup({ preferences: prefs({ language: "ja" }) });
  await waitFor(() => expect(i18n.language).toBe("ja"));
  const u = userEvent.setup();
  for (let i = 0; i < 4; i++) await u.click(screen.getByRole("button", { name: i === 3 ? ja["welcome.start"] : ja["welcome.continue"] }));
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ language: "ja" });
});

it("a sidebar toggle made before the first snapshot writes nothing during Welcome, and rides in Welcome's own first save", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => { const socket = new FixtureSocket(); sockets.set(url, socket); return socket as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const u = userEvent.setup();
  await u.keyboard("{Control>}b{/Control}");
  expect(document.querySelector("[data-sidebar]")).toHaveAttribute("data-sidebar", "collapsed");
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true, models: [CLAUDE, GPT], default_model: CLAUDE.id, preferences: prefs(),
  }));
  // Welcome is still up, and nothing was written (a write would create the file and end the first run).
  expect(screen.getByRole("dialog", { name: "Welcome to chela" })).toBeVisible();
  expect(saves(management)).toHaveLength(0);
  await u.click(screen.getByRole("button", { name: "Skip" }));
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ sidebar_collapsed: true });
});
