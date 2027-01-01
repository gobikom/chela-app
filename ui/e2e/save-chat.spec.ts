import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

// #346: on plain web "Save chat as file…" downloads a Markdown file. The text has the prompt and chela's reply, and none
// of the activity lines. Every wait is on an event or on what the page shows, never on time.

async function startTask(page: Page) {
  await page.locator('[data-task-action="new"]').first().click();
  const field = page.getByRole("textbox", { name: "Message to chela" });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
}

test("EN: saves the chat as a Markdown download with the prompt and the reply only", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  await expect(page.getByText(REPLY)).toBeVisible();
  bridge.push({ type: "activity", category: "helper_started" });
  await expect(page.getByText("Started a helper")).toBeVisible();
  await page.getByRole("button", { name: /^More actions for Task 1/ }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Save chat as file…" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^chela-task-1-\d{4}-\d{2}-\d{2}\.md$/);
  const stream = await file.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  expect(text).toContain("# Plan my folder\n");
  expect(text).toContain("## You");
  expect(text).toContain("Plan my folder");
  expect(text).toContain("## chela");
  expect(text).toContain(REPLY);
  expect(text).not.toContain("Started a helper");
  await expect(page.getByRole("status").filter({ hasText: "Chat saved." })).toHaveCount(1);
});
