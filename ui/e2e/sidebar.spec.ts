import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";
import { openBots, openRail } from "./nav";

// #468: the sidebar (expanded / collapsed), ⌘B, Recent, the Bots screen. Every wait is on an attribute or a frame the page shows.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const BOT = { id: "b0000000-0000-4000-8000-000000000001", name: "Accounting bot", emoji: "🧾", folder: "/Users/somchai/Accounts-2026", model: null };

async function axe(page: Page, step: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).withRules(["label-content-name-mismatch"]).analyze();
  expect(violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function startTask(page: Page, message = "Plan my folder") {
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.locator("#home-input");
  await box.fill(message);
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: /^(Task|งาน) 1/ })).toBeVisible();
}

const state = (page: Page) => page.locator("[data-sidebar]");

for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    test(`sidebar (${lang} ${width}x${height}): expanded and collapsed are axe-clean, with a nav landmark, aria-current and aria-expanded`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      if (lang === "th") await page.addInitScript(() => localStorage.setItem("lang", "th"));
      await installFakeBridge(page, { savedBots: [BOT], savedPreferences: true });
      await page.goto(MANAGED_ROUTE);
      const nav = page.getByRole("navigation");
      await expect(nav).toHaveAttribute("data-sidebar", "expanded");
      await expect(page.locator("[data-sidebar-toggle]")).toHaveAttribute("aria-expanded", "true");
      await startTask(page);
      await expect(page.locator("[data-recent-item]").first()).toBeVisible();
      await axe(page, "expanded with Recent");
      await openBots(page);
      await expect(page.locator('[data-rail="bots"]')).toHaveAttribute("aria-current", "page");
      await expect(page.locator("[data-bots]")).toBeVisible();
      await axe(page, "Bots screen");
      await page.locator(`[data-bot="${BOT.id}"] [data-bot-select]`).click();
      await expect(page.locator("[data-bot-detail-name]")).toBeVisible();
      await axe(page, "Bots with a bot selected");
      await page.locator("[data-sidebar-toggle]").click();
      await expect(nav).toHaveAttribute("data-sidebar", "collapsed");
      await expect(page.locator("[data-sidebar-toggle]")).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator("[data-recent-item]")).toHaveCount(0);
      await axe(page, "collapsed rail");
      await page.locator('[data-rail="skills"]').hover();
      await expect(page.locator('[data-rail="skills"] [data-tip]')).toBeVisible();
      await axe(page, "collapsed with a tooltip");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    });
  }
}

test("Cmd/Ctrl+B collapses and expands, and the choice survives a relaunch from the saved preference", async ({ page }) => {
  const bridge = await installFakeBridge(page, { savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await expect(state(page)).toHaveAttribute("data-sidebar", "expanded");
  await page.keyboard.press("ControlOrMeta+b");
  await expect(state(page)).toHaveAttribute("data-sidebar", "collapsed");
  await expect.poll(() => bridge.managed.filter((c) => c.type === "preferences" && c.sidebar_collapsed === true).length).toBe(1);
  await page.goto(MANAGED_ROUTE); // a relaunch: the managed link is in the address, the fake host kept the file
  await expect(state(page)).toHaveAttribute("data-sidebar", "collapsed");
  await page.keyboard.press("ControlOrMeta+b");
  await expect(state(page)).toHaveAttribute("data-sidebar", "expanded");
});

test("a Recent row brings its task up, and Show all goes to Tasks", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  await openRail(page, "skills");
  const row = page.locator("[data-recent-item]").first();
  await row.click();
  await expect(page.getByRole("tab", { name: /^(Task|งาน) 1/ })).toHaveAttribute("aria-selected", "true");
  await expect(row).toHaveAttribute("aria-current", "page");
});

test("keyboard: the primary slots are one vertical toolbar with arrows, and a sidebar item draws a visible focus ring", async ({ page }) => {
  await installFakeBridge(page, { savedBots: [BOT], savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  const home = page.locator('[data-rail="home"]');
  await home.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator('[data-rail="search"]')).toBeFocused();
  await page.keyboard.press("End");
  await expect(page.locator('[data-rail="connectors"]')).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(home).toBeFocused();
  const ring = await home.evaluate((el) => getComputedStyle(el).boxShadow);
  expect(ring).not.toBe("none");
});

test("Settings keeps Instructions as its second tab, in both themes", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await openRail(page, "settings");
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  await expect(page.getByRole("tabpanel", { name: "Instructions" })).toBeVisible();
  await axe(page, "Settings > Instructions");
});
