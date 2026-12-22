import type { Page } from "@playwright/test";

/** Opens a screen from the sidebar and waits for its `aria-current`: every wait is on what the page shows. */
export async function openRail(page: Page, key: string): Promise<void> {
  const item = page.locator(`[data-rail="${key}"]`);
  await item.click();
  await item.and(page.locator('[aria-current="page"]')).waitFor();
}

/** The Bots screen (sidebar). */
export const openBots = (page: Page) => openRail(page, "bots");
