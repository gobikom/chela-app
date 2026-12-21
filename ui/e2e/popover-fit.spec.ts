import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #421: the Home folder/safety popover must stay inside the window at the largest text size, in both languages,
// and every Safety row must be reachable. From 700px wide with Safety it is two columns (Folder | Safety) and both Safety rows
// are visible without scrolling; below that it is one column with a fade while more is below. No timers: every wait is an
// event (dialog visible, fonts ready, resize).

const SIZES = [{ width: 960, height: 832 }, { width: 960, height: 700 }, { width: 960, height: 640 }];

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

        {
          // Two columns: nothing in the Safety column needs scrolling to be seen.
          await expect(dialog.locator('[data-popover-columns="2"]')).toBeVisible();
          const column = dialog.locator('[data-popover-columns="2"] > :nth-child(2)');
          const metrics = await column.evaluate((el) => ({ top: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight }));
          expect(metrics.top).toBe(0);
          expect(metrics.sh, `Safety column ${metrics.sh}px of ${metrics.ch}px`).toBeLessThanOrEqual(metrics.ch + 1);
          const box = await fit(page);
          const targets = [...await dialog.locator('input[name$="-safety-choice"]').locator("xpath=..").all(), dialog.locator("[data-boundary]")];
          for (const target of targets) {
            const r = await target.boundingBox();
            expect(r).not.toBeNull();
            expect(r!.y).toBeGreaterThanOrEqual(box.top);
            expect(r!.y + r!.height).toBeLessThanOrEqual(box.bottom + 1);
          }
        }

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

// Below 700px wide the popover is one column; the fade shows exactly while more is below.
for (const lang of ["th", "en"] as const) {
  test(`${lang} 680x640: one column, the fade follows the scroll position and the popover fits`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem("lang", value), lang);
    await page.setViewportSize({ width: 680, height: 640 });
    await installFakeBridge(page, {});
    await page.goto(`${MANAGED_ROUTE}&ts=l`);
    await page.locator('[data-task-action="new"]').first().click();
    await expect(page.locator("[data-home]")).toBeVisible();
    await page.locator('[data-chips="home"] [data-chip="safety"]').click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const scroller = dialog.locator('[data-popover-columns="1"]');
    await expect(scroller).toBeVisible();
    await expect(dialog.locator('[data-popover-columns="2"]')).toHaveCount(0);
    const fade = scroller.locator("[data-scroll-fade]");
    const { sh, ch } = await scroller.evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }));
    expect(await fade.isVisible()).toBe(sh > ch + 1);
    if (sh > ch + 1) {
      await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await expect(fade).toBeHidden();
    }
    expectInside(await fit(page));
  });
}
