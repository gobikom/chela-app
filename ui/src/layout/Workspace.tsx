import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import { listable } from "./changes-data";

/**
 * Whether Changed files and the Changes screen list file paths. Off: only counts and fixed lines reach the DOM.
 * Showing a path is a reading of rule #21 (a path counts as content); the owner signed it off (v6 plan Q2 = A), so it
 * is on. Paths stay text: drawn in `<bdi dir="ltr">`, a name that could spoof another is counted as unshown, never drawn.
 */
export const SHOW_PATHS = true;

/** v6 card tokens (`.card`): the right pane's sections. */
const CARD = "rounded-2xl border border-line bg-card p-3.5";

/** The task's Changed files: what chela's own file tools changed, plus fixed lines for what the list cannot show. Not interactive. */
function ChangedFiles({ showPaths }: { showPaths: boolean }) {
  const { t } = useTranslation();
  const changes = useOwner((s) => s.changes);
  const readOnly = useOwner((s) => s.taskInfo?.sandbox === "read-only");
  const total = (changes?.files.length ?? 0) + (changes?.more ?? 0);
  const { files, hidden } = changes ? listable(changes) : { files: [], hidden: 0 };
  // "Hasn't changed any files" is said only when nothing at all is known to have changed or may have.
  const nothing = total === 0 && !changes?.outside && !changes?.unshown && !changes?.unlisted;
  return (
    <section aria-labelledby="changes-title" className={CARD}>
      <h2 id="changes-title" className="text-sm font-semibold">{t("workspace.changes.title")}</h2>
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
          {changes && (
            <div className="mt-2 space-y-1 text-sm text-muted">
              {showPaths && changes.more > 0 && <p>{t("workspace.changes.more", { count: changes.more })}</p>}
              {changes.unlisted && <p>{t("workspace.changes.unlisted")}</p>}
              {changes.outside > 0 && <p>{t("workspace.changes.outside", { count: changes.outside })}</p>}
              {changes.unshown + (showPaths ? hidden : 0) > 0 && <p>{t("workspace.changes.unshown", { count: changes.unshown + (showPaths ? hidden : 0) })}</p>}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Right pane for the selected task: Changed files above Activity. */
export function Workspace({ showPaths = SHOW_PATHS }: { showPaths?: boolean } = {}) {
  const { t } = useTranslation();
  const activity = useOwner((s) => s.activity);
  return (
    <aside
      aria-label={t("workspace.label")}
      tabIndex={0}
      className="flex h-full min-w-0 flex-col gap-3.5 overflow-y-auto border-l border-line bg-panel p-4 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2"
    >
      <ChangedFiles showPaths={showPaths} />
      <section aria-labelledby="activity-title" className={CARD}>
        <h2 id="activity-title" className="text-sm font-semibold">{t("workspace.activity")}</h2>
        {activity.length === 0 && <p className="mt-2 text-sm text-muted">{t("workspace.empty")}</p>}
        {/* Keep the live region mounted across empty states and retain each occurrence on eviction and translation. */}
        <ul role="list" aria-live="polite" aria-relevant="additions" aria-atomic="false" className="mt-2 space-y-2 text-sm text-muted">
          {activity.map(({ id, category }) => (
            <li key={id}>{t(`workspace.activity.${category}`)}</li>
          ))}
        </ul>
      </section>
    </aside>
  );
}
