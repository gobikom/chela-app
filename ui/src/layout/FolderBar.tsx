import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { spoofable } from "../bridge/management";
import { useOwner } from "../bridge/owner";
import { AllowAllChip } from "./AllowAll";
import { basename } from "./folder";

const NARROW = "(max-width: 800px)";
function subscribe(notify: () => void) {
  const query = window.matchMedia?.(NARROW);
  query?.addEventListener?.("change", notify);
  return () => query?.removeEventListener?.("change", notify);
}
const narrowNow = () => window.matchMedia?.(NARROW).matches ?? false;

/**
 * "Folder: ~/Downloads · Edits in folder": where the visible task works and how much it may change, from
 * its own `task_info` frame. Plain text (not a live region, not focusable); nothing until the frame arrives.
 * Full access is also named in words, never by colour alone. A folder with control or invisible characters
 * is not drawn (it could be spoofed); at narrow widths the label is for screen readers only and the
 * folder shows as its last segment, with the full path in the title.
 */
export function FolderBar() {
  const { t } = useTranslation();
  const info = useOwner((s) => s.taskInfo);
  const narrow = useSyncExternalStore(subscribe, narrowNow, () => false);
  if (!info) return null;
  const level = info.sandbox === null ? null : t(`safety.short.${info.sandbox}`);
  const folder = info.folder;
  // A name that could spoof (rule #21) shows a fixed label, never the text.
  const hidden = spoofable(folder);
  return (
    <p data-folder-bar data-unshown={hidden || undefined} title={hidden ? undefined : folder} className={`flex min-w-0 max-w-[calc(100%-40px)] ${info.sandbox === "allow-all" ? "items-center" : "items-baseline"} gap-x-1 whitespace-nowrap text-12.5 text-muted max-[720px]:max-w-full max-[720px]:flex-wrap max-[720px]:whitespace-normal`}>
      <span className={narrow ? "sr-only" : "shrink-0"}>{t("folder.bar")}</span>
      {" "}
      <span className="min-w-0 truncate text-fg max-[720px]:max-w-full">{hidden ? t("ctx.folder_unshown") : <bdi dir="ltr">{narrow ? basename(folder) : folder}</bdi>}</span>
      {level !== null && " "}
      {info.sandbox === "allow-all" ? <AllowAllChip className="shrink-0" /> : level !== null && (
        <span className={`shrink-0 max-[720px]:shrink ${info.sandbox === "danger-full-access" ? "text-warn" : ""}`}>
          {`· ${level}`}
        </span>
      )}
      {info.askCommands && " "}
      {info.askCommands && <span className="shrink-0 max-[720px]:shrink">{`· ${t("safety.ask")}`}</span>}
    </p>
  );
}
