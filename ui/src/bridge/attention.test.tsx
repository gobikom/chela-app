import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { approvalWaiting, attentionOf, useTaskAttention, useTaskAttentionDetail } from "./attention";
import { TaskOwner } from "./owner";
import { createTaskStore, type TaskStore } from "./store";

const base = { stopped: null, connection: "open", approvalStatus: null, running: false, pendingApprovals: [] } as const;

describe("approvalWaiting", () => {
  it.each([
    ["status true on an open interactive task", { approvalStatus: true }, true, true],
    ["status false wins over a live approval event", { approvalStatus: false, running: true, pendingApprovals: ["a"] }, true, false],
    ["status true needs no running turn", { approvalStatus: true, running: false }, true, true],
    ["older bridge: running turn with a pending id", { running: true, pendingApprovals: ["a"] }, true, true],
    ["older bridge: pending id without a running turn", { pendingApprovals: ["a"] }, true, false],
    ["older bridge: nothing pending", { running: true }, true, false],
    ["not interactive", { approvalStatus: true }, false, false],
    ["connection not open", { approvalStatus: true, connection: "closed" }, true, false],
    ["agent stopped", { approvalStatus: true, stopped: "exited" }, true, false],
  ] as const)("%s", (_name, patch, interactive, expected) => {
    expect(approvalWaiting({ ...base, ...patch } as never, interactive)).toBe(expected);
  });
});

it("attentionOf: approval wins over an unseen marker", () => {
  expect(attentionOf(true, "problem")).toBe("approval");
  expect(attentionOf(false, "problem")).toBe("problem");
  expect(attentionOf(false, null)).toBeNull();
});

function setup(visible: boolean, interactive = true) {
  const store: TaskStore = createTaskStore();
  store.getState().setConnection("open");
  const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={store}>{children}</TaskOwner>;
  const hook = renderHook((props: { visible: boolean }) => useTaskAttention(props.visible, interactive), {
    wrapper, initialProps: { visible },
  });
  const apply = (...events: object[]) =>
    act(() => { for (const event of events) store.getState().apply(event as never); });
  return { store, hook, apply };
}

describe("useTaskAttention", () => {
  it("a clean end while hidden is a reply; a failed or interrupted end is a problem", () => {
    const clean = setup(false);
    clean.apply({ type: "turn_started" }, { type: "turn_ended", stop_reason: "done" });
    expect(clean.hook.result.current).toBe("reply");
    const failed = setup(false);
    failed.apply({ type: "turn_started" }, { type: "turn_failed", reason: "sign_in_required" }, { type: "turn_ended", stop_reason: "error" });
    expect(failed.hook.result.current).toBe("problem");
    const interrupted = setup(false);
    interrupted.apply({ type: "turn_started" }, { type: "turn_ended", stop_reason: "interrupted" });
    expect(interrupted.hook.result.current).toBe("problem");
  });

  it("an agent stop while hidden is a problem, even after a reply", () => {
    const { hook, apply } = setup(false);
    apply({ type: "turn_started" }, { type: "turn_ended", stop_reason: "done" });
    expect(hook.result.current).toBe("reply");
    apply({ type: "agent_stopped", reason: "chela_ended" });
    expect(hook.result.current).toBe("problem");
  });

  it("an end while visible sets no marker", () => {
    const { hook, apply } = setup(true);
    apply({ type: "turn_started" }, { type: "turn_ended", stop_reason: "done" });
    expect(hook.result.current).toBeNull();
  });

  it("becoming visible clears the unseen marker, and a later hidden end sets it again", () => {
    const { hook, apply } = setup(false);
    apply({ type: "turn_started" }, { type: "turn_ended", stop_reason: "done" });
    expect(hook.result.current).toBe("reply");
    hook.rerender({ visible: true });
    expect(hook.result.current).toBeNull();
    hook.rerender({ visible: false });
    expect(hook.result.current).toBeNull();
    apply({ type: "turn_started" }, { type: "turn_ended", stop_reason: "done" });
    expect(hook.result.current).toBe("reply");
  });

  it("approval outranks the unseen marker, shows while visible, and drops back when answered", () => {
    const { hook, apply } = setup(false);
    apply({ type: "turn_started" }, { type: "turn_ended", stop_reason: "done" });
    apply({ type: "approval_status", waiting: true });
    expect(hook.result.current).toBe("approval");
    hook.rerender({ visible: true });
    expect(hook.result.current).toBe("approval");
    apply({ type: "approval_status", waiting: false });
    expect(hook.result.current).toBeNull();
  });

  it("is never approval for a task that is not interactive", () => {
    const { hook, apply } = setup(false, false);
    apply({ type: "approval_status", waiting: true });
    expect(hook.result.current).toBeNull();
  });
});

describe("useTaskAttentionDetail", () => {
  it("keeps an unseen reply known while an approval outranks it in attention", () => {
    const store: TaskStore = createTaskStore();
    store.getState().setConnection("open");
    const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={store}>{children}</TaskOwner>;
    const hook = renderHook(() => useTaskAttentionDetail(false, true), { wrapper });
    act(() => { store.getState().apply({ type: "turn_started" } as never); store.getState().apply({ type: "turn_ended", stop_reason: "done" } as never); });
    expect(hook.result.current).toMatchObject({ attention: "reply", unseen: "reply" });
    act(() => { store.getState().apply({ type: "approval_status", waiting: true } as never); });
    // The same unseen marker whatever the approval says; an approval alone raises no `unseen`.
    expect(hook.result.current.unseen).toBe("reply");
  });
  it("an approval with no reply has attention but nothing unseen", () => {
    const store: TaskStore = createTaskStore();
    store.getState().setConnection("open");
    const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={store}>{children}</TaskOwner>;
    const hook = renderHook(() => useTaskAttentionDetail(false, true), { wrapper });
    act(() => { store.getState().apply({ type: "approval_status", waiting: true } as never); });
    expect(hook.result.current.unseen).toBeNull();
  });
  describe("unseen replies are tracked by message id, apart from attention", () => {
    function detail() {
      const store: TaskStore = createTaskStore();
      store.getState().setConnection("open");
      const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={store}>{children}</TaskOwner>;
      const hook = renderHook(() => useTaskAttentionDetail(false, true), { wrapper });
      const apply = (...events: object[]) => act(() => { for (const event of events) store.getState().apply(event as never); });
      return { hook, apply };
    }
    it("a background failure after an unseen reply keeps the reply unseen", () => {
      const { hook, apply } = detail();
      apply({ type: "turn_started" }, { type: "text", text: "Done." }, { type: "turn_ended", stop_reason: "done" });
      expect(hook.result.current.unseenReplies).toHaveLength(1);
      apply({ type: "agent_stopped", reason: "chela_ended" });
      expect(hook.result.current.unseen).toBe("problem");
      expect(hook.result.current.unseenReplies).toHaveLength(1);
    });
    it("a kept streamed preview is incomplete and not an unseen reply", () => {
      const { hook, apply } = detail();
      apply({ type: "turn_started" }, { type: "text_delta", text: "partial" }, { type: "turn_ended", stop_reason: "done" });
      expect(hook.result.current.unseen).toBe("problem");
      expect(hook.result.current.unseenReplies).toHaveLength(0);
    });
    it("two replies are two ids, and becoming visible clears them", () => {
      const store: TaskStore = createTaskStore();
      store.getState().setConnection("open");
      const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={store}>{children}</TaskOwner>;
      const hook = renderHook((props: { visible: boolean }) => useTaskAttentionDetail(props.visible, true), { wrapper, initialProps: { visible: false } });
      const apply = (...events: object[]) => act(() => { for (const event of events) store.getState().apply(event as never); });
      apply({ type: "turn_started" }, { type: "text", text: "One." }, { type: "turn_ended", stop_reason: "done" });
      apply({ type: "turn_started" }, { type: "text", text: "Two." }, { type: "turn_ended", stop_reason: "done" });
      expect(hook.result.current.unseenReplies).toHaveLength(2);
      hook.rerender({ visible: true });
      expect(hook.result.current.unseenReplies).toHaveLength(0);
    });
  });
});
