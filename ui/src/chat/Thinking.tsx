import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TurnStatusView } from "./turn-status";

/** A one-second clock for the visible seconds of a running turn. Passing `now` instead (a parent that already ticks) adds no second timer. */
export function useSecondClock(active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * The status line of a running turn (#481): text only. The author line's mark is the one chela mark (it pinches while chela works);
 * this line says what chela is doing, in words ("Running a command…", "Waiting for your OK"), shimmering while it works and plain while it waits.
 * It is not a live region: Chat's one polite progress region speaks category changes, throttled, so a screen reader is not read to every second.
 * The ticking seconds are visual only. Under reduced motion the shimmer is plain text (index.css); the words carry the state either way.
 */
export function TurnStatus({ since, now: given, status }: { since: number; now?: number; status: TurnStatusView }) {
  const { t } = useTranslation();
  const own = useSecondClock(given === undefined);
  const seconds = Math.max(0, Math.floor(((given ?? own) - since) / 1000));
  const waiting = status.kind === "waiting";
  return (
    <p data-turn-status={status.kind} className="flex items-baseline gap-1.5 text-sm text-text2">
      <span className={waiting ? "font-medium text-accent-t" : "chela-shimmer"}>{status.label}</span>
      {!waiting && <span aria-hidden="true" className="text-muted">{" "}{t("chat.thinking_seconds", { seconds })}</span>}
    </p>
  );
}
