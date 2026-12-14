import { useState } from "react";
import { useTranslation } from "react-i18next";

/**
 * The first message of a task Home started that no receipt will ever confirm. Two honest variants:
 * - not written (the socket never took it): "Message not sent";
 * - written, but the task closed, failed or vanished before the receipt: "chela may not have received this message"
 *   (it may already have run; never claimed as "not sent").
 * The held text is read-only; nothing is merged into any message box. "Put in message box" fills it only when empty.
 */
export function NotSentCard({ text, written, boxEmpty, onPut, onDismiss, id }: {
  text: string; written: boolean; boxEmpty: boolean; onPut: () => void; onDismiss: () => void; id: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const reasonId = `${id}-reason`;
  const cautionId = `${id}-caution`;
  const BUTTON = "min-h-[32px] rounded-lg border border-control bg-ctl px-3 text-[13px] font-semibold text-fg hover:bg-ctl-h focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:opacity-60";
  const describedBy = [!boxEmpty && reasonId, written && cautionId].filter(Boolean).join(" ") || undefined;
  return (
    <section data-not-sent={written ? "maybe" : "not-sent"} aria-labelledby={`${id}-title`} className="mx-3 mb-2 flex flex-col gap-2 rounded-xl border border-warn/[var(--signal-border-opacity)] bg-warn/[.08] px-3.5 py-3 text-start">
      <div className="flex items-start justify-between gap-2">
        <h2 id={`${id}-title`} className="text-sm font-semibold text-warn"><span role="alert">{t(written ? "notsent.maybe_title" : "notsent.title")}</span></h2>
        <button type="button" aria-label={t("notsent.dismiss_label")} title={t("notsent.dismiss")} onClick={onDismiss} data-dismiss
          className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-muted hover:bg-ctl-h hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent">
          <span aria-hidden="true">×</span>
        </button>
      </div>
      <p className="text-[13px] text-muted">{t(written ? "notsent.maybe_body" : "notsent.body")}</p>
      <p data-held-text className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-card px-3 py-2 text-[13px] text-fg">{text}</p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={BUTTON} onClick={() => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => setCopied(false)); }}>
          {t("notsent.copy")}
        </button>
        <button type="button" className={BUTTON} aria-disabled={!boxEmpty || undefined} aria-describedby={describedBy}
          onClick={() => { if (boxEmpty) onPut(); }}>
          {t("notsent.put")}
        </button>
        {!boxEmpty && <span id={reasonId} className="text-xs text-muted">{t("notsent.put_reason")}</span>}
        {written && <span id={cautionId} className="text-xs text-muted">{t("notsent.maybe_caution")}</span>}
        <span role="status" className="sr-only">{copied ? t("notsent.copied") : ""}</span>
      </div>
    </section>
  );
}
