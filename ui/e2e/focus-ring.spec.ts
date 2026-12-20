import { expect, test, type Locator, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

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

// #375 T3: both tab kinds (header task tab, Settings page tab) draw the ring from --ring (Light #0c7d94 = rgb(12, 125, 148))
// and keep a visible system-colour outline in forced colors, where the box-shadow is dropped, even after a pointer press.
async function tabsUnderTest(page: Page) {
  await openTask(page);
  const task = page.getByRole("tab", { name: /^Task 1/ });
  await page.getByRole("button", { name: "Settings" }).click();
  const pageTab = page.getByRole("tab", { selected: true }).filter({ hasNotText: /^Task/ });
  await expect(pageTab).toBeVisible();
  return [["task tab", task], ["page tab", pageTab]] as const;
}
const keyboardFocus = async (page: Page, tab: Locator) => {
  await tab.focus();
  await page.keyboard.press("Escape"); // any non-modifier key press switches to keyboard modality without moving focus
  await modality(page).toHaveAttribute("data-input", "keyboard");
};

test("Light: a keyboard-focused task tab and page tab draw the ring in --ring, and a pointer press removes it", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  for (const [name, tab] of await tabsUnderTest(page)) {
    await keyboardFocus(page, tab);
    await expect.poll(() => tabRing(tab), { message: `${name} ring colour` }).toMatch(/^rgb\(12, 125, 148\) 0px 0px 0px 2px inset$/);
    await pointerPress(page);
    await expect(tab).toBeFocused();
    await expect.poll(() => tabRing(tab), { message: `${name} ring after a pointer press` }).toBe("none");
  }
});

test("forced colours: task and page tabs keep a visible outline, also after a pointer press", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  for (const [name, tab] of await tabsUnderTest(page)) {
    await keyboardFocus(page, tab);
    await expect(tab, name).toHaveCSS("outline-style", "solid");
    await expect(tab, name).toHaveCSS("outline-width", "2px");
    // The authored colour is transparent; forced colors repaint it with a system colour, never leaving it invisible.
    await expect(tab, name).not.toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
    await pointerPress(page);
    await expect(tab).toBeFocused();
    await expect(tab, `${name} after a pointer press`).toHaveCSS("outline-style", "solid");
    await expect(tab, `${name} after a pointer press`).not.toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
  }
});

// #375 PR2: Button / IconButton draw their focus on the control (no gap) and keep a visible outline in forced colors.
// A dialog closes on Escape, so keyboard modality comes from a Shift+Tab / Tab round trip, which also lands on the control.
const tabTo = async (page: Page, control: Locator) => {
  await control.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(control).toBeFocused();
};
const shadow = (control: Locator) => control.evaluate((el) => getComputedStyle(el).boxShadow);
const esc = (value: string) => value.replace(/[()]/g, "\\$&");
type Scheme = "light" | "dark";
// --ring per theme (Light #0c7d94, Dark #22d3ee) and --accent-fg (#03242b in both): the colours the focus shadows must paint.
const RING: Record<Scheme, string> = { light: "rgb(12, 125, 148)", dark: "rgb(34, 211, 238)" };
const ACCENT_FG = "rgb(3, 36, 43)";
// --warn per theme (Light #8c4300, Dark #ffb020): the invalid field border and its focus edge.
const WARN: Record<Scheme, string> = { light: "rgb(140, 67, 0)", dark: "rgb(255, 176, 32)" };
const SCHEMES = ["light", "dark"] as const;
async function openBotForm(page: Page, theme: Scheme) {
  await installFakeBridge(page, { savedBots: [], savedPreferences: true, theme });
  await page.goto(MANAGED_ROUTE);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await page.locator("[data-home-bots] [data-bot-new]").click();
  await page.getByRole("dialog", { name: "Create a bot" }).getByRole("button", { name: /Start blank/ }).click();
  const form = page.getByRole("dialog", { name: "New bot" });
  await expect(form).toBeVisible();
  return form;
}

for (const theme of SCHEMES) {
  test(`${theme}: a primary and a ghost button draw their focus inside the control, with no outside outline`, async ({ page }) => {
    await installFakeBridge(page, { firstRun: true, catalog: true, theme });
    await page.goto(MANAGED_ROUTE);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const dialog = page.getByRole("dialog");
    const primary = dialog.getByRole("button", { name: "Continue" });
    const ghost = dialog.getByRole("button", { name: "Skip" });
    await tabTo(page, primary);
    await expect.poll(() => shadow(primary), { message: "primary inner ring" }).toMatch(new RegExp(`${esc(ACCENT_FG)} 0px 0px 0px 2px inset`));
    await expect(primary).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
    await tabTo(page, ghost);
    await expect.poll(() => shadow(ghost), { message: "ghost inset ring" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 2px inset`));
    await expect(ghost).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
  });

  test(`${theme}: a secondary button turns its border to the ring plus 1px, and an icon button draws an inset ring`, async ({ page }) => {
    const form = await openBotForm(page, theme);
    const secondary = form.getByRole("button", { name: "Cancel" });
    const icon = form.getByRole("button", { name: "Close", exact: true });
    await tabTo(page, secondary);
    await expect.poll(() => shadow(secondary), { message: "secondary edge" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
    await expect(secondary).toHaveCSS("border-top-color", RING[theme]);
    await expect(secondary).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
    await tabTo(page, icon);
    await expect.poll(() => shadow(icon), { message: "icon inset ring" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 2px inset`));
    await expect(icon).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
  });

  test(`${theme}: an aria-disabled button keeps a full-strength focus ring (border + edge, no whole-element dimming)`, async ({ page }) => {
    const form = await openBotForm(page, theme);
    // The look is driven by the attribute alone, so set it on Save directly (the form only sets it while saving or blocked).
    const save = form.getByRole("button", { name: "Create and start first task" });
    await save.evaluate((el) => el.setAttribute("aria-disabled", "true"));
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await tabTo(page, save);
    await expect(save).toHaveCSS("opacity", "1");
    // The secondary recipe: the border becomes the ring and a 1px ring shadow sits outside it; never the enabled primary's inset accent-fg.
    await expect.poll(() => shadow(save), { message: "disabled primary focus edge" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
    await expect(save).toHaveCSS("border-top-color", RING[theme]);
    await expect(save).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
  });
}

for (const theme of SCHEMES) {
  test(`${theme}: the offline Send looks and focuses like a disabled primary button: full opacity, ring border plus edge`, async ({ page, context }) => {
    await installFakeBridge(page, { savedPreferences: true, theme });
    await page.goto(MANAGED_ROUTE);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.locator('[data-task-action="new"]').first().click();
    const field = page.getByRole("textbox", { name: "Message to chela" });
    await field.fill("Plan my folder");
    await field.press("Enter");
    const task = page.getByRole("tab", { name: /^Task 1/ });
    await expect(task).toBeVisible();
    // Go offline only once the first turn is over: a late turn_started would swap Send for Stop mid keyboard sequence.
    await expect(page.getByText(REPLY)).toBeVisible();
    await expect(task.locator('[data-state="run"]')).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
    await context.setOffline(true);
    await expect(page.locator("[data-offline-chip]")).toBeVisible();
    const send = page.getByRole("button", { name: "Send" });
    await expect(send).toHaveAttribute("aria-disabled", "true");
    await tabTo(page, send);
    await expect(send).toHaveCSS("opacity", "1");
    await expect(send).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
    await expect.poll(() => shadow(send), { message: "offline Send focus edge" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
    await expect(send).toHaveCSS("border-top-color", RING[theme]);
    await context.setOffline(false);
  });
}

for (const theme of SCHEMES) {
  test(`${theme}: the Home composer Send is the same Button: disabled = ring border plus edge, enabled = inset accent-fg`, async ({ page }) => {
    await installFakeBridge(page, { savedPreferences: true, theme });
    await page.goto(MANAGED_ROUTE);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.locator('[data-task-action="new"]').first().click();
    const field = page.getByRole("textbox", { name: "Message to chela" });
    await expect(field).toBeVisible();
    const send = page.locator('[data-task-action="send"]');
    await expect(send).toHaveAttribute("aria-disabled", "true"); // an empty draft
    await tabTo(page, send);
    await expect(send).toHaveCSS("opacity", "1");
    await expect(send).toHaveCSS("border-top-color", RING[theme]);
    await expect.poll(() => shadow(send), { message: "disabled Send edge" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
    await expect(send).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
    await field.fill("Plan my folder");
    await expect(send).not.toHaveAttribute("aria-disabled", "true");
    await tabTo(page, send);
    await expect.poll(() => shadow(send), { message: "enabled Send inset ring" }).toMatch(new RegExp(`${esc(ACCENT_FG)} 0px 0px 0px 2px inset`));
  });
}

test("forced colours: buttons keep a visible outline", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  const form = await openBotForm(page, "light");
  for (const [name, control] of [
    ["secondary", form.getByRole("button", { name: "Cancel" })],
    ["primary", form.getByRole("button", { name: "Create and start first task" })],
    ["icon", form.getByRole("button", { name: "Close", exact: true })],
  ] as const) {
    await tabTo(page, control);
    await expect(control, name).toHaveCSS("outline-style", "solid");
    await expect(control, name).toHaveCSS("outline-width", "2px");
    await expect(control, name).not.toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
  }
});

for (const theme of SCHEMES) {
  test(`${theme}: a text field and a select turn their border to the ring plus 1px, with no outside outline`, async ({ page }) => {
    const form = await openBotForm(page, theme);
    for (const [name, control] of [
      ["text field", form.getByRole("textbox", { name: "Name" })],
      ["select", form.getByRole("combobox", { name: "Language" })],
    ] as const) {
      await tabTo(page, control);
      await expect.poll(() => shadow(control), { message: `${name} edge` }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
      await expect(control, name).toHaveCSS("border-top-color", RING[theme]);
      await expect(control, name).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
    }
  });

  test(`${theme}: an invalid field turns its border amber, and keeps the amber edge while focused`, async ({ page }) => {
    const form = await openBotForm(page, theme);
    const name = form.getByRole("textbox", { name: "Name" });
    await tabTo(page, name);
    await name.press("Enter");
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(name).toBeFocused();
    await expect(name).toHaveCSS("border-top-color", WARN[theme]);
    await expect.poll(() => shadow(name), { message: "invalid focus edge" }).toMatch(new RegExp(`${esc(WARN[theme])} 0px 0px 0px 1px(?! inset)`));
    await expect(name).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
    const role = form.getByRole("textbox", { name: "What it helps with" });
    await expect(role).toHaveAttribute("aria-invalid", "true");
    await expect(role).not.toBeFocused();
    await expect(role).toHaveCSS("border-top-color", WARN[theme]);
    expect(await shadow(role)).not.toContain(WARN[theme]);
  });

  test(`${theme}: the composer box draws one ring: border plus 1px edge, no outline`, async ({ page }) => {
    await installFakeBridge(page, { savedPreferences: true, theme });
    await page.goto(MANAGED_ROUTE);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.locator('[data-task-action="new"]').first().click();
    const field = page.getByRole("textbox", { name: "Message to chela" });
    await expect(field).toBeVisible();
    const box = page.locator("form", { has: field });
    await tabTo(page, field);
    await expect(box).toHaveCSS("border-top-color", RING[theme]);
    await expect.poll(() => shadow(box), { message: "composer edge" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
    await expect(box).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
  });
}

test("forced colours: fields, selects and the composer box keep a visible outline", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  const form = await openBotForm(page, "light");
  for (const [name, control] of [
    ["field", form.getByRole("textbox", { name: "Name" })],
    ["select", form.getByRole("combobox", { name: "Language" })],
  ] as const) {
    await tabTo(page, control);
    await expect(control, name).toHaveCSS("outline-style", "solid");
    await expect(control, name).toHaveCSS("outline-width", "2px");
    await expect(control, name).toHaveCSS("outline-offset", "0px");
    await expect(control, name).not.toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
  }
  await form.getByRole("button", { name: "Cancel" }).click();
  await page.locator('[data-task-action="new"]').first().click();
  const field = page.getByRole("textbox", { name: "Message to chela" });
  const box = page.locator("form", { has: field });
  await tabTo(page, field);
  await expect(box).toHaveCSS("outline-style", "solid");
  await expect(box).toHaveCSS("outline-width", "2px");
  await expect(box).toHaveCSS("outline-offset", "0px");
  await expect(box).not.toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
});

// An active chat: the composer box and the Find bar field (Cmd/Ctrl+F) draw the same single ring; Find is 32px tall at the default text size.
for (const theme of SCHEMES) {
  test(`${theme}: in a task, the composer box and the Find field each draw one ring, and Find is 32px`, async ({ page }) => {
    await installFakeBridge(page, { savedPreferences: true, theme });
    await page.goto(MANAGED_ROUTE);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.locator('[data-task-action="new"]').first().click();
    const composer = page.getByRole("textbox", { name: "Message to chela" });
    await composer.fill("Plan my folder");
    await composer.press("Enter");
    await expect(page.getByText(REPLY)).toBeVisible();
    await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
    const box = page.locator("form", { has: composer });
    await tabTo(page, composer);
    await expect(box).toHaveCSS("border-top-color", RING[theme]);
    await expect.poll(() => shadow(box), { message: "task composer edge" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
    await expect(box).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
    await page.keyboard.press("ControlOrMeta+f");
    const find = page.getByRole("searchbox", { name: "Find text" });
    await expect(find).toBeFocused();
    await expect(find).toHaveCSS("border-top-color", RING[theme]);
    await expect.poll(() => shadow(find), { message: "find edge" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
    await expect(find).toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
    await expect(find).toHaveCSS("height", "32px");
  });
}

// #410 (#375 PR4a): the remaining controls draw their focus on the control. Bordered = border + 1px ring edge, borderless =
// 2px inset ring, primary = inset accent-fg; the outline stays transparent (forced colors repaints it).
const BOT = { id: "b0000000-0000-4000-8000-000000000001", name: "Accounting bot", emoji: "🧾", folder: "/Users/somchai/Accounts-2026", model: null };
const THREE_MODELS = [{ id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }, { id: "agent/claude-sonnet-5", provider: "claude_code" }, { id: "grok-sub/grok-4.7", provider: "grok" }];
const TWO_MODELS = [{ id: "agent/claude-sonnet-5", provider: "claude_code" }, { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }];
const BAD: Record<Scheme, string> = { light: "rgb(160, 31, 37)", dark: "rgb(255, 122, 127)" };
const MUTED: Record<Scheme, string> = { light: "rgb(73, 73, 67)", dark: "rgb(168, 168, 161)" };
const TRANSPARENT = "rgba(0, 0, 0, 0)";

async function homeWith(page: Page, theme: Scheme, options: Parameters<typeof installFakeBridge>[1] = {}) {
  const bridge = await installFakeBridge(page, { savedPreferences: true, theme, ...options });
  await page.goto(MANAGED_ROUTE);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  return bridge;
}
async function taskWith(page: Page, theme: Scheme, options: Parameters<typeof installFakeBridge>[1] = {}) {
  const bridge = await homeWith(page, theme, options);
  await page.locator('[data-task-action="new"]').first().click();
  const field = page.getByRole("textbox", { name: "Message to chela" });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByText(REPLY)).toBeVisible();
  // The first turn is over before a test pushes its own frames (a late turn_started would race them).
  await expect(page.getByRole("region", { name: "Changed files" }).getByText("14 files changed in this task")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  return bridge;
}
/** A bordered control: border = ring plus a 1px ring edge outside it, transparent outline, and the height of the scale. */
async function expectEdge(page: Page, theme: Scheme, control: Locator, height: string, name: string) {
  await tabTo(page, control);
  await expect.poll(() => shadow(control), { message: `${name} edge` }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
  await expect(control, name).toHaveCSS("border-top-color", RING[theme]);
  await expect(control, name).toHaveCSS("outline-color", TRANSPARENT);
  await expect(control, name).toHaveCSS("height", height);
}
/** A borderless control: a 2px inset ring, transparent outline. */
async function expectInset(page: Page, theme: Scheme, control: Locator, name: string, height?: string) {
  await tabTo(page, control);
  await expect.poll(() => shadow(control), { message: `${name} inset ring` }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 2px inset`));
  await expect(control, name).toHaveCSS("outline-color", TRANSPARENT);
  if (height) await expect(control, name).toHaveCSS("height", height);
}

for (const theme of SCHEMES) {
  test(`${theme}: Copy is a 32px secondary button with one ring`, async ({ page }) => {
    await homeWith(page, theme);
    await page.locator('[data-rail="home"]').click();
    await expectEdge(page, theme, page.locator("[data-home-noservice] button").first(), "32px", "Copy");
  });

  test(`${theme}: ErrorCard New task is a 32px secondary button`, async ({ page }) => {
    const bridge = await taskWith(page, theme, { models: THREE_MODELS });
    bridge.push({ type: "turn_started" });
    bridge.push({ type: "turn_failed", reason: "usage_limit" });
    bridge.push({ type: "turn_ended", stop_reason: "error" });
    await expectEdge(page, theme, page.locator('[data-error-action="new-task"]').last(), "32px", "New task");
  });

  test(`${theme}: approval Allow is 36px inset accent-fg, Deny 36px with a red label, Show 32px`, async ({ page }) => {
    const bridge = await taskWith(page, theme);
    bridge.push({ type: "turn_started" });
    bridge.push({ type: "approval_asked", id: "ap1", nonce: "n-ap1", tool: "bash", action: "ls", action_masked: true, reason: "r" });
    const card = page.locator("[data-approval-card]");
    const allow = card.getByRole("button", { name: /^Allow/ });
    const deny = card.getByRole("button", { name: /^Deny/ });
    const show = card.getByRole("button", { name: "Show the actual command" });
    await tabTo(page, allow);
    await expect.poll(() => shadow(allow), { message: "Allow inset" }).toMatch(new RegExp(`${esc(ACCENT_FG)} 0px 0px 0px 2px inset`));
    await expect(allow).toHaveCSS("outline-color", TRANSPARENT);
    await expect(allow).toHaveCSS("height", "36px");
    await expectEdge(page, theme, deny, "36px", "Deny");
    await expect(deny).toHaveCSS("color", BAD[theme]);
    await expectEdge(page, theme, show, "32px", "Show");
  });

  test(`${theme}: composer chips are 32px with an inset ring; a disabled chip is muted and keeps the ring`, async ({ page }) => {
    await homeWith(page, theme, { models: TWO_MODELS });
    for (const [name, chip] of [
      ["folder", page.locator('[data-chips="home"] [data-chip="folder"]')],
      ["safety", page.locator('[data-chips="home"] [data-chip="safety"]')],
      ["skills", page.locator('[data-chip="skills"]')],
      ["model", page.locator('button[data-chip="model"]')],
    ] as const) await expectInset(page, theme, chip, name, "32px");
    const folder = page.locator('[data-chips="home"] [data-chip="folder"]');
    await folder.evaluate((el) => el.setAttribute("aria-disabled", "true"));
    await expect(folder).toHaveCSS("color", MUTED[theme]);
    await expectInset(page, theme, folder, "disabled folder", "32px");
    // The provider mark of a disabled model chip drops its cyan tint and takes the chip's muted colour.
    const model = page.locator('button[data-chip="model"]');
    await model.evaluate((el) => el.setAttribute("aria-disabled", "true"));
    const mark = model.locator("[data-letter]");
    await expect(mark).toHaveCSS("background-color", TRANSPARENT);
    await expect(mark).toHaveCSS("color", MUTED[theme]);
  });

  test(`${theme}: Home cards draw the ring on their own border, and a disabled card keeps it at full strength`, async ({ page }) => {
    await homeWith(page, theme, { savedBots: [BOT] });
    const starter = page.locator("[data-suggest]").first();
    const botCard = page.locator("[data-bot-select]").first();
    const newCard = page.locator("[data-bot-new-card]");
    for (const [name, card] of [["starter", starter], ["bot", botCard], ["new bot", newCard]] as const) {
      await tabTo(page, card);
      await expect.poll(() => shadow(card), { message: `${name} edge` }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
      await expect(card, name).toHaveCSS("border-top-color", RING[theme]);
      await expect(card, name).toHaveCSS("outline-color", TRANSPARENT);
    }
    await expect(newCard).toHaveCSS("border-top-style", "solid");
    await starter.evaluate((el) => el.setAttribute("aria-disabled", "true"));
    await tabTo(page, starter);
    await expect(starter).toHaveCSS("opacity", "1");
    await expect(starter).toHaveCSS("border-top-color", RING[theme]);
    await expect(starter.locator("> *").first()).toHaveCSS("opacity", "0.6");
    await page.locator("[data-home-bots] [data-bot-new]").click();
    const blank = page.getByRole("dialog", { name: "Create a bot" }).getByRole("button", { name: /Start blank/ });
    await tabTo(page, blank);
    await expect(blank).toHaveCSS("border-top-color", RING[theme]);
    await expect.poll(() => shadow(blank), { message: "template card edge" }).toMatch(new RegExp(`${esc(RING[theme])} 0px 0px 0px 1px(?! inset)`));
  });

  test(`${theme}: 32px icon buttons (task Close, tab-bar +, Find close) draw an inset ring`, async ({ page }) => {
    await taskWith(page, theme);
    await expectInset(page, theme, page.locator('[data-task-action="close"]'), "Close", "32px");
    await expectInset(page, theme, page.locator('[data-task-action="new"]').first(), "+", "32px");
    await page.keyboard.press("ControlOrMeta+f");
    const close = page.getByRole("button", { name: "Close find" });
    await expectInset(page, theme, close, "Find close", "32px");
    await expect(close).toHaveCSS("width", "32px");
  });

  test(`${theme}: the Home open-task row draws a rounded inset ring`, async ({ page }) => {
    await taskWith(page, theme);
    await page.locator('[data-rail="home"]').click();
    const row = page.locator("[data-open-task]").first();
    await expectInset(page, theme, row, "open task row");
    await expect(row).toHaveCSS("border-top-left-radius", "12px");
  });
}

test("a click that does not focus New bot (WebKit) still returns focus to it when the gallery closes", async ({ page }) => {
  await homeWith(page, "light", { savedBots: [] });
  const newCard = page.locator("[data-bot-new-card]");
  await page.locator("#home-input").focus();
  // el.click() presses without moving focus, like a WebKit mouse click.
  await newCard.evaluate((el) => (el as HTMLElement).click());
  await expect(page.getByRole("dialog", { name: "Create a bot" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(newCard).toBeFocused();
  await page.locator("#home-input").focus();
  await newCard.evaluate((el) => (el as HTMLElement).click());
  await page.getByRole("dialog", { name: "Create a bot" }).getByRole("button", { name: /Start blank/ }).click();
  await page.getByRole("dialog", { name: "New bot" }).getByRole("button", { name: "Cancel" }).click();
  await expect(newCard).toBeFocused();
});

test("forced colours: Copy keeps a visible outline", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await homeWith(page, "light");
  await page.locator('[data-rail="home"]').click();
  const copy = page.locator("[data-home-noservice] button").first();
  await tabTo(page, copy);
  await expect(copy).toHaveCSS("outline-style", "solid");
  await expect(copy).toHaveCSS("outline-width", "2px");
  await expect(copy).not.toHaveCSS("outline-color", TRANSPARENT);
});

test("forced colours: a chip, a card, an icon button and an open-task row keep a visible outline", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await taskWith(page, "light", { savedBots: [BOT], models: TWO_MODELS });
  await page.locator('[data-rail="home"]').click();
  const controls: [string, Locator][] = [
    ["chip", page.locator('[data-chips="home"] [data-chip="folder"]')],
    ["card", page.locator("[data-suggest]").first()],
    ["icon button", page.locator('[data-task-action="new"]').first()],
    ["open-task row", page.locator("[data-open-task]").first()],
  ];
  for (const [name, control] of controls) {
    await tabTo(page, control);
    await expect(control, name).toHaveCSS("outline-style", "solid");
    await expect(control, name).toHaveCSS("outline-width", "2px");
    await expect(control, name).not.toHaveCSS("outline-color", TRANSPARENT);
  }
  // A row sits in an overflow-hidden list: its outline is drawn inside the row (-2px), or the list would clip it.
  await expect(page.locator("[data-open-task]").first()).toHaveCSS("outline-offset", "-2px");
});

test("forced colours: a lone closed row draws its outline inside the row, so the list cannot clip it", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await taskWith(page, "light");
  await page.locator('[data-task-action="close"]').click();
  await page.locator('[data-rail="home"]').click();
  const row = page.locator("[data-closed-task]");
  await expect(row).toHaveCount(1);
  await tabTo(page, row);
  await expect(row).toHaveCSS("outline-style", "solid");
  await expect(row).toHaveCSS("outline-width", "2px");
  await expect(row).toHaveCSS("outline-offset", "-2px");
  await expect(row).not.toHaveCSS("outline-color", TRANSPARENT);
});
