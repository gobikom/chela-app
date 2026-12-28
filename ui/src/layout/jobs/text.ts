import type { TFunction } from "i18next";
import type { Job, JobStatus, ListState, Problem, Reason, Summary } from "../../bridge/job-lists";
import { spoofable } from "../../bridge/management";
import { basename } from "../folder";

/** The folder's last part, or a fixed line when its name could be read as something else. */
export const folderLabel = (folder: string, t: TFunction) => {
  const name = basename(folder);
  return spoofable(name) ? t("ctx.folder_unshown") : name;
};

export const atOnceLabel = (n: number, t: TFunction) => (n === 1 ? t("jobs.create.one") : t("jobs.create.n", { n }));

type Tone = "neutral" | "accent" | "warn" | "bad" | "ok";
/** Tone and glyph of one job status; the word beside the glyph carries the meaning. */
export const STATUS: Record<JobStatus, { tone: Tone; glyph: string }> = {
  queued: { tone: "neutral", glyph: "○" },
  active: { tone: "accent", glyph: "◐" },
  done: { tone: "ok", glyph: "✓" },
  failed: { tone: "bad", glyph: "✕" },
  stuck: { tone: "bad", glyph: "✕" },
  cancelled: { tone: "neutral", glyph: "⊘" },
  waiting: { tone: "warn", glyph: "!" },
  interrupted: { tone: "warn", glyph: "!" },
  restarting: { tone: "accent", glyph: "◌" },
  cancelling: { tone: "neutral", glyph: "◌" },
  unknown: { tone: "neutral", glyph: "?" },
};
export const statusLabel = (status: JobStatus, t: TFunction) => t(`jobs.st.${status}`);

export const reasonText = (reason: Reason, t: TFunction) => t(`jobs.fail.${reason}`);
export const problemText = (problem: Problem, t: TFunction) => t(`jobs.problem.${problem}`);

/** "At least" a price is rounded down, to a size that does not turn a small one into nothing or into more. */
export function priceText(usd: number | null, partial: boolean, t: TFunction) {
  if (usd === null || usd <= 0) return t("jobs.done.noprice");
  if (!partial) return `US$ ${usd.toFixed(2)}`;
  const scale = usd < 0.01 ? 10_000 : 100;
  const least = Math.floor(usd * scale + 1e-6) / scale;
  // Under the smallest amount shown there is no figure to give.
  return least > 0 ? t("jobs.done.atleast", { price: `US$ ${least.toFixed(scale === 100 ? 2 : 4)}` }) : t("jobs.done.noprice");
}

/** "Finished", and what of it was not done. */
function finishedLabel(list: Summary, t: TFunction) {
  return [
    t("jobs.lists.finished"),
    list.failed > 0 && t("jobs.lists.failed", { n: list.failed }),
    list.cancelled > 0 && t("jobs.lists.cancelled", { n: list.cancelled }),
  ].filter(Boolean).join(" · ");
}

/** The one badge of a list in the overview. */
export function listBadge(list: Summary, t: TFunction): { tone: Tone; label: string } {
  const by: Record<ListState, { tone: Tone; label: string }> = {
    running: { tone: "accent", label: t("jobs.run.running") },
    waiting: { tone: "warn", label: t("jobs.lists.ok", { n: list.waiting }) },
    stopped: { tone: "neutral", label: t("jobs.lists.stopped") },
    finished: { tone: list.failed > 0 ? "warn" : "ok", label: finishedLabel(list, t) },
    elsewhere: { tone: "accent", label: t("jobs.lists.elsewhere") },
    unknown: { tone: "neutral", label: t("jobs.lists.unknown") },
    unreadable: { tone: "bad", label: t("jobs.lists.unreadable") },
  };
  return by[list.state];
}

const CANCELLABLE: readonly JobStatus[] = ["queued", "active", "waiting", "stuck", "interrupted", "restarting"];
export const cancellable = (job: Job) => CANCELLABLE.includes(job.status);

export const count = (jobs: readonly Job[], ...status: JobStatus[]) => jobs.filter((job) => status.includes(job.status)).length;
