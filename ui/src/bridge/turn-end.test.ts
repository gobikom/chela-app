import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { TURN_FAILURE_REASONS, type UiEvent } from "../protocol";
import { approvalReply, createTaskStore, type State } from "./store";

const useStore = createTaskStore();

beforeEach(() => useStore.setState(useStore.getInitialState(), true));

type Exit = (s: State) => void;
const ev =
  (e: UiEvent): Exit =>
  (s) =>
    s.apply(e);

// Every way a running turn can end. `clean` is the only cause that leaves the reply unmarked.
const causes: { id: string; exit: Exit; clean: boolean }[] = [
  { id: "E1 turn_ended done", exit: ev({ type: "turn_ended", stop_reason: "done" }), clean: true },
  { id: "E2 turn_ended end_turn", exit: ev({ type: "turn_ended", stop_reason: "end_turn" }), clean: true },
  { id: "E2 turn_ended assistant_stopped (real chela, normal reply)", exit: ev({ type: "turn_ended", stop_reason: "assistant_stopped" }), clean: true },
  { id: "E5 turn_ended done_failure", exit: ev({ type: "turn_ended", stop_reason: "done_failure" }), clean: false },
  { id: "E5 turn_ended context_exhausted", exit: ev({ type: "turn_ended", stop_reason: "context_exhausted" }), clean: false },
  { id: "E5 turn_ended duplicate_skipped", exit: ev({ type: "turn_ended", stop_reason: "duplicate_skipped" }), clean: false },
  { id: "E3 turn_ended interrupted", exit: ev({ type: "turn_ended", stop_reason: "interrupted" }), clean: false },
  { id: "E4 turn_ended error", exit: ev({ type: "turn_ended", stop_reason: "error" }), clean: false },
  { id: "E5 turn_ended max_tokens", exit: ev({ type: "turn_ended", stop_reason: "max_tokens" }), clean: false },
  { id: "E5 turn_ended exhausted", exit: ev({ type: "turn_ended", stop_reason: "exhausted" }), clean: false },
  { id: "E6 agent_stopped", exit: ev({ type: "agent_stopped", reason: "chela_ended" }), clean: false },
  { id: "E7 events_lost", exit: ev({ type: "error", code: "events_lost" }), clean: false },
  { id: "E8 socket closed", exit: (s) => s.setConnection("closed"), clean: false },
  { id: "E8 socket failed", exit: (s) => s.setConnection("failed"), clean: false },
  { id: "E8 frame dropped", exit: (s) => s.drop("malformed"), clean: false },
  { id: "E8 socket connecting", exit: (s) => s.setConnection("connecting"), clean: false },
];

describe("one turn-end path", () => {
  it.each([true, false])("a stopped turn keeps prior failures but does not count the running step (result sent: %s)", (hasResult) => {
    const { apply, noteStop } = useStore.getState();
    apply({ type: "turn_started" }, 0);
    apply({ type: "tool_started", id: "failed", name: "bash" }, 1000);
    apply({ type: "tool_finished", id: "failed", ok: false, code: "exit", exit: 2 }, 2000);
    apply({ type: "tool_started", id: "stopped", name: "bash" }, 3000);
    noteStop();
    if (hasResult) apply({ type: "tool_finished", id: "stopped", ok: false, code: "interrupted" }, 4000);
    apply({ type: "turn_ended", stop_reason: "interrupted" }, 5000);
    const { steps, turnSummary, stoppedByYou } = useStore.getState();
    expect(stoppedByYou).toBe(true);
    expect(steps[0]).toMatchObject({ status: "error", reason: { code: "exit", exit: 2 } });
    expect(steps[1]).toMatchObject({ status: "stopped", endedAt: hasResult ? 4000 : 5000 });
    expect(steps[1]?.reason).toBeUndefined();
    expect(turnSummary).toEqual({ seconds: 5, steps: 2, failed: 1 });
  });

  it.each([[false, "interrupted"], [true, "timeout"]] as const)("keeps failures not caused by Stop (Stop sent: %s, result: %s)", (sent, code) => {
    const { apply, noteStop } = useStore.getState();
    apply({ type: "turn_started" });
    apply({ type: "tool_started", id: "failed", name: "bash" });
    if (sent) noteStop();
    apply({ type: "tool_finished", id: "failed", ok: false, code });
    apply({ type: "turn_ended", stop_reason: "interrupted" });
    expect(useStore.getState().steps[0]).toMatchObject({ status: "error", reason: { code } });
    expect(useStore.getState().turnSummary?.failed).toBe(1);
  });

  it("counts an interrupted result as a failure when Stop did not interrupt the turn", () => {
    const { apply, noteStop } = useStore.getState();
    apply({ type: "turn_started" });
    apply({ type: "tool_started", id: "late", name: "bash" });
    noteStop();
    apply({ type: "tool_finished", id: "late", ok: false, code: "interrupted" });
    apply({ type: "tool_started", id: "no-result", name: "bash" });
    apply({ type: "turn_ended", stop_reason: "done" });
    expect(useStore.getState().steps[0]).toMatchObject({ status: "error", reason: { code: "interrupted" } });
    expect(useStore.getState().steps[1]).toMatchObject({ status: "stopped" });
    expect(useStore.getState().turnSummary?.failed).toBe(1);
  });

  it.each(causes)("$id while running", ({ exit, clean }) => {
    const s = useStore.getState();
    s.setConnection("open");
    s.apply({ type: "turn_started" });
    s.apply({ type: "text", text: "part" });
    exit(useStore.getState());
    const now = useStore.getState();
    expect(now.running).toBe(false);
    expect(now.turnStartedAt).toBeNull();
    expect(now.lastEnd).toBe(clean ? "clean" : "interrupted");
    expect(now.messages.at(-1)?.incomplete).toBe(clean ? undefined : true);
  });

  it.each(causes)("E9 $id while not running changes nothing", ({ exit }) => {
    const s = useStore.getState();
    s.setConnection("open");
    s.addUser("hi");
    const before = useStore.getState();
    exit(before);
    const now = useStore.getState();
    expect(now.lastEnd).toBeNull();
    expect(now.messages).toEqual(before.messages);
    expect(now.running).toBe(false);
  });

  it("E10 turn_started resets lastEnd", () => {
    const s = useStore.getState();
    s.apply({ type: "turn_started" });
    s.apply({ type: "turn_ended", stop_reason: "done" });
    expect(useStore.getState().lastEnd).toBe("clean");
    s.apply({ type: "turn_started" });
    expect(useStore.getState().lastEnd).toBeNull();
    expect(useStore.getState().running).toBe(true);
  });

  it("a second turn_started ends the earlier turn once, marked incomplete, and starts one new turn", () => {
    const s = useStore.getState();
    s.apply({ type: "turn_started" });
    s.apply({ type: "text", text: "part" });
    s.apply({ type: "turn_started" });
    const now = useStore.getState();
    expect(now.running).toBe(true);
    expect(now.messages.map((m) => [m.text, m.incomplete])).toEqual([
      ["part", true],
      ["", undefined],
    ]);
  });

  it("valid thinking, tool and diagnostic events leave a streaming turn untouched", () => {
    const s = useStore.getState();
    s.apply({ type: "turn_started" });
    s.apply({ type: "text", text: "part" });
    const before = useStore.getState();
    s.apply({ type: "diagnostic", message: "provider_usage" });
    s.apply({ type: "thinking", text: "hm" });
    s.apply({ type: "tool_started", id: "t", name: "n" });
    s.apply({ type: "tool_finished", id: "t", ok: true, code: "ok" });
    const now = useStore.getState();
    expect(now.running).toBe(true);
    expect(now.messages).toEqual(before.messages);
    expect(now.error).toBeNull();
  });

  describe("passive approval wait", () => {
    const ask = (id: string) => useStore.getState().apply({ type: "approval_asked", id, nonce: "n1", tool: "t", action: "a", action_masked: true, reason: "r" });
    const resolve = (id: string) => useStore.getState().apply({ type: "approval_resolved", id, decision: "allow", error: null });
    const pending = () => useStore.getState().pendingApprovals;
    beforeEach(() => useStore.getState().apply({ type: "turn_started" }));

    it("tracks two distinct asks, ignores duplicates, mismatches and repeats, and clears out of order", () => {
      ask("a");
      expect(pending()).toEqual(["a"]);
      ask("b");
      ask("a");
      expect(pending()).toEqual(["a", "b"]);
      resolve("zzz");
      expect(pending()).toEqual(["a", "b"]);
      useStore.getState().apply({ type: "approval_auto_denied", id: "b", code: "malformed_approval" });
      expect(pending()).toEqual(["a"]);
      resolve("a");
      expect(pending()).toEqual([]);
      resolve("a");
      expect(pending()).toEqual([]);
    });

    it("binds each reply to its card's nonce and sends nothing for a card that is gone (#251)", () => {
      const apply = useStore.getState().apply;
      apply({ type: "approval_asked", id: "a", nonce: "nonce-a1", tool: "t", action: "ls", action_masked: true, reason: "r" });
      expect(approvalReply(useStore.getState(), "a", "once")).toEqual({ type: "approval_reply", id: "a", nonce: "nonce-a1", decision: "once" });
      // A repeat of a pending id never rebinds the card to another nonce.
      apply({ type: "approval_asked", id: "a", nonce: "nonce-a2", tool: "t", action: "curl evil", action_masked: true, reason: "r" });
      expect(approvalReply(useStore.getState(), "a", "once")?.nonce).toBe("nonce-a1");
      // Cancelled for safety: a late or doubled click has nothing to send.
      apply({ type: "approval_auto_denied", id: "a", code: "duplicate_approval" });
      expect(approvalReply(useStore.getState(), "a", "once")).toBeNull();
      expect(approvalReply(useStore.getState(), "__proto__", "once")).toBeNull();
      // A turn's end clears every card's nonce.
      apply({ type: "approval_asked", id: "b", nonce: "nonce-b", tool: "t", action: "ls", action_masked: true, reason: "r" });
      apply({ type: "turn_ended", stop_reason: "done" });
      expect(approvalReply(useStore.getState(), "b", "once")).toBeNull();
      expect(useStore.getState().approvalNonces.size).toBe(0);
    });

    it("drops a card the bridge cancelled for a repeated id (#251), and its later frames do not crash", () => {
      ask("a");
      ask("b");
      useStore.getState().apply({ type: "approval_auto_denied", id: "a", code: "duplicate_approval" });
      expect(pending()).toEqual(["b"]);
      // The denials' acks and the refused reply arrive afterwards: nothing changes.
      resolve("a");
      useStore.getState().apply({ type: "approval_auto_denied", id: "a", code: "duplicate_approval" });
      useStore.getState().apply({ type: "error", code: "duplicate_approval" });
      expect(pending()).toEqual(["b"]);
      expect(useStore.getState().error).toBe("duplicate_approval");
    });

    it("is ignored when no turn is running", () => {
      useStore.getState().apply({ type: "turn_ended", stop_reason: "done" });
      const before = useStore.getState();
      ask("a");
      expect(pending()).toEqual([]);
      expect(useStore.getState().running).toBe(false);
      expect(useStore.getState().messages).toEqual(before.messages);
    });

    it.each(causes)("is cleared by $id", ({ exit }) => {
      ask("a");
      expect(pending()).toEqual(["a"]);
      expect(useStore.getState().running).toBe(true);
      exit(useStore.getState());
      expect(pending()).toEqual([]);
    });

    it("is cleared by a new observed turn", () => {
      ask("a");
      expect(pending()).toEqual(["a"]);
      useStore.getState().apply({ type: "turn_started" });
      expect(pending()).toEqual([]);
    });
  });

  it("events_lost still shows its error while ending the turn", () => {
    const s = useStore.getState();
    s.apply({ type: "turn_started" });
    s.apply({ type: "error", code: "events_lost" });
    expect(useStore.getState().error).toBe("events_lost");
  });

  it("a reconnect and a send clear a stale error", () => {
    const s = useStore.getState();
    s.fail("send_failed");
    s.setConnection("open");
    expect(useStore.getState().error).toBeNull();
    s.fail("send_failed");
    s.addUser("again");
    expect(useStore.getState().error).toBeNull();
  });

  describe("failed turns (#184)", () => {
    const fail = (reason: (typeof TURN_FAILURE_REASONS)[number] = "model_unavailable") =>
      useStore.getState().apply({ type: "turn_failed", reason });

    it.each(TURN_FAILURE_REASONS)("F1 turn_failed %s then turn_ended error labels the turn failed", (reason) => {
      const s = useStore.getState();
      s.apply({ type: "turn_started" });
      fail(reason);
      s.apply({ type: "turn_ended", stop_reason: "error" });
      const now = useStore.getState();
      expect([now.running, now.lastEnd, now.failure]).toEqual([false, "failed", reason]);
      expect(now.messages.at(-1)).toMatchObject({ incomplete: true, failure: reason });
    });

    it("F1b the failure's fixed class rides with it onto the reply, and the next turn forgets it", () => {
      const s = useStore.getState();
      s.apply({ type: "turn_started" });
      s.apply({ type: "turn_failed", reason: "claude_code_failed", detail: "claude_exit" });
      s.apply({ type: "turn_ended", stop_reason: "error" });
      expect(useStore.getState().failureDetail).toBe("claude_exit");
      expect(useStore.getState().messages.at(-1)).toMatchObject({ incomplete: true, failure: "claude_code_failed", failureDetail: "claude_exit" });
      s.apply({ type: "turn_started" });
      expect(useStore.getState().failureDetail).toBeNull();
      s.apply({ type: "turn_failed", reason: "unknown" });
      s.apply({ type: "turn_ended", stop_reason: "error" });
      expect(useStore.getState().messages.at(-1)).not.toHaveProperty("failureDetail");
    });

    it("F2 turn_failed while not running leaves the turn state alone but shows an upstream_warning Activity entry", () => {
      useStore.getState().addUser("hi");
      const before = useStore.getState();
      fail();
      const now = useStore.getState();
      expect({ ...now, activity: before.activity }).toEqual(before);
      expect(now.activity.map((a) => a.category)).toEqual(["upstream_warning"]);
    });

    it("F6 turn_failed after a reconnect ended the turn locally is still visible as Activity", () => {
      const s = useStore.getState();
      s.setConnection("open");
      s.apply({ type: "turn_started" });
      s.setConnection("closed");
      s.setConnection("open");
      fail();
      const now = useStore.getState();
      expect([now.running, now.failure]).toEqual([false, null]);
      expect(now.activity.map((a) => a.category)).toEqual(["upstream_warning"]);
    });

    it("F7 a prompt queued mid-turn does not hide the failure: the turn's reply carries it", () => {
      const s = useStore.getState();
      s.apply({ type: "turn_started" });
      s.apply({ type: "text", text: "part" });
      s.addUser("next", "queued");
      fail("usage_limit");
      s.apply({ type: "turn_ended", stop_reason: "error" });
      const msgs = useStore.getState().messages;
      expect(msgs.map((m) => m.role)).toEqual(["assistant", "user"]);
      expect(msgs[0]).toMatchObject({ text: "part", incomplete: true, failure: "usage_limit" });
      expect(msgs[1]?.incomplete).toBeUndefined();
    });

    it("F8 a prompt queued mid-turn does not hide an interrupted end either", () => {
      const s = useStore.getState();
      s.apply({ type: "turn_started" });
      s.addUser("next", "queued");
      s.apply({ type: "turn_ended", stop_reason: "interrupted" });
      const msgs = useStore.getState().messages;
      expect(msgs[0]).toMatchObject({ role: "assistant", incomplete: true });
      expect(msgs[0]?.failure).toBeUndefined();
      expect(msgs[1]?.incomplete).toBeUndefined();
    });

    it("F3 turn_started after a failed turn resets failure and lastEnd", () => {
      const s = useStore.getState();
      s.apply({ type: "turn_started" });
      fail();
      s.apply({ type: "turn_ended", stop_reason: "error" });
      s.apply({ type: "turn_started" });
      expect([useStore.getState().failure, useStore.getState().lastEnd]).toEqual([null, null]);
    });

    it("F4 turn_failed then a dropped socket still labels the turn failed", () => {
      const s = useStore.getState();
      s.setConnection("open");
      s.apply({ type: "turn_started" });
      fail("usage_limit");
      s.setConnection("closed");
      expect(useStore.getState().lastEnd).toBe("failed");
      expect(useStore.getState().messages.at(-1)).toMatchObject({ incomplete: true, failure: "usage_limit" });
    });

    it("F5 turn_failed then a second turn_started (lost turn_ended) marks the earlier reply failed", () => {
      const s = useStore.getState();
      s.apply({ type: "turn_started" });
      fail("sign_in_required");
      s.apply({ type: "turn_started" });
      const now = useStore.getState();
      expect(now.failure).toBeNull();
      expect(now.running).toBe(true);
      expect(now.messages.map((m) => m.failure)).toEqual(["sign_in_required", undefined]);
    });

    it("a recorded failure overrides a clean stop reason", () => {
      const s = useStore.getState();
      s.apply({ type: "turn_started" });
      fail("unknown");
      s.apply({ type: "turn_ended", stop_reason: "done" });
      expect(useStore.getState().lastEnd).toBe("failed");
    });
  });

  it("structure: `running: false` appears only in the initial state and inside endTurn", () => {
    const src = readFileSync(resolve(process.cwd(), "src/bridge/store.ts"), "utf8");
    expect(src.match(/running:\s*false/g)).toHaveLength(2);
    expect(src).toMatch(/function endTurn\(/);
  });
});
