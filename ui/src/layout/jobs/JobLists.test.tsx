// @vitest-environment-options {"url":"http://127.0.0.1:44131"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { AppShell, TaskView } from "../AppShell";
import { JobListsProvider } from "./provider";
import { jobsProblem } from "./CreateView";
import { POLL_MS } from "./usePolled";

type Request = { action: string; id?: string };
let availability = "ready";
let status = "active";
let calls: Request[] = [];
let unreadable = false;
let reason: string | undefined;

const ID = "jl-000000000000000000000001";
const list = () => ({
  id: ID, name: "Notes", folder: "/w/notes", model: "gpt-test", helper: "general", at_once: 1,
  state: status === "done" ? "finished" : "stopped", driver: "none", stop_cause: status === "done" ? undefined : "closed",
  jobs: [{ n: 1, text: "Fix the spelling", status, reason }], tokens: 12,
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  availability = "ready";
  status = "interrupted";
  calls = [];
  unreadable = false;
  reason = undefined;
  (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
    invoke: async (command: string, args: { request: Request }) => {
      if (command !== "job_lists") throw "unavailable";
      calls.push(args.request);
      switch (args.request.action) {
        case "status": return { outcome: "status", availability };
        case "list": if (unreadable) {
          const gone = calls.some((c) => c.action === "remove");
          return { outcome: "lists", lists: gone ? [] : [{ id: ID, name: "", folder: "", state: "unreadable", total: 0, done: 0, failed: 0, waiting: 0 }] };
        }
        return { outcome: "lists", lists: [{ id: ID, name: "Notes", folder: "/w/notes", state: list().state, total: 1, done: 0, failed: 0, waiting: 0 }] };
        case "detail": return { outcome: "detail", list: list() };
        default: return { outcome: "ok" };
      }
    },
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

const mount = () => render(
  <AppShell>
    <JobListsProvider recentFolders={["/w/notes"]} connected safety={null}>
      <TaskView><div /></TaskView>
    </JobListsProvider>
  </AppShell>,
);
const rail = () => document.querySelector<HTMLButtonElement>('[data-rail="jobs"]');
const asked = (action: string) => calls.filter((c) => c.action === action).length;
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

it.each(["unsupported", "no_chela", "something_else"])("%s: no sidebar slot", async (answer) => {
  availability = answer;
  mount();
  await act(async () => {});
  expect(asked("status")).toBe(1);
  expect(rail()).toBeNull();
});

it("Read only: the screen says why, and nothing offers to start or continue", async () => {
  availability = "read_only";
  mount();
  await userEvent.click(await screen.findByRole("button", { name: "Job lists" }));
  expect(await screen.findByText(/Safety is set to Read only/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "New job list" })).toBeNull();
  await userEvent.click(await screen.findByRole("button", { name: /Notes/ }));
  expect(await screen.findByRole("button", { name: "Cancel the rest" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Continue list" })).toBeNull();
});

it("ready: a stopped list offers Continue, and a finished one is not read again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  mount();
  await flush();
  act(() => rail()!.click());
  await flush();
  act(() => screen.getByRole("button", { name: /Notes/ }).click());
  await flush();
  expect(screen.getByRole("button", { name: "Continue list" })).toBeVisible();
  expect(screen.getByText("Interrupted")).toBeVisible();
  const read = asked("detail");
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
  expect(asked("detail")).toBe(read);
});

it("a list being worked on is read every two seconds, not while the window is hidden, and not after it settles", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  status = "cancelling";
  mount();
  await flush();
  act(() => rail()!.click());
  await flush();
  act(() => screen.getByRole("button", { name: /Notes/ }).click());
  await flush();
  const first = asked("detail");
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
  expect(asked("detail")).toBe(first + 1);
  hidden.mockReturnValue("hidden");
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
  // The read already due happens once; nothing is scheduled after it.
  expect(asked("detail")).toBe(first + 2);
  status = "done";
  hidden.mockReturnValue("visible");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getAllByText("Finished: 1 done, 0 couldn’t finish").length).toBeGreaterThan(0);
  const settled = asked("detail");
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
  expect(asked("detail")).toBe(settled);
  hidden.mockRestore();
});

it("says what is too big before asking the host", () => {
  expect(jobsProblem(["a"])).toBeNull();
  expect(jobsProblem(Array<string>(501).fill("a"))).toBe("too_many_jobs");
  expect(jobsProblem(["x".repeat(64 * 1024 + 1)])).toBe("job_too_big");
  expect(jobsProblem(Array<string>(20).fill("x".repeat(60 * 1024)))).toBe("list_too_big");
});

it("says what every helper may do: web access too, and no commands", async () => {
  availability = "ready";
  mount();
  await userEvent.click(await screen.findByRole("button", { name: "Job lists" }));
  await userEvent.click(await screen.findByRole("button", { name: "New job list" }));
  await userEvent.type(screen.getByLabelText("Name"), "Notes");
  await userEvent.selectOptions(screen.getByLabelText("Work folder"), "/w/notes");
  await userEvent.type(screen.getByRole("textbox", { name: "Describe one job" }), "Fix the spelling");
  for (const [helper, web] of [["general", 1], ["explore", 1]] as const) {
    await userEvent.selectOptions(screen.getByLabelText("Helper"), helper);
    await userEvent.click(screen.getByRole("button", { name: "Check and start" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryAllByText(/search the web/), helper).toHaveLength(web);
    expect(within(dialog).getByText(/They can’t run commands\. Hooks you set up/)).toBeVisible();
    await userEvent.click(within(dialog).getByRole("button", { name: "Back" }));
  }
});

it("a chela that is too old keeps the screen and the lists, says why, and offers no start or continue", async () => {
  availability = "old_chela";
  mount();
  await userEvent.click(await screen.findByRole("button", { name: "Job lists" }));
  expect(await screen.findByText(/too old for job lists\. Update chela/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "New job list" })).toBeNull();
  await userEvent.click(await screen.findByRole("button", { name: /Notes/ }));
  expect(await screen.findByRole("button", { name: "Remove list" })).toBeVisible();
  expect(screen.getByText(/too old for job lists/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Continue list" })).toBeNull();
});

it("says a job ended early, not that the person stopped it, and that removing cancels what is left", async () => {
  status = "failed";
  reason = "ended_early";
  mount();
  await userEvent.click(await screen.findByRole("button", { name: "Job lists" }));
  await userEvent.click(await screen.findByRole("button", { name: /Notes/ }));
  expect(await screen.findByText("This job ended before it finished.")).toBeVisible();
  expect(screen.queryByText(/You stopped the list while/)).toBeNull();
  expect(screen.getByText("chela app closed while this list was running")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Remove list" }));
  expect(within(await screen.findByRole("dialog")).getByText("Jobs that have not finished are cancelled first.")).toBeVisible();
});

it("a list that cannot be read is shown and can be removed", async () => {
  unreadable = true;
  mount();
  await userEvent.click(await screen.findByRole("button", { name: "Job lists" }));
  expect(await screen.findByText("This list can’t be read")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Remove list" }));
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove list" }));
  expect(await screen.findByText("Give chela several jobs at once")).toBeVisible();
  expect(calls).toContainEqual({ action: "remove", id: ID });
});
