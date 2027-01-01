import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ATTEMPTS, MAX_MANAGED_PROMPT_BYTES, SKILL_DEADLINE_MS, STABLE_OPEN_MS, backoff, connect, takeToken } from "./client";
import { createTaskStore, savedMessages } from "./store";
import { composeWithFiles, FILE_ONLY_PROMPT } from "../chat/files-prompt";
import { queueOf } from "./queue";

let useStore: ReturnType<typeof createTaskStore>;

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
  useStore = createTaskStore();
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

  it("sends a picture by ID, takes a correlated refusal once, and never replays it", () => {
    vi.useFakeTimers();
    const { sockets, client } = harness(true);
    const socket = sockets[0]!;
    socket.onopen!();
    const id = "a".repeat(32);
    const promptId = "b".repeat(32);
    const files = [{ id, name: "sample.png", nameOnly: false }];
    const shown = composeWithFiles("", files);
    const queue = queueOf(useStore);
    const limit = { sandbox: "workspace-write", ask: true } as const;
    expect(client.sendPrompt?.(FILE_ONLY_PROMPT, { text: shown, files: { typed: "", list: files } }, undefined, limit, promptId)).toBe(true);
    expect(JSON.parse(socket.sent[0]!)).toEqual({ type: "managed_prompt", id: 1, prompt_id: promptId, text: FILE_ONLY_PROMPT, file_ids: [id], shown: { text: shown }, limit });
    const refuse = (target: string) => socket.onmessage!({ data: JSON.stringify({ type: "prompt_file_refused", prompt_id: target, rule: "gone", index: 0 }) });
    refuse("c".repeat(32));
    expect(useStore.getState().notSent).toHaveLength(0);
    // With no messages waiting the queue deliberately has no pause state.
    expect(queue.add("Wait for the picture reply", [])).toBe("ok");
    const waiting = queue.store.getState().items;
    expect(queue.store.getState()).toMatchObject({ owed: true, paused: null });
    refuse(promptId);
    refuse(promptId);
    expect(useStore.getState().messages).toEqual([]);
    expect(useStore.getState().notSent).toEqual([expect.objectContaining({ text: "", written: false, attachmentFailure: { rule: "gone", index: 0 } })]);
    expect(queue.store.getState()).toMatchObject({ owed: false, paused: "failed", items: waiting });
    expect(JSON.stringify(savedMessages(useStore.getState()))).not.toContain(id);
    expect(client.sendPrompt?.("Do not send", { text: shown, files: { typed: "Do not send", list: [{ ...files[0]!, gone: true }] } })).toBe(false);
    expect(socket.sent).toHaveLength(1);
    socket.onclose!();
    vi.advanceTimersByTime(100);
    sockets[1]!.onopen!();
    expect(sockets[1]!.sent).toEqual([]);
    expect(client.sendPrompt?.("A fresh message")).toBe(true);
    client.close();
  });

  it("returns a queued, written picture prompt when the live model refuses it, without returning any other prompt", () => {
    vi.useFakeTimers();
    const { sockets, client } = harness(true);
    const socket = sockets[0]!;
    socket.onopen!();
    const receive = (frame: object) => socket.onmessage!({ data: JSON.stringify(frame) });
    const queue = queueOf(useStore);
    useStore.getState().addUser("previous text", undefined, undefined, undefined, undefined, "c".repeat(32));
    const id = "a".repeat(32);
    const promptId = "b".repeat(32);
    const files = [{ name: "relative.txt", nameOnly: false }, { id, name: "diagram.png", nameOnly: false, width: 12, height: 10 }];
    const typed = "Describe this";
    const shown = composeWithFiles(typed, files);
    expect(client.sendPrompt?.(composeWithFiles(typed, files.slice(0, 1)), { text: shown, files: { typed, list: files } }, undefined, null, promptId)).toBe(true);
    receive({ type: "managed_prompt_queued", id: 1 });
    receive({ type: "managed_prompt_state", id: 1, prompt_id: promptId, state: "sent" });
    expect(useStore.getState().messages.at(-1)).toMatchObject({ text: shown, promptStatus: "queued" });
    const refused = { type: "prompt_file_refused", rule: "model_without_pictures", index: 0 };
    expect(queue.add("Keep this follow-up waiting", [])).toBe("ok");
    const waiting = queue.store.getState().items;
    receive({ ...refused, prompt_id: "c".repeat(32) });
    expect(useStore.getState().notSent).toEqual([]);
    expect(queue.store.getState()).toMatchObject({ owed: true, paused: null, items: waiting });
    receive({ ...refused, prompt_id: promptId });
    expect(useStore.getState().messages.map((message) => message.text)).toEqual(["previous text"]);
    expect(useStore.getState().notSent).toEqual([expect.objectContaining({
      promptId, text: typed, files, written: false, attachmentFailure: { rule: "model_without_pictures", index: 1 },
    })]);
    expect(queue.store.getState()).toMatchObject({ owed: false, paused: "failed", items: waiting });
    const sendNext = vi.fn(() => "follow-up");
    const sender = { message: sendNext, model: vi.fn(), safety: vi.fn(() => true), online: true, blocked: false };
    queue.step(sender);
    expect(sendNext).not.toHaveBeenCalled();
    queue.resume();
    queue.step(sender);
    expect(sendNext).toHaveBeenCalledExactlyOnceWith(waiting[0]);
    expect(socket.sent).toHaveLength(1);
    expect(JSON.stringify(savedMessages(useStore.getState()))).not.toContain(id);
    client.close();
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

  it("a managed prompt names its skill in the frame only when it has one; the bubble shows the typed text", () => {
    const { sockets, client } = harness(true);
    sockets[0]!.onopen!();
    expect(client.sendPrompt?.("args", { text: "/deploy args" }, "deploy")).toBe(true);
    expect(JSON.parse(sockets[0]!.sent[0]!)).toEqual({ type: "managed_prompt", id: 1, prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), text: "args", skill: "deploy", shown: { text: "/deploy args" } });
    expect(useStore.getState().messages.at(-1)).toMatchObject({ role: "user", text: "/deploy args" });
    sockets[0]!.onmessage!({ data: JSON.stringify({ type: "managed_prompt_queued", id: 1 }) });
    expect(client.sendPrompt?.("")).toBe(true);
    expect(JSON.parse(sockets[0]!.sent[1]!)).toEqual({ type: "managed_prompt", id: 2, prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), text: "" });
    client.close();
  });

  it("a full-size Continue prompt still carries the shown copy, so the saved chat holds the typed words and never the attached chat (#488)", () => {
    const { sockets, client } = harness(true);
    sockets[0]!.onopen!();
    const sent = "x".repeat(MAX_MANAGED_PROMPT_BYTES);
    expect(client.sendPrompt?.(sent, { text: "now fix the tests", note: "claude-code" })).toBe(true);
    const frame = JSON.parse(sockets[0]!.sent[0]!);
    expect(frame.shown).toEqual({ text: "now fix the tests", note: "claude-code" });
    expect(frame.text).toBe(sent);
    // One prompt's budget of typed words is the most the bridge takes as the copy; more is left out, never truncated.
    sockets[0]!.onmessage!({ data: JSON.stringify({ type: "managed_prompt_queued", id: 1 }) });
    expect(client.sendPrompt?.("y", { text: "z".repeat(MAX_MANAGED_PROMPT_BYTES), note: "codex" })).toBe(true);
    expect(JSON.parse(sockets[0]!.sent[1]!).shown.text).toHaveLength(MAX_MANAGED_PROMPT_BYTES);
    sockets[0]!.onmessage!({ data: JSON.stringify({ type: "managed_prompt_queued", id: 2 }) });
    expect(client.sendPrompt?.("y", { text: "z".repeat(MAX_MANAGED_PROMPT_BYTES + 1) })).toBe(true);
    expect("shown" in JSON.parse(sockets[0]!.sent[2]!)).toBe(false);
    client.close();
  });

  it("accepts a managed prompt of exactly the limit, counted as JSON-escaped bytes, and refuses one byte more (#507)", () => {
    const { sockets, client } = harness(true);
    sockets[0]!.onopen!();
    expect(client.sendPrompt?.("ก".repeat(21_674) + "aa")).toBe(true);
    expect(client.sendPrompt?.("\n".repeat(MAX_MANAGED_PROMPT_BYTES / 2 + 1))).toBe("too_long");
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

  it("after agent_stopped the managed socket stays open for a preview; a later close is terminal, no redial (#268)", () => {
    vi.useFakeTimers();
    const { sockets, client } = harness(true);
    const socket = sockets[0]!;
    socket.onopen!();
    socket.onmessage!({ data: '{"type":"agent_stopped","reason":"chela_ended"}' });
    const close = vi.spyOn(socket, "close");
    vi.advanceTimersByTime(30_000);
    expect(close).not.toHaveBeenCalled();
    expect(useStore.getState().connection).toBe("open");
    // A preview goes out on the same socket; a prompt does not.
    expect(client.send({ type: "preview", id: "p1", path: "a.txt" })).toBe(true);
    expect(socket.sent).toEqual(['{"type":"preview","id":"p1","path":"a.txt"}']);
    expect(client.sendPrompt?.("late")).toBe(false);
    socket.onclose!();
    expect(useStore.getState().connection).toBe("terminal");
    vi.advanceTimersByTime(30_000);
    expect(sockets).toHaveLength(1);
    client.retry();
    expect(sockets).toHaveLength(1);
    expect(client.send({ type: "preview", id: "p2", path: "a.txt" })).toBe(false);
  });

  it("halt cancels a queued redial and dials no more, but leaves an open socket usable for a preview (#268)", () => {
    vi.useFakeTimers();
    const queued = harness(true);
    queued.sockets[0]!.onopen!();
    queued.sockets[0]!.onclose!(); // dropped without agent_stopped: a redial is queued
    expect(useStore.getState().connection).toBe("closed");
    queued.client.halt();
    vi.advanceTimersByTime(60_000);
    expect(queued.sockets).toHaveLength(1);
    expect(useStore.getState().connection).toBe("terminal");
    queued.client.retry();
    expect(queued.sockets).toHaveLength(1);

    const open = harness(true);
    open.sockets[0]!.onopen!();
    const close = vi.spyOn(open.sockets[0]!, "close");
    open.client.halt();
    vi.advanceTimersByTime(60_000);
    expect(close).not.toHaveBeenCalled();
    expect(open.client.send({ type: "preview", id: "p1", path: "a.txt" })).toBe(true);
    open.sockets[0]!.onclose!();
    vi.advanceTimersByTime(60_000);
    expect(open.sockets).toHaveLength(1);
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

  it.each(["thinking", "diagnostic"])(
    "%s is noted once per socket by its kind alone and leaves the stream intact",
    (kind) => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const frame = (n: number) =>
        JSON.stringify(
          {
            thinking: { type: "thinking", text: `secret-${n}` },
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
    return { socket: sockets[0]!, sockets, client };
  };
  const list = (socket: FakeSocket, files: string[]) =>
    socket.onmessage!({ data: JSON.stringify({ type: "changed_files", files, more: 0, outside: 0, unshown: 0, unlisted: false }) });

  /** What the opener does on a pick. */
  const pick = (client: ReturnType<typeof open>["client"], path: string) => {
    const id = useStore.getState().previewAsk(path);
    if (id !== null) client.send({ type: "preview", id, path });
    return id;
  };
  const sent = (socket: FakeSocket) => socket.sent.map((frame) => JSON.parse(frame) as { type: string; id: string; path: string });
  const frame = (socket: FakeSocket, value: object) => socket.onmessage!({ data: JSON.stringify(value) });

  it("sends the closed preview command with its id and takes a reply of about 400 KB (Must 3)", () => {
    const { socket, client } = open();
    list(socket, ["big.txt"]);
    const id = pick(client, "big.txt")!;
    expect(sent(socket)).toEqual([{ type: "preview", id, path: "big.txt" }]);
    // 64 KiB of characters that JSON escapes to 6 bytes each, plus the frame around it.
    const text = "\u0001".repeat(64 * 1024);
    const raw = JSON.stringify({ type: "preview", id, path: "big.txt", text });
    expect(raw.length).toBeGreaterThan(390_000);
    socket.onmessage!({ data: raw });
    expect(useStore.getState().preview).toEqual({ path: "big.txt", status: "text", text });
    client.close();
  });

  it("rapid A, B, C picks send A, then only C (with a new id) when A's reply arrives; B is never sent", () => {
    const { socket, client } = open();
    list(socket, ["a.txt", "b.txt", "c.txt"]);
    const a = pick(client, "a.txt")!;
    pick(client, "b.txt");
    pick(client, "c.txt");
    expect(sent(socket)).toEqual([{ type: "preview", id: a, path: "a.txt" }]);
    frame(socket, { type: "preview", id: a, path: "a.txt", text: "alpha" });
    const out = sent(socket);
    expect(out.map((c) => c.path)).toEqual(["a.txt", "c.txt"]);
    expect(out[1]!.id).not.toBe(a);
    expect(useStore.getState().preview).toEqual({ path: "c.txt", status: "loading" });
    frame(socket, { type: "preview", id: out[1]!.id, path: "c.txt", text: "sea" });
    expect(useStore.getState().preview).toEqual({ path: "c.txt", status: "text", text: "sea" });
    expect(socket.sent).toHaveLength(2);
    client.close();
  });

  it("a waiting pick is also sent when the request in flight is settled by events_lost, an unnamed refusal or an error tied to it", () => {
    const { socket, client } = open();
    list(socket, ["a.txt", "b.txt"]);
    for (const kind of ["events_lost", "unnamed", "tied_error"] as const) {
      socket.sent.length = 0;
      const a = pick(client, "a.txt")!;
      pick(client, "b.txt");
      expect(socket.sent).toHaveLength(1);
      frame(socket, kind === "events_lost" ? { type: "error", code: "events_lost" }
        : kind === "unnamed" ? { type: "preview", id: a, path: "", refused: "not_listed" }
          : { type: "error", code: "bad_command", id: a });
      const out = sent(socket);
      expect(out.map((c) => c.path)).toEqual(["a.txt", "b.txt"]);
      frame(socket, { type: "preview", id: out[1]!.id, path: "b.txt", text: "bee" });
      expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "text", text: "bee" });
    }
    client.close();
  });

  it("after events_lost the old request's late reply is ignored and the new pick is untouched", () => {
    const { socket, client } = open();
    list(socket, ["a.txt", "b.txt"]);
    const old = pick(client, "a.txt")!;
    frame(socket, { type: "error", code: "events_lost" });
    const fresh = pick(client, "b.txt")!;
    expect(sent(socket).map((c) => c.id)).toEqual([old, fresh]);
    frame(socket, { type: "preview", id: old, path: "a.txt", text: "very late" });
    frame(socket, { type: "preview", id: old, path: "", refused: "not_listed" });
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "loading" });
    frame(socket, { type: "preview", id: fresh, path: "b.txt", text: "bee" });
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "text", text: "bee" });
    client.close();
  });

  it("codex R4: an unreadable reply that carries the in-flight id settles it and the queue moves on, and it is not a chat error", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { socket, client } = open();
    list(socket, ["a.txt", "b.txt"]);
    const a = pick(client, "a.txt")!;
    pick(client, "b.txt");
    frame(socket, { type: "preview", id: "someone-else", path: "a.txt", text: 7 }); // another id: ignored
    expect(socket.sent).toHaveLength(1);
    frame(socket, { type: "preview", id: a, path: "", text: "text with no path is not a contract frame" });
    expect(sent(socket).map((c) => c.path)).toEqual(["a.txt", "b.txt"]);
    expect(useStore.getState().error).toBeNull();
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "loading" });
    const b = sent(socket)[1]!.id;
    frame(socket, { type: "preview", id: b, path: "b.txt" }); // neither text nor a refusal
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "refused", code: "unavailable" });
    expect(useStore.getState().previewOut).toBeNull();
    client.close();
  });

  it("a reply with the in-flight id carrying both text and a refusal settles as unavailable and shows no text", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { socket, client } = open();
    list(socket, [".env"]);
    const id = pick(client, ".env")!;
    frame(socket, { type: "preview", id, path: ".env", refused: "secret", text: "SYNTHETIC_secret" });
    expect(useStore.getState().preview).toEqual({ path: ".env", status: "refused", code: "unavailable" });
    expect(JSON.stringify(useStore.getState().preview)).not.toContain("SYNTHETIC_secret");
    expect(pick(client, ".env")).not.toBeNull(); // clicking again asks again
    expect(sent(socket)).toHaveLength(2);
    client.close();
  });

  it("any unreadable frame carrying the in-flight id settles it and unblocks the queue, and none of its text is shown or logged", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad: Array<[string, (id: string) => object]> = [
      ["error with a non-string code", (id) => ({ type: "error", code: 7, id, note: "SYNTHETIC_text" })],
      ["error with no code", (id) => ({ type: "error", id, note: "SYNTHETIC_text" })],
      ["preview with a wrong-type path", (id) => ({ type: "preview", id, path: 5, text: "SYNTHETIC_text" })],
    ];
    for (const [label, make] of bad) {
      const { socket, client } = open();
      list(socket, ["a.txt", "b.txt"]);
      const a = pick(client, "a.txt")!;
      pick(client, "b.txt");
      frame(socket, make("other-id")); // not in flight: never settles it
      expect(socket.sent, label).toHaveLength(1);
      frame(socket, make(a));
      const out = sent(socket);
      expect(out.map((c) => c.path), label).toEqual(["a.txt", "b.txt"]);
      frame(socket, { type: "preview", id: out[1]!.id, path: "b.txt", text: "bee" });
      expect(useStore.getState().preview, label).toEqual({ path: "b.txt", status: "text", text: "bee" });
      expect(JSON.stringify(useStore.getState()), label).not.toContain("SYNTHETIC_text");
      client.close();
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SYNTHETIC_text");
  });

  it("a bad_command with no id, or after a newer command, never settles a preview in flight", () => {
    const { socket, client } = open();
    list(socket, ["a.txt"]);
    const a = pick(client, "a.txt")!;
    client.send({ type: "interrupt" });
    frame(socket, { type: "error", code: "bad_command" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "loading" });
    frame(socket, { type: "preview", id: a, path: "a.txt", text: "still comes" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "text", text: "still comes" });
    client.close();
  });

  it("Rule #21: a preview frame, its id, name and text are never logged", () => {
    const spies = (["info", "warn", "error", "log", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const { socket, client } = open();
    list(socket, ["SYNTHETIC_name.txt"]);
    const a = pick(client, "SYNTHETIC_name.txt")!;
    frame(socket, { type: "preview", id: a, path: "SYNTHETIC_name.txt", text: "SYNTHETIC_secret" });
    const b = pick(client, "SYNTHETIC_name.txt")!;
    frame(socket, { type: "preview", id: b, path: "SYNTHETIC_name.txt", refused: "secret" });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    // An unreadable one logs only the fixed cause.
    const c = pick(client, "SYNTHETIC_name.txt")!;
    frame(socket, { type: "preview", id: c, path: "SYNTHETIC_name.txt", text: 5 });
    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    for (const secret of ["SYNTHETIC_name", "SYNTHETIC_secret", c]) expect(logged).not.toContain(secret);
    client.close();
  });

  it("the legacy /ws socket ending with a preview in flight (no per-id refusal) settles it: nothing stays loading, a redial starts clean (#304)", () => {
    vi.useFakeTimers();
    const { socket, sockets, client } = open();
    list(socket, ["a.txt"]);
    const id = pick(client, "a.txt");
    expect(id).not.toBeNull();
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "loading" });
    expect(useStore.getState().previewOut?.id).toBe(id);

    socket.onclose!();
    expect(useStore.getState()).toMatchObject({
      connection: "closed", preview: null, previewOut: null, previewNext: null, changes: null,
    });

    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    const redial = sockets[1]!;
    redial.onopen!();
    list(redial, ["a.txt"]);
    expect(useStore.getState().preview).toBeNull();
    frame(redial, { type: "preview", id, path: "a.txt", text: "late" });
    expect(useStore.getState().preview).toBeNull();
    client.close();
  });

  it("the legacy /ws socket ending also clears a waiting preview pick (#304)", () => {
    vi.useFakeTimers();
    const { socket, client } = open();
    list(socket, ["a.txt", "b.txt"]);
    const id = pick(client, "a.txt");
    expect(pick(client, "b.txt")).toBeNull();
    expect(sent(socket)).toEqual([{ type: "preview", id, path: "a.txt" }]);
    expect(useStore.getState().previewNext).toBe("b.txt");

    socket.onclose!();
    expect(useStore.getState()).toMatchObject({ preview: null, previewOut: null, previewNext: null });
    client.close();
  });
});

describe("skill details over the socket (D2)", () => {
  // Its own store: clients of earlier tests that were never closed still watch the shared one.
  const store = createTaskStore();
  const clients: ReturnType<typeof connect>[] = [];
  beforeEach(() => {
    store.setState(store.getInitialState(), true);
    store.getState().apply({ type: "task_info", folder: "~/a", sandbox: null, model: null, provider: "chatgpt", skills: 1, connectors: 0, confined: true, skill_details: true });
  });
  afterEach(() => { for (const c of clients.splice(0)) c.close(); });
  const open = () => {
    const sockets: FakeSocket[] = [];
    const client = connect({ store, token: "tok", url: "ws://127.0.0.1:1/ws", socket: (url, protocols) => {
      const s = new FakeSocket(url, protocols);
      sockets.push(s);
      return s as unknown as WebSocket;
    }, delay: () => 100 });
    clients.push(client);
    sockets[0]!.onopen!();
    return { socket: sockets[0]!, client };
  };
  const frame = (socket: FakeSocket, value: object) => socket.onmessage!({ data: JSON.stringify(value) });

  it("sends one closed command with the name and an id, and the reply with that id fills the details", () => {
    const { socket } = open();
    store.getState().skillAsk("review:quick");
    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([{ type: "skill_info", id: "s1", name: "review:quick" }]);
    // Nothing else is sent for the same request, whatever else the store does.
    store.getState().apply({ type: "turn_started" });
    expect(socket.sent).toHaveLength(1);
    frame(socket, { type: "skill_info", id: "s1", status: "ok", description: "Reviews the diff" });
    expect(store.getState().skillDetail).toEqual({ name: "review:quick", status: "ok", description: "Reviews the diff" });
  });
  it("a reply that cannot be read settles the request as unavailable and is not a chat error", () => {
    const { socket } = open();
    store.getState().skillAsk("format");
    frame(socket, { type: "skill_info", id: "s1", status: "ok" });
    expect(store.getState().skillDetail).toEqual({ name: "format", status: "unavailable" });
    expect(store.getState().error).toBeNull();
  });
  it("with no open socket the details read as unavailable at once", () => {
    const { socket, client } = open();
    socket.readyState = 3;
    store.getState().skillAsk("format");
    expect(socket.sent).toEqual([]);
    expect(store.getState().skillDetail).toEqual({ name: "format", status: "unavailable" });
    client.close();
    // A closed client no longer watches the store.
    store.getState().skillAsk("again");
    expect(store.getState().skillDetail).toEqual({ name: "again", status: "loading" });
  });

  it("an unanswered request settles as unavailable at the deadline (fake timers), and not before", () => {
    vi.useFakeTimers();
    const { socket } = open();
    store.getState().skillAsk("format");
    expect(socket.sent).toHaveLength(1);
    vi.advanceTimersByTime(SKILL_DEADLINE_MS - 1);
    expect(store.getState().skillDetail).toEqual({ name: "format", status: "loading" });
    vi.advanceTimersByTime(1);
    expect(store.getState().skillDetail).toEqual({ name: "format", status: "unavailable" });
    // An answered request leaves no deadline behind.
    store.getState().skillAsk("lint");
    frame(socket, { type: "skill_info", id: "s2", status: "none" });
    vi.advanceTimersByTime(SKILL_DEADLINE_MS * 2);
    expect(store.getState().skillDetail).toEqual({ name: "lint", status: "none" });
  });
  it("an unreadable token count is passive: it ends no running turn and leaves the last count", () => {
    const { socket } = open();
    store.getState().apply({ type: "turn_started" });
    const count = { type: "task_usage", read: 7, written: 2, missing: false, helpers: false, continued: false };
    frame(socket, count);
    frame(socket, { ...count, read: -1 });
    frame(socket, { type: "task_usage" });
    expect(store.getState().usage).toMatchObject({ read: 7, written: 2 });
    expect(store.getState().running).toBe(true);
    expect(store.getState().error).toBeNull();
  });
  it("an unreadable skill_info reply is passive: it never ends a running turn, matching request or stale", () => {
    const { socket } = open();
    store.getState().apply({ type: "turn_started" });
    store.getState().skillAsk("format");
    // Stale: after Back, and again for another skill.
    store.getState().skillClose();
    frame(socket, { type: "skill_info", id: "s1", status: "ok" });
    store.getState().skillAsk("lint");
    frame(socket, { type: "skill_info", id: "s1", status: "ok", description: 5 });
    frame(socket, { type: "skill_info", status: "ok" });
    expect(store.getState().running).toBe(true);
    expect(store.getState().error).toBeNull();
    expect(store.getState().skillDetail).toEqual({ name: "lint", status: "loading" });
    // The one out, unreadable: unavailable, and the turn still runs.
    frame(socket, { type: "skill_info", id: "s2", status: "ok" });
    expect(store.getState().skillDetail).toEqual({ name: "lint", status: "unavailable" });
    expect(store.getState().running).toBe(true);
    expect(store.getState().error).toBeNull();
  });
});
