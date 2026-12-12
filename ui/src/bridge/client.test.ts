import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ATTEMPTS, STABLE_OPEN_MS, backoff, connect, takeToken } from "./client";
import { createTaskStore } from "./store";

const useStore = createTaskStore();

class FakeSocket {
  static OPEN = 1;
  static CLOSING = 2;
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

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  useStore.setState(useStore.getInitialState(), true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("takeToken", () => {
  it("reads #t= and strips it from the address bar", () => {
    window.history.replaceState(null, "", "/app?x=1#t=secret-token");
    expect(takeToken()).toBe("secret-token");
    expect(window.location.hash).toBe("");
    expect(window.location.pathname + window.location.search).toBe("/app?x=1");
  });
  it("still strips the hash when there is no token", () => {
    window.history.replaceState(null, "", "/#other=1");
    expect(takeToken()).toBeNull();
    expect(window.location.hash).toBe("");
  });
});

describe("connect", () => {
  const harness = (managed = false) => {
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
      stopReconnectOnAgentStop: managed,
    });
    return { sockets, client };
  };

  it("carries the token as a subprotocol, never in the URL", () => {
    const { sockets } = harness();
    expect(sockets[0]!.protocols).toEqual(["chela.v1.tok"]);
    expect(sockets[0]!.url).not.toContain("tok");
  });

  it("bounds missing managed receipts and ignores late ones without replay", () => {
    vi.useFakeTimers();
    const { sockets, client } = harness(true);
    const first = sockets[0]!;
    first.onopen!();
    expect(client.sendPrompt?.("first")).toBe(true);
    vi.advanceTimersByTime(3_000);
    expect(useStore.getState().messages[0]?.promptStatus).toBe("unknown");
    first.onclose!();
    vi.advanceTimersByTime(100);
    const second = sockets[1]!;
    second.onopen!();
    expect(second.sent).toEqual([]);
    expect(client.sendPrompt?.("second")).toBe(true);
    for (const [socket, id] of [[first, 2], [second, 1]] as const) {
      socket.onmessage!({ data: JSON.stringify({ type: "managed_prompt_queued", id }) });
    }
    expect(useStore.getState().messages.map((m) => m.promptStatus)).toEqual(["unknown", "pending"]);
    second.onmessage!({ data: '{"type":"managed_prompt_queued","id":2}' });
    expect(useStore.getState().messages.map((m) => m.promptStatus)).toEqual(["unknown", "queued"]);
    client.close();
  });

  it("accepts a managed prompt of exactly 64 KiB", () => {
    const { sockets, client } = harness(true);
    sockets[0]!.onopen!();
    expect(client.sendPrompt?.("ก".repeat(21_845) + "a")).toBe(true);
    expect(sockets[0]!.sent).toHaveLength(1);
    client.close();
  });

  it("reconnects with backoff, keeps the conversation and takes the replayed stop", () => {
    vi.useFakeTimers();
    const { sockets, client } = harness();
    sockets[0]!.onopen!();
    useStore.getState().addUser("hello");
    sockets[0]!.onmessage!({ data: '{"type":"turn_started"}' });
    sockets[0]!.onmessage!({ data: '{"type":"text","text":"hi"}' });
    sockets[0]!.onclose!();
    expect(useStore.getState().connection).toBe("closed");
    expect(useStore.getState().running).toBe(false);
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    sockets[1]!.onopen!();
    expect(useStore.getState().connection).toBe("open");
    // The bridge replays a terminal stop to a late controller.
    sockets[1]!.onmessage!({ data: '{"type":"agent_stopped","reason":"chela_ended"}' });
    const s = useStore.getState();
    expect(s.messages.map((m) => m.text)).toEqual(["hello", "hi"]);
    expect(s.stopped).toBe("chela_ended");
    expect(client.send({ type: "interrupt" })).toBe(true);
    expect(sockets[1]!.sent).toEqual(['{"type":"interrupt"}']);
  });

  it("does not send while the socket is not open and stops retrying after close()", () => {
    vi.useFakeTimers();
    const { sockets, client } = harness();
    sockets[0]!.readyState = 0;
    expect(client.send({ type: "interrupt" })).toBe(false);
    client.close();
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);
  });

  it("bounds a stopped task's open socket without admitting new commands or retrying", () => {
    vi.useFakeTimers();
    const { sockets, client } = harness(true);
    const socket = sockets[0]!;
    socket.onopen!();
    const close = vi.spyOn(socket, "close");
    client.drain();
    expect(client.send({ type: "interrupt" })).toBe(false);
    vi.advanceTimersByTime(999);
    expect(close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(close).toHaveBeenCalledOnce();
    expect(useStore.getState().connection).toBe("terminal");
    socket.onmessage!({ data: '{"type":"text","text":"too late"}' });
    client.retry();
    vi.advanceTimersByTime(1_000);
    expect(useStore.getState().messages).toEqual([]);
    expect(sockets).toHaveLength(1);
  });

  it("cancels a pending redial when management confirms the stop", () => {
    vi.useFakeTimers();
    const { sockets, client } = harness(true);
    sockets[0]!.onclose!();
    expect(useStore.getState().connection).toBe("closed");
    client.drain();
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(1);
    expect(useStore.getState().connection).toBe("terminal");
  });

  it("adds no message for frames that are not known events", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = harness();
    sockets[0]!.onmessage!({ data: "garbage" });
    sockets[0]!.onmessage!({ data: new ArrayBuffer(2) });
    expect(useStore.getState().messages).toEqual([]);
  });

  it("adds only fixed activity to the current socket without changing chat or approval state", () => {
    vi.useFakeTimers();
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const { sockets, client } = harness();
    const first = sockets[0]!;
    const receive = (socket: FakeSocket, frame: object) => socket.onmessage!({ data: JSON.stringify(frame) });
    const marker = "SYNTHETIC_TOKEN && echo SYNTHETIC_COMMAND";
    first.onopen!();
    expect(client.send({ type: "prompt", text: "ordinary chat" })).toBe(true);
    receive(first, { type: "turn_started" });
    receive(first, { type: "text", text: "partial reply" });
    receive(first, { type: "approval_asked", id: "a1", nonce: "n1", tool: "shell", action: "synthetic", action_masked: true, reason: "test" });
    receive(first, { type: "approval_status", waiting: true });
    receive(first, { type: "error", code: "input_rejected" });
    const before = useStore.getState();
    expect(before).toMatchObject({ running: true, pendingApprovals: ["a1"], approvalStatus: true, error: "input_rejected" });

    receive(first, { type: "activity", category: "upstream_warning", message: marker, id: marker });
    const malformed = { type: "activity", category: { detail: marker } };
    const unknown = { type: "activity", category: marker, detail: marker };
    const notices = [
      ["chela-app: ignored activity frame", "malformed-category"],
      ["chela-app: ignored activity frame", "unknown-category"],
    ];
    for (const frame of [malformed, { type: "activity" }, unknown, unknown]) receive(first, frame);
    receive(first, { type: "diagnostic", message: marker });
    expect(useStore.getState()).toEqual({ ...before, activity: [expect.objectContaining({ category: "upstream_warning" })] });
    expect(first.sent).toEqual(['{"type":"prompt","text":"ordinary chat"}']);
    expect(logs[2]!.mock.calls).toEqual(notices);
    expect(logs.flatMap((log) => log.mock.calls)).toEqual([["chela-app: event not shown", "diagnostic"], ...notices]);

    first.onclose!();
    expect(useStore.getState().activity).toEqual([]);
    vi.advanceTimersByTime(100);
    const replacement = sockets[1]!;
    replacement.onopen!();
    receive(first, { type: "activity", category: "upstream_warning" });
    receive(first, malformed);
    receive(first, unknown);
    expect(useStore.getState().activity).toEqual([]);
    expect(logs[2]!.mock.calls).toEqual(notices);
    const interrupted = useStore.getState();
    expect(interrupted).toMatchObject({ running: false, lastEnd: "interrupted", pendingApprovals: [], approvalStatus: null, error: null });
    expect(interrupted.messages.at(-1)).toMatchObject({ text: "partial reply", incomplete: true });
    receive(replacement, malformed);
    receive(replacement, unknown);
    receive(replacement, unknown);
    expect(logs[2]!.mock.calls).toEqual([...notices, ...notices]);
    expect(useStore.getState()).toEqual(interrupted);
    receive(replacement, { type: "activity", category: "input_not_accepted" });
    expect(useStore.getState()).toEqual({ ...interrupted, activity: [expect.objectContaining({ category: "input_not_accepted" })] });
    expect(replacement.sent).toEqual([]);
    client.close();
  });

  it("stores only the fixed reason of a turn_failed frame and logs none of its extra text (#184, #21)", () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const { sockets, client } = harness();
    const marker = "SYNTHETIC_TOKEN /Users/someone https://example.invalid";
    const receive = (frame: object) => sockets[0]!.onmessage!({ data: JSON.stringify(frame) });
    sockets[0]!.onopen!();
    receive({ type: "turn_started" });
    receive({ type: "turn_failed", reason: "sign_in_required", message: marker, detail: marker });
    receive({ type: "turn_ended", stop_reason: "error" });
    const s = useStore.getState();
    expect(s).toMatchObject({ running: false, lastEnd: "failed", failure: "sign_in_required", activity: [], error: null });
    expect(JSON.stringify(s)).not.toContain("SYNTHETIC_TOKEN");
    expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toContain("SYNTHETIC_TOKEN");
    client.close();
  });

  it("backs off exponentially up to a cap", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(backoff)).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000]);
  });
});

describe("connect hardening", () => {
  const factory = (make: (n: number) => FakeSocket | Error) => {
    const sockets: FakeSocket[] = [];
    let calls = 0;
    const client = connect({
      store: useStore,
      token: "tok",
      url: "ws://127.0.0.1:1/ws",
      socket: () => {
        const r = make(++calls);
        if (r instanceof Error) throw r;
        sockets.push(r);
        return r as unknown as WebSocket;
      },
      delay: () => 100,
    });
    return { sockets, client, calls: () => calls };
  };
  const plain = () => new FakeSocket("u", []);

  it("a throwing socket constructor ends in failed with no retry", () => {
    vi.useFakeTimers();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { calls } = factory(() => new Error("bad url"));
    expect(useStore.getState().connection).toBe("failed");
    vi.advanceTimersByTime(60_000);
    expect(calls()).toBe(1);
    expect(err).toHaveBeenCalled();
  });

  it("a refused handshake stops after MAX_ATTEMPTS with failed", () => {
    vi.useFakeTimers();
    const { sockets, calls } = factory(() => plain());
    // The handshake is refused: close fires, open never does.
    for (let i = 0; i < 50; i++) {
      sockets.at(-1)?.onclose?.();
      vi.advanceTimersByTime(100);
    }
    expect(calls()).toBe(MAX_ATTEMPTS + 1);
    expect(useStore.getState().connection).toBe("failed");
  });

  it("a connection that stayed open retries again from zero after a drop", () => {
    vi.useFakeTimers();
    const { sockets, calls } = factory(() => plain());
    sockets[0]!.onclose!();
    vi.advanceTimersByTime(100);
    sockets[1]!.onopen!();
    vi.advanceTimersByTime(STABLE_OPEN_MS);
    for (let i = 0; i < 50; i++) {
      sockets.at(-1)?.onclose?.();
      vi.advanceTimersByTime(100);
    }
    // 2 dials before the open, then MAX_ATTEMPTS retries after it (counted from zero).
    expect(calls()).toBe(2 + MAX_ATTEMPTS);
    expect(useStore.getState().connection).toBe("failed");
  });

  const stream = (sockets: FakeSocket[], i = 0) => {
    sockets[i]!.onopen!();
    sockets[i]!.onmessage!({ data: '{"type":"turn_started"}' });
    sockets[i]!.onmessage!({ data: '{"type":"text","text":"hi"}' });
  };

  it.each([
    ["{not json", "json"],
    ['{"type":"text"}', "text.text"],
    ['{"type":"text","text":5}', "text.text"],
    ["[]", "not-object"],
    ['{"text":"x"}', "no-type"],
    ['{"type":"approval_asked","id":"secret-id"}', "approval_asked.nonce"],
    // #251: a card without its nonce could not be answered safely: the frame is dropped.
    ['{"type":"approval_asked","id":"secret-id","tool":"t","action":"a","reason":"r"}', "approval_asked.nonce"],
    ['{"type":"approval_asked","id":"secret-id","nonce":"n1"}', "approval_asked.tool"],
  ])("frame %s while running ends the turn, warns and shows bad_frame", (data, reason) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = factory(() => plain());
    sockets[0]!.onopen!();
    sockets[0]!.onmessage!({ data: '{"type":"turn_started"}' });
    expect(useStore.getState().running).toBe(true);
    sockets[0]!.onmessage!({ data });
    const s = useStore.getState();
    expect(s.running).toBe(false);
    expect(s.error).toBe("bad_frame");
    expect(s.messages.at(-1)?.incomplete).toBe(true);
    expect(warn).toHaveBeenCalledWith("chela-app: dropped frame", reason);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  });

  it("an unknown type keeps the turn going and warns once per socket, never with its content", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = factory(() => plain());
    stream(sockets);
    const before = useStore.getState();
    sockets[0]!.onmessage!({ data: '{"type":"future-secret-a","text":"x1"}' });
    sockets[0]!.onmessage!({ data: '{"type":"future-secret-b","text":"x2"}' });
    const s = useStore.getState();
    expect(s.running).toBe(true);
    expect(s.error).toBeNull();
    expect(s.messages).toEqual(before.messages);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("chela-app: unknown event type ignored");
    // the turn still completes normally afterwards
    sockets[0]!.onmessage!({ data: '{"type":"turn_ended","stop_reason":"done"}' });
    expect(useStore.getState().running).toBe(false);
    expect(useStore.getState().messages.at(-1)?.incomplete).toBeUndefined();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  });

  it("a replacement socket gets its own single notice, and a stale socket gets none", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { sockets } = factory(() => plain());
    stream(sockets);
    sockets[0]!.onmessage!({ data: '{"type":"future-1"}' });
    sockets[0]!.onmessage!({ data: '{"type":"diagnostic","message":"m1"}' });
    sockets[0]!.onclose!();
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    stream(sockets, 1);
    sockets[1]!.onmessage!({ data: '{"type":"future-2"}' });
    sockets[1]!.onmessage!({ data: '{"type":"future-3"}' });
    sockets[1]!.onmessage!({ data: '{"type":"diagnostic","message":"m2"}' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(2);
    // callbacks of the replaced socket do nothing at all
    const before = useStore.getState();
    sockets[0]!.onmessage!({ data: '{"type":"thinking","text":"stale"}' });
    sockets[0]!.onmessage!({ data: "{broken" });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(2);
    expect(useStore.getState()).toBe(before);
  });

  it.each(["thinking", "tool_started", "tool_finished", "diagnostic"])(
    "%s is noted once per socket by its kind alone and leaves the stream intact",
    (kind) => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const frame = (n: number) =>
        JSON.stringify(
          {
            thinking: { type: "thinking", text: `secret-${n}` },
            tool_started: { type: "tool_started", id: `i${n}`, name: `secret-${n}` },
            tool_finished: { type: "tool_finished", id: `i${n}`, ok: true, output: `secret-${n}` },
            diagnostic: { type: "diagnostic", message: `secret-${n}` },
          }[kind],
        );
      const { sockets } = factory(() => plain());
      stream(sockets);
      const before = useStore.getState();
      sockets[0]!.onmessage!({ data: frame(1) });
      sockets[0]!.onmessage!({ data: frame(2) });
      const s = useStore.getState();
      expect(s.running).toBe(true);
      expect(s.error).toBeNull();
      expect(s.messages).toEqual(before.messages);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith("chela-app: event not shown", kind);
      expect(JSON.stringify(info.mock.calls)).not.toContain("secret");
    },
  );

  const ASK = '{"type":"approval_asked","id":"secret-id","nonce":"n1","tool":"secret-tool","action":"secret-action","action_masked":true,"reason":"secret-reason"}';

  it("an ask with no live turn warns once per socket with a fixed line, changes nothing and sends nothing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = factory(() => plain());
    sockets[0]!.onopen!();
    const before = useStore.getState();
    sockets[0]!.onmessage!({ data: ASK });
    sockets[0]!.onmessage!({ data: ASK.replace("secret-id", "secret-id-2") });
    const s = useStore.getState();
    expect(s.running).toBe(false);
    expect(s.pendingApprovals).toEqual([]);
    expect(s.messages).toEqual(before.messages);
    expect(s.error).toBeNull();
    expect(warn.mock.calls).toEqual([["chela-app: approval request without an active turn"]]);
    expect(sockets[0]!.sent).toEqual([]);
  });

  it("control: an ask during a live turn is tracked and raises no orphan warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = factory(() => plain());
    stream(sockets);
    sockets[0]!.onmessage!({ data: ASK });
    expect(useStore.getState().pendingApprovals).toEqual(["secret-id"]);
    expect(warn).not.toHaveBeenCalled();
    expect(sockets[0]!.sent).toEqual([]);
  });

  it("after a reconnect an ask before the next turn warns once on the new socket; a stale socket stays silent", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = factory(() => plain());
    stream(sockets);
    sockets[0]!.onmessage!({ data: ASK });
    sockets[0]!.onclose!();
    expect(useStore.getState().pendingApprovals).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.onopen!();
    sockets[1]!.onmessage!({ data: ASK });
    sockets[1]!.onmessage!({ data: ASK });
    expect(warn.mock.calls).toEqual([["chela-app: approval request without an active turn"]]);
    const before = useStore.getState();
    sockets[0]!.onmessage!({ data: ASK });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(useStore.getState()).toBe(before);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
    // the next observed turn behaves normally
    sockets[1]!.onmessage!({ data: '{"type":"turn_started"}' });
    sockets[1]!.onmessage!({ data: ASK });
    expect(useStore.getState().pendingApprovals).toEqual(["secret-id"]);
  });

  it("a malformed thinking or tool frame is still dropped, not noted", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { sockets } = factory(() => plain());
    stream(sockets);
    sockets[0]!.onmessage!({ data: '{"type":"tool_started","id":"i"}' });
    expect(warn).toHaveBeenCalledWith("chela-app: dropped frame", "tool_started.name");
    expect(info).not.toHaveBeenCalled();
    expect(useStore.getState().running).toBe(false);
  });

  it("a binary frame is dropped the same way", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = factory(() => plain());
    sockets[0]!.onmessage!({ data: new ArrayBuffer(2) });
    expect(useStore.getState().error).toBe("bad_frame");
  });
});

describe("connect reconnect budget", () => {
  const rig = (delay: (n: number) => number = () => 100) => {
    const sockets: FakeSocket[] = [];
    const client = connect({
      store: useStore,
      token: "tok",
      url: "ws://127.0.0.1:1/ws",
      socket: () => {
        const s = new FakeSocket("u", []);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
      delay,
    });
    return { sockets, client };
  };
  const last = (sockets: FakeSocket[]) => sockets[sockets.length - 1]!;

  it("waits the real backoff schedule between refused handshakes", () => {
    vi.useFakeTimers();
    const { sockets } = rig(backoff);
    for (const wait of [500, 1000, 2000, 4000, 8000, 8000]) {
      const before = sockets.length;
      last(sockets).onclose!();
      vi.advanceTimersByTime(wait - 1);
      expect(sockets).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(before + 1);
    }
    last(sockets).onclose!();
    expect(useStore.getState().connection).toBe("failed");
  });

  it("open-then-drop flaps exhaust the cap instead of resetting it", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = rig();
    for (let i = 0; i < 50 && useStore.getState().connection !== "failed"; i++) {
      last(sockets).onopen!();
      vi.advanceTimersByTime(STABLE_OPEN_MS - 1);
      last(sockets).onclose!();
      vi.advanceTimersByTime(100);
    }
    expect(sockets).toHaveLength(MAX_ATTEMPTS + 1);
    expect(useStore.getState().connection).toBe("failed");
    expect(warn).toHaveBeenCalledWith("chela-app: connection failed", { attempts: MAX_ATTEMPTS, code: undefined });
  });

  it("an open that stays stable refills the budget", () => {
    vi.useFakeTimers();
    const { sockets } = rig();
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      last(sockets).onclose!();
      vi.advanceTimersByTime(100);
    }
    last(sockets).onopen!();
    vi.advanceTimersByTime(STABLE_OPEN_MS);
    const before = sockets.length;
    for (let i = 0; i < 50; i++) {
      last(sockets).onclose!();
      vi.advanceTimersByTime(100);
    }
    expect(sockets.length - before).toBe(MAX_ATTEMPTS);
  });

  it("logs only a bounded integer close code", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = rig();
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      last(sockets).onclose!();
      vi.advanceTimersByTime(100);
    }
    (last(sockets).onclose as (e: unknown) => void)({ code: 1006, reason: "secret-token", wasClean: false });
    expect(warn).toHaveBeenCalledWith("chela-app: connection failed", { attempts: MAX_ATTEMPTS, code: 1006 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token");
  });

  it("manual retry redials once, keeps the conversation and never multiplies sockets", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets, client } = rig();
    last(sockets).onopen!();
    useStore.getState().addUser("kept");
    for (let i = 0; i < 50 && useStore.getState().connection !== "failed"; i++) {
      last(sockets).onclose!();
      vi.advanceTimersByTime(100);
    }
    const dialed = sockets.length;
    client.retry();
    client.retry();
    client.retry();
    expect(sockets).toHaveLength(dialed + 1);
    expect(useStore.getState().connection).toBe("connecting");
    expect(useStore.getState().messages.map((m) => m.text)).toEqual(["kept"]);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(dialed + 1);
    last(sockets).onopen!();
    expect(useStore.getState().connection).toBe("open");
    client.retry();
    expect(sockets).toHaveLength(dialed + 1);
  });

  it("retry is a no-op while a retry timer is pending and after close()", () => {
    vi.useFakeTimers();
    const { sockets, client } = rig();
    last(sockets).onclose!();
    client.retry();
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    client.close();
    client.retry();
    expect(sockets).toHaveLength(2);
  });

  it("a replaced socket's late open, message, close and stable deadline cannot move the current one", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets, client } = rig();
    const old = sockets[0]!;
    old.onopen!();
    for (let i = 0; i < 50 && useStore.getState().connection !== "failed"; i++) {
      last(sockets).onclose!();
      vi.advanceTimersByTime(100);
    }
    client.retry();
    const fresh = last(sockets);
    expect(fresh).not.toBe(old);
    useStore.getState().addUser("kept");
    // Callbacks of a socket that is no longer current, then its old stable deadline.
    old.onopen!();
    old.onmessage!({ data: '{"type":"turn_started"}' });
    old.onclose!();
    vi.advanceTimersByTime(STABLE_OPEN_MS * 2);
    const s = useStore.getState();
    expect(s.connection).toBe("connecting");
    expect(s.running).toBe(false);
    expect(s.messages.map((m) => m.text)).toEqual(["kept"]);
    expect(sockets).toHaveLength(MAX_ATTEMPTS + 2);
    // The failure counter did not move: the fresh socket still has a full budget.
    const before = sockets.length;
    for (let i = 0; i < 50 && useStore.getState().connection !== "failed"; i++) {
      last(sockets).onclose!();
      vi.advanceTimersByTime(100);
    }
    expect(sockets.length - before).toBe(MAX_ATTEMPTS);
  });

  it("a retry whose socket constructor throws ends in failed and logs only a fixed error name", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const sockets: FakeSocket[] = [];
    let broken = false;
    const client = connect({
      store: useStore,
      token: "tok",
      url: "ws://127.0.0.1:1/ws",
      socket: () => {
        if (broken) throw new DOMException("secret-token in url", "SecurityError");
        const s = new FakeSocket("u", []);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
      delay: () => 100,
    });
    for (let i = 0; i < 50 && useStore.getState().connection !== "failed"; i++) {
      last(sockets).onclose!();
      vi.advanceTimersByTime(100);
    }
    broken = true;
    client.retry();
    expect(useStore.getState().connection).toBe("failed");
    expect(err).toHaveBeenCalledWith("chela-app: could not open the connection", "SecurityError");
    expect(JSON.stringify(err.mock.calls)).not.toContain("secret-token");
    client.retry();
    expect(err).toHaveBeenCalledTimes(2);
  });

  it("after close() a late open and message of its still-current socket change nothing", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { sockets, client } = rig();
    const s = sockets[0]!;
    s.close = () => {}; // a real WebSocket fires onclose later: the socket is still `ws` when callbacks arrive
    client.close();
    const before = useStore.getState();
    s.onopen!();
    s.onmessage!({ data: '{"type":"turn_started"}' });
    s.onmessage!({ data: '{"type":"future-x"}' });
    s.onmessage!({ data: '{"type":"diagnostic","message":"m"}' });
    s.onmessage!({ data: "{broken" });
    vi.advanceTimersByTime(STABLE_OPEN_MS * 2);
    const now = useStore.getState();
    expect(now.connection).toBe(before.connection);
    expect(now.running).toBe(false);
    expect(now.messages).toEqual(before.messages);
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    s.onclose!();
    expect(sockets).toHaveLength(1);
  });
});

describe("file preview over the socket (#214)", () => {
  const open = () => {
    const sockets: FakeSocket[] = [];
    const client = connect({ store: useStore, token: "tok", url: "ws://127.0.0.1:1/ws", socket: (url, protocols) => {
      const s = new FakeSocket(url, protocols);
      sockets.push(s);
      return s as unknown as WebSocket;
    }, delay: () => 100 });
    sockets[0]!.onopen!();
    return { socket: sockets[0]!, client };
  };
  const list = (socket: FakeSocket, files: string[]) =>
    socket.onmessage!({ data: JSON.stringify({ type: "changed_files", files, more: 0, outside: 0, unshown: 0, unlisted: false }) });

  it("sends the closed preview command and takes a reply of about 400 KB (Must 3)", () => {
    const { socket, client } = open();
    list(socket, ["big.txt"]);
    expect(client.send({ type: "preview", path: "big.txt" })).toBe(true);
    expect(JSON.parse(socket.sent[0]!)).toEqual({ type: "preview", path: "big.txt" });
    useStore.getState().previewAsk("big.txt");
    // 64 KiB of characters that JSON escapes to 6 bytes each, plus the frame around it.
    const text = "\u0001".repeat(64 * 1024);
    const frame = JSON.stringify({ type: "preview", path: "big.txt", text });
    expect(frame.length).toBeGreaterThan(390_000);
    socket.onmessage!({ data: frame });
    expect(useStore.getState().preview).toEqual({ path: "big.txt", status: "text", text });
    client.close();
  });

  it("rapid A, B, C picks send A, then only C when A's reply arrives (B is never sent)", () => {
    const { socket, client } = open();
    list(socket, ["a.txt", "b.txt", "c.txt"]);
    for (const path of ["a.txt", "b.txt", "c.txt"]) {
      if (useStore.getState().previewAsk(path)) client.send({ type: "preview", path });
    }
    expect(socket.sent.map((frame) => JSON.parse(frame))).toEqual([{ type: "preview", path: "a.txt" }]);
    socket.onmessage!({ data: JSON.stringify({ type: "preview", path: "a.txt", text: "alpha" }) });
    expect(socket.sent.map((frame) => JSON.parse(frame))).toEqual([{ type: "preview", path: "a.txt" }, { type: "preview", path: "c.txt" }]);
    expect(useStore.getState().preview).toEqual({ path: "c.txt", status: "loading" });
    socket.onmessage!({ data: JSON.stringify({ type: "preview", path: "c.txt", text: "sea" }) });
    expect(useStore.getState().preview).toEqual({ path: "c.txt", status: "text", text: "sea" });
    expect(socket.sent).toHaveLength(2);
    client.close();
  });

  it("a waiting pick is also sent when the request in flight is settled by events_lost or an unnamed refusal", () => {
    const { socket, client } = open();
    list(socket, ["a.txt", "b.txt"]);
    for (const [first, kind] of [["a.txt", "events_lost"], ["a.txt", "unnamed"]] as const) {
      socket.sent.length = 0;
      useStore.getState().previewAsk(first);
      client.send({ type: "preview", path: first });
      if (useStore.getState().previewAsk("b.txt")) client.send({ type: "preview", path: "b.txt" });
      expect(socket.sent).toHaveLength(1);
      socket.onmessage!({ data: JSON.stringify(kind === "events_lost" ? { type: "error", code: "events_lost" } : { type: "preview", path: "", refused: "not_listed" }) });
      expect(socket.sent.map((frame) => JSON.parse(frame)).at(-1)).toEqual({ type: "preview", path: "b.txt" });
      socket.onmessage!({ data: JSON.stringify({ type: "preview", path: "b.txt", text: "bee" }) });
      expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "text", text: "bee" });
    }
    client.close();
  });

  it("any other command sent after a preview ends the preview's claim on a bad_command", () => {
    const { socket, client } = open();
    list(socket, ["a.txt"]);
    client.send({ type: "preview", path: "a.txt" });
    useStore.getState().previewAsk("a.txt");
    expect(useStore.getState().previewLast).toBe(true);
    client.send({ type: "interrupt" });
    expect(useStore.getState().previewLast).toBe(false);
    socket.onmessage!({ data: JSON.stringify({ type: "error", code: "bad_command" }) });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "loading" });
    client.close();
  });

  it("Rule #21: a preview frame, its name and its text are never logged", () => {
    const spies = (["info", "warn", "error", "log", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const { socket, client } = open();
    list(socket, ["SYNTHETIC_name.txt"]);
    useStore.getState().previewAsk("SYNTHETIC_name.txt");
    socket.onmessage!({ data: JSON.stringify({ type: "preview", path: "SYNTHETIC_name.txt", text: "SYNTHETIC_secret" }) });
    useStore.getState().previewAsk("SYNTHETIC_name.txt");
    socket.onmessage!({ data: JSON.stringify({ type: "preview", path: "SYNTHETIC_name.txt", refused: "secret" }) });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    client.close();
  });
});
