import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

/** Fonts loaded and the element still for two animation frames: measure only a settled card. */
async function settle(page: Page, selector: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(async (sel) => {
    const read = () => { const r = [...document.querySelectorAll(sel)].at(-1)!.getBoundingClientRect(); return `${r.x},${r.y},${r.width},${r.height}`; };
    const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));
    for (let i = 0; i < 60; i++) {
      const a = read(); await frame(); const b = read(); await frame();
      if (a === b && b === read()) return;
    }
    throw new Error("card never settled");
  }, selector);
}

/**
 * The log follows a new card on its own schedule. Scrolling the card into view meanwhile could leave the log short of its end, with
 * "Jump to latest" floating over the card's button while its pixels were read: go to the end and wait for the pill to be gone.
 */
async function atLatest(page: Page) {
  const pill = page.locator('[role="log"] + div button');
  await expect(pill).toHaveCount(1);
  await page.getByRole("log").evaluate((log) => { log.scrollTop = log.scrollHeight; });
  await expect(pill).toBeHidden();
}

// v6 batch 5a: the failed-reply cards and the offline state, axe-clean (contrast included) in both languages and at both
// window sizes, with no horizontal scroll.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const MODELS = [{ id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }, { id: "agent/claude-sonnet-5", provider: "claude_code" }, { id: "grok-sub/grok-4.7", provider: "grok" }];
const REASONS = ["sign_in_required", "usage_limit", "model_unavailable", "commands_blocked", "unknown"] as const;
const SIZES = [[1280, 800], [960, 640]] as const;

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}
async function expectFits(page: Page, step: string) {
  const { overflow, page_overflow } = await page.evaluate(() => ({
    overflow: document.querySelector("main")!.scrollWidth - document.querySelector("main")!.clientWidth,
    page_overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
  expect(overflow, `horizontal scroll on main at: ${step}`).toBeLessThanOrEqual(0);
  expect(page_overflow, `horizontal scroll on the page at: ${step}`).toBeLessThanOrEqual(0);
}
async function start(page: Page, lang: "en" | "th") {
  const bridge = await installFakeBridge(page, { models: [...MODELS] });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "Message to chela" })).toBeFocused();
  await page.keyboard.type("Plan my folder");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Changed files" }).getByText("14 files changed in this task")).toBeVisible();
  if (lang === "th") {
    await page.locator('[data-rail="settings"]').click();
    await page.getByRole("tab", { name: "Language & display" }).click();
    await page.getByText("ภาษาไทย", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "th");
    await page.locator("[data-brand]").click();
  }
  return bridge;
}
const fail = (bridge: { push: (f: object) => void }, reason: string) => {
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "turn_failed", reason });
  bridge.push({ type: "turn_ended", stop_reason: "error" });
};

for (const lang of ["en", "th"] as const) {
  for (const [width, height] of SIZES) {
    test(`error cards: every reason is axe-clean and fits (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await start(page, lang);
      for (const reason of REASONS) {
        fail(bridge, reason);
        const cards = page.locator(`[data-error-card="${reason}"]`);
        await expect(cards.last()).toBeVisible();
        await atLatest(page);
        await expectAxeClean(page, `${reason} ${lang} ${width}x${height}`);
        await expectFits(page, `${reason} ${lang} ${width}x${height}`);
        const box = (await cards.last().boundingBox())!;
        expect(box.x + box.width, `card inside the window (${reason})`).toBeLessThanOrEqual(width);
      }
    });

    test(`error card action: Home with the model picker open, by keyboard (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await start(page, lang);
      fail(bridge, "usage_limit");
      const action = page.locator('[data-error-card="usage_limit"] [data-error-action="new-task"]');
      await action.scrollIntoViewIfNeeded();
      await action.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("radio")).toHaveCount(3);
      await expect(dialog.getByRole("radio").first()).toBeFocused();
      await expectAxeClean(page, `model picker from card ${lang} ${width}x${height}`);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    });

    test(`error card action, whole keyboard flow: open the picker, choose another service, submit (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await start(page, lang);
      const before = bridge.managed.filter((c) => c.type === "create").length;
      fail(bridge, "usage_limit");
      const action = page.locator('[data-error-card="usage_limit"] [data-error-action="new-task"]');
      await action.scrollIntoViewIfNeeded();
      await action.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("radio").first()).toBeFocused();
      // Arrow to the next model: choosing it closes the picker and hands focus back to the chip.
      await page.keyboard.press("ArrowDown");
      await expect(dialog).toBeHidden();
      await expect(page.locator('button[data-chip="model"]')).toBeFocused();
      const box = page.locator("#home-input");
      for (let i = 0; i < 8 && !(await box.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Shift+Tab");
      await expect(box).toBeFocused();
      await page.keyboard.type("Sort my photos");
      await page.keyboard.press("Enter");
      await expect.poll(() => bridge.managed.filter((c) => c.type === "create").length).toBe(before + 1);
      expect(bridge.managed.filter((c) => c.type === "create").at(-1)?.model).toBe(MODELS[1]!.id);
    });

    test(`error card action while a create is in flight: disabled with its reason, then the picker opens (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await start(page, lang);
      fail(bridge, "usage_limit");
      // A second create is sent from Home and stays unanswered.
      bridge.hold = true;
      await page.locator('[data-task-action="new"]').click();
      await page.locator("#home-input").fill("second task");
      await page.keyboard.press("Enter");
      await expect.poll(() => bridge.managed.filter((c) => c.type === "create").length).toBe(2);
      await page.getByRole("tab", { name: /^(Task 1|งาน 1)/ }).click();
      const action = page.locator('[data-error-card="usage_limit"] [data-error-action="new-task"]');
      await expect(action).toHaveAttribute("aria-disabled", "true");
      // The reason is the button's accessible description (aria-describedby text), in both languages.
      const reason = await page.evaluate(() => document.getElementById(document.querySelector('[data-error-card="usage_limit"] [data-error-action="new-task"]')!.getAttribute("aria-describedby")!)!.textContent!);
      // It is the neutral, fixed "task action in progress" line (true for a create, a close and a preferences save).
      expect(reason).toBe(lang === "en" ? "Another task action is still in progress." : "ยังทำคำสั่งงานก่อนหน้าไม่เสร็จ");
      expect(reason.length).toBeGreaterThan(0);
      await expect(action).toHaveAccessibleDescription(reason);
      // The create settles when the bridge's snapshot brings the second task (a distinct id): no timer involved.
      bridge.release();
      await expect(page.getByRole("tab", { name: /^(Task 2|งาน 2)/ })).toBeVisible();
      await page.getByRole("tab", { name: /^(Task 1|งาน 1)/ }).click();
      const again = page.locator('[data-error-card="usage_limit"] [data-error-action="new-task"]');
      await expect(again).not.toHaveAttribute("aria-disabled", "true");
      await again.click();
      await expect(page.getByRole("dialog")).toBeVisible();
    });

    test(`error card action keeps the drafts and the task's state (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await start(page, lang);
      // Home's own draft, then the task's.
      await page.locator('[data-task-action="new"]').click();
      await page.locator("#home-input").fill("home draft");
      await page.getByRole("tab", { name: /^(Task 1|งาน 1)/ }).click();
      const composer = page.getByRole("textbox", { name: lang === "en" ? "Message to chela" : "ข้อความถึง chela" });
      await composer.fill("half-written reply");
      fail(bridge, "usage_limit");
      await page.locator('[data-error-card="usage_limit"] [data-error-action="new-task"]').click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await expect(page.locator("#home-input")).toHaveValue("home draft");
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: /^(Task 1|งาน 1)/ }).click();
      await expect(composer).toHaveValue("half-written reply");
      await expect(page.locator('[data-error-card="usage_limit"]')).toHaveCount(1);
      await expect(page.getByRole("tab", { name: /^(Task 1|งาน 1)/ })).toHaveAttribute("aria-selected", "true");
    });

    test(`error card controls are identified: border 3:1 against what is behind them, or a label 4.5:1 on their own fill (#375 PR4a) (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await start(page, lang);
      for (const reason of ["sign_in_required", "usage_limit"] as const) {
        fail(bridge, reason);
        const card = page.locator(`[data-error-card="${reason}"]`).last();
        await expect(card).toBeVisible();
        await atLatest(page);
        await settle(page, `[data-error-card="${reason}"]`);
        const controls = await card.evaluate((root) => {
          const origin = root.getBoundingClientRect();
          return [...root.querySelectorAll("button")].map((b) => {
            const r = b.getBoundingClientRect();
            const cs = getComputedStyle(b);
            return { name: b.textContent!.trim(), x: r.x - origin.x, y: r.y - origin.y, border: cs.borderTopColor, width: parseFloat(cs.borderTopWidth), color: cs.color, fill: cs.backgroundColor };
          });
        });
        expect(controls.length, `${reason} has controls`).toBeGreaterThan(0);
        const shot = (await card.screenshot()).toString("base64");
        const ratios = await page.evaluate(async ({ shot, controls }) => {
          const img = new Image(); img.src = `data:image/png;base64,${shot}`; await img.decode();
          const canvas = document.createElement("canvas"); canvas.width = img.width; canvas.height = img.height;
          const g = canvas.getContext("2d")!; g.drawImage(img, 0, 0);
          const lum = (c: number[]) => { const f = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0]! + 0.7152 * f[1]! + 0.0722 * f[2]!; };
          return controls.map((c) => {
            const fg = c.border.match(/[\d.]+/g)!.slice(0, 3).map(Number);
            // The card's own background just outside the control's top-left corner.
            const d = g.getImageData(Math.max(0, Math.floor(c.x) - 3), Math.max(0, Math.floor(c.y) - 3), 1, 1).data;
            const a = lum(fg), b = lum([d[0]!, d[1]!, d[2]!]);
            // A labelled button is identified by its text: label vs its own (opaque) fill, 4.5:1 (WCAG 1.4.11 label exception).
            const text = lum(c.color.match(/[\d.]+/g)!.slice(0, 3).map(Number)), own = lum(c.fill.match(/[\d.]+/g)!.slice(0, 3).map(Number));
            const label = c.name !== "" ? (Math.max(text, own) + 0.05) / (Math.min(text, own) + 0.05) : 0;
            return { name: c.name, width: c.width, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), label };
          });
        }, { shot, controls });
        for (const r of ratios) {
          expect(r.width, `${reason} "${r.name}" has a visible border`).toBeGreaterThan(0);
          expect(Math.max(r.ratio >= 3 ? 3 : 0, r.label >= 4.5 ? 3 : 0), `${reason} "${r.name}" border ${r.ratio.toFixed(2)} or label ${r.label.toFixed(2)}`).toBeGreaterThanOrEqual(3);
        }
      }
    });

    test(`error card text contrast is measured on the real gradient, every text >= 4.5:1 (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await start(page, lang);
      for (const reason of REASONS) {
        fail(bridge, reason);
        const card = page.locator(`[data-error-card="${reason}"]`).last();
        await expect(card).toBeVisible();
        await atLatest(page);
        await settle(page, `[data-error-card="${reason}"]`);
        // axe leaves text on a gradient "incomplete"; do not accept that silently for the card.
        const { incomplete, violations } = await new AxeBuilder({ page }).include(`[data-error-card="${reason}"]`).withRules(["color-contrast"]).analyze();
        expect(violations, `contrast violation in ${reason}`).toEqual([]);
        void incomplete; // measured directly below
        // Foreground per text element, then the card with all text made transparent: the pixels behind each element.
        const texts = await card.evaluate((root) => {
          const out: { rect: { x: number; y: number; w: number; h: number }; color: string; size: number; bold: boolean; text: string }[] = [];
          const origin = root.getBoundingClientRect();
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const el = n.parentElement!;
            if (!n.textContent!.trim() || el.closest("[aria-hidden=true]")) continue;
            const r = document.createRange(); r.selectNodeContents(n);
            const b = r.getBoundingClientRect();
            const cs = getComputedStyle(el);
            out.push({ rect: { x: b.x - origin.x, y: b.y - origin.y, w: b.width, h: b.height }, color: cs.color, size: parseFloat(cs.fontSize), bold: Number(cs.fontWeight) >= 700, text: n.textContent!.trim().slice(0, 30) });
          }
          return out;
        });
        expect(texts.length).toBeGreaterThan(5);
        await card.evaluate((root) => { root.querySelectorAll<HTMLElement>("*").forEach((el) => el.style.setProperty("color", "transparent", "important")); });
        const shot = (await card.screenshot()).toString("base64");
        const ratios = await page.evaluate(async ({ shot, texts }) => {
          const img = new Image(); img.src = `data:image/png;base64,${shot}`; await img.decode();
          const canvas = document.createElement("canvas"); canvas.width = img.width; canvas.height = img.height;
          const g = canvas.getContext("2d")!; g.drawImage(img, 0, 0);
          const lum = (c: number[]) => { const f = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0]! + 0.7152 * f[1]! + 0.0722 * f[2]!; };
          return texts.map((t) => {
            const fg = t.color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
            const x = Math.max(0, Math.floor(t.rect.x)), y = Math.max(0, Math.floor(t.rect.y));
            const w = Math.max(1, Math.min(img.width - x, Math.ceil(t.rect.w))), h = Math.max(1, Math.min(img.height - y, Math.ceil(t.rect.h)));
            const data = g.getImageData(x, y, w, h).data;
            let worst = 21;
            for (let i = 0; i < data.length; i += 4 * 3) {
              const a = lum(fg), b = lum([data[i]!, data[i + 1]!, data[i + 2]!]);
              worst = Math.min(worst, (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05));
            }
            return { text: t.text, worst, need: t.size >= 24 || (t.size >= 18.66 && t.bold) ? 3 : 4.5 };
          });
        }, { shot, texts });
        for (const r of ratios) expect(r.worst, `${reason} "${r.text}" contrast`).toBeGreaterThanOrEqual(r.need);
        await card.evaluate((root) => { root.querySelectorAll<HTMLElement>("*").forEach((el) => el.style.removeProperty("color")); });
      }
    });

    test(`offline: banner, chip and a refused Send appear and clear (${lang} ${width}x${height})`, async ({ page, context }) => {
      await page.setViewportSize({ width, height });
      await start(page, lang);
      await context.setOffline(true);
      const banner = page.locator("[data-offline-banner]");
      await expect(banner).toBeVisible();
      await expect(page.locator("[data-offline-chip]")).toBeVisible();
      await expect(page.getByRole("button", { name: lang === "en" ? "Send" : "ส่ง" })).toHaveAttribute("aria-disabled", "true");
      await expectAxeClean(page, `offline task ${lang} ${width}x${height}`);
      await expectFits(page, `offline task ${lang} ${width}x${height}`);
      await page.locator('[data-task-action="new"]').click();
      await expect(page.locator('[data-task-action="send"]')).toHaveAttribute("aria-disabled", "true");
      await expectAxeClean(page, `offline home ${lang} ${width}x${height}`);
      await expectFits(page, `offline home ${lang} ${width}x${height}`);
      await context.setOffline(false);
      await expect(banner).toHaveCount(0);
      await expect(page.locator("[data-offline-chip]")).toHaveCount(0);
    });
  }
}
