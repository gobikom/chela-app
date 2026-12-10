import { useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
// Named import: only the version string is bundled, not the rest of package.json.
import { version } from "../../package.json";
import { Button } from "../ui/Button";
import { PageTabs } from "../ui/PageTabs";
import { AiServices } from "./AiServices";
import { useHeadingFocus, useSection } from "./AppShell";
import { LanguageSwitch } from "./LanguageSwitch";
import { usePreferences } from "./preferences";
import { SafetyChoiceSection } from "./SafetyChoice";
import { CARD, NOTE, Page } from "./screen";

export type SettingsTab = "ai" | "safety" | "display" | "about";

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div data-row className="flex min-h-[58px] flex-wrap items-center gap-3 px-4 py-3 text-sm">
      <div className="flex min-w-0 grow flex-col">
        <span>{label}</span>
        {hint && <span className="text-[13px] text-muted">{hint}</span>}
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
            <p className="mb-3 text-[13px] text-muted">{t("settings.safety_intro")}</p>
            <SafetyChoiceSection />
            {preferences?.available && <p className={NOTE}>{t("settings.remembered")}</p>}
          </div>
        )}
        {settingsTab === "display" && (
          <div className={CARD}>
            <Row label={t("lang.label")} hint={t("settings.lang_hint")}><LanguageSwitch /></Row>
            <Row label={t("settings.theme")}><span className="text-[13px] text-muted">{t("settings.theme_dark")}</span></Row>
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
