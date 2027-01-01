import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyKinds, resetNotificationClicks, taskForNotification, useAttentionNotify } from "./attention-notify";
import type { TaskId } from "./management";
import { TaskOwner } from "./owner";
import { createTaskStore, type TaskStore } from "./store";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
const base = { stopped: null, lastEnd: null, connection: "open", approvalStatus: null, running: false, pendingApprovals: [] } as const;

let focused = false;
let invoke: ReturnType<typeof vi.fn>;
beforeEach(() => {
  focused = false;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  invoke = vi.fn().mockResolvedValue(5);
  w.__TAURI_INTERNALS__ = { invoke };
});
afterEach(() => {
  vi.restoreAllMocks();
  delete w.__TAURI_INTERNALS__;
  resetNotificationClicks();
});

function setup(options: { enabled?: boolean; number?: number; interactive?: boolean; lang?: "en" | "th" } = {}) {
  const store: TaskStore = createTaskStore();
  store.getState().setConnection("open");
  const wrapper = ({ children }: { children: ReactNode }) => createElement(TaskOwner, { store, children });
  const props = { enabled: true, number: 1, taskId: "t-1" as TaskId, interactive: true, lang: "en" as const, ...options };
  const hook = renderHook((p: typeof props) => useAttentionNotify(p), { wrapper, initialProps: props });
  const apply = async (...events: object[]) => {
    await act(async () => { for (const event of events) store.getState().apply(event as never); });
  };
  const endTurn = () => apply({ type: "turn_started" }, { type: "turn_ended", stop_reason: "done" });
  return { store, hook, apply, endTurn, props };
}

describe("notifyKinds", () => {
  it.each([
    ["clean end", { lastEnd: "clean" }, ["reply"]],
    ["failed end", { lastEnd: "failed" }, ["problem"]],
    ["interrupted end", { lastEnd: "interrupted" }, ["problem"]],
    ["agent stopped", { stopped: "exited" }, ["problem"]],
    ["approval starts", { approvalStatus: true }, ["approval"]],
    ["nothing changed", {}, []],
  ] as const)("%s", (_name, patch, kinds) => {
    expect(notifyKinds({ ...base, ...patch } as never, base as never, true)).toEqual(kinds);
  });

  it("a task that is not interactive raises no approval", () => {
    expect(notifyKinds({ ...base, approvalStatus: true } as never, base as never, false)).toEqual([]);
  });

  it("an approval that was already waiting is not a new edge", () => {
    const waiting = { ...base, approvalStatus: true };
    expect(notifyKinds(waiting as never, waiting as never, true)).toEqual([]);
  });
});

describe("useAttentionNotify", () => {
  it("asks for one notification when a turn ends while the window has no focus", async () => {
    const { endTurn } = setup({ number: 2, lang: "th" });
    await endTurn();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("notify_attention", { kind: "reply", number: 2, lang: "th" });
    // The id that came back maps a click to this task.
    expect(taskForNotification(5)).toBe("t-1");
  });

  it("sends only the kind, task number and language, even when the task has private content", async () => {
    const { store, apply } = setup({ number: 2 });
    await apply({ type: "task_info", folder: "/private/folder", sandbox: "workspace-write", model: null, provider: "chatgpt" });
    await act(async () => { store.getState().addUser("Private prompt that could become a task title", "queued"); });
    await apply({ type: "turn_started" }, { type: "text", text: "Private reply" }, { type: "turn_ended", stop_reason: "done" });
    expect(invoke.mock.calls).toEqual([["notify_attention", { kind: "reply", number: 2, lang: "en" }]]);
  });

  it("asks even when the page still believes it has focus: the desktop decides (#465)", async () => {
    focused = true; // WKWebView keeps document.hasFocus() true after the window is hidden with Cmd+H
    const { endTurn } = setup();
    await endTurn();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("notify_attention", { kind: "reply", number: 1, lang: "en" });
  });

  it("a notice the desktop declined does not use up the kind", async () => {
    invoke.mockRejectedValue("notify_not_shown");
    const { endTurn } = setup();
    await endTurn();
    await endTurn();
    expect(invoke).toHaveBeenCalledTimes(2);
    invoke.mockResolvedValue(6);
    await endTurn();
    await endTurn();
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("asks for nothing while the toggle is off", async () => {
    const { endTurn } = setup({ enabled: false });
    await endTurn();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("asks for nothing for a tab number the desktop would refuse", async () => {
    const { endTurn } = setup({ number: 100 });
    await endTurn();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("dedupes a kind until the window gets focus again", async () => {
    const { endTurn } = setup();
    await endTurn();
    await endTurn();
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await endTurn();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("a late decline cannot delete a newer entry (focus cleared it, a newer request owns it)", async () => {
    // The desktop declines by rejecting; `notifyAttention` maps that to "not_shown".
    const pending: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    invoke.mockImplementation(() => new Promise((resolve, reject) => { pending.push({ resolve, reject }); }));
    const { endTurn } = setup();
    await endTurn(); // A: asked, answer delayed
    await act(async () => { window.dispatchEvent(new Event("focus")); }); // focus clears the entry
    await endTurn(); // B: asked
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => { pending[1]!.resolve(9); }); // B shown
    await act(async () => { pending[0]!.reject("notify_not_shown"); }); // A's decline arrives late
    await endTurn(); // still deduped by B's entry
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("a decline of the request in flight asks again for a same-kind edge that arrived meanwhile", async () => {
    const answers: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    invoke.mockImplementation(() => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }));
    const { endTurn } = setup();
    await endTurn(); // A in flight
    await endTurn(); // B arrives meanwhile: held, not dropped
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { answers[0]!.reject("notify_not_shown"); });
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => { answers[1]!.resolve(3); });
    await endTurn();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("a held edge is dropped when its task closes: a late decline asks for nothing", async () => {
    const answers: Array<{ reject: (e: unknown) => void }> = [];
    invoke.mockImplementation(() => new Promise((_resolve, reject) => { answers.push({ reject }); }));
    const { hook, endTurn } = setup();
    await endTurn(); // A in flight
    await endTurn(); // B held behind A
    hook.unmount(); // the task is closed (the window is hidden, so the desktop would show a notice)
    await act(async () => { answers[0]!.reject("notify_not_shown"); });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("a different kind is still sent", async () => {
    const { endTurn, apply } = setup();
    await endTurn();
    await apply({ type: "agent_stopped", reason: "chela_ended" });
    expect(invoke.mock.calls.map((call) => (call[1] as { kind: string }).kind)).toEqual(["reply", "problem"]);
  });

  it("an approval rising edge is an approval notification", async () => {
    const { apply } = setup();
    await apply({ type: "approval_status", waiting: true });
    expect(invoke).toHaveBeenCalledWith("notify_attention", { kind: "approval", number: 1, lang: "en" });
  });

  it("a refused or untracked notification maps no click", async () => {
    invoke.mockRejectedValue("notify_not_shown");
    const refused = setup();
    await refused.endTurn();
    invoke.mockResolvedValue(null);
    const untracked = setup();
    await untracked.endTurn();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(taskForNotification(5)).toBeUndefined();
  });

  it("reads the latest toggle without resubscribing", async () => {
    const { hook, endTurn, props } = setup({ enabled: false });
    hook.rerender({ ...props, enabled: true });
    await endTurn();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("stops listening when unmounted", async () => {
    const { hook, endTurn } = setup();
    hook.unmount();
    await endTurn();
    expect(invoke).not.toHaveBeenCalled();
  });
});
