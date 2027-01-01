// @vitest-environment-options {"url":"http://127.0.0.1:44131"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import en from "../../i18n/en.json";
import { AppShell, TaskView } from "../AppShell";
import { JobListsProvider } from "./provider";
import { jobsProblem } from "./CreateView";
import { POLL_MS } from "./usePolled";

type Request = { action: string; id?: string; anyway?: boolean; folder?: string };
let availability = "ready";
let status = "active";
let calls: Request[] = [];
let unreadable = false;
let reason: string | undefined;
let none = false;
/** What the host answers to a request by name, in place of its usual reply. */
let answers: Record<string, (request: Request) => unknown> = {};
const problem = (code: string) => ({ outcome: "problem", code });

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
  none = false;
  answers = {};
  (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
    invoke: async (command: string, args: { request: Request }) => {
      if (command !== "job_lists") throw "unavailable";
      calls.push(args.request);
      const answer = answers[args.request.action]?.(args.request);
      if (answer !== undefined) return answer;
      switch (args.request.action) {
        case "status": return { outcome: "status", availability };
        case "list": if (none) return { outcome: "lists", lists: [] };
        if (unreadable) {
          const gone = calls.some((c) => c.action === "remove");
          return { outcome: "lists", lists: gone ? [] : [{ id: ID, name: "", folder: "", state: "unreadable", total: 0, done: 0, failed: 0, cancelled: 0, waiting: 0 }] };
        }
        return { outcome: "lists", lists: [{ id: ID, name: "Notes", folder: "/w/notes", state: list().state, total: 1, done: 0, failed: 0, cancelled: 0, waiting: 0 }] };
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

it.each(["unsupported", "no_chela", "something_else"])("%s with no lists: no sidebar slot", async (answer) => {
  availability = answer;
  none = true;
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
    expect(within(dialog).getByText(/They can’t run commands\. Actions you set up/)).toBeVisible();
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
  expect(within(await screen.findByRole("dialog")).getByText("Jobs that have not finished are cancelled first. Helpers may take a few seconds to stop.")).toBeVisible();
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

const open = async () => {
  mount();
  await userEvent.click(await screen.findByRole("button", { name: "Job lists" }));
};
const dialog = async () => within(await screen.findByRole("dialog"));
const removes = () => calls.filter((c) => c.action === "remove");

it("without chela, lists stay reachable: it says why, offers nothing to start and shows no made-up counts", async () => {
  availability = "no_chela";
  status = "done";
  const unknown = () => ({ outcome: "detail", list: { ...list(), state: "finished", tokens: 0, jobs: [{ n: 1, text: "Fix the spelling", status: "unknown" }] } });
  answers.detail = unknown;
  await open();
  expect(await screen.findByText("chela isn’t installed or can’t be found.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "New job list" })).toBeNull();
  await userEvent.click(await screen.findByRole("button", { name: /Notes/ }));
  expect(await screen.findByText("Status unknown")).toBeVisible();
  expect(screen.queryByText(/Finished: 0 done/)).toBeNull();
  expect(screen.queryByText("Usage")).toBeNull();
  expect(screen.queryByRole("button", { name: "New job list" })).toBeNull();
  // The last list gone, the sidebar item goes with it.
  none = true;
  await userEvent.click(screen.getByRole("button", { name: "Remove list" }));
  await userEvent.click((await dialog()).getByRole("button", { name: "Remove list" }));
  await vi.waitFor(() => expect(rail()).toBeNull());
});

it.each(["the list's page", "the overview"])("a removal chela cannot confirm is asked again, from %s", async (where) => {
  unreadable = where === "the overview";
  answers.remove = (request) => (request.anyway ? undefined : problem("not_confirmed"));
  await open();
  if (!unreadable) await userEvent.click(await screen.findByRole("button", { name: /Notes/ }));
  await userEvent.click(await screen.findByRole("button", { name: "Remove list" }));
  const first = await dialog();
  expect(first.getByText("Jobs that have not finished are cancelled first. Helpers may take a few seconds to stop.")).toBeVisible();
  expect(first.getByRole("button", { name: "Keep list" })).toHaveFocus();
  await userEvent.click(first.getByRole("button", { name: "Remove list" }));
  expect(await screen.findByText("Helpers may still be working and changing files. This only deletes the list from chela app.")).toBeVisible();
  const second = await dialog();
  // Not on the button that was just pressed: a second press must not delete.
  expect(second.getByRole("button", { name: "Keep list" })).toHaveFocus();
  expect(removes()).toEqual([{ action: "remove", id: ID }]);
  await userEvent.click(second.getByRole("button", { name: "Remove anyway" }));
  expect(removes()).toEqual([{ action: "remove", id: ID }, { action: "remove", id: ID, anyway: true }]);
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("cancelling the rest says helpers take a moment, and says so when it is not confirmed", async () => {
  answers.drop = () => problem("still_open");
  await open();
  await userEvent.click(await screen.findByRole("button", { name: /Notes/ }));
  await userEvent.click(await screen.findByRole("button", { name: "Cancel the rest" }));
  const asked = await dialog();
  expect(asked.getByText("They can’t be restarted in this list. Helpers may take a few seconds to stop.")).toBeVisible();
  expect(asked.getByRole("button", { name: "Go back" })).toHaveFocus();
  await userEvent.click(asked.getByRole("button", { name: "Cancel the rest" }));
  expect(await screen.findByText(/couldn’t confirm that every job is cancelled/)).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
});

const FOLDER = "Choose a folder inside your home folder, such as Documents. Job lists can’t use this one because it is used for chela’s or Claude’s settings.";

it("a folder that holds settings is refused as soon as it is chosen, and the start button says why", async () => {
  answers.folder = (request) => (request.folder === "/w/notes" ? problem("folder_settings") : undefined);
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "New job list" }));
  await userEvent.type(screen.getByLabelText("Name"), "Notes");
  await userEvent.type(screen.getByRole("textbox", { name: "Describe one job" }), "Fix the spelling");
  expect(screen.queryByText(FOLDER)).toBeNull();
  await userEvent.selectOptions(screen.getByLabelText("Work folder"), "/w/notes");
  expect(await screen.findByText(FOLDER)).toBeVisible();
  const start = screen.getByRole("button", { name: "Check and start" });
  expect(start).toHaveAttribute("aria-disabled", "true");
  expect(start).toHaveAccessibleDescription(FOLDER);
  await userEvent.click(start);
  expect(screen.queryByRole("dialog")).toBeNull();
  await userEvent.selectOptions(screen.getByLabelText("Work folder"), "");
  expect(screen.queryByText(FOLDER)).toBeNull();
  expect(start).not.toHaveAttribute("aria-disabled");
});

const STUCK = "This list can’t continue. Its folder is used for chela’s or Claude’s settings, so jobs can’t run there. Make a new list in another folder.";

const WHY = "Continue to do the interrupted job again from the beginning, then the rest. It can take about a minute to start.";
const openNotes = async () => userEvent.click(await screen.findByRole("button", { name: /Notes/ }));
const goOn = () => screen.queryByRole("button", { name: "Continue list" });
const focused = () => document.activeElement?.textContent;
const back = async () => userEvent.click(screen.getByRole("button", { name: /All job lists/ }));
/** Refused: the reason once, nothing offering to continue, and the two ways on that are left. */
const refusedState = () => {
  expect(screen.getAllByText(STUCK)).toHaveLength(1);
  expect(screen.queryByText(FOLDER)).toBeNull();
  expect(goOn()).toBeNull();
  expect(screen.queryByText(WHY)).toBeNull();
  expect(screen.getByRole("button", { name: "Cancel the rest" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Remove list" })).toBeVisible();
};

it("a Continue the app refuses takes the offer away and moves focus to why", async () => {
  answers.continue = () => problem("folder_settings");
  await open();
  await openNotes();
  expect(await screen.findByText(WHY)).toBeVisible();
  await userEvent.click(goOn()!);
  await screen.findByText(STUCK);
  refusedState();
  await vi.waitFor(() => expect(focused()).toBe(STUCK));
});

it("a folder refused at opening is said without taking focus, and offered again once put right", async () => {
  let holds = true;
  answers.detail = () => ({ outcome: "detail", list: { ...list(), folder_refused: holds } });
  await open();
  await openNotes();
  await screen.findByText(STUCK);
  refusedState();
  expect(focused()).not.toBe(STUCK);
  holds = false;
  await back();
  await openNotes();
  expect(await screen.findByText(WHY)).toBeVisible();
  expect(goOn()).toBeVisible();
  expect(screen.queryByText(STUCK)).toBeNull();
});

it("chela's own refusal holds until the list is left, then Continue is tried again", async () => {
  answers.detail = () => ({ outcome: "detail", list: { ...list(), run_problem: "folder_settings" } });
  await open();
  await openNotes();
  await screen.findByText(STUCK);
  refusedState();
  await back();
  await openNotes();
  expect(await screen.findByText(WHY)).toBeVisible();
  expect(screen.queryByText(STUCK)).toBeNull();
  // Pressed, and chela refuses again.
  await userEvent.click(goOn()!);
  await screen.findByText(STUCK);
  refusedState();
  await vi.waitFor(() => expect(focused()).toBe(STUCK));
});

it("a refusal that arrives while focus is elsewhere leaves it there", async () => {
  let run: "idle" | "starting" | "refused" = "idle";
  answers.continue = () => { run = "starting"; return undefined; };
  answers.detail = () => ({ outcome: "detail", list: { ...list(),
    ...(run === "starting" ? { state: "running", driver: "starting" } : run === "refused" ? { run_problem: "folder_settings" } : {}) } });
  await open();
  await openNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Continue list" }));
  await screen.findByText("Starting…");
  const elsewhere = screen.getByRole("button", { name: /All job lists/ });
  elsewhere.focus();
  run = "refused";
  await screen.findByText(STUCK, undefined, { timeout: POLL_MS * 3 });
  expect(document.activeElement).toBe(elsewhere);
});

it("chela's refusal that arrives after the run started moves focus to why", async () => {
  let run: "idle" | "starting" | "refused" = "idle";
  answers.continue = () => { run = "starting"; return undefined; };
  answers.detail = () => ({ outcome: "detail", list: { ...list(),
    ...(run === "starting" ? { state: "running", driver: "starting" } : run === "refused" ? { run_problem: "folder_settings" } : {}) } });
  await open();
  await openNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Continue list" }));
  await screen.findByText("Starting…");
  run = "refused";
  await screen.findByText(STUCK, undefined, { timeout: POLL_MS * 3 });
  refusedState();
  await vi.waitFor(() => expect(focused()).toBe(STUCK));
});

it("a list chela still works on from before says so, offers no Continue and is read until it is over", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  let state = "elsewhere";
  answers.detail = () => ({ outcome: "detail", list: { ...list(), state, stop_cause: undefined, checking: state === "elsewhere",
    jobs: [{ n: 1, text: "Fix the spelling", status: state === "elsewhere" ? "active" : "done" }] } });
  mount();
  await flush();
  act(() => rail()!.click());
  await flush();
  act(() => screen.getByRole("button", { name: /Notes/ }).click());
  await flush();
  expect(screen.getByText("chela is still working on this list from before")).toBeVisible();
  expect(screen.getByRole("button", { name: "Cancel the rest" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Continue list" })).toBeNull();
  expect(screen.queryByText("Interrupted")).toBeNull();
  const read = asked("detail");
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
  expect(asked("detail")).toBe(read + 1);
  state = "finished";
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
  expect(screen.queryByText("chela is still working on this list from before")).toBeNull();
  const settled = asked("detail");
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
  expect(asked("detail")).toBe(settled);
});

it("says the list is starting as soon as Continue is pressed, not that it was stopped", async () => {
  let release!: () => void;
  answers.detail = () => ({ outcome: "detail", list: { ...list(), stop_cause: "stopped" } });
  answers.continue = () => new Promise((resolve) => { release = () => resolve({ outcome: "ok" }); });
  await open();
  await openNotes();
  expect(await screen.findByText("You stopped this list")).toBeVisible();
  await userEvent.click(goOn()!);
  await vi.waitFor(() => expect(screen.getByText("Starting…")).toBeVisible());
  expect(screen.queryByText("You stopped this list")).toBeNull();
  let read!: () => void;
  const reads = asked("detail");
  answers.detail = () => new Promise((resolve) => {
    read = () => resolve({ outcome: "detail", list: { ...list(), state: "running", driver: "starting", stop_cause: undefined } });
  });
  await act(async () => { release(); });
  await vi.waitFor(() => expect(asked("detail")).toBeGreaterThan(reads));
  // chela said yes, but the list has not been read again yet: still no word of the stop.
  expect(screen.getByText("Starting…")).toBeVisible();
  expect(screen.queryByText("You stopped this list")).toBeNull();
  await act(async () => { read(); });
  await vi.waitFor(() => expect(screen.getByText("Starting…")).toBeVisible());
});

it("says Starting when Continue is pressed on a list chela was working on before", async () => {
  answers.detail = () => ({ outcome: "detail", list: { ...list(), state: "elsewhere", stop_cause: undefined, checking: false } });
  answers.continue = () => new Promise(() => {});
  await open();
  await openNotes();
  expect(await screen.findByText(en["jobs.else.title"])).toBeVisible();
  await userEvent.click(goOn()!);
  await vi.waitFor(() => expect(screen.getByText("Starting…")).toBeVisible());
  expect(screen.queryByText(en["jobs.else.title"])).toBeNull();
});

it("does not show the last run's problem next to Starting", async () => {
  answers.detail = () => ({ outcome: "detail", list: { ...list(), stop_cause: undefined, run_problem: "could_not_run" } });
  answers.continue = () => new Promise(() => {});
  await open();
  await openNotes();
  expect(await screen.findByText(en["jobs.run.could_not_run"])).toBeVisible();
  await userEvent.click(goOn()!);
  await vi.waitFor(() => expect(screen.getByText("Starting…")).toBeVisible());
  expect(screen.queryByText(en["jobs.run.could_not_run"])).toBeNull();
});

it("offers Continue again when the list stopped at once", async () => {
  answers.detail = () => ({ outcome: "detail", list: { ...list(), stop_cause: "stopped" } });
  answers.continue = () => ({ outcome: "ok" });
  await open();
  await openNotes();
  await screen.findByText("You stopped this list");
  const read = asked("detail");
  await userEvent.click(goOn()!);
  await vi.waitFor(() => expect(asked("detail")).toBeGreaterThan(read));
  await vi.waitFor(() => expect(goOn()).toBeVisible());
  expect(screen.queryByText("Starting…")).toBeNull();
});

it("says chela couldn't run the list rather than that progress can't be read when told so", async () => {
  answers.detail = () => ({ outcome: "detail", list: { ...list(), state: "unknown", stop_cause: undefined, run_problem: "could_not_run" } });
  await open();
  await openNotes();
  expect(await screen.findByText(en["jobs.run.could_not_run"])).toBeVisible();
  expect(screen.queryByText(en["jobs.lists.unknown"])).toBeNull();
});

it("says chela couldn't start a refused Continue rather than that progress can't be read", async () => {
  let unknown = false;
  answers.continue = () => { unknown = true; return problem("start_failed"); };
  answers.detail = () => ({ outcome: "detail", list: { ...list(), ...(unknown ? { state: "unknown", stop_cause: undefined } : { stop_cause: "stopped" }) } });
  await open();
  await openNotes();
  await userEvent.click(goOn()!);
  expect(await screen.findByText(en["jobs.problem.start_failed"])).toBeVisible();
  expect(screen.queryByText(en["jobs.lists.unknown"])).toBeNull();
});

it("after a Continue that found chela busy, the list is read until the message is over", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  let problemNow: string | undefined = "busy_elsewhere";
  answers.detail = () => ({ outcome: "detail", list: { ...list(), run_problem: problemNow } });
  mount();
  await flush();
  act(() => rail()!.click());
  await flush();
  act(() => screen.getByRole("button", { name: /Notes/ }).click());
  await flush();
  const BUSY = /chela is still working on this list from before/;
  expect(screen.getByText(BUSY)).toBeVisible();
  // Continue stays in reach: the other chela may be gone.
  expect(screen.getByRole("button", { name: "Continue list" })).toBeVisible();
  problemNow = undefined;
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
  expect(screen.queryByText(BUSY)).toBeNull();
});

const finishedList = (more: object) => () => ({ outcome: "detail", list: { ...list(), state: "finished", stop_cause: undefined,
  jobs: [{ n: 1, text: "Fix the spelling", status: "done" }, { n: 2, text: "Sort", status: "failed", reason: "other" }], ...more } });

it.each([
  [{ usd: 0.0075018, usd_partial: true }, "At least US$ 0.0075"],
  [{ usd: 1.239, usd_partial: true }, "At least US$ 1.23"],
  [{ usd: 0.29, usd_partial: true }, "At least US$ 0.29"],
  [{ usd: 0.00001, usd_partial: true }, "The part reported is under US$ 0.0001"],
  [{ usd: 0.25 }, "US$ 0.25"],
  [{}, "Your AI service didn’t report a price"],
])("says the price chela gave: %o", async (price, said) => {
  answers.detail = finishedList(price);
  await open();
  await openNotes();
  expect(await screen.findByText(said)).toBeVisible();
});

it.each([true, false])("says files stay changed only when something was stopped (%s)", async (cut) => {
  answers.detail = finishedList({ cut_short: cut });
  await open();
  await openNotes();
  await screen.findByText("Usage");
  expect(screen.queryByText("Any files changed by jobs that didn’t finish are still changed.") !== null).toBe(cut);
});

it.each([
  ["kept", "This answer is shortened. chela keeps more of it in its own record, which this app can’t show."],
  ["lost", "This answer is shortened. The rest wasn’t kept."],
  [undefined, null],
])("marks an answer chela cut: %s", async (shortened, said) => {
  answers.detail = finishedList({});
  answers.answer = () => ({ outcome: "answer", text: "Part of an ans", shortened });
  await open();
  await openNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Helper’s answer" }));
  await screen.findByText("Part of an ans");
  if (said) expect(screen.getByText(said)).toBeVisible();
  else expect(screen.queryByText(/This answer is shortened/)).toBeNull();
});

it("the overview says how many failed or were cancelled", async () => {
  answers.list = () => ({ outcome: "lists", lists: [{ id: ID, name: "Notes", folder: "/w/notes", state: "finished", total: 3, done: 1, failed: 1, cancelled: 1, waiting: 0 }] });
  await open();
  expect(await screen.findByText("Finished · 1 couldn’t finish · 1 cancelled")).toBeVisible();
});

it("keeps reading while the host is still looking, on the list and in the overview", async () => {
  vi.useFakeTimers();
  let checking = true;
  const shown = () => ({ ...list(), checking });
  answers.detail = () => ({ outcome: "detail", list: shown() });
  answers.list = () => ({ outcome: "lists", lists: [{ id: ID, name: "Notes", folder: "/w/notes", state: "stopped", total: 1, done: 0, failed: 0, cancelled: 0, waiting: 0, checking }] });
  mount();
  await flush();
  act(() => rail()!.click());
  await flush();
  for (const action of ["list", "detail"]) {
    checking = true;
    if (action === "detail") act(() => screen.getByRole("button", { name: /Notes/ }).click());
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    checking = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    const reads = asked(action);
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(asked(action)).toBe(reads);
    expect(reads).toBeGreaterThan(1);
  }
});

it("offers to read again a list whose progress can't be read", async () => {
  answers.detail = () => ({ outcome: "detail", list: { ...list(), state: "unknown", stop_cause: undefined } });
  await open();
  await openNotes();
  const reads = asked("detail");
  await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
  expect(asked("detail")).toBe(reads + 1);
  expect(screen.queryByRole("button", { name: "Continue list" })).toBeNull();
});

it.each([true, false])("says it is still checking a run from before only while it does (%s)", async (checking) => {
  vi.useFakeTimers();
  answers.detail = () => ({ outcome: "detail", list: { ...list(), state: "elsewhere", stop_cause: undefined, checking } });
  mount();
  await flush();
  act(() => rail()!.click());
  await flush();
  act(() => screen.getByRole("button", { name: /Notes/ }).click());
  await flush();
  const reads = asked("detail");
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 2); });
  expect(asked("detail") > reads).toBe(checking);
  expect(screen.queryByRole("button", { name: "Continue list" }) === null).toBe(checking);
});
