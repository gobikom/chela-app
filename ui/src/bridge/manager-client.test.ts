// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { afterEach, expect, it, vi } from "vitest";
import { connectManager } from "./manager-client";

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
