import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import en from "../src/i18n/en.json" with { type: "json" };
import th from "../src/i18n/th.json" with { type: "json" };
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// "Ask before running commands": the switch in the Safety menu, the running task's bar and locked chip, and the line on
// the approval card. Keyboard only; light and dark; 480 to 1280 px; English and Thai.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.ASK_SHOTS;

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

/** The switch's focus ring against the menu surface behind it (WCAG 1.4.11). */
function ringContrast(target: Locator) {
  return target.evaluate((el) => {
    const track = el.firstElementChild!;
    const style = getComputedStyle(track);
    const rgb = (value: string) => value.match(/[\d.]+/g)!.slice(0, 4).map(Number);
    let node: Element | null = track.parentElement;
    let behind = [0, 0, 0];
    while (node) {
      const c = rgb(getComputedStyle(node).backgroundColor);
      if ((c[3] ?? 1) > 0.9) { behind = c; break; }
      node = node.parentElement;
    }
    const lum = (c: number[]) => {
      const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const [hi, lo] = [lum(rgb(style.outlineColor)), lum(behind)].sort((p, q) => q - p);
    return { ratio: (hi! + 0.05) / (lo! + 0.05), style: style.outlineStyle, offset: parseFloat(style.outlineOffset) };
  });
}

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
const shotSizes = async (page: Page, name: string) => {
  const before = page.viewportSize()!;
  for (const width of [480, 960, 1280]) {
    await page.setViewportSize({ width, height: before.height });
    await shot(page, `${name}-${width}`);
  }
  await page.setViewportSize(before);
};
const background = (target: Locator) => target.evaluate((el) => getComputedStyle(el).backgroundColor);

for (const [lang, words] of [["en", en], ["th", th]] as const) {
  for (const scheme of ["light", "dark"] as const) {
    for (const width of [480, 800, 1280]) {
      test(`ask before commands by keyboard: ${lang} ${scheme} ${width}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 760 });
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
        const bridge = await installFakeBridge(page, { ask: { available: true, language: lang } });
        await page.goto(MANAGED_ROUTE);
        const chip = page.locator('[data-chip="safety"]');
        const theSwitch = page.getByRole("switch", { name: words["safety.ask"] });

        await tabTo(page, chip);
        await page.keyboard.press("Enter");
        await expect(theSwitch).toHaveAttribute("aria-checked", "false");
        await expect(theSwitch).toHaveAccessibleDescription(words["safety.ask_edit"]);
        // Arrow keys change the level and the menu stays open; the helper follows.
        await tabTo(page, page.locator('[data-focus-key="safety:workspace-write"]'));
        await page.keyboard.press("ArrowUp");
        await expect(theSwitch).toHaveAccessibleDescription(words["safety.ask_read"]);
        await page.keyboard.press("ArrowDown");
        await expect(theSwitch).toHaveAccessibleDescription(words["safety.ask_edit"]);
        await tabTo(page, theSwitch);
        expect((await ringContrast(theSwitch)).ratio).toBeGreaterThanOrEqual(3);
        await page.keyboard.press("Space");
        await expect(theSwitch).toHaveAttribute("aria-checked", "true");
        // The knob and track have moved; the ring is now drawn outside the track.
        const on = await ringContrast(theSwitch);
        expect(on.ratio, "focus ring with the switch on").toBeGreaterThanOrEqual(3);
        expect(on.style).toBe("solid");
        expect(on.offset).toBeGreaterThan(0);
        const box = (await page.getByRole("dialog").boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        await expectAxeClean(page, "menu");
        await shot(page, `menu-${lang}-${scheme}-${width}`);

        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toBeHidden();
        await expect(chip).toBeFocused();
        // An outside click closes it too, and the choice is kept.
        await page.keyboard.press("Enter");
        await expect(theSwitch).toHaveAttribute("aria-checked", "true");
        await page.mouse.click(5, 300);
        await expect(page.getByRole("dialog")).toBeHidden();

        const message = page.getByRole("textbox").first();
        await message.focus();
        await page.keyboard.type("Plan my folder");
        await page.keyboard.press("Enter");
        const bar = page.locator("[data-folder-bar]");
        await expect(bar).toContainText(`· ${words["safety.short.workspace-write"]} · ${words["safety.ask"]}`);
        expect(bridge.managed.find((c) => c.type === "create")).toMatchObject({ ask_commands: true });

        const locked = page.locator('[data-chips="task"] button');
        await tabTo(page, locked);
        await page.keyboard.press("Enter");
        await expect(page.locator("[data-ask-locked]")).toContainText(words["safety.ask_on"]);
        await expect(page.locator("[data-ask-locked]")).toContainText(words["safety.ask_edit"]);
        await expectAxeClean(page, "locked chip");
        await shot(page, `locked-${lang}-${scheme}-${width}`);
        await page.keyboard.press("Escape");
        await expect(locked).toBeFocused();

        bridge.push({ type: "turn_started" });
        bridge.push({ type: "approval_asked", id: "a1", nonce: "n-a1", tool: "bash", action: "mkdir -p 2026-01", action_masked: true, reason: "r" });
        const card = page.locator("[data-approval-card]");
        await expect(card.locator("[data-approval-limit]")).toHaveText(words["safety.ask_edit"]);
        await expect(card).toHaveAttribute("data-armed");
        await card.scrollIntoViewIfNeeded();
        await expectAxeClean(page, "approval card");
        await shot(page, `card-${lang}-${scheme}-${width}`);
      });
    }

    test(`asking on with a chela that cannot ask: ${lang} ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const bridge = await installFakeBridge(page, { ask: { available: false, saved: true, language: lang } });
      await page.goto(MANAGED_ROUTE);
      const alert = page.getByRole("alert").filter({ hasText: words["safety.ask_unavailable"] });
      await expect(alert).toBeVisible();
      const message = page.getByRole("textbox").first();
      await message.focus();
      await page.keyboard.type("Plan my folder");
      await page.keyboard.press("Enter");
      const send = page.locator('[data-task-action="send"]');
      await expect(send).toHaveAttribute("aria-disabled", "true");
      await expect(send).toHaveAccessibleDescription(words["safety.ask_unavailable"]);
      const held = await background(send);
      await shotSizes(page, `unavailable-home-${lang}-${scheme}`);
      await tabTo(page, send);
      await page.keyboard.press("Enter");
      expect(bridge.managed.filter((c) => c.type === "create")).toEqual([]);
      await expectAxeClean(page, "cannot ask");
      // The switch is not offered; the notice's button is the way on.
      await page.locator('[data-chip="safety"]').click();
      await expect(page.getByRole("switch")).toHaveCount(0);
      await page.keyboard.press("Escape");
      const off = alert.getByRole("button", { name: words["safety.ask_turn_off"] });
      await off.focus();
      await page.keyboard.press("Enter");
      await expect(alert).toBeHidden();
      await expect(message).toBeFocused();
      // The box is read-only while the choice is being saved.
      await expect.poll(() => bridge.preferenceResults).toContain("accepted");
      await expect(message).toBeEditable();
      await expect(message).toBeFocused();
      expect(await background(send), "a held Send does not look like a working one").not.toBe(held);
      await page.keyboard.press("Enter");
      await expect.poll(() => bridge.managed.find((c) => c.type === "create")).toMatchObject({ ask_commands: false });
    });

    test(`a task that cannot ask hands focus back to its own box: ${lang} ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const bridge = await installFakeBridge(page, { ask: { available: false, saved: true, language: lang, openTask: true, unmet: true } });
      await page.goto(MANAGED_ROUTE);
      const alert = page.getByRole("alert").filter({ hasText: words["safety.ask_unavailable"] });
      await expect(alert).toBeVisible();
      const send = page.getByRole("button", { name: words["chat.send"], exact: true });
      await expect(send).toHaveAttribute("aria-disabled", "true");
      await expect(send).toHaveAccessibleDescription(words["safety.ask_unavailable"]);
      await expectAxeClean(page, "task cannot ask");
      await shotSizes(page, `unavailable-task-${lang}-${scheme}`);
      const message = page.getByRole("textbox", { name: words["chat.input_label"] });
      await alert.getByRole("button", { name: words["safety.ask_turn_off"] }).focus();
      await page.keyboard.press("Enter");
      await expect(alert).toBeHidden();
      await expect(message).toBeFocused();
      await page.keyboard.type("Plan my folder");
      await page.keyboard.press("Enter");
      await expect.poll(() => bridge.sent.some((c) => c.text === "Plan my folder")).toBe(true);
    });

    test(`a task started without asking offers a new one: ${lang} ${scheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const bridge = await installFakeBridge(page, { ask: { available: true, saved: true, language: lang, openTask: true, unmet: true } });
      await page.goto(MANAGED_ROUTE);
      const alert = page.getByRole("alert").filter({ hasText: words["safety.ask_started_without"] });
      await expect(alert).toBeVisible();
      await expect(alert.getByRole("button", { name: words["safety.ask_turn_off"] })).toHaveCount(0);
      const send = page.getByRole("button", { name: words["chat.send"], exact: true });
      await expect(send).toHaveAttribute("aria-disabled", "true");
      await expect(send).toHaveAccessibleDescription(words["safety.ask_started_without"]);
      const message = page.getByRole("textbox", { name: words["chat.input_label"] });
      await message.focus();
      await page.keyboard.type("Plan my folder");
      await page.keyboard.press("Enter");
      await expect(message).toHaveValue("Plan my folder");
      expect(bridge.sent.filter((c) => c.text === "Plan my folder")).toEqual([]);
      await expectAxeClean(page, "started without asking");
      await shotSizes(page, `started-without-${lang}-${scheme}`);
      await tabTo(page, alert.getByRole("button", { name: words["newtask.title"] }));
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { name: words["home.title"] })).toBeVisible();
      await expect(page.locator("#home-input")).toBeFocused();
      await page.keyboard.type("Plan it again");
      await page.keyboard.press("Enter");
      await expect.poll(() => bridge.managed.find((c) => c.type === "create")).toMatchObject({ ask_commands: true });
    });
  }
}

test("a host with an older chela shows no switch and starts the task as before", async ({ page }) => {
  const bridge = await installFakeBridge(page, { ask: { available: false } });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-chip="safety"]').click();
  await expect(page.getByRole("radio", { name: /Read only/ })).toBeVisible();
  await expect(page.getByRole("switch")).toHaveCount(0);
  await expect(page.getByText(en["safety.ask"])).toHaveCount(0);
  await page.keyboard.press("Escape");
  const message = page.getByRole("textbox").first();
  await message.fill("Plan my folder");
  await message.press("Enter");
  await expect(page.locator("[data-folder-bar]")).toBeVisible();
  await expect(page.locator("[data-folder-bar]")).not.toContainText(en["safety.ask"]);
  expect(bridge.managed.find((c) => c.type === "create")).toMatchObject({ ask_commands: false });
});
