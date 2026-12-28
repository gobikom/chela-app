// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { plusButton } from "../test/header";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

const first = "0000000000000001";
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const PREFS = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false };
const EDIT = { sandbox: "workspace-write", ask: false };
const ALL = { sandbox: "allow-all", ask: false };

function managed() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({
    type: "snapshot", tasks: [{ task: first, request: null, phase: "ready" }], sandbox_choice: true, ask_available: true, recent_folders: ["~/Downloads"],
    models: [CLAUDE], default_model: CLAUDE.id, preferences: PREFS, preferences_revision: "0000000000000001",
  }));
  const task = () => sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const frame = (value: object) => act(() => task().frame(value));
  const state = (more: object = {}) => frame({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, ...more });
  const sent = () => task().sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((c) => String(c.type).includes("safety"));
  act(() => task().onopen?.());
  frame({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null });
  return { management, task, frame, state, sent };
}

const user = () => userEvent.setup();
const chip = () => screen.getByRole("button", { name: /^Safety for this task:/ });
const menu = () => screen.getByRole("dialog", { name: en["ctx.safety_label"] });
const radio = (name: string) => within(menu()).getByRole("radio", { name: new RegExp(`^${name}`) });
const confirmDialog = () => screen.getByRole("dialog", { name: en["safety.change.confirm_title"] });
const message = () => screen.getByRole("textbox", { name: "Message to chela" });

beforeEach(async () => { await i18n.changeLanguage("en"); });

it("offers no control until the host says the level can change, and says to start a new task", async () => {
  const { state } = managed();
  const u = user();
  state({ changeable: false });
  await u.click(document.querySelector<HTMLElement>('[data-chips="task"] button')!);
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.getByRole("dialog")).toHaveTextContent(en["ctx.locked"]);
});

it("offers the three levels and the ask switch; arrows move only, a press picks", async () => {
  const { state, sent } = managed();
  state();
  const u = user();
  await u.click(chip());
  expect(within(menu()).getAllByRole("radio")).toHaveLength(3);
  expect(menu()).toHaveTextContent(en["safety.change.note"]);
  expect(menu()).toHaveTextContent(en["safety.change.folder"]);
  expect(radio("Edit inside the work folder")).toHaveFocus();
  await u.keyboard("{ArrowDown}");
  expect(radio("Allow all")).toHaveFocus();
  await u.keyboard("{ArrowUp}{ArrowUp}");
  expect(radio("Read only")).toHaveFocus();
  expect(sent()).toEqual([]);
  await u.keyboard(" ");
  expect(sent()).toEqual([{ type: "set_safety", sandbox: "read-only", ask: false, confirm_allow_all: false }]);
  expect(chip()).toHaveFocus();
  // What is shown stays what runs, whatever was asked for.
  expect(chip()).toHaveAccessibleName("Safety for this task: Edits in folder");
  await u.click(chip());
  await u.click(within(menu()).getByRole("switch", { name: en["safety.ask"] }));
  expect(sent().at(-1)).toEqual({ type: "set_safety", sandbox: "workspace-write", ask: true, confirm_allow_all: false });
});

it("asks for Allow all every time it is picked, and sends nothing without the confirmation", async () => {
  const { state, sent } = managed();
  state();
  const u = user();
  for (let pick = 0; pick < 2; pick++) {
    await u.click(chip());
    await u.click(radio("Allow all"));
    expect(confirmDialog()).toHaveTextContent(en["safety.change.confirm_until"]);
    expect(confirmDialog()).toHaveTextContent(en["allow.lead"]);
    await u.click(within(confirmDialog()).getByRole("button", { name: en["safety.cancel"] }));
    expect(sent()).toEqual([]);
    expect(chip()).toHaveFocus();
  }
  await u.click(chip());
  await u.click(radio("Allow all"));
  await u.click(within(confirmDialog()).getByRole("button", { name: en["safety.change.confirm"] }));
  expect(sent()).toEqual([{ type: "set_safety", sandbox: "allow-all", ask: false, confirm_allow_all: true }]);
});

it("shows a waiting change with its two ways out; the level in use cancels it", async () => {
  const { state, sent, frame } = managed();
  frame({ type: "turn_started" });
  state({ pending: ALL });
  const u = user();
  const row = () => document.querySelector("[data-safety-status]")!;
  expect(row()).toHaveTextContent("Changes to Allow all after this reply");
  expect(row()).toHaveTextContent("Until then, this chat stays on Edit inside the work folder.");
  await u.click(screen.getByRole("button", { name: en["safety.change.now"] }));
  expect(sent().at(-1)).toEqual({ type: "safety_now" });
  expect(message()).toHaveFocus();
  await u.click(screen.getByRole("button", { name: en["safety.change.cancel"] }));
  expect(sent().at(-1)).toEqual({ type: "cancel_safety" });
  await u.click(chip());
  expect(radio("Allow all")).toHaveAccessibleName(new RegExp(en["safety.change.pending_tag"]));
  // Waiting already: not asked again. The level in use takes it back.
  await u.click(radio("Allow all"));
  expect(screen.queryByRole("dialog")).toBeNull();
  await u.click(chip());
  await u.click(radio("Edit inside the work folder"));
  expect(sent().at(-1)).toEqual({ type: "cancel_safety" });
  expect(sent()).toHaveLength(3);
});

it("holds Send while the change is being made, then notes it in the chat", async () => {
  const { state, frame, task } = managed();
  state({ changing: ALL });
  const u = user();
  expect(document.querySelector("[data-safety-status]")).toHaveTextContent(en["safety.change.changing"]);
  await u.type(message(), "hello{Enter}");
  const send = screen.getByRole("button", { name: "Send" });
  expect(send).toHaveAttribute("aria-disabled", "true");
  expect(send).toHaveAccessibleDescription(en["safety.change.changing"]);
  expect(task().sent.join("")).not.toContain("hello");
  await waitFor(() => expect(message()).toHaveValue("hello"));
  frame({ type: "safety_changed", level: ALL });
  state({ level: ALL });
  expect(document.querySelector("[data-safety-changed]")).toHaveTextContent("Safety changed to Allow all");
  expect(screen.getByRole("button", { name: "Send" })).not.toHaveAttribute("aria-disabled", "true");
});

it("says what a failed change left, and tries again only through the confirmation", async () => {
  const { state, sent } = managed();
  state({ failed: { level: ALL, outcome: "kept" } });
  const u = user();
  const alert = () => screen.getByRole("alert");
  expect(alert()).toHaveTextContent("Couldn’t change to Allow all");
  expect(alert()).toHaveTextContent("This chat is still on Edit inside the work folder. Your messages are kept.");
  await u.click(screen.getByRole("button", { name: en["safety.change.retry"] }));
  expect(sent()).toEqual([]);
  await u.click(within(confirmDialog()).getByRole("button", { name: en["safety.change.confirm"] }));
  expect(sent().at(-1)).toMatchObject({ type: "set_safety", confirm_allow_all: true });
  await u.click(screen.getByRole("button", { name: en["safety.change.close"] }));
  expect(sent().at(-1)).toEqual({ type: "dismiss_safety" });
});

it("says something else when nothing could be started again, and Close puts it away", async () => {
  const { state } = managed();
  state({ changeable: false, failed: { level: ALL, outcome: "lost" } });
  const u = user();
  expect(document.body).toHaveTextContent(en["safety.change.lost"]);
  expect(document.body).not.toHaveTextContent("Your messages are kept.");
  expect(screen.queryByRole("button", { name: en["safety.change.retry"] })).toBeNull();
  await u.click(screen.getByRole("button", { name: en["safety.change.close"] }));
  expect(document.body).not.toHaveTextContent(en["safety.change.lost"]);
});

it("Settings starts a new task with the Safety menu on Allow all, nothing picked yet", async () => {
  managed();
  const u = user();
  await u.click(document.querySelector<HTMLElement>('[data-rail="settings"]')!);
  await u.click(screen.getByRole("tab", { name: en["settings.tab.safety"] }));
  await u.click(screen.getByRole("button", { name: en["settings.allow_start"] }));
  const all = await screen.findByRole("radio", { name: new RegExp(`^${en["safety.allow_all"]}`) });
  await waitFor(() => expect(all).toHaveFocus());
  expect(all).not.toBeChecked();
  expect(plusButton()).toBeInTheDocument();
});

it("shows the changed line after a reply that ended with nothing in it", () => {
  const { state, frame } = managed();
  state();
  frame({ type: "turn_started" });
  frame({ type: "turn_ended", stop_reason: "done" });
  frame({ type: "safety_changed", level: ALL });
  expect(document.querySelector("[data-safety-changed]")).toHaveTextContent("Safety changed to Allow all");
});
