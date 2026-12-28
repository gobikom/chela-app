import { desktopInvoke, type NotifyLang } from "./desktop";

/**
 * Job lists, desktop only (`job_lists` in desktop/src-tauri/src/job_lists.rs). The host keeps the lists and runs chela; the page
 * sends list ids and job numbers, never a file path or a command (a new list's work folder is chosen as a chat's is). It reads a
 * closed reply; anything else is `failed`. Job text is not kept in a module variable, browser storage or a log (rule #21).
 */

export const AVAILABILITY = ["ready", "unsupported", "no_chela", "old_chela", "read_only"] as const;
export type Availability = (typeof AVAILABILITY)[number];
export const LIST_STATES = ["running", "stopped", "waiting", "finished", "unknown", "elsewhere", "unreadable"] as const;
export type ListState = (typeof LIST_STATES)[number];
export const DRIVER_STATES = ["none", "starting", "running", "stopping"] as const;
export type DriverState = (typeof DRIVER_STATES)[number];
export const STOP_CAUSES = ["closed", "stopped", "ended"] as const;
export type StopCause = (typeof STOP_CAUSES)[number];
export const RUN_PROBLEMS = ["busy_elsewhere", "could_not_run", "folder_settings"] as const;
export type RunProblem = (typeof RUN_PROBLEMS)[number];
export const JOB_STATUSES = ["queued", "active", "done", "failed", "cancelled", "waiting", "stuck", "interrupted", "restarting", "cancelling", "unknown"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const REASONS = ["stopped", "cancelled", "refused", "gate_denied", "model_unavailable", "provider_auth", "token_expired", "credits_exhausted", "context_exhausted", "policy_capability_denied", "ended_early", "other"] as const;
export type Reason = (typeof REASONS)[number];
export const PROBLEMS = ["invalid", "too_many_jobs", "job_too_big", "list_too_big", "too_many_lists", "folder_missing", "folder_not_allowed", "folder_shared", "folder_unavailable",
  "folder_settings", "model_unavailable", "sign_in", "start_failed", "save_failed", "read_only", "no_chela", "old_chela", "not_found", "running", "not_confirmed", "still_open", "failed"] as const;
export type Problem = (typeof PROBLEMS)[number];

export const HELPERS = ["general", "explore"] as const;
export type Helper = (typeof HELPERS)[number];
export const AT_ONCE = [1, 2, 4] as const;
export type AtOnce = (typeof AT_ONCE)[number];

/** The host's limits, so the form can say them before asking. The host checks again. */
export const MAX_JOBS = 500;
export const MAX_JOB_BYTES = 64 * 1024;
export const MAX_LIST_BYTES = 1024 * 1024;
export const MAX_NAME = 200;

export type Summary = { id: string; name: string; folder: string; state: ListState; total: number; done: number; failed: number; cancelled: number; waiting: number;
  /** Another read may still find a run from before: keep reading. */
  checking: boolean;
};
export type Job = { n: number; text: string; status: JobStatus; reason: Reason | null };
export type Detail = {
  id: string; name: string; folder: string; model: string; helper: Helper; atOnce: number;
  state: ListState; driver: DriverState; stopCause: StopCause | null; runProblem: RunProblem | null;
  /** The app's own check, made at this read: Continue would be refused for the folder. */
  folderRefused: boolean;
  jobs: Job[]; tokens: number; usd: number | null;
  /** chela priced only some of the work: `usd` is the least it was. */
  usdPartial: boolean;
  /** A job was stopped or cancelled after it had started. */
  cutShort: boolean;
  /** As `Summary.checking`. */
  checking: boolean;
};
export const SHORTENED = ["kept", "lost"] as const;
/** chela keeps only the start of a long answer: whether it has the rest. */
export type Shortened = (typeof SHORTENED)[number];
export type NewList = { name: string; folder: string; model: string | null; helper: Helper; atOnce: AtOnce; jobs: string[]; lang: NotifyLang };

type Request =
  | { action: "status" }
  | { action: "list" }
  | { action: "create"; name: string; folder: string; model: string | null; helper: Helper; at_once: AtOnce; jobs: string[]; lang: NotifyLang }
  | { action: "detail" | "stop" | "drop"; id: string }
  | { action: "remove"; id: string; anyway?: true }
  | { action: "folder"; folder: string }
  | { action: "continue"; id: string; lang: NotifyLang }
  | { action: "answer" | "cancel" | "deny"; id: string; job: number };

export type Failed = { problem: Problem };
export const failed = (reply: unknown): reply is Failed => typeof reply === "object" && reply !== null && "problem" in reply;
const FAILED: Failed = { problem: "failed" };

type Raw = Record<string, unknown>;
const object = (value: unknown): Raw | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : null);
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
const word = <T extends string>(all: readonly T[], value: unknown): T | null => (all.includes(value as T) ? (value as T) : null);

/** One call. `null`-free: a reply that is not the expected outcome is a problem. */
async function call(request: Request, outcome: string): Promise<Raw | Failed> {
  const invoke = desktopInvoke();
  if (!invoke) return FAILED;
  try {
    const reply = object(await invoke("job_lists", { request }));
    if (reply?.outcome === outcome) return reply;
    if (reply?.outcome === "problem") return { problem: word(PROBLEMS, reply.code) ?? "failed" };
    return FAILED;
  } catch {
    return FAILED;
  }
}

/** Whether job lists can be offered. Anything unreadable is `unsupported`, so nothing is shown that may not work. */
export async function jobListsStatus(): Promise<Availability> {
  const reply = await call({ action: "status" }, "status");
  return failed(reply) ? "unsupported" : word(AVAILABILITY, reply.availability) ?? "unsupported";
}

function summary(value: unknown): Summary | null {
  const raw = object(value);
  if (!raw) return null;
  const id = text(raw.id), name = text(raw.name), folder = text(raw.folder), state = word(LIST_STATES, raw.state);
  const total = count(raw.total), done = count(raw.done), bad = count(raw.failed), cancelled = count(raw.cancelled), waiting = count(raw.waiting);
  if (id === null || name === null || folder === null || state === null || total === null || done === null || bad === null || cancelled === null || waiting === null) return null;
  return { id, name, folder, state, total, done, failed: bad, cancelled, waiting, checking: raw.checking === true };
}

export async function jobLists(): Promise<Summary[] | Failed> {
  const reply = await call({ action: "list" }, "lists");
  if (failed(reply)) return reply;
  const lists = Array.isArray(reply.lists) ? reply.lists.map(summary) : [null];
  return lists.every((list): list is Summary => list !== null) ? lists : FAILED;
}

function job(value: unknown): Job | null {
  const raw = object(value);
  if (!raw) return null;
  const n = count(raw.n), body = text(raw.text), status = word(JOB_STATUSES, raw.status);
  if (n === null || body === null || status === null) return null;
  return { n, text: body, status, reason: raw.reason === undefined ? null : word(REASONS, raw.reason) ?? "other" };
}

function detail(value: unknown): Detail | null {
  const raw = object(value);
  if (!raw) return null;
  const id = text(raw.id), name = text(raw.name), folder = text(raw.folder), model = text(raw.model);
  const helper = word(HELPERS, raw.helper), atOnce = count(raw.at_once), state = word(LIST_STATES, raw.state), driver = word(DRIVER_STATES, raw.driver);
  const tokens = count(raw.tokens), jobs = Array.isArray(raw.jobs) ? raw.jobs.map(job) : [null];
  if (id === null || name === null || folder === null || model === null || helper === null || atOnce === null || state === null || driver === null || tokens === null) return null;
  if (!jobs.every((j): j is Job => j !== null)) return null;
  return {
    id, name, folder, model, helper, atOnce, state, driver, jobs, tokens,
    stopCause: word(STOP_CAUSES, raw.stop_cause),
    runProblem: word(RUN_PROBLEMS, raw.run_problem),
    folderRefused: raw.folder_refused === true,
    usd: typeof raw.usd === "number" && Number.isFinite(raw.usd) ? raw.usd : null,
    usdPartial: raw.usd_partial === true,
    cutShort: raw.cut_short === true,
    checking: raw.checking === true,
  };
}

export async function jobListDetail(id: string): Promise<Detail | Failed> {
  const reply = await call({ action: "detail", id }, "detail");
  if (failed(reply)) return reply;
  return detail(reply.list) ?? FAILED;
}

export async function createJobList({ atOnce, ...rest }: NewList): Promise<{ id: string } | Failed> {
  const reply = await call({ action: "create", ...rest, at_once: atOnce }, "created");
  if (failed(reply)) return reply;
  const id = text(reply.id);
  return id === null ? FAILED : { id };
}

/** Whether job lists refuse this folder for the settings it holds. Its other faults are said when a list is started. */
export async function jobFolderRefused(folder: string): Promise<boolean> {
  const reply = await call({ action: "folder", folder }, "ok");
  return failed(reply) && reply.problem === "folder_settings";
}

export async function jobAnswer(id: string, n: number): Promise<{ text: string; shortened: Shortened | null } | Failed> {
  const reply = await call({ action: "answer", id, job: n }, "answer");
  if (failed(reply)) return reply;
  const body = text(reply.text);
  return body === null ? FAILED : { text: body, shortened: word(SHORTENED, reply.shortened) };
}

const done = async (request: Request): Promise<Failed | null> => {
  const reply = await call(request, "ok");
  return failed(reply) ? reply : null;
};
export const continueJobList = (id: string, lang: NotifyLang) => done({ action: "continue", id, lang });
export const stopJobList = (id: string) => done({ action: "stop", id });
export const dropJobList = (id: string) => done({ action: "drop", id });
/** `anyway`: the person chose to delete a cut-off list that chela could not confirm is still. */
export const removeJobList = (id: string, anyway = false) => done({ action: "remove", id, ...(anyway && { anyway }) });
export const cancelJob = (id: string, n: number) => done({ action: "cancel", id, job: n });
export const denyJob = (id: string, n: number) => done({ action: "deny", id, job: n });
