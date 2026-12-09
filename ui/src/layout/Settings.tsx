import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
// Named import: only the version string is bundled, not the rest of package.json.
import { version } from "../../package.json";
import { useHeadingFocus } from "./AppShell";
import { LanguageSwitch } from "./LanguageSwitch";
import { usePreferences } from "./preferences";
import { SafetyChoiceSection } from "./SafetyChoice";

const SECTION = "mb-2 mt-8 text-xs font-semibold uppercase tracking-wide text-muted";
const CARD = "divide-y divide-line rounded-md border border-line bg-panel";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-[52px] items-center justify-between gap-4 px-4 py-2 text-sm">
      <span>{label}</span>
      {children}
    </div>
  );
}

/** Only settings that work today; rows without a backend are left out (issue #185). */
export function Settings() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const preferences = usePreferences();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[780px] px-6 py-8">
        <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold outline-none">{t("settings.title")}</h1>
        <h2 className={SECTION}>{t("settings.safety")}</h2>
        <SafetyChoiceSection />
        {preferences?.available && <p className="mt-2 text-sm text-muted">{t("settings.remembered")}</p>}
        <h2 className={SECTION}>{t("settings.display")}</h2>
        <div className={CARD}>
          <Row label={t("lang.label")}><LanguageSwitch /></Row>
          <Row label={t("settings.theme")}><span className="text-muted">{t("settings.theme_dark")}</span></Row>
        </div>
        {preferences?.available && (
          // Always in the page once saving exists, so a screen reader announces the text when it appears.
          <p role="status" className="mt-2 text-sm text-warn">{preferences.notSavedSettings ? t("settings.not_saved") : ""}</p>
        )}
        <h2 className={SECTION}>{t("settings.about")}</h2>
        <div className={CARD}>
          <Row label={t("settings.version")}>
            <span className="font-mono text-muted">{t("settings.version_value", { version })}</span>
          </Row>
        </div>
        <p className="mt-6 text-sm text-muted">{t("settings.more_soon")}</p>
      </div>
    </div>
  );
}
