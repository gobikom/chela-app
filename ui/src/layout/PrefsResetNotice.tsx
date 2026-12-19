import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { dismissPreferencesNotice, preferencesNotice, restorePreferences, type PrefsNotice, type RestoreResult } from "../bridge/desktop";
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
  // The host could not end the notice (its write or cleanup failed): it stays, with both actions, and says so.
  const [dismissFailed, setDismissFailed] = useState(false);

  useEffect(() => {
    let live = true;
    void preferencesNotice("get").then((answer) => { if (live && answer) setNotice(answer); });
    return () => { live = false; };
  }, []);

  const shown = notice !== "none";
  // The host restored; the result shows only once its snapshot is applied (saves are held until then).
  const restoredResult = result === "restored" || result === "restored_not_saved";
  const waiting = restoredResult && preferences?.restoring === true;
  // A finished Restore keeps its result on screen (not only for a screen reader) until it is dismissed.
  const done = restoredResult && !waiting;
  // The notice ends when the restored settings are applied.
  useEffect(() => { if (done) setNotice("none"); }, [done]);
  const doneKey = result === "restored_not_saved" ? "prefs_reset.restored_not_saved" : "prefs_reset.restored";
  const dismissError = dismissFailed ? ` ${t("prefs_reset.dismiss_failed")}` : "";
  const announce = done ? t(doneKey)
    : result === "restore_failed" ? `${t("prefs_reset.text")} ${t("prefs_reset.restore_failed")}${dismissError}`
    : shown ? `${t(notice === "not_saved" ? "prefs_reset.not_saved" : "prefs_reset.text")}${dismissError}` : "";

  const restore = () => {
    setBusy(true);
    setDismissFailed(false);
    // Saves wait until the host has answered and its restored snapshot is applied.
    preferences?.beginRestore();
    void restorePreferences().then(({ result: outcome, record }) => {
      setBusy(false);
      setResult(outcome);
      // A failed restore changed nothing, so edits made meanwhile stay and are sent now.
      preferences?.endRestore(record);
      // A failed restore may have lost the copy: ask again so Restore is only offered while it can work.
      if (!record) void preferencesNotice("get").then((answer) => { if (answer) setNotice(answer); });
    });
  };
  const dismiss = () => {
    // A finished Restore has nothing left to tell the host.
    if (done) { setResult(null); return; }
    setBusy(true);
    setDismissFailed(false);
    void dismissPreferencesNotice().then((outcome) => {
      setBusy(false);
      if (outcome === "dismissed") { setNotice("none"); setResult(null); } else setDismissFailed(true);
    });
  };

  return (<>
    <p role="status" className="sr-only">{announce}{notice === "no_copy" ? ` ${t("prefs_reset.no_copy")}` : ""}{notice === "unprotected" ? ` ${t("prefs_reset.unprotected")}` : ""}</p>
    {(shown || done) && (
      <div className={`flex shrink-0 flex-wrap items-start gap-x-2.5 gap-y-1.5 border-b border-line px-5 py-1.5 text-13 ${result === "restored" ? "bg-ok/[.12] text-ok" : "bg-warn/[.12] text-warn"}`}>
        <span className="mt-0.5"><Icon name={result === "restored" ? "check" : "alert"} size={16} /></span>
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {done ? t(doneKey) : <>
            {t(notice === "not_saved" ? "prefs_reset.not_saved" : "prefs_reset.text")}
            {notice === "no_copy" && <> {t("prefs_reset.no_copy")}</>}
            {notice === "unprotected" && <> {t("prefs_reset.unprotected")}</>}
            {result === "restore_failed" && <> {t("prefs_reset.restore_failed")}</>}
            {dismissFailed && <> {t("prefs_reset.dismiss_failed")}</>}
          </>}
        </span>
        <span className="flex gap-2">
          {notice === "restorable" && <Button variant="ghost" className="!py-0.5" disabled={busy || waiting} onClick={restore}>{t("prefs_reset.restore")}</Button>}
          <Button variant="ghost" className="!py-0.5" disabled={busy || waiting} onClick={dismiss}>{t("prefs_reset.dismiss")}</Button>
        </span>
      </div>
    )}
  </>);
}
