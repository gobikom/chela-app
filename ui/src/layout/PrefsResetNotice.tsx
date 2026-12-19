import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { dismissPreferencesNotice, preferencesNotice, type PrefsNotice } from "../bridge/desktop";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";

/**
 * One-time notice (#366): the desktop could not read `preferences.json` and loaded the defaults. Notice only, with Dismiss:
 * Dismiss saves the current preferences so the notice does not return. Nothing from the file is shown (rule #21).
 * `not_saved` (the store is off for this session, so nothing can be written) has no Dismiss: only the reopen guidance.
 * The live region is always mounted so the notice and a failed Dismiss are announced.
 */
export function PrefsResetNotice() {
  const { t } = useTranslation();
  const [notice, setNotice] = useState<PrefsNotice>("none");
  const [busy, setBusy] = useState(false);
  // The host could not end the notice (its write failed): it stays, with a fixed message.
  const [dismissFailed, setDismissFailed] = useState(false);

  useEffect(() => {
    let live = true;
    void preferencesNotice("get").then((answer) => { if (live && answer) setNotice(answer); });
    return () => { live = false; };
  }, []);

  const shown = notice !== "none";
  const text = shown ? `${t(notice === "not_saved" ? "prefs_reset.not_saved" : "prefs_reset.text")}${dismissFailed ? ` ${t("prefs_reset.dismiss_failed")}` : ""}` : "";
  const dismiss = () => {
    setBusy(true);
    setDismissFailed(false);
    void dismissPreferencesNotice().then((outcome) => {
      setBusy(false);
      if (outcome === "dismissed") setNotice("none"); else setDismissFailed(true);
    });
  };

  return (<>
    <p role="status" className="sr-only">{text}</p>
    {shown && (
      <div className="flex shrink-0 flex-wrap items-start gap-x-2.5 gap-y-1.5 border-b border-line bg-warn/[.12] px-5 py-1.5 text-13 text-warn">
        <span className="mt-0.5"><Icon name="alert" size={16} /></span>
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {t(notice === "not_saved" ? "prefs_reset.not_saved" : "prefs_reset.text")}
          {dismissFailed && <> {t("prefs_reset.dismiss_failed")}</>}
        </span>
        {notice !== "not_saved" && <Button variant="ghost" className="!py-0.5" disabled={busy} onClick={dismiss}>{t("prefs_reset.dismiss")}</Button>}
      </div>
    )}
  </>);
}
