import { useTranslation } from "react-i18next";
import { useHeadingFocus, useSection } from "./AppShell";
import { Page } from "./screen";

/**
 * Changes (stub): the rail's slot is live, the page says how many files changed across the open tasks and that the
 * full list is not here yet. The per-file list, filters and undo belong to the Changes batch (they need data chela
 * does not send); nothing here pretends otherwise.
 */
export function Changes() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const { changesCount } = useSection();
  return (
    <Page title={t("changes.title")} intro={t("changes.intro")} heading={heading}>
      <div className="rounded-2xl border border-line bg-card px-4 py-3 text-sm">
        <p role="status" className="font-semibold">{changesCount > 0 ? t("changes.total", { count: changesCount }) : t("changes.none")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2.5 rounded-[14px] border border-dashed border-line2 px-4 py-3 text-text2">
        <span className="rounded-full bg-ctl-h px-[9px] py-0.5 text-xs font-semibold">{t("tabs.soon")}</span>
        <span className="text-muted">{t("changes.soon")}</span>
      </div>
    </Page>
  );
}
