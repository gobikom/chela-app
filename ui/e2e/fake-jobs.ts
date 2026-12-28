import type { Page } from "@playwright/test";

// A stand-in for the desktop's one `job_lists` command (a stub `__TAURI_INTERNALS__.invoke`), so no chela runs. A list
// moves only when a test moves it: `window.__jobs` holds the state the next read returns.

export type FakeJob = { n: number; text: string; status: string; reason?: string };
export type FakeList = {
  id: string; name: string; folder: string; model: string; helper: string; at_once: number;
  state: string; driver: string; stop_cause?: string; folder_refused?: boolean; jobs: FakeJob[]; tokens: number; usd?: number; usd_partial?: boolean; cut_short?: boolean; run_problem?: string; checking?: boolean;
};
export type FakeJobs = { availability: string; lists: FakeList[]; calls: Record<string, unknown>[]; problems: Record<string, string> };
export type JobsWindow = typeof window & { __jobs: FakeJobs; __TAURI_INTERNALS__?: unknown };

export async function installFakeJobs(page: Page, { availability = "ready", lists = [] as FakeList[], problems = {} as Record<string, string> } = {}) {
  await page.addInitScript((initial) => {
    const w = window as unknown as JobsWindow;
    const state: FakeJobs = { availability: initial.availability, lists: initial.lists, calls: [], problems: initial.problems };
    w.__jobs = state;
    const summary = (l: FakeList) => {
      const n = (s: string) => l.jobs.filter((j) => j.status === s).length;
      return { id: l.id, name: l.name, folder: l.folder, state: l.state, total: l.jobs.length, done: n("done"), failed: n("failed"), cancelled: n("cancelled"), waiting: n("waiting"), checking: l.state === "elsewhere" };
    };
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: Record<string, unknown> }) => {
        if (command === "pick_folder") return "/Users/me";
        if (command !== "job_lists" || !args?.request) throw "unavailable";
        const request = args.request;
        state.calls.push(request);
        const list = state.lists.find((l) => l.id === request.id);
        const job = list?.jobs.find((j) => j.n === request.job);
        // "Remove anyway" goes through where a plain removal is refused.
        const code = request.anyway ? undefined : state.problems[String(request.action)];
        if (code) return { outcome: "problem", code };
        switch (request.action) {
          case "status": return { outcome: "status", availability: state.availability };
          case "list": return { outcome: "lists", lists: state.lists.map(summary) };
          case "create": {
            const id = "jl-000000000000000000000009";
            state.lists.unshift({
              id, name: String(request.name), folder: String(request.folder), model: String(request.model ?? "gpt-test"), helper: String(request.helper),
              at_once: Number(request.at_once), state: "running", driver: "running", tokens: 0,
              jobs: (request.jobs as string[]).map((text, at) => ({ n: at + 1, text, status: at === 0 ? "active" : "queued" })),
            });
            return { outcome: "created", id };
          }
          case "detail": return list ? { outcome: "detail", list: JSON.parse(JSON.stringify(list)) } : { outcome: "problem", code: "not_found" };
          case "answer": return { outcome: "answer", text: "Fixed 7 spelling mistakes in notes.md. I did not change the meaning of any sentence." };
          case "stop":
            if (list) {
              list.driver = "none"; list.state = "stopped"; list.stop_cause = "stopped";
              list.jobs.forEach((j) => { if (j.status === "active") { j.status = "failed"; j.reason = "stopped"; list.cut_short = true; } });
            }
            return { outcome: "ok" };
          case "continue":
            if (list) { list.driver = "running"; list.state = "running"; delete list.stop_cause; }
            return { outcome: "ok" };
          case "cancel": if (job) job.status = "cancelled"; return { outcome: "ok" };
          case "deny": if (job) { job.status = "failed"; job.reason = "gate_denied"; } return { outcome: "ok" };
          case "remove": state.lists = state.lists.filter((l) => l !== list); return { outcome: "ok" };
          default: return { outcome: "ok" };
        }
      },
    };
  }, { availability, lists, problems });
}

const job = (n: number, text: string, status: string, reason?: string): FakeJob => ({ n, text, status, ...(reason && { reason }) });
const list = (id: number, name: string, folder: string, rest: Partial<FakeList> & Pick<FakeList, "state" | "driver" | "jobs">): FakeList =>
  ({ id: `jl-${String(id).padStart(24, "0")}`, name, folder, model: "gpt-test", helper: "general", at_once: 1, tokens: 0, ...rest });

const TEXTS = ["Fix the spelling in notes.md", "Make a price table from products.csv", "Write a short summary of this week’s orders", "List the files that look like duplicates"];

export const RUNNING = list(1, "Tidy the shop notes", "/Users/me/shop-notes", {
  state: "running", driver: "running", jobs: TEXTS.map((t, i) => job(i + 1, t, ["done", "active", "queued", "queued"][i]!)),
});
export const WAITING = list(2, "Weekly report", "/Users/me/reports", {
  state: "waiting", driver: "running", jobs: [job(1, TEXTS[0]!, "waiting"), job(2, TEXTS[1]!, "active")],
});
export const REOPENED = list(3, "Price table for July", "/Users/me/prices", {
  state: "stopped", driver: "none", stop_cause: "closed", jobs: TEXTS.map((t, i) => job(i + 1, t, ["done", "interrupted", "queued", "queued"][i]!)),
});
export const FINISHED = list(4, "Translate the manual", "/Users/me/manual", {
  state: "finished", driver: "none", tokens: 48210,
  jobs: TEXTS.map((t, i) => job(i + 1, t, i === 1 ? "failed" : "done", i === 1 ? "policy_capability_denied" : undefined)),
});
export const ENDED_EARLY = list(5, "Sort the receipts", "/Users/me/receipts", {
  state: "finished", driver: "none", jobs: [job(1, TEXTS[0]!, "done"), job(2, TEXTS[1]!, "failed", "ended_early")],
});
export const ELSEWHERE = list(7, "Stock count", "/Users/me/stock", {
  state: "elsewhere", driver: "none", checking: true, jobs: TEXTS.map((t, i) => job(i + 1, t, ["done", "active", "queued", "queued"][i]!)),
});
export const UNREADABLE = list(6, "", "", { state: "unreadable", driver: "none", jobs: [] });
