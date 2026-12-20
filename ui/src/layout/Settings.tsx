import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
// Named import: only the version string is bundled, not the rest of package.json.
import { version } from "../../package.json";
import { hasNativePicker, notifyLang, notifyTest, openNotificationSettings } from "../bridge/desktop";
import { Button } from "../ui/Button";
import { PageTabs, tabId, type PageTab } from "../ui/PageTabs";
import { AiServices } from "./AiServices";
import { useHeadingFocus, useSection } from "./AppShell";
import { TextSizeSwitch, ThemeSwitch } from "./AppearanceSwitch";
import { LanguageSwitch } from "./LanguageSwitch";
import { usePreferences, type Control } from "./preferences";
import { SafetyChoiceSection } from "./SafetyChoice";
import { CARD, NOTE, Page } from "./screen";
import { SetupCheck, SetupCheckContext } from "./SetupCheck";

export type SettingsTab = "ai" | "safety" | "display" | "setup" | "about";

function Row({ label, hint, labelId, hintId, children }: { label: string; hint?: string; labelId?: string; hintId?: string; children: ReactNode }) {
  return (
    <div data-row className="flex min-h-[58px] flex-wrap items-center gap-3 px-4 py-3 text-sm">
      {/* basis-0: the label column asks for 10rem, not for the width of its hint, so a long hint (Japanese) never pushes the control onto its own line. */}
      <div className="flex min-w-[10rem] grow basis-0 flex-col">
        <span id={labelId}>{label}</span>
        {hint && <span id={hintId} className="text-13 text-muted">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

type TestLine = { kind: "attempted" | "unavailable" | "open_failed"; settings: boolean } | null;

export function NotificationsRow() {
  const { t, i18n } = useTranslation();
  const preferences = usePreferences();
  const labelId = useId();
  const hintId = useId();
  const lineId = useId();
  const [line, setLine] = useState<TestLine>(null);
  // Only the newest toggle may write the line: an older test answering late must not show over a newer choice.
  const latest = useRef(0);
  const on = preferences?.notifications ?? false;
  // The switch is off (turned off, or a failed save put it back): no test line may stay or arrive late.
  useEffect(() => {
    if (!on) { latest.current += 1; setLine(null); }
  }, [on]);
  if (!hasNativePicker() || !preferences?.available) return null;
  const toggle = (next: boolean) => {
    const turn = ++latest.current;
    if (!next) { preferences.change({ notifications: next }); setLine(null); return; }
    // The test notice goes out only after the host accepted the save (#411): a refused or offline save puts the switch back.
    preferences.change({ notifications: next }, () => {
      if (turn !== latest.current) return;
      void notifyTest(notifyLang(i18n.language)).then((result) => {
        if (turn !== latest.current || !result) return;
        setLine(result.outcome === "attempted" ? { kind: "attempted", settings: result.settings } : { kind: "unavailable", settings: false });
      });
    });
  };
  const openSettings = () => {
    void openNotificationSettings().then((opened) => {
      if (!opened) setLine((was) => (was ? { kind: "open_failed", settings: was.settings } : was));
    });
  };
  // The test line and its button belong to the description column (same left edge and muted style); the switch stays on its own side whatever the text length (EN, TH, JA, ZH).
  return (
    <div data-row className="flex min-h-[58px] items-start gap-3 px-4 py-3 text-sm">
      <div className="flex min-w-0 grow flex-col">
        <span id={labelId}>{t("settings.notifications")}</span>
        <span id={hintId} className="text-13 text-muted">{t("settings.notifications_hint")}</span>
        {/* Always in the accessibility tree (hidden only by sight while empty) so the result is announced when it appears. The app reports an attempt (the test was handed to the system), not delivery: whether it is shown cannot be checked. */}
        <p id={lineId} role="status" className="m-0 text-13 text-muted empty:sr-only">
          {line && t(line.kind === "attempted" ? (line.settings ? "settings.notifications_test_attempted_settings" : "settings.notifications_test_attempted") : line.kind === "unavailable" ? "settings.notifications_test_failed" : "settings.notifications_open_failed")}
        </p>
        {line?.settings && <div className="mt-1.5"><Button variant="secondary" size="sm" onClick={openSettings}>{t("settings.notifications_open")}</Button></div>}
      </div>
      <label className="-my-2 grid min-h-11 shrink-0 cursor-pointer place-items-center">
        <input type="checkbox" role="switch" className="peer sr-only" aria-labelledby={labelId} aria-describedby={line ? `${hintId} ${lineId}` : hintId}
          checked={preferences.notifications} onChange={(event) => toggle(event.currentTarget.checked)} />
        <span aria-hidden="true" className="switch-track relative h-6 w-11 rounded-full border border-transparent bg-switch-off after:absolute after:left-0.5 after:top-0.5 after:h-[18px] after:w-[18px] after:rounded-full after:bg-white after:content-[''] peer-checked:border-switch-on peer-checked:bg-switch-on peer-checked:after:translate-x-5 peer-checked:after:bg-switch-on-thumb peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring" />
      </label>
    </div>
  );
}

/** The Settings tab each saved control lives on: the not-saved notice shows only there (#427). */
const TAB_OF: Record<Control, SettingsTab> = { model: "ai", sandbox: "safety", language: "display", theme: "display", textSize: "display", notifications: "display" };

/** Only settings that work today; rows without a backend are left out (issue #185). */
export function Settings() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const preferences = usePreferences();
  const themeLabel = useId();
  const themeHint = useId();
  const textSizeLabel = useId();
  const textSizeHint = useId();
  const replayButton = useRef<HTMLButtonElement>(null);
  const { settingsTab, setSettingsTab } = useSection();
  const diagnostics = useContext(SetupCheckContext);
  // The native shell can show an unavailable result; a plain browser never shows this tab.
  const showSetup = diagnostics !== null && hasNativePicker();
  const active = settingsTab === "setup" && !showSetup ? "ai" : settingsTab;
  const tabs: PageTab<SettingsTab>[] = [
    { id: "ai", label: t("settings.tab.ai") },
    { id: "safety", label: t("settings.tab.safety") },
    { id: "display", label: t("settings.tab.display") },
    ...(showSetup ? [{ id: "setup" as const, label: t("settings.tab.setup") }] : []),
    { id: "about", label: t("settings.tab.about") },
  ];
  const failed = preferences?.available === true && (preferences.notSavedSettings || preferences.notSavedModel || preferences.notSavedUnconfirmed === true);
  const failedHere = failed
    && (preferences?.notSavedControls === undefined || preferences.notSavedControls.length === 0 || preferences.notSavedControls.some((control) => TAB_OF[control] === active));
  return (
    <Page title={t("settings.title")} heading={heading}>
      <PageTabs group="settings" label={t("settings.title")} tabs={tabs} active={active} onChange={setSettingsTab} focusPanel={active === "setup"}>
        {active === "ai" && <AiServices />}
        {settingsTab === "safety" && (
          <div>
            <p className="mb-3 text-13 text-muted">{t("settings.safety_intro")}</p>
            <SafetyChoiceSection />
            {preferences?.available && <p className={NOTE}>{t("settings.remembered")}</p>}
          </div>
        )}
        {settingsTab === "display" && (
          <div className={CARD}>
            <Row label={t("lang.label")} hint={t("settings.lang_hint")}><LanguageSwitch /></Row>
            <Row label={t("settings.theme")} hint={t("settings.theme_hint")} labelId={themeLabel} hintId={themeHint}>
              <ThemeSwitch labelledBy={themeLabel} describedBy={themeHint} />
            </Row>
            <Row label={t("settings.text_size")} hint={t("settings.text_size_hint")} labelId={textSizeLabel} hintId={textSizeHint}>
              <TextSizeSwitch labelledBy={textSizeLabel} describedBy={textSizeHint} />
            </Row>
            <NotificationsRow />
          </div>
        )}
        {active === "setup" && diagnostics && (
          <SetupCheck check={diagnostics.setupCheck ?? null} status={diagnostics.status} pending={diagnostics.firstSnapshotPending} onOpenAi={() => {
            setSettingsTab("ai");
            document.getElementById(tabId("settings", "ai"))?.focus();
          }} />
        )}
        {settingsTab === "about" && (
          <>
            <div className={CARD}>
              <Row label={t("settings.version")}>
                <span className="font-mono text-xs text-muted">{t("settings.version_value", { version })}</span>
              </Row>
              {/* Only where the Welcome can show (the desktop app, which can save). It reopens the overlay and starts nothing. */}
              {preferences?.available && (
                <Row label={t("settings.replay")} hint={t("settings.replay_hint")}>
                  <Button ref={replayButton} variant="secondary" onClick={() => preferences.replay(replayButton.current)}>{t("settings.replay_button")}</Button>
                </Row>
              )}
            </div>
            <p className="text-sm text-muted">{t("settings.more_soon")}</p>
          </>
        )}
      </PageTabs>
      {preferences?.available && (
        // Always in the page once saving exists, so a screen reader announces the text when it appears. The text is there on every tab
        // (so a failure is announced once, wherever the person is, and never silent), but shown only on the tab of the control that
        // failed (#427); the Home strip still covers every other screen.
        <p role="status" className={failedHere ? "text-sm text-warn" : "sr-only"}>{failed ? t(preferences.notSavedUnconfirmed ? "settings.unconfirmed" : preferences.notSavedStale ? "settings.stale" : "settings.not_saved") : ""}</p>
      )}
    </Page>
  );
}
