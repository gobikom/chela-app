import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

/** K1: a running turn with no text yet shows `thinking… Ns`, so silence never looks like a hang.
 *  Only the label is a live region: the ticking seconds are visual, so a screen reader hears it once, not every second. */
export function Thinking({ since }: { since: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <p className="text-sm text-muted">
      <span role="status">{t("chat.thinking_label")}</span>{" "}
      <span aria-hidden="true">{t("chat.thinking_seconds", { seconds })}</span>
    </p>
  );
}
