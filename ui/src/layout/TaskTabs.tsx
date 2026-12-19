import { useMemo } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import { useChangesRegistry, useSection } from "./AppShell";
import { Icon } from "../ui/icons";
import { TipButton } from "../ui/Tooltip";
import { usePaletteTasks } from "./Palette";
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
  const { state, folder, data, readOnly, preview, openPreview } = report;
  useChangesRegistry(useMemo(() => [{ id: "cli", number: 1, folder, state, changes: data, readOnly, preview, openPreview }], [folder, state, data, readOnly, preview, openPreview]));
  const stateLabel = useStateLabel();
  const tabTitle = useTabTitle();
  const { attention } = report;
  const title = tabTitle(1, report.folder);
  const words = stateLabel(report.state);
  usePaletteTasks([{ id: "cli", title, titleDetail: folder, state: words, select: () => { show("tasks"); setTimeout(() => document.getElementById(CLI_TAB)?.focus(), 0); } }]);
  const content = (
    <>
      <div role="tablist" aria-label={t("tabs.label")} className="flex min-w-0 gap-1">
        <button role="tab" type="button" id={CLI_TAB} aria-controls={CLI_PANEL}
          aria-selected={visible} title={`${title} — ${words}`} onClick={() => show("tasks")}
          className={`flex min-h-[34px] max-w-[230px] shrink-0 items-center gap-2 whitespace-nowrap rounded-[9px] px-3 text-13 font-medium hover:bg-ctl hover:text-fg ${visible ? "bg-ctl-h text-fg shadow-[inset_0_-2px_0_hsl(var(--accent))]" : "text-muted"}`}>
          <StatusIcon state={report.state} />
          <span className="min-w-0 truncate">{title}</span>
          {report.state === "starting" && <span aria-hidden="true" className="shrink-0 text-11 text-muted">{words}</span>}
          <span className="sr-only">{`, ${words}`}</span>
        </button>
      </div>
      <TipButton data-task-action="new" label={t("tabs.new")} reason={t("tabs.reason.single")} side="below-start"
        className="grid h-[30px] w-[30px] shrink-0 cursor-not-allowed place-items-center rounded-lg text-dim">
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
