import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { spoofable } from "../bridge/management";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/icons";

/** The full Allow all chip belongs with the message box. */
export function AllowAllChip() {
  const { t } = useTranslation();
  return (
    <Badge tone="caution" data-allow-all>
      <Icon name="alert" size={12} />
      {t("safety.short.allow-all")}
    </Badge>
  );
}

/** A standing warning outside the message box. `described` means the surrounding name already says Allow all. */
export function AllowAllIcon({ described = false }: { described?: boolean }) {
  const { t } = useTranslation();
  const label = t("safety.short.allow-all");
  return (
    <span className="inline-flex shrink-0 items-center text-warn">
      <span data-allow-all aria-hidden="true" title={label} className="inline-flex"><Icon name="alert" size={14} /></span>
      {!described && <span className="sr-only">{label}</span>}
    </span>
  );
}

/**
 * Asked before every "Allow all" task. Cancel is the first control, so it has the first focus, and Esc cancels. `opener` (Send) gets focus back.
 * Only the confirm button calls `onConfirm`, once: the second click of a double-click is not an answer.
 */
export function AllowAllDialog({ folder, opener, onCancel, onConfirm, change = false }: {
  folder: string; opener: HTMLElement | null; onCancel: () => void; onConfirm: () => void;
  /** Asked for an open chat changing to "Allow all", not for a new task. */
  change?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const answered = useRef(false);
  return (
    <Dialog labelledBy={`${id}-title`} describedBy={`${id}-what`} opener={opener} onClose={onCancel}>
      {/* A held Enter opened the dialog and is still repeating: it must not press the button that now has focus. */}
      <div className="flex flex-col gap-3 p-5" data-allow-all-dialog onKeyDown={(event) => {
        if (event.repeat && event.key === "Enter") event.preventDefault();
      }}>
        <h2 id={`${id}-title`} className="m-0 flex items-start gap-2.5 text-lg font-bold">
          <span className="mt-1 text-warn"><Icon name="alert" size={20} /></span>
          {t(change ? "safety.change.confirm_title" : "allow.title")}
        </h2>
        <div id={`${id}-what`} className="flex flex-col gap-2 text-13.5">
          <p className="m-0">{t("allow.lead")}</p>
          <ul className="m-0 list-disc ps-5 text-text2">
            <li>{t("allow.trick")}</li>
            <li>{t("allow.keys")}</li>
          </ul>
        </div>
        <Card as="p" pad="sm" size="13" className="m-0 flex items-start gap-2">
          <span className="mt-0.5 text-muted"><Icon name="folder" size={14} /></span>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="text-muted">{t("newtask.folder")}:</span>{" "}
            {spoofable(folder) ? t("ctx.folder_unshown") : <bdi dir="ltr">{folder}</bdi>}
          </span>
        </Card>
        <p className="m-0 text-xs text-muted">{change ? <>{t("safety.change.confirm_until")}<br />{t("safety.change.note")}</> : t("allow.once")}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={onCancel}>{t("safety.cancel")}</Button>
          <Button variant="danger" data-allow-all-confirm onClick={(event) => {
            if (event.detail > 1 || answered.current) return;
            answered.current = true;
            onConfirm();
          }}>{t(change ? "safety.change.confirm" : "allow.confirm")}</Button>
        </div>
      </div>
    </Dialog>
  );
}
