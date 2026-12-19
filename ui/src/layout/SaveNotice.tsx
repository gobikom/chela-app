import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "../ui/icons";
import { useSection } from "./AppShell";
import { usePreferences } from "./preferences";

/**
 * Shows the Settings save-failure line on every other screen, so a failed save from the command palette is not silent.
 * Settings has its own line, so this one stays quiet there. The live region is always mounted so the change is announced.
 * A settings save failure Settings already announced (it began while Settings was open) is still shown after leaving, but not announced again.
 * A model save failure is announced in Settings only by AiServices on the AI tab, so it is not counted as announced here: one that lands
 * on another Settings tab is announced on leaving, and one seen on the AI tab is announced once more after leaving Settings (accepted).
 */
export function PreferenceSaveNotice() {
  const { t } = useTranslation();
  const preferences = usePreferences();
  const { section } = useSection();
  const failed = preferences?.available === true && (preferences.notSavedSettings || preferences.notSavedModel);
  const inSettings = section === "settings";
  // True once a settings save failure was on screen in Settings (its page-level line announces it); cleared when nothing failed.
  const announcedInSettings = useRef(false);
  const settingsFailed = preferences?.available === true && preferences.notSavedSettings;
  useEffect(() => {
    if (!failed) announcedInSettings.current = false;
    else if (inSettings && settingsFailed) announcedInSettings.current = true;
  }, [failed, inSettings, settingsFailed]);
  if (!preferences?.available) return null;
  const show = failed && !inSettings;
  const message = t(preferences.notSavedStale ? "settings.stale" : "settings.not_saved");
  const text = <>
    <span className="mt-0.5"><Icon name="alert" size={16} /></span>
    <span className="min-w-0 [overflow-wrap:anywhere]">{message}</span>
  </>;
  return (<>
    <p role="status" className="sr-only">{show && !announcedInSettings.current ? message : ""}</p>
    {show && <p className="flex shrink-0 items-start gap-2.5 border-b border-line bg-warn/[.12] px-5 py-1.5 text-13 text-warn">{text}</p>}
  </>);
}
