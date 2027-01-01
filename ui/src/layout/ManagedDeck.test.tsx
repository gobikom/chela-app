// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import i18n from "../i18n";
import { plusButton, startFromHome } from "../test/header";
import { managementEvent } from "../bridge/management";
import { ManagedDeck } from "./ManagedDeck";
import { AppShell } from "./AppShell";
import { SafetyModeProvider } from "./safety";
import { ManagedApp } from "../ManagedApp";
import { SHOW_APPROVAL_DETAILS } from "../chat/approval-details";
import { FixtureSocket } from "../test/fixture-socket";
import type { TaskStore } from "../bridge/store";

// Every task store the deck makes, so a test can look at one after its task is gone.
const made = vi.hoisted(() => [] as unknown[]);
vi.mock("../bridge/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("../bridge/store")>();
  return { ...real, createTaskStore: () => { const store = real.createTaskStore(); made.push(store); return store; } };
});

/** "+" opens Home; pick a folder (no recents in these snapshots), type a message and press Send. */
const startTask = (user: ReturnType<typeof userEvent.setup>, folder = "~/project") =>
  startFromHome(user, { screen, within }, folder);

/** A task's Close button lives in its own panel (v6: the close sits in the task's header row, not in the tab strip). */
const closeBtn = (n: 1 | 2) =>
  document.querySelector<HTMLButtonElement>(`#panel-000000000000000${n} [data-task-action="close"]`)!;

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };

it("exposes one main landmark for the managed workspace, separate from its header", () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  const view = render(<ManagedApp token={null} open={open} />);
  const main = screen.getByRole("main");
  const header = screen.getByRole("banner");
  expect(header.parentElement).toBe(main.parentElement);
  expect(main).not.toContainElement(header);
  expect(main).toHaveTextContent("Open chela from the link it printed in the terminal.");
  expect(sockets.size).toBe(0);

  view.rerender(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  expect(screen.getByRole("main")).toBe(main);
  expect(within(main).getByText("Task controls connected")).toBeVisible();
  // The task tabs live in the header (v6), not in main.
  expect(within(header).getByRole("tablist", { name: "Tasks" })).toBeVisible();
  expect(within(main).getByRole("tabpanel", { name: /^Task 1/ })).toBeVisible();
});

it("opens find only in the selected task and does not retain searches when switching", async () => {
  const event = managementEvent(JSON.stringify({ type: "snapshot", tasks: [initial, other] }));
  if (!event || event.type !== "snapshot") throw new Error("valid fixture");
  const open = () => new FixtureSocket() as unknown as WebSocket;
  render(<ManagedDeck token="fixture" connected inFlight={false} startupFailures={[]} open={open}
    create={vi.fn()} close={vi.fn()} tasks={event.tasks} />);
  const user = userEvent.setup();
  const secondTab = screen.getByRole("tab", { name: /^Task 2/ });
  await user.click(secondTab);
  fireEvent.keyDown(document, { key: "f", metaKey: true });
  const panel = screen.getByRole("tabpanel", { name: /^Task 2/ });
  const input = within(panel).getByRole("searchbox");
  expect(input).toHaveFocus();
  expect(screen.getAllByRole("search", { hidden: true })).toHaveLength(1);
  fireEvent.change(input, { target: { value: "sample" } });
  await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
  expect(screen.queryByRole("search", { hidden: true })).not.toBeInTheDocument();
  await user.click(secondTab);
  fireEvent.keyDown(document, { key: "f", metaKey: true });
  expect(within(panel).getByRole("searchbox")).toHaveValue("");
});

it("keeps roving tab focus, selected panel and keyboard activation in sync", async () => {
  const event = managementEvent(JSON.stringify({ type: "snapshot", tasks: [initial, other] }));
  if (!event || event.type !== "snapshot") throw new Error("valid fixture");
  const create = vi.fn();
  const close = vi.fn();
  render(<ManagedDeck token="fixture" connected inFlight={false} startupFailures={[]}
    open={() => new FixtureSocket() as unknown as WebSocket} create={create} close={close}
    tasks={event.tasks} />);
  const user = userEvent.setup();
  const firstTab = screen.getByRole("tab", { name: /^Task 1/ });
  const secondTab = screen.getByRole("tab", { name: /^Task 2/ });
  await user.tab();
  expect(firstTab).toHaveFocus();
  for (const [key, selected, other] of [
    ["{End}", secondTab, firstTab], ["{Home}", firstTab, secondTab],
    ["{ArrowLeft}", secondTab, firstTab], ["{ArrowRight}", firstTab, secondTab],
  ] as const) {
    await user.keyboard(key);
    expect(selected).toHaveFocus();
    expect(selected).toHaveAttribute("aria-selected", "true");
    expect(selected).toHaveAttribute("tabindex", "0");
    expect(other).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("tabpanel")).toHaveAttribute("id", selected.getAttribute("aria-controls"));
  }
  expect(create).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("keeps the surviving task and its draft while management confirms Close", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = vi.fn((url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  });
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [initial, other] }));
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const b = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
  act(() => { a.onopen?.(); b.onopen?.(); });
  const user = userEvent.setup();
  const panel = within(screen.getByRole("tabpanel"));
  expect(panel.getByRole("textbox", { name: "Message to chela" })).toHaveAttribute("id", "composer-input");
  expect(document.querySelectorAll("#composer-input")).toHaveLength(1);
  act(() => {
    a.frame({ type: "turn_started" });
    a.frame({ type: "text", text: "reply A" });
    a.frame({ type: "turn_ended", stop_reason: "done" });
    a.frame({ type: "activity", category: "upstream_warning" });
  });
  expect(await panel.findByText("reply A")).toBeVisible();
  expect(panel.getByText("chela reported a nonfatal error")).toBeVisible();
  await user.type(panel.getByRole("textbox"), "keep A");
  await user.click(closeBtn(2));
  expect(management.sent.map((value) => JSON.parse(value))).toEqual([{ type: "close", task: second }]);
  expect(closeBtn(1)).toHaveAttribute("aria-disabled", "true");
  expect(closeBtn(2)).toHaveAttribute("aria-disabled", "true");
  // Disabled, not hidden: still focusable, with the reason described and drawn in its tooltip.
  expect(closeBtn(1)).toHaveAccessibleDescription("Another task action is still in progress.");
  expect(closeBtn(1).querySelector("[data-tip]")).toHaveAttribute("data-reason", "Another task action is still in progress.");
  act(() => management.frame({ type: "result", operation: "close", id: second, disposition: "accepted" }));
  expect(screen.getByRole("tab", { name: /^Task 2/ })).toBeInTheDocument();
  act(() => management.frame({ type: "snapshot", tasks: [initial, { ...other, phase: "closing" }] }));
  expect(plusButton()).not.toHaveAttribute("aria-disabled");
  act(() => { b.frame({ type: "managed_prompt_tail" }); b.close(); });
  expect(b.closed).toBe(true);
  expect(closeBtn(2)).toHaveAccessibleDescription("This task is already closing.");
  act(() => management.frame({ type: "snapshot", tasks: [initial, { ...other, phase: "unconfirmed" }] }));
  expect(closeBtn(2)).toHaveAccessibleDescription("This task can't be closed in its current state.");
  expect(closeBtn(1)).not.toHaveAttribute("aria-disabled");
  expect(closeBtn(2)).toHaveAttribute("aria-disabled", "true");
  expect(plusButton()).not.toHaveAttribute("aria-disabled");
  expect(document.getElementById(`composer-${second}`)).toBeDisabled();
  expect(screen.getByText("Task 2: Task exit could not be confirmed")).toBeVisible();
  expect(screen.queryByText("A task closed")).toBeNull();
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  expect(screen.queryByRole("tab", { name: /^Task 2/ })).toBeNull();
  expect(screen.getByRole("tab", { name: /^Task 1/ })).toHaveFocus();
  expect(plusButton()).not.toHaveAttribute("aria-disabled");
  expect(panel.getByRole("textbox")).toHaveValue("keep A");
  expect(panel.getByText("reply A")).toBeVisible();
  expect(panel.getByText("chela reported a nonfatal error")).toBeVisible();
  expect(screen.getByRole("status", { name: "Task updates" })).toHaveTextContent("A task closed");
  // #366: the line is announced but never drawn over the Find bar.
  expect(within(screen.getByRole("status", { name: "Task updates" })).getByText("A task closed")).toHaveClass("sr-only");
  await user.click(panel.getByRole("button", { name: "Send" }));
  expect(a.sent.map((value) => JSON.parse(value))).toEqual([{ type: "managed_prompt", id: 1, prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), text: "keep A" }]);
  act(() => a.frame({ type: "managed_prompt_queued", id: 1 }));
  expect(within(panel.getByRole("log")).queryByText("Sent.")).toBeNull();
  expect(a.closed).toBe(false);
  expect(open).toHaveBeenCalledTimes(3);
});

it("keeps two live clients and drafts independent across selection and closes an inactive task", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = vi.fn((url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  });
  const close = vi.fn();
  const create = vi.fn();
  const snapshot = managementEvent(JSON.stringify({ type: "snapshot", tasks: [initial, other] }));
  if (!snapshot || snapshot.type !== "snapshot") throw new Error("valid fixture");
  const props = { token: "fixture", connected: true, inFlight: false, startupFailures: [], open, close, create };
  const view = render(<ManagedDeck {...props} tasks={snapshot.tasks} />);
  expect(open).toHaveBeenCalledTimes(2);
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const b = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
  act(() => { a.onopen?.(); b.onopen?.(); });
  const taskUpdates = screen.getByRole("status", { name: "Task updates" });
  expect(taskUpdates).toHaveTextContent("Task 2: Task ready");

  const active = () => within(screen.getByRole("tabpanel"));
  const user = userEvent.setup();
  await user.type(active().getByRole("textbox"), "draft A");
  const tab = screen.getByRole("tab", { name: /^Task 1/ });
  tab.focus();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByRole("tab", { name: /^Task 2/ })).toHaveFocus();
  await user.type(active().getByRole("textbox"), "prompt B");
  await user.click(active().getByRole("button", { name: "Send" }));
  expect(a.sent).toEqual([]);
  expect(b.sent.map((value) => JSON.parse(value))).toEqual([{ type: "managed_prompt", id: 1, prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), text: "prompt B" }]);
  act(() => {
    b.frame({ type: "managed_prompt_queued", id: 1 });
    b.frame({ type: "managed_prompt_state", id: 1, state: "sent" });
    b.frame({ type: "turn_started" });
    b.frame({ type: "text", text: "partial B" });
    b.frame({ type: "approval_status", waiting: true });
    b.frame({ type: "helper_started", helper: 0, kind: "fork", model: null, step: "t1", description: "private description", prompt: "private prompt" });
    b.frame({ type: "helper_answer", helper: 0, text: "private answer" });
  });
  const helperStore = (made as TaskStore[]).find((store) => store.getState().helpers.length > 0)!;
  expect(helperStore.getState().helpers[0]).toMatchObject({ description: "private description", answer: "private answer" });
  expect(await active().findByText("partial B")).toBeVisible();
  await user.click(tab);
  expect(active().getByRole("textbox")).toHaveValue("draft A");
  expect(open).toHaveBeenCalledTimes(2);

  await user.click(closeBtn(2));
  expect(tab).toHaveFocus();
  expect(close).toHaveBeenCalledWith(second);
  expect(create).not.toHaveBeenCalled();
  const [firstTask, secondTask] = snapshot.tasks;
  for (const phase of ["closing", "unconfirmed"] as const) {
    view.rerender(<ManagedDeck {...props} tasks={[firstTask!, { ...secondTask!, phase }]} />);
    if (phase === "closing") act(() => { b.frame({ type: "managed_prompt_tail" }); b.close(); });
    const panel = within(document.getElementById(`panel-${second}`)!);
    act(() => b.frame({ type: "text", text: "retired task late reply" }));
    expect(panel.queryByText("retired task late reply")).toBeNull();
    expect(await panel.findByText("partial B")).toBeInTheDocument();
    expect(await panel.findByText("Reply may be incomplete.")).toBeInTheDocument();
    expect(panel.queryByText(/Connected/)).toBeNull();
    expect(panel.queryByText(/waiting for your OK/)).toBeNull();
    expect(screen.getByRole("status", { name: "Task updates" })).toBe(taskUpdates);
    expect(taskUpdates).toHaveTextContent(phase === "closing" ? "Task 2: Stopping task" : "Task 2: Task exit could not be confirmed");
    expect(active().getByRole("textbox")).toHaveValue("draft A");
    expect(a.closed).toBe(false);
  }
  view.rerender(<ManagedDeck {...props} tasks={snapshot.tasks.slice(0, 1)} />);
  expect(b.closed).toBe(true);
  // The chat is closed: the helper's text is gone from memory, its counts and state stay.
  expect(helperStore.getState().helpers[0]).toMatchObject({ description: null, prompt: null, answer: null, number: 0 });
  expect(a.closed).toBe(false);
  act(() => b.frame({ type: "text", text: "closed task" }));
  expect(active().queryByText("closed task")).toBeNull();
  expect(active().getByRole("textbox")).toHaveValue("draft A");
});

it("fences old task state and sockets when the launch session changes", async () => {
  const sockets: FixtureSocket[] = [];
  const open = vi.fn<(url: string, protocols: string[]) => WebSocket>(() => {
    const socket = new FixtureSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  });
  const view = render(<ManagedApp token="first-session" open={open} />);
  act(() => sockets[0]!.frame({ type: "snapshot", tasks: [initial] }));
  act(() => {
    sockets[1]!.onopen?.();
    sockets[1]!.frame({ type: "turn_started" });
    sockets[1]!.frame({ type: "text", text: "old reply" });
    sockets[1]!.frame({ type: "turn_ended", stop_reason: "done" });
  });
  expect(await screen.findByText("old reply")).toBeVisible();
  await userEvent.type(screen.getByRole("textbox"), "old draft");

  view.rerender(<ManagedApp token="next-session" open={open} />);
  expect(sockets).toHaveLength(3);
  expect(sockets.slice(0, 2).every((socket) => socket.closed)).toBe(true);
  expect(screen.queryByRole("tab")).toBeNull();
  act(() => sockets[0]!.frame({ type: "snapshot", tasks: [initial] }));
  expect(sockets).toHaveLength(3);
  act(() => sockets[2]!.frame({ type: "snapshot", tasks: [initial] }));
  expect(sockets).toHaveLength(4);
  expect(open.mock.calls[3]?.[1]).toEqual(["chela.v1.next-session"]);
  expect(screen.queryByText("old reply")).toBeNull();
  expect(screen.getByRole("textbox")).toHaveValue("");
});

it("recovers focus as tasks arrive and leave and translates duplicate receipts", async () => {
  const sockets: FixtureSocket[] = [];
  const open = () => {
    const socket = new FixtureSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets[0]!;
  expect(screen.queryByText("No open tasks")).toBeNull();
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  expect(screen.getByText("Task controls connected")).toBeVisible();
  const user = userEvent.setup();
  const newTask = plusButton();
  await startTask(user);
  const { request } = JSON.parse(management.sent[0]!);
  act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "duplicate" }));
  expect(screen.getByText(/This task action was already received/)).toBeVisible();
  // Home is the empty state: it keeps the message, and stops waiting.
  expect(screen.getByRole("textbox", { name: "Message to chela" })).toHaveValue("Tidy this folder");
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  expect(screen.getByRole("tab", { name: /^Task 1/ })).toHaveFocus();
  await user.click(closeBtn(1));
  act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  expect(newTask).toHaveFocus();
});

it("does not give a closure announcement the surviving task's new name", async () => {
  const sockets: FixtureSocket[] = [];
  const open = () => {
    const socket = new FixtureSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets[0]!;
  act(() => management.frame({ type: "snapshot", tasks: [initial, other] }));
  const survivor = screen.getByRole("tab", { name: /^Task 2/ });
  await userEvent.click(closeBtn(1));
  expect(management.sent.map((value) => JSON.parse(value))).toEqual([{ type: "close", task: first }]);
  act(() => management.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  const updates = screen.getByRole("status", { name: "Task updates" });
  expect(updates).not.toHaveTextContent("A task closed");
  act(() => management.frame({ type: "snapshot", tasks: [{ ...initial, phase: "closing" }, other] }));
  expect(updates).not.toHaveTextContent("A task closed");
  act(() => management.frame({ type: "snapshot", tasks: [other] }));
  // The survivor keeps the number it had (#368): closing Task 1 never renames Task 2.
  expect(screen.getByRole("tab", { name: /^Task 2/ })).toBe(survivor);
  expect(survivor).toHaveFocus();
  expect(updates).toHaveTextContent("A task closed");
  expect(updates).not.toHaveTextContent("Task 1 closed");
  expect(sockets[1]!.closed).toBe(true);
  expect(sockets[2]!.closed).toBe(false);
});

it("announces a reported startup failure without calling it a confirmed close", () => {
  const management = new FixtureSocket();
  render(<ManagedApp token="fixture" open={() => management as unknown as WebSocket} />);
  const updates = screen.getByRole("status", { name: "Task updates" });
  act(() => management.frame({ type: "snapshot", tasks: [{ ...initial, phase: "starting" }] }));
  expect(screen.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  act(() => management.frame({ type: "snapshot", tasks: [], failed: first }));
  expect.soft(within(updates).queryByText("Task could not start")).toBeVisible();
  expect(screen.queryByText("A task closed")).toBeNull();
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  expect.soft(within(updates).queryByText("Task could not start")).toBeVisible();
  act(() => management.frame({ type: "snapshot", tasks: [{ ...other, phase: "failed" }] }));
  expect(within(updates).getByText("Task 2: Task could not start")).toBeVisible();
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  const notice = within(updates).getByText("2 tasks could not start");
  expect.soft(notice).toBeVisible();
  expect.soft(notice.closest(".sr-only")).toBeNull();
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  expect(within(updates).getByText("2 tasks could not start")).toBe(notice);
  expect(notice).toBeVisible();
  expect(screen.queryByText("A task closed")).toBeNull();
  act(() => management.frame({ type: "snapshot", tasks: [{ ...initial, phase: "starting" }] }));
  expect(updates).not.toHaveTextContent("could not start");
});

it("distinguishes an unobserved removal from closure and announces successive confirmations", () => {
  const management = new FixtureSocket();
  render(<ManagedApp token="fixture" open={() => management as unknown as WebSocket} />);
  const updates = screen.getByRole("status", { name: "Task updates" });
  const firstClosing = { ...initial, phase: "closing" };
  const secondClosing = { ...other, phase: "unconfirmed" };
  const frame = (tasks: object[]) => act(() => management.frame({ type: "snapshot", tasks }));
  frame([{ ...initial, phase: "starting" }]);
  frame([]);
  expect.soft(updates).toHaveTextContent("A task is no longer listed");
  expect.soft(updates).not.toHaveTextContent("A task closed");
  frame([firstClosing, secondClosing]);
  frame([secondClosing]);
  const firstNotice = within(updates).getByText("A task closed");
  frame([]);
  const nextNotice = within(updates).getByText("A task closed");
  expect(nextNotice).not.toBe(firstNotice);
  expect(firstNotice).not.toBeInTheDocument();
});

it.each(["receipt-first", "snapshot-first", "unknown"] as const)("attributes a coalesced Close (%s)", async (order) => {
  const sockets: FixtureSocket[] = [];
  render(<ManagedApp token="fixture" open={() => {
    const socket = new FixtureSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  }} />);
  const manager = sockets[0]!;
  const snapshot = (tasks: object[]) => act(() => manager.frame({ type: "snapshot", tasks }));
  const receipt = () => act(() => manager.frame({ type: "result", operation: "close", id: first,
    disposition: order === "unknown" ? "unknown" : "accepted" }));
  snapshot([initial, other]);
  await userEvent.setup().click(closeBtn(1));
  if (order === "receipt-first") receipt();
  snapshot([other]);
  const status = screen.getByRole("status", { name: "Task updates" });
  if (order !== "receipt-first") {
    expect(status).not.toHaveTextContent(/A task (?:closed|is no longer listed)/);
    receipt();
  }
  expect(status).toHaveTextContent(order === "unknown" ? "A task is no longer listed" : "A task closed");
});

it.each([false, true])("preserves a failed startup during another task's Close (marker: %s)", (marker) => {
  const sockets: FixtureSocket[] = [];
  render(<ManagedApp token="fixture" open={() => {
    const socket = new FixtureSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  }} />);
  const management = sockets[0]!;
  const updates = screen.getByRole("status", { name: "Task updates" });
  act(() => management.frame({ type: "snapshot", tasks: [initial, { ...other, phase: "failed" }] }));
  act(() => management.frame({ type: "snapshot", tasks: [initial], ...(marker ? { failed: second } : {}) }));
  const notice = within(updates).getByText("Task could not start");
  expect(notice).toBeVisible();
  act(() => management.frame({ type: "snapshot", tasks: [{ ...initial, phase: "closing" }] }));
  expect(within(updates).getByText("Task could not start")).toBe(notice);
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  expect(notice).toBeVisible();
  expect(within(updates).getByText("A task closed")).toBeVisible();
});

it("retains a failed startup with unresolved exit and attributes its eventual removal correctly", () => {
  const management = new FixtureSocket();
  render(<ManagedApp token="fixture" open={() => management as unknown as WebSocket} />);
  const updates = screen.getByRole("status", { name: "Task updates" });
  act(() => management.frame({ type: "snapshot", tasks: [{ ...initial, phase: "failed_unconfirmed" }] }));
  expect(within(updates).getByText("Task 1: Task could not start. Its exit could not be confirmed")).toBeVisible();
  expect(within(updates).getByText("Quit chela app.")).toBeVisible();
  expect(within(updates).queryByText(/switch to another task/i)).toBeNull();
  expect(closeBtn(1)).toHaveAttribute("aria-disabled", "true");
  act(() => management.frame({ type: "snapshot", tasks: [] }));
  expect(within(updates).getByText("Task could not start")).toBeVisible();
  expect(within(updates).queryByText(/closed|no longer listed/)).toBeNull();
});

it("keeps a stopped task's history and draft without connecting a stopped route on refresh", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = vi.fn((url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  });
  const view = render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const stopped = { ...initial, phase: "stopped" };
  act(() => management.frame({ type: "snapshot", tasks: [initial, other] }));
  const child = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const peer = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
  act(() => {
    child.onopen?.();
    child.frame({ type: "turn_started" });
    child.frame({ type: "text", text: "last reply" });
    child.frame({ type: "turn_ended", stop_reason: "done" });
  });
  expect(await screen.findByText("last reply")).toBeVisible();
  await userEvent.type(screen.getByRole("textbox"), "prompt awaiting receipt");
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(child.sent.map((frame) => JSON.parse(frame))).toEqual([
    { type: "managed_prompt", id: 1, prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), text: "prompt awaiting receipt" },
  ]);
  await userEvent.type(screen.getByRole("textbox"), "unsent draft");
  act(() => management.frame({ type: "snapshot", tasks: [stopped, other] }));
  expect(screen.getByRole("textbox")).toBeDisabled();
  expect(child.closed).toBe(false);
  act(() => {
    child.frame({ type: "managed_prompt_queued", id: 1 });
    child.frame({ type: "turn_started" });
    child.frame({ type: "text", text: "reply after stopped snapshot" });
    child.frame({ type: "turn_ended", stop_reason: "done" });
    child.frame({ type: "agent_stopped", reason: "chela_ended" });
    child.onclose?.({ code: 4001 });
  });
  expect(screen.getByText("reply after stopped snapshot")).toBeVisible();
  expect(within(screen.getByRole("log")).queryByText("Sent.")).toBeNull();
  expect(peer.closed).toBe(false);
  expect(screen.getByRole("alert")).toHaveTextContent("Close this task or switch to another tab.");
  expect(screen.getByRole("alert")).not.toHaveTextContent("Restart chela app");
  expect(within(screen.getByRole("status", { name: "Task updates" })).queryByText(/quit chela app/i)).toBeNull();
  expect(screen.getByText("last reply")).toBeVisible();
  expect(screen.getByRole("textbox")).toHaveValue("unsent draft");
  expect(screen.getByRole("textbox")).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(closeBtn(1)).not.toHaveAttribute("aria-disabled");
  expect(open).toHaveBeenCalledTimes(3);
  view.unmount();

  render(<ManagedApp token="fixture" open={open} />);
  const refreshed = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => refreshed.frame({ type: "snapshot", tasks: [stopped] }));
  expect(screen.getByRole("status", { name: "Task updates" })).toHaveTextContent("Task 1: Task stopped");
  expect(open).toHaveBeenCalledTimes(4);
  await userEvent.click(closeBtn(1));
  expect(refreshed.sent.map((value) => JSON.parse(value))).toEqual([{ type: "close", task: first }]);
  act(() => refreshed.frame({ type: "result", operation: "close", id: first, disposition: "accepted" }));
  expect(screen.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  act(() => refreshed.frame({ type: "snapshot", tasks: [] }));
  expect(screen.queryByRole("tab")).toBeNull();
  expect(screen.getByRole("status", { name: "Task updates" })).toHaveTextContent("A task closed");
});

it("a stopped task still opens a listed file on its open socket while chat stays disabled (#268)", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  const child = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => {
    child.onopen?.();
    child.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write" });
    child.frame({ type: "changed_files", files: ["notes.md"], more: 0, outside: 0, unshown: 0, unlisted: false });
    child.frame({ type: "agent_stopped", reason: "chela_ended" });
  });
  act(() => management.frame({ type: "snapshot", tasks: [{ ...initial, phase: "stopped" }] }));
  expect(child.closed).toBe(false);
  expect(screen.getByRole("textbox")).toBeDisabled();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Changes, 1 file" }));
  await user.click(screen.getByRole("button", { name: /^notes\.md/ }));
  const asked = child.sent.map((frame) => JSON.parse(frame) as { type: string; id: string; path: string }).filter((c) => c.type === "preview");
  expect(asked).toEqual([{ type: "preview", id: expect.any(String), path: "notes.md" }]);
  act(() => child.frame({ type: "preview", id: asked[0]!.id, path: "notes.md", text: "# kept" }));
  expect(screen.getByText("# kept")).toBeVisible();
  // The task's close ends the socket: terminal, no redial.
  act(() => child.onclose?.({ code: 4001 }));
  expect(sockets.size).toBe(2);
});

it("a stopped snapshot without agent_stopped cancels the queued redial and keeps an open socket (#268)", () => {
  vi.useFakeTimers();
  try {
    const sockets = new Map<string, FixtureSocket>();
    const open = vi.fn((url: string) => {
      const socket = new FixtureSocket();
      sockets.set(url, socket);
      return socket as unknown as WebSocket;
    });
    render(<ManagedApp token="fixture" open={open} />);
    const management = sockets.get("ws://127.0.0.1:44125/manage")!;
    act(() => management.frame({ type: "snapshot", tasks: [initial] }));
    const child = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
    // The socket drops without a stop frame: a redial is queued.
    act(() => { child.onopen?.(); child.onclose?.(); });
    act(() => management.frame({ type: "snapshot", tasks: [{ ...initial, phase: "stopped" }] }));
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(open).toHaveBeenCalledTimes(2); // /manage and the one task socket: no redial into a 404 loop

    // A socket that is still open is not closed by the snapshot.
    const peer = new Map<string, FixtureSocket>();
    const open2 = vi.fn((url: string) => {
      const socket = new FixtureSocket();
      peer.set(url, socket);
      return socket as unknown as WebSocket;
    });
    cleanup();
    render(<ManagedApp token="fixture" open={open2} />);
    act(() => peer.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [initial] }));
    const live = peer.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
    act(() => live.onopen?.());
    act(() => peer.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [{ ...initial, phase: "stopped" }] }));
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(live.closed).toBe(false);
    expect(open2).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("does not redial a naturally stopped task while management delivery is pending", () => {
  vi.useFakeTimers();
  try {
    const sockets = new Map<string, FixtureSocket>();
    const open = vi.fn((url: string) => {
      const socket = new FixtureSocket();
      sockets.set(url, socket);
      return socket as unknown as WebSocket;
    });
    render(<ManagedApp token="fixture" open={open} />);
    const management = sockets.get("ws://127.0.0.1:44125/manage")!;
    act(() => management.frame({ type: "snapshot", tasks: [initial, other] }));
    const child = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
    act(() => {
      child.onopen?.();
      child.frame({ type: "agent_stopped", reason: "chela_ended" });
      child.onclose?.();
      vi.advanceTimersByTime(1_000);
    });
    expect(open).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("alert")).toHaveTextContent("chela stopped.");
  } finally {
    vi.useRealTimers();
  }
});

it("treats a managed terminal close as stopped without an agent frame or snapshot", () => {
  vi.useFakeTimers();
  try {
    const sockets = new Map<string, FixtureSocket>();
    const open = vi.fn((url: string) => {
      const socket = new FixtureSocket();
      sockets.set(url, socket);
      return socket as unknown as WebSocket;
    });
    render(<ManagedApp token="fixture" open={open} />);
    act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [initial] }));
    const child = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
    act(() => {
      child.onopen?.();
      child.onclose?.({ code: 4001 });
      vi.advanceTimersByTime(30_000);
    });
    expect(open).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByText("Task connection ended.")).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("guides recovery without suggesting a disabled Close for an unconfirmed exit", async () => {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [initial, other] }));
  const child = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => {
    child.onopen?.();
    child.frame({ type: "agent_stopped", reason: "chela_ended" });
  });
  act(() => management.frame({
    type: "snapshot",
    tasks: [{ ...initial, phase: "unconfirmed" }, other],
  }));
  const updates = screen.getByRole("status", { name: "Task updates" });
  expect(within(updates).getByText("Switch to another task or quit chela app.")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("chela stopped.");
  expect(screen.queryByText("Close this task or switch to another tab.")).toBeNull();
  expect(closeBtn(1)).toHaveAttribute("aria-disabled", "true");
  expect(closeBtn(2)).not.toHaveAttribute("aria-disabled");
  expect(plusButton()).not.toHaveAttribute("aria-disabled");
  try {
    await act(() => i18n.changeLanguage("th"));
    expect(within(updates).getByText("สลับไปงานอื่นหรือออกจาก chela app")).toBeVisible();
  } finally {
    await act(() => i18n.changeLanguage("en"));
  }
});

it.each([undefined, second])("retains an earlier observed failure with history %s", (failed) => {
  const socket = new FixtureSocket();
  render(<ManagedApp token="fixture" open={() => socket as unknown as WebSocket} />);
  const frame = (tasks: object[], marker?: string) =>
    act(() => socket.frame({ type: "snapshot", tasks, failed: marker }));
  const starting = { ...other, phase: "starting" };
  frame([{ ...initial, phase: "failed" }, starting]);
  frame([starting]);
  frame([{ ...other, phase: "failed" }], failed);
  frame([], failed);
  const updates = screen.getByRole("status", { name: "Task updates" });
  expect(within(updates).getByText("2 tasks could not start")).toBeVisible();
  expect(updates).not.toHaveTextContent(/closed|no longer listed/);
});

it("attributes failure in a snapshot that already admits a replacement", () => {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const updates = screen.getByRole("status", { name: "Task updates" });
  act(() => management.frame({ type: "snapshot", tasks: [initial, { ...other, phase: "starting" }] }));
  const replacement = { task: "0000000000000003", request: "001122aabbccddef", phase: "starting" };
  act(() => management.frame({ type: "snapshot", tasks: [initial, replacement], failed: second }));
  expect(within(updates).getByText("Task could not start")).toBeVisible();
  expect(within(updates).getByText("Task 3: Starting task…")).toBeVisible();
  expect(within(updates).queryByText(/closed|no longer listed/)).toBeNull();
});

it.each([false, true])("shows both coalesced failures and allows later startup to supersede them (rows seen: %s)", (seen) => {
  const sockets = new Map<string, FixtureSocket>();
  render(<ManagedApp token="fixture" open={(url) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  }} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const updates = screen.getByRole("status", { name: "Task updates" });
  const third = { task: "0000000000000003", request: "001122aabbccddef", phase: "starting" };
  const fourth = { task: "0000000000000004", request: "001122aabbccddf0", phase: "starting" };
  const frame = (tasks: object[], failed?: string[]) =>
    act(() => management.frame({ type: "snapshot", tasks, failed }));

  if (seen) {
    frame([{ ...initial, request: "001122aabbccddec", phase: "closing" }, { ...other, phase: "starting" }]);
  }
  const history = [second, first];
  frame([third], history);
  const notice = within(updates).getByText("2 tasks could not start");
  expect(notice).toBeVisible();
  expect(updates).not.toHaveTextContent(/closed|no longer listed|000000000000000[12]/);

  const ready = { ...third, phase: "ready" };
  frame([ready], history);
  expect(within(updates).getByText("2 tasks could not start")).toBe(notice);
  frame([ready, fourth], history);
  expect(notice).not.toBeInTheDocument();
  frame([{ ...third, phase: "closing" }, fourth], history);
  frame([fourth], history);
  expect(within(updates).getByText("A task closed")).toBeVisible();
  expect(updates).not.toHaveTextContent(/could not start|no longer listed/);
});

function managed() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  return { sockets, open, management: () => sockets.get("ws://127.0.0.1:44125/manage")! };
}

it("keeps tab names free of the status dot and marks phases visually only", () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial, { ...other, phase: "stopped" }] }));
  const tabs = screen.getAllByRole("tab");
  // The status icon is aria-hidden (its glyph is not in the name); its words follow the visible label.
  expect(tabs[0]).toHaveAccessibleName("Task 1, Ready");
  expect(tabs[1]).toHaveAccessibleName("Task 2, Can't continue");
  expect(tabs[1]).toHaveAttribute("title", "\u2068Task 2\u2069 — Can't continue");
  for (const tab of tabs) expect(tab.querySelectorAll('span[aria-hidden="true"]')).toHaveLength(1);
  expect(screen.getByRole("status", { name: "Task updates" })).toHaveTextContent("Task 2: Task stopped");
});

it("offers Language only in Settings, in every managed state, without touching the management socket", async () => {
  const user = userEvent.setup();
  const { sockets, open, management } = managed();
  const settingsRoundTrip = async () => {
    expect(screen.queryByRole("radiogroup", { name: "Language" })).toBeNull();
    const before = sockets.size;
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(screen.getByRole("tab", { name: "Language & display" }));
    expect(screen.getByRole("radiogroup", { name: "Language" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Skills" }));
    expect(screen.queryByRole("radiogroup", { name: "Language" })).toBeNull();
    expect(sockets.size).toBe(before);
  };
  const view = render(<ManagedApp token={null} open={open} />);
  await settingsRoundTrip();
  view.rerender(<ManagedApp token="fixture" open={open} />);
  await settingsRoundTrip();
  act(() => management().frame({ type: "snapshot", tasks: [initial, other] }));
  await user.click(screen.getByRole("tab", { name: /^Task 2/ }));
  await settingsRoundTrip();
  expect(management().closed).toBe(false);
  await user.click(screen.getByRole("tab", { name: /^Task 2/ }));
  expect(screen.getByRole("tab", { name: /^Task 2/ })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("tabpanel", { name: /^Task 2/ })).toBeVisible();
});

it("keeps the task tabs visible on Settings and returns to the activated task with its draft and sockets", async () => {
  const user = userEvent.setup();
  const { sockets, open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial, other] }));
  for (const socket of sockets.values()) act(() => socket.onopen?.());
  const composer = screen.getByRole("textbox", { name: "Message to chela" });
  await user.type(composer, "draft one");
  const live = [...sockets.values()];
  await user.click(screen.getByRole("button", { name: "Settings" }));
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  expect(screen.getByRole("tablist", { name: "Tasks" })).toBeVisible();
  expect(screen.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  expect(screen.queryByRole("tabpanel", { name: /^Task/ })).toBeNull();
  expect(composer).toBeInTheDocument();
  expect(composer).not.toBeVisible();
  expect(screen.getByRole("status", { name: "Task updates" })).toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: /^Task 2/ }));
  expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: /^Task 2/ })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("tabpanel", { name: /^Task 2/ })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  screen.getByRole("tab", { name: /^Task 1/ }).focus();
  await user.keyboard("{ArrowRight}{ArrowLeft}");
  expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeInTheDocument();
  expect(screen.getByRole("tabpanel", { name: /^Task 1/ })).toBeVisible();
  expect(composer).toHaveValue("draft one");
  expect([...sockets.values()]).toEqual(live);
  expect(live.every((socket) => !socket.closed)).toBe(true);
});

it("keeps the manager notice, Retry and task updates visible and announced on Settings", async () => {
  const user = userEvent.setup();
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial, { ...other, phase: "stopped" }] }));
  await user.click(screen.getByRole("button", { name: "Settings" }));
  const updates = screen.getByRole("status", { name: "Task updates" });
  expect(updates).toBeVisible();
  expect(within(updates).getByText("Task 2: Task stopped")).toBeVisible();
  act(() => management().frame({ type: "snapshot", tasks: [initial] }));
  expect(within(updates).getByText(/closed|no longer listed/)).toBeVisible();
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  cleanup();
  render(<ManagedApp token="fixture" open={() => { throw new Error("refused"); }} />);
  await user.click(screen.getByRole("button", { name: "Settings" }));
  expect(document.querySelector('p[role="status"]')).toBeVisible();
  expect(document.querySelector('p[role="status"]')).toHaveClass("text-warn");
  expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
});

it("create from Settings returns to Tasks with focus on a visible element", async () => {
  const user = userEvent.setup();
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial] }));
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await startTask(user);
  const request = JSON.parse(management().sent[0]!).request;
  act(() => management().frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
  act(() => management().frame({ type: "snapshot", tasks: [initial, { task: second, request, phase: "ready" }] }));
  expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: /^Task 2/ })).toHaveAttribute("aria-selected", "true");
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement).toBeVisible();
});

it("keeps the management status first among status paragraphs and after the strip", () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial, other] }));
  const status = document.querySelector('p[role="status"]')!;
  expect(status).toHaveTextContent("Task controls connected");
  expect(screen.getByRole("tablist").compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("emphasises the management status when the manager fails, not while it is ready", () => {
  const managementStatus = () => document.querySelector("p[role=status]");
  const failed = render(<ManagedApp token="fixture" open={() => { throw new Error("refused"); }} />);
  expect(managementStatus()).toHaveClass("text-warn");
  expect(managementStatus()).not.toHaveClass("text-muted");
  failed.unmount();
  const management = new FixtureSocket();
  render(<ManagedApp token="fixture" open={() => management as unknown as WebSocket} />);
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  expect(managementStatus()).toHaveTextContent("Task controls connected");
  // Connected and fine: the line is for screen readers only (v6 shows no status strip).
  expect(managementStatus()).toHaveClass("sr-only");
  expect(managementStatus()).not.toHaveClass("text-warn");
});

it("never re-shows a dismissed model refusal when a preferences save or another command completes", async () => {
  const event = managementEvent(JSON.stringify({ type: "snapshot", tasks: [initial] }));
  if (!event || event.type !== "snapshot") throw new Error("valid fixture");
  const create = vi.fn(() => true);
  const props = {
    token: "fixture", connected: true, startupFailures: [], tasks: event.tasks, create, close: vi.fn(),
    open: () => new FixtureSocket() as unknown as WebSocket,
  };
  const deck = (extra: { inFlight: boolean; saving?: boolean; outcome?: "model_not_offered" }) => <AppShell><ManagedDeck {...props} {...extra} /></AppShell>;
  const view = render(deck({ inFlight: false }));
  const user = userEvent.setup();
  await startTask(user);
  expect(create).toHaveBeenCalledTimes(1);
  view.rerender(deck({ inFlight: true }));
  // The create is refused while Home is open: Home keeps the message and explains it next to the composer.
  view.rerender(deck({ inFlight: false, outcome: "model_not_offered" }));
  const refusal = "That model is no longer offered. Pick another one.";
  expect(screen.getByRole("alert")).toHaveTextContent(refusal);
  expect(screen.getByRole("textbox", { name: "Message to chela" })).toHaveValue("Tidy this folder");
  await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
  expect(screen.queryByText(refusal)).toBeNull();
  // A save keeps New task and Close disabled while it waits, and its result raises nothing.
  view.rerender(deck({ inFlight: false, saving: true, outcome: "model_not_offered" }));
  expect(plusButton()).not.toHaveAttribute("aria-disabled");
  expect(closeBtn(1)).toHaveAttribute("aria-disabled", "true");
  view.rerender(deck({ inFlight: false, saving: false, outcome: "model_not_offered" }));
  expect(screen.queryByText(refusal)).toBeNull();
  expect(plusButton()).not.toHaveAttribute("aria-disabled");
  // Nor does any later command this deck did not send as a create.
  view.rerender(deck({ inFlight: true, outcome: "model_not_offered" }));
  view.rerender(deck({ inFlight: false, outcome: "model_not_offered" }));
  expect(screen.queryByText(refusal)).toBeNull();
});

it("still shows a create's model refusal that arrives after Home was left for Settings", async () => {
  const event = managementEvent(JSON.stringify({ type: "snapshot", tasks: [initial] }));
  if (!event || event.type !== "snapshot") throw new Error("valid fixture");
  const props = {
    token: "fixture", connected: true, startupFailures: [], tasks: event.tasks, create: vi.fn(() => true), close: vi.fn(),
    open: () => new FixtureSocket() as unknown as WebSocket,
  };
  const deck = (inFlight: boolean, outcome?: "model_not_offered") => (
    <AppShell><SafetyModeProvider mode="choose"><ManagedDeck {...props} inFlight={inFlight} outcome={outcome} /></SafetyModeProvider></AppShell>
  );
  const view = render(deck(false));
  const user = userEvent.setup();
  await startTask(user);
  view.rerender(deck(true));
  await user.click(screen.getByRole("button", { name: "Settings" }));
  expect(screen.queryByRole("textbox", { name: "Message to chela" })).toBeNull();
  view.rerender(deck(false, "model_not_offered"));
  expect(screen.getByText("That model is no longer offered. Pick another one.")).toBeVisible();
});

it("marks the selected tab with weight and a ring bar, not only a background (F1)", () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [initial, other] }));
  act(() => { for (const s of sockets.values()) s.onopen?.(); });
  const [one, two] = screen.getAllByRole("tab");
  expect(one).toHaveAttribute("aria-selected", "true");
  expect(one).toHaveClass("font-semibold", "border-b-2", "border-ring");
  expect(one).not.toHaveClass("bg-ctl-h");
  expect(two).not.toHaveClass("font-semibold");
  expect(two!.className).not.toContain("shadow-");
});

it("keeps the model-refusal status region mounted before its text, so it is announced (F7)", async () => {
  const event = managementEvent(JSON.stringify({ type: "snapshot", tasks: [initial] }));
  if (!event || event.type !== "snapshot") throw new Error("valid fixture");
  const props = {
    token: "fixture", connected: true, startupFailures: [], tasks: event.tasks, create: vi.fn(() => true), close: vi.fn(),
    open: () => new FixtureSocket() as unknown as WebSocket,
  };
  const deck = (inFlight: boolean, outcome?: "model_not_offered") => (
    <AppShell><SafetyModeProvider mode="choose"><ManagedDeck {...props} inFlight={inFlight} outcome={outcome} /></SafetyModeProvider></AppShell>
  );
  const view = render(deck(false));
  const region = () => screen.getAllByRole("status").find((el) => el.tagName === "P")!;
  const before = region();
  expect(before).toHaveTextContent("");
  const user = userEvent.setup();
  await startTask(user);
  view.rerender(deck(true));
  await user.click(screen.getByRole("button", { name: "Settings" }));
  view.rerender(deck(false, "model_not_offered"));
  expect(region()).toBe(before);
  expect(before).toHaveTextContent("That model is no longer offered. Pick another one.");
});

it.each(["composer", "isComposing", "keyCode 229"] as const)("keeps a rename draft open on Escape from %s", async (source) => {
  const { open, management, sockets } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial] }));
  const socket = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => { socket.onopen?.(); socket.frame({ type: "turn_started" }); });
  const u = userEvent.setup();
  const more = screen.getByRole("button", { name: "More actions for Task 1" });
  await u.click(more);
  await u.click(screen.getByRole("menuitem", { name: "Rename…" }));
  const dialog = screen.getByRole("dialog", { name: "Rename Task 1" });
  const field = within(dialog).getByRole("textbox", { name: "Name" });
  expect(field).toHaveFocus();
  await u.keyboard("Draft name");

  if (source === "composer") {
    const composer = screen.getByRole("textbox", { name: "Message to chela" });
    composer.focus();
    await u.keyboard("{Escape}");
    expect(composer).toHaveFocus();
    expect(socket.sent).toEqual([]);
    field.focus();
  } else {
    fireEvent.keyDown(field, { key: "Escape", ...(source === "isComposing" ? { isComposing: true } : { keyCode: 229 }) });
    expect(field).toHaveFocus();
  }
  expect(dialog).toBeVisible();
  expect(field).toHaveValue("Draft name");
  // Normal Escape works from any control inside the dialog, not just the field.
  within(dialog).getByRole("button", { name: "Save" }).focus();
  await u.keyboard("{Escape}");
  expect(dialog).not.toBeInTheDocument();
  expect(more).toHaveFocus();
  expect(screen.getByRole("tab")).toHaveAccessibleName("Task 1, Working");
});

it("renames across Home, tabs, palette and Changes, and drops the name on Close", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial] }));
  const u = userEvent.setup();
  await u.click(plusButton());
  const more = screen.getByRole("button", { name: "More actions for Task 1" });
  more.focus();
  await u.keyboard("{Enter}");
  expect(screen.getByRole("menuitem", { name: "Rename…" })).toHaveFocus();
  await u.keyboard("{End}{ArrowDown}{ArrowUp}{Home}{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(more).toHaveFocus();
  await u.keyboard(" {Tab}");
  expect(screen.queryByRole("menu")).toBeNull();
  await u.click(more);
  await u.click(screen.getByRole("menuitem", { name: "Rename…" }));
  await u.keyboard("{Control>}k{/Control}");
  expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
  const name = "חשבוניות!";
  const title = `Task 1 · \u2068${name}\u2069`;
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: name } });
  await u.click(screen.getByRole("button", { name: "Save" }));
  const tab = screen.getByRole("tab", { name: `${title}, Ready` });
  expect(tab.querySelector(".page-tab-label")).toHaveTextContent(/^חשבוניות!$/);
  expect(tab).toHaveAttribute("title", `\u2068${name}\u2069 — Ready`);
  await u.keyboard("{Control>}k{/Control}");
  const palette = screen.getByRole("dialog", { name: "Command palette" });
  fireEvent.change(within(palette).getByRole("combobox"), { target: { value: `· ${name}` } });
  const option = within(palette).getByRole("option", { name: /^Task 1 ·/ });
  expect(option).toHaveTextContent(title);
  await u.click(option);
  await u.keyboard("{Control>}k{/Control}");
  await u.keyboard("changes{Enter}");
  expect(screen.getByRole("heading", { name: /^Task 1 ·/ })).toHaveTextContent(title);
  expect(screen.getByRole("option", { name: /^Task 1 ·/ })).toHaveTextContent(title);
  expect(management().sent).toEqual([]);
  await u.click(tab);
  await u.click(closeBtn(1));
  act(() => management().frame({ type: "snapshot", tasks: [] }));
  act(() => management().frame({ type: "snapshot", tasks: [other] }));
  // A task that appears after Task 1 closed is a new task: it never takes the old number.
  expect(screen.getByRole("tab", { name: "Task 2, Ready" })).toBeVisible();
});

it("pins in both lists, hides only eligible tasks, and reveals hidden tasks needing an OK without a command", async () => {
  const { open, management, sockets } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial, other] }));
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const b = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
  const u = userEvent.setup();
  const tab = (n: number) => screen.getByRole("tab", { name: new RegExp(`^Task ${n},`) });
  const menu = (n: number) => u.click(screen.getByRole("button", { name: `More actions for Task ${n}` }));
  const item = (name: string) => screen.getByRole("menuitem", { name });
  const heading = () => screen.getByRole("heading", { name: "Open tasks" });
  act(() => { a.onopen?.(); a.frame({ type: "turn_started" }); });
  await menu(1);
  expect(screen.queryByRole("menuitem", { name: "Hide" })).toBeNull();
  await u.keyboard("{Escape}");
  screen.getByRole("textbox", { name: "Message to chela" }).focus();
  await u.keyboard("{Escape}");
  expect(a.sent).toEqual([]);
  expect(tab(1)).toHaveAccessibleName("Task 1, Working");
  act(() => a.frame({ type: "turn_ended", stop_reason: "done" }));
  act(() => { b.frame({ type: "turn_started" }); b.frame({ type: "turn_ended", stop_reason: "done" }); });
  await u.click(plusButton());
  await menu(2);
  await u.click(item("Pin to top"));
  expect(screen.getAllByRole("tab")).toEqual([tab(2), tab(1)]);
  expect(screen.getAllByRole("button", { name: /^More actions for Task/ }).map((el) => el.getAttribute("aria-label")))
    .toEqual(["More actions for Task 2", "More actions for Task 1"]);
  await u.click(tab(2));
  await u.keyboard("{Home}");
  expect(tab(2)).toHaveFocus();
  await u.keyboard("{ArrowRight}");
  expect(tab(1)).toHaveFocus();
  await menu(1);
  await u.click(item("Hide"));
  expect(heading()).toHaveFocus();
  expect(screen.queryByRole("tab", { name: /^Task 1/ })).toBeNull();
  expect(screen.getByText("Two tasks are open (1 hidden). Close one to start another.")).toBeVisible();
  await menu(2);
  await u.click(item("Unpin"));
  await menu(2);
  await u.click(item("Hide"));
  expect(screen.queryAllByRole("tab")).toHaveLength(0);
  const toggle = screen.getByRole("checkbox", { name: "Show hidden (2)" });
  await u.click(toggle);
  expect(screen.getAllByText("Hidden")).toHaveLength(2);
  await menu(2);
  await u.click(item("Show again"));
  expect(tab(2)).toBeVisible();
  await u.keyboard("{Control>}k{/Control}");
  await u.click(screen.getByRole("option", { name: /^Task 1/ }));
  expect(tab(1)).toHaveAttribute("aria-selected", "true");
  await u.click(plusButton());
  expect(screen.queryByRole("tab", { name: /^Task 1/ })).toBeNull();
  act(() => a.frame({ type: "approval_status", waiting: true }));
  expect(tab(1)).toHaveAccessibleName("Task 1, Needs your OK");
  expect(screen.queryByRole("checkbox", { name: /^Show hidden/ })).toBeNull();
  expect(management().sent).toEqual([]);
  expect(a.sent).toEqual([]);
  expect(b.sent).toEqual([]);
});

it("does not expose an empty tablist or announce no open tasks when Close leaves only a hidden task", async () => {
  const { open, management, sockets } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial, other] }));
  for (const id of [first, second]) {
    const socket = sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!;
    act(() => { socket.frame({ type: "turn_started" }); socket.frame({ type: "turn_ended", stop_reason: "done" }); });
  }
  const u = userEvent.setup();
  for (const n of [1, 2]) {
    await u.click(screen.getByRole("button", { name: `More actions for Task ${n}` }));
    await u.click(screen.getByRole("menuitem", { name: "Hide" }));
  }
  expect(screen.getByRole("checkbox", { name: "Show hidden (2)" })).toBeVisible();
  const emptyTablistOnHome = screen.queryByRole("tablist", { name: "Tasks" });
  await u.keyboard("{Control>}k{/Control}");
  await u.click(screen.getByRole("option", { name: /^Task 1/ }));
  expect(within(screen.getByRole("tablist", { name: "Tasks" })).getAllByRole("tab")).toHaveLength(1);
  await u.click(closeBtn(1));
  act(() => management().frame({ type: "snapshot", tasks: [other] }));
  expect(screen.getByRole("checkbox", { name: "Show hidden (1)" })).toBeVisible();
  expect(screen.queryByText("No open tasks")).not.toBeInTheDocument();
  expect(screen.queryByRole("tablist", { name: "Tasks" })).not.toBeInTheDocument();
  expect(emptyTablistOnHome).toBeNull();

  act(() => management().frame({ type: "snapshot", tasks: [] }));
  expect(screen.getByRole("group", { name: "Tasks" })).toHaveTextContent("No open tasks");
  expect(screen.queryByRole("tablist", { name: "Tasks" })).not.toBeInTheDocument();
});

it("lists the open tasks in the command palette by their tab titles, and selecting one shows its tab", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({ type: "snapshot", tasks: [initial, other] }));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.keyboard("{Control>}k{/Control}");
  const dialog = screen.getByRole("dialog", { name: "Command palette" });
  const tasks = within(dialog).getAllByRole("option").filter((o) => o.getAttribute("data-group") === "tasks");
  expect(tasks.map((o) => o.textContent)).toEqual(["Task 1Ready", "Task 2Ready"]);
  await user.click(tasks[1]!);
  expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
  expect(screen.getByRole("tab", { name: /^Task 2/ })).toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() => expect(screen.getByRole("tab", { name: /^Task 2/ })).toHaveFocus());
});

it("opens Search without navigating to New task when logical K is on physical KeyN", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial] }));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  const heading = screen.getByRole("heading", { level: 1, name: "Settings" });
  fireEvent.keyDown(heading, { key: "k", code: "KeyN", metaKey: true });
  const palette = screen.getByRole("dialog", { name: "Command palette" });
  expect(within(palette).getByRole("combobox")).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(palette).not.toBeInTheDocument();
  expect(heading).toBeVisible();
  expect(screen.queryByRole("heading", { name: "What can I help with today?" })).toBeNull();
});

it.each([
  { lang: "en", prefix: "Task", firstName: "My Shop", secondName: "Shop tools", query: "shop", ready: "Ready" },
  { lang: "th", prefix: "งาน", firstName: "ร้าน งาน", secondName: "งานร้าน", query: "งาน", ready: "พร้อมแล้ว" },
])("ranks real task titles by the start of the name or folder in $lang", async ({ lang, prefix, firstName, secondName, query, ready }) => {
  await i18n.changeLanguage(lang);
  try {
    const { open, sockets, management } = managed();
    render(<ManagedApp token="fixture" open={open} />);
    act(() => management().frame({ type: "snapshot", tasks: [initial, other] }));
    act(() => {
      for (const [id, name] of [[first, firstName], [second, secondName]]) {
        const socket = sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!;
        socket.onopen?.();
        socket.frame({ type: "task_info", folder: `~/${name}`, sandbox: "workspace-write" });
      }
    });
    fireEvent.keyDown(document, { key: "k", code: "KeyK", metaKey: true });
    const palette = screen.getByRole("dialog", { name: i18n.t("palette.label") });
    const combo = within(palette).getByRole("combobox");
    fireEvent.change(combo, { target: { value: query } });
    const options = () => within(palette).getAllByRole("option");
    const taskOptions = () => within(within(palette).getByRole("group", { name: i18n.t("palette.tasks") })).getAllByRole("option");
    expect(taskOptions().map((option) => option.textContent)).toEqual([
      `${prefix} 2 · ${secondName}${ready}`, `${prefix} 1 · ${firstName}${ready}`,
    ]);
    fireEvent.change(combo, { target: { value: `${prefix} 1 ·` } });
    expect(options()).toHaveLength(1);
    expect(options()[0]).toHaveTextContent(`${prefix} 1 · ${firstName}`);
  } finally {
    cleanup();
    await i18n.changeLanguage("en");
  }
});

it("registers each open task's changed files once: the rail badge, the Changes screen and the filter agree, and a dropped socket takes that task's share away", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [initial, other] }));
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const b = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
  act(() => { a.onopen?.(); b.onopen?.(); });
  const changed = (files: string[], more: number) => ({ type: "changed_files", files, more, outside: 0, unshown: 0, unlisted: false });
  expect(screen.queryByRole("button", { name: /^Changes, / })).toBeNull();
  act(() => a.frame({ type: "task_info", folder: "~/shop", sandbox: "workspace-write" }));
  act(() => a.frame(changed(["a.txt", "docs/b.txt"], 1)));
  act(() => b.frame(changed(["c.txt"], 0)));
  const user = userEvent.setup();
  expect(screen.getByRole("button", { name: "Changes, 4 files" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Changes, 4 files" }));
  expect(screen.getByText("4 files changed in your open tasks.")).toBeVisible();
  expect(screen.getByRole("heading", { level: 2, name: /^Task 1 · shop/ }).parentElement).toHaveTextContent("3 files");
  expect(screen.getByRole("heading", { level: 2, name: /^Task 2/ }).parentElement).toHaveTextContent("1 file");
  expect(within(screen.getByRole("combobox", { name: "Task" })).getAllByRole("option")).toHaveLength(3);
  // A new frame replaces that task's share (it is the latest changed_files, not a running total).
  act(() => b.frame(changed(["c.txt", "d.txt"], 0)));
  expect(screen.getByRole("button", { name: "Changes, 5 files" })).toBeInTheDocument();
  // A dropped socket resets that task's share (store.ts setConnection), the other keeps its own.
  act(() => b.onclose?.());
  expect(screen.getByRole("button", { name: "Changes, 3 files" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 2, name: /^Task 2/ }).parentElement).toHaveTextContent("0 files");
  // Closing a task drops its group and its option.
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  expect(screen.queryByRole("heading", { level: 2, name: /^Task 2/ })).toBeNull();
  expect(within(screen.getByRole("combobox", { name: "Task" })).getAllByRole("option")).toHaveLength(2);
});

it("closing a task that has changed files lowers the rail badge by its share", () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [initial, other] }));
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const b = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
  act(() => { a.onopen?.(); b.onopen?.(); });
  const frame = (files: string[], more: number) => ({ type: "changed_files", files, more, outside: 0, unshown: 0, unlisted: false });
  act(() => a.frame(frame(["a"], 1)));
  act(() => b.frame(frame(["b", "c"], 3)));
  expect(screen.getByRole("button", { name: "Changes, 7 files" })).toBeInTheDocument();
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  expect(screen.getByRole("button", { name: "Changes, 2 files" })).toBeInTheDocument();
  expect(document.querySelector("[data-badge]")).toHaveAttribute("data-count", "2");
});

it("answers an approval end to end: Settings, ask on a task, marker, card, Allow, resolution, no new sockets", async () => {
  const user = userEvent.setup();
  const { sockets, open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial, other] }));
  for (const socket of sockets.values()) act(() => socket.onopen?.());
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  await user.click(screen.getByRole("button", { name: "Settings" }));
  const count = sockets.size;
  act(() => {
    a.frame({ type: "turn_started" });
    a.frame({ type: "approval_asked", id: "ap1", nonce: "n-ap1", tool: "bash", action: "mkdir -p 2026-01", action_masked: true, reason: "secret-reason" });
    a.frame({ type: "approval_status", waiting: true });
  });
  expect(screen.getByRole("tab", { name: /^Task 1,\s*Needs your OK$/ })).toBeVisible();
  expect(screen.getByRole("status", { name: "Task updates" })).toHaveTextContent("Task 1 needs your OK.");
  await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
  const card = screen.getByRole("group", { name: "chela wants to run a command" });
  expect(card).toBeVisible();
  expect(document.body.textContent).not.toContain("secret-reason");
  if (SHOW_APPROVAL_DETAILS) {
    expect(within(card).getByText("mkdir -p 2026-01")).toBeVisible();
  }
  await vi.waitFor(() => expect(card).toHaveAttribute("data-armed"), { timeout: 3000 });
  await user.click(within(card).getByRole("button", { name: "Allow" }));
  expect(a.sent.map((value) => JSON.parse(value))).toEqual([{ type: "approval_reply", id: "ap1", nonce: "n-ap1", decision: "once" }]);
  expect(within(card).getByRole("button", { name: "Allow" })).toHaveAttribute("aria-disabled", "true");
  act(() => {
    a.frame({ type: "approval_resolved", id: "ap1", decision: "once", error: null });
    a.frame({ type: "approval_status", waiting: false });
  });
  expect(screen.queryByRole("group", { name: "chela wants to run a command" })).toBeNull();
  expect(screen.getByText("You allowed it. chela is continuing.")).toBeVisible();
  expect(screen.getByRole("tab", { name: "Task 1, Working" })).toBeInTheDocument();
  expect(sockets.size).toBe(count);
  expect([...sockets.values()].every((socket) => !socket.closed)).toBe(true);
});

it("tab status after an approval: Deny then a clean end is 'Not done' ✕, Stop is 'Stopped by you' ■, neither ✓", async () => {
  const user = userEvent.setup();
  const { sockets, open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame({ type: "snapshot", tasks: [initial, other] }));
  for (const socket of sockets.values()) act(() => socket.onopen?.());
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => {
    a.frame({ type: "turn_started" });
    a.frame({ type: "approval_asked", id: "ap1", nonce: "n-ap1", tool: "edit_file", action: "edit_file menu.txt", action_masked: true, reason: "r" });
  });
  const tab = () => screen.getAllByRole("tab")[0]!;
  expect(tab()).toHaveAccessibleName("Task 1, Needs your OK");
  expect(tab().querySelector("[data-state]")).toHaveTextContent("!");
  await vi.waitFor(() => expect(screen.getByRole("group")).toHaveAttribute("data-armed"), { timeout: 3000 });
  await user.click(within(screen.getByRole("group")).getByRole("button", { name: "Deny" }));
  expect(a.sent.map((value) => JSON.parse(value))).toEqual([{ type: "approval_reply", id: "ap1", nonce: "n-ap1", decision: "reject" }]);
  act(() => {
    a.frame({ type: "approval_resolved", id: "ap1", decision: "reject", error: null });
    a.frame({ type: "turn_ended", stop_reason: "done" });
  });
  expect(tab()).toHaveAccessibleName("Task 1, Not done");
  expect(tab().querySelector("[data-state]")).toHaveTextContent("✕");
  expect(screen.getByText("Not done — you said no")).toBeVisible();

  act(() => {
    a.frame({ type: "turn_started" });
    a.frame({ type: "approval_asked", id: "ap2", nonce: "n-ap2", tool: "bash", action: "ls", action_masked: true, reason: "r" });
  });
  await user.click(screen.getByRole("button", { name: "Stop" }));
  act(() => a.frame({ type: "turn_ended", stop_reason: "interrupted" }));
  expect(tab()).toHaveAccessibleName("Task 1, Stopped by you");
  expect(tab().querySelector("[data-state]")).toHaveTextContent("■");
  expect(document.body.textContent).not.toMatch(/✓\s*Stopped|✓\s*Not done/);
});

const asked = (invoke: { mock: { calls: unknown[][] } }) => invoke.mock.calls.filter(([command]) => command !== "preferences_notice" && command !== "chat_history" && command !== "job_lists");

it("#277: a turn that ends in the background asks for one notification, and its click opens that task", async () => {
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
  let focused = true;
  // The desktop alone decides: while the window is in the foreground it declines.
  const invoke = vi.fn().mockImplementation(() => (focused ? Promise.reject("notify_not_shown") : Promise.resolve(41)));
  w.__TAURI_INTERNALS__ = { invoke };
  const hasFocus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  try {
    const { sockets, open, management } = managed();
    render(<ManagedApp token="fixture" open={open} />);
    const preferences = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: true, sidebar_collapsed: null, model_reset: false, first_run: false };
    act(() => management().frame({ type: "snapshot", tasks: [initial, other], preferences }));
    const task = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
    act(() => task.onopen?.());
    // Focused: the page asks, the desktop declines (no notice), and the kind is not used up.
    await act(async () => { task.frame({ type: "turn_started" }); task.frame({ type: "turn_ended", stop_reason: "done" }); });
    expect(asked(invoke)).toHaveLength(1);
    focused = false;
    await act(async () => { task.frame({ type: "turn_started" }); task.frame({ type: "turn_ended", stop_reason: "failed" }); });
    expect(asked(invoke)).toHaveLength(2);
    expect(invoke).toHaveBeenCalledWith("notify_attention", { kind: "problem", number: 2, lang: "en" });
    expect(screen.getByRole("tab", { name: /^Task 1/ })).toHaveAttribute("aria-selected", "true");
    // An id this page never got does nothing; the minted one opens task 2.
    act(() => { window.dispatchEvent(new CustomEvent("chela-notification", { detail: 40 })); });
    expect(screen.getByRole("tab", { name: /^Task 1/ })).toHaveAttribute("aria-selected", "true");
    act(() => { window.dispatchEvent(new CustomEvent("chela-notification", { detail: 41 })); });
    expect(screen.getByRole("tab", { name: /^Task 2/ })).toHaveAttribute("aria-selected", "true");
  } finally {
    hasFocus.mockRestore();
    delete w.__TAURI_INTERNALS__;
  }
});

it("#366: a starting task's tab says Starting in words, once for the eyes and once for the ears", () => {
  const management = new FixtureSocket();
  render(<ManagedApp token="fixture" open={() => management as unknown as WebSocket} />);
  act(() => management.frame({ type: "snapshot", tasks: [{ ...initial, phase: "starting" }] }));
  const tab = screen.getByRole("tab", { name: /^Task 1/ });
  const visible = [...tab.querySelectorAll("span[aria-hidden=true]")].find((node) => node.textContent === "Starting");
  expect(visible).toBeDefined();
  expect(tab).toHaveAccessibleName(/, Starting$/);
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  expect([...screen.getByRole("tab", { name: /^Task 1/ }).querySelectorAll("span[aria-hidden=true]")].some((node) => node.textContent === "Starting")).toBe(false);
});

it.each([false, true])("says a failed start once, in one notice, with no greeting (selected: %s)", (selected) => {
  const sockets: FixtureSocket[] = [];
  render(<ManagedApp token="fixture" open={() => {
    const socket = new FixtureSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  }} />);
  act(() => sockets[0]!.frame({ type: "snapshot", tasks: selected ? [{ ...initial, phase: "failed" }] : [initial, { ...other, phase: "failed" }] }));
  const panel = document.querySelector<HTMLElement>("[data-start-failed]")!;
  expect(panel).toHaveTextContent("Task could not start");
  const panels = document.querySelectorAll("[data-start-failed]");
  expect(panels).toHaveLength(1);
  const line = within(screen.getByRole("status", { name: "Task updates" })).getByText(`Task ${selected ? 1 : 2}: Task could not start`);
  // On screen once: the announced line is drawn only for a task the person is not looking at.
  expect(line.classList.contains("sr-only")).toBe(selected);
  const failed = panel.closest<HTMLElement>('[role="tabpanel"]')!;
  expect(within(failed).queryByRole("heading", { name: "What can I help with today?", hidden: true })).toBeNull();
});

it("offers the goal menu and the line's edit button only while the chat is live", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => a.onopen?.());
  act(() => a.frame({ type: "task_info", folder: "~/project", sandbox: "workspace-write", model: "m1", provider: "openai", goal: { state: "set", text: "Sort photos", saved: true } }));
  const store = (made as TaskStore[]).filter((s) => s.getState().goal?.state === "set").at(-1)!;
  const u = userEvent.setup();
  const more = () => screen.getByRole("button", { name: /^More actions for / });
  await u.click(more());
  expect(screen.getByRole("menuitem", { name: "Change the goal…" })).toBeVisible();
  await u.keyboard("{Escape}");
  act(() => store.getState().setConnection("failed"));
  expect(screen.queryByRole("button", { name: "Change the goal" })).toBeNull();
  await u.click(more());
  expect(screen.queryByRole("menuitem", { name: /goal/i })).toBeNull();
  await u.keyboard("{Escape}");
  act(() => store.getState().setConnection("open"));
  act(() => store.getState().apply({ type: "agent_stopped", reason: "chela_ended" }));
  expect(screen.queryByRole("button", { name: "Change the goal" })).toBeNull();
  await u.click(more());
  expect(screen.queryByRole("menuitem", { name: /goal/i })).toBeNull();
});
