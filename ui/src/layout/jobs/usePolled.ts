import { useCallback, useEffect, useRef, useState } from "react";
import { failed, type Failed, type Problem } from "../../bridge/job-lists";

/** How often a list that is being worked on is read again. */
export const POLL_MS = 2000;

/**
 * Reads from the host, and again every `POLL_MS` while `again` says the value can still change and the window is visible.
 * One read at a time. A read that fails keeps the last good value, sets `problem` and, if that value was still moving, tries again.
 */
export function usePolled<T>(load: () => Promise<T | Failed>, again: (value: T) => boolean) {
  const [state, setState] = useState<{ value: T | null; problem: Problem | null; read: number }>({ value: null, problem: null, read: 0 });
  const latest = useRef({ load, again });
  latest.current = { load, again };
  const run = useRef<() => void>(() => {});
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let asked = false;
    let good: T | null = null;
    const moving = () => good !== null && latest.current.again(good);
    const read = async () => {
      if (reading) { asked = true; return; }
      reading = true;
      clearTimeout(timer);
      const reply = await latest.current.load();
      reading = false;
      if (!alive) return;
      if (asked) { asked = false; void read(); return; }
      if (failed(reply)) setState((now) => ({ value: good, problem: reply.problem, read: now.read + 1 }));
      else { good = reply; setState((now) => ({ value: reply, problem: null, read: now.read + 1 })); }
      if (moving() && document.visibilityState !== "hidden") timer = setTimeout(() => void read(), POLL_MS);
    };
    run.current = () => void read();
    const seen = () => { if (document.visibilityState !== "hidden" && moving()) void read(); };
    document.addEventListener("visibilitychange", seen);
    void read();
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", seen);
    };
  }, []);
  /** Read now (after an action). */
  const reload = useCallback(() => run.current(), []);
  return { ...state, reload };
}
