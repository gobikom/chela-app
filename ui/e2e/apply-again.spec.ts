import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";
import { openBots } from "./nav";

// #404: a write the host refused `stale` offers one explicit "Apply my change again". The fake host answers `stale` when the page's
// write was built from an old revision (`changeElsewhere` moves it without telling the page). Every wait is on a frame the host
// received or on what the page shows; nothing waits on time.
const locale = (name: string) => JSON.parse(readFileSync(resolve(process.cwd(), "src", "i18n", `${name}.json`), "utf8")) as Record<string, string>;
const en = locale("en");
const BOT = { id: "b0000000-0000-4000-8000-000000000001", name: "Accounting bot", emoji: "🧾", folder: "/Users/somchai/Accounts-2026", model: null };
const MODELS = [{ id: "agent/claude-sonnet-5", provider: "claude_code" }, { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }];

async function openDisplay(page: import("@playwright/test").Page) {
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("button", { name: en["rail.settings"]!, exact: true }).click();
  await page.getByRole("tab", { name: en["settings.tab.display"]! }).click();
}
const large = (page: import("@playwright/test").Page) => page.getByRole("radiogroup", { name: "Text size" }).getByText("L", { exact: true });

test("EN: Settings stale → Apply my change again → saved over the host's newer values, focus on the control", async ({ page }) => {
  const bridge = await installFakeBridge(page, { savedPreferences: true, theme: "dark" });
  await openDisplay(page);
  bridge.changeElsewhere.preferences({ theme: "light" });
  await large(page).click();
  await expect.poll(() => bridge.preferenceResults).toEqual(["stale"]);
  const again = page.getByRole("button", { name: en["settings.apply_again"]! });
  await expect(again).toBeVisible();
  await expect(again).not.toHaveAttribute("aria-disabled"); // the snapshot after the refusal is on the page
  await expect(page.locator('input[type=radio][value="m"]')).toBeChecked(); // the host's value
  expect(bridge.managed.filter((c) => c.type === "preferences")).toHaveLength(1); // nothing was resent
  await again.click();
  await expect.poll(() => bridge.preferenceResults).toEqual(["stale", "accepted"]);
  expect(bridge.hostPreferences()).toMatchObject({ theme: "light", text_size: "l" });
  await expect(page.getByText(en["settings.applied"]!, { exact: true }).first()).toBeVisible();
  await expect(again).toHaveCount(0);
  await expect(page.locator('input[type=radio][value="l"]')).toBeChecked();
  await expect(page.locator('input[type=radio][value="l"]')).toBeFocused();
});

test("EN: changed again → the change can no longer apply, the host's value shows and there is no button", async ({ page }) => {
  const bridge = await installFakeBridge(page, { savedPreferences: true, theme: "dark" });
  await openDisplay(page);
  bridge.changeElsewhere.preferences({ theme: "light" });
  await large(page).click();
  await expect.poll(() => bridge.preferenceResults).toEqual(["stale"]);
  const again = page.getByRole("button", { name: en["settings.apply_again"]! });
  await expect(again).not.toHaveAttribute("aria-disabled");
  bridge.changeElsewhere.preferences({ text_size: "s" });
  await again.click();
  await expect.poll(() => bridge.preferenceResults).toEqual(["stale", "stale"]);
  await expect(page.locator("[data-notice]").getByText(en["settings.stale_gone"]!)).toBeVisible();
  await expect(page.getByRole("button", { name: en["settings.apply_again"]! })).toHaveCount(0);
  await expect(page.locator('input[type=radio][value="s"]')).toBeChecked();
  expect(bridge.managed.filter((c) => c.type === "preferences")).toHaveLength(2); // never resent
});

test("EN: bot edit stale → the form stays open → Apply my change again keeps the change made elsewhere", async ({ page }) => {
  const bridge = await installFakeBridge(page, { savedBots: [BOT], savedPreferences: true, models: MODELS });
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  await page.locator(`[data-bot="${BOT.id}"] [data-bot-menu]`).click();
  await page.getByRole("menuitem", { name: "Edit…" }).click();
  const form = page.getByRole("dialog");
  await form.getByRole("textbox", { name: /^Name/ }).fill("Books");
  bridge.changeElsewhere.bots([{ ...BOT, model: MODELS[1]!.id }]); // the model changed elsewhere
  await form.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => bridge.managed.filter((c) => c.type === "bots").length).toBe(1);
  const again = form.getByRole("button", { name: en["settings.apply_again"]! });
  await expect(again).toBeVisible();
  await expect(form.getByRole("textbox", { name: /^Name/ })).toHaveValue("Books");
  await expect(again).not.toHaveAttribute("aria-disabled");
  await again.click();
  await expect.poll(() => bridge.managed.filter((c) => c.type === "bots").length).toBe(2);
  expect(bridge.managed.filter((c) => c.type === "bots")[1]).toMatchObject({ bots: [{ id: BOT.id, name: "Books", model: MODELS[1]!.id }] });
  await expect(form).toBeHidden();
  await expect(page.locator(`[data-bot="${BOT.id}"]`)).toContainText("Books");
});
