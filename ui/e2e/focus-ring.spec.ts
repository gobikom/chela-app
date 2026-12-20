import { expect, test, type Locator, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #376: a mouse click never leaves a focus ring on the chat log or on a task tab; a key press brings it back. WebKit (the
// macOS app) is not available here, so the page is driven the way WebKit behaves: focus stays where it was while a pointer
// press happens elsewhere. Every wait is on an assertion that retries, never on time.

async function openTask(page: Page) {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const field = page.getByRole("textbox", { name: "Message to chela" });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
}

const pointerPress = (page: Page) => page.evaluate(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
const modality = (page: Page) => expect(page.locator("html"));
// The tab's visible ring (#375 T3) is an inset box-shadow on its ::before; the outline itself is transparent for forced colors.
const tabRing = (tab: Locator) => tab.evaluate((el) => getComputedStyle(el, "::before").boxShadow);

test("the chat log shows its ring for the keyboard, not after a pointer press, and the ring returns on a key", async ({ page }) => {
  await openTask(page);
  const log = page.getByRole("log");
  await log.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(log).toBeFocused();
  await modality(page).toHaveAttribute("data-input", "keyboard");
  await expect(log).not.toHaveCSS("outline-style", "none");

  await pointerPress(page);
  await expect(log).toBeFocused();
  await modality(page).toHaveAttribute("data-input", "pointer");
  await expect(log).toHaveCSS("outline-style", "none");

  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await modality(page).toHaveAttribute("data-input", "keyboard");
  await expect(log).not.toHaveCSS("outline-style", "none");
});

test("a keyboard-focused task tab loses its ring after a pointer press and gets it back on a key", async ({ page }) => {
  await openTask(page);
  const tab = page.getByRole("tab", { name: /^Task 1/ });
  await tab.focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab).toBeFocused();
  await expect(tab).not.toHaveCSS("outline-style", "none");
  await expect.poll(() => tabRing(tab)).toContain("inset");

  await pointerPress(page);
  await expect(tab).toBeFocused();
  await expect(tab).toHaveCSS("outline-style", "none");
  await expect.poll(() => tabRing(tab)).toBe("none");

  await page.keyboard.press("ArrowLeft");
  await modality(page).toHaveAttribute("data-input", "keyboard");
  await expect(tab).not.toHaveCSS("outline-style", "none");
  await expect.poll(() => tabRing(tab)).toContain("inset");
});

test("a real mouse click on the chat log draws no ring", async ({ page }) => {
  await openTask(page);
  const log = page.getByRole("log");
  await log.click({ position: { x: 4, y: 4 } });
  await modality(page).toHaveAttribute("data-input", "pointer");
  await expect(log).toHaveCSS("outline-style", "none");
});

test("forced colours keep the ring, whatever was used last", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await openTask(page);
  const log = page.getByRole("log");
  await log.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await pointerPress(page);
  await modality(page).toHaveAttribute("data-input", "pointer");
  await expect(log).not.toHaveCSS("outline-style", "none");
});
