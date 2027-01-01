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
  await expect(closed.getByRole("heading", { name: "Earlier chats" })).toBeVisible();
  await closed.getByRole("button", { name: /^Task 1/ }).click();
  await expect(page.getByRole("heading", { name: "Task 1 (closed)" })).toBeFocused();
  await expect(page.getByText(REPLY)).toBeVisible();
  // The chat is read-only: the only message box is "Continue in chela" (#509).
  await expect(page.getByRole("textbox")).toHaveCount(1);
  await expect(page.locator("[data-continue]").getByRole("textbox")).toHaveCount(1);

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
  expect(text).toMatch(/^# Plan my folder\n/);
  expect(text).toContain(REPLY);
});

// #509: an Earlier chat from a closed task can be continued like an imported one: the recent part of it goes with the first prompt
// as reference text (not an exact resume), and the new task's bubble shows only what was typed plus one fixed note.
test("EN: Continue in chela under a closed task's chat starts a new task with the 'Earlier chat attached' note", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const field = page.getByRole("textbox", { name: "Message to chela" });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByText(REPLY)).toBeVisible();
  await page.locator('[data-task-action="close"]').first().click();
  await expect(page.getByRole("tab")).toHaveCount(0);

  await page.locator("[data-home-closed]").getByRole("button", { name: /^Task 1/ }).click();
  await expect(page.getByRole("heading", { name: "Task 1 (closed)" })).toBeFocused();
  const section = page.locator("[data-continue]");
  await expect(section.getByRole("heading", { name: "Continue in chela" })).toBeVisible();
  await expect(section).toContainText("This is not an exact resume.");
  await section.getByRole("textbox", { name: "Message to chela" }).fill("Now write the summary");
  await section.getByRole("button", { name: "Send" }).click();

  await expect(page.getByRole("tab", { name: /^Task 2/ })).toBeVisible();
  // The closed Task 1 is not open again: Task 2 is the only open tab.
  await expect(page.getByRole("tab")).toHaveCount(1);
  await expect(page.getByText("Now write the summary")).toBeVisible();
  await expect(page.getByText("Earlier chat attached")).toBeVisible();
  // The messages that were sent show above as reference only, in the labelled region.
  await expect(page.getByRole("region", { name: "Earlier chat · reference only" }).getByText("Plan my folder")).toBeVisible();
  await expect(page.getByText("IMPORTED CHAT START")).toHaveCount(0);
  await expect(page.locator("[data-prompt-note]")).not.toContainText("IMPORTED CHAT");
  await expect.poll(() => bridge.sent.filter((f) => f.type === "managed_prompt" && String(f.text).includes("Now write the summary")).length).toBe(1);
  const sent = String(bridge.sent.filter((f) => f.type === "managed_prompt").at(-1)!.text);
  expect(sent).toContain("an earlier chela chat");
  expect(sent).toContain("User: Plan my folder");
  expect(sent).toContain(`chela: ${REPLY}`);
  expect(sent.endsWith("Now write the summary")).toBe(true);
});
