import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useSection } from "./AppShell";
import { useFocusFallback } from "./focus-fallback";
import { noticesFor, usePreferences } from "./preferences";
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
  const inSettings = section === "settings";
  // #404: one derived list of notices, each scoped to its own controls. The strip is not per tab, so it takes the whole list.
  const notices = preferences?.available === true ? noticesFor(preferences, "all") : [];
  const failed = notices.some((notice) => notice.kind === "unconfirmed" || notice.kind === "failed");
  // True once a settings save failure was on screen in Settings (its page-level line announces it); cleared when nothing failed.
  const announcedInSettings = useRef(false);
  useEffect(() => {
    if (!failed) announcedInSettings.current = false;
    else if (inSettings) announcedInSettings.current = true;
  }, [failed, inSettings]);
  const box = useRef<HTMLDivElement>(null);
  const region = useRef<HTMLParagraphElement>(null);
  // The one focus rule: the action that held focus went away (applied, refused, lost, withdrawn): focus goes to the strip's status.
  useFocusFallback(box, region);
  if (!preferences?.available) return null;
  const visible = notices.filter((notice) => notice.kind !== "applied");
  const show = visible.length > 0 && !inSettings;
  const offered = visible.find((notice) => notice.kind === "offered");
  const applying = offered?.busy === true;
  const text = (notice: (typeof notices)[number]) => t(notice.kind === "offered" && notice.busy ? "settings.applying" : notice.key);
  const message = visible.map(text).join(" ");
  const justApplied = !show && !inSettings && notices.some((notice) => notice.kind === "applied");
  return (<>
    <p ref={region} tabIndex={-1} role="status" className="sr-only">{show && !announcedInSettings.current ? message : justApplied ? t("settings.applied") : ""}</p>
    <div ref={box} className="contents">
      {show && visible.map((notice) => notice.kind === "offered" ? (
        <Notice key="offered" shape="strip" className="flex-wrap" action={
          <Button variant="secondary" size="sm" aria-describedby={bodyId}
            aria-disabled={!preferences.canApplyAgain || applying || undefined}
            onClick={() => { if (preferences.canApplyAgain && !applying) preferences.applyAgain?.(notice.controls); }}>
            {t(applying ? "settings.applying" : "settings.apply_again")}
          </Button>
        }><span id={bodyId}>{t(notice.key)}</span></Notice>
      ) : <Notice key={notice.kind} as="p" shape="strip">{t(notice.key)}</Notice>)}
    </div>
  </>);
}
