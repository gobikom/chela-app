import { useState } from "react";
import { useTranslation } from "react-i18next";

/**
 * "Message not sent": the first message of a task Home started that the bridge definitely did not take (the task failed,
 * is closing or is gone before the receipt, or the socket was lost before the write). The held text is shown read-only;
 * nothing is merged into any message box. "Put in message box" fills the box only when it is empty.
 */
export function NotSentCard({ text, boxEmpty, onPut, id }: { text: string; boxEmpty: boolean; onPut: () => void; id: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const reasonId = `${id}-reason`;
  const BUTTON = "min-h-[32px] rounded-lg border border-control bg-ctl px-3 text-[13px] font-semibold text-fg hover:bg-ctl-h focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:opacity-60";
  return (
    <section data-not-sent aria-labelledby={`${id}-title`} className="mx-3 mb-2 flex flex-col gap-2 rounded-xl border border-warn/40 bg-warn/[.08] px-3.5 py-3 text-start">
      <h2 id={`${id}-title`} role="alert" className="text-sm font-semibold text-warn">{t("notsent.title")}</h2>
      <p className="text-[13px] text-muted">{t("notsent.body")}</p>
      <p data-held-text className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-card px-3 py-2 text-[13px] text-fg">{text}</p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={BUTTON} onClick={() => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => setCopied(false)); }}>
          {t("notsent.copy")}
        </button>
        <button type="button" className={BUTTON} aria-disabled={!boxEmpty || undefined} aria-describedby={boxEmpty ? undefined : reasonId}
          onClick={() => { if (boxEmpty) onPut(); }}>
          {t("notsent.put")}
        </button>
        {!boxEmpty && <span id={reasonId} className="text-xs text-muted">{t("notsent.put_reason")}</span>}
        <span role="status" className="sr-only">{copied ? t("notsent.copied") : ""}</span>
      </div>
    </section>
  );
}
