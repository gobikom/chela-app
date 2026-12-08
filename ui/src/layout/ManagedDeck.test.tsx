// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import "../i18n";
import { managementEvent } from "../bridge/management";
import { ManagedDeck } from "./ManagedDeck";
import { ManagedApp } from "../ManagedApp";

class FixtureSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  sent: string[] = [];
  closed = false;
  send(value: string) { this.sent.push(value); }
  close() { this.closed = true; this.onclose?.(); }
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };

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
  await user.type(panel.getByRole("textbox"), "keep A");
  await user.click(screen.getByRole("button", { name: "Close Task 2" }));
  expect(management.sent.map((value) => JSON.parse(value))).toEqual([{ type: "close", task: second }]);
  act(() => management.frame({ type: "result", operation: "close", id: second, disposition: "accepted" }));
  expect(screen.getByRole("tab", { name: "Task 2" })).toBeInTheDocument();
  act(() => management.frame({ type: "snapshot", tasks: [initial, { ...other, phase: "closing" }] }));
  expect(screen.getByRole("button", { name: "New task" })).toBeDisabled();
  expect(b.closed).toBe(true);
  act(() => management.frame({ type: "snapshot", tasks: [initial] }));
  expect(screen.queryByRole("tab", { name: "Task 2" })).toBeNull();
  expect(screen.getByRole("tab", { name: "Task 1" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "New task" })).toBeEnabled();
  expect(panel.getByRole("textbox")).toHaveValue("keep A");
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
  const props = { token: "fixture", connected: true, creating: false, open, close, create };
  const view = render(<ManagedDeck {...props} tasks={snapshot.tasks} />);
  expect(open).toHaveBeenCalledTimes(2);
  const a = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const b = sockets.get(`ws://127.0.0.1:44125/task/${second}/ws`)!;
  act(() => { a.onopen?.(); b.onopen?.(); });
  const taskUpdates = screen.getByRole("status", { name: "Task updates" });
  expect(taskUpdates).toBeEmptyDOMElement();

  const active = () => within(screen.getByRole("tabpanel"));
  const user = userEvent.setup();
  await user.type(active().getByRole("textbox"), "draft A");
  const tab = screen.getByRole("tab", { name: "Task 1" });
  tab.focus();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByRole("tab", { name: "Task 2" })).toHaveFocus();
  await user.type(active().getByRole("textbox"), "prompt B");
  await user.click(active().getByRole("button", { name: "Send" }));
  expect(a.sent).toEqual([]);
  expect(b.sent.map((value) => JSON.parse(value))).toEqual([{ type: "prompt", text: "prompt B" }]);
  act(() => {
    b.frame({ type: "turn_started" });
    b.frame({ type: "text", text: "partial B" });
    b.frame({ type: "approval_status", waiting: true });
  });
  await user.click(tab);
  expect(active().getByRole("textbox")).toHaveValue("draft A");
  expect(open).toHaveBeenCalledTimes(2);

  await user.click(screen.getByRole("button", { name: "Close Task 2" }));
  expect(tab).toHaveFocus();
  expect(close).toHaveBeenCalledWith(second);
  expect(create).not.toHaveBeenCalled();
  const [firstTask, secondTask] = snapshot.tasks;
  for (const phase of ["closing", "unconfirmed"] as const) {
    view.rerender(<ManagedDeck {...props} tasks={[firstTask!, { ...secondTask!, phase }]} />);
    const panel = within(document.getElementById(`panel-${second}`)!);
    expect(panel.getByText("partial B")).toBeInTheDocument();
    expect(panel.getByText("Reply may be incomplete.")).toBeInTheDocument();
    expect(panel.queryByText(/Connected/)).toBeNull();
    expect(panel.queryByText(/Waiting for approval/)).toBeNull();
    expect(screen.getByRole("status", { name: "Task updates" })).toBe(taskUpdates);
    expect(taskUpdates).toHaveTextContent(phase === "closing" ? "Task 2: Stopping task" : "Task 2: Task exit could not be confirmed");
    expect(active().getByRole("textbox")).toHaveValue("draft A");
    expect(a.closed).toBe(false);
  }
  view.rerender(<ManagedDeck {...props} tasks={snapshot.tasks.slice(0, 1)} />);
  expect(b.closed).toBe(true);
  expect(a.closed).toBe(false);
  act(() => b.frame({ type: "text", text: "closed task" }));
  expect(active().queryByText("closed task")).toBeNull();
  expect(active().getByRole("textbox")).toHaveValue("draft A");
});
