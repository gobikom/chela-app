import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useSection } from "./AppShell";
import { usePreferences } from "./preferences";
import { Notice } from "../ui/Notice";

/**
 * Shows the Settings save-failure line on every other screen, so a failed save from the command palette is not silent.
 * Settings has its own line, so this one stays quiet there. The live region is always mounted so the change is announced.
 * A settings save failure Settings already announced (it began while Settings was open) is still shown after leaving, but not announced again.
 * A model save failure is shown and announced by the Settings page line on every tab, the same as any other settings failure.
 */
export function PreferenceSaveNotice() {
  const { t } = useTranslation();
  const preferences = usePreferences();
  const { section } = useSection();
  const failed = preferences?.available === true && (preferences.notSavedSettings || preferences.notSavedModel || preferences.notSavedUnconfirmed === true);
  const inSettings = section === "settings";
  // True once a settings save failure was on screen in Settings (its page-level line announces it); cleared when nothing failed.
  const announcedInSettings = useRef(false);
  const settingsFailed = failed;
  useEffect(() => {
    if (!failed) announcedInSettings.current = false;
    else if (inSettings && settingsFailed) announcedInSettings.current = true;
  }, [failed, inSettings, settingsFailed]);
  if (!preferences?.available) return null;
  const show = failed && !inSettings;
  const message = t(preferences.notSavedUnconfirmed ? "settings.unconfirmed" : preferences.notSavedStale ? "settings.stale" : "settings.not_saved");
  return (<>
    <p role="status" className="sr-only">{show && !announcedInSettings.current ? message : ""}</p>
    {show && <Notice as="p" shape="strip">{message}</Notice>}
  </>);
}
