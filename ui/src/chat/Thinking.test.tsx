import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { Thinking } from "./Thinking";

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

describe("Thinking", () => {
  it("T1: the visible seconds tick but the live region's text never changes", () => {
    render(<Thinking since={Date.now()} />);
    const status = screen.getByRole("status");
    const before = status.textContent;
    expect(status.closest("p")).toHaveTextContent("Thinking… 0s");
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(status.textContent).toBe(before);
    expect(status.closest("p")).toHaveTextContent("Thinking… 3s");
  });
  it("T2: the mark pinches, sits outside the live region, and the old pulse wrapper is gone", () => {
    const { container } = render(<Thinking since={Date.now()} />);
    expect(container.querySelector("svg.chela-pinch .chela-pinch-finger")).not.toBeNull();
    expect(container.querySelector(".chela-pulse")).toBeNull();
    expect(screen.getByRole("status").contains(container.querySelector("svg"))).toBe(false);
  });
});
