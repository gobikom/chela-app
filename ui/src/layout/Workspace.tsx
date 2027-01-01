import { useId } from "react";
import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import { Helpers } from "./Helpers";
import { Background } from "./Background";
import type { Client } from "../bridge/client";
import { Card } from "../ui/Card";

/**
 * Whether Changed files and the Changes screen list file paths. Off: only counts and fixed lines reach the DOM.
 * Showing a path is a reading of rule #21 (a path counts as content); the owner signed it off (v6 plan Q2 = A), so it
 * is on. Paths stay text: drawn in `<bdi dir="ltr">`, a name that could spoof another is counted as unshown, never drawn.
 */
export const SHOW_PATHS = true;

/** The task's Changed files: what chela's own file tools changed, plus fixed lines for what the list cannot show. Not interactive. */
function ChangedFiles({ showPaths }: { showPaths: boolean }) {
  const { t } = useTranslation();
  const changesTitle = useId();
  const changes = useOwner((s) => s.changes);
  // Read only for all of its life: a task that could write before may have changed files then.
  const readOnly = useOwner((s) => s.taskInfo?.sandbox === "read-only" && !s.taskInfo.wasWritable);
  const allowAll = useOwner((s) => s.taskInfo?.sandbox === "allow-all");
  const total = (changes?.files.length ?? 0) + (changes?.more ?? 0);
  const files = changes?.files ?? [];
  // "Hasn't changed any files" is said only when nothing at all is known to have changed or may have.
  const nothing = total === 0 && !changes?.outside && !changes?.unshown && !changes?.unlisted;
  return (
    <Card as="section" aria-labelledby={changesTitle}>
      <h2 id={changesTitle} className="text-sm font-semibold">{t("workspace.changes.title")}</h2>
      {readOnly ? (
        <p className="mt-2 text-sm text-muted">{t("workspace.changes.read_only")}</p>
      ) : (
        <>
          {/* Announces the count only, never a path. */}
          <p role="status" className="mt-2 text-sm text-muted">
            {total > 0 ? t("workspace.changes.count", { count: total }) : nothing ? t("workspace.changes.empty") : null}
          </p>
          {showPaths && files.length > 0 && (
            <ul role="list" className="mt-2 space-y-1 font-mono text-xs text-muted">
              {files.map((file) => (
                <li key={file} title={file} className="whitespace-pre-wrap [overflow-wrap:anywhere]"><bdi dir="ltr">{file}</bdi></li>
              ))}
            </ul>
          )}
          {(changes || allowAll) && (
            <div className="mt-2 space-y-1 text-sm text-muted">
              {showPaths && changes && changes.more > 0 && <p>{t("workspace.changes.more", { count: changes.more })}</p>}
              {changes?.unlisted && <p>{t("workspace.changes.unlisted")}</p>}
              {changes && changes.outside > 0 && <p>{t("workspace.changes.outside", { count: changes.outside })}</p>}
              {changes && changes.unshown > 0 && <p>{t("workspace.changes.unshown", { count: changes.unshown })}</p>}
              {allowAll && <p data-all-files>{t("workspace.changes.all_files")}</p>}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

/** Right pane for the selected task: Changed files, Helpers, Background, then Warnings (when there are any). */
export function Workspace({ showPaths = SHOW_PATHS, client }: { showPaths?: boolean; client?: Pick<Client, "send"> | null } = {}) {
  const { t } = useTranslation();
  const warningsTitle = useId();
  // chela has no approval channel whenever a Mac task does not ask, which is the normal state and no news there. It is news
  // only for a task that was to ask and cannot (`askUnmet`); with no `task_info` to tell, the line stays.
  const quiet = useOwner((s) => s.taskInfo !== null && !s.taskInfo.askUnmet);
  const all = useOwner((s) => s.activity);
  const activity = quiet ? all.filter((entry) => entry.category !== "approval_channel_unavailable") : all;
  return (
    <aside
      aria-label={t("workspace.label")}
      tabIndex={0}
      className="flex h-full min-w-0 flex-col gap-3.5 overflow-y-auto border-l border-line bg-panel p-4 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2"
    >
      <ChangedFiles showPaths={showPaths} />
      <Helpers />
      <Background client={client} />
      <Card as="section" aria-labelledby={activity.length ? warningsTitle : undefined} className={activity.length ? undefined : "sr-only"}>
        {activity.length > 0 && <h2 id={warningsTitle} className="text-sm font-semibold">{t("workspace.warnings")}</h2>}
        {/* No visible card while empty; keep the same live region for the first addition and through resets. */}
        <ul role="list" aria-live="polite" aria-relevant="additions" aria-atomic="false" className="mt-2 space-y-2 text-sm text-muted">
          {activity.map(({ id, category }) => (
            <li key={id}>{t(`workspace.activity.${category}`)}</li>
          ))}
        </ul>
      </Card>
    </aside>
  );
}
