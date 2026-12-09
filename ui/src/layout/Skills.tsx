import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import { useHeadingFocus } from "./AppShell";
import { BOX, NOTE, SECTION, Screen } from "./screen";

/** Rule #21: skill names and descriptions are user or third-party text. No data path exists yet, so this stays off. */
export const SHOW_SKILL_NAMES = false;

/** Read-only: how many skills chela loaded for the visible task, and fixed how-to text. No names, no toggles. */
export function Skills() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const { info } = useVisibleTask();
  const count = info?.skills ?? null;
  return (
    <Screen title={t("skills.title")} intro={t("skills.intro")} heading={heading}>
      <h2 className={SECTION}>{t("skills.this_task")}</h2>
      <div className={BOX}>
        <p className="font-semibold">
          {count === null ? t("skills.unknown") : count === 0 ? t("skills.count_zero") : t("skills.count", { count })}
        </p>
        {info?.provider === "claude_code" && <p className="text-muted">{t("skills.agent_model")}</p>}
      </div>
      <h2 className={SECTION}>{t("skills.add_title")}</h2>
      <p className="text-sm">{t("skills.add")}</p>
      <h2 className={SECTION}>{t("skills.use_title")}</h2>
      <p className="text-sm">{t("skills.use")}</p>
      <p className={NOTE}>{t("skills.builtin")}</p>
      {!SHOW_SKILL_NAMES && <p className={NOTE}>{t("skills.names_hidden")}</p>}
    </Screen>
  );
}
