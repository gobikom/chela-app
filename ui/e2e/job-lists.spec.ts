import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";
import { ELSEWHERE, ENDED_EARLY, FINISHED, installFakeJobs, REOPENED, RUNNING, UNREADABLE, WAITING, type JobsWindow } from "./fake-jobs";
import { openRail } from "./nav";

// Job lists in the desktop shell, with the desktop's `job_lists` command faked in the page. Every wait is on what the page shows.

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

async function expectAxeClean(page: Page, step: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function open(page: Page, options?: Parameters<typeof installFakeJobs>[1]) {
  await installFakeBridge(page, { catalog: true });
  await installFakeJobs(page, options);
  await page.goto(MANAGED_ROUTE);
  await openRail(page, "jobs");
}

const calls = (page: Page, action: string) => page.evaluate((a) => (window as unknown as JobsWindow).__jobs.calls.filter((c) => c.action === a), action);
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: the empty screen, the form, the confirm, a running list and its dialogs are axe-clean`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    await expect(page.getByRole("heading", { name: "Give chela several jobs at once" })).toBeVisible();
    await expectAxeClean(page, "empty");
    await page.getByRole("button", { name: "New job list" }).click();
    await expect(heading(page, "New job list")).toBeFocused();
    await page.getByLabel("Name").fill("Tidy the shop notes");
    await page.getByLabel("Work folder").selectOption({ index: 1 });
    await page.getByRole("textbox", { name: "Describe one job" }).fill("Fix the spelling in notes.md");
    await page.getByRole("textbox", { name: "Describe one job" }).press("Enter");
    await page.getByRole("button", { name: "Paste several lines" }).click();
    await page.getByLabel("Each line becomes one job.").fill("Second job\n\nThird job");
    await page.getByRole("button", { name: "Add these lines" }).click();
    await expect(page.getByRole("button", { name: "Remove job 3" })).toBeVisible();
    await page.getByText("2 at once").click();
    await expect(page.getByText(/These jobs share one folder/)).toBeVisible();
    await expectAxeClean(page, "form");
  });

  test(`${scheme}: the overview and the four states of a list are axe-clean`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page, { lists: [RUNNING, WAITING, REOPENED, FINISHED] });
    await expect(page.getByRole("button", { name: /Tidy the shop notes/ })).toBeVisible();
    await expectAxeClean(page, "overview");
    for (const [list, shown] of [[RUNNING, "Stop list"], [WAITING, "Don’t allow"], [REOPENED, "Continue list"], [FINISHED, "Try again in a new list"]] as const) {
      await page.getByRole("button", { name: new RegExp(list.name) }).click();
      await expect(heading(page, list.name)).toBeFocused();
      await expect(page.getByRole("button", { name: shown })).toBeVisible();
      await expectAxeClean(page, list.name);
      await page.getByRole("button", { name: "All job lists" }).click();
    }
    await page.getByRole("button", { name: /Tidy the shop notes/ }).click();
    await page.getByRole("button", { name: "Stop list" }).click();
    await expect(page.getByRole("dialog", { name: "Stop the whole list?" })).toBeVisible();
    await expectAxeClean(page, "stop dialog");
  });
}

test("keyboard only: write a list, check it, start it, watch it move, stop it and continue", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "New job list" }).focus();
  await page.keyboard.press("Enter");
  await expect(heading(page, "New job list")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Name")).toBeFocused();
  await page.keyboard.type("Notes");
  await page.getByLabel("Work folder").focus();
  await page.getByLabel("Work folder").selectOption({ index: 1 });
  await page.getByRole("textbox", { name: "Describe one job" }).focus();
  await page.keyboard.type("Fix the spelling");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Make a table");
  // A job still in the add field is part of the list.
  await page.getByRole("button", { name: "Check and start" }).focus();
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("dialog", { name: "Start this job list?" });
  await expect(confirm).toContainText("2 jobs");
  await expect(confirm).toContainText("They can’t run commands");
  await expect(confirm).toContainText("search the web");
  await expect(confirm.getByRole("button", { name: "Back" })).toBeFocused();
  await expectAxeClean(page, "confirm");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(heading(page, "Notes")).toBeFocused();
  expect(await calls(page, "create")).toMatchObject([{ name: "Notes", jobs: ["Fix the spelling", "Make a table"], at_once: 1, helper: "general" }]);

  const bar = page.getByRole("progressbar", { name: "Notes" });
  await expect(bar).toHaveAttribute("aria-valuetext", "0 of 2 done");
  await page.evaluate(() => {
    const [list] = (window as unknown as JobsWindow).__jobs.lists;
    list!.jobs[0]!.status = "done";
    list!.jobs[1]!.status = "active";
  });
  await expect(bar).toHaveAttribute("aria-valuetext", "1 of 2 done");
  await expect(page.getByRole("status").filter({ hasText: "1 of 2 done" })).toHaveCount(1);
  await page.getByRole("button", { name: "Helper’s answer" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Fixed 7 spelling mistakes/)).toBeVisible();

  await page.getByRole("button", { name: "Stop list" }).focus();
  await page.keyboard.press("Enter");
  const stop = page.getByRole("dialog", { name: "Stop the whole list?" });
  await expect(stop.getByRole("button", { name: "Keep running" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Stop list" })).toBeFocused();
  expect(await calls(page, "stop")).toEqual([]);
  await page.keyboard.press("Enter");
  await stop.getByRole("button", { name: "Stop now" }).press("Enter");
  await expect(page.getByText("You stopped this list")).toBeVisible();
  await page.getByRole("button", { name: "Continue list" }).press("Enter");
  await expect(page.getByRole("button", { name: "Stop list" })).toBeVisible();
});

test("remove asks first, then the list is gone", async ({ page }) => {
  await open(page, { lists: [FINISHED] });
  await page.getByRole("button", { name: /Translate the manual/ }).click();
  await page.getByRole("button", { name: "Remove list" }).click();
  await page.getByRole("dialog", { name: "Remove this list?" }).getByRole("button", { name: "Remove list" }).click();
  await expect(page.getByRole("heading", { name: "Give chela several jobs at once" })).toBeVisible();
  expect(await calls(page, "remove")).toMatchObject([{ id: FINISHED.id }]);
});

test("Read only: the screen says why and offers no start or continue", async ({ page }) => {
  await open(page, { availability: "read_only", lists: [REOPENED] });
  await expect(page.getByText(/Safety is set to Read only/)).toBeVisible();
  await expect(page.getByRole("button", { name: "New job list" })).toHaveCount(0);
  await page.getByRole("button", { name: /Price table for July/ }).click();
  await expect(page.getByRole("button", { name: "Cancel the rest" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue list" })).toHaveCount(0);
});

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: an older chela: the screen says to update and offers no start or continue`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page, { availability: "old_chela", lists: [REOPENED] });
    await expect(page.getByText("This version of chela is too old for job lists. Update chela.")).toBeVisible();
    await expect(page.getByRole("button", { name: "New job list" })).toHaveCount(0);
    await expectAxeClean(page, "old chela overview");
    await page.getByRole("button", { name: /Price table for July/ }).click();
    await expect(page.getByRole("button", { name: "Cancel the rest" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue list" })).toHaveCount(0);
    await expectAxeClean(page, "old chela list");
  });

  test(`${scheme}: a job that ended without a Stop, an unreadable list and removing a cut-off list`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page, { lists: [ENDED_EARLY, UNREADABLE, REOPENED] });
    await expect(page.getByText("This list can’t be read")).toBeVisible();
    await expectAxeClean(page, "overview with an unreadable list");
    await page.getByRole("button", { name: new RegExp(ENDED_EARLY.name) }).click();
    await expect(page.getByText("This job ended before it finished.")).toBeVisible();
    await expect(page.getByText(/You stopped/)).toHaveCount(0);
    await expectAxeClean(page, "ended early");
    await page.getByRole("button", { name: "All job lists" }).click();
    await page.getByRole("button", { name: /Price table for July/ }).click();
    await expect(page.getByText("chela app closed while this list was running")).toBeVisible();
    await page.getByRole("button", { name: "Remove list" }).click();
    const dialog = page.getByRole("dialog", { name: "Remove this list?" });
    await expect(dialog).toContainText("Jobs that have not finished are cancelled first.");
    await expectAxeClean(page, "remove a cut-off list");
  });
}

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: Remove anyway, Cancel the rest, a refused folder and no chela with lists are axe-clean`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page, { lists: [REOPENED], problems: { remove: "not_confirmed", folder: "folder_settings" } });
    await page.getByRole("button", { name: /Price table for July/ }).click();
    await page.getByRole("button", { name: "Cancel the rest" }).click();
    const drop = page.getByRole("dialog", { name: "Cancel the jobs that are left?" });
    await expect(drop).toContainText("Helpers may take a few seconds to stop.");
    await expectAxeClean(page, "cancel the rest");
    await drop.getByRole("button", { name: "Go back" }).click();
    await page.getByRole("button", { name: "Remove list" }).click();
    const remove = page.getByRole("dialog", { name: "Remove this list?" });
    await remove.getByRole("button", { name: "Remove list" }).click();
    await expect(remove).toContainText("Helpers may still be working and changing files.");
    await expect(remove.getByRole("button", { name: "Keep list" })).toBeFocused();
    await expectAxeClean(page, "remove anyway");
    await remove.getByRole("button", { name: "Remove anyway" }).click();
    await expect(page.getByRole("heading", { name: "Give chela several jobs at once" })).toBeVisible();
    await page.getByRole("button", { name: "New job list" }).click();
    await page.getByRole("button", { name: "Choose folder…" }).click();
    await expect(page.getByRole("alert")).toContainText("it is used for chela’s or Claude’s settings");
    await expect(page.getByRole("button", { name: "Check and start" })).toHaveAttribute("aria-disabled", "true");
    await expectAxeClean(page, "refused folder");
  });

  test(`${scheme}: no chela, with lists: the screen stays, says why and starts nothing`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page, { availability: "no_chela", lists: [FINISHED] });
    await expect(page.getByText("chela isn’t installed or can’t be found.")).toBeVisible();
    await expect(page.getByRole("button", { name: "New job list" })).toHaveCount(0);
    await expectAxeClean(page, "no chela overview");
  });
}

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: a list whose folder is refused offers no Continue, keeps focus and is axe-clean`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page, { lists: [REOPENED], problems: { continue: "folder_settings" } });
    await page.getByRole("button", { name: /Price table for July/ }).click();
    await page.getByRole("button", { name: "Continue list" }).press("Enter");
    const why = page.getByRole("alert").filter({ hasText: "This list can’t continue." });
    await expect(why).toBeVisible();
    await expect(why.locator("..")).toBeFocused();
    await expect(page.getByRole("button", { name: "Continue list" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel the rest" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove list" })).toBeVisible();
    await expectAxeClean(page, "refused list");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Cancel the rest" })).toBeFocused();
  });
}

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: a list chela still works on from before is followed until it finishes`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page, { lists: [ELSEWHERE] });
    await expect(page.getByRole("button", { name: /Stock count.*Still working/s })).toBeVisible();
    await expectAxeClean(page, "overview, still working");
    await page.getByRole("button", { name: /Stock count/ }).click();
    await expect(page.getByText("chela is still working on this list from before")).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue list" })).toHaveCount(0);
    await expectAxeClean(page, "still working");
    await page.evaluate(() => {
      const [list] = (window as unknown as JobsWindow).__jobs.lists;
      list!.state = "finished";
      list!.jobs.forEach((j) => { j.status = "done"; });
    });
    await expect(page.getByText("Finished: 4 done, 0 couldn’t finish").first()).toBeVisible();
    await expect(page.getByText("chela is still working on this list from before")).toHaveCount(0);
  });
}

test("no chela and no lists: no sidebar item", async ({ page }) => {
  await installFakeBridge(page);
  await installFakeJobs(page, { availability: "no_chela" });
  await page.goto(MANAGED_ROUTE);
  // The host was asked and answered before the absence is read.
  await expect.poll(async () => (await calls(page, "status")).length).toBeGreaterThan(0);
  await expect(page.locator('[data-rail="connectors"]')).toBeVisible();
  await expect(page.locator('[data-rail="jobs"]')).toHaveCount(0);
});
