import { useTranslation } from "react-i18next";
import { useStore } from "../bridge/store";

/** Right pane: only "Activity" until the timeline and changed-files views land. */
export function Workspace() {
  const { t } = useTranslation();
  const activity = useStore((s) => s.activity);
  return (
    <aside aria-label={t("workspace.activity")} className="h-full overflow-y-auto border-l border-line bg-panel p-4">
      <h2 className="text-sm font-semibold">{t("workspace.activity")}</h2>
      {activity.length === 0 ? (
        <p className="mt-2 text-sm text-muted">{t("workspace.empty")}</p>
      ) : (
        <ul className="mt-2 space-y-2 text-sm text-muted">
          {activity.map((category, index) => (
            <li key={index}>{t(`workspace.activity.${category}`)}</li>
          ))}
        </ul>
      )}
    </aside>
  );
}
