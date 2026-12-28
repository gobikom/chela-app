import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #375 PR5: Notice and Badge, per theme, on the real screens: computed colours, edge, radius and padding, and axe contrast.
type Scheme = "light" | "dark";
const SCHEMES = ["light", "dark"] as const;
type Rgba = [number, number, number, number];
// Tint, edge, fg, warn, accent badge and accent-t per theme (tokens.css: --tint .10 / .12, --signal-border-opacity .6 / .4).
const EXPECT: Record<Scheme, { tint: Rgba; edge: Rgba; fg: Rgba; warn: Rgba; accentBg: Rgba; accentT: Rgba }> = {
  light: { tint: [140, 67, 0, 0.1], edge: [140, 67, 0, 0.6], fg: [22, 22, 20, 1], warn: [140, 67, 0, 1], accentBg: [34, 211, 238, 0.12], accentT: [21, 94, 117, 1] },
  dark: { tint: [255, 176, 32, 0.12], edge: [255, 176, 32, 0.4], fg: [245, 245, 242, 1], warn: [255, 176, 32, 1], accentBg: [34, 211, 238, 0.12], accentT: [103, 232, 249, 1] },
};
const MODELS = [{ id: "agent/claude-sonnet-5", provider: "claude_code" }, { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }];

/** Chromium serialises hsl() as rgb()/rgba() with rounding, so compare per channel (±1) and alpha (±0.01). */
const rgba = (value: string): Rgba => {
  const n = (value.match(/[\d.]+/g) ?? []).map(Number);
  return [n[0]!, n[1]!, n[2]!, n[3] ?? 1];
};
async function expectColor(el: Locator, prop: string, want: Rgba, name: string) {
  await expect.poll(async () => {
    const got = rgba(await el.evaluate((node, p) => getComputedStyle(node).getPropertyValue(p), prop));
    return got.every((v, i) => Math.abs(v - want[i]!) <= (i === 3 ? 0.011 : 1.01));
  }, { message: `${name} ${prop} ≈ rgba(${want.join(", ")})` }).toBe(true);
}
async function expectAxeClean(page: Page, step: string) {
  // Sidebar rows fade to the theme's colours; axe would read a colour halfway there.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => undefined))));
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.filter((v) => v.id === "color-contrast").map((v) => v.nodes.map((n) => n.target.join(" ")).join(" | ")), `color-contrast at: ${step}`).toEqual([]);
}
async function homeWith(page: Page, theme: Scheme, options: Parameters<typeof installFakeBridge>[1] = {}) {
  const bridge = await installFakeBridge(page, { savedPreferences: true, theme, ...options });
  await page.goto(MANAGED_ROUTE);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  return bridge;
}
/** Two tasks open (the bridge's limit), then back to Home: the "Two tasks are open" notice. */
async function twoTasksOpen(page: Page, theme: Scheme) {
  await homeWith(page, theme, { models: MODELS });
  for (const n of [1, 2]) {
    await page.getByRole("textbox", { name: "Message to chela" }).fill(`Plan ${n}`);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("tab", { name: new RegExp(`^Task ${n}`) })).toBeVisible();
    await page.locator('[data-task-action="new"]').first().click();
  }
  await expect(page.locator("[data-home-full]")).toBeVisible();
}
async function expectNotice(el: Locator, theme: Scheme, name: string) {
  const want = EXPECT[theme];
  await expect(el, name).toBeVisible();
  await expectColor(el, "background-color", want.tint, name);
  await expectColor(el, "border-top-color", want.edge, name);
  await expectColor(el, "color", want.fg, name);
}

for (const theme of SCHEMES) {
  test(`${theme}: "Two tasks are open" is a bordered notice with a warn icon and fg text (E1, #410)`, async ({ page }) => {
    await twoTasksOpen(page, theme);
    const notice = page.locator("[data-home-full]");
    await expectNotice(notice, theme, "home full");
    await expect(notice).toHaveCSS("border-top-width", "1px");
    await expect(notice).toHaveCSS("border-top-left-radius", "12px");
    await expectColor(notice.locator("svg").first(), "color", EXPECT[theme].warn, "home full icon");
    await expectAxeClean(page, `home full ${theme}`);
  });

  test(`${theme}: the no-service notice has the same tint, edge and radius (E2)`, async ({ page }) => {
    await homeWith(page, theme);
    const notice = page.locator("[data-home-noservice]");
    await expectNotice(notice, theme, "no service");
    await expect(notice).toHaveAttribute("data-notice", "warn");
    await expect(notice).toHaveCSS("border-top-width", "1px");
    await expect(notice).toHaveCSS("border-top-left-radius", "12px");
  });

  test(`${theme}: the offline strip has the tint, a bottom edge only, and clears (E3)`, async ({ page, context }) => {
    await homeWith(page, theme, { models: MODELS });
    await context.setOffline(true);
    const strip = page.locator("[data-offline-banner]");
    await expect(strip).toBeVisible();
    await expectColor(strip, "background-color", EXPECT[theme].tint, "offline strip");
    await expectColor(strip, "border-bottom-color", EXPECT[theme].edge, "offline strip");
    await expectColor(strip, "color", EXPECT[theme].fg, "offline strip");
    await expect(strip).toHaveCSS("border-top-width", "0px");
    await expect(strip).toHaveCSS("border-bottom-width", "1px");
    await expectAxeClean(page, `offline ${theme}`);
    await context.setOffline(false);
    await expect(page.locator("[data-offline-banner]")).toHaveCount(0);
  });

  test(`${theme}: a Badge has the one pill recipe (E4)`, async ({ page }) => {
    await twoTasksOpen(page, theme);
    const badge = page.locator("[data-open-task] span.rounded-full").first();
    await expect(badge).toBeVisible();
    await expect(badge).toHaveCSS("padding-left", "9px");
    await expect(badge).toHaveCSS("font-weight", "600");
    await expect(badge).toHaveCSS("font-size", "12px");
    await expectColor(badge, "background-color", EXPECT[theme].accentBg, "open badge");
    await expectColor(badge, "color", EXPECT[theme].accentT, "open badge");
  });
}

// Forced colors (Windows High Contrast): the tint is dropped, so the tone edge is what is left. It is a real border, so it must stay drawn.
const expectEdgeDrawn = async (el: Locator, side: "top" | "bottom", name: string) => {
  await expect(el, name).toBeVisible();
  await expect(el, name).toHaveCSS(`border-${side}-width`, "1px");
  await expect.poll(() => el.evaluate((node, s) => { const cs = getComputedStyle(node); return `${cs.getPropertyValue(`border-${s}-style`)}|${cs.getPropertyValue(`border-${s}-color`)}`; }, side), { message: `${name} edge` })
    .toMatch(/^solid\|(?!rgba\(\d+, \d+, \d+, 0\))/);
  // And it must be seen against the surface next to it: the edge colour differs from the notice's own (forced) background.
  const { edge, surface } = await el.evaluate((node, s) => { const cs = getComputedStyle(node); return { edge: cs.getPropertyValue(`border-${s}-color`), surface: cs.backgroundColor }; }, side);
  expect(edge, `${name} edge colour differs from its surface`).not.toBe(surface);
};
test("forced colors: the card and strip borders are still drawn (S1)", async ({ page, context }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await homeWith(page, "dark", { models: MODELS });
  await context.setOffline(true);
  await expectEdgeDrawn(page.locator("[data-offline-banner]"), "bottom", "offline strip");
  await expect(page.locator("[data-offline-banner]")).toHaveCSS("border-top-width", "0px");
  await context.setOffline(false);
  const noService = await page.context().newPage();
  await installFakeBridge(noService, { savedPreferences: true, theme: "dark" });
  await noService.emulateMedia({ forcedColors: "active" });
  await noService.goto(MANAGED_ROUTE);
  await expectEdgeDrawn(noService.locator("[data-home-noservice]"), "top", "card");
  await expectEdgeDrawn(noService.locator("[data-home-noservice]"), "bottom", "card bottom");
});
