import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";

/**
 * Asked before a chat with waiting messages is closed: they are never sent. Keeping the chat open is the first control,
 * so it has the first focus, and Esc keeps it open.
 */
export function CloseWaitingDialog({ count, onKeep, onClose }: { count: number; onKeep: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <Dialog labelledBy={`${id}-title`} describedBy={`${id}-what`} onClose={onKeep}>
      {/* A held Enter opened the dialog and is still repeating: it must not press the button that now has focus. */}
      <div className="flex flex-col gap-3 p-5" onKeyDown={(event) => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}>
        <h2 id={`${id}-title`} className="m-0 text-lg font-bold">{t("queue.close_title")}</h2>
        <p id={`${id}-what`} className="m-0 text-13.5">{t("queue.close_body", { count })}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" data-autofocus onClick={onKeep}>{t("queue.close_keep")}</Button>
          <Button variant="danger" onClick={onClose}>{t("queue.close_confirm")}</Button>
        </div>
      </div>
    </Dialog>
  );
}
