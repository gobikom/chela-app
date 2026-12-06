import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";

/** Right pane: only "Activity" until the timeline and changed-files views land. */
export function Workspace() {
  const { t } = useTranslation();
  const activity = useOwner((s) => s.activity);
  return (
    <aside
      aria-label={t("workspace.activity")}
      tabIndex={0}
      className="h-full overflow-y-auto border-l border-line bg-panel p-4 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2"
    >
      <h2 className="text-sm font-semibold">{t("workspace.activity")}</h2>
      {activity.length === 0 && <p className="mt-2 text-sm text-muted">{t("workspace.empty")}</p>}
      {/* Keep the live region mounted across empty states and retain each occurrence on eviction and translation. */}
      <ul role="list" aria-live="polite" aria-relevant="additions" aria-atomic="false" className="mt-2 space-y-2 text-sm text-muted">
        {activity.map(({ id, category }) => (
          <li key={id}>{t(`workspace.activity.${category}`)}</li>
        ))}
      </ul>
    </aside>
  );
}
