import { useTranslation } from "react-i18next";
import { useVisibleTask } from "../bridge/visible-task";
import { NOTE, SECTION } from "./screen";

/** Fixed display strings, never translated and never read by the app. The chela file is shown only when this chela reports
 * its own instruction layer (feature detection); older chela keeps Claude Code's shared file. The app does not know
 * CHELA_HOME, so this is the default location, not a resolved path. */
export const CLAUDE_GLOBAL_FILE = "~/.claude/CLAUDE.md";
export const CHELA_GLOBAL_FILE = "~/.chela/instructions.md";

/** Read-only: where chela looks for standing instructions. The app neither reads nor writes these files. */
export function Instructions() {
  const { t } = useTranslation();
  const rows = useVisibleTask().info?.instructions ?? null;
  const own = rows?.some((row) => row.kind === "chela") ?? false;
  return (
    <div>
      <p className="text-13 text-muted">{t("instructions.intro")}</p>
      <h2 className={SECTION}>{t("instructions.global_title")}</h2>
      <p className="text-sm">{t(own ? "instructions.global_chela" : "instructions.global")}</p>
      <p className="mt-2"><code className="rounded-md border border-line bg-bg px-2 py-1 font-mono text-xs text-fg">{own ? CHELA_GLOBAL_FILE : CLAUDE_GLOBAL_FILE}</code></p>
      <p className={NOTE}>{t("instructions.edit_any")}</p>
      {rows && (
        <>
          <h2 className={SECTION}>{t("instructions.loaded_title")}</h2>
          <ul className="divide-y divide-row-line overflow-hidden rounded-xl border border-card-line bg-card text-sm">
            {rows.map((row) => (
              <li key={row.kind} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2">
                <span>{t(`instructions.kind_${row.kind}`)}</span>
                <span className="text-xs text-muted">
                  {row.loaded ? t("instructions.state_loaded") : t("instructions.state_not_loaded")}
                  {row.loaded && ` · ${t("instructions.files", { count: row.file_count })}`}
                  {row.deduplicated && ` · ${t("instructions.dedup")}`}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      <h2 className={SECTION}>{t("instructions.folder_title")}</h2>
      <p className="text-sm">{t("instructions.folder")}</p>
      <h2 className={SECTION}>{t("instructions.good_title")}</h2>
      <p className="text-sm">{t("instructions.applies")}</p>
      <p className="text-sm">{t("instructions.limit")}</p>
      <p className={NOTE}>{t("instructions.cant_edit")}</p>
    </div>
  );
}
