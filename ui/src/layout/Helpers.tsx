import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOwner } from "../bridge/owner";
import type { Helper } from "../bridge/store";
import { modelLabel, useModelChoice } from "./model-choice";

/** At most this many rows are drawn; the rest are counted. */
export const HELPER_ROWS = 12;

/** Elapsed seconds as m:ss ("0:07", "1:01", "61:05"). */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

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

const STATUS_KEY = {
  running: "running", ok: "done", error: "failed", timeout: "timed_out", interrupted: "stopped", stopped: "stopped", other: "unknown",
} as const satisfies Record<Helper["status"], string>;

/** A decorative mark; the status is always said in words beside it. */
function Mark({ status }: { status: Helper["status"] }) {
  if (status === "running") {
    return <span aria-hidden="true" className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-muted border-t-transparent motion-reduce:animate-none" />;
  }
  const glyph = status === "ok" ? "✓" : status === "error" || status === "timeout" ? "✕" : "•";
  return <span aria-hidden="true" className="inline-block w-3 shrink-0 text-center text-xs">{glyph}</span>;
}

/** Running helpers first, then ended ones; newest first within each. */
function ordered(helpers: Helper[]): Helper[] {
  const rank = (h: Helper) => (h.status === "running" ? 0 : 1);
  return [...helpers].sort((a, b) => rank(a) - rank(b) || b.number - a.number);
}

/** The task's helpers (chela sub-agents): what kind, which model, how it ended and how long it took. Shown only when there is one. */
export function Helpers({ className }: { className?: string }) {
  const { t } = useTranslation();
  const helpers = useOwner((s) => s.helpers);
  const taskModel = useOwner((s) => s.taskInfo?.model ?? null);
  const { models } = useModelChoice();
  const running = helpers.filter((h) => h.status === "running").length;
  const now = useNow(running > 0);
  if (helpers.length === 0) return null;
  const rows = ordered(helpers);
  const shown = rows.slice(0, HELPER_ROWS);
  // A model id is drawn only when it is one this app already knows (offered, or this task's own); any other reads "—".
  const label = (id: string | null) => (id !== null && (id === taskModel || models.some((m) => m.id === id)) ? modelLabel(id) : "—");
  const elapsed = (h: Helper) =>
    h.status === "running" ? (now - h.startedAt) / 1000 : (h.durationSecs ?? ((h.endedAt ?? h.startedAt) - h.startedAt) / 1000);
  return (
    <section aria-labelledby="helpers-title" className={className}>
      <h2 id="helpers-title" className="text-sm font-semibold">{t("workspace.helpers.title")}</h2>
      <p className="mt-2 text-sm text-muted">
        {running > 0 ? t("workspace.helpers.running_count", { count: running }) : t("workspace.helpers.all_finished")}
      </p>
      <ul role="list" className="mt-2 space-y-2 text-sm text-muted">
        {shown.map((h) => (
          <li key={h.number} data-helper={h.status} className="flex items-center gap-2">
            <Mark status={h.status} />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span className="font-medium text-fg">{t(`workspace.helpers.kind.${h.kind}`)}</span>
              {" · "}
              <bdi dir="ltr">{label(h.model)}</bdi>
              {" · "}
              {t(`workspace.helpers.status.${STATUS_KEY[h.status]}`)}
            </span>
            <span className="shrink-0 tabular-nums">{clock(elapsed(h))}</span>
          </li>
        ))}
      </ul>
      {rows.length > shown.length && <p className="mt-2 text-sm text-muted">{t("workspace.helpers.more", { count: rows.length - shown.length })}</p>}
    </section>
  );
}
