import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

// Every WCAG 2.0/2.1 A and AA rule, color-contrast included (it is tagged wcag2aa). The AAA
// color-contrast-enhanced rule is not part of these tags: the target is AA.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

/**
 * color-contrast nodes axe could not decide ("incomplete": text over an image, a gradient, a pseudo-element, ...).
 * They fail the check unless listed here with the reason they are acceptable. Each entry is a CSS target substring.
 */
const CONTRAST_INCOMPLETE_ALLOWED: { target: string; reason: string }[] = [];

/** axe says "only non-text characters" for glyph icons (❯, ✓) and for arrow keycaps (↑ ↓ ⏎): WCAG 1.4.3 does not apply. Allowed only when aria-hidden, or a <kbd> keycap whose meaning is spelled out in the words beside it. */
const NON_TEXT = /only non-text characters/;

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  // Guard: contrast must really have been evaluated (not silently skipped) on this screen.
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  const undecided = (incomplete.find((r) => r.id === "color-contrast")?.nodes ?? [])
    .filter((n) => !(NON_TEXT.test(n.any[0]?.message ?? "") && (/aria-hidden="true"/.test(n.html) || /^<kbd[ >]/.test(n.html))))
    .map((n) => n.target.join(" "))
    .filter((target) => !CONTRAST_INCOMPLETE_ALLOWED.some((a) => target.includes(a.target)));
  expect(undecided, `axe could not decide color-contrast at: ${step}`).toEqual([]);
  const report = violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
  expect(report, `axe at: ${step}`).toEqual([]);
}

async function expectNoHorizontalScroll(page: Page, step: string) {
  const overflow = await page.getByRole("main").evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow, `horizontal scroll on main at: ${step}`).toBeLessThanOrEqual(0);
}

/** "+" opens Home; type a message and press Enter, with the keyboard only. The first recent folder is the default. */
async function startTaskWithKeyboard(page: Page, message = "Plan my folder") {
  await page.locator('[data-task-action="new"]').focus();
  await page.keyboard.press("Enter");
  const box = page.getByRole("textbox", { name: "Message to chela" });
  await expect(box).toBeFocused();
  await expectAxeClean(page, "home");
  await page.keyboard.type(message);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
}

/** The whole AC7 flow on whichever viewport and motion setting the project gave the page. */
async function runFlow(page: Page, label: string, { screenshots = false, narrow = false } = {}) {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await expect(page.getByText("Task controls connected")).toBeVisible();
  await expectAxeClean(page, `${label}: managed route, no task`);
  if (narrow) await expectNoHorizontalScroll(page, `${label}: no task`);

  await startTaskWithKeyboard(page);
  const composer = page.getByRole("textbox", { name: "Message to chela" });
  await expect(composer).toBeVisible();
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByText("14 files changed in this task")).toBeVisible();
  await expectAxeClean(page, `${label}: task started`);
  if (narrow) await expectNoHorizontalScroll(page, `${label}: task started`);

  // Home's message was delivered as the task's first prompt, once.
  await expect(page.getByText(REPLY)).toBeVisible();
  // The polite region is sr-only; assert its text, not its visibility.
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: "Reply finished." })).toHaveText("Reply finished.");
  expect(bridge.sent.filter((c) => c.type === "managed_prompt")).toEqual([{ type: "managed_prompt", id: 1, text: "Plan my folder" }]);
  await expectAxeClean(page, `${label}: reply finished`);
  if (screenshots) await page.screenshot({ path: "e2e/out/task-en.png" });

  await composer.fill("a draft that must survive");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await expectAxeClean(page, `${label}: settings EN`);
  if (narrow) await expectNoHorizontalScroll(page, `${label}: settings`);
  if (screenshots) await page.screenshot({ path: "e2e/out/settings-en.png" });
  for (const tab of ["Safety", "Language & display", "About", "AI services"]) {
    await page.getByRole("tab", { name: tab }).click();
    await expectAxeClean(page, `${label}: settings tab ${tab}`);
  }
  await page.getByRole("tab", { name: "Language & display" }).click();

  // The radio is visually hidden; a user clicks its label.
  await page.getByText("ไทย", { exact: true }).click();
  await expect(page.getByRole("radio", { name: "ไทย" })).toBeChecked();
  await expect(page.locator("html")).toHaveAttribute("lang", "th");
  await expect(page.getByRole("heading", { name: "ตั้งค่า", level: 1 })).toBeVisible();
  await expectAxeClean(page, `${label}: settings TH`);
  if (screenshots) await page.screenshot({ path: "e2e/out/settings-th.png" });

  await page.getByRole("tab", { name: /^งาน 1/ }).click();
  await expect(page.getByRole("textbox", { name: "ข้อความถึง chela" })).toHaveValue("a draft that must survive");
  await expectAxeClean(page, `${label}: task TH`);
  if (narrow) await expectNoHorizontalScroll(page, `${label}: task TH`);
  if (screenshots) await page.screenshot({ path: "e2e/out/task-th.png" });
}

test("managed flow: new task, reply, settings, language, back (1280x800)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await runFlow(page, "1280x800", { screenshots: true });
});

test("same flow at the 960x640 minimum window: no horizontal scroll on main or the page", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await runFlow(page, "960x640", { narrow: true });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("960x640: a very long draft never pushes the page: no vertical overflow and the composer stays inside the window", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  const composer = page.getByRole("textbox", { name: "Message to chela" });
  await composer.fill(Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n"));
  const metrics = await page.evaluate(() => ({
    docOverflow: document.documentElement.scrollHeight - window.innerHeight,
    bodyOverflow: document.body.scrollHeight - window.innerHeight,
    height: window.innerHeight,
  }));
  expect(metrics.docOverflow).toBeLessThanOrEqual(0);
  expect(metrics.bodyOverflow).toBeLessThanOrEqual(0);
  const box = await composer.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(metrics.height);
  // The send button is inside the window too.
  const send = await page.getByRole("button", { name: "Send" }).boundingBox();
  expect(send!.y + send!.height).toBeLessThanOrEqual(metrics.height);
  await expectAxeClean(page, "960x640 long draft");
});

test("tooltips: hover shows the label, the pointer can move onto it, Escape dismisses it, and axe stays clean", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  const changes = page.locator('[data-rail="changes"]');
  await changes.hover();
  const tip = changes.locator("[data-tip]");
  await expect(tip).toBeVisible();
  await expect(tip).toHaveAttribute("data-label", "Changes");
  await expectAxeClean(page, "rail tooltip shown");
  // Onto the label itself (hoverable) the way a pointer travels: across the bridge, then onto it. It stays.
  await tip.locator("[data-tip-bridge]").hover();
  await tip.hover();
  await expect(tip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tip).toBeHidden();
  // The rail's tooltip appears on keyboard focus too.
  await page.locator('[data-rail="customize"]').focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator('[data-rail="settings"] [data-tip]')).toBeVisible();
  await expectAxeClean(page, "rail tooltip on focus");
});

/** Switches the UI language through Settings, as a person would. */
async function useThai(page: Page) {
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  await page.getByText("ไทย", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "th");
}

/** axe's experimental label-content-name-mismatch (WCAG 2.5.3) is off by default; the rail's badge and tooltip must pass it. */
async function expectLabelInName(page: Page, step: string) {
  const { violations } = await new AxeBuilder({ page }).withRules(["label-content-name-mismatch"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `label in name at: ${step}`).toEqual([]);
}

for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    test(`rail Changes with a badge and its tooltip shown is axe-clean, label-content-name included (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await installFakeBridge(page);
      await page.goto(MANAGED_ROUTE);
      await startTaskWithKeyboard(page);
      bridge.push({ type: "changed_files", files: ["a.md", "b.md"], more: 12, outside: 0, unshown: 0, unlisted: false });
      if (lang === "th") await useThai(page);
      const changes = page.locator('[data-rail="changes"]');
      await expect(changes.locator("[data-badge]")).toHaveAttribute("data-count", "14");
      await changes.hover();
      await expect(changes.locator("[data-tip]")).toBeVisible();
      await expectAxeClean(page, `badge + tooltip ${lang} ${width}x${height}`);
      await expectLabelInName(page, `badge + tooltip ${lang} ${width}x${height}`);
      // Same by keyboard focus.
      await page.mouse.move(width / 2, height / 2);
      await page.locator('[data-rail="customize"]').focus();
      await page.keyboard.press("ArrowUp");
      await expect(changes.locator("[data-tip]")).toBeVisible();
      await expectLabelInName(page, `badge + focus tooltip ${lang} ${width}x${height}`);
    });
  }
}

for (const lang of ["en", "th"] as const) {
  test(`960x640 (${lang}): a click aimed at the Skills tab right after hovering the rail is not caught by a tooltip`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTaskWithKeyboard(page);
    if (lang === "th") await useThai(page);
    await page.locator('[data-rail="customize"]').click();
    const skills = page.getByRole("tab", { name: lang === "en" ? "Skills" : "สกิล" });
    const instructions = page.getByRole("tab", { name: lang === "en" ? "Instructions" : "คำสั่งประจำ" });
    for (const rail of ["home", "customize"]) {
      await page.locator(`[data-rail="${rail}"]`).hover();
      await expect(page.locator(`[data-rail="${rail}"] [data-tip]`)).toBeVisible();
      // Straight from the rail to the tab: the click must land on the tab (Playwright fails it if anything intercepts).
      await instructions.click({ timeout: 3000 });
      await expect(instructions).toHaveAttribute("aria-selected", "true");
      await page.locator(`[data-rail="${rail}"]`).hover();
      await skills.click({ timeout: 3000 });
      await expect(skills).toHaveAttribute("aria-selected", "true");
    }
    // The hoverable part still works: onto the bridge, then the label, and it stays.
    await page.locator('[data-rail="settings"]').hover();
    const tip = page.locator('[data-rail="settings"] [data-tip]');
    await expect(tip).toBeVisible();
    await page.locator('[data-rail="settings"] [data-tip-bridge]').hover();
    await tip.hover();
    await expect(tip).toBeVisible();
  });
}

for (const lang of ["en", "th"] as const) {
  test(`960x640 (${lang}): the real pointer path (rail, bridge, tooltip, click Customize, then the page tabs) lands every click`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTaskWithKeyboard(page);
    if (lang === "th") await useThai(page);
    const customize = page.locator('[data-rail="customize"]');
    const tip = customize.locator("[data-tip]");
    const skills = page.getByRole("tab", { name: lang === "en" ? "Skills" : "สกิล" });
    const instructions = page.getByRole("tab", { name: lang === "en" ? "Instructions" : "คำสั่งประจำ" });
    // 1-2. Hover the rail item, then travel onto the tooltip through the bridge: it is engaged and takes the pointer.
    await customize.hover();
    await expect(tip).toBeVisible();
    await tip.locator("[data-tip-bridge]").hover();
    await tip.hover();
    await expect(tip).toHaveClass(/pointer-events-auto/);
    // 3. Click Customize (from on the tooltip): the screen opens and the tooltip puts itself away.
    await tip.click();
    await expect(page.getByRole("heading", { level: 1, name: lang === "en" ? "Customize" : "ปรับแต่ง" })).toBeVisible();
    await expect(tip).toBeHidden();
    // 4-5. Straight on to the page tabs: each click must land on the tab, nothing in the way.
    await skills.click({ timeout: 3000 });
    await expect(skills).toHaveAttribute("aria-selected", "true");
    await instructions.click({ timeout: 3000 });
    await expect(instructions).toHaveAttribute("aria-selected", "true");
    await skills.click({ timeout: 3000 });
    await expect(skills).toHaveAttribute("aria-selected", "true");
    // The pointer is still counted over the rail item's tooltip area only if it never left: leaving and entering brings it back.
    await customize.hover();
    await expect(tip).toBeVisible();
    await expect(tip).toHaveClass(/pointer-events-none/);
  });
}
test("command palette: opens by shortcut and by Search, arrows + Enter run, Esc restores focus, axe clean, EN and TH, both viewports", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await expect(page.getByRole("button", { name: "Search" })).toBeEnabled();
  for (const size of [{ width: 1280, height: 800 }, { width: 960, height: 640 }]) {
    await page.setViewportSize(size);
    // Header button, then Esc: focus comes back to it.
    const search = page.locator('[data-header="search"]');
    await search.focus();
    await search.click();
    const dialog = page.getByRole("dialog", { name: "Command palette" });
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("combobox")).toBeFocused();
    await expectAxeClean(page, `palette empty ${size.width}`);
    // The dialog stays inside the window and its list scrolls itself.
    const box = (await dialog.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    expect(box.x).toBeGreaterThanOrEqual(0);
    await page.keyboard.type("set");
    await expect(page.getByRole("option").first()).toHaveAttribute("aria-selected", "true");
    await expectAxeClean(page, `palette query ${size.width}`);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(search).toBeFocused();
    // The shortcut, then ArrowDown + Enter opens a screen.
    await page.keyboard.press("Control+k");
    await expect(dialog).toBeVisible();
    await page.keyboard.type("safety");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeFocused();
    await expect(page.getByRole("tab", { name: "Safety" })).toHaveAttribute("aria-selected", "true");
  }
  // The list scrolls inside the palette at the minimum window, and the page itself never moves.
  await page.setViewportSize({ width: 960, height: 640 });
  await page.keyboard.press("Control+k");
  const list = page.getByRole("listbox");
  const fits = await list.evaluate((el) => ({ scrolls: el.scrollHeight > el.clientHeight, overflowY: getComputedStyle(el).overflowY }));
  expect(fits).toEqual({ scrolls: true, overflowY: "auto" });
  await page.keyboard.press("ArrowUp"); // wraps to the last option
  const last = page.getByRole("option").last();
  await expect(last).toHaveAttribute("aria-selected", "true");
  const [lb, ob] = await Promise.all([list.boundingBox(), last.boundingBox()]);
  expect(ob!.y + ob!.height).toBeLessThanOrEqual(lb!.y + lb!.height + 1);
  expect(ob!.y).toBeGreaterThanOrEqual(lb!.y - 1);
  expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);
  await page.keyboard.press("Escape");
  // Thai: switch with the palette itself, then axe (contrast included) at both sizes.
  await page.keyboard.press("Control+k");
  await page.keyboard.type("thai");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "ตั้งค่า" })).toBeVisible();
  for (const size of [{ width: 1280, height: 800 }, { width: 960, height: 640 }]) {
    await page.setViewportSize(size);
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog", { name: "ค้นหาคำสั่ง" })).toBeVisible();
    await expectAxeClean(page, `palette Thai empty ${size.width}`);
    await page.keyboard.type("ความ");
    await expectAxeClean(page, `palette Thai query ${size.width}`);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "ค้นหาคำสั่ง" })).toBeHidden();
  }
});

test("command palette: the Thai key layout, inert background, forced-colors focus", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  // Thai layout: Ctrl+K arrives as key "า" with code KeyK.
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "า", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true })));
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await expect(dialog).toBeVisible();
  // Everything outside it is inert while it is open.
  expect(await page.getByRole("main").evaluate((el) => !!el.closest("[inert]"))).toBe(true);
  await page.keyboard.press("Escape");
  expect(await page.getByRole("main").evaluate((el) => !!el.closest("[inert]"))).toBe(false);
  // Forced colors: the input and the active row keep a real outline.
  await page.emulateMedia({ forcedColors: "active" });
  await page.keyboard.press("Control+k");
  const input = page.getByRole("combobox");
  expect(await input.evaluate((el) => parseFloat(getComputedStyle(el).outlineWidth))).toBeGreaterThanOrEqual(2);
  const active = page.getByRole("option", { selected: true });
  expect(await active.evaluate((el) => parseFloat(getComputedStyle(el).outlineWidth))).toBeGreaterThanOrEqual(1);
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });
  test("same flow with prefers-reduced-motion: reduce", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
    await runFlow(page, "reduced motion");
  });
});

test("Changed files shows counts only, from a changed_files frame", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  const section = page.getByRole("region", { name: "Changed files" });
  // The fixture frame: 2 listed files + 12 more. Paths are never shown (rule #21).
  await expect(section.getByText("14 files changed in this task")).toBeVisible();
  await expect(section).not.toContainText("report.docx");
  bridge.push({ type: "changed_files", files: ["a.md"], more: 0, outside: 0, unshown: 0, unlisted: false });
  await expect(section.getByText("1 file changed in this task")).toBeVisible();
  await expectAxeClean(page, "changed files");
});

test("a stopped task shows the fixed copy and never the bridge's reason", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  // `push` is a no-op until the task socket is open: wait for a frame it sends on connect.
  await expect(page.getByRole("region", { name: "Changed files" }).getByText("14 files changed in this task")).toBeVisible();
  // An older bridge's free-text reason: the UI keeps only a fixed code ("unknown") and still shows the stop (#200).
  bridge.push({ type: "agent_stopped", reason: "chela exited (exit status: 1)" });
  const alert = page.getByRole("alert").filter({ hasText: "chela stopped." });
  await expect(alert).toBeVisible();
  await expect(page.getByText("chela exited")).toHaveCount(0);
  await expectAxeClean(page, "task stopped");
});

test("Skills, Instructions and Connectors screens are read-only and axe-clean", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  await page.getByRole("button", { name: "Customize", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Customize", level: 1 })).toBeVisible();
  for (const name of ["Skills", "Instructions", "Connectors"]) {
    await page.getByRole("tab", { name, exact: true }).click();
    await expect(page.getByRole("tabpanel", { name })).toBeVisible();
    await expect(page.locator('[role="switch"], textarea:visible')).toHaveCount(0);
    await expectAxeClean(page, `${name} screen`);
  }
});

const WELCOME_SIZES = [{ width: 1280, height: 800 }, { width: 960, height: 640 }] as const;
for (const size of WELCOME_SIZES) for (const lang of ["en", "th"] as const) {
  test(`first-run Welcome (${lang} ${size.width}x${size.height}): four axe-clean steps, Esc skips and saves once, and it does not come back`, async ({ page }) => {
    await page.setViewportSize(size);
    const bridge = await installFakeBridge(page, { firstRun: true, catalog: true });
    await page.goto(MANAGED_ROUTE);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("heading", { name: "Choose your language · เลือกภาษา", level: 1 })).toBeFocused();
    if (lang === "th") await dialog.getByRole("radio", { name: /ภาษาไทย/ }).check({ force: true });
    await expectAxeClean(page, `welcome step 0 ${lang} ${size.width}`);
    const next = page.getByRole("button", { name: lang === "th" ? "ต่อไป" : "Continue" });
    await next.click();
    await expect(page.getByRole("heading", { level: 1, name: lang === "th" ? "เชื่อมต่อบริการ AI" : "Connect an AI service" })).toBeFocused();
    await expectAxeClean(page, `welcome step 1 ${lang} ${size.width}`);
    await expect(dialog.getByText("chela login grok")).toBeVisible();
    await page.getByRole("button", { name: /API/ }).filter({ hasText: lang === "th" ? "คีย์ API" : "API key" }).click();
    await expect(dialog.getByText(lang === "th" ? "คีย์ API ตั้งค่าใน chela เอง ไม่ได้ตั้งค่าในแอปนี้" : "API keys are set up in chela itself, outside this app.")).toBeVisible();
    await expect(dialog.getByRole("link")).toHaveCount(0);
    await expect(dialog.getByText(/github\.com/)).toHaveCount(0);
    await expectAxeClean(page, `welcome step 1 keys open ${lang} ${size.width}`);
    await next.click();
    await expect(page.getByRole("heading", { level: 1, name: lang === "th" ? "เลือกโฟลเดอร์งาน" : "Choose a work folder" })).toBeFocused();
    await expect(dialog.getByText("~/Downloads").first()).toBeVisible();
    await expectAxeClean(page, `welcome step 2 ${lang} ${size.width}`);
    await next.click();
    await expect(page.getByRole("heading", { level: 1, name: lang === "th" ? "ให้ chela ทำอะไรในโฟลเดอร์นั้นได้บ้าง?" : "What may chela do in that folder?" })).toBeFocused();
    await expectAxeClean(page, `welcome step 3 ${lang} ${size.width}`);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect.poll(() => bridge.managed.filter((c) => c.type === "preferences").length).toBe(1);
    if (lang === "th") expect(bridge.managed.find((c) => c.type === "preferences")).toMatchObject({ language: "th" });
    expect(await page.evaluate(() => localStorage.getItem("lang"))).toBe(lang === "th" ? "th" : null);
    await expect(dialog).toBeHidden();
  });
}

for (const size of WELCOME_SIZES) test(`Replay setup from Settings > About reopens the Welcome and starts nothing (${size.width}x${size.height})`, async ({ page }) => {
  await page.setViewportSize(size);
  const bridge = await installFakeBridge(page, { savedPreferences: true, catalog: true });
  await page.goto(MANAGED_ROUTE);
  await expect(page.getByText("Task controls connected")).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "About", exact: true }).click();
  const replay = page.getByRole("button", { name: "Replay", exact: true });
  await replay.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectAxeClean(page, `welcome replay step 0 ${size.width}`);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(replay).toBeFocused();
  expect(bridge.managed.filter((c) => c.type === "create" || c.type === "preferences")).toEqual([]);
});

test("an unfinished language pick in step 0 does not survive a reload", async ({ page }) => {
  await installFakeBridge(page, { firstRun: true, catalog: true });
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("dialog").getByRole("radio", { name: /ภาษาไทย/ }).check({ force: true });
  await expect(page.getByRole("button", { name: "ต่อไป" })).toBeVisible();
  await page.goto("about:blank");
  await page.goto(MANAGED_ROUTE); // a fresh load: the link token is removed from the address after the first one
  await expect(page.getByRole("heading", { level: 1, name: "Choose your language · เลือกภาษา" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue" })).toBeVisible();
});
