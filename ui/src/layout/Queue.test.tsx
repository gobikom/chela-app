// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearHistory, dismissHistoryNotice, dismissRestored, getHistory, labelHistory, listHistory, putHistory, quitReady, removeHistory } from "../bridge/chat-history";
import { TERMINAL_DRAIN_MS } from "../bridge/client";
import i18n from "../i18n";
import { MAX_PROMPT_WIRE_BYTES } from "../bridge/prompt-limit";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

vi.mock("../bridge/chat-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/chat-history")>()),
  listHistory: vi.fn(), getHistory: vi.fn(), putHistory: vi.fn(), removeHistory: vi.fn(), clearHistory: vi.fn(), dismissHistoryNotice: vi.fn(), quitReady: vi.fn(), labelHistory: vi.fn(), dismissRestored: vi.fn(),
}));

const first = "0000000000000001";
const second = "0000000000000002";
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.mocked(listHistory).mockResolvedValue({ generation: 1, notice: "none", entries: [], restored: [] });
  vi.mocked(putHistory).mockResolvedValue("saved");
  vi.mocked(removeHistory).mockResolvedValue("removed");
  vi.mocked(clearHistory).mockResolvedValue({ cleared: true, generation: 1 });
  vi.mocked(dismissHistoryNotice).mockResolvedValue(undefined);
  vi.mocked(quitReady).mockResolvedValue(undefined);
  vi.mocked(labelHistory).mockResolvedValue(undefined);
  vi.mocked(dismissRestored).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function app(ids: string[] = [first]) {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: ids.map((task, i) => ({ task, request: i ? "001122aabbccddee" : null, phase: "ready" })) }));
  const socket = (id = first) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!;
  const frame = (value: object, id = first) => act(() => socket(id).frame(value));
  for (const id of ids) {
    act(() => socket(id).onopen?.());
    frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null }, id);
  }
  const panel = (id = first) => within(document.getElementById(`panel-${id}`)!);
  const box = (id = first) => panel(id).getByRole("textbox", { name: "Message to chela" });
  const commands = (id = first) => socket(id).sent.map((line) => JSON.parse(line) as { type: string; id?: number; text?: string; prompt_id?: string });
  const prompts = (id = first) => commands(id).filter((c) => c.type === "managed_prompt");
  const received = (id = first) => frame({ type: "managed_prompt_queued", id: prompts(id).at(-1)!.id }, id);
  const start = (id = first) => {
    const prompt = prompts(id).at(-1);
    if (prompt) frame({ type: "managed_prompt_state", id: prompt.id, state: "sent" }, id);
    frame({ type: "turn_started" }, id);
  };
  const end = (stop_reason = "done", id = first) => frame({ type: "turn_ended", stop_reason }, id);
  const rows = (id = first) => [...document.querySelectorAll<HTMLElement>(`#panel-${id} [data-queue] li`)].map((li) => li.querySelector("p")!.textContent);
  const queue = (id = first) => document.querySelector<HTMLElement>(`#panel-${id} [data-queue]`);
  return { management, socket, frame, panel, box, commands, prompts, received, start, end, rows, queue };
}

/** A task with one message sent and its reply running. */
async function replying(world: ReturnType<typeof app>, u: ReturnType<typeof userEvent.setup>, id = first) {
  await u.type(world.box(id), "first{Enter}");
  world.received(id);
  world.start(id);
}

it("Enter and Send add to the queue while chela replies, Stop stays, and each is sent once after a reply", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "second{Enter}");
  await u.type(world.box(), "third");
  await u.click(world.panel().getByRole("button", { name: en["queue.add"] }));
  expect(world.box()).toHaveValue("");
  expect(world.box()).toHaveFocus();
  expect(world.rows()).toEqual(["second", "third"]);
  expect(world.panel().getByRole("button", { name: en["chat.interrupt"] })).toBeEnabled();
  expect(world.prompts().map((p) => p.text)).toEqual(["first"]);
  expect(document.querySelector("[data-queue-announce]")).toHaveTextContent("Added to the queue. 2 waiting.");
  world.end();
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "second"]));
  expect(world.rows()).toEqual(["third"]);
  world.received();
  world.start();
  world.end();
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "second", "third"]));
  expect(world.queue()).toBeNull();
  world.received(); world.start(); world.end();
  expect(world.prompts()).toHaveLength(3);
});

it("Shift+Enter is still a new line while chela replies", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "one{Shift>}{Enter}{/Shift}two");
  expect(world.box()).toHaveValue("one\ntwo");
  expect(world.queue()).toBeNull();
});

it("Stop holds the queue; a typed message goes at once; Resume sends the rest; Clear all empties it", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "second{Enter}third{Enter}");
  await u.click(world.panel().getByRole("button", { name: en["chat.interrupt"] }));
  world.end("interrupted");
  expect(world.queue()).toHaveTextContent("Paused (2): you pressed Stop");
  expect(world.prompts()).toHaveLength(1);
  await u.type(world.box(), "urgent{Enter}");
  expect(world.prompts().map((p) => p.text)).toEqual(["first", "urgent"]);
  world.received(); world.start(); world.end();
  expect(world.prompts()).toHaveLength(2);
  expect(world.queue()).toHaveTextContent("Paused (2)");
  await u.click(world.panel().getByRole("button", { name: en["queue.resume"] }));
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "urgent", "second"]));
  expect(world.box()).toHaveFocus();
  world.received(); world.start();
  await u.click(world.panel().getByRole("button", { name: en["chat.interrupt"] }));
  world.end("interrupted");
  await u.click(world.panel().getByRole("button", { name: en["queue.clear"] }));
  expect(world.queue()).toBeNull();
  expect(world.box()).toHaveFocus();
});

it("Clear all asks first when two or more wait; Cancel has first focus and keeps them", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "second{Enter}third{Enter}");
  await u.click(world.panel().getByRole("button", { name: en["chat.interrupt"] }));
  world.end("interrupted");
  expect(world.rows()).toEqual(["second", "third"]);
  await u.click(world.panel().getByRole("button", { name: en["queue.clear"] }));
  const dialog = screen.getByRole("dialog", { name: en["queue.clear_title"] });
  expect(within(dialog).getByText(en["queue.clear_body_other"].replace("{{count}}", "2"))).toBeVisible();
  expect(within(dialog).getByRole("button", { name: en["queue.cancel"] })).toHaveFocus();
  await u.click(within(dialog).getByRole("button", { name: en["queue.cancel"] }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(world.rows()).toEqual(["second", "third"]);
  await u.click(world.panel().getByRole("button", { name: en["queue.clear"] }));
  const again = screen.getByRole("dialog", { name: en["queue.clear_title"] });
  await u.click(within(again).getByRole("button", { name: en["queue.clear"] }));
  expect(world.queue()).toBeNull();
  expect(world.box()).toHaveFocus();
});

it("after a page reload says how many waiting messages were not sent, keeps no text, and clears the count", async () => {
  sessionStorage.clear();
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "private second{Enter}private third{Enter}");
  await waitFor(() => expect(Object.keys(sessionStorage).map((key) => sessionStorage.getItem(key) ?? "")).toContain("2"));
  const values = Object.keys(sessionStorage).map((key) => sessionStorage.getItem(key) ?? "");
  for (const value of values) expect(value).not.toMatch(/private/);
  cleanup();
  const again = app();
  await waitFor(() => expect(document.querySelector("[data-queue-reload]")).toHaveTextContent(en["queue.reload_lost_other"].replace("{{count}}", "2")));
  expect(Object.keys(sessionStorage).some((key) => key.startsWith("chela.waiting-count."))).toBe(false);
  await replying(again, u);
  expect(document.querySelector("[data-queue-reload]")).toBeNull();
  sessionStorage.clear();
});

it("the question of Clear all goes away once fewer than two wait", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "second{Enter}third{Enter}");
  await u.click(world.panel().getByRole("button", { name: en["chat.interrupt"] }));
  world.end("interrupted");
  const remove = world.panel().getByRole("button", { name: "Remove waiting message 1" });
  await u.click(world.panel().getByRole("button", { name: en["queue.clear"] }));
  expect(screen.getByRole("dialog", { name: en["queue.clear_title"] })).toBeVisible();
  fireEvent.click(remove);
  expect(world.rows()).toEqual(["third"]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("edits and removes a waiting message, with the focus somewhere sensible, and sends nothing while it is edited", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "second{Enter}third{Enter}");
  await u.click(world.panel().getByRole("button", { name: "Edit waiting message 1" }));
  const field = world.panel().getByRole("textbox", { name: "Waiting message 1" });
  expect(field).toHaveFocus();
  world.end();
  await act(async () => {});
  expect(world.prompts()).toHaveLength(1);
  await u.clear(field);
  expect(world.panel().getByRole("button", { name: en["queue.save"] })).toBeDisabled();
  await u.type(field, "second, changed{Enter}");
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "second, changed"]));
  world.received(); world.start();
  await u.type(world.box(), "fourth{Enter}");
  await u.click(world.panel().getByRole("button", { name: "Edit waiting message 2" }));
  await u.keyboard(" extra{Escape}");
  expect(world.rows()).toEqual(["third", "fourth"]);
  expect(world.panel().getByRole("button", { name: "Edit waiting message 2" })).toHaveFocus();
  await u.click(world.panel().getByRole("button", { name: "Remove waiting message 1" }));
  expect(world.rows()).toEqual(["fourth"]);
  expect(world.panel().getByRole("button", { name: "Remove waiting message 1" })).toHaveFocus();
  await u.click(world.panel().getByRole("button", { name: "Remove waiting message 1" }));
  expect(world.box()).toHaveFocus();
});

it("comes before the message box in reading order", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "second{Enter}");
  expect(world.queue()!.compareDocumentPosition(world.box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("says the limit and keeps the text in the box", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  for (let i = 0; i < 20; i++) await u.type(world.box(), `m${i}{Enter}`);
  await u.type(world.box(), "one too many{Enter}");
  expect(world.box()).toHaveValue("one too many");
  expect(screen.getByText(en["queue.full"].replace("{{max}}", "20"))).toBeInTheDocument();
  await u.click(world.panel().getByRole("button", { name: "Remove waiting message 1" }));
  expect(screen.queryByText(en["queue.full"].replace("{{max}}", "20"))).toBeNull();
}, 20_000);

it("keeps each task's queue to itself, and sends a hidden task's messages too", async () => {
  const world = app([first, second]);
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "for one{Enter}");
  await u.click(screen.getByRole("tab", { name: /Task 2/ }));
  await replying(world, u, second);
  await u.type(world.box(second), "for two{Enter}");
  expect(world.rows(second)).toEqual(["for two"]);
  expect(world.rows()).toEqual(["for one"]);
  world.end("done", first);
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "for one"]));
  expect(world.prompts(second)).toHaveLength(1);
  expect(world.rows(second)).toEqual(["for two"]);
});

it("an approval during a reply is left alone by the queue", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "yes{Enter}");
  expect(world.commands().map((c) => c.type)).not.toContain("approval_reply");
});

it.each(["close", "quit"])("what still waits is in the chat saved at %s, marked as not sent", async (how) => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  world.frame({ type: "text", text: "working" });
  await u.type(world.box(), "second{Enter}third{Enter}");
  if (how === "quit") {
    await waitFor(() => expect("__chelaQuitSave" in window).toBe(true));
    act(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
    // A reply that ends before the app is gone sends nothing more.
    world.end();
    await act(async () => {});
    expect(putHistory).not.toHaveBeenCalled();
    world.frame({ type: "managed_prompt_tail" });
  } else {
    await u.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
    await u.click(within(screen.getByRole("dialog", { name: en["queue.close_title"] })).getByRole("button", { name: en["queue.close_confirm"] }));
    // A reply that ends while the task is closing sends nothing more.
    world.end();
    await act(async () => {});
    expect(world.prompts()).toHaveLength(1);
    act(() => world.management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
    act(() => world.management.frame({ type: "snapshot", tasks: [] }));
  }
  await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
  expect(world.prompts()).toHaveLength(1);
  const saved = vi.mocked(putHistory).mock.calls[0]![0].messages!;
  expect(saved.slice(-2).map((m) => [m.role, m.text, m.promptStatus, m.incomplete])).toEqual([["user", "second", "pending", true], ["user", "third", "pending", true]]);
  if (how === "close") {
    await u.click(document.querySelector<HTMLElement>("[data-closed-task]")!);
    const shown = [...document.querySelectorAll<HTMLElement>('[data-closed-message="user"]')].slice(-2);
    for (const message of shown) {
      expect(message).toHaveTextContent(en["chat.prompt_not_sent"]);
      expect(message).not.toHaveTextContent(en["chat.prompt_unknown"]);
      expect(message).not.toHaveTextContent(en["chat.incomplete"]);
    }
  }
});

it.each([["close", false], ["quit", false], ["quit", true]] as const)("%s keeps the cut reply when the final tail arrives, unless the turn failed (%s)", async (how, failed) => {
  const world = app();
  const u = userEvent.setup();
  world.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, history_id: "a".repeat(32) });
  await replying(world, u);
  world.frame({ type: "text_delta", text: "half an answer\n" });
  if (failed) world.frame({ type: "turn_failed", reason: "unknown" });
  await waitFor(() => expect("__chelaQuitSave" in window).toBe(true));
  if (how === "quit") act(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
  else await u.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
  world.frame({ type: "managed_prompt_tail" });
  if (how === "close") {
    act(() => world.management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
    act(() => world.management.frame({ type: "snapshot", tasks: [] }));
  }
  // The save follows the tail: waitFor gives up (1 s) before the drain deadline (2 s).
  await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
  const [entry] = vi.mocked(putHistory).mock.calls[0]!;
  expect(entry.messages!.at(-1)).toEqual({ role: "assistant", text: failed ? "" : "half an answer\n", incomplete: true });
});

it.each([["close", false, false], ["close", true, false], ["quit", false, false], ["quit", true, false], ["quit", false, true]] as const)("%s saves the visible preview while running (queued: %s), but not of a failed turn (%s)", async (how, queued, failed) => {
  const world = app();
  const u = userEvent.setup();
  world.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, history_id: "a".repeat(32) });
  await replying(world, u);
  world.frame({ type: "text_delta", text: "คำตอบบางส่วน\n" });
  const visible = (await world.panel().findByText("คำตอบบางส่วน")).textContent!;
  if (queued) await u.type(world.box(), "waiting{Enter}");
  if (failed) world.frame({ type: "turn_failed", reason: "unknown" });

  // Only the drain timer: the reply is revealed frame by frame, and faked frames would stay pending into the next case.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    if (how === "quit") {
      act(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
    } else {
      fireEvent.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
      if (queued) fireEvent.click(within(screen.getByRole("dialog", { name: en["queue.close_title"] })).getByRole("button", { name: en["queue.close_confirm"] }));
      act(() => world.management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
      act(() => world.management.frame({ type: "snapshot", tasks: [] }));
    }
    expect(putHistory).not.toHaveBeenCalled();
    // No tail or turn end: drive the drain deadline, without dropping the task socket first.
    await act(() => vi.advanceTimersByTimeAsync(TERMINAL_DRAIN_MS));
    expect(putHistory).toHaveBeenCalledTimes(1);
    const [entry, , part] = vi.mocked(putHistory).mock.calls[0]!;
    expect(part).toMatchObject({ whole: false, promptIds: [world.prompts()[0]!.prompt_id, null, ...(queued ? [expect.any(String)] : [])] });
    expect(entry.messages).toEqual([
      expect.objectContaining({ role: "user", text: "first" }),
      { role: "assistant", text: failed ? "" : visible, incomplete: true },
      ...(queued ? [{ role: "user", text: "waiting", promptStatus: "pending", incomplete: true }] : []),
    ]);
    expect(world.prompts()).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
  if (how === "close") {
    // The closed view reads the chat back from the host.
    vi.mocked(getHistory).mockResolvedValue({ ...vi.mocked(putHistory).mock.calls[0]![0], truncated: false } as unknown as Awaited<ReturnType<typeof getHistory>>);
    await u.click(document.querySelector<HTMLElement>("[data-closed-task]")!);
    const reply = within(await waitFor(() => {
      const card = document.querySelector<HTMLElement>('[data-closed-message="assistant"]');
      expect(card).not.toBeNull();
      return card!;
    }));
    expect(reply.getByText("คำตอบบางส่วน")).toBeVisible();
    expect(reply.getByText(en["chat.incomplete"])).toBeVisible();
  }
});

it("closing a task with waiting messages asks first, and keeping it open changes nothing", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  world.frame({ type: "text", text: "working" });
  await u.type(world.box(), "second{Enter}third{Enter}");
  const close = () => document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!;
  const asked = () => screen.queryByRole("dialog", { name: en["queue.close_title"] });
  await u.click(close());
  expect(asked()).toHaveAccessibleDescription(en["queue.close_body_other"].replace("{{count}}", "2"));
  expect(screen.getByRole("button", { name: en["queue.close_keep"] })).toHaveFocus();
  await u.keyboard("{Escape}");
  expect(asked()).toBeNull();
  await u.click(close());
  await u.keyboard("{Enter}");
  expect(asked()).toBeNull();
  expect(world.management.sent.filter((frame) => JSON.parse(frame).type === "close")).toEqual([]);
  // Still a line that moves: the reply ends and the next message goes.
  world.end();
  await waitFor(() => expect(world.prompts()).toHaveLength(2));
});

it("closing with a message chela's side still holds asks too, and it is saved as not sent", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  world.frame({ type: "text", text: "working" });
  world.end();
  await u.type(world.box(), "held{Enter}");
  const { id, prompt_id } = world.prompts().at(-1)!;
  world.received();
  world.frame({ type: "managed_prompt_state", id, prompt_id, state: "held" });
  expect(world.queue()).toBeNull();
  await u.click(document.querySelector<HTMLButtonElement>(`#panel-${first} [data-task-action="close"]`)!);
  const dialog = screen.getByRole("dialog", { name: en["queue.close_title"] });
  expect(dialog).toHaveAccessibleDescription(en["queue.close_body_one"]);
  await u.click(within(dialog).getByRole("button", { name: en["queue.close_confirm"] }));
  act(() => world.management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  act(() => world.management.frame({ type: "snapshot", tasks: [{ task: first, request: null, phase: "closing" }] }));
  world.frame({ type: "managed_prompt_state", id, prompt_id, state: "not_sent" });
  expect(putHistory).not.toHaveBeenCalled();
  world.frame({ type: "managed_prompt_tail" });
  act(() => world.socket().onclose?.({ code: 4001 }));
  act(() => world.management.frame({ type: "snapshot", tasks: [] }));
  await waitFor(() => expect(putHistory).toHaveBeenCalledTimes(1));
  const saved = vi.mocked(putHistory).mock.calls[0]![0].messages!.at(-1)!;
  expect([saved.text, saved.promptStatus, saved.incomplete]).toEqual(["held", "pending", true]);
});

const EDIT = { sandbox: "workspace-write", ask: false };
/** Commands without their numbers. */
const unnumbered = (commands: object[]) => commands.map((command) => Object.fromEntries(Object.entries(command).filter(([key]) => key !== "id")));

it("a looser Safety level picked while messages wait is a row in their order, made by the same command, and can be cancelled", async () => {
  const world = app();
  const u = userEvent.setup();
  const safety = (more: object = {}) => world.frame({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: (world.commands().filter((c) => typeof c.id === "number" && String(c.type).includes("safety")).at(-1)?.id as number | undefined) ?? null, ...more });
  const sent = () => unnumbered(world.commands().filter((c) => c.type.includes("safety")));
  safety();
  await replying(world, u);
  await u.type(world.box(), "second{Enter}");
  const chip = () => screen.getByRole("button", { name: /^Safety for this task:/ });
  const pick = async () => {
    await u.click(chip());
    await u.click(within(screen.getByRole("dialog", { name: en["ctx.safety_label"] })).getByRole("radio", { name: /^Allow all/ }));
    await u.click(within(screen.getByRole("dialog", { name: en["safety.change.confirm_title"] })).getByRole("button", { name: en["safety.change.confirm"] }));
  };
  await pick();
  expect(sent()).toEqual([]);
  expect(world.rows()).toEqual(["second", "Then change Safety to Allow all"]);
  await u.click(chip());
  expect(screen.getByRole("radio", { name: /^Allow all/ })).toHaveAccessibleName(new RegExp(en["queue.after_waiting"]));
  expect(screen.getByRole("dialog", { name: en["ctx.safety_label"] })).toHaveTextContent(en["queue.safety_note"]);
  await u.keyboard("{Escape}");
  await u.click(world.panel().getByRole("button", { name: "Cancel: Then change Safety to Allow all" }));
  expect(world.rows()).toEqual(["second"]);
  await pick();
  await u.type(world.box(), "third{Enter}");
  world.end();
  await waitFor(() => expect(world.prompts()).toHaveLength(2));
  expect(sent()).toEqual([]);
  world.received(); world.start(); world.end();
  await waitFor(() => expect(sent()).toEqual([{ type: "set_safety", sandbox: "allow-all", ask: false, confirm_allow_all: true }]));
  expect(world.prompts()).toHaveLength(2);
  safety({ level: { sandbox: "allow-all", ask: false } });
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "second", "third"]));
});

it("a model picked while messages wait is a row in their order, made by the same command", async () => {
  const world = app();
  const u = userEvent.setup();
  act(() => world.management.frame({
    type: "snapshot", tasks: [{ task: first, request: null, phase: "ready" }], models: [CLAUDE, { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }], default_model: CLAUDE.id,
    preferences: { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false }, preferences_revision: "0000000000000001",
  }));
  world.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, switch_from: CLAUDE.id });
  await replying(world, u);
  await u.type(world.box(), "second{Enter}");
  await u.click(document.querySelector<HTMLElement>(`#panel-${first} [data-chip="task-model"]`)!);
  await u.click(screen.getByRole("radio", { name: /gpt-6.2/ }));
  // Another company: asked first, as always.
  await u.click(screen.getByRole("button", { name: /^Use gpt-6.2/ }));
  const switches = () => world.commands().filter((c) => c.type === "set_model");
  expect(switches()).toEqual([]);
  expect(world.rows()[1]).toMatch(/^Then change the model to .*gpt-6.2/);
  world.end();
  await waitFor(() => expect(world.prompts()).toHaveLength(2));
  expect(switches()).toEqual([]);
  world.received(); world.start(); world.end();
  await waitFor(() => expect(switches()).toHaveLength(1));
});

/** A task in "Edit inside the work folder" with a reply running, and its Safety menu. */
async function safetyWorld(level: { sandbox: string; ask: boolean } = EDIT) {
  const world = app();
  const u = userEvent.setup();
  const safety = (now: { sandbox: string; ask: boolean }, more: object = {}) => world.frame({ type: "safety", changeable: true, level: now, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: (world.commands().filter((c) => typeof c.id === "number" && String(c.type).includes("safety")).at(-1)?.id as number | undefined) ?? null, ...more });
  safety(level);
  await replying(world, u);
  const sent = () => unnumbered(world.commands().filter((c) => c.type === "set_safety")) as unknown as { sandbox: string }[];
  const chip = () => screen.getByRole("button", { name: /^Safety for this task:/ });
  const pick = async (name: RegExp) => {
    await u.click(chip());
    await u.click(within(screen.getByRole("dialog", { name: en["ctx.safety_label"] })).getByRole("radio", { name }));
    if (String(name).includes("Allow all")) await u.click(within(screen.getByRole("dialog", { name: en["safety.change.confirm_title"] })).getByRole("button", { name: en["safety.change.confirm"] }));
  };
  const removeFirst = () => u.click(world.panel().getByRole("button", { name: "Remove waiting message 1" }));
  return { world, u, safety, sent, pick, removeFirst, chip };
}

// #601: "Try again" on another window's line only goes on, and nothing goes while a row is edited.
it("turns the other window's Try again off while a waiting message is edited", async () => {
  const { world, u, safety } = await safetyWorld();
  await u.type(world.box(), "second{Enter}");
  const all = { sandbox: "allow-all", ask: false };
  safety(EDIT, { pending: all, heard: 999 });
  safety(all, { heard: 999 });
  const retry = () => world.panel().getByRole("button", { name: en["safety.change.retry"] });
  expect(retry()).toBeEnabled();
  await u.click(world.panel().getByRole("button", { name: "Edit waiting message 1" }));
  expect(retry()).toBeDisabled();
  await u.click(world.panel().getByRole("button", { name: en["queue.cancel"] }));
  expect(retry()).toBeEnabled();
});

it("with the last message removed, a newer pick replaces the one left", async () => {
  const { world, u, safety, sent, pick, removeFirst } = await safetyWorld();
  await u.type(world.box(), "second{Enter}");
  await pick(/^Allow all/);
  await removeFirst();
  await pick(/^Read only/);
  expect(world.rows()).toEqual([]);
  safety(EDIT, { pending: { sandbox: "read-only", ask: false } });
  world.end();
  await act(async () => {});
  safety({ sandbox: "read-only", ask: false });
  await act(async () => {});
  expect(sent().map((c) => c.sandbox)).toEqual(["allow-all", "read-only"]);
  expect(world.prompts()).toHaveLength(1);
});

it("with only a model row left, a new pick replaces it: the old model is never sent", async () => {
  const world = app();
  const u = userEvent.setup();
  act(() => world.management.frame({
    type: "snapshot", tasks: [{ task: first, request: null, phase: "ready" }], models: [CLAUDE, { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }], default_model: CLAUDE.id,
    preferences: { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false }, preferences_revision: "0000000000000001",
  }));
  world.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, switch_from: CLAUDE.id });
  await replying(world, u);
  await u.type(world.box(), "second{Enter}");
  const choose = async (name: RegExp) => {
    await u.click(document.querySelector<HTMLElement>(`#panel-${first} [data-chip="task-model"]`)!);
    await u.click(screen.getByRole("radio", { name }));
  };
  await choose(/gpt-6.2/);
  await u.click(screen.getByRole("button", { name: /^Use gpt-6.2/ }));
  expect(world.rows()).toHaveLength(2);
  await u.click(world.panel().getByRole("button", { name: "Remove waiting message 1" }));
  await choose(/sonnet-5|Sonnet 5/);
  expect(world.rows()).toEqual([]);
  for (const c of world.commands().filter((c) => c.type === "set_model") as unknown as { request: string }[]) world.frame({ type: "model_switch_result", request: c.request, code: "switched" });
  world.end();
  await act(async () => {});
  expect(world.commands().filter((c) => c.type === "set_model").map((c) => (c as unknown as { model: string }).model)).not.toContain("chatgpt-codex/gpt-6.2");
});

it("after Stop the Safety line does not say the change applies while paused: it waits for Resume", async () => {
  const { world, u, sent, pick } = await safetyWorld();
  await u.type(world.box(), "second{Enter}");
  await u.click(world.panel().getByRole("button", { name: en["chat.interrupt"] }));
  world.end("interrupted");
  await pick(/^Read only/);
  expect(world.rows()).toEqual(["First change Safety to Read only", "second"]);
  expect(sent()).toEqual([]);
});

it("a stricter pick goes before every waiting message, and the looser one it replaces is never sent", async () => {
  const { world, u, safety, sent, pick } = await safetyWorld();
  await u.type(world.box(), "second{Enter}");
  await pick(/^Allow all/);
  await u.type(world.box(), "third{Enter}");
  await pick(/^Read only/);
  expect(world.rows()).toEqual([`First change Safety to Read only${en["queue.before_note"]}`, "second", "third"]);
  world.end();
  await waitFor(() => expect(sent().map((c) => c.sandbox)).toEqual(["read-only"]));
  expect(world.prompts()).toHaveLength(1);
  safety({ sandbox: "read-only", ask: false });
  for (const n of [2, 3]) {
    await waitFor(() => expect(world.prompts()).toHaveLength(n));
    world.received(); world.start(); world.end();
  }
  await act(async () => {});
  expect(sent().map((c) => c.sandbox)).toEqual(["read-only"]);
});

it("after lost events nothing is written while chela still waits for an approval, and Stop holds the queue", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  world.frame({ type: "approval_status", waiting: true });
  world.frame({ type: "error", code: "events_lost" });
  await u.type(world.box(), "second{Enter}");
  await act(async () => {});
  expect(world.prompts()).toHaveLength(1);
  expect(world.rows()).toEqual(["second"]);
  // The answer given elsewhere: whether chela's turn has ended is not known, so the queue holds.
  world.frame({ type: "approval_status", waiting: false });
  await act(async () => {});
  expect(world.prompts()).toHaveLength(1);
  expect(world.queue()).toHaveAttribute("data-queue", "paused");
});

it("Stop while no turn is shown (a lost approval) pauses the queue", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  world.frame({ type: "approval_status", waiting: true });
  world.frame({ type: "error", code: "events_lost" });
  await u.type(world.box(), "second{Enter}");
  await u.click(world.panel().getByRole("button", { name: en["chat.interrupt"] }));
  expect(world.queue()).toHaveTextContent("Paused (1): you pressed Stop");
});

it("the Enter that confirms an input method (keyCode 229) neither queues nor saves", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "ka");
  fireEvent.keyDown(world.box(), { key: "Enter", keyCode: 229 });
  expect(world.queue()).toBeNull();
  expect(world.box()).toHaveValue("ka");
  await u.type(world.box(), "{Enter}");
  await u.click(world.panel().getByRole("button", { name: "Edit waiting message 1" }));
  const field = world.panel().getByRole("textbox", { name: "Waiting message 1" });
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
  expect(field).toBeInTheDocument();
});

it("an edit too long to send is refused on Save, and the words stay in the editor", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "second{Enter}");
  await u.click(world.panel().getByRole("button", { name: "Edit waiting message 1" }));
  const field = world.panel().getByRole("textbox", { name: "Waiting message 1" });
  const long = "x".repeat(MAX_PROMPT_WIRE_BYTES + 1);
  fireEvent.change(field, { target: { value: long } });
  await u.click(world.panel().getByRole("button", { name: en["queue.save"] }));
  expect(field).toHaveValue(long);
  expect(screen.getByText(en["error.prompt_too_long"])).toBeInTheDocument();
  world.end();
  await act(async () => {});
  expect(world.prompts()).toHaveLength(1);
});

/** A stricter pick waits behind a running reply, the socket is lost, and a new one opens with no Safety state yet. */
async function lostWithStricterRow() {
  const w = await safetyWorld();
  await w.u.type(w.world.box(), "second{Enter}");
  await w.pick(/^Read only/);
  const old = w.world.socket();
  act(() => old.onclose?.({ code: 1006 }));
  const reconnect = async () => {
    await waitFor(() => expect(w.world.socket()).not.toBe(old), { timeout: 3000 });
    act(() => w.world.socket().onopen?.());
    w.world.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null });
  };
  return { ...w, reconnect };
}

it("Clear all while disconnected keeps a waiting Safety choice, which goes before the next message", async () => {
  const { world, u, safety, sent, reconnect } = await lostWithStricterRow();
  await u.click(world.panel().getByRole("button", { name: en["queue.clear"] }));
  expect(world.rows()).toEqual(["Then change Safety to Read only"]);
  await reconnect();
  safety(EDIT);
  await waitFor(() => expect(sent().map((c) => c.sandbox)).toEqual(["read-only"]));
  expect(world.prompts()).toHaveLength(0);
});

it("after a reconnect, nothing is sent ahead of a waiting Safety choice before the level in force is known", async () => {
  const { world, u, safety, sent, reconnect } = await lostWithStricterRow();
  await reconnect();
  await u.click(world.panel().getByRole("button", { name: en["queue.resume"] }));
  await u.type(world.box(), "third{Enter}");
  expect(world.prompts()).toHaveLength(0);
  expect(world.rows()).toEqual([`First change Safety to Read only${en["queue.before_note"]}`, "second", "third"]);
  safety(EDIT);
  await waitFor(() => expect(sent().map((c) => c.sandbox)).toEqual(["read-only"]));
  expect(world.prompts()).toHaveLength(0);
  safety({ sandbox: "read-only", ask: false });
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["second"]));
});

it("in that window a message typed in a paused queue waits behind the Safety choice", async () => {
  const { world, u, reconnect } = await lostWithStricterRow();
  await reconnect();
  expect(world.panel().getByRole("button", { name: en["queue.add_waiting"] })).toBeInTheDocument();
  await u.type(world.box(), "urgent{Enter}");
  expect(world.prompts()).toHaveLength(0);
  expect(world.rows()).toContain("urgent");
});

it("a queued message chela ends without starting leaves the queue paused and usable", async () => {
  const world = app();
  const u = userEvent.setup();
  await replying(world, u);
  await u.type(world.box(), "second{Enter}third{Enter}");
  world.end();
  await waitFor(() => expect(world.prompts()).toHaveLength(2));
  world.received();
  world.end("interrupted");
  expect(world.queue()).toHaveTextContent("Paused (1)");
  await u.type(world.box(), "now{Enter}");
  expect(world.prompts().map((p) => p.text)).toEqual(["first", "second", "now"]);
});

it("after a refusal the Safety menu says what the row says, and the level can be picked again", async () => {
  const { world, u, safety, sent, pick, chip } = await safetyWorld();
  await u.type(world.box(), "second{Enter}");
  await pick(/^Read only/);
  world.end();
  await waitFor(() => expect(sent()).toHaveLength(1));
  safety(EDIT, { failed: { level: { sandbox: "read-only", ask: false }, outcome: "kept" } });
  await waitFor(() => expect(world.queue()).toHaveTextContent(en["queue.change_failed"]));
  await u.click(chip());
  const option = screen.getByRole("radio", { name: /^Read only/ });
  expect(option).toHaveAccessibleName(new RegExp(en["queue.change_failed"]));
  expect(option).not.toHaveAccessibleName(new RegExp(en["queue.before_waiting"]));
  await u.click(option);
  await waitFor(() => expect(sent()).toHaveLength(2));
});

it("closing a file notice does not take the focus from where the person has gone", async () => {
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
  w.__TAURI_INTERNALS__ = { invoke: async (command: string) => { if (command !== "attach_files") throw "unavailable"; return { files: [{ name: "a.txt", nameOnly: false }], pictures: 0, outside: 0, unusable: 0, over: 2 }; } };
  const frames: FrameRequestCallback[] = [];
  let spy: ReturnType<typeof vi.spyOn> | undefined;
  try {
    const world = app();
    world.frame({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: null });
    const u = userEvent.setup();
    const close = async () => {
      await u.click(world.panel().getByRole("button", { name: "Add files" }));
      return world.panel().findByRole("button", { name: en["attach.dismiss"] });
    };
    const first = await close();
    spy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((f) => { frames.push(f); return 0; });
    fireEvent.click(first);
    act(() => world.box().focus());
    act(() => frames.splice(0).forEach((f) => f(0)));
    expect(world.box()).toHaveFocus();
    // Still on the closed button (or nowhere): it goes to "Add files", as before.
    const second = await close();
    act(() => second.focus());
    fireEvent.click(second);
    act(() => frames.splice(0).forEach((f) => f(0)));
    expect(world.panel().getByRole("button", { name: "Add files" })).toHaveFocus();
  } finally {
    spy?.mockRestore();
    delete w.__TAURI_INTERNALS__;
  }
});

const READ = { sandbox: "read-only", ask: false };
const ALL = { sandbox: "allow-all", ask: false };
const safetyCommands = (world: ReturnType<typeof app>) => unnumbered(world.commands().filter((c) => c.type.includes("safety"))) as unknown as { type: string; sandbox?: string; ask?: boolean }[];
const menu = () => screen.getByRole("dialog", { name: en["ctx.safety_label"] });

it("a choice that waits for a background command holds what waits, and says it waits for the command", async () => {
  const { world, u, safety, sent, pick, chip } = await safetyWorld();
  await u.type(world.box(), "second{Enter}");
  await pick(/^Read only/);
  world.end();
  await waitFor(() => expect(sent()).toHaveLength(1));
  safety(EDIT, { pending: READ, on_command: true });
  expect(document.querySelector(`#panel-${first} [data-safety-status]`)).toHaveTextContent("when the background command ends");
  expect(world.queue()).not.toHaveTextContent(en["queue.before_note"]);
  await u.click(chip());
  expect(within(menu()).getByRole("radio", { name: /^Read only/ })).toHaveAccessibleName(new RegExp(en["safety.change.pending_tag_command"]));
  await u.keyboard("{Escape}");
  expect(world.prompts()).toHaveLength(1);
  safety(READ);
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "second"]));
  expect(sent()).toHaveLength(1);
});

it("Stop and change now is a Stop for what waits: nothing is sent until Resume, and then at the new level", async () => {
  const { world, u, safety, pick } = await safetyWorld();
  // Picked with nothing waiting, so chela's side holds it; then a message joins the line.
  await pick(/^Read only/);
  safety(EDIT, { pending: READ });
  await u.type(world.box(), "second{Enter}");
  await u.click(world.panel().getByRole("button", { name: en["safety.change.now"] }));
  world.end("interrupted");
  safety(READ);
  await act(async () => {});
  expect(world.queue()).toHaveTextContent(en["queue.reason.stopped"]);
  expect(world.prompts()).toHaveLength(1);
  await u.click(world.panel().getByRole("button", { name: en["queue.resume"] }));
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "second"]));
});

it("Allow all picked over a waiting choice that asks keeps that wish for the way back", async () => {
  const { world, u, safety, pick } = await safetyWorld({ sandbox: "read-only", ask: true });
  // Both of the bridge's reports name the level in use; the looser of the two would be shown.
  world.frame({ type: "task_info", folder: "~/shop", sandbox: "read-only", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, ask_commands: true });
  await pick(/^Edit/);
  const wished = { sandbox: "workspace-write", ask: true };
  safety({ sandbox: "read-only", ask: true }, { pending: wished, ask_before: false });
  await u.type(world.box(), "second{Enter}");
  const before = safetyCommands(world).length;
  await pick(/^Allow all/);
  // The change that waits there is what "second" was written under: it is neither taken back nor replaced.
  expect(safetyCommands(world)).toHaveLength(before);
  safety({ sandbox: "workspace-write", ask: true }, { ask_before: true });
  world.end();
  await waitFor(() => expect(world.prompts()).toHaveLength(2));
  world.received(); world.start(); world.end();
  const last = () => safetyCommands(world).at(-1);
  await waitFor(() => expect(last()).toMatchObject({ type: "set_safety", sandbox: "allow-all" }));
  safety(ALL, { ask_before: true });
  await pick(/^Edit/);
  await waitFor(() => expect(last()).toMatchObject({ type: "set_safety", sandbox: "workspace-write", ask: true }));
});

it("a message chela's side already holds is not let go by a looser pick: the waiting change stays", async () => {
  const { world, u, safety, pick, chip } = await safetyWorld();
  // Written before the change was waiting: chela holds it.
  world.end();
  await u.type(world.box(), "held{Enter}");
  world.received();
  await pick(/^Read only/);
  safety(EDIT, { pending: READ, on_command: true });
  world.frame({ type: "managed_prompt_state", id: world.prompts().at(-1)!.id, state: "held" });
  await u.type(world.box(), "waits{Enter}");
  expect(world.rows()).toEqual(["waits"]);
  const before = safetyCommands(world).length;
  await pick(/^Allow all/);
  expect(safetyCommands(world)).toHaveLength(before);
  expect(world.rows()).toEqual(["waits", "Then change Safety to Allow all"]);
  expect(world.prompts()).toHaveLength(2);
  // The command is what the held change waits for, not the one in the line.
  await u.click(chip());
  expect(within(menu()).getByRole("radio", { name: /^Allow all/ })).toHaveAccessibleName(new RegExp(en["queue.after_waiting"]));
});

it("a refused choice that asks can be tried without asking while messages wait, and nothing is sent twice", async () => {
  const { world, u, safety, sent, pick } = await safetyWorld();
  await u.type(world.box(), "second{Enter}");
  await pick(/^Read only/);
  world.end();
  await waitFor(() => expect(sent()).toHaveLength(1));
  const asked = { sandbox: "read-only", ask: true };
  safety(EDIT, { pending: asked });
  safety(EDIT, { failed: { level: asked, outcome: "cannot_ask" } });
  await act(async () => {});
  expect(world.queue()).toHaveAttribute("data-queue", "paused");
  await u.click(world.panel().getByRole("button", { name: en["safety.change.without_ask"] }));
  expect(safetyCommands(world).map((c) => c.type)).toContain("dismiss_safety");
  // Stricter than what is in use: it goes although the line is paused, and the message still waits.
  await waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent().at(-1)).toMatchObject({ sandbox: "read-only", ask: false });
  safety(EDIT, { pending: READ });
  safety(READ);
  await act(async () => {});
  expect(world.prompts()).toHaveLength(1);
  await u.click(world.panel().getByRole("button", { name: en["queue.resume"] }));
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "second"]));
  expect(sent()).toHaveLength(2);
});

it("at Allow all, taking back a waiting stricter choice asks for no confirmation", async () => {
  const { world, u, pick, chip } = await safetyWorld(ALL);
  await u.type(world.box(), "second{Enter}");
  await pick(/^Read only/);
  await u.click(chip());
  await u.click(within(menu()).getByRole("radio", { name: /^Allow all/ }));
  expect(screen.queryByRole("dialog", { name: en["safety.change.confirm_title"] })).toBeNull();
  expect(world.rows()).toEqual(["second"]);
});

it("with a message held on chela's side and nothing in the line, a looser pick waits in the line", async () => {
  const { world, u, safety, sent, pick } = await safetyWorld();
  // Written before the change was waiting: chela holds it.
  world.end();
  await u.type(world.box(), "held{Enter}");
  world.received();
  await pick(/^Read only/);
  safety(EDIT, { pending: READ, on_command: true });
  world.frame({ type: "managed_prompt_state", id: world.prompts().at(-1)!.id, state: "held" });
  await pick(/^Allow all/);
  expect(sent().map((c) => c.sandbox)).toEqual(["read-only"]);
  expect(world.rows()).toHaveLength(1);
  expect(world.rows()[0]).toContain("Allow all");
  expect(world.panel().getByRole("button", { name: /^Cancel: / })).toBeEnabled();
});

it("a stricter choice made before a message stays ahead of it when a looser one is picked after", async () => {
  const { world, u, safety, sent, pick } = await safetyWorld();
  await pick(/^Read only/);
  safety(EDIT, { pending: READ });
  await u.type(world.box(), "second{Enter}");
  await pick(/^Allow all/);
  expect(sent().map((c) => c.sandbox)).toEqual(["read-only"]);
  expect(safetyCommands(world).map((c) => c.type)).toEqual(["set_safety"]);
  world.end();
  await act(async () => {});
  expect(world.prompts()).toHaveLength(1);
  safety({ sandbox: "read-only", ask: false });
  await waitFor(() => expect(world.prompts()).toHaveLength(2));
});

it("chela cannot ask: trying without asking is one try, and the message goes at the level picked", async () => {
  const { world, u, safety, sent, pick } = await safetyWorld(ALL);
  await u.type(world.box(), "second{Enter}");
  await pick(/^Edit/);
  world.end();
  await waitFor(() => expect(sent()).toHaveLength(1));
  const asked = { sandbox: "workspace-write", ask: true };
  safety(ALL, { failed: { level: asked, outcome: "cannot_ask" } });
  await act(async () => {});
  await u.click(world.panel().getByRole("button", { name: en["safety.change.without_ask"] }));
  safety(ALL);
  await act(async () => {});
  await u.click(world.panel().getByRole("button", { name: en["queue.resume"] }));
  await waitFor(() => expect(sent().at(-1)).toMatchObject({ sandbox: "workspace-write", ask: false }));
  expect(world.prompts()).toHaveLength(1);
  safety(EDIT);
  await waitFor(() => expect(world.prompts().map((p) => p.text)).toEqual(["first", "second"]));
});

it("a message typed while a stricter choice has failed waits with the others", async () => {
  const { world, u, safety, sent, pick } = await safetyWorld(ALL);
  await u.type(world.box(), "second{Enter}");
  await pick(/^Read only/);
  world.end();
  await waitFor(() => expect(sent()).toHaveLength(1));
  safety(ALL, { failed: { level: READ, outcome: "kept" } });
  await act(async () => {});
  await u.type(world.box(), "urgent{Enter}");
  expect(world.prompts()).toHaveLength(1);
  expect(world.rows().at(-1)).toBe("urgent");
});
