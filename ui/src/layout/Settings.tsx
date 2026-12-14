import { useId, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
// Named import: only the version string is bundled, not the rest of package.json.
import { version } from "../../package.json";
import { Button } from "../ui/Button";
import { PageTabs } from "../ui/PageTabs";
import { AiServices } from "./AiServices";
import { useHeadingFocus, useSection } from "./AppShell";
import { TextSizeSwitch, ThemeSwitch } from "./AppearanceSwitch";
import { LanguageSwitch } from "./LanguageSwitch";
import { usePreferences } from "./preferences";
import { SafetyChoiceSection } from "./SafetyChoice";
import { CARD, NOTE, Page } from "./screen";

export type SettingsTab = "ai" | "safety" | "display" | "about";

function Row({ label, hint, labelId, hintId, children }: { label: string; hint?: string; labelId?: string; hintId?: string; children: ReactNode }) {
  return (
    <div data-row className="flex min-h-[58px] flex-wrap items-center gap-3 px-4 py-3 text-sm">
      <div className="flex min-w-0 grow flex-col">
        <span id={labelId}>{label}</span>
        {hint && <span id={hintId} className="text-13 text-muted">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

/** Only settings that work today; rows without a backend are left out (issue #185). Grouped into v6's four tabs. */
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
  const tabs = [
    { id: "ai", label: t("settings.tab.ai") },
    { id: "safety", label: t("settings.tab.safety") },
    { id: "display", label: t("settings.tab.display") },
    { id: "about", label: t("settings.tab.about") },
  ] as const;
  return (
    <Page title={t("settings.title")} heading={heading}>
      <PageTabs group="settings" label={t("settings.title")} tabs={tabs} active={settingsTab} onChange={setSettingsTab}>
        {settingsTab === "ai" && <AiServices />}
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
          </div>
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
                  <Button ref={replayButton} variant="ghost" onClick={() => preferences.replay(replayButton.current)}>{t("settings.replay_button")}</Button>
                </Row>
              )}
            </div>
            <p className="text-sm text-muted">{t("settings.more_soon")}</p>
          </>
        )}
      </PageTabs>
      {preferences?.available && (
        // Always in the page once saving exists, so a screen reader announces the text when it appears.
        <p role="status" className="text-sm text-warn">{preferences.notSavedSettings ? t("settings.not_saved") : ""}</p>
      )}
    </Page>
  );
}
