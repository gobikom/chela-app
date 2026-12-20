import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #421: the Home folder/safety popover must stay inside the window at the largest text size, in both languages,
// and every Safety row must be reachable. No timers: every wait is an event (dialog visible, fonts ready, resize).

const SIZES = [{ width: 960, height: 832 }, { width: 960, height: 640 }];

type Fit = { top: number; bottom: number; left: number; right: number; vw: number; vh: number };

async function fit(page: Page): Promise<Fit> {
  return page.getByRole("dialog").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, vw: innerWidth, vh: innerHeight };
  });
}

function expectInside(f: Fit) {
  expect(f.top).toBeGreaterThanOrEqual(0);
  expect(f.left).toBeGreaterThanOrEqual(0);
  expect(f.bottom).toBeLessThanOrEqual(f.vh);
  expect(f.right).toBeLessThanOrEqual(f.vw);
}

for (const lang of ["th", "en"] as const) {
  for (const size of SIZES) {
    for (const chip of ["folder", "safety"] as const) {
      test(`${lang} ${size.width}x${size.height}: the ${chip} popover fits the window and its Safety rows are reachable`, async ({ page }) => {
        await page.addInitScript((value) => localStorage.setItem("lang", value), lang);
        await page.setViewportSize(size);
        await installFakeBridge(page, {});
        await page.goto(`${MANAGED_ROUTE}&ts=l`);
        await page.locator('[data-task-action="new"]').first().click();
        await expect(page.locator("[data-home]")).toBeVisible();
        await page.locator(`[data-chips="home"] [data-chip="${chip}"]`).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        expectInside(await fit(page));

        // Reachable: the last Safety row can be scrolled into the popover's own box, which is itself in the window.
        const last = dialog.locator('input[name$="-safety-choice"]').last().locator("xpath=..");
        await last.scrollIntoViewIfNeeded();
        const row = await last.boundingBox();
        const box = await fit(page);
        expect(row).not.toBeNull();
        expect(row!.y).toBeGreaterThanOrEqual(box.top);
        expect(row!.y + row!.height).toBeLessThanOrEqual(box.bottom + 1);
        expectInside(box);

        // Late layout: the window changes after the popover opened (awaited resize, no sleep) and it still fits.
        await page.setViewportSize({ width: size.width, height: size.height - 120 });
        await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        expectInside(await fit(page));
      });
    }
  }
}
