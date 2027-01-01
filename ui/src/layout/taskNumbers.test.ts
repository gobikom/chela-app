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

  it("keeps a number the task already had", () => {
    const { result, rerender } = renderHook(({ tasks }) => useTaskNumbers(tasks, { a: 7 }), { initialProps: { tasks: list("a") } });
    expect(result.current(id("a"))).toBe(7);
    rerender({ tasks: list("a", "b") });
    expect([result.current(id("a")), result.current(id("b"))]).toEqual([7, 8]);
  });

  it("does not give two open tasks one number when a kept number is already in use", () => {
    const { result, rerender } = renderHook(({ tasks }) => useTaskNumbers(tasks, { c: 2 }), { initialProps: { tasks: list("a", "b") } });
    rerender({ tasks: list("a", "b", "c") });
    expect(["a", "b", "c"].map((task) => result.current(id(task)))).toEqual([1, 2, 3]);
  });

  it("answers 0 for a task it has never seen", () => {
    const { result } = renderHook(() => useTaskNumbers(list("a")));
    expect(result.current(id("zzz"))).toBe(0);
  });
});
