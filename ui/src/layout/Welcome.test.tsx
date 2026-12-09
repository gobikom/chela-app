// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { App } from "../App";
import { ManagedApp } from "../ManagedApp";
import { createTaskStore } from "../bridge/store";
import { FixtureSocket } from "../test/fixture-socket";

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

it("the new-task dialog really offers another folder (the sentence in step 2 is true)", async () => {
  setup({ preferences: prefs({ first_run: false }) });
  await click("New task");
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
