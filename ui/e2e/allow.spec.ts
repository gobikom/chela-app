import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import en from "../src/i18n/en.json" with { type: "json" };
import th from "../src/i18n/th.json" with { type: "json" };
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// "Allow all": picked on the Safety menu for one task, confirmed every time, shown for the task's whole life and gone
// from the composer afterwards. Keyboard only; light and dark; 480 to 1280 px; English and Thai.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.ALLOW_SHOTS;

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

/** Tabs forward until `target` holds focus: the flow must be reachable by keyboard alone. */
async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 60; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error("not reachable with Tab");
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
const creates = (bridge: { managed: Record<string, unknown>[] }) => bridge.managed.filter((c) => c.type === "create");

async function expectAllowIcon(icon: Locator, label: string) {
  await expect(icon).toBeVisible();
  await expect(icon).toHaveAttribute("title", label);
  await expect(icon).toHaveAttribute("aria-hidden", "true");
  await expect(icon.locator("svg")).toBeVisible();
  await expect(icon).toHaveText("");
}

async function inside(page: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  const view = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width);
  expect(box.y + box.height).toBeLessThanOrEqual(view.height);
}

for (const [lang, words] of [["en", en], ["th", th]] as const) {
  for (const scheme of ["light", "dark"] as const) {
    for (const width of [480, 960, 1280]) {
      test(`Allow all by keyboard: ${lang} ${scheme} ${width}`, async ({ page }) => {
        const smallest = width === 960;
        await page.setViewportSize({ width, height: smallest ? 640 : 760 });
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
        const bridge = await installFakeBridge(page, { ask: { available: true, language: lang } });
        if (smallest) bridge.changeElsewhere.preferences({ text_size: "l" });
        await page.goto(MANAGED_ROUTE);
        if (smallest) {
          await expect(page.locator("html")).toHaveAttribute("data-text-size", "l");
          await expect(page.locator("[data-sidebar]")).toHaveAttribute("data-sidebar", "expanded");
        }
        const firstTitle = smallest ? `Plan my folder ${"with a very long first title ".repeat(4).trim()}` : "Plan my folder";
        const chip = page.locator('[data-chip="safety"]');
        const all = page.getByRole("radio", { name: words["safety.allow_all"] });

        await tabTo(page, chip);
        await page.keyboard.press("Enter");
        await expect(all).not.toBeChecked();
        await tabTo(page, page.locator('[data-focus-key="safety:workspace-write"]'));
        await page.keyboard.press("ArrowDown");
        await expect(all).toBeChecked();
        await expect(all).toBeFocused();
        await expect(page.getByRole("switch")).toHaveCount(0);
        await expect(page.locator("[data-ask-none]")).toHaveText(words["safety.ask_none"]);
        await expect(chip).toContainText(words["safety.short.allow-all"]);
        await inside(page, page.getByRole("dialog"));
        await expectAxeClean(page, "menu");
        await shot(page, `menu-${lang}-${scheme}-${width}`);
        await page.keyboard.press("Escape");
        await expect(chip).toBeFocused();

        const message = page.getByRole("textbox").first();
        await message.focus();
        await page.keyboard.type(firstTitle);
        await page.keyboard.press("Enter");
        const dialog = page.getByRole("dialog", { name: words["allow.title"] });
        const cancel = dialog.getByRole("button", { name: words["safety.cancel"] });
        const confirm = dialog.getByRole("button", { name: words["allow.confirm"] });
        await expect(cancel).toBeFocused();
        await inside(page, dialog);
        await inside(page, confirm);
        await expectAxeClean(page, "confirm");
        await shot(page, `confirm-${lang}-${scheme}-${width}`);

        const send = page.locator('[data-task-action="send"]');
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(send).toBeFocused();
        await expect(message).toHaveValue(firstTitle);
        await page.keyboard.press("Enter");
        await expect(cancel).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(dialog).toBeHidden();
        await expect(send).toBeFocused();
        await expect(message).toHaveValue(firstTitle);
        expect(creates(bridge)).toEqual([]);

        await page.keyboard.press("Enter");
        await confirm.dblclick();
        const bar = page.locator("[data-folder-bar]");
        await expectAllowIcon(bar.locator("[data-allow-all]"), words["safety.short.allow-all"]);
        expect(creates(bridge)).toHaveLength(1);
        expect(creates(bridge)[0]).toMatchObject({ sandbox: "allow-all", confirm_allow_all: true });
        expect(creates(bridge)[0]).not.toHaveProperty("ask_commands");
        expect(bridge.managed.filter((c) => c.type === "preferences")).toEqual([]);

        const tab = page.getByRole("tab", { name: new RegExp(`, ${words["safety.short.allow-all"]}, `) });
        await expectAllowIcon(tab.locator("[data-allow-all]"), words["safety.short.allow-all"]);
        const recent = page.locator("[data-recent-item]", { hasText: "Plan my folder" });
        await expect(recent).toHaveAccessibleName(new RegExp(`, ${words["safety.short.allow-all"]}$`));
        await expectAllowIcon(recent.locator("[data-allow-all]"), words["safety.short.allow-all"]);
        const locked = page.locator('[data-chips="task"] button');
        await expect(locked.locator("[data-allow-all]")).toHaveText(words["safety.short.allow-all"]);
        await expectAxeClean(page, "running");
        await shot(page, `running-${lang}-${scheme}-${width}`);
        await tabTo(page, locked);
        await page.keyboard.press("Enter");
        await expect(page.locator("[data-ask-none]")).toContainText(words["safety.ask_none"]);
        await expect(page.locator("[data-ask-none]")).toContainText(words["ctx.boundary_all"]);
        await expectAxeClean(page, "locked chip");
        await shot(page, `locked-${lang}-${scheme}-${width}`);
        await page.keyboard.press("Escape");
        await expect(locked).toBeFocused();

        // The composer is back at the saved level for the next task.
        await page.locator('[data-task-action="new"]').click();
        await expect(chip).toContainText(words["safety.short.workspace-write"]);
        await chip.click();
        await expect(all).not.toBeChecked();
        await expect(page.locator('[data-focus-key="safety:workspace-write"]')).toBeChecked();
        await page.keyboard.press("Escape");
        const row = page.locator("[data-home-tasks] [data-allow-all]");
        await expectAllowIcon(row, words["safety.short.allow-all"]);
        await row.scrollIntoViewIfNeeded();
        await expectAxeClean(page, "home list");
        await shot(page, `home-list-${lang}-${scheme}-${width}`);

        if (smallest) {
          // A second long title shares the available tab and Recent space with the first.
          const secondTitle = `Review the other folder ${"with a very long second title ".repeat(4).trim()}`;
          const next = page.getByRole("textbox", { name: words["chat.input_label"] });
          await next.fill(secondTitle);
          await next.press("Enter");
          await expect(page.getByRole("tab", { name: /Review the other folder/ })).toBeVisible();
          await expect(page.locator("[data-recent-item]", { hasText: "Review the other folder" })).toBeVisible();
          await expect(tab).toHaveAttribute("title", new RegExp(`Plan my folder.* — ${words["safety.short.allow-all"]} — .+`));
          const icon = recent.locator("[data-allow-all]");
          await expectAllowIcon(icon, words["safety.short.allow-all"]);
          await expect.poll(() => icon.evaluate((el) => {
            let scroll = el.parentElement;
            while (scroll && !/auto|scroll/.test(getComputedStyle(scroll).overflowY)) scroll = scroll.parentElement;
            if (!scroll) return false;
            const rect = el.getBoundingClientRect();
            const bounds = scroll.getBoundingClientRect();
            return rect.left >= bounds.left && rect.right <= bounds.right && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
          })).toBe(true);
          const tip = page.locator(`[data-tip][data-shown="true"][data-label="${words["safety.short.allow-all"]}"]`);
          await page.mouse.move(0, 0);
          await tabTo(page, recent);
          await expect(tip).toBeVisible();
          await inside(page, tip);
          await page.keyboard.press("Escape");
          await expect(tip).toBeHidden();
          await tab.hover();
          await expect(tip).toBeVisible();
          await inside(page, tip);
          await expectAxeClean(page, "two long titles and visible Safety tooltip");
        }

        // A reload starts at the saved level: nothing remembered Allow all.
        await page.goto("about:blank");
        await page.goto(MANAGED_ROUTE);
        await expect(page.locator('[data-chip="safety"]')).not.toContainText(words["safety.short.allow-all"]);
      });
    }

    for (const width of [480, 960, 1280]) {
      test(`Settings says where Allow all is: ${lang} ${scheme} ${width}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 760 });
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
        await installFakeBridge(page, { ask: { available: true, language: lang } });
        await page.goto(MANAGED_ROUTE);
        await page.locator('[data-rail="settings"]').click();
        await page.getByRole("tab", { name: words["settings.tab.safety"] }).click();
        const card = page.locator("[data-allow-all-card]");
        await expect(card).toContainText(words["settings.allow_how"]);
        // No control that turns it on here: the one button goes to a new task, where it is picked and confirmed.
        await expect(card.locator("input")).toHaveCount(0);
        await expect(card.locator("button")).toHaveText([words["settings.allow_start"]]);
        await card.scrollIntoViewIfNeeded();
        await expectAxeClean(page, "settings");
        await shot(page, `settings-${lang}-${scheme}-${width}`);
      });
    }
  }
}

// A held Enter opens the confirmation and then repeats onto Cancel, which would close it at once.
test("holding Enter leaves the confirmation open; a fresh Enter answers it", async ({ page }) => {
  const bridge = await installFakeBridge(page, { ask: { available: true, language: "en" } });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-chip="safety"]').click();
  await page.locator('[data-focus-key="safety:workspace-write"]').press("ArrowDown");
  await page.keyboard.press("Escape");
  const message = page.getByRole("textbox").first();
  await message.fill("Plan my folder");
  const dialog = page.getByRole("dialog", { name: en["allow.title"] });
  const cancel = dialog.getByRole("button", { name: en["safety.cancel"] });
  await message.focus();
  await page.keyboard.down("Enter");
  await expect(cancel).toBeFocused();
  // Held: each further keydown carries `repeat`, and the browser would click the focused button with it.
  for (let i = 0; i < 3; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(dialog).toBeVisible();
  expect(creates(bridge)).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  expect(creates(bridge)).toEqual([]);
});
