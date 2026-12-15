import { expect, test } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

// #348: a closed task's chat stays on Home until the app is quit, read-only, and can be saved. Every wait is on an event
// or on what the page shows, never on time.

test("EN: a closed task is listed on Home, opens read-only with its reply, and saves as a download", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const field = page.getByRole("textbox", { name: "Message to chela" });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByText(REPLY)).toBeVisible();
  await page.locator('[data-task-action="close"]').first().click();
  await expect(page.getByRole("tab")).toHaveCount(0);

  const closed = page.locator("[data-home-closed]");
  await expect(closed.getByRole("heading", { name: "Closed this session" })).toBeVisible();
  await closed.getByRole("button", { name: /^Task 1/ }).click();
  await expect(page.getByRole("heading", { name: "Task 1 (closed)" })).toBeFocused();
  await expect(page.getByText(REPLY)).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);

  // #350: Find works in the closed chat; Esc closes the bar and the view stays.
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("searchbox", { name: "Find text" }).fill("short plan");
  await expect(page.getByRole("search").getByText(/^1 of \d+$/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("search")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Task 1 (closed)" })).toBeVisible();

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save chat as file…" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^chela-task-1-\d{4}-\d{2}-\d{2}\.md$/);
  const chunks: Buffer[] = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  expect(text).toContain("Plan my folder");
  expect(text).toContain(REPLY);
});
