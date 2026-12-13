import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "../ui/icons";

export const COPY_FEEDBACK_MS = 2000;
export type CopyResult = "copied" | "failed";

export function CopyButton({ label, getText, beginCopy, icon }: {
  label: string;
  getText: () => string;
  beginCopy: () => (result: CopyResult) => void;
  icon?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const attempt = useRef(0);
  useEffect(() => () => {
    attempt.current++;
    clearTimeout(timer.current);
  }, []);

  async function copy() {
    const current = ++attempt.current;
    const onResult = beginCopy();
    let result: CopyResult;
    try {
      await navigator.clipboard.writeText(getText());
      result = "copied";
    } catch {
      result = "failed";
    }
    if (current !== attempt.current) return;
    clearTimeout(timer.current);
    setCopied(result === "copied");
    onResult(result);
    if (result === "copied") timer.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
  }

  return (
    <button type="button" aria-label={copied ? t("copy.copied") : label} onClick={() => void copy()}
      className={icon ? "inline-flex shrink-0 items-center gap-1.5 rounded-[6px] border border-line bg-ctl px-2 py-1 text-xs font-semibold text-fg hover:bg-card"
        : "rounded-md border border-control bg-raised px-2 py-1 text-xs font-semibold text-fg motion-safe:transition-colors hover:bg-panel focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"}>
      {icon && <Icon name="copy" size={14} />}
      {copied ? t("copy.copied") : label}
    </button>
  );
}
