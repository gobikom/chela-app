import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { preferencesNotice, restorePreferences, type PrefsNotice, type RestoreResult } from "../bridge/desktop";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";
import { usePreferences } from "./preferences";

/**
 * One-time notice (#366): the desktop could not read `preferences.json` and loaded the defaults. Restore appears only when
 * the host holds a readable last-good copy, so it never offers what it cannot do. Nothing from the file is shown (rule #21).
 * The live region is always mounted so the notice and its result are announced.
 */
export function PrefsResetNotice() {
  const { t } = useTranslation();
  const preferences = usePreferences();
  const [notice, setNotice] = useState<PrefsNotice>("none");
  const [result, setResult] = useState<RestoreResult | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void preferencesNotice("get").then((answer) => { if (live && answer) setNotice(answer); });
    return () => { live = false; };
  }, []);

  const shown = notice !== "none";
  // A finished Restore keeps its result on screen (not only for a screen reader) until it is dismissed.
  const done = result === "restored" || result === "restored_not_saved";
  const doneKey = result === "restored_not_saved" ? "prefs_reset.restored_not_saved" : "prefs_reset.restored";
  const announce = done ? t(doneKey)
    : result === "restore_failed" ? `${t("prefs_reset.text")} ${t("prefs_reset.restore_failed")}`
    : shown ? t(notice === "not_saved" ? "prefs_reset.not_saved" : "prefs_reset.text") : "";

  const restore = () => {
    setBusy(true);
    void restorePreferences().then((outcome) => {
      setBusy(false);
      setResult(outcome);
      if (outcome !== "restore_failed") {
        setNotice("none");
        // Only now: the host has replaced its settings, so local choices are forgotten and the restored snapshot applies as it is.
        // A failed restore changed nothing, so edits made meanwhile stay.
        preferences?.adopt();
      } else {
        // A failed restore may have lost the copy: ask again so Restore is only offered while it can work.
        void preferencesNotice("get").then((answer) => { if (answer) setNotice(answer); });
      }
    });
  };
  const dismiss = () => {
    const resolved = done;
    setNotice("none");
    setResult(null);
    // A finished Restore has nothing left to tell the host.
    if (!resolved) void preferencesNotice("dismiss");
  };

  return (<>
    <p role="status" className="sr-only">{announce}{notice === "no_copy" ? ` ${t("prefs_reset.no_copy")}` : ""}</p>
    {(shown || done) && (
      <div className={`flex shrink-0 flex-wrap items-start gap-x-2.5 gap-y-1.5 border-b border-line px-5 py-1.5 text-13 ${result === "restored" ? "bg-ok/[.12] text-ok" : "bg-warn/[.12] text-warn"}`}>
        <span className="mt-0.5"><Icon name={result === "restored" ? "check" : "alert"} size={16} /></span>
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {done ? t(doneKey) : <>
            {t(notice === "not_saved" ? "prefs_reset.not_saved" : "prefs_reset.text")}
            {notice === "no_copy" && <> {t("prefs_reset.no_copy")}</>}
            {result === "restore_failed" && <> {t("prefs_reset.restore_failed")}</>}
          </>}
        </span>
        <span className="flex gap-2">
          {notice === "restorable" && <Button variant="ghost" className="!py-0.5" disabled={busy} onClick={restore}>{t("prefs_reset.restore")}</Button>}
          <Button variant="ghost" className="!py-0.5" disabled={busy} onClick={dismiss}>{t("prefs_reset.dismiss")}</Button>
        </span>
      </div>
    )}
  </>);
}
