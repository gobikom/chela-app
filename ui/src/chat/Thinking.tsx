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
 * K1: a running turn with no text yet shows `Thinking… Ns` (a pinching claw and a shimmering label), so silence never looks like a hang.
 * Only the label is a live region: the ticking seconds are visual, so a screen reader hears it once, not every second.
 * The pinch (the finger only) and the shimmer exist only without reduced motion; under it the claw is still and only breathes, the label is plain (index.css). The words carry the state either way.
 * 20px so the pinch is visible; `-my-0.5` keeps the mark from making the row taller than its text at any text size.
 */
export function Thinking({ since, now: given }: { since: number; now?: number }) {
  const { t } = useTranslation();
  const own = useSecondClock(given === undefined);
  const seconds = Math.max(0, Math.floor(((given ?? own) - since) / 1000));
  return (
    <p className="flex items-center gap-2 text-sm text-text2">
      <ChelaMark size={20} pinch className="-my-0.5" />
      <span>
        <span role="status" className="chela-shimmer">{t("chat.thinking_label")}</span>{" "}
        <span aria-hidden="true" className="text-muted">{t("chat.thinking_seconds", { seconds })}</span>
      </span>
    </p>
  );
}
