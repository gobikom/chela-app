import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY, type FakeBridge } from "./fake-bridge";

// #344: chela's sub-agents show as "Helpers" in the task's right pane. The fake bridge pushes the frames the bridge
// sends for `subagent_start` / `subagent_end`; every wait is on what the page shows, never on time.

async function startTask(page: Page, box: string, tab: RegExp) {
  await page.locator('[data-task-action="new"]').first().click();
  const field = page.getByRole("textbox", { name: box });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByRole("tab", { name: tab })).toBeVisible();
}

const push = (bridge: FakeBridge) => {
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "helper_started", helper: 0, kind: "explore", model: "agent/claude-sonnet-5" });
  bridge.push({ type: "activity", category: "helper_started" });
  bridge.push({ type: "helper_started", helper: 1, kind: "custom", model: "" });
  bridge.push({ type: "activity", category: "helper_started" });
  bridge.push({ type: "helper_ended", helper: 0, status: "ok", duration_secs: 61.3 });
  bridge.push({ type: "activity", category: "helper_finished" });
};

test("EN: the Helpers card lists running and finished helpers, with status in words", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTask(page, "Message to chela", /^Task 1/);
  await expect(page.getByText(REPLY)).toBeVisible();
  const pane = page.getByRole("complementary", { name: "Task details" });
  await expect(pane.getByRole("heading", { name: "Helpers" })).toHaveCount(0);
  push(bridge);
  const card = pane.getByRole("region", { name: "Helpers" });
  await expect(card).toBeVisible();
  await expect(card.getByText("1 running")).toBeVisible();
  const rows = card.getByRole("listitem");
  await expect(rows).toHaveCount(2);
  // Running first, then the finished one.
  await expect(rows.nth(0)).toContainText("Custom helper");
  await expect(rows.nth(0)).toContainText("Running");
  await expect(rows.nth(1)).toContainText("Explore helper");
  await expect(rows.nth(1)).toContainText("Done");
  await expect(rows.nth(1)).toContainText("1:01");
  // The ticking clock is not in a live region.
  expect(await card.locator("[aria-live]").count()).toBe(0);
  await expect(pane.getByText("Started a helper")).toHaveCount(2);
  await expect(pane.getByText("A helper ended")).toHaveCount(1);
  // The turn ends with a helper still running: it reads Stopped.
  bridge.push({ type: "turn_ended", stop_reason: "done" });
  await expect(card.getByText("None running")).toBeVisible();
  await expect(rows.nth(0)).toContainText("Stopped");
});

test("TH: the Helpers card reads in Thai", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lang", "th"));
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTask(page, "ข้อความถึง chela", /^งาน 1/);
  await expect(page.getByText(REPLY)).toBeVisible();
  push(bridge);
  const card = page.getByRole("complementary", { name: "รายละเอียดงาน" }).getByRole("region", { name: "ผู้ช่วย" });
  await expect(card).toBeVisible();
  await expect(card.getByText("กำลังทำงาน 1 ตัว")).toBeVisible();
  const rows = card.getByRole("listitem");
  await expect(rows.nth(0)).toContainText("ผู้ช่วยแบบกำหนดเอง");
  await expect(rows.nth(1)).toContainText("ผู้ช่วยสำรวจ");
  await expect(rows.nth(1)).toContainText("เสร็จ");
});
