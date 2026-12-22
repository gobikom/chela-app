import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChelaMark } from "../ui/ChelaMark";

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
 * K1: a running turn with no text yet shows `Thinking… Ns` (a pulsing mark and a shimmering label), so silence never looks like a hang.
 * Only the label is a live region: the ticking seconds are visual, so a screen reader hears it once, not every second.
 * The pulse and the shimmer exist only without reduced motion (index.css); the words carry the state either way.
 */
export function Thinking({ since, now: given }: { since: number; now?: number }) {
  const { t } = useTranslation();
  const own = useSecondClock(given === undefined);
  const seconds = Math.max(0, Math.floor(((given ?? own) - since) / 1000));
  return (
    <p className="flex items-center gap-2 text-sm text-text2">
      <span className="chela-pulse inline-flex"><ChelaMark size={16} /></span>
      <span>
        <span role="status" className="chela-shimmer">{t("chat.thinking_label")}</span>{" "}
        <span aria-hidden="true" className="text-muted">{t("chat.thinking_seconds", { seconds })}</span>
      </span>
    </p>
  );
}
