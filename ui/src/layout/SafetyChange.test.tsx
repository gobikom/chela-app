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

function managed(host: object = {}) {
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
    models: [CLAUDE], default_model: CLAUDE.id, preferences: PREFS, preferences_revision: "0000000000000001", ...host,
  }));
  const task = () => sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const frame = (value: object) => act(() => task().frame(value));
  const state = (more: object = {}) => frame({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: false, heard: (task().sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((c) => typeof c.id === "number" && String(c.type).includes("safety")).at(-1)?.id as number | undefined) ?? null, ...more });
  const sent = () => task().sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((c) => String(c.type).includes("safety")).map((c) => Object.fromEntries(Object.entries(c).filter(([key]) => key !== "id")));
  act(() => task().onopen?.());
  frame({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null });
  const saved = () => management.sent.filter((line) => line.includes("ask_commands"));
  return { management, task, frame, state, sent, saved };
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

it("treats a goal change like a summary with its own words, while a reply or summary wins", async () => {
  const { state, frame } = managed();
  state();
  const u = user();
  frame({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, goal: { state: "set", text: "Sort photos", saved: true }, goal_request: "r1" });
  state({ pending: ALL });
  const row = () => document.querySelector("[data-safety-status]")!;
  expect(row()).toHaveTextContent(en["goal.safety_wait"]);
  // With a command still running too, both reasons are named.
  state({ pending: ALL, on_command: true });
  expect(row()).toHaveTextContent(en["goal.safety_wait"]);
  expect(row().querySelector("span.block")).toHaveTextContent(en["goal.safety_wait"]);
  state({ pending: ALL });
  await u.click(chip());
  expect(radio("Allow all")).toHaveAccessibleName(new RegExp(en["goal.safety_tag"]));
  frame({ type: "turn_started" });
  expect(row()).toHaveTextContent("Changes to Allow all after this reply");
  expect(radio("Allow all")).toHaveAccessibleName(new RegExp(en["safety.change.pending_tag"]));
  frame({ type: "turn_ended", stop_reason: "done" });
  frame({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, can_compact: true, compact_request: "c1", goal: { state: "set", text: "Sort photos", saved: true }, goal_request: "r1" });
  expect(row()).toHaveTextContent(en["chat.compact_safety_wait"]);
  expect(radio("Allow all")).toHaveAccessibleName(new RegExp(en["chat.compact_safety_tag"]));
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
  frame({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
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
  frame({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
  expect(document.querySelector("[data-safety-changed]")).toHaveTextContent("Safety changed to Allow all");
});

const promptIds = (task: () => FixtureSocket) => task().sent.map((line) => JSON.parse(line) as { type: string; id?: number }).filter((c) => c.type === "managed_prompt").map((c) => c.id!);

async function sendOne(world: ReturnType<typeof managed>, u: ReturnType<typeof user>, text: string) {
  await u.type(message(), `${text}{Enter}`);
  const id = promptIds(world.task).at(-1)!;
  world.frame({ type: "managed_prompt_queued", id });
  return id;
}

it("shows a held message as waiting, keeps both ways out, and notes the change before it", async () => {
  const world = managed();
  const { state, frame, sent } = world;
  state();
  const u = user();
  const id = await sendOne(world, u, "later please");
  // Written before the change was waiting: chela holds it.
  state({ pending: ALL });
  frame({ type: "managed_prompt_state", id, state: "held" });
  expect(document.querySelector("[data-prompt-held]")).toHaveTextContent(en["chat.prompt_held"]);
  expect(screen.getByTestId("chat-progress")).toHaveTextContent(en["chat.prompt_held"]);
  await u.click(screen.getByRole("button", { name: en["safety.change.now"] }));
  expect(sent().at(-1)).toEqual({ type: "safety_now" });

  frame({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
  state({ level: ALL });
  const log = screen.getByRole("log", { name: en["chat.log"] });
  const line = document.querySelector("[data-safety-changed]")!;
  expect(line.compareDocumentPosition(within(log).getByText("later please")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  frame({ type: "managed_prompt_state", id, state: "sent" });
  expect(document.querySelector("[data-prompt-held]")).toBeNull();
});

it("offers back a message chela never got, and one it may not have, each in its own words", async () => {
  const world = managed();
  const { state, frame } = world;
  state();
  const u = user();
  const first_ = await sendOne(world, u, "never got this");
  frame({ type: "managed_prompt_state", id: first_, state: "held" });
  frame({ type: "managed_prompt_state", id: first_, state: "not_sent" });
  // One prompt at a time is written: the next goes once the first is known not to have been (it would wait in the queue).
  const second = await sendOne(world, u, "maybe got this");
  frame({ type: "managed_prompt_state", id: second, state: "unsure" });

  const log = screen.getByRole("log", { name: en["chat.log"] });
  expect(log).not.toHaveTextContent("got this");
  const cards = [...document.querySelectorAll<HTMLElement>("[data-not-sent]")];
  expect(cards.map((card) => card.dataset.notSent)).toEqual(["not-sent", "maybe"]);
  expect(cards[0]).toHaveTextContent("never got this");
  expect(cards[1]).toHaveTextContent(en["notsent.restarted_body"]);

  await u.click(within(cards[0]!).getByRole("button", { name: en["notsent.put"] }));
  expect(message()).toHaveValue("never got this");
  expect(document.querySelectorAll("[data-not-sent]")).toHaveLength(1);
});

it("leaving Allow all warns only when a command ran under it in this page", () => {
  const { state, frame } = managed();
  state();
  const said = () => document.querySelector("[data-safety-announce]")!;
  frame({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
  expect(document.querySelector("[data-left-allow-all]")).toBeNull();
  expect(said()).toHaveTextContent("Safety changed to Allow all");
  expect(said()).not.toHaveTextContent(en["safety.change.left_allow_all"]);
  // No command ran since Allow all was chosen in this page: leaving it does not warn.
  frame({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
  expect(document.querySelector("[data-left-allow-all]")).toBeNull();
  expect(said()).not.toHaveTextContent(en["safety.change.left_allow_all"]);
  // A command runs under Allow all: leaving it warns on screen and aloud.
  frame({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
  frame({ type: "turn_started" });
  frame({ type: "tool_started", id: "c1", name: "bash", detail: { kind: "command", subject: "echo" } });
  frame({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
  expect(document.querySelector("[data-left-allow-all]")).toHaveTextContent(en["safety.change.left_allow_all"]);
  expect(said()).toHaveAttribute("role", "status");
  expect(said()).toHaveTextContent(`Safety changed to Edit inside the work folder ${en["safety.change.left_allow_all"]}`);
});

it("keeps only the latest warning line after repeated changes", () => {
  const { state, frame } = managed();
  state();
  frame({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
  frame({ type: "turn_started" });
  frame({ type: "tool_started", id: "c1", name: "bash", detail: { kind: "command", subject: "echo" } });
  frame({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
  frame({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
  frame({ type: "tool_started", id: "c2", name: "bash", detail: { kind: "command", subject: "echo" } });
  frame({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
  const warnings = [...document.querySelectorAll("[data-left-allow-all]")];
  expect(warnings).toHaveLength(1);
  expect([...document.querySelectorAll("[data-safety-changed]")].at(-1)!.querySelector("[data-left-allow-all]")).toBe(warnings[0]);
});

it("says a command started earlier may still run, once, on screen and aloud", () => {
  const { state, frame } = managed();
  state();
  const lines = () => [...document.querySelectorAll("[data-may-run]")];
  const said = () => document.querySelector("[data-safety-announce]")!;
  expect(lines()).toEqual([]);
  expect(said()).not.toHaveTextContent(en["safety.change.may_run"]);
  frame({ type: "safety_changed", may_run: true, left_allow_all: false, level: { sandbox: "read-only", ask: false } });
  expect(lines()).toHaveLength(1);
  expect(lines()[0]).toHaveTextContent(en["safety.change.may_run"]);
  expect(said()).toHaveTextContent(`Safety changed to Read only ${en["safety.change.may_run"]}`);
  frame({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
  frame({ type: "turn_started" });
  frame({ type: "tool_started", id: "c1", name: "bash", detail: { kind: "command", subject: "echo" } });
  // When leaving Allow all, both flags can be set on that change; show just the specific warning.
  frame({ type: "safety_changed", may_run: true, left_allow_all: true, level: EDIT });
  expect(lines()).toHaveLength(1);
  const lastChange = [...document.querySelectorAll("[data-safety-changed]")].at(-1)!;
  expect(lastChange.querySelector("[data-left-allow-all]")).toHaveTextContent(en["safety.change.left_allow_all"]);
  expect(lastChange.querySelector("[data-may-run]")).toBeNull();
  expect(said()).toHaveTextContent(en["safety.change.left_allow_all"]);
  expect(said()).not.toHaveTextContent(en["safety.change.may_run"]);
});

it("keeps a wish to ask that still waits when Allow all, and then another level, are picked before either applies", async () => {
  const { state, sent } = managed();
  // Asking was turned on during a reply, then Allow all picked: neither is in force yet.
  state({ pending: ALL, ask_before: true });
  await choose("Read only");
  expect(sent().at(-1)).toEqual({ type: "set_safety", sandbox: "read-only", ask: true, confirm_allow_all: false });
});

it.each([[false, en["safety.read_only"]], [true, "a.txt"]])("says a Read only task changed nothing only when it never could: could write before %s", async (was, shown) => {
  const { frame } = managed();
  frame({ type: "task_info", folder: "~/Downloads", sandbox: "read-only", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, ...(was && { was_writable: true }) });
  frame({ type: "changed_files", files: ["a.txt"], more: 0, outside: 0, unshown: 0, unlisted: true });
  await user().click(screen.getByRole("button", { name: /^Changes/ }));
  const screenOfChanges = screen.getByRole("main");
  expect(screenOfChanges).toHaveTextContent(shown);
  expect(screenOfChanges.textContent?.includes(en["workspace.changes.read_only"])).toBe(!was);
});

it("says what a failed change to asking left, without speaking of waiting", () => {
  const { state, frame } = managed();
  state({ failed: { level: { sandbox: "workspace-write", ask: true }, outcome: "kept" } });
  expect(screen.getByRole("alert")).toHaveTextContent(en["safety.change.kept_ask_off"]);
  frame({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, ask_commands: true });
  state({ level: { sandbox: "workspace-write", ask: true }, failed: { level: EDIT, outcome: "kept" } });
  expect(screen.getByRole("alert")).toHaveTextContent(en["safety.change.kept_ask_on"]);
});

it.each([
  ["task_info is the looser", "allow-all", EDIT],
  ["the Safety state is the looser", "workspace-write", ALL],
])("shows one level everywhere, never the stricter, when %s", (_, sandbox, level) => {
  const { state, frame } = managed();
  state({ level });
  frame({ type: "task_info", folder: "~/Downloads", sandbox, confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null });
  const agree = () => {
    expect(document.querySelector("[data-folder-bar]")).toHaveTextContent("Allow all");
    expect(chip()).toHaveAccessibleName("Safety for this task: Allow all");
    expect(document.body).not.toHaveTextContent("Edits in folder");
  };
  agree();
  // Told again in the other order: the same answer.
  state({ level });
  agree();
});

it("does not claim asking that the Safety state says is off", () => {
  const { state, frame } = managed();
  const info = { type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, ask_commands: true };
  frame(info);
  state();
  expect(document.querySelector("[data-folder-bar]")).not.toHaveTextContent(en["safety.ask"]);
  state({ level: { sandbox: "workspace-write", ask: true } });
  expect(document.querySelector("[data-folder-bar]")).toHaveTextContent(en["safety.ask"]);
});

it("no longer says a message is waiting once the socket that would hear of it is gone", async () => {
  const world = managed();
  world.state();
  const id = await sendOne(world, user(), "later please");
  world.state({ pending: ALL });
  world.frame({ type: "managed_prompt_state", id, state: "held" });
  act(() => world.task().onclose?.());
  expect(document.querySelector("[data-prompt-held]")).toBeNull();
  expect(screen.getByRole("log", { name: en["chat.log"] })).toHaveTextContent(en["chat.prompt_unknown"]);
});

// The task was to ask and could not: whatever the level picked, the wish goes with it (chela then refuses, or asks).
// Only the chat itself ends that wish (the bridge stops saying `ask_unmet`), not the choice for new tasks.
const ASK_ON = { ...PREFS, ask_commands: true };
const unmet = { type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, ask_unmet: true };

it.each([
  ["the launch check got no answer", { ask_available: undefined, preferences: ASK_ON }, true],
  ["chela cannot ask", { ask_available: false, preferences: ASK_ON }, true],
  ["the choice for new tasks was turned off later", { ask_available: false, preferences: { ...PREFS, ask_commands: false } }, true],
])("an unmet wish to ask goes with another level: %s", async (_, host, ask) => {
  const { state, frame, sent } = managed(host);
  frame(unmet);
  state();
  const u = user();
  await u.click(chip());
  await u.click(radio("Read only"));
  expect(sent()).toEqual([{ type: "set_safety", sandbox: "read-only", ask, confirm_allow_all: false }]);
});

it("leaving Allow all sends the saved wish to ask for a chat that started there, even where chela cannot", async () => {
  const { state, frame, sent } = managed({ ask_available: false, preferences: ASK_ON });
  frame({ ...unmet, sandbox: "allow-all", ask_unmet: undefined });
  state({ level: ALL, ask_before: null });
  const u = user();
  await u.click(chip());
  await u.click(radio("Read only"));
  expect(sent()).toEqual([{ type: "set_safety", sandbox: "read-only", ask: true, confirm_allow_all: false }]);
});

it("says chela cannot ask, and offers to turn asking off and make the change", async () => {
  const { state, sent, saved } = managed({ ask_available: false, preferences: ASK_ON });
  state({ failed: { level: { sandbox: "read-only", ask: true }, outcome: "cannot_ask" } });
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("Couldn’t change to Read only");
  expect(alert).toHaveTextContent("This chela can’t ask before running commands, so this chat is still on Edit inside the work folder. Your messages are kept.");
  expect(screen.getByRole("button", { name: en["safety.change.retry"] })).toBeInTheDocument();
  await user().click(screen.getByRole("button", { name: en["safety.change.without_ask"] }));
  expect(sent()).toEqual([{ type: "set_safety", sandbox: "read-only", ask: false, confirm_allow_all: false }]);
  // Only this chat: the choice for new tasks is not written.
  expect(saved()).toEqual([]);
  expect(message()).toHaveFocus();
});

it("turns asking off, and only that, where asking alone was refused", async () => {
  const { state, sent, saved } = managed({ ask_available: false, preferences: ASK_ON });
  state({ failed: { level: { sandbox: "workspace-write", ask: true }, outcome: "cannot_ask" } });
  await user().click(screen.getByRole("button", { name: en["safety.ask_turn_off"] }));
  // The level in use, without asking: the bridge records it for this chat and clears the notice.
  expect(sent()).toEqual([{ type: "set_safety", sandbox: "workspace-write", ask: false, confirm_allow_all: false }]);
  expect(saved()).toEqual([]);
});

it.each([
  [{ sandbox: "read-only", ask: true }, "The app couldn’t check whether chela can ask before running commands, so this chat is still on Edit inside the work folder. Your messages are kept."],
  [{ sandbox: "workspace-write", ask: true }, "The app couldn’t check whether chela can ask before running commands, so this chat still runs them without asking. Your messages are kept."],
])("says no answer is not a cannot, and offers only another try: %o", async (level, words) => {
  const { state, sent, saved } = managed({ ask_available: false, preferences: ASK_ON });
  state({ failed: { level, outcome: "ask_unanswered" } });
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent(words);
  expect(alert).not.toHaveTextContent("can’t ask");
  expect(within(alert).queryByRole("button", { name: en["safety.change.without_ask"] })).toBeNull();
  expect(within(alert).queryByRole("button", { name: en["safety.ask_turn_off"] })).toBeNull();
  await user().click(within(alert).getByRole("button", { name: en["safety.change.retry"] }));
  expect(sent()).toEqual([{ type: "set_safety", ...level, confirm_allow_all: false }]);
  expect(saved()).toEqual([]);
});

/** Picks a level in the menu; "Allow all" is confirmed. */
async function choose(name: string) {
  const u = user();
  await u.click(chip());
  await u.click(radio(name));
  if (name === "Allow all") await u.click(within(confirmDialog()).getByRole("button", { name: en["safety.change.confirm"] }));
}

it.each([
  ["the choice for new tasks is off or never set", PREFS],
  ["the choice for new tasks was turned off since", { ...PREFS, ask_commands: false }],
])("goes back to asking after Allow all, round after round: %s", async (_, preferences) => {
  const { state, sent } = managed({ preferences });
  state();
  const u = user();
  await u.click(chip());
  await u.click(within(menu()).getByRole("switch", { name: en["safety.ask"] }));
  expect(sent().at(-1)).toEqual({ type: "set_safety", sandbox: "workspace-write", ask: true, confirm_allow_all: false });
  await u.keyboard("{Escape}");
  state({ level: { sandbox: "workspace-write", ask: true }, ask_before: true });
  for (const back of ["Read only", "Edit inside the work folder"]) {
    await choose("Allow all");
    state({ level: ALL, ask_before: true });
    await choose(back);
    const sandbox = back === "Read only" ? "read-only" : "workspace-write";
    expect(sent().at(-1)).toEqual({ type: "set_safety", sandbox, ask: true, confirm_allow_all: false });
    state({ level: { sandbox, ask: true }, ask_before: true });
  }
});

it("keeps asking off after Allow all where it was turned off before, whatever new tasks do", async () => {
  const { state, sent } = managed({ preferences: ASK_ON });
  // A window opened while the chat is on Allow all hears what the chat did before from the bridge.
  state({ level: ALL, ask_before: false });
  await choose("Read only");
  expect(sent()).toEqual([{ type: "set_safety", sandbox: "read-only", ask: false, confirm_allow_all: false }]);
});

it.each([[true], [false]])("asks as new tasks do for a chat that started on Allow all: %s", async (saved) => {
  const { state, sent } = managed({ preferences: { ...PREFS, ask_commands: saved } });
  state({ level: ALL, ask_before: null });
  await choose("Read only");
  expect(sent()).toEqual([{ type: "set_safety", sandbox: "read-only", ask: saved, confirm_allow_all: false }]);
});

it("says a command may keep running where closing chela may not stop it, and claims no stop", () => {
  const { state } = managed();
  state({ pending: { sandbox: "read-only", ask: false }, on_command: true, command_left: true });
  const row = document.querySelector("[data-safety-status]")!;
  expect(row).toHaveTextContent("If you change now, the command may keep running, with the access it started with.");
  expect(screen.getByRole("button", { name: "Change now" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Stop it and change now" })).toBeNull();
});

it("the notice's Turn off is told to the chat too, so a later level does not ask for it", async () => {
  const { state, frame, sent } = managed({ ask_available: false, preferences: ASK_ON });
  frame(unmet);
  state();
  await user().click(screen.getByRole("button", { name: en["safety.ask_turn_off"] }));
  expect(sent()).toEqual([{ type: "set_safety", sandbox: "workspace-write", ask: false, confirm_allow_all: false }]);
});

it("a change waiting for a background command says so, and what stopping would stop", async () => {
  const { state } = managed();
  state({ pending: ALL, on_command: true });
  const row = document.querySelector("[data-safety-status]")!;
  expect(row).toHaveTextContent("Changes to Allow all when the background command ends");
  expect(row).not.toHaveTextContent("after this reply");
  expect(screen.getByRole("button", { name: "Stop it and change now" })).toBeInTheDocument();
  expect(row).not.toHaveTextContent("may keep running");
  await user().click(chip());
  expect(radio("Allow all")).toHaveAccessibleName(new RegExp("After the command"));
});

it("Try again keeps the focus on the message box", async () => {
  const { state } = managed();
  state({ failed: { level: { sandbox: "read-only", ask: false }, outcome: "kept" } });
  await user().click(screen.getByRole("button", { name: en["safety.change.retry"] }));
  expect(message()).toHaveFocus();
});

it("says a message given back by a Safety change was waiting for it", async () => {
  const world = managed();
  world.state();
  const id = await sendOne(world, user(), "never got this");
  world.state({ pending: ALL });
  world.frame({ type: "managed_prompt_state", id, state: "held" });
  world.frame({ type: "managed_prompt_state", id, state: "not_sent" });
  const card = document.querySelector("[data-not-sent]")!;
  expect(card).toHaveTextContent(en["notsent.safety_body"]);
  expect(card).not.toHaveTextContent("couldn’t take");
});
