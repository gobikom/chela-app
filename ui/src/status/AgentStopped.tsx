import { useTranslation } from "react-i18next";
import { Notice } from "../ui/Notice";

/** I-L: the bridge never restarts chela on its own, so say what happened and what to do. The bridge's raw reason is diagnostic English and is never shown (rule #21). */
export function AgentStopped({ taskScoped, showHint = true }: {
  taskScoped?: boolean;
  showHint?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Notice role="alert" tone="warn" title={t("stopped.title_plain")}>
      {showHint && <span className="block text-muted">{t(taskScoped ? "stopped.task_hint" : "stopped.hint")}</span>}
    </Notice>
  );
}
