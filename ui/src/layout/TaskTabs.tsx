import { useMemo } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { useChangesRegistry, useSection } from "./AppShell";
import { iconButtonClasses } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { TASK_TAB_LIST, taskTabClass } from "../ui/taskTab";
import { TipButton } from "../ui/Tooltip";
import { usePaletteTasks } from "./Palette";
import { AllowAllIcon } from "./AllowAll";
import { unsafeTitle } from "./drawable";
import { StatusIcon, useStateLabel, useTabTitle, useTaskReport } from "./TaskStatus";

/** The CLI page has one task: its tab and the tabpanel (App.tsx) point at each other. */
export const CLI_TAB = "tab-cli";
export const CLI_PANEL = "panel-cli";

/** One task per launch (decision Q5): the "New task" button next to the tab is visible and disabled. Drawn in the header's slot. */
export function TaskTabs({ client = null }: { client?: Client | null } = {}) {
  const { t } = useTranslation();
  const { section, headerSlot, show } = useSection();
  // Visible = the task is what is on screen. A connection that is open already means the socket exists.
  const visible = section === "tasks";
  const report = useTaskReport(visible, true, null, client);
  const { state, folder, data, readOnly, allowAll, preview, openPreview } = report;
  useChangesRegistry(useMemo(() => [{ id: "cli", number: 1, folder, state, changes: data, readOnly, allowAll, preview, openPreview }], [folder, state, data, readOnly, allowAll, preview, openPreview]));
  const stateLabel = useStateLabel();
  const tabTitle = useTabTitle();
  const { attention } = report;
  const title = tabTitle(1, folder);
  const words = stateLabel(report.state);
  const chatName = report.firstTitle != null && !unsafeTitle(report.firstTitle) ? report.firstTitle : null;
  const label = chatName ?? title;
  const accessible = chatName === null ? title : t("tabs.chat_name", { number: 1, title: `\u2068${chatName}\u2069` });
  usePaletteTasks([{ id: "cli", title: accessible, titleDetail: chatName ?? folder, searchContext: folder ?? undefined, state: words, select: () => { show("tasks"); setTimeout(() => document.getElementById(CLI_TAB)?.focus(), 0); } }]);
  const content = (
    <>
      <div role="tablist" aria-label={t("tabs.label")} className={`flex min-w-0 gap-1 ${TASK_TAB_LIST}`}>
        <TipButton role="tab" type="button" id={CLI_TAB} aria-controls={CLI_PANEL}
          aria-selected={visible} aria-label={[accessible, allowAll ? t("safety.short.allow-all") : null, words].filter(Boolean).join(", ")}
          title={[`\u2068${label}\u2069`, allowAll ? t("safety.short.allow-all") : null, words].filter(Boolean).join(" — ")} onActivate={() => show("tasks")}
          label={allowAll ? t("safety.short.allow-all") : undefined} portalTip side="below-start"
          className={taskTabClass(visible)}>
          <StatusIcon state={report.state} />
          <bdi dir="auto" className="page-tab-label min-w-0 truncate" data-label={label}>{label}</bdi>
          {allowAll && <AllowAllIcon described />}
          {report.state === "starting" && <span aria-hidden="true" className="shrink-0 text-11 text-muted">{words}</span>}
        </TipButton>
      </div>
      <TipButton data-task-action="new" label={t("tabs.new")} reason={t("tabs.reason.single")} side="below-start"
        className={iconButtonClasses("cursor-not-allowed")}>
        <Icon name="plus" size={16} />
        <span className="sr-only">{t("tabs.new")}</span>
      </TipButton>
    </>
  );
  return (
    <>
      {headerSlot ? createPortal(content, headerSlot) : <div className="flex items-center gap-1.5 px-3 py-2">{content}</div>}
      {/* A sibling of the tablist (it may hold only tabs), outside TaskView so Settings does not hide it. */}
      <div role="status" className="sr-only">
        {attention && !visible && <p key={attention}>{t(`attention.announce.${attention}`, { number: 1 })}</p>}
      </div>
    </>
  );
}
