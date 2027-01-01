import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import type { Helper } from "../bridge/store";
import { modelLabel, useModelChoice } from "./model-choice";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { HelperModel, HelperName, progressText } from "../chat/HelperCard";
import { STATUS_KEY, clock, helperElapsed } from "../chat/helper-time";

/** At most this many rows are drawn; the rest are counted. */
export const HELPER_ROWS = 12;

export { clock };

/** The UI clock, ticking once per second only while `active`. It feeds plain text, never a live region. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** A decorative mark; the status is always said in words beside it. */
function Mark({ status, working = false }: { status: Helper["status"]; working?: boolean }) {
  if (status === "running" || working) {
    return <span aria-hidden="true" className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-muted border-t-transparent motion-reduce:animate-none" />;
  }
  const glyph = status === "ok" ? "✓" : status === "error" || status === "timeout" ? "✕" : status === "background" ? "→" : "•";
  return <span aria-hidden="true" className="inline-block w-3 shrink-0 text-center text-xs">{glyph}</span>;
}

/** Running helpers first, then ended ones; newest first within each. */
function ordered(helpers: Helper[]): Helper[] {
  const rank = (h: Helper) => (h.status === "running" ? 0 : 1);
  return [...helpers].sort((a, b) => rank(a) - rank(b) || b.number - a.number);
}

/** The task's helpers (chela sub-agents): what kind, which model, how it ended and how long it took. Shown only when there is one. */
export function Helpers() {
  const { t } = useTranslation();
  const helpers = useOwner((s) => s.helpers);
  const background = useOwner((s) => s.background);
  const taskModel = useOwner((s) => s.taskInfo?.model ?? null);
  const steps = useOwner((s) => s.steps);
  const showStep = useOwner((s) => s.showStep);
  const { models } = useModelChoice();
  const running = helpers.filter((h) => h.status === "running").length;
  const agents = new Map<string, number>(background?.state === "ok"
    ? background.items.filter((item) => item.kind === "agent").map((item) => [item.id, item.started_ms] as const)
    : []);
  const working = helpers.filter((h) => h.status === "background" && h.step !== null && agents.has(h.step)).length;
  const active = running + working;
  const now = useNow(active > 0);
  const queued = background?.queued ?? 0;
  if (helpers.length === 0 && queued === 0) return null;
  const rows = ordered(helpers);
  const shown = rows.slice(0, HELPER_ROWS);
  // A model this app lists (offered, or this task's own) reads by its name; any other id reads as it was sent; "—" only with no id.
  const label = (id: string | null) => (id === null ? "—" : id === taskModel || models.some((m) => m.id === id) ? modelLabel(id) : id);
  return (
    <Card as="section" aria-labelledby="helpers-title">
      <h2 id="helpers-title" className="text-sm font-semibold">{t("workspace.helpers.title")}</h2>
      {active > 0 ? (
        <p className="mt-2 text-sm text-muted">
          {t(working > 0 ? "workspace.helpers.working_count" : "workspace.helpers.running_count", { count: active })}
        </p>
      ) : queued === 0 ? (
        <p className="mt-2 text-sm text-muted">{t("workspace.helpers.all_finished")}</p>
      ) : null}
      {shown.length > 0 && (
        <ul role="list" className="mt-2 space-y-2 text-sm text-muted">
          {shown.map((h) => {
            const bgStarted = h.status === "background" && h.step !== null ? agents.get(h.step) : undefined;
            const bgWorking = bgStarted !== undefined;
            return (
            <li key={h.number} data-helper={h.status} className="flex items-center gap-2">
              <Mark status={h.status} working={bgWorking} />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="font-medium text-fg"><HelperName helper={h} /></span>
                {" · "}
                <HelperModel id={h.model} text={label(h.model)} />
                {" · "}
                {bgWorking ? t("workspace.helpers.working_background") : t(`workspace.helpers.status.${STATUS_KEY[h.status]}`)}
                {/* chela's own counts, plain text (never a live region): "7 tools · last: search" */}
                {h.status === "running" && progressText(h, t) !== null && <span data-helper-progress className="block text-xs">{progressText(h, t)}</span>}
                {/* The card of the helper's step, while that step is still in the chat. */}
                {h.step !== null && steps.some((st) => st.id === h.step) && (
                  <span className="mt-0.5 block"><Button variant="ghost" size="sm" className="-ms-2" onClick={() => showStep(h.step!)}>{t("workspace.helpers.show_in_chat")}</Button></span>
                )}
              </span>
              <span className="shrink-0 tabular-nums">{clock(bgStarted !== undefined ? (now - bgStarted) / 1000 : helperElapsed(h, now))}</span>
            </li>
            );
          })}
        </ul>
      )}
      {rows.length > shown.length && <p className="mt-2 text-sm text-muted">{t("workspace.helpers.more", { count: rows.length - shown.length })}</p>}
      {queued > 0 && <p className="mt-2 text-sm text-muted">{t("workspace.helpers.queued", { count: queued })}</p>}
    </Card>
  );
}
