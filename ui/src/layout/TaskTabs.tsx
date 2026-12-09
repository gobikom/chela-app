import { useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useTaskAttention } from "../bridge/attention";
import { useOwner } from "../bridge/owner";
import type { Connection } from "../bridge/store";
import { TabLabel, dotClass } from "./AttentionChip";
import { useSection } from "./AppShell";

// Tab dot colour only; the connection is also announced as text by the chat status line.
const CONNECTION_DOT: Record<Connection, string> = {
  open: "bg-accent", connecting: "bg-muted", closed: "bg-muted", failed: "bg-warn", terminal: "bg-warn",
};
/** The CLI page has one task: its tab and the tabpanel (App.tsx) point at each other. */
export const CLI_TAB = "tab-cli";
export const CLI_PANEL = "panel-cli";
const TAB = "flex items-center gap-2 rounded-md px-3 py-1.5 text-sm";

/** One task per launch (decision Q5): the second tab is a visible, disabled promise. */
export function TaskTabs() {
  const { t } = useTranslation();
  const connection = useOwner((s) => s.connection);
  const { section } = useSection();
  // Visible = the task is what is on screen. A connection that is open already means the socket exists.
  const visible = section === "tasks";
  const attention = useTaskAttention(visible, true);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  // APG roving arrows: focus may land on the disabled "+ New task" tab (it stays out of the Tab order, and does nothing).
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const at = tabs.current.findIndex((tab) => tab === document.activeElement);
    if (at < 0) return;
    const last = tabs.current.length - 1;
    const next = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs.current[next]?.focus();
  };
  return (
    <>
    <div role="tablist" aria-label={t("tabs.label")} onKeyDown={onKeyDown} className="flex gap-1">
      <button role="tab" ref={(el) => { tabs.current[0] = el; }} id={CLI_TAB} aria-controls={CLI_PANEL} aria-selected="true"
        className={`${TAB} bg-raised font-semibold text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent`}>
        <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${dotClass(attention, CONNECTION_DOT[connection])}`} />
        <TabLabel text={t("tabs.task")} attention={attention} />
      </button>
      <button
        role="tab"
        ref={(el) => { tabs.current[1] = el; }}
        aria-selected="false"
        aria-disabled="true"
        tabIndex={-1}
        title={t("tabs.soon")}
        className={`${TAB} cursor-not-allowed text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent`}
      >
        + {t("tabs.new")}
      </button>
    </div>
    {/* A sibling of the tablist (it may hold only tabs), outside TaskView so Settings does not hide it. */}
    <div role="status" className="sr-only">
      {attention && !visible && <p key={attention}>{t(`attention.announce.${attention}`, { number: 1 })}</p>}
    </div>
    </>
  );
}
