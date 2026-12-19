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
  const announce = result === "restored" || result === "restored_not_saved" ? t("prefs_reset.restored")
    : result === "restore_failed" ? `${t("prefs_reset.text")} ${t("prefs_reset.restore_failed")}`
    : shown ? t(notice === "not_saved" ? "prefs_reset.not_saved" : "prefs_reset.text") : "";

  const restore = () => {
    setBusy(true);
    // Forget local choices first, so the snapshot the restore publishes is applied as it is.
    preferences?.adopt();
    void restorePreferences().then((outcome) => {
      setBusy(false);
      setResult(outcome);
      if (outcome !== "restore_failed") setNotice("none");
      // A failed restore may have lost the copy: ask again so Restore is only offered while it can work.
      else void preferencesNotice("get").then((answer) => { if (answer) setNotice(answer); });
    });
  };
  const dismiss = () => {
    setNotice("none");
    setResult(null);
    void preferencesNotice("dismiss");
  };

  return (<>
    <p role="status" className="sr-only">{announce}{notice === "no_copy" ? ` ${t("prefs_reset.no_copy")}` : ""}{result === "restored_not_saved" ? ` ${t("settings.not_saved")}` : ""}</p>
    {shown && (
      <div className="flex shrink-0 flex-wrap items-start gap-x-2.5 gap-y-1.5 border-b border-line bg-warn/[.12] px-5 py-1.5 text-13 text-warn">
        <span className="mt-0.5"><Icon name="alert" size={16} /></span>
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {t(notice === "not_saved" ? "prefs_reset.not_saved" : "prefs_reset.text")}
          {notice === "no_copy" && <> {t("prefs_reset.no_copy")}</>}
          {result === "restore_failed" && <> {t("prefs_reset.restore_failed")}</>}
        </span>
        <span className="flex gap-2">
          {notice === "restorable" && <Button variant="ghost" className="!py-0.5" disabled={busy} onClick={restore}>{t("prefs_reset.restore")}</Button>}
          <Button variant="ghost" className="!py-0.5" disabled={busy} onClick={dismiss}>{t("prefs_reset.dismiss")}</Button>
        </span>
      </div>
    )}
  </>);
}
