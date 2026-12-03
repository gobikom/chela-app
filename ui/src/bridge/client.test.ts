import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ATTEMPTS, backoff, connect, takeToken } from "./client";
import { useStore } from "./store";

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

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  useStore.setState(useStore.getInitialState(), true);
});
afterEach(() => {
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
  const harness = () => {
    const sockets: FakeSocket[] = [];
    const client = connect({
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

  it("carries the token as a subprotocol, never in the URL", () => {
    const { sockets } = harness();
    expect(sockets[0]!.protocols).toEqual(["chela.v1.tok"]);
    expect(sockets[0]!.url).not.toContain("tok");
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
    sockets[1]!.onmessage!({ data: '{"type":"agent_stopped","reason":"chela exited"}' });
    const s = useStore.getState();
    expect(s.messages.map((m) => m.text)).toEqual(["hello", "hi"]);
    expect(s.stopped).toBe("chela exited");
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

  it("ignores frames that are not known events", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = harness();
    sockets[0]!.onmessage!({ data: "garbage" });
    sockets[0]!.onmessage!({ data: new ArrayBuffer(2) });
    expect(useStore.getState().messages).toEqual([]);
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

  it("a connection that opened retries again from zero after a drop", () => {
    vi.useFakeTimers();
    const { sockets, calls } = factory(() => plain());
    sockets[0]!.onclose!();
    vi.advanceTimersByTime(100);
    sockets[1]!.onopen!();
    for (let i = 0; i < 50; i++) {
      sockets.at(-1)?.onclose?.();
      vi.advanceTimersByTime(100);
    }
    // 2 dials before the open, then MAX_ATTEMPTS retries after it (counted from zero).
    expect(calls()).toBe(2 + MAX_ATTEMPTS);
    expect(useStore.getState().connection).toBe("failed");
  });

  it.each([["{not json", "malformed"], ['{"type":"bogus"}', "unknown:bogus"]])(
    "frame %s while running ends the turn, warns and shows bad_frame",
    (data, reason) => {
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
    },
  );

  it("a binary frame is dropped the same way", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sockets } = factory(() => plain());
    sockets[0]!.onmessage!({ data: new ArrayBuffer(2) });
    expect(useStore.getState().error).toBe("bad_frame");
  });
});

