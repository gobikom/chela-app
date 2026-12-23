import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #492 PR4: Settings › Chat history is a tab of its own (between Setup check and About), the sidebar's empty Recent links to it, the command
// palette has an entry for it, and Home no longer has an Import button. On plain web only the file link shows (nothing is kept to clear; Clear
// itself is covered in chat-history.spec.ts with the desktop history stub). Every wait is on an event or on what the page shows, never on time.

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const WORDS = {
  en: { tab: "Chat history", file: "Choose a file instead…", importHeading: "Import chats", none: "No chats yet.", link: "Import chats from other apps", clear: "Clear", palette: "Settings › Chat history" },
  th: { tab: "ประวัติแชท", file: "เลือกไฟล์แทน…", importHeading: "นำเข้าแชท", none: "ยังไม่มีแชท", link: "นำเข้าแชทจากแอปอื่น", clear: "ล้างข้อมูล", palette: "ตั้งค่า › ประวัติแชท" },
} as const;

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function noHorizontalScroll(page: Page, step: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `horizontal scroll at: ${step}`).toBeLessThanOrEqual(0);
}

async function useThai(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  await page.getByText("ภาษาไทย", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "th");
}

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`Settings › Chat history (${lang}, ${scheme}): the tab sits before About, shows the file link only, is axe-clean and does not scroll sideways`, async ({ page }) => {
      const w = WORDS[lang];
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await installFakeBridge(page);
      await page.goto(MANAGED_ROUTE);
      await expect(page.locator("html")).toHaveCSS("color-scheme", scheme);
      if (lang === "th") await useThai(page);
      else await page.getByRole("button", { name: "Settings", exact: true }).click();
      const tabs = page.getByRole("tablist", { name: lang === "en" ? "Settings" : "ตั้งค่า" }).getByRole("tab");
      const names = await tabs.allTextContents();
      expect(names.indexOf(w.tab)).toBe(names.length - 2);
      await tabs.filter({ hasText: w.tab }).click();
      await expect(page.getByRole("tab", { name: w.tab })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByRole("heading", { level: 2, name: w.importHeading })).toBeVisible();
      await expect(page.getByRole("button", { name: w.file })).toBeVisible();
      // Plain web keeps nothing, so there is nothing to clear and no Clear section.
      await expect(page.getByRole("heading", { level: 2, name: w.clear, exact: true })).toHaveCount(0);
      // The empty Recent in the sidebar says so and links here.
      await expect(page.locator("[data-recent-empty]")).toHaveText(w.none);
      await expect(page.getByRole("button", { name: w.link })).toBeVisible();
      await expectAxeClean(page, `chat history tab ${lang} ${scheme}`);
      await noHorizontalScroll(page, `chat history tab ${lang} ${scheme}`);
      await page.screenshot({ path: `e2e/out/tab-${lang}-${scheme}.png` });
    });
  }
}

test("EN: the empty Recent link opens Settings › Chat history and Home has no Import button", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await expect(page.locator("[data-home-closed]").getByRole("heading", { name: "Earlier chats" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Import a chat/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Import chats from other apps" }).click();
  await expect(page.getByRole("tab", { name: "Chat history" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
});

test("EN: the command palette has Settings › Chat history and Enter opens that tab", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="search"]').click();
  await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  await page.keyboard.type("chat history");
  await expect(page.getByRole("option", { name: /Settings › Chat history/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: "Chat history" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("dialog", { name: "Command palette" })).toHaveCount(0);
});

test("EN: About no longer has Clear chat history", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "About" }).click();
  await expect(page.getByRole("button", { name: "Clear chat history…" })).toHaveCount(0);
  await expect(page.getByText("Chat history", { exact: true })).toHaveCount(1); // only the tab itself
});

test("EN: the Recent link from another Settings tab opens Chat history and puts focus on the Settings heading", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "About" }).click();
  await page.getByRole("button", { name: "Import chats from other apps" }).click();
  await expect(page.getByRole("tab", { name: "Chat history" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
});
