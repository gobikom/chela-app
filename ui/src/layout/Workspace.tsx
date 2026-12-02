import { useTranslation } from "react-i18next";

/** Right pane: only "Activity" until the timeline and changed-files views land. */
export function Workspace() {
  const { t } = useTranslation();
  return (
    <aside aria-label={t("workspace.activity")} className="h-full overflow-y-auto border-l border-line bg-panel p-4">
      <h2 className="text-sm font-semibold">{t("workspace.activity")}</h2>
      <p className="mt-2 text-sm text-muted">{t("workspace.empty")}</p>
    </aside>
  );
}
