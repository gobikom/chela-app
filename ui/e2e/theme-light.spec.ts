import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

// #375: the chela cyan (#22d3ee) is a fill only; on a white surface it is 1.8:1, so leftover accent TEXT fails axe's
// color-contrast here. Axe does not measure borders or indicators (underlines, radio dots, rings): those are guarded by
// contrast.test.ts (token pairs) and the focus-ring / segment e2e checks. Both themes are forced through the OS scheme.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme} theme: Home, a task with a reply, Settings and Changes are axe-clean`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 960, height: 640 });
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await expect(page.locator("html")).toHaveCSS("color-scheme", scheme);
    await page.locator('[data-task-action="new"]').first().click();
    const box = page.getByRole("textbox", { name: "Message to chela" });
    await expect(box).toBeFocused();
    await expectAxeClean(page, `${scheme}: home`);
    await box.fill("Plan my folder");
    await box.press("Enter");
    await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
    await expect(page.getByText(REPLY)).toBeVisible();
    await expectAxeClean(page, `${scheme}: task with a reply`);
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    await page.getByRole("tab", { name: "Language & display" }).click();
    await expectAxeClean(page, `${scheme}: settings, language and display`);
    await page.locator('[data-rail="changes"]').click();
    await expect(page.getByRole("button", { name: "Folders", exact: true })).toBeVisible();
    await expectAxeClean(page, `${scheme}: changes`);
  });
}
