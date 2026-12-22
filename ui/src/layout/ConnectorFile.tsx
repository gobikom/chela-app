import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { pickConnectorFile, type FilePurpose, type PickedFile } from "../bridge/connectors";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";

/**
 * A token or settings file chosen with the native dialog. The page holds only an id and the file's name (shown inside `<bdi>`):
 * the desktop keeps the path and passes it to chela. chela app never opens, reads or stores the file (rule #21).
 */
export function ConnectorFile({ purpose, label, optional, hint, choose, file, onChange, disabled }: {
  purpose: FilePurpose; label: string; optional?: boolean; hint: string; choose: string;
  file: PickedFile | null; onChange: (file: PickedFile | null) => void; disabled?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [picking, setPicking] = useState(false);
  const [problem, setProblem] = useState<"failed" | "wait" | null>(null);
  const busy = useRef(false);
  const open = async () => {
    if (busy.current || disabled) return;
    busy.current = true;
    setPicking(true);
    setProblem(null);
    try {
      const result = await pickConnectorFile(purpose);
      if (result.kind === "picked") onChange(result.file);
      else if (result.kind === "failed" || result.kind === "wait") setProblem(result.kind);
    } finally {
      busy.current = false;
      setPicking(false);
    }
  };
  const blocked = picking || disabled ? true : undefined;
  return (
    <div role="group" aria-labelledby={`${id}-label`} aria-describedby={`${id}-hint`} className="flex flex-col gap-1.5" data-connector-file={purpose}>
      <span id={`${id}-label`} className="text-13 font-semibold text-fg">{label}{optional && <span className="font-normal text-muted"> {t("connectors.optional")}</span>}</span>
      <span id={`${id}-hint`} className="text-13 text-muted">{hint}</span>
      <div className="flex flex-wrap items-center gap-2">
        {file === null ? (
          <Button variant="secondary" aria-disabled={blocked} onClick={() => void open()} data-connector-choose={purpose}>{choose}</Button>
        ) : (
          <>
            <Badge className="max-w-full min-w-0"><bdi dir="ltr" className="min-w-0 truncate" data-connector-file-name>{file.name}</bdi></Badge>
            <Button variant="secondary" aria-disabled={blocked} onClick={() => void open()}>{t("connectors.add.file_change")}</Button>
            <Button variant="ghost" aria-disabled={blocked} onClick={() => { setProblem(null); onChange(null); }}>{t("connectors.add.file_remove")}</Button>
          </>
        )}
      </div>
      {problem !== null && <p role="status" className="text-13 text-warn" data-connector-file-problem>{t(problem === "wait" ? "connectors.add.file_wait" : "connectors.add.file_failed")}</p>}
      <p className="text-13 text-muted">{t("connectors.add.file_note")}</p>
    </div>
  );
}
