import { useTranslation } from "react-i18next";
import { useHeadingFocus } from "./AppShell";
import { NOTE, SECTION, Screen } from "./screen";

/** chela's global instructions file (shared with Claude Code). A constant, never translated and never read by the app. */
const GLOBAL_FILE = "~/.claude/CLAUDE.md";

/** Read-only: where chela looks for standing instructions. The app neither reads nor writes these files. */
export function Instructions() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  return (
    <Screen title={t("instructions.title")} intro={t("instructions.intro")} heading={heading}>
      <h2 className={SECTION}>{t("instructions.global_title")}</h2>
      <p className="text-sm">{t("instructions.global")}</p>
      <p className="mt-2"><code className="rounded-md border border-line bg-bg px-2 py-1 font-mono text-xs text-fg">{GLOBAL_FILE}</code></p>
      <p className={NOTE}>{t("instructions.edit_any")}</p>
      <h2 className={SECTION}>{t("instructions.folder_title")}</h2>
      <p className="text-sm">{t("instructions.folder")}</p>
      <h2 className={SECTION}>{t("instructions.good_title")}</h2>
      <p className="text-sm">{t("instructions.applies")}</p>
      <p className="text-sm">{t("instructions.limit")}</p>
      <p className={NOTE}>{t("instructions.cant_edit")}</p>
    </Screen>
  );
}
