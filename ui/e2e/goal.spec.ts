import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import en from "../src/i18n/en.json" with { type: "json" };
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((rule) => rule.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((rule) => `${rule.id}: ${rule.nodes.map((node) => node.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function startTask(page: Page) {
  const field = page.getByRole("textbox", { name: en["chat.input_label"] });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByRole("log").getByText(REPLY, { exact: true })).toBeVisible();
}

for (const [width, height, colorScheme] of [[1280, 800, "light"], [960, 640, "dark"]] as const) {
  test(`set, change and remove the goal of an open chat (${colorScheme})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("lang", "en"));
    const bridge = await installFakeBridge(page, { canGoal: true });
    await page.goto(MANAGED_ROUTE);
    await startTask(page);

    const more = page.getByRole("button", { name: /^More actions for Task 1/ });
    await expect(more).toBeVisible();
    await more.click();
    const setItem = page.getByRole("menuitem", { name: "Set a goal…", exact: true });
    await expect(setItem).toBeVisible();
    await expectAxeClean(page, "task menu with goal");
    await setItem.click();

    let dialog = page.getByRole("dialog", { name: "Goal of this chat", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("chela keeps the goal in mind in every reply in this chat, also after older messages are summed up. It does not start work by itself.", { exact: true })).toBeVisible();
    const field = dialog.getByRole("textbox", { name: "What do you want to reach?", exact: true });
    const save = dialog.getByRole("button", { name: "Save goal", exact: true });
    await expect(field).toHaveValue("");
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await expect(dialog.getByRole("button", { name: "Remove goal", exact: true })).toHaveCount(0);

    await field.fill("Sort photos by month");
    await expect(dialog.getByText("20 / 2,000", { exact: true })).toBeVisible();
    await expect(save).not.toHaveAttribute("aria-disabled", "true");
    await expectAxeClean(page, "goal dialog");
    await save.click();

    await expect.poll(() => bridge.sent.filter((frame) => frame.type === "set_goal")).toHaveLength(1);
    await expect(dialog).toBeHidden();
    const line = page.locator("[data-goal-line]");
    await expect(line).toContainText("Goal:");
    await expect(line).toContainText("Sort photos by month");
    await expect(line.getByTitle("Sort photos by month")).toBeVisible();
    await expectAxeClean(page, "goal line");

    // The line's edit button opens the same dialog with the current goal, and focus comes back to it.
    const edit = line.getByRole("button", { name: "Change the goal", exact: true });
    await edit.click();
    dialog = page.getByRole("dialog", { name: "Goal of this chat", exact: true });
    await expect(field).toHaveValue("Sort photos by month");
    await expect(save).toHaveAttribute("aria-disabled", "true");
    const remove = dialog.getByRole("button", { name: "Remove goal", exact: true });

    // Over the limit: the counter says so, also to a screen reader, and Save is off.
    await field.fill("a".repeat(2_001));
    await expect(dialog.getByText(/2,001 \/ 2,000/)).toBeVisible();
    await expect(dialog.getByText("A goal can be up to 2,000 characters long.", { exact: true })).toBeAttached();
    await expect(save).toHaveAttribute("aria-disabled", "true");

    // Under 2,000 letters, but more bytes than chela reads: said next to the counter.
    await field.fill("\u0e01".repeat(1_366));
    await expect(dialog.getByText("1,366 / 2,000 · This goal is too long for chela. Make it shorter.", { exact: true })).toBeVisible();
    await expect(save).toHaveAttribute("aria-disabled", "true");

    // While a reply runs, Save and Remove are off with the waiting line, but typing stays.
    bridge.push({ type: "turn_started" });
    await expect(dialog.getByText("You can change the goal when no reply is running and nothing is waiting.", { exact: true })).toBeVisible();
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await expect(remove).toHaveAttribute("aria-disabled", "true");
    await field.fill("Sort photos by month and place");
    await expect(field).toHaveValue("Sort photos by month and place");
    bridge.push({ type: "turn_ended", stop_reason: "done" });
    await expect(save).not.toHaveAttribute("aria-disabled", "true");

    // The word "clear" is refused, without a special text, and the dialog stays open with the draft.
    await field.fill("clear");
    await save.click();
    await expect(dialog.getByText("chela did not accept this goal. Change the words and try again.", { exact: true })).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(field).toHaveValue("clear");
    await expectAxeClean(page, "refused goal");

    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(edit).toBeFocused();
    await expect(line).toContainText("Sort photos by month");

    // The task menu now says "Change the goal…", and Remove clears it.
    await more.click();
    const changeItem = page.getByRole("menuitem", { name: "Change the goal…", exact: true });
    await expect(changeItem).toBeVisible();
    await changeItem.click();
    dialog = page.getByRole("dialog", { name: "Goal of this chat", exact: true });
    await dialog.getByRole("button", { name: "Remove goal", exact: true }).click();
    await expect.poll(() => bridge.sent.filter((frame) => frame.type === "set_goal").at(-1)).toMatchObject({ text: "" });
    await expect(dialog).toBeHidden();
    await expect(page.locator("[data-goal-line]")).toHaveCount(0);
    await expect(more).toBeFocused();
  });
}

test("a masked, unsaved goal starts the field empty and says it is not saved", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.addInitScript(() => localStorage.setItem("lang", "en"));
  await installFakeBridge(page, { canGoal: true, goal: { text: "Sort photos · [REDACTED:key]", saved: false } });
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  const line = page.locator("[data-goal-line]");
  await expect(line).toContainText("This goal is not saved. It is lost when you close this task.");
  await expect(line.getByTitle("Sort photos · [REDACTED:key]")).toBeVisible();
  await expectAxeClean(page, "unsaved goal line");
  await line.getByRole("button", { name: "Change the goal", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Goal of this chat", exact: true });
  const field = dialog.getByRole("textbox", { name: "What do you want to reach?", exact: true });
  await expect(field).toHaveValue("");
  await expect(dialog.getByText("Part of the goal was hidden because it looked like a password or key. Write the goal again without it.", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Remove goal", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save goal", exact: true })).toHaveAttribute("aria-disabled", "true");
  await expectAxeClean(page, "masked goal dialog");
});

// Only a real browser ignores focus() inside an `inert` page, so this is checked here.
test("removing the goal from its line moves focus to the message box", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.addInitScript(() => localStorage.setItem("lang", "en"));
  await installFakeBridge(page, { canGoal: true, goal: { text: "Sort photos", saved: true } });
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  const line = page.locator("[data-goal-line]");
  await line.getByRole("button", { name: "Change the goal", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Goal of this chat", exact: true });
  await dialog.getByRole("button", { name: "Remove goal", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(line).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: en["chat.input_label"] })).toBeFocused();
});
