import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

/** K1: a running turn with no text yet shows `thinking… Ns`, so silence never looks like a hang. */
export function Thinking({ since }: { since: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <p role="status" className="text-sm text-muted">
      {t("chat.thinking", { seconds })}
    </p>
  );
}
