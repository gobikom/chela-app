// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { afterEach, expect, it, vi } from "vitest";
import { connectManager } from "./manager-client";
import type { TaskId } from "./management";

class Socket {
  readyState = 1;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
  send(value: string) { this.sent.push(value); }
  close() { this.onclose?.(); }
}

afterEach(() => vi.useRealTimers());

it("waits for a valid snapshot, matches a receipt, and reconnects without replay", () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const open = vi.fn(() => {
    const socket = new Socket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  });
  const update = vi.fn();
  const manager = connectManager({ token: "fixture", update, open });
  expect(open).toHaveBeenCalledWith("ws://127.0.0.1:44125/manage", ["chela.v1.fixture"]);
  const first = sockets[0]!;
  expect(manager.create()).toBe(false);
  first.frame({ type: "snapshot", tasks: [{ task: "https://elsewhere.invalid", request: null, phase: "ready" }] });
  expect(manager.create()).toBe(false);
  first.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(true);
  expect(manager.create()).toBe(false);
  const command = JSON.parse(first.sent[0]!);
  expect(command.request).toMatch(/^[a-f0-9]{16}$/);
  first.frame({ type: "result", operation: "close", id: command.request, disposition: "accepted" });
  expect(manager.create()).toBe(false);
  first.frame({ type: "result", operation: "create", id: command.request, disposition: "denied" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: false, outcome: "denied" }));
  expect(manager.create()).toBe(true);
  first.close();
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "closed", outcome: "unknown" }));
  vi.advanceTimersByTime(500);
  const second = sockets[1]!;
  expect(second.sent).toEqual([]);
  first.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(false);
  second.frame({ type: "snapshot", tasks: [] });
  expect(second.sent).toEqual([]);
  manager.close();
});

it("retires silent sockets and never replays a command with an unknown outcome", () => {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture",
    update,
    delay: () => 1,
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const first = sockets[0]!;
  vi.advanceTimersByTime(6100);
  const second = sockets[1]!;
  expect(second).toBeDefined();
  first.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(false);
  second.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(true);
  const command = JSON.parse(second.sent[0]!);
  vi.advanceTimersByTime(6100);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "unknown", inFlight: false }));
  second.frame({ type: "result", operation: "create", id: command.request, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "unknown" }));
  const third = sockets[2]!;
  expect(third.sent).toEqual([]);
  expect(manager.create()).toBe(false);
  third.frame({ type: "snapshot", tasks: [] });
  expect(manager.create()).toBe(true);
  manager.close();
  vi.advanceTimersByTime(20_000);
  expect(sockets).toHaveLength(3);
});

function managerFixture() {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const update = vi.fn();
  const manager = connectManager({
    token: "fixture", update, delay: () => 1,
    open: () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  return { manager, sockets, update };
}

const task = "0000000000000001" as TaskId;
const other = "0000000000000002" as TaskId;
function snapshot(id: TaskId) {
  return { type: "snapshot", tasks: [{ task: id, request: null, phase: "ready" }] };
}

it.each([false, true])("resyncs an unreadable ready frame, pending=%s", (pending) => {
  const { manager, sockets, update } = managerFixture();
  const first = sockets[0]!;
  first.frame(snapshot(task));
  if (pending) expect(manager.closeTask(task)).toBe(true);
  first.frame({ type: "snapshot", tasks: "unreadable" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "closed", fault: "protocol", inFlight: false, outcome: pending ? "unknown" : null,
    tasks: snapshot(task).tasks,
  }));
  expect(manager.closeTask(task)).toBe(false);
  vi.advanceTimersByTime(1);
  const second = sockets[1]!;
  expect(second.sent).toEqual([]);
  first.frame(snapshot(other));
  expect(manager.closeTask(task)).toBe(false);
  second.frame(snapshot(other));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "ready", fault: null, tasks: snapshot(other).tasks,
  }));
  manager.close();
});

it("reports unsent when the ready socket is already closing", () => {
  const { manager, sockets, update } = managerFixture();
  const first = sockets[0]!;
  first.frame(snapshot(task));
  first.readyState = WebSocket.CLOSING;
  expect(manager.closeTask(task)).toBe(false);
  expect(first.sent).toEqual([]);
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    status: "closed", inFlight: false, outcome: "not_sent",
  }));
  vi.advanceTimersByTime(1);
  expect(sockets[1]!.sent).toEqual([]);
  manager.close();
});

it("ignores wrong IDs and retired receipts while the current Close remains pending", () => {
  const { manager, sockets, update } = managerFixture();
  const first = sockets[0]!;
  first.frame(snapshot(task));
  expect(manager.closeTask(task)).toBe(true);
  first.frame({ type: "result", operation: "close", id: other, disposition: "accepted" });
  first.frame(snapshot(task));
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: true, outcome: null }));
  first.close();
  vi.advanceTimersByTime(1);
  const second = sockets[1]!;
  expect(second.sent).toEqual([]);
  second.frame(snapshot(task));
  expect(manager.closeTask(task)).toBe(true);
  first.frame({ type: "result", operation: "close", id: task, disposition: "accepted" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ inFlight: true, outcome: null }));
  second.frame({ type: "result", operation: "close", id: task, disposition: "unknown" });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
    inFlight: false, outcome: "unknown", tasks: snapshot(task).tasks,
  }));
  manager.close();
});
