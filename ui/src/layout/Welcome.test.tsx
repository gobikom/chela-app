// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import { App } from "../App";
import { ManagedApp } from "../ManagedApp";
import { createTaskStore } from "../bridge/store";
import { FixtureSocket } from "../test/fixture-socket";
import en from "../i18n/en.json";
import th from "../i18n/th.json";

const first = "0000000000000001";
const initial = { task: first, request: null, phase: "ready" };
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const GPT = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" };
const prefs = (extra: object = {}) => ({ language: null, sandbox: null, model: null, model_reset: false, first_run: true, ...extra });
const info = { type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: GPT.id, provider: "chatgpt" };

function setup({ preferences = prefs() as object | null, sandboxChoice = true } = {}) {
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
    models: [CLAUDE, GPT], default_model: CLAUDE.id, ...(preferences && { preferences }),
  }));
  const taskSocket = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => taskSocket.onopen?.());
  act(() => taskSocket.frame(info));
  return { management, snapshot: (next: object) => act(() => management.frame({ type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: sandboxChoice, models: [CLAUDE, GPT], default_model: CLAUDE.id, preferences: next })) };
}
const saves = (management: FixtureSocket) =>
  management.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((c) => c.type === "preferences");
const dialog = () => screen.getByRole("dialog", { name: "Welcome to chela" });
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
  expect(screen.getByText("Step 1 of 3")).toBeVisible();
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

it("walks the three steps with Continue and Back, moving focus to each heading", async () => {
  setup();
  const u = userEvent.setup();
  expect(heading("Connect an AI service")).toHaveFocus();
  expect(heading("Connect an AI service")).toHaveAccessibleDescription("Step 1 of 3");
  // Step 1: the real service rows, the honest note, no sign-in buttons.
  const rows = within(dialog()).getAllByRole("listitem");
  expect(rows.length).toBe(2);
  expect(within(dialog()).getByText("chela app can't check sign-in or usage yet.")).toBeVisible();
  expect(within(dialog()).queryByRole("button", { name: /sign in|add key/i })).toBeNull();
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();

  await u.click(screen.getByRole("button", { name: "Continue" }));
  expect(heading("Your work folder")).toHaveFocus();
  expect(screen.getByText("Step 2 of 3")).toBeVisible();
  expect(within(dialog()).getByText("~/shop")).toBeVisible();
  expect(within(dialog()).getByText(/You can pick another one when you start a new task/)).toBeVisible();
  expect(within(dialog()).queryByRole("button", { name: /change|choose|browse/i })).toBeNull();

  await u.click(screen.getByRole("button", { name: "Continue" }));
  expect(heading("What can chela do?")).toHaveFocus();
  expect(screen.getByText("Step 3 of 3")).toBeVisible();
  const radios = within(dialog()).getAllByRole("radio");
  expect(radios.map((r) => r.getAttribute("value"))).toEqual(["read-only", "workspace-write"]); // no Full access
  expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();

  await u.click(screen.getByRole("button", { name: "Back" }));
  expect(heading("Your work folder")).toHaveFocus();
  await u.click(screen.getByRole("button", { name: "Back" }));
  expect(heading("Connect an AI service")).toHaveFocus();
});

it("navigating the steps saves nothing", async () => {
  const { management } = setup();
  const u = userEvent.setup();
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
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Continue" }));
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
  await u.click(screen.getByRole("button", { name: "Continue" }));
  await u.click(screen.getByRole("button", { name: "Continue" }));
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
  const inside = () => within(dialog()).getAllByRole("button");
  expect(document.querySelector("[inert]")).not.toBeNull();
  // Step 1: heading, copy buttons, Skip, Continue. Tab forward from the last wraps to the first.
  const last = screen.getByRole("button", { name: "Continue" });
  last.focus();
  await u.tab();
  expect(dialog().contains(document.activeElement)).toBe(true);
  expect(document.activeElement).toBe(inside()[0]);
  await u.tab({ shift: true });
  expect(document.activeElement).toBe(last);
  heading("Connect an AI service").focus();
  await u.tab({ shift: true });
  expect(document.activeElement).toBe(last);
});

it("is translated: Thai labels, step count and buttons", async () => {
  await i18n.changeLanguage("th");
  setup();
  expect(screen.getByRole("dialog", { name: "ยินดีต้อนรับสู่ chela" })).toBeVisible();
  expect(screen.getByText("ขั้นที่ 1 จาก 3")).toBeVisible();
  expect(screen.getByRole("button", { name: "ข้าม" })).toBeVisible();
  expect(screen.getByRole("button", { name: "ต่อไป" })).toBeVisible();
});

// Step 2's native folder picker (desktop only): it records the folder; Get started starts the task.
const ipc = window as unknown as { __TAURI_INTERNALS__?: unknown };
afterEach(() => { delete ipc.__TAURI_INTERNALS__; });
const stubIpc = (invoke: () => Promise<unknown>) => { ipc.__TAURI_INTERNALS__ = { invoke }; };
const second = "0000000000000002";
const creates = (management: FixtureSocket) =>
  management.sent.map((line) => JSON.parse(line) as Record<string, string>).filter((c) => c.type === "create");
async function toStep2() {
  const u = userEvent.setup();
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
  expect(choose).toHaveAccessibleDescription(`${en["welcome.choose_hint"]} ${en["welcome.picker_failed"]}`);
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
  const d = screen.getByRole("dialog");
  expect(within(d).getByText(th["welcome.choose_hint"])).toBeVisible();
  await u.click(within(d).getByRole("button", { name: th["newtask.choose"] }));
  expect(within(d).getByRole("status")).toHaveTextContent(th["welcome.folder_chosen"]);
});
