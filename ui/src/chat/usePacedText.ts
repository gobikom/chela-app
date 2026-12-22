import { useEffect, useState } from "react";

/** Runs `cb` on the next frame and returns its canceller. Injected in tests, so they drive frames by hand. */
export type Schedule = (cb: () => void) => () => void;
const frame: Schedule = (cb) => {
  const id = requestAnimationFrame(cb);
  return () => cancelAnimationFrame(id);
};

/** A word boundary within this many characters ahead is taken, so the reveal does not stop mid-word. */
const SNAP = 12;
/** The backlog is caught up in about this many frames, so a steady stream reads at a steady pace. */
const CATCH_UP_FRAMES = 8;

/** The next count of characters to show: never past `text.length`, never in the middle of a surrogate pair. */
export function nextShown(text: string, shown: number, hidden = false): number {
  const len = text.length;
  if (hidden || shown >= len) return len;
  let next = Math.min(len, shown + Math.max(1, Math.ceil((len - shown) / CATCH_UP_FRAMES)));
  const gap = text.slice(next, next + SNAP).search(/\s/);
  if (gap >= 0) next = Math.min(len, next + gap + 1);
  const code = text.charCodeAt(next - 1);
  return code >= 0xd800 && code <= 0xdbff && next < len ? next + 1 : next;
}

/**
 * Reveals `received` (the preview chela has sent so far) at a steady pace. It never runs ahead of what chela sent
 * (the result is always a prefix of `received`), restarts when the preview is replaced rather than extended, and shows
 * everything at once while the tab is hidden. With reduced motion nothing animates: whole lines appear as they arrive.
 */
export function usePacedText(received: string, { reduced = false, schedule = frame }: { reduced?: boolean; schedule?: Schedule } = {}): string {
  const [shown, setShown] = useState(0);
  const [head, setHead] = useState("");
  // Replaced, not extended (a reset, or a new reply): start over. Adjusted during render, so no frame shows the old count.
  if (shown > 0 && received.slice(0, shown) !== head) {
    setShown(0);
    setHead("");
  }
  useEffect(() => {
    if (reduced || shown >= received.length) return;
    return schedule(() => {
      const next = nextShown(received, shown, typeof document !== "undefined" && document.hidden);
      setShown(next);
      setHead(received.slice(0, next));
    });
  }, [received, shown, reduced, schedule]);
  // rAF does not fire in a hidden tab, so catch up in one step when the tab hides.
  useEffect(() => {
    if (reduced || typeof document === "undefined") return;
    const onHide = () => { if (document.hidden) { setShown(received.length); setHead(received); } };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [received, reduced]);
  if (reduced) return received.slice(0, received.lastIndexOf("\n") + 1);
  return received.slice(0, shown);
}
