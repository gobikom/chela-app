import { useEffect, useId, useRef, useState } from "react";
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
  // What each notice says now (an offered one says Applying… while its re-apply waits), and one entry per control: `kind|control|text`.
  const keyOf = (notice: (typeof notices)[number]) => (notice.kind === "offered" && notice.busy ? "settings.applying" : notice.key);
  const entriesOf = (notice: (typeof notices)[number]) => (notice.controls.length > 0 ? notice.controls : [""]).map((control) => `${notice.kind}|${control}|${keyOf(notice)}`);
  const present = notices.flatMap(entriesOf);
  const presentKey = present.join("\n");
  // Entries already spoken, by Settings' own live region while in Settings or by this strip. Only entries new since then are announced;
  // removals and unchanged entries are not. An entry that went away is forgotten, so a genuinely new outcome speaks again.
  const spoken = useRef(new Set<string>());
  const messageEntries = useRef<string[]>([]);
  const [message, setMessage] = useState("");
  const [sequence, setSequence] = useState(0);
  useEffect(() => {
    const now = new Set(presentKey === "" ? [] : presentKey.split("\n"));
    const kept = new Set([...spoken.current].filter((entry) => now.has(entry)));
    if (inSettings) {
      spoken.current = new Set([...kept, ...now]);
      messageEntries.current = [];
      setMessage("");
      return;
    }
    const fresh = [...now].filter((entry) => !kept.has(entry));
    spoken.current = new Set([...kept, ...fresh]);
    if (fresh.length > 0) {
      messageEntries.current = fresh;
      setMessage(notices.filter((notice) => entriesOf(notice).some((entry) => fresh.includes(entry))).map((notice) => t(keyOf(notice))).join(" "));
      setSequence((n) => n + 1); // a new child, so the same words said again are still announced
    } else if (!messageEntries.current.some((entry) => now.has(entry))) {
      messageEntries.current = [];
      setMessage("");
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presentKey, inSettings]);
  const box = useRef<HTMLDivElement>(null);
  const region = useRef<HTMLParagraphElement>(null);
  // The one focus rule: the action that held focus went away (applied, refused, lost, withdrawn): focus goes to the strip's status.
  useFocusFallback(box, region);
  if (!preferences?.available) return null;
  const show = visible.length > 0 && !inSettings;
  const offered = visible.find((notice) => notice.kind === "offered");
  const applying = offered?.busy === true;
  return (<>
    <p ref={region} tabIndex={-1} role="status" className="sr-only">{message ? <i key={sequence} className="not-italic">{message}</i> : null}</p>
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
