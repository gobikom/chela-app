import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { StatusIcon, tabState, type TabState } from "./TaskStatus";

const base = { phase: "ready" as const, stopped: false, attention: null, running: false, lastEnd: null };

describe("tabState after an approval (B3)", () => {
  it("an open ask is 'need' while chela waits, even mid-turn", () => {
    expect(tabState({ ...base, running: true, attention: "approval" })).toBe("need");
  });

  it("the user's own Stop is 'stopped' (■), never 'done'", () => {
    expect(tabState({ ...base, lastEnd: "interrupted", stoppedByYou: true })).toBe("stopped");
  });

  it("an interrupted turn the user did not stop stays 'blocked'", () => {
    expect(tabState({ ...base, lastEnd: "interrupted" })).toBe("blocked");
    expect(tabState({ ...base, lastEnd: "interrupted", attention: "problem" })).toBe("blocked");
  });

  it("a Deny followed by a clean end is 'denied' (✕), never 'done' (✓)", () => {
    expect(tabState({ ...base, lastEnd: "clean", denied: true })).toBe("denied");
    expect(tabState({ ...base, lastEnd: "clean" })).toBe("done");
  });

  it("a failure still outranks a Deny or a Stop, and a running turn outranks both", () => {
    expect(tabState({ ...base, lastEnd: "failed", denied: true })).toBe("blocked");
    expect(tabState({ ...base, lastEnd: "failed", stoppedByYou: true })).toBe("blocked");
    expect(tabState({ ...base, running: true, denied: true })).toBe("run");
  });

  it("a dead agent or a non-ready phase outranks everything", () => {
    expect(tabState({ ...base, stopped: true, lastEnd: "interrupted", stoppedByYou: true })).toBe("blocked");
    expect(tabState({ ...base, phase: "closing", denied: true, lastEnd: "clean" })).toBe("closing");
  });
});

describe("StatusIcon: the glyph alone, no tile (#481)", () => {
  const STATES: TabState[] = ["need", "run", "done", "stopped", "denied", "blocked", "ready", "starting", "closing"];
  it.each(STATES)("%s has a text tone and no background or radius", (state) => {
    const { container } = render(<StatusIcon state={state} />);
    const icon = container.querySelector("[data-state]")!;
    expect(icon.className).toMatch(/\btext-(warn|accent-t|ok|text2|bad)\b/);
    expect(icon.className).not.toMatch(/(^|\s)(bg-|rounded)/);
  });
  it("blocked draws the 14px alert glyph", () => {
    const { container } = render(<StatusIcon state="blocked" />);
    expect(container.querySelector("svg")).toHaveAttribute("width", "14");
  });
});
