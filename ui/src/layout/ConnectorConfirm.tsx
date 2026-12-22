import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { PopoverPanel } from "./PopoverPanel";
import { NAME_SLOT, withName } from "./connector-text";

/**
 * The danger confirmation for Replace and Remove: a small dialog next to the button that asked. Cancel comes first and takes
 * the focus, Escape or an outside press closes it and focus returns to the button. The connector name appears only inside `<bdi>`.
 */
export function DangerConfirm({ anchor, name, title, body, yes, onYes, onClose }: {
  anchor: HTMLElement | null; name: string; title: string; body: string; yes: string; onYes: () => void; onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <PopoverPanel anchor={anchor} label={t(title, { name })} onClose={onClose} width={360}>
      <div className="flex flex-col gap-2 p-2">
        <p className="m-0 text-14 font-semibold text-fg" role="alert">{withName(t(title, { name: NAME_SLOT }), name)}</p>
        <p className="m-0 text-13 text-muted">{t(body)}</p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => { onClose(); anchor?.focus(); }}>{t("connectors.cancel")}</Button>
          <Button variant="danger" onClick={onYes} data-connector-confirm>{t(yes)}</Button>
        </div>
      </div>
    </PopoverPanel>
  );
}
