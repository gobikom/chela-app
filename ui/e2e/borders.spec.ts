import { expect, test, type Locator, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";
import { openBots } from "./nav";

// #368 style borders: the CSS rules are checked where they matter, in a real browser under forced colors, by
// comparing what the browser computes for the selected and the unselected state (not by matching the stylesheet text).

async function startTask(page: Page) {
  await page.locator('[data-task-action="new"]').focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "Message to chela" })).toBeFocused();
  await page.keyboard.type("Plan my folder");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
}

/** The underline of a tab as the browser computes it. */
const underline = (target: Locator) =>
  target.evaluate((el) => {
    const s = getComputedStyle(el);
    return { color: s.borderBottomColor, width: s.borderBottomWidth, style: s.borderBottomStyle };
  });

/** Resolve a CSS system colour keyword to the rgb() string the browser computes for it. */
const systemColor = (page: Page, keyword: string, property: "color" | "borderBottomColor" = "color") =>
  page.evaluate(([k, prop]) => {
    const probe = document.createElement("div");
    probe.style.setProperty(prop === "color" ? "color" : "border-bottom-color", k);
    document.body.appendChild(probe);
    const value = getComputedStyle(probe)[prop];
    probe.remove();
    return value;
  }, [keyword, property] as const);

/** Everything a forced-colors state could differ in, as one comparable string. */
const paint = (target: Locator, pseudo?: string) =>
  target.evaluate((el, pseudoElement) => {
    const s = getComputedStyle(el, pseudoElement ?? null);
    return JSON.stringify([s.backgroundColor, s.color, s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor, s.transform]);
  }, pseudo);

test.describe("forced colors: selected and unselected states stay distinguishable", () => {
  test.beforeEach(async ({ page }) => {
    // reducedMotion switches the tab's border-colour transition off, so computed styles are the settled values without any timed wait.
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 800 });
    // The notification switch only exists in the desktop shell: stub its IPC the way the #277 test does.
    await page.addInitScript(() => {
      (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { invoke: () => Promise.resolve(null) };
    });
    await installFakeBridge(page, { savedPreferences: true });
    await page.goto(MANAGED_ROUTE);
    expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(true);
  });

  test("an interactive Card keeps its focus outline on its own edge: offset 0 and a Highlight colour, no gap", async ({ page }) => {
    const card = page.locator("[data-suggest]").first();
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    await card.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(card).toBeFocused();
    expect(await card.evaluate((el) => el.matches(":focus-visible")), "keyboard focus").toBe(true);
    const highlight = await systemColor(page, "Highlight");
    await expect.poll(() => card.evaluate((el) => getComputedStyle(el).outlineColor), "card focus outline").toBe(highlight);
    const outline = await card.evaluate((el) => { const s = getComputedStyle(el); return { offset: s.outlineOffset, style: s.outlineStyle, width: s.outlineWidth }; });
    expect(outline.offset, "no gap").toBe("0px");
    expect(outline.style).toBe("solid");
    expect(outline.width).not.toBe("0px");
  });

  test("segment (Changes), task tab, page tab and switch", async ({ page }) => {
    await startTask(page);
    // Task tab: selected while its task is open, unselected once Home is open.
    const taskTab = page.getByRole("tab", { name: /^Task 1/ });
    await expect(taskTab).toHaveAttribute("aria-selected", "true");
    const highlight = await systemColor(page, "Highlight", "borderBottomColor");
    await expect.poll(() => underline(taskTab), "selected task tab underline").toMatchObject({ color: highlight, style: "solid", width: "2px" });
    const taskOn = await paint(taskTab);
    await page.locator('[data-task-action="new"]').click();
    await expect(taskTab).toHaveAttribute("aria-selected", "false");
    // Unselected: the underline is no longer the Highlight system colour (polled, never a fixed wait).
    await expect.poll(async () => (await underline(taskTab)).color, "unselected task tab underline").not.toBe(highlight);
    expect(await paint(taskTab), "task tab").not.toBe(taskOn);

    // Segment: Files vs Folders.
    await page.locator('[data-rail="changes"]').click();
    const files = page.getByRole("button", { name: "Files", exact: true });
    const folders = page.getByRole("button", { name: "Folders", exact: true });
    await expect(files).toHaveAttribute("aria-pressed", "true");
    expect(await paint(files), "segment").not.toBe(await paint(folders));

    // Page tab + switch (Settings > Language & display).
    await page.getByRole("button", { name: "Settings" }).click();
    const display = page.getByRole("tab", { name: "Language & display" });
    const other = page.getByRole("tab", { name: "Safety" });
    await display.click();
    await expect(display).toHaveAttribute("aria-selected", "true");
    await expect(other).toHaveAttribute("aria-selected", "false");
    expect(await paint(display), "page tab").not.toBe(await paint(other));
    const canvas = await systemColor(page, "Canvas", "borderBottomColor");
    const highlightPage = await systemColor(page, "Highlight", "borderBottomColor");
    await expect.poll(() => underline(display), "selected page tab underline").toMatchObject({ color: highlightPage, style: "solid" });
    await expect.poll(async () => (await underline(other)).color, "unselected page tab underline").toBe(canvas);
    expect((await underline(display)).width, "selected underline width").not.toBe("0px");

    const input = page.getByRole("switch", { name: "Notifications in the background" });
    const track = input.locator(".switch-track"); // the button is the 44px hit box; the track inside it carries the paint (thumb = ::after)
    const offTrack = await paint(track);
    const offThumb = await paint(track, "::after");
    await input.check({ force: true });
    await expect(input).toBeChecked();
    const onTrack = await paint(track);
    const onThumb = await paint(track, "::after");
    expect(onTrack, "switch track").not.toBe(offTrack);
    expect(onThumb, "switch thumb").not.toBe(offThumb);
    // Keyboard focus ring: the switch keeps authored colours (forced-color-adjust: none), so the ring must be a system colour, not the accent.
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    await page.keyboard.press("Tab");
    await input.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(input).toBeFocused();
    expect(await input.evaluate((el) => el.matches(":focus-visible")), "keyboard focus").toBe(true);
    // Off: the ring is inside the track, ButtonText on the track's ButtonFace fill. On: it is outside the track with a gap, CanvasText on the page.
    const canvasFill = await systemColor(page, "Canvas", "borderBottomColor");
    const ringVs = (behind?: string) => track.evaluate((el, behind) => {
      const lum = (css: string) => {
        const [r, g, b] = (css.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => { const c = Number(v) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const cs = getComputedStyle(el);
      const [a, b] = [lum(cs.outlineColor), lum(behind ?? cs.backgroundColor)].sort((x, y) => y - x) as [number, number];
      return { ratio: (a + 0.05) / (b + 0.05), offset: cs.outlineOffset };
    }, behind);
    const buttonText = await systemColor(page, "ButtonText");
    const canvasText = await systemColor(page, "CanvasText");
    await input.press("Space"); // on -> off, focus stays
    await expect(input).not.toBeChecked();
    await expect.poll(() => track.evaluate((el) => getComputedStyle(el).outlineColor), "off: switch focus ring").toBe(buttonText);
    expect((await ringVs()).ratio, "off: ring vs track").toBeGreaterThanOrEqual(3);
    expect((await ringVs()).offset, "inset ring, no gap").toBe("-2px");
    await input.press("Space"); // off -> on
    await expect(input).toBeChecked();
    await expect.poll(() => track.evaluate((el) => getComputedStyle(el).outlineColor), "on: switch focus ring").toBe(canvasText);
    expect((await ringVs(canvasFill)).ratio, "on: ring vs page").toBeGreaterThanOrEqual(3);
    expect((await ringVs(canvasFill)).offset, "outside the track, with a gap").toBe("2px");
    expect(await track.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
    // Track and thumb never share a fill, on or off.
    for (const [t, th] of [[offTrack, offThumb], [onTrack, onThumb]] as const) {
      expect(JSON.parse(t)[0], "thumb vs track fill").not.toBe(JSON.parse(th)[0]);
    }
  });
});

test.describe("control geometry (1280x800)", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
  });

  test("Changes toggle and task select are both 36px", async ({ page }) => {
    await startTask(page);
    await page.locator('[data-rail="changes"]').click();
    const toggle = page.getByRole("group", { name: "View" });
    const select = page.getByRole("combobox", { name: "Task" });
    await expect(toggle).toBeVisible();
    const [t, s] = [await toggle.boundingBox(), await select.boundingBox()];
    expect(t?.height).toBeCloseTo(36, 1);
    expect(s?.height).toBeCloseTo(36, 1);
  });

  test("selected task-tab underline is flush with the header border", async ({ page }) => {
    await startTask(page);
    const tab = page.getByRole("tab", { name: /^Task 1/ });
    await expect(tab).toHaveAttribute("aria-selected", "true");
    const [tabBox, headerBox] = [await tab.boundingBox(), await page.locator("header").first().boundingBox()];
    expect(tabBox && headerBox).toBeTruthy();
    expect(tabBox!.y + tabBox!.height).toBeCloseTo(headerBox!.y + headerBox!.height, 1);
  });
});

test("the chat log ring shows for the keyboard, not for a mouse click", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  const log = page.getByRole("log");
  await expect(log).toBeVisible();
  const ring = () => log.evaluate((el) => ({ focused: document.activeElement === el, visible: el.matches(":focus-visible"), outline: getComputedStyle(el).outlineStyle }));
  await log.click({ position: { x: 8, y: 8 } });
  expect(await ring()).toMatchObject({ visible: false, outline: "none" });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect.poll(async () => (await ring()).focused).toBe(true);
  expect(await ring()).toMatchObject({ visible: true, outline: "solid" });
});

test("bot form: single-line inputs and both selects are the same 36px height", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installFakeBridge(page, { savedBots: [], savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  await page.locator("[data-bots] [data-bot-new]").click();
  await page.getByRole("dialog", { name: "Create a bot" }).getByRole("button", { name: /Start blank/ }).click();
  const form = page.getByRole("dialog", { name: "New bot" });
  await expect(form).toBeVisible();
  const heights = await form.locator("input:not([type=radio]):not([type=checkbox]), select").evaluateAll((els) => els.filter((el) => (el as HTMLElement).offsetParent).map((el) => Math.round(el.getBoundingClientRect().height * 10) / 10));
  expect(heights.length).toBeGreaterThanOrEqual(3);
  expect(new Set(heights), `heights ${heights.join(", ")}`).toEqual(new Set([36]));
});
