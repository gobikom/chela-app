import { useTranslation } from "react-i18next";

/** One task per launch (decision Q5): the second tab is a visible, disabled promise. */
export function TaskTabs() {
  const { t } = useTranslation();
  return (
    <div role="tablist" className="flex gap-1 border-b border-line bg-panel px-3 pt-2">
      <button role="tab" aria-selected="true" className="rounded-t-md border border-b-0 border-line bg-bg px-4 py-2 text-sm font-semibold">
        {t("tabs.task")}
      </button>
      <button
        role="tab"
        aria-selected="false"
        aria-disabled="true"
        title={t("tabs.soon")}
        className="cursor-not-allowed rounded-t-md px-4 py-2 text-sm text-muted"
      >
        + {t("tabs.new")}
      </button>
    </div>
  );
}
