import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useSection } from "./AppShell";
import { usePreferences } from "./preferences";
import { Button } from "../ui/Button";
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
  const bodyId = useId();
  const failed = preferences?.available === true && (preferences.notSavedSettings || preferences.notSavedModel || preferences.notSavedUnconfirmed === true);
  const inSettings = section === "settings";
  // True once a settings save failure was on screen in Settings (its page-level line announces it); cleared when nothing failed.
  const announcedInSettings = useRef(false);
  const settingsFailed = failed;
  useEffect(() => {
    if (!failed) announcedInSettings.current = false;
    else if (inSettings && settingsFailed) announcedInSettings.current = true;
  }, [failed, inSettings, settingsFailed]);
  const appliedKey = (preferences?.applied ?? []).join();
  const goneKey = (preferences?.gone ?? []).join();
  const againButton = useRef<HTMLButtonElement>(null);
  const region = useRef<HTMLParagraphElement>(null);
  // True while the action holds focus. Removing the focused button fires no focusin, so it stays true until the effect below has used it.
  const hadFocus = useRef(false);
  useEffect(() => {
    const track = (event: FocusEvent) => { hadFocus.current = againButton.current !== null && event.target === againButton.current; };
    document.addEventListener("focusin", track);
    return () => document.removeEventListener("focusin", track);
  }, []);
  // The action that was focused went away (applied, or can no longer apply): focus moves to the strip's own status, which is
  // focusable for this (tabIndex -1) and reads the result, so it never falls back to the page body (#404).
  useLayoutEffect(() => {
    if (!hadFocus.current || againButton.current !== null) return;
    hadFocus.current = false;
    if (document.activeElement === null || document.activeElement === document.body) region.current?.focus();
  }, [appliedKey, goneKey]);
  if (!preferences?.available) return null;
  // #404: a stale refusal kept the change. Outside Settings one action applies every offered control again (the strip is not per tab).
  // A refused re-apply (`gone`) is said for those controls only; controls still offered keep their one action.
  const offered = preferences.offered ?? [];
  const gone = (preferences.gone ?? []).length > 0;
  const applying = (preferences.applying ?? []).length > 0;
  const canAct = offered.length > 0 && !preferences.notSavedUnconfirmed;
  const show = (failed || offered.length > 0 || gone) && !inSettings;
  const message = gone ? t("settings.stale_gone") : canAct ? t("settings.stale") : t(preferences.notSavedUnconfirmed ? "settings.unconfirmed" : preferences.notSavedStale ? "settings.stale" : "settings.not_saved");
  const justApplied = !show && !inSettings && (preferences.applied ?? []).length > 0;
  return (<>
    <p ref={region} tabIndex={-1} role="status" className="sr-only">{show && !announcedInSettings.current ? message : justApplied ? t("settings.applied") : ""}</p>
    {show && gone && <Notice as="p" shape="strip">{t("settings.stale_gone")}</Notice>}
    {show && (canAct ? (
      <Notice shape="strip" className="flex-wrap" action={
        <Button ref={againButton} variant="secondary" size="sm" aria-describedby={bodyId}
          aria-disabled={!preferences.canApplyAgain || applying || undefined}
          onClick={() => { if (preferences.canApplyAgain && !applying) preferences.applyAgain?.(offered); }}>
          {t(applying ? "settings.applying" : "settings.apply_again")}
        </Button>
      }><span id={bodyId}>{gone ? t("settings.stale") : message}</span></Notice>
    ) : !gone && <Notice as="p" shape="strip">{message}</Notice>)}
  </>);
}
