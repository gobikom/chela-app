import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import type { Connection } from "../bridge/store";

// Tab dot colour only; the connection is also announced as text by the chat status line.
const CONNECTION_DOT: Record<Connection, string> = {
  open: "bg-accent", connecting: "bg-muted", closed: "bg-muted", failed: "bg-warn", terminal: "bg-warn",
};
const TAB = "flex items-center gap-2 rounded-md px-3 py-1.5 text-sm";

/** One task per launch (decision Q5): the second tab is a visible, disabled promise. */
export function TaskTabs() {
  const { t } = useTranslation();
  const connection = useOwner((s) => s.connection);
  return (
    <div role="tablist" className="flex gap-1">
      <button role="tab" aria-selected="true"
        className={`${TAB} bg-raised font-semibold text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent`}>
        <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${CONNECTION_DOT[connection]}`} />
        {t("tabs.task")}
      </button>
      <button
        role="tab"
        aria-selected="false"
        aria-disabled="true"
        title={t("tabs.soon")}
        className={`${TAB} cursor-not-allowed text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent`}
      >
        + {t("tabs.new")}
      </button>
    </div>
  );
}
