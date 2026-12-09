import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";

/**
 * "Folder: ~/Downloads · Edits in folder": where the visible task works and how much it may change, from
 * its own `task_info` frame. Plain text (not a live region, not focusable); nothing until the frame arrives.
 * Full access is also named in words, never by colour alone.
 */
export function FolderBar() {
  const { t } = useTranslation();
  const info = useOwner((s) => s.taskInfo);
  if (!info) return null;
  const level = info.sandbox === null ? null : t(`safety.short.${info.sandbox}`);
  return (
    <p data-folder-bar title={info.folder} className="ms-auto flex min-w-0 max-w-[60%] items-baseline gap-1 whitespace-nowrap text-sm text-muted">
      <span className="shrink-0">{t("folder.bar")}</span>{" "}
      <span className="min-w-0 truncate text-fg">{info.folder}</span>
      {level !== null && " "}
      {level !== null && (
        <span className={`shrink-0 ${info.sandbox === "danger-full-access" ? "text-warn" : ""}`}>
          {`· ${level}`}
        </span>
      )}
    </p>
  );
}
