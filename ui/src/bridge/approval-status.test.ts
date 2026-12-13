import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect } from "./client";
import { createTaskStore } from "./store";

const useStore = createTaskStore();

class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((m: { data: unknown }) => void) | null = null;
  sent: string[] = [];
  constructor(
    public url: string,
    public protocols: string[],
  ) {}
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.onclose?.();
  }
}

const status = (waiting: boolean) => ({ data: JSON.stringify({ type: "approval_status", waiting }) });
const frame = (event: object) => ({ data: JSON.stringify(event) });
const asked = { type: "approval_asked", id: "a", nonce: "n1", tool: "t", action: "x", action_masked: true, reason: "r" };

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  useStore.setState(useStore.getInitialState(), true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const harness = () => {
  const sockets: FakeSocket[] = [];
  const client = connect({
    store: useStore,
    token: "tok",
    url: "ws://127.0.0.1:1/ws",
    socket: (url, protocols) => {
      const s = new FakeSocket(url, protocols);
      sockets.push(s);
      return s as unknown as WebSocket;
    },
    delay: () => 100,
  });
  return { sockets, client };
};

describe("approval status", () => {
  it("is null until a status frame arrives (an older bridge), and the legacy events still work", () => {
    const { sockets } = harness();
    sockets[0]!.onopen?.();
    sockets[0]!.onmessage?.(frame({ type: "turn_started" }));
    sockets[0]!.onmessage?.(frame(asked));
    expect(useStore.getState().approvalStatus).toBeNull();
    expect(useStore.getState().pendingApprovals).toEqual(["a"]);
  });

  it("a reconnect shows the last observed wait without inventing a turn or a reply", () => {
    vi.useFakeTimers();
    const { sockets } = harness();
    sockets[0]!.onopen?.();
    sockets[0]!.onmessage?.(frame({ type: "turn_started" }));
    sockets[0]!.onmessage?.(frame({ type: "text", text: "half" }));
    sockets[0]!.onclose?.();
    const before = useStore.getState().messages;
    expect(useStore.getState().approvalStatus).toBeNull();
    vi.advanceTimersByTime(100);
    sockets[1]!.onopen?.();
    sockets[1]!.onmessage?.(status(true));
    const now = useStore.getState();
    expect(now.approvalStatus).toBe(true);
    expect(now.running).toBe(false);
    expect(now.messages).toEqual(before);
    expect(now.messages.at(-1)).toMatchObject({ text: "half", incomplete: true });
    expect(sockets[1]!.sent).toEqual([]);
  });

  it("once seen, buffered older approval and turn events cannot move the indicator", () => {
    const { sockets } = harness();
    sockets[0]!.onopen?.();
    sockets[0]!.onmessage?.(status(true));
    sockets[0]!.onmessage?.(frame({ type: "approval_resolved", id: "a", decision: "reject", error: null }));
    sockets[0]!.onmessage?.(frame({ type: "turn_ended", stop_reason: "done" }));
    expect(useStore.getState().approvalStatus).toBe(true);
    sockets[0]!.onmessage?.(status(false));
    sockets[0]!.onmessage?.(frame(asked));
    expect(useStore.getState().approvalStatus).toBe(false);
  });

  it("a replaced socket's late status is ignored and a closed socket forgets it", () => {
    vi.useFakeTimers();
    const { sockets } = harness();
    sockets[0]!.onopen?.();
    sockets[0]!.onmessage?.(status(true));
    sockets[0]!.onclose?.();
    expect(useStore.getState().approvalStatus).toBeNull();
    vi.advanceTimersByTime(100);
    sockets[1]!.onopen?.();
    sockets[0]!.onmessage?.(status(true)); // the old socket speaking after replacement
    expect(useStore.getState().approvalStatus).toBeNull();
    sockets[1]!.onmessage?.(status(false));
    expect(useStore.getState().approvalStatus).toBe(false);
  });
});
import { it, expect } from 'vitest'; it('T3 throwaway fail', () => { expect(1).toBe(2) });
