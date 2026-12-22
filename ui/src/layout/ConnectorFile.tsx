import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { pickConnectorFile, releaseConnectorFile, type FilePurpose, type PickedFile } from "../bridge/connectors";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";

/**
 * A token or settings file chosen with the native dialog. The page holds only an id and the file's name (shown inside `<bdi>`):
 * the desktop keeps the path and passes it to chela. chela app never opens, reads or stores the file (rule #21).
 */
export function ConnectorFile({ purpose, session, label, optional, hint, choose, file, onChange, disabled, error, controlId }: {
  purpose: FilePurpose;
  /** The Add session the pick belongs to; `null` until it has started (nothing can be picked yet). */
  session: number | null;
  label: string; optional?: boolean; hint: string; choose: string;
  file: PickedFile | null; onChange: (file: PickedFile | null) => void; disabled?: boolean;
  /** A fixed problem with the combination (the token file needs https), shown under the file. */
  error?: string; controlId?: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [picking, setPicking] = useState(false);
  const [problem, setProblem] = useState<"failed" | "wait" | null>(null);
  const busy = useRef(false);
  // Each pick belongs to one epoch. Clear, a new session and leaving the page start a new one, so a dialog that answers late is
  // dropped (and its id released) instead of filling the field.
  const epoch = useRef(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; epoch.current += 1; }; }, []);
  useEffect(() => { epoch.current += 1; }, [session]);
  const clear = () => {
    epoch.current += 1;
    setProblem(null);
    if (file) void releaseConnectorFile(file.id);
    onChange(null);
  };
  const open = async () => {
    if (busy.current || disabled || session === null) return;
    busy.current = true;
    const mine = ++epoch.current;
    setPicking(true);
    setProblem(null);
    try {
      const result = await pickConnectorFile(purpose, session);
      if (result.kind === "picked" && (!alive.current || mine !== epoch.current)) { void releaseConnectorFile(result.file.id); return; }
      if (!alive.current || mine !== epoch.current) return;
      if (result.kind === "picked") {
        if (file) void releaseConnectorFile(file.id);
        onChange(result.file);
      } else if (result.kind === "failed" || result.kind === "wait") setProblem(result.kind);
    } finally {
      busy.current = false;
      if (alive.current) setPicking(false);
    }
  };
  const blocked = picking || disabled || session === null ? true : undefined;
  return (
    <div role="group" aria-labelledby={`${id}-label`} aria-describedby={`${id}-hint`} className="flex flex-col gap-1.5" data-connector-file={purpose}>
      <span id={`${id}-label`} className="text-13 font-semibold text-fg">{label}{optional && <span className="font-normal text-muted"> {t("connectors.optional")}</span>}</span>
      <span id={`${id}-hint`} className="text-13 text-muted">{hint}</span>
      <div className="flex flex-wrap items-center gap-2">
        {file === null ? (
          <Button id={controlId} variant="secondary" aria-disabled={blocked} onClick={() => void open()} data-connector-choose={purpose}>{choose}</Button>
        ) : (
          <>
            <Badge className="max-w-full min-w-0"><bdi dir="ltr" className="min-w-0 truncate" data-connector-file-name>{file.name}</bdi></Badge>
            <Button id={controlId} variant="secondary" aria-disabled={blocked} onClick={() => void open()}>{t("connectors.add.file_change")}</Button>
            <Button variant="ghost" aria-disabled={disabled ? true : undefined} onClick={clear}>{t("connectors.add.file_remove")}</Button>
          </>
        )}
      </div>
      {error !== undefined && <p role="alert" className="text-13 text-warn" data-connector-file-error>{error}</p>}
      {problem !== null && <p role="status" className="text-13 text-warn" data-connector-file-problem>{t(problem === "wait" ? "connectors.add.file_wait" : "connectors.add.file_failed")}</p>}
      <p className="text-13 text-muted">{t("connectors.add.file_note")}</p>
    </div>
  );
}
