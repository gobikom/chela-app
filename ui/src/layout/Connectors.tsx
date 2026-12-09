import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import { CopyCommand } from "../ui/CopyCommand";
import { useHeadingFocus } from "./AppShell";
import { BOX, NOTE, SECTION, Screen } from "./screen";

/** Rule #21: connector names are user-written. No checked data path exists yet, so this stays off. */
export const SHOW_CONNECTOR_NAMES = false;
/** Lists the user's connectors in their own terminal. A constant: `chela mcp add` needs secrets, so it is never offered. */
const LIST_COMMAND = "chela mcp list";

/** Read-only: how many connectors were connected for the visible task, and where they are set up. No names, no toggles. */
export function Connectors() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const { info } = useVisibleTask();
  const count = info?.connectors ?? null;
  return (
    <Screen title={t("connectors.title")} intro={t("connectors.intro")} heading={heading}>
      <h2 className={SECTION}>{t("connectors.this_task")}</h2>
      <div className={BOX}>
        <p className="font-semibold">
          {count === null ? t("connectors.unknown") : count === 0 ? t("connectors.count_zero") : t("connectors.count", { count })}
        </p>
      </div>
      <h2 className={SECTION}>{t("connectors.setup_title")}</h2>
      <p className="mb-2 text-sm">{t("connectors.setup")}</p>
      <CopyCommand command={LIST_COMMAND} />
      <h2 className={SECTION}>{t("connectors.memory_title")}</h2>
      <p className="text-sm">{t("connectors.memory")}</p>
      <p className={NOTE}>{t("connectors.cant_manage")}</p>
    </Screen>
  );
}
