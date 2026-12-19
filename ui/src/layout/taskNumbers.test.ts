import { StrictMode } from "react";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { TaskId } from "../bridge/management";
import { useTaskNumbers } from "./taskNumbers";

const id = (value: string) => value as TaskId;
const list = (...ids: string[]) => ids.map((task) => ({ task: id(task) }));

describe("useTaskNumbers", () => {
  it("numbers tasks in list order and keeps a number after an earlier task closes", () => {
    const { result, rerender } = renderHook(({ tasks }) => useTaskNumbers(tasks), { initialProps: { tasks: list("a", "b") } });
    expect([result.current(id("a")), result.current(id("b"))]).toEqual([1, 2]);
    rerender({ tasks: list("b") });
    expect(result.current(id("b"))).toBe(2);
  });

  it("never reuses a number, even when the newest task closed", () => {
    const { result, rerender } = renderHook(({ tasks }) => useTaskNumbers(tasks), { initialProps: { tasks: list("a", "b") } });
    rerender({ tasks: list("b") });
    rerender({ tasks: list("b", "c") });
    expect(result.current(id("c"))).toBe(3);
    rerender({ tasks: list("b") });
    rerender({ tasks: list("b", "d") });
    expect(result.current(id("d"))).toBe(4);
  });

  it("does not change on a rerender with the same list, nor under StrictMode", () => {
    const { result, rerender } = renderHook(({ tasks }) => useTaskNumbers(tasks), { initialProps: { tasks: list("a", "b") }, wrapper: StrictMode });
    expect([result.current(id("a")), result.current(id("b"))]).toEqual([1, 2]);
    rerender({ tasks: list("a", "b") });
    expect([result.current(id("a")), result.current(id("b"))]).toEqual([1, 2]);
  });

  it("answers 0 for a task it has never seen", () => {
    const { result } = renderHook(() => useTaskNumbers(list("a")));
    expect(result.current(id("zzz"))).toBe(0);
  });
});
