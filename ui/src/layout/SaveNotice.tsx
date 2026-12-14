import { useTranslation } from "react-i18next";
import { Icon } from "../ui/icons";
import { useSection } from "./AppShell";
import { usePreferences } from "./preferences";

/**
 * Shows the Settings save-failure line on every other screen, so a failed save from the command palette is not silent.
 * Settings has its own line, so this one stays quiet there. The live region is always mounted so the change is announced.
 */
export function PreferenceSaveNotice() {
  const { t } = useTranslation();
  const preferences = usePreferences();
  const { section } = useSection();
  if (!preferences?.available) return null;
  const show = preferences.notSavedSettings && section !== "settings";
  return (
    <p role="status" className={show ? "flex shrink-0 items-start gap-2.5 border-b border-line bg-warn/[.12] px-5 py-1.5 text-13 text-warn" : "sr-only"}>
      {show && <>
        <span className="mt-0.5"><Icon name="alert" size={16} /></span>
        <span className="min-w-0 [overflow-wrap:anywhere]">{t("settings.not_saved")}</span>
      </>}
    </p>
  );
}
