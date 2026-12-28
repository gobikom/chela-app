import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelJob, createJobList, jobListDetail, jobLists, jobListsStatus } from "./job-lists";

function host(reply: unknown) {
  const invoke = vi.fn(async () => reply);
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
  return invoke;
}
afterEach(() => { delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; });

const list = { id: "jl-1", name: "n", folder: "/w", model: "m", helper: "general", at_once: 1, state: "running", driver: "running", tokens: 3,
  jobs: [{ n: 1, text: "a", status: "failed", reason: "something new" }] };

describe("job lists bridge", () => {
  it("offers nothing outside the desktop or on a reply it does not know", async () => {
    expect(await jobListsStatus()).toBe("unsupported");
    host({ outcome: "status", availability: "maybe" });
    expect(await jobListsStatus()).toBe("unsupported");
    host({ outcome: "status", availability: "read_only" });
    expect(await jobListsStatus()).toBe("read_only");
  });

  it("sends the closed request and reads the closed reply", async () => {
    const invoke = host({ outcome: "created", id: "jl-1" });
    await createJobList({ name: "n", folder: "/w", model: null, helper: "explore", atOnce: 2, jobs: ["a"], lang: "th" });
    expect(invoke).toHaveBeenCalledWith("job_lists", { request: { action: "create", name: "n", folder: "/w", model: null, helper: "explore", at_once: 2, jobs: ["a"], lang: "th" } });
    host({ outcome: "ok" });
    expect(await cancelJob("jl-1", 2)).toBeNull();
    host({ outcome: "detail", list });
    expect(await jobListDetail("jl-1")).toMatchObject({ atOnce: 1, stopCause: null, usd: null, jobs: [{ reason: "other" }] });
  });

  it("turns a refusal, a throw or an odd shape into a problem", async () => {
    host({ outcome: "problem", code: "read_only" });
    expect(await jobLists()).toEqual({ problem: "read_only" });
    host({ outcome: "problem", code: "a new one" });
    expect(await jobLists()).toEqual({ problem: "failed" });
    host({ outcome: "lists", lists: [{ id: 1 }] });
    expect(await jobLists()).toEqual({ problem: "failed" });
    host({ outcome: "detail", list: { ...list, jobs: [{ n: 1, text: "a", status: "paused" }] } });
    expect(await jobListDetail("jl-1")).toEqual({ problem: "failed" });
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: async () => { throw new Error("no"); } };
    expect(await jobLists()).toEqual({ problem: "failed" });
  });
});
