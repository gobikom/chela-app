import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { type ConnectorList, listConnectors } from "../bridge/desktop";
import { useVisibleTask } from "../bridge/visible-task";
import { CopyCommand } from "../ui/CopyCommand";
import { NameList } from "./NameList";
import { BOX, NOTE, SECTION } from "./screen";

/**
 * Rule #21: connector names are user-written. The desktop now reads them from `chela mcp list --json` (#223) and keeps
 * only checked names, but showing them needs the owner's sign-off, so this stays off until then. While it is off the
 * desktop is not even asked. Tests force it through the `showNames` prop.
 */
export const SHOW_CONNECTOR_NAMES = false;
/** Lists the user's connectors in their own terminal. A constant: `chela mcp add` needs secrets, so it is never offered. */
const LIST_COMMAND = "chela mcp list";

/** Read-only: how many connectors were connected for the visible task, and where they are set up. No names, no toggles. */
export function Connectors({ showNames = SHOW_CONNECTOR_NAMES, load = listConnectors }: {
  showNames?: boolean; load?: () => Promise<ConnectorList | null>;
} = {}) {
  const { t } = useTranslation();
  const { info } = useVisibleTask();
  const count = info?.connectors ?? null;
  // `null`: not read yet, or the desktop could not list them (an older chela, a failed run): counts only, no error.
  const [names, setNames] = useState<ConnectorList | null>(null);
  useEffect(() => {
    if (!showNames) { setNames(null); return; }
    let live = true;
    void load().then((list) => { if (live) setNames(list); });
    return () => { live = false; };
  }, [showNames, load]);
  return (
    <div>
      <p className="text-13 text-muted">{t("connectors.intro")}</p>
      <h2 className={SECTION}>{t("connectors.this_task")}</h2>
      <div className={BOX}>
        <p className="font-semibold">
          {count === null ? t("connectors.unknown") : count === 0 ? t("connectors.count_zero") : t("connectors.count", { count })}
        </p>
      </div>
      {showNames && names && (names.items.length > 0 || names.hidden > 0) && (
        <>
          <h2 className={SECTION}>{t("connectors.names_title")}</h2>
          <NameList rows={names.items.map((item) => ({
            key: item.name, name: item.name,
            note: [item.kind === "stdio" ? t("connectors.kind_stdio") : item.kind === "http" ? t("connectors.kind_http") : null,
              item.enabled ? t("connectors.state_on") : t("connectors.state_off")].filter(Boolean).join(" · "),
          }))} />
          {names.hidden > 0 && <p className={NOTE}>{t("connectors.hidden", { count: names.hidden })}</p>}
        </>
      )}
      <h2 className={SECTION}>{t("connectors.setup_title")}</h2>
      <p className="mb-2 text-sm">{t("connectors.setup")}</p>
      <CopyCommand command={LIST_COMMAND} />
      <h2 className={SECTION}>{t("connectors.memory_title")}</h2>
      <p className="text-sm">{t("connectors.memory")}</p>
      <p className={NOTE}>{t("connectors.cant_manage")}</p>
    </div>
  );
}
