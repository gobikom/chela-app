import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { TurnStatus } from "./Thinking";
import type { TurnStatusView } from "./turn-status";

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

const working: TurnStatusView = { kind: "step", label: "Running a command…", category: "step:command" };
const waiting: TurnStatusView = { kind: "waiting", label: "Waiting for your OK", category: "waiting" };

describe("TurnStatus (#481)", () => {
  it("shows the label and ticking seconds; the seconds are hidden from screen readers", () => {
    const { container } = render(<TurnStatus since={Date.now()} status={working} />);
    const line = container.querySelector("[data-turn-status]")!;
    expect(line).toHaveTextContent("Running a command… 0s");
    act(() => { vi.advanceTimersByTime(3000); });
    expect(line).toHaveTextContent("Running a command… 3s");
    expect(line.querySelector("[aria-hidden=true]")).toHaveTextContent("3s");
  });
  it("is text only: no mark inside, and no live region of its own", () => {
    const { container } = render(<TurnStatus since={Date.now()} status={working} />);
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("[data-chela-mark]")).toBeNull();
    expect(container.querySelector("[role]")).toBeNull();
  });
  it("shimmers while working", () => {
    const { container } = render(<TurnStatus since={Date.now()} status={working} />);
    expect(container.querySelector(".chela-shimmer")).toHaveTextContent("Running a command…");
  });
  it("waiting: accent text, no shimmer and no seconds", () => {
    const { container } = render(<TurnStatus since={Date.now()} status={waiting} />);
    expect(container.querySelector(".chela-shimmer")).toBeNull();
    expect(container.querySelector("[data-turn-status=waiting] span")).toHaveClass("text-accent-t");
    expect(container.querySelector("[data-turn-status]")).toHaveTextContent(/^Waiting for your OK$/);
  });
});
