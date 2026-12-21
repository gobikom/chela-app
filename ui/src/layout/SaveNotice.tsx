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
  const visible = notices.filter((notice) => notice.kind !== "applied");
  const idOf = (notice: (typeof notices)[number]) => `${notice.kind}|${notice.controls.join()}|${notice.key}`;
  // The notices Settings has already announced (its own live region speaks them wherever the person is): the strip shows them but does
  // not say them again after leaving. A notice that went away is forgotten, so a genuinely new outcome is announced.
  const announced = useRef(new Set<string>());
  const present = visible.map(idOf).join("\n");
  useEffect(() => {
    const ids = new Set(present === "" ? [] : present.split("\n"));
    const kept = new Set([...announced.current].filter((id) => ids.has(id)));
    if (inSettings) for (const id of ids) kept.add(id);
    announced.current = kept;
  }, [present, inSettings]);
  const box = useRef<HTMLDivElement>(null);
  const region = useRef<HTMLParagraphElement>(null);
  // The one focus rule: the action that held focus went away (applied, refused, lost, withdrawn): focus goes to the strip's status.
  useFocusFallback(box, region);
  if (!preferences?.available) return null;
  const show = visible.length > 0 && !inSettings;
  const offered = visible.find((notice) => notice.kind === "offered");
  const applying = offered?.busy === true;
  const text = (notice: (typeof notices)[number]) => t(notice.kind === "offered" && notice.busy ? "settings.applying" : notice.key);
  const message = visible.filter((notice) => !announced.current.has(idOf(notice))).map(text).join(" ");
  const justApplied = !show && !inSettings && notices.some((notice) => notice.kind === "applied");
  return (<>
    <p ref={region} tabIndex={-1} role="status" className="sr-only">{show ? message : justApplied ? t("settings.applied") : ""}</p>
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
