import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { checkName, hideable, orderTasks, TaskLabelsProvider, useTaskLabels } from "./task-labels";
import type { TabState } from "./TaskStatus";
import type { TaskId } from "../bridge/management";

const one = "0000000000000001" as TaskId;

it("trims, normalizes and counts Thai graphemes rather than code units", () => {
  expect(checkName("  Cafe\u0301  ")).toEqual({ ok: true, name: "Café" });
  expect(checkName("  ")).toEqual({ ok: true, name: null });
  const thai = "ก่".repeat(60);
  expect(checkName(thai)).toEqual({ ok: true, name: thai });
  expect(checkName(`${thai}ก่`)).toEqual({ ok: false, reason: "too_long" });
});

it.each(["\u202e", "\u2066", "\u2067", "\u2068", "\u2069", "\u200b", "\u2028", "\u{e0041}", "\u3164", "\u00a0"])("refuses unsafe name marks (%j)", (mark) => {
  expect(checkName(`Name${mark}`)).toEqual({ ok: false, reason: "unsafe" });
});

it("sorts pins stably without changing the creation list", () => {
  const tasks = [1, 2, 3, 4].map((n) => ({ task: `000000000000000${n}` as TaskId }));
  const pinned = { name: null, pinned: true, hidden: false };
  const labels = Object.fromEntries(tasks.filter((_, index) => index % 2 === 1).map(({ task }) => [task, pinned]));
  expect(orderTasks(tasks, labels).map((task) => tasks.indexOf(task) + 1)).toEqual([2, 4, 1, 3]);
});

it("keeps labels only while open, reveals a task needing approval, and never logs names", () => {
  let ids = [one];
  let state: TabState = "done";
  const spies = (["log", "error", "warn", "info", "debug"] as const).map((key) => vi.spyOn(console, key));
  try {
    const { result, rerender } = renderHook(useTaskLabels, { wrapper: ({ children }) =>
      <TaskLabelsProvider ids={ids} reports={{ [one]: { state } }}>{children}</TaskLabelsProvider>,
    });
    act(() => result.current.update(one, { name: "Invoices", hidden: true }));
    expect(result.current.labels[one]).toEqual({ name: "Invoices", hidden: true, pinned: false });
    state = "need";
    rerender();
    act(() => result.current.update(one, { hidden: true }));
    expect(result.current.labels[one]?.hidden).toBe(false);
    state = "done";
    rerender();
    expect(result.current.labels[one]?.hidden).toBe(false);
    ids = [];
    rerender();
    act(() => result.current.update(one, { name: "Invoices" }));
    ids = [one];
    rerender();
    expect(result.current.labels[one]).toBeUndefined();
    expect(hideable("blocked")).toBe(true);
    for (const spy of spies) expect(spy.mock.calls.flat().join(" ")).not.toContain("Invoices");
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});
