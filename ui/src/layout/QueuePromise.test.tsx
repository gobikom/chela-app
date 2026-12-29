// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
/** Ways a waiting message once ran with more access than it was promised, or a pick was lost, driven through the app. */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import { plusButton } from "../test/header";

const first = "0000000000000001";
const GPT = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" };
const BASE = { models: [GPT], default_model: GPT.id, sandbox_choice: true, ask_available: true, recent_folders: ["~/shop"] };
type Level = { sandbox: string; ask: boolean };
const RO: Level = { sandbox: "read-only", ask: false };
const WW: Level = { sandbox: "workspace-write", ask: false };
const WWa: Level = { sandbox: "workspace-write", ask: true };
const ALL: Level = { sandbox: "allow-all", ask: false };

let online = true;
function setOnline(value: boolean) {
  online = value;
  act(() => { window.dispatchEvent(new Event(value ? "online" : "offline")); });
}
beforeEach(async () => {
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  await i18n.changeLanguage("en");
});
afterEach(() => vi.restoreAllMocks());

function app(tasks: object[], more: object = {}) {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks, ...BASE, ...more }));
  const socket = () => sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const frame = (value: object) => act(() => socket().frame(value));
  const sent = () => socket().sent.map((line) => JSON.parse(line) as Record<string, unknown> & { type: string; id?: number });
  const commands = () => sent().filter((c) => c.type.includes("safety"));
  const prompts = () => sent().filter((c) => c.type === "prompt" || c.type === "managed_prompt");
  const info = (sandbox: string, ask = false) => frame({ type: "task_info", folder: "~/shop", sandbox, confined: sandbox !== "allow-all", model: GPT.id, provider: "chatgpt", skills: null, connectors: null, ...(ask && { ask_commands: true }) });
  const safety = (level: Level, more: object = {}) => frame({ type: "safety", changeable: true, level, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: commands().filter((c) => c.id !== undefined).at(-1)?.id ?? null, ...more });
  const connect = () => act(() => socket().onopen?.());
  const open = (level: Level) => { connect(); info(level.sandbox, level.ask); safety(level); };
  const drop = () => socket().onclose?.({ code: 1006 });
  return { management, drop, frame, sent, commands, prompts, info, safety, connect, open };
}

const box = () => screen.getByRole("textbox", { name: "Message to chela" });
const type = (text: string) => userEvent.type(box(), `${text}{Enter}`);
async function pick(name: RegExp) {
  await userEvent.click(screen.getByRole("button", { name: /^Safety for this task:/ }));
  await userEvent.click(within(screen.getByRole("dialog", { name: en["ctx.safety_label"] })).getByRole("radio", { name }));
  if (String(name).includes("Allow all")) await userEvent.click(within(screen.getByRole("dialog", { name: en["safety.change.confirm_title"] })).getByRole("button", { name: en["safety.change.confirm"] }));
}
type World = ReturnType<typeof app>;
/** A task with one message sent and its reply running. */
async function replying(level: Level) {
  const world = app([{ task: first, request: null, phase: "ready" }]);
  world.open(level);
  await type("first");
  world.frame({ type: "managed_prompt_queued", id: world.prompts().at(-1)!.id });
  world.frame({ type: "turn_started" });
  return world;
}
const end = (world: World) => world.frame({ type: "turn_ended", stop_reason: "done" });
const asked = (world: World) => world.commands().filter((c) => c.type === "set_safety").map((c) => `${c.sandbox as string}${c.ask ? "+ask" : ""}`);

/** A task created from Home, not yet on screen. */
async function fromHome() {
  const world = app([]);
  await userEvent.click(plusButton());
  await type("Tidy this");
  const create = world.management.sent.map((line) => JSON.parse(line) as { type: string; request: string }).find((c) => c.type === "create")!;
  act(() => world.management.frame({ type: "result", operation: "create", id: create.request, disposition: "accepted" }));
  const appear = () => act(() => world.management.frame({ type: "snapshot", tasks: [{ task: first, request: create.request, phase: "ready" }], ...BASE }));
  return { world, appear };
}

it("the first message keeps the level the task was made with when a looser one is picked before it left", async () => {
  const { world, appear } = await fromHome();
  setOnline(false);
  appear();
  world.open(WW);
  expect(world.prompts()).toHaveLength(0);
  await pick(/^Allow all/);
  world.info("allow-all");
  world.safety(ALL);
  setOnline(true);
  // chela stands looser than the message: it is asked back first, and the message waits for that.
  await waitFor(() => expect(asked(world).at(-1)).toBe("workspace-write"));
  expect(world.prompts()).toHaveLength(0);
  world.safety(WW);
  await waitFor(() => expect(world.prompts()).toHaveLength(1));
  expect(world.prompts()[0]!.limit).toEqual(WW);
});

it("the first message carries its limit before chela has reported a level", async () => {
  const { world, appear } = await fromHome();
  appear();
  world.connect();
  world.info("workspace-write");
  await waitFor(() => expect(world.prompts()).toHaveLength(1));
  expect(world.prompts()[0]!.limit).toEqual(WW);
});

it.each([
  ["found waiting when the page loaded", false],
  ["picked on this page", true],
])("a message typed after a stricter change failed waits: %s", async (_, mine) => {
  const world = await replying(WW);
  if (mine) await pick(/^Read only/);
  world.safety(WW, { pending: RO });
  await type("second");
  end(world);
  world.safety(WW, { changing: RO });
  world.safety(WW, { failed: { level: RO, outcome: "kept" } });
  await type("urgent");
  await act(async () => {});
  expect(world.prompts()).toHaveLength(1);
});

it("a message typed waits when a looser change failed first and the stricter one after it", async () => {
  const world = app([{ task: first, request: null, phase: "ready" }]);
  world.open(WW);
  await pick(/^Allow all/);
  world.safety(WW, { pending: ALL });
  world.safety(WW, { changing: ALL });
  await pick(/^Read only/);
  world.safety(WW, { failed: { level: ALL, outcome: "kept" } });
  world.safety(WW, { pending: RO });
  world.frame({ type: "turn_started" });
  await type("second");
  end(world);
  world.safety(WW, { changing: RO });
  world.safety(WW, { failed: { level: RO, outcome: "kept" } });
  await type("urgent");
  await act(async () => {});
  expect(world.prompts()).toHaveLength(0);
});

it.each([
  ["picked on this page", true],
  ["found waiting when the page loaded", false],
])("try again without asking asks for the level that was picked, not the one in use: %s", async (_, mine) => {
  const world = await replying(RO);
  if (mine) await pick(/^Edit/);
  world.safety(RO, { pending: WWa });
  await type("second");
  end(world);
  world.safety(RO, { changing: WWa });
  world.safety(RO, { failed: { level: WWa, outcome: "cannot_ask" } });
  await userEvent.click(screen.getByRole("button", { name: en["safety.change.without_ask"] }));
  world.safety(RO);
  const resume = screen.queryByRole("button", { name: en["queue.resume"] });
  if (resume) await userEvent.click(resume);
  // A message typed under another window's waiting change goes first, under the level it was typed at.
  if (!mine) {
    await waitFor(() => expect(world.prompts()).toHaveLength(2));
    expect(world.prompts()[1]!.limit).toEqual(RO);
    world.frame({ type: "managed_prompt_queued", id: world.prompts()[1]!.id });
    world.frame({ type: "turn_started" });
    end(world);
  }
  await waitFor(() => expect(asked(world).at(-1)).toBe("workspace-write"));
});

it("a failed change is tried again with the level that was picked", async () => {
  const world = await replying(RO);
  await pick(/^Edit/);
  world.safety(RO, { pending: WW });
  await type("second");
  end(world);
  world.safety(RO, { changing: WW });
  world.safety(RO, { failed: { level: WW, outcome: "kept" } });
  const before = asked(world).length;
  await userEvent.click(screen.getByRole("button", { name: en["safety.change.retry"] }));
  const resume = screen.queryByRole("button", { name: en["queue.resume"] });
  if (resume) await userEvent.click(resume);
  await waitFor(() => expect(asked(world).length).toBeGreaterThan(before));
  expect(asked(world).at(-1)).toBe("workspace-write");
});

it("the level ends at the latest pick after the message it waited for was removed", async () => {
  const world = await replying(ALL);
  await type("second");
  await pick(/^Read only/);
  await userEvent.click(screen.getByRole("button", { name: "Remove waiting message 1" }));
  end(world);
  // chela says it has the stricter pick waiting, then a newer pick replaces it.
  await waitFor(() => expect(asked(world).at(-1)).toBe("read-only"));
  world.safety(ALL, { pending: RO });
  await pick(/^Edit/);
  await waitFor(() => expect(asked(world).at(-1)).toBe("workspace-write"));
});

it("during a change, a stricter pick made twice and then the level being made ends at that level", async () => {
  const world = await replying(ALL);
  await type("second");
  await pick(/^Edit/);
  end(world);
  await waitFor(() => expect(asked(world)).toHaveLength(1));
  world.safety(ALL, { changing: WW });
  await pick(/^Read only/);
  await pick(/^Read only/);
  await pick(/^Edit/);
  world.safety(ALL, { changing: WW, pending: RO });
  world.safety(WW, { pending: RO });
  // The waiting message was lowered by the stricter pick: it goes under that, and the newer level follows it.
  world.safety(RO);
  await waitFor(() => expect(world.prompts()).toHaveLength(2));
  expect(world.prompts()[1]!.limit).toEqual(RO);
  world.frame({ type: "managed_prompt_queued", id: world.prompts()[1]!.id });
  world.frame({ type: "turn_started" });
  end(world);
  await waitFor(() => expect(asked(world).at(-1)).toBe("workspace-write"));
});

const line = () => document.querySelector("[data-queue]")?.textContent ?? "";
const other = 77;

it.each([
  ["replaced it with Read only", { pending: RO }],
  ["cancelled it", {}],
])("a pick chela has heard is never asked again after another window %s, and the queue says so", async (_, theirs) => {
  const world = await replying(WW);
  await pick(/^Allow all/);
  await waitFor(() => expect(asked(world)).toEqual(["allow-all"]));
  world.safety(WW, { pending: ALL });
  world.safety(WW, { ...theirs, heard: other });
  await waitFor(() => expect(line()).toContain(en["queue.elsewhere"]));
  end(world);
  world.safety(WW, { heard: other });
  await act(async () => {});
  expect(asked(world)).toEqual(["allow-all"]);
});

/** The socket goes and a new one opens. */
async function reconnect(world: World, level: Level) {
  const before = world.sent().length;
  act(() => world.drop());
  await waitFor(() => expect(world.sent().length).toBeLessThan(before), { timeout: 5000 });
  world.open(level);
}

it("a looser pick lost with the connection is not asked again by itself, and offers Try again", async () => {
  const world = await replying(WW);
  await pick(/^Allow all/);
  await waitFor(() => expect(asked(world)).toEqual(["allow-all"]));
  act(() => world.drop());
  await waitFor(() => expect(world.sent()).toEqual([]), { timeout: 5000 });
  world.connect();
  world.info("workspace-write");
  world.safety(WW, { heard: null });
  await waitFor(() => expect(line()).toContain(en["queue.change_failed"]));
  expect(asked(world)).toEqual([]);
  expect(screen.getByRole("button", { name: en["safety.change.retry"] })).toBeEnabled();
});

it("a failed change closed with nothing waiting does not hold the next message", async () => {
  const world = app([{ task: first, request: null, phase: "ready" }]);
  world.open(WW);
  await pick(/^Allow all/);
  world.safety(WW, { pending: ALL });
  world.safety(WW, { changing: ALL });
  world.safety(WW, { failed: { level: ALL, outcome: "kept" } });
  await userEvent.click(screen.getByRole("button", { name: en["safety.change.close"] }));
  world.safety(WW);
  await type("hello");
  await waitFor(() => expect(world.prompts()).toHaveLength(1));
});

it("a failed change closed while a message waits still says why and how to go on", async () => {
  const world = await replying(WW);
  await type("second");
  await pick(/^Read only/);
  end(world);
  await waitFor(() => expect(asked(world)).toEqual(["read-only"]));
  world.safety(WW, { changing: RO });
  world.safety(WW, { failed: { level: RO, outcome: "kept" } });
  await userEvent.click(screen.getByRole("button", { name: en["safety.change.close"] }));
  world.safety(WW);
  await waitFor(() => expect(line()).toContain(en["queue.change_failed"]));
  expect(screen.getByRole("button", { name: en["safety.change.retry"] })).toBeEnabled();
});

it("a looser pick made after a stricter one is named, and the x says it cancels both", async () => {
  const world = await replying(ALL);
  await type("second");
  await pick(/^Read only/);
  await pick(/^Edit/);
  expect(line()).toContain("Read only");
  expect(line()).toContain("Edit");
  expect(screen.getByRole("button", { name: /^Cancel: .*Read only.*Edit/ })).toBeInTheDocument();
});

it("a chela that does not say which command it heard keeps the Safety button and the limit", async () => {
  const world = app([{ task: first, request: null, phase: "ready" }]);
  world.connect();
  world.info("workspace-write");
  world.safety(WW, { heard: undefined });
  expect(screen.getByRole("button", { name: /^Safety for this task:/ })).toBeInTheDocument();
  await type("hello");
  await waitFor(() => expect(world.prompts()[0]?.limit).toEqual(WW));
});

it("Turn off, where asking cannot be done, is pressed once and nothing asks again", async () => {
  const world = app([{ task: first, request: null, phase: "ready" }], { ask_available: false });
  world.connect();
  world.info("workspace-write", true);
  world.safety(WWa);
  await type("first");
  world.frame({ type: "managed_prompt_queued", id: world.prompts().at(-1)!.id });
  world.frame({ type: "turn_started" });
  await type("second");
  world.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: GPT.id, provider: "chatgpt", skills: null, connectors: null, ask_unmet: true });
  world.safety(WW, { ask_before: true });
  end(world);
  await userEvent.click(screen.getByRole("button", { name: en["safety.ask_turn_off"] }));
  world.info("workspace-write");
  world.safety(WW, { ask_before: false });
  const resume = screen.queryByRole("button", { name: en["queue.resume"] });
  if (resume) await userEvent.click(resume);
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "second"]));
  expect(asked(world).filter((level) => level.endsWith("+ask"))).toEqual([]);
  expect(screen.queryByRole("button", { name: en["safety.ask_turn_off"] })).toBeNull();
});
