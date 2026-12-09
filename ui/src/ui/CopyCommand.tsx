import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

const COPIED_MS = 2000;

/** A constant command and a Copy button. Never pass text from chela or the user. */
export function CopyCommand({ command }: { command: string }) {
  const { t } = useTranslation();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copied = state === "copied";
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy(code: HTMLElement | null) {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(command);
    } catch {
      setState("failed");
      // No clipboard access: select the command so Cmd+C works.
      const selection = window.getSelection();
      if (code && selection) {
        const range = document.createRange();
        range.selectNodeContents(code);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return;
    }
    setState("copied");
    timer.current = setTimeout(() => setState("idle"), COPIED_MS);
  }
  const id = useId();
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <code id={id} className="rounded-md border border-line bg-bg px-2 py-1 font-mono text-xs text-fg">{command}</code>
      <button
        type="button"
        aria-describedby={id}
        onClick={(event) => void copy(event.currentTarget.parentElement?.querySelector("code") ?? null)}
        className="rounded-md border border-control bg-raised px-2 py-1 text-xs font-semibold text-fg motion-safe:transition-colors hover:bg-panel focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        {t(copied ? "ai.copied" : "ai.copy")}
      </button>
      <span className={state === "failed" ? "w-full text-xs text-warn" : "sr-only"} aria-live="polite">
        {state === "copied" ? t("ai.copied") : state === "failed" ? t("ai.copy_failed") : ""}
      </span>
    </span>
  );
}
