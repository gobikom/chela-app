import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import { NameList } from "./NameList";
import { NOTE, SECTION } from "./screen";
import { Card } from "../ui/Card";

/**
 * Rule #21: skill names are user or third-party text. chela now sends them in `process_start` (#222); the bridge and the
 * UI check each name, but showing them needs the owner's sign-off, so this stays off until then. Tests force it
 * through the `showNames` prop.
 */
export const SHOW_SKILL_NAMES = false;

/** Read-only: how many skills chela loaded for the visible task, their names when allowed, and fixed how-to text. No toggles. */
export function Skills({ showNames = SHOW_SKILL_NAMES }: { showNames?: boolean } = {}) {
  const { t } = useTranslation();
  const { info } = useVisibleTask();
  const count = info?.skills ?? null;
  const list = info?.skillList ?? null;
  return (
    <div>
      <p className="text-13 text-muted">{t("skills.intro")}</p>
      <h2 className={SECTION}>{t("skills.this_task")}</h2>
      <Card className="text-sm">
        <p className="font-semibold">
          {count === null ? t("skills.unknown") : count === 0 ? t("skills.count_zero") : t("skills.count", { count })}
        </p>
        {info?.provider === "claude_code" && <p className="text-muted">{t("skills.agent_model")}</p>}
      </Card>
      {showNames && (
        <>
          <h2 className={SECTION}>{t("skills.names_title")}</h2>
          {list ? (
            <>
              <NameList rows={list.items.map((item) => ({ key: item.name, name: item.name, note: t(`skills.source_${item.source}`) }))} />
              {list.hidden > 0 && <p className={NOTE}>{t("skills.hidden", { count: list.hidden })}</p>}
            </>
          ) : (
            <p className="text-sm">{t("skills.names_unavailable")}</p>
          )}
        </>
      )}
      <h2 className={SECTION}>{t("skills.add_title")}</h2>
      <p className="text-sm">{t("skills.add")}</p>
      <h2 className={SECTION}>{t("skills.use_title")}</h2>
      <p className="text-sm">{t("skills.use")}</p>
      <p className={NOTE}>{t("skills.builtin")}</p>
      {!showNames && <p className={NOTE}>{t("skills.names_hidden")}</p>}
    </div>
  );
}
