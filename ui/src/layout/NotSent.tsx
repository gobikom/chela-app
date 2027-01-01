import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AttachedFile } from "../bridge/attach";
import { composeWithFiles } from "../chat/files-prompt";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Notice } from "../ui/Notice";
import { SentFiles } from "./AttachFiles";

/**
 * The first message of a task Home started that no receipt will ever confirm. Two honest variants:
 * - not written (the socket never took it): "Message not sent";
 * - written, but the task closed, failed or vanished before the receipt: "chela may not have received this message"
 *   (it may already have run; never claimed as "not sent").
 * The held text is read-only; nothing is merged into any message box. "Put in message box" fills it only when empty.
 */
export function NotSentCard({ text, files = [], written, boxEmpty, boxElsewhere = false, filesOnly = false, onPut, onDismiss, id, body, readdFiles = false }: {
  /** `text` is what was typed; `files` are the added files the message carried. Copy takes both, as sent. */
  text: string; files?: readonly AttachedFile[]; written: boolean; boxEmpty: boolean; /** The message box meant is on New task, not on this screen. */ boxElsewhere?: boolean; /** It has no words: only files are in the way. */ filesOnly?: boolean; onPut: () => void; onDismiss: () => void; id: string; /** Why, when it is not what the two variants say. */ body?: string;
  /** The file names remain visible, but the original files cannot be put back in the box. */
  readdFiles?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const reasonId = `${id}-reason`;
  const cautionId = `${id}-caution`;
  const canPut = !readdFiles || text.trim() !== "";
  const describedBy = [!boxEmpty && reasonId, written && cautionId].filter(Boolean).join(" ") || undefined;
  return (
    <Notice as="section" tone="warn" data-not-sent={written ? "maybe" : "not-sent"} aria-labelledby={`${id}-title`} className="mx-3 mb-2"
      title={<div className="flex items-start justify-between gap-2">
        <h2 id={`${id}-title`} className="text-sm font-semibold"><span role="alert">{t(written ? "notsent.maybe_title" : "notsent.title")}</span></h2>
        <IconButton aria-label={t("notsent.dismiss_label")} title={t("notsent.dismiss")} onClick={onDismiss} data-dismiss>
          <span aria-hidden="true">×</span>
        </IconButton>
      </div>}>
      <div className="flex flex-col gap-2">
        <p className="text-13 text-muted">{body ?? t(written ? "notsent.maybe_body" : "notsent.body")}</p>
        {readdFiles && <p className="text-13 text-muted">{t("notsent.files_readd")}</p>}
        {files.length > 0 && <SentFiles files={files} label={t("attach.held_list")} />}
        {(!readdFiles || text !== "") && <p data-held-text className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-card px-3 py-2 text-13 text-fg">{text}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => { void navigator.clipboard?.writeText(composeWithFiles(text, files)).then(() => setCopied(true), () => setCopied(false)); }}>
            {t("notsent.copy")}
          </Button>
          {canPut && <Button variant="secondary" size="sm" aria-disabled={!boxEmpty || undefined} aria-describedby={describedBy}
            onClick={() => { if (boxEmpty) onPut(); }}>
            {t("notsent.put")}
          </Button>}
          {canPut && !boxEmpty && <span id={reasonId} className="text-xs text-muted">{t(boxElsewhere ? "notsent.put_reason_new_task" : filesOnly ? "notsent.put_reason_files" : "notsent.put_reason")}</span>}
          {written && <span id={cautionId} className="text-xs text-muted">{t("notsent.maybe_caution")}</span>}
          <span role="status" className="sr-only">{copied ? t("notsent.copied") : ""}</span>
        </div>
      </div>
    </Notice>
  );
}
