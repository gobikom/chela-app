import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { nextShown, usePacedText, type Schedule } from "./usePacedText";

/** A scheduler the test drives by hand: one `frame()` runs the one callback waiting. */
function manual() {
  let waiting: (() => void) | null = null;
  const schedule: Schedule = (cb) => {
    waiting = cb;
    return () => { if (waiting === cb) waiting = null; };
  };
  return { schedule, pending: () => waiting !== null, frame: () => { const cb = waiting; waiting = null; act(() => cb?.()); } };
}

describe("usePacedText", () => {
  it("shows everything at once when the tab is hidden (no frame fires there)", () => {
    const { schedule } = manual();
    const { result } = renderHook(() => usePacedText("a reply that is still arriving", { schedule }));
    expect(result.current).toBe("");
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    expect(result.current).toBe("a reply that is still arriving");
  });

  it("T-U8: the revealed text is a prefix of what was received at every frame, and catches up", () => {
    const { schedule, frame, pending } = manual();
    const text = "Hello there, this is a streamed reply from chela.";
    const { result } = renderHook(() => usePacedText(text, { schedule }));
    expect(result.current).toBe("");
    let guard = 0;
    while (pending() && guard++ < 200) {
      frame();
      expect(text.startsWith(result.current)).toBe(true);
    }
    expect(result.current).toBe(text);
    expect(pending()).toBe(false);
  });

  it("never runs ahead when chela is slower than the pace", () => {
    const { schedule, frame } = manual();
    const { result, rerender } = renderHook(({ text }) => usePacedText(text, { schedule }), { initialProps: { text: "ab" } });
    frame(); frame(); frame();
    expect(result.current).toBe("ab");
    rerender({ text: "ab cd" });
    expect("ab cd".startsWith(result.current)).toBe(true);
    frame();
    expect(result.current.length).toBeLessThanOrEqual(5);
  });

  it("starts over when the preview is replaced, not extended", () => {
    const { schedule, frame, pending } = manual();
    const { result, rerender } = renderHook(({ text }) => usePacedText(text, { schedule }), { initialProps: { text: "first draft of the reply" } });
    while (pending()) frame();
    expect(result.current).toBe("first draft of the reply");
    rerender({ text: "" });
    expect(result.current).toBe("");
    rerender({ text: "a different reply that is longer than before!!" });
    expect(result.current).toBe("");
    frame();
    expect("a different reply that is longer than before!!".startsWith(result.current)).toBe(true);
    expect(result.current.length).toBeGreaterThan(0);
  });

  it("reduced motion shows whole lines only and schedules nothing", () => {
    const { schedule, pending } = manual();
    const { result, rerender } = renderHook(({ text }) => usePacedText(text, { schedule, reduced: true }), { initialProps: { text: "one\ntw" } });
    expect(result.current).toBe("one\n");
    rerender({ text: "one\ntwo\nthr" });
    expect(result.current).toBe("one\ntwo\n");
    expect(pending()).toBe(false);
  });

  it("a hidden tab shows everything at the next frame", () => {
    expect(nextShown("one two three four five six seven", 3, true)).toBe(33);
  });

  it("snaps to a word end and never splits a surrogate pair", () => {
    expect(nextShown("abcdef ghi", 0)).toBe(7);
    const text = "x😀y".repeat(3);
    for (let shown = 0; shown < text.length;) {
      const next = nextShown(text, shown);
      expect(next).toBeGreaterThan(shown);
      const code = text.charCodeAt(next - 1);
      expect(code >= 0xd800 && code <= 0xdbff && next < text.length).toBe(false);
      shown = next;
    }
    expect(nextShown("", 0)).toBe(0);
  });
});
