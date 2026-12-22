import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";

export const COPY_FEEDBACK_MS = 2000;
export type CopyResult = "copied" | "failed";

/** Copy `getText()` to the clipboard and say how it went (`beginCopy` is the chat's one toast). `copied` is true for a moment after a success. */
export function useCopy(getText: () => string, beginCopy: () => (result: CopyResult) => void) {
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
  return { copied, copy: () => void copy() };
}

export function CopyButton({ label, getText, beginCopy, icon }: {
  label: string;
  getText: () => string;
  beginCopy: () => (result: CopyResult) => void;
  icon?: boolean;
}) {
  const { t } = useTranslation();
  const { copied, copy } = useCopy(getText, beginCopy);
  return (
    <Button variant="secondary" size="sm" aria-label={copied ? t("copy.copied") : label} onClick={copy}
      className={icon ? "shrink-0 gap-1.5" : undefined}>
      {icon && <Icon name="copy" size={14} />}
      {copied ? t("copy.copied") : label}
    </Button>
  );
}
