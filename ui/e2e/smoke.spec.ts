import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, MARKDOWN_REPLY, REPLY } from "./fake-bridge";
import { openBots } from "./nav";

// Every WCAG 2.0/2.1 A and AA rule, color-contrast included (it is tagged wcag2aa). The AAA
// color-contrast-enhanced rule is not part of these tags: the target is AA.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

/**
 * color-contrast nodes axe could not decide ("incomplete": text over an image, a gradient, a pseudo-element, ...).
 * They fail the check unless listed here with the reason they are acceptable. Each entry is a CSS target substring.
 */
const CONTRAST_INCOMPLETE_ALLOWED: { target: string; reason: string }[] = [];

/** axe says "only non-text characters" for glyph icons (✓) and for arrow keycaps (↑ ↓ ⏎): WCAG 1.4.3 does not apply. Allowed only when aria-hidden, or a <kbd> keycap whose meaning is spelled out in the words beside it. */
const NON_TEXT = /only non-text characters/;

async function expectAxeClean(page: Page, step: string) {
  // Settled first: fonts loaded and every colour transition finished, so axe reads final colours (event-based, no timers).
  await page.evaluate(() => document.fonts.ready.then(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined)))));
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  // Guard: contrast must really have been evaluated (not silently skipped) on this screen.
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  const undecided = (incomplete.find((r) => r.id === "color-contrast")?.nodes ?? [])
    .filter((n) => !(NON_TEXT.test(n.any[0]?.message ?? "") && (/aria-hidden="true"/.test(n.html) || /^<kbd[ >]/.test(n.html))))
    // The fixed Anthropic logotype is decorative; the provider name beside it is still measured.
    .filter((n) => !(/aria-hidden="true"/.test(n.html) && n.html.includes("border-[#d97757]")))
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

test("renames, pins and hides a finished task at the desktop minimum width", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  const tab = page.getByRole("tab", { name: /^Task 1.*Done/ });
  await expect(tab).toBeVisible();
  const more = page.getByRole("button", { name: /^More actions for Task 1/ });
  await more.click();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await page.getByRole("textbox", { name: "Name" }).fill("Invoices");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(tab).toHaveAccessibleName(/^Task 1 · \u2068Invoices\u2069\s*, Done$/);
  const sent = bridge.managed.length;
  await page.locator('[data-task-action="new"]').click();
  await more.click();
  await page.getByRole("menuitem", { name: "Pin to top" }).click();
  await expect(page.getByRole("button", { name: /Pinned.*Invoices.*Task 1/ })).toBeVisible();
  await more.click();
  await page.getByRole("menuitem", { name: "Hide", exact: true }).click();
  await expect(tab).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Show hidden (1)" }).check();
  await expect(page.getByText("Hidden", { exact: true })).toBeVisible();
  await more.click();
  await page.getByRole("menuitem", { name: "Show again" }).click();
  await expect(tab).toBeVisible();
  expect(bridge.managed).toHaveLength(sent);
});

test("Find follows rendered Markdown spacing and stops at image placeholder breaks", async ({ page }) => {
  const reply = [
    "alpha   **beta** before ![diagram](/api/x)   after",
    "early ![](/api/x) late",
  ].join("\n\n");
  await installFakeBridge(page, { reply });
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  const markdown = page.locator('[data-md="reply"]');
  await expect(markdown).toBeVisible();
  expect(await markdown.innerText()).toContain("alpha beta before\nImage not shown: diagram\nafter");
  expect(await markdown.innerText()).toMatch(/early\nImage not shown: *\nlate/);
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByRole("searchbox", { name: "Find text" });
  await find.fill("alpha beta");
  await expect(markdown.locator("mark")).toHaveText(["alpha", "beta"]);
  for (const query of ["before diagram", "diagram after", "early late"]) {
    await find.fill(query);
    await expect(markdown.locator("mark")).toHaveCount(0);
  }
});

test("reduced motion disables the running task spinner and tab transition", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  const composer = page.getByRole("textbox", { name: "Message to chela" });
  await composer.fill("Fixture prompt");
  await composer.press("Enter");
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: "Reply finished." })).toHaveText("Reply finished.");
  bridge.push({ type: "turn_started" });
  const tab = page.getByRole("tab", { name: /^Task 1/ });
  const spinner = tab.locator('[data-state="run"] [class~="animate-spin"]');
  await expect(spinner).toBeVisible();
  await expect(spinner).toHaveCSS("animation-name", "none");
  await expect(tab).toHaveCSS("transition-duration", "0s");

  // The same elements animate without the preference; this also catches a missing stylesheet or a stale selector.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(spinner).toHaveCSS("animation-name", "spin");
  await expect(tab).not.toHaveCSS("transition-duration", "0s");
});

test("streaming Markdown fallback restores keyboard focus without stopping the turn", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: "Reply finished." })).toHaveText("Reply finished.");
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "text", text: "```ts\nfixture\n```" });
  const log = page.getByRole("log");
  const code = log.getByRole("button", { name: "Copy code" });
  await expect(code).toBeVisible();
  await log.getByRole("button", { name: "Copy reply" }).last().focus();
  await page.keyboard.press("Tab");
  await expect(code).toBeFocused();
  const sent = bridge.sent.length;
  bridge.push({ type: "text", text: "x".repeat(60_000) });
  bridge.push({ type: "text", text: "x".repeat(60_000) });
  await expect(code).toHaveCount(0);
  await expect(log).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  expect(bridge.sent.slice(sent).some((frame) => frame.type === "interrupt")).toBe(false);
});

/** The whole AC7 flow on whichever viewport and motion setting the project gave the page. */
async function runFlow(page: Page, label: string, { screenshots = false, narrow = false } = {}) {
  const bridge = await installFakeBridge(page, { reply: MARKDOWN_REPLY });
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
  const markdown = page.locator('[data-md="reply"]');
  await expect(markdown.getByRole("heading", { level: 3, name: "แผนสำหรับโฟลเดอร์" })).toBeVisible();
  await expect(markdown.getByText("ตัวหนา", { exact: true })).toBeVisible();
  const table = markdown.getByRole("region", { name: "Table in reply" });
  await expect(table.getByRole("columnheader", { name: "ชื่อ" })).toBeVisible();
  expect(await table.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await expect(markdown.getByRole("button", { name: "Copy code" })).toBeVisible();
  await expect(markdown.locator('bdi[data-md="url"]')).toHaveText("https://example.com");
  await expect(markdown.getByText("Image not shown: ตัวอย่าง")).toBeVisible();
  await expect(markdown.locator("a, img, [href], [src]")).toHaveCount(0);
  // The polite region is sr-only; assert its text, not its visibility.
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: "Reply finished." })).toHaveText("Reply finished.");
  expect(bridge.sent.filter((c) => c.type === "managed_prompt")).toEqual([{ type: "managed_prompt", id: 1, prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), text: "Plan my folder", limit: { sandbox: "workspace-write", ask: false } }]);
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

  await page.getByText("ภาษาไทย", { exact: true }).click();
  await expect(page.getByRole("radiogroup", { name: "ภาษา" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "ภาษาไทย" })).toBeChecked();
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

test("System follows the OS live; explicit themes override the OS", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  const html = page.locator("html");
  await expect(html).toHaveCSS("background-color", "rgb(250, 250, 248)");
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  const group = page.getByRole("radiogroup", { name: "Theme" });
  await expect(group.getByRole("radio", { name: "System" })).toBeChecked();
  await page.getByText("Dark", { exact: true }).click();
  await expect(html).toHaveCSS("color-scheme", "dark");
  await expect(html).toHaveCSS("background-color", "rgb(12, 12, 12)");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.getByText("Light", { exact: true }).click();
  await expect(html).toHaveCSS("color-scheme", "light");
  await expect(html).toHaveCSS("background-color", "rgb(250, 250, 248)");
  await expectAxeClean(page, "Light Display");
  await page.getByText("System", { exact: true }).click();
  await expect(html).toHaveCSS("color-scheme", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(html).toHaveCSS("color-scheme", "light");
  await expect(group.getByRole("radio", { name: "System" })).toBeChecked();
});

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

/** Collapses the sidebar to its icon rail with the toggle, and waits for it (aria-expanded). */
async function collapseSidebar(page: Page) {
  const toggle = page.locator("[data-sidebar-toggle]");
  await toggle.click();
  await expect(page.locator("[data-sidebar]")).toHaveAttribute("data-sidebar", "collapsed");
}

test("tooltips: hover shows the label, the pointer can move onto it, Escape dismisses it, and axe stays clean", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  // Tooltips belong to the collapsed rail: an expanded row already shows its label.
  await collapseSidebar(page);
  const skills = page.locator('[data-rail="skills"]');
  await skills.hover();
  const tip = skills.locator("[data-tip]");
  await expect(tip).toBeVisible();
  await expect(tip).toHaveAttribute("data-label", "Skills");
  await expectAxeClean(page, "rail tooltip shown");
  // Onto the label itself (hoverable) the way a pointer travels: across the bridge, then onto it. It stays.
  await tip.locator("[data-tip-bridge]").hover();
  await tip.hover();
  await expect(tip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tip).toBeHidden();
  // The rail's tooltip appears on keyboard focus too.
  await page.locator('[data-rail="skills"]').focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator('[data-rail="connectors"] [data-tip]')).toBeVisible();
  await expectAxeClean(page, "rail tooltip on focus");
});

/** Switches the UI language through Settings, as a person would. */
async function useThai(page: Page) {
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  await page.getByText("ภาษาไทย", { exact: true }).click();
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
      await collapseSidebar(page);
      const changes = page.locator('[data-rail="changes"]');
      await expect(changes.locator("[data-badge]")).toHaveAttribute("data-count", "14");
      await changes.hover();
      await expect(changes.locator("[data-tip]")).toBeVisible();
      await expectAxeClean(page, `badge + tooltip ${lang} ${width}x${height}`);
      await expectLabelInName(page, `badge + tooltip ${lang} ${width}x${height}`);
      // Same by keyboard focus.
      await page.mouse.move(width / 2, height / 2);
      await page.locator('[data-rail="connectors"]').focus();
      await page.keyboard.press("ArrowDown");
      await expect(changes.locator("[data-tip]")).toBeVisible();
      await expectLabelInName(page, `badge + focus tooltip ${lang} ${width}x${height}`);
    });
  }
}

/** No attribute a screen reader or tooltip reads (aria-label, title, placeholder) or form value may carry a U+200B (#407). */
async function expectNoZwspInAttributes(page: Page, step: string) {
  const found = await page.evaluate(() => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll("*"))) {
      for (const attr of ["aria-label", "title", "placeholder", "aria-description", "alt"]) {
        if (el.getAttribute(attr)?.includes("\u200b")) out.push(`${el.tagName.toLowerCase()}[${attr}]`);
      }
      if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.value.includes("\u200b")) out.push(`${el.tagName.toLowerCase()}.value`);
    }
    return out;
  });
  expect(found, `U+200B in attributes/values at: ${step}`).toEqual([]);
}

test("Thai Bots screen: the New bot controls and the gallery pass label-in-name, and no U+200B is in the text", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lang", "th"));
  await installFakeBridge(page, { savedBots: [{ id: "b0000000-0000-4000-8000-000000000001", name: "Accounting bot", emoji: "🧾", folder: "/Users/somchai/Accounts-2026", model: null }], savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  const bots = page.locator("[data-bots]");
  await expect(bots.locator("[data-bot-new]")).toBeVisible();
  expect(await page.evaluate(() => document.body.textContent?.includes("\u200b"))).toBe(false);
  await expectLabelInName(page, "th home bots");
  // The exact accessible names: no U+200B, nothing split or doubled by the break hints.
  await expect(bots.getByRole("button", { name: "สร้างบอทใหม่", exact: true })).toHaveCount(1);
  await expect(bots.getByRole("button", { name: "ตัวเลือกของ Accounting bot", exact: true })).toHaveCount(1);
  await expectNoZwspInAttributes(page, "th home bots");
  await bots.locator("[data-bot-new]").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await page.evaluate(() => document.body.textContent?.includes("\u200b"))).toBe(false);
  // Each card's name carries its title, description and example (#413), so the visible text is inside the name.
  await expectLabelInName(page, "th gallery");
  await expectNoZwspInAttributes(page, "th gallery");
  await page.getByRole("dialog").locator("[data-preset=accounting]").click();
  await expect(page.locator("[data-bot-form]")).toBeVisible();
  await expectLabelInName(page, "th bot form");
  expect(await page.evaluate(() => document.body.textContent?.includes("\u200b"))).toBe(false);
  await expectNoZwspInAttributes(page, "th bot form");
});

test("English gallery: the preset cards pass label-in-name (#413)", async ({ page }) => {
  await installFakeBridge(page, { savedBots: [], savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  await page.locator("[data-bots] [data-bot-new]").first().click();
  await expect(page.getByRole("dialog").locator("[data-preset=accounting]")).toBeVisible();
  await expectLabelInName(page, "en gallery");
});

for (const lang of ["en", "th"] as const) {
  test(`960x640 (${lang}): a click aimed at a Settings tab right after hovering the collapsed rail is not caught by a tooltip`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTaskWithKeyboard(page);
    if (lang === "th") await useThai(page);
    else await page.locator('[data-rail="settings"]').click();
    await collapseSidebar(page);
    const ai = page.getByRole("tab", { name: lang === "en" ? "AI services" : "บริการ AI" });
    const instructions = page.getByRole("tab", { name: lang === "en" ? "Instructions" : "คำสั่งประจำ" });
    for (const rail of ["home", "skills"]) {
      await page.locator(`[data-rail="${rail}"]`).hover();
      await expect(page.locator(`[data-rail="${rail}"] [data-tip]`)).toBeVisible();
      // Straight from the rail to the tab: the click must land on the tab (Playwright fails it if anything intercepts).
      await instructions.click({ timeout: 3000 });
      await expect(instructions).toHaveAttribute("aria-selected", "true");
      await page.locator(`[data-rail="${rail}"]`).hover();
      await ai.click({ timeout: 3000 });
      await expect(ai).toHaveAttribute("aria-selected", "true");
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
  test(`960x640 (${lang}): the real pointer path (rail, bridge, tooltip, click Skills, then Settings and its tabs) lands every click`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTaskWithKeyboard(page);
    if (lang === "th") await useThai(page);
    await collapseSidebar(page);
    const skillsRail = page.locator('[data-rail="skills"]');
    const tip = skillsRail.locator("[data-tip]");
    // 1-2. Hover the rail item, then travel onto the tooltip through the bridge: it is engaged and takes the pointer.
    await skillsRail.hover();
    await expect(tip).toBeVisible();
    await tip.locator("[data-tip-bridge]").hover();
    await tip.hover();
    await expect(tip).toHaveClass(/pointer-events-auto/);
    // 3. Click Skills (from on the tooltip): the screen opens and the tooltip puts itself away.
    await tip.click();
    await expect(page.getByRole("heading", { level: 1, name: lang === "en" ? "Skills" : "สกิล" })).toBeVisible();
    await expect(tip).toBeHidden();
    // 4-5. On to Settings and its tabs: each click must land, nothing in the way.
    await page.locator('[data-rail="settings"]').click();
    const ai = page.getByRole("tab", { name: lang === "en" ? "AI services" : "บริการ AI" });
    const instructions = page.getByRole("tab", { name: lang === "en" ? "Instructions" : "คำสั่งประจำ" });
    await instructions.click({ timeout: 3000 });
    await expect(instructions).toHaveAttribute("aria-selected", "true");
    await ai.click({ timeout: 3000 });
    await expect(ai).toHaveAttribute("aria-selected", "true");
    // The pointer is still counted over the rail item's tooltip area only if it never left: leaving and entering brings it back.
    await skillsRail.hover();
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
    const search = page.locator('[data-rail="search"]');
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

for (const size of [{ width: 1280, height: 800 }, { width: 960, height: 640 }]) {
  test(`keyboard shortcuts: modal, focus return and axe in EN and TH at ${size.width}`, async ({ page }) => {
    await page.setViewportSize(size);
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    const search = page.locator('[data-rail="search"]');
    await expect(search).toBeEnabled();
    await search.focus();
    const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await page.keyboard.press("ControlOrMeta+/");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
    await expectAxeClean(page, `shortcuts English ${size.width}`);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(search).toBeFocused();

    await page.locator('[data-task-action="new"]').click();
    const composer = page.getByRole("textbox", { name: "Message to chela" });
    await expect(composer).toBeFocused();
    await page.keyboard.press("Shift+?");
    await expect(composer).toHaveValue("?");
    await expect(dialog).toBeHidden();
    await search.focus();
    await page.keyboard.press("Shift+?");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("ControlOrMeta+/");
    await expect(dialog).toBeHidden();
    await expect(search).toBeFocused();

    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.getByRole("combobox")).toBeFocused();
    await page.keyboard.type("thai");
    await page.keyboard.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("lang", "th");
    await page.keyboard.press("ControlOrMeta+/");
    const thai = page.getByRole("dialog", { name: "แป้นพิมพ์ลัด" });
    await expect(thai).toBeVisible();
    await expect(thai.getByRole("button", { name: "ปิด" })).toBeFocused();
    await expectAxeClean(page, `shortcuts Thai ${size.width}`);
    await page.keyboard.press("Escape");
    await expect(thai).toBeHidden();
  });
}

for (const size of [{ width: 1280, height: 800 }, { width: 960, height: 640 }]) {
  test(`palette actions: Settings, theme and New task shortcuts in EN and TH at ${size.width}`, async ({ page }) => {
    await page.setViewportSize(size);
    const bridge = await installFakeBridge(page, { savedPreferences: true });
    await page.goto(MANAGED_ROUTE);
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-theme", "system"); // nothing saved follows the OS
    const search = page.locator('[data-rail="search"]');
    const settings = (name: string) => page.getByRole("heading", { level: 1, name });

    await page.keyboard.press("ControlOrMeta+,");
    await expect(settings("Settings")).toBeFocused();
    await page.getByRole("tab", { name: "Language & display" }).click();
    await search.click();
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const query = palette.getByRole("combobox");
    await query.fill("theme");
    await expect(palette.getByRole("option")).toHaveCount(3);
    await expect(palette.getByRole("option", { name: "Theme: System Current" })).toBeVisible();
    await expectAxeClean(page, `theme actions English ${size.width}`);
    await query.fill("theme light");
    await query.press("Enter");
    await expect(palette).toBeHidden();
    await expect(html).toHaveAttribute("data-theme", "light");
    await expect(page.getByRole("radio", { name: "Light" })).toBeChecked();
    await expect(search).toBeFocused();
    await expect.poll(() => bridge.managed.some((frame) => frame.type === "preferences" && frame.theme === "light")).toBe(true);

    await page.keyboard.press("ControlOrMeta+n");
    await expect(settings("What can I help with today?")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message to chela" })).toBeFocused();
    await page.keyboard.press("ControlOrMeta+,");
    await expect(settings("Settings")).toBeFocused();
    await expect(page.getByRole("tab", { name: "Language & display" })).toHaveAttribute("aria-selected", "true");

    await search.click();
    await query.fill("thai");
    await query.press("Enter");
    await expect(html).toHaveAttribute("lang", "th");
    await search.click();
    const thaiPalette = page.getByRole("dialog", { name: "ค้นหาคำสั่ง" });
    const thaiQuery = thaiPalette.getByRole("combobox");
    await thaiQuery.fill("ธีม");
    await expect(thaiPalette.getByRole("option")).toHaveCount(3);
    await expect(thaiPalette.getByRole("option", { name: "ธีม: สว่าง ใช้อยู่" })).toBeVisible();
    await expectAxeClean(page, `theme actions Thai ${size.width}`);
    await thaiQuery.fill("ธีม มืด");
    await thaiQuery.press("Enter");
    await expect(html).toHaveAttribute("data-theme", "dark");

    await search.click();
    await thaiQuery.fill("แป้นพิมพ์ลัด");
    await thaiQuery.press("Enter");
    await expect(thaiPalette).toBeHidden();
    const help = page.getByRole("dialog", { name: "แป้นพิมพ์ลัด" });
    await expect(help.getByRole("button", { name: "ปิด" })).toBeFocused();
    await expectAxeClean(page, `shortcuts from palette Thai ${size.width}`);
    await page.keyboard.press("Escape");
    await expect(help).toBeHidden();
    await expect(search).toBeFocused();
    await page.keyboard.press("ControlOrMeta+n");
    await expect(settings("วันนี้ให้ช่วยอะไรดี?")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+,");
    await expect(settings("ตั้งค่า")).toBeFocused();
  });
}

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

test("Changed files lists names as text (SHOW_PATHS on), from a changed_files frame", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  const section = page.getByRole("region", { name: "Changed files" });
  // The fixture frame: 2 listed files + 12 more. Names are text in <bdi dir="ltr"> (v6 plan Q2 = A).
  await expect(section.getByText("14 files changed in this task")).toBeVisible();
  await expect(section.locator('bdi[dir="ltr"]', { hasText: "report.docx" })).toBeVisible();
  await expect(section.getByText("…and 12 more")).toBeVisible();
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

test("Skills and Connectors screens and the Instructions tab are read-only and axe-clean", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  for (const [rail, name] of [["skills", "Skills"], ["connectors", "Connectors"]] as const) {
    await page.locator(`[data-rail="${rail}"]`).click();
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
    await expect(page.locator('[role="switch"], textarea:visible')).toHaveCount(0);
    await expectAxeClean(page, `${name} screen`);
  }
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  await expect(page.getByRole("tabpanel", { name: "Instructions" })).toBeVisible();
  await expect(page.locator('[role="switch"], textarea:visible')).toHaveCount(0);
  await expectAxeClean(page, "Instructions tab");
});

test("reads launch appearance before stripping the fragment and connects to management", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(`${MANAGED_ROUTE}&th=light&ts=l`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).toHaveAttribute("data-text-size", "l");
  await expect(page).toHaveURL(/\/\?tasks=1$/);
  await expect(page.getByText("Task controls connected")).toBeAttached();
});

for (const [lang, connected, settings, display, language] of [
  ["ja", "タスクを操作できます", "設定", "言語と表示", "言語"],
  ["zh-Hans", "已连接，可以管理任务", "设置", "语言和显示", "语言"],
] as const) test(`switches to ${lang} and restores it from the host on relaunch`, async ({ page }) => {
  const bridge = await installFakeBridge(page, { savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await expect(page.getByText("Task controls connected")).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  const endonym = lang === "ja" ? "日本語" : "简体中文";
  await page.getByText(endonym, { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", lang);
  await expect(page.getByRole("radiogroup", { name: language })).toBeVisible();
  await expect(page.getByRole("radio", { name: endonym })).toBeChecked();
  await expect.poll(() => bridge.managed.find((command) => command.type === "preferences")).toMatchObject({ language: lang });
  await page.evaluate(() => localStorage.removeItem("lang"));
  await page.goto("about:blank");
  await page.goto(MANAGED_ROUTE);
  await expect(page.getByText(connected)).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", lang);
  await page.getByRole("button", { name: settings, exact: true }).click();
  await page.getByRole("tab", { name: display }).click();
  await expect(page.getByRole("radio", { name: lang === "ja" ? "日本語" : "简体中文" })).toBeChecked();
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
    // The cache follows the host's accepted save: wait until the page itself says it handled the result (data-pref-settled
    // is bumped by the provider's outcome effect), so a null cache is a finished answer and not "too early".
    await expect.poll(() => bridge.preferenceResults).toEqual(["accepted"]);
    await expect(page.locator("html")).toHaveAttribute("data-pref-settled", "1");
    await expect.poll(() => page.evaluate(() => localStorage.getItem("lang"))).toBe(lang === "th" ? "th" : null);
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

/**
 * Non-text contrast (3:1) measured in the real page. `edge` is the colour whose contrast is wanted: an element's border, or
 * the bottom bar (2px bottom border) of the selected tab. It is compared with the element's own fill ("own") or with everything behind the element,
 * the translucent surfaces above the page composited in order ("behind"). The outer edge of a bordered control is judged
 * against "behind" (a tinted warning box, for example), not only against its own fill.
 */
async function edgeContrast(locator: import("@playwright/test").Locator, edge: "border" | "bar", against: "own" | "behind"): Promise<number> {
  return locator.evaluate((el, [edgeKind, mode]) => {
    const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
    const lin = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
    const lum = (c: number[]) => 0.2126 * lin(c[0]!) + 0.7152 * lin(c[1]!) + 0.0722 * lin(c[2]!);
    const over = (top: number[], under: number[]) => { const a = top[3] ?? 1; return [0, 1, 2].map((i) => top[i]! * a + under[i]! * (1 - a)); };
    // Layers from the page down to `start`, composited bottom-up.
    const flatten = (start: Element | null) => {
      const layers: number[][] = [];
      for (let node = start; node; node = node.parentElement) {
        const c = parse(getComputedStyle(node).backgroundColor);
        if (c.length >= 3 && (c[3] ?? 1) > 0) layers.push(c);
        if (c.length >= 3 && (c[3] ?? 1) === 1) break;
      }
      return layers.reverse().reduce((under, top) => over(top, under), [12, 12, 12]);
    };
    const style = getComputedStyle(el);
    const base = mode === "own" ? flatten(el) : flatten(el.parentElement);
    const colour = parse(edgeKind === "border" ? style.borderTopColor : style.borderBottomColor);
    if (colour.length < 3) throw new Error(`no ${edgeKind} colour on ${el.tagName}`);
    const [hi, lo] = [lum(over(colour, base)), lum(base)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  }, [edge, against] as const);
}
const borderContrast = (locator: import("@playwright/test").Locator) => edgeContrast(locator, "border", "own");

/** Home's open-tasks list and the no-service note (v6 5d): axe, the layout at both sizes, and the real clicks, in both languages. */
const LONG_FOLDER = "~/Documents/" + "โฟลเดอร์งานบัญชีที่ชื่อยาวมาก".repeat(6) + "-and-a-very-long-english-name-".repeat(3);
for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    test(`Home open-tasks list: axe-clean, a title over one line of details, no horizontal scroll, search and Open work (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await installFakeBridge(page, { models: [{ id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }] });
      await page.goto(MANAGED_ROUTE);
      await startTaskWithKeyboard(page);
      if (lang === "th") await useThai(page);
      // A folder name too long for the row: cut with an ellipsis, never wrapped, never scrolled.
      bridge.push({ type: "task_info", folder: LONG_FOLDER, sandbox: "workspace-write", model: "chatgpt-codex/gpt-6.2", provider: "chatgpt", skills: 3, connectors: 0 });
      // The selected task tab's cue (its 2px accent bottom border) against the tab's own fill. Measured while the task page is on.
      const tab = page.getByRole("tab", { name: lang === "en" ? /^Task 1/ : /^งาน 1/ });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      // Polled: the tab's fill fades in (a transition), so the first reading can be a half-way colour.
      await expect.poll(() => edgeContrast(tab, "bar", "own"), { message: "selected tab cue contrast" }).toBeGreaterThanOrEqual(3);
      await page.locator('[data-rail="home"]').click();
      const list = page.locator("[data-home-tasks]");
      await expect(list).toBeVisible();
      const row = list.locator("[data-open-task]");
      await expect(row).toHaveCount(1);
      await expect(row).toContainText(lang === "en" ? "Task 1" : "งาน 1");
      await expect(row).toContainText(lang === "en" ? "Open" : "เปิด");
      await expect(page.locator("[data-home-noservice]")).toHaveCount(0);
      await expect(row.locator("[data-open-title]")).toHaveText("Plan my folder");
      const cell = row.locator("span[title]");
      await expect(cell).toHaveAttribute("title", /ยาวมาก/);
      const box = await cell.boundingBox();
      expect(box!.height, "the details stay on one line").toBeLessThan(26);
      expect(await cell.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("pre");
      expect(await cell.locator("bdi").evaluate((el) => el.scrollWidth > el.clientWidth), "the long name is cut").toBe(true);
      await expectNoHorizontalScroll(page, `home list ${lang} ${width}x${height}`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      await expectAxeClean(page, `home list ${lang} ${width}x${height}`);
      // Search: no match, then back.
      const field = page.getByRole("textbox", { name: lang === "en" ? "Search open tasks" : "ค้นหางานที่เปิดอยู่" });
      expect(await borderContrast(field), "search border contrast").toBeGreaterThanOrEqual(3);
      await field.fill("zzzz");
      await expect(row).toHaveCount(0);
      await expect(page.locator("[data-home-tasks-none]")).toBeVisible();
      await expectAxeClean(page, `home list no match ${lang} ${width}x${height}`);
      await field.fill("");
      await expect(row).toHaveCount(1);
      // Open: the chip's row opens the task tab by keyboard.
      await row.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("tab", { name: lang === "en" ? /^Task 1/ : /^งาน 1/ })).toHaveAttribute("aria-selected", "true");
      await expect(page.locator("[data-home-tasks]")).toHaveCount(0);
    });

    test(`Home no-service note: shown when the bridge offers no model, axe-clean, inline sign-in help with Copy buttons (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await installFakeBridge(page);
      await page.goto(MANAGED_ROUTE);
      if (lang === "th") await useThai(page);
      await page.locator('[data-rail="home"]').click();
      const note = page.locator("[data-home-noservice]");
      await expect(note).toBeVisible();
      await expect(page.locator("[data-home-tasks-empty]")).toBeVisible();
      await expectNoHorizontalScroll(page, `no-service ${lang} ${width}x${height}`);
      await expectAxeClean(page, `no-service ${lang} ${width}x${height}`);
      await expect(note.getByRole("button", { name: lang === "en" ? "Copy" : "คัดลอก" })).toHaveCount(2);
      await expect(note).toContainText("chela login codex");
      await expect(note).toContainText("chela login grok");
      // Copy is a labelled secondary button: the label identifies it (#375 PR4a), 4.5:1 on its own fill, and it is 32px tall.
      for (const button of await note.getByRole("button").all()) {
        const label = await button.evaluate((el) => {
          const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
          const lin = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
          const lum = (c: number[]) => 0.2126 * lin(c[0]!) + 0.7152 * lin(c[1]!) + 0.0722 * lin(c[2]!);
          const style = getComputedStyle(el);
          const [hi, lo] = [lum(parse(style.color)), lum(parse(style.backgroundColor))].sort((a, b) => b - a);
          return (hi! + 0.05) / (lo! + 0.05);
        });
        expect(label, "Copy label vs its own fill").toBeGreaterThanOrEqual(4.5);
        await expect(button).toHaveCSS("height", "32px");
      }
    });
  }
}

for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    test(`Changes screen: Files, Folders and the task filter are axe-clean; the list scrolls inside its own area (${lang} ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const bridge = await installFakeBridge(page);
      await page.goto(MANAGED_ROUTE);
      await startTaskWithKeyboard(page);
      // The fixture frame has arrived: the task socket is open, so a pushed frame is not lost.
      await expect(page.getByText("14 files changed in this task")).toBeVisible();
      const files = Array.from({ length: 60 }, (_, i) => `docs/part-${Math.floor(i / 20)}/report-${i}.md`);
      bridge.push({ type: "changed_files", files, more: 3, outside: 1, unshown: 2, unlisted: true });
      if (lang === "th") await useThai(page);
      const step = `changes ${lang} ${width}x${height}`;
      await page.locator('[data-rail="changes"]').click();
      await expect(page.getByRole("heading", { level: 1, name: lang === "en" ? "Changes" : "การเปลี่ยนแปลง" })).toBeVisible();
      await expect(page.getByRole("status").filter({ hasText: lang === "en" ? "63 files changed" : "63 ไฟล์" })).toBeVisible();
      await expectAxeClean(page, `${step} files`);
      await expectLabelInName(page, `${step} files`);
      await expectNoHorizontalScroll(page, `${step} files`);
      // The window never scrolls; the list does.
      const list = page.getByRole("region", { name: lang === "en" ? "Changed files by task" : "ไฟล์ที่เปลี่ยนแยกตามงาน" });
      const { inner, outer } = await list.evaluate((el) => ({ inner: el.scrollHeight > el.clientHeight, outer: document.documentElement.scrollHeight > window.innerHeight }));
      expect(inner, "list overflows its own area").toBe(true);
      expect(outer, "page scrolls").toBe(false);
      await list.focus();
      await page.keyboard.press("PageDown");
      await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      // Folders view, then the filter, by keyboard.
      await page.getByRole("button", { name: lang === "en" ? "Folders" : "โฟลเดอร์" }).click();
      await expect(page.getByRole("button", { name: lang === "en" ? "Folders" : "โฟลเดอร์" })).toHaveAttribute("aria-pressed", "true");
      await expectAxeClean(page, `${step} folders`);
      await expectNoHorizontalScroll(page, `${step} folders`);
      const select = page.getByRole("combobox", { name: lang === "en" ? "Task" : "งาน" });
      await select.focus();
      await select.selectOption({ index: 1 });
      await expectAxeClean(page, `${step} filtered`);
      // The tooltip is drawn over whatever is below its button, and axe cannot judge text under an overlay. So measure it
      // with only a short left-aligned line below (no rows, no cards): the tooltip itself sits at the right.
      bridge.push({ type: "changed_files", files: [], more: 5, outside: 0, unshown: 0, unlisted: false });
      await expect(list.getByText(lang === "en" ? "…and 5 more" : "…และอีก 5 ไฟล์")).toBeVisible();
      // The sidebar goes to its rail first: the page keeps the width it had before the sidebar (the tooltip's place is part of what is measured).
      if (page.viewportSize()!.width <= 960) await collapseSidebar(page);
      // The disabled Undo keeps its reason on hover (axe clean with the tooltip shown).
      const undo = page.getByRole("button", { name: lang === "en" ? "Undo all from this task" : "ย้อนกลับทั้งงานนี้" });
      await undo.hover();
      await expect(undo.locator("[data-tip]")).toBeVisible();
      await expectAxeClean(page, `${step} undo tooltip`);
      await expectLabelInName(page, `${step} undo tooltip`);
    });
  }
}

for (const lang of ["en", "th"] as const) {
  test(`Changes (${lang} 960x640): long and odd names never scroll the page sideways; the filter border has 3:1; keyboard paths work`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    const bridge = await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTaskWithKeyboard(page);
    await expect(page.getByText("14 files changed in this task")).toBeVisible();
    const long = `${"very-long-file-name-".repeat(14)}.md`;
    bridge.push({ type: "changed_files", files: [long, "a\\b.txt", "a/b.txt", `deep/${"d".repeat(120)}/x.md`], more: 0, outside: 0, unshown: 0, unlisted: false });
    // Task pane (right of the chat) first: no sideways scroll on the pane or the page.
    const pane = page.getByRole("complementary", { name: "Task details" });
    await expect(pane.locator("li", { hasText: "very-long-file-name-" }).first()).toBeVisible();
    const paneOverflow = await pane.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(paneOverflow, "task pane scrolls sideways").toBeLessThanOrEqual(0);
    await expectNoHorizontalScroll(page, "task view long name");
    if (lang === "th") await useThai(page);
    await page.locator('[data-rail="changes"]').click();
    await expectNoHorizontalScroll(page, "changes long name");
    const list = page.getByRole("region", { name: lang === "en" ? "Changed files by task" : "ไฟล์ที่เปลี่ยนแยกตามงาน" });
    expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth), "list scrolls sideways").toBeLessThanOrEqual(0);
    // Two distinct names stay distinct: the backslash one is a top-level file, not a / b.txt.
    await expect(list.getByRole("listitem")).toHaveCount(4);
    await expect(list.getByRole("listitem").filter({ hasText: "a\\b.txt" })).toContainText(lang === "en" ? "Top of the work folder" : "โฟลเดอร์งานโดยตรง");
    await expectAxeClean(page, `changes long names ${lang}`);
    // 1.4.11: the filter's border against its background.
    const select = page.getByRole("combobox", { name: lang === "en" ? "Task" : "งาน" });
    expect(await borderContrast(select)).toBeGreaterThanOrEqual(3);
    // Segmented control by keyboard.
    const files = page.getByRole("button", { name: lang === "en" ? "Files" : "ไฟล์", exact: true });
    const folders = page.getByRole("button", { name: lang === "en" ? "Folders" : "โฟลเดอร์", exact: true });
    await files.focus();
    await page.keyboard.press("ArrowRight");
    await expect(folders).toBeFocused();
    await expect(folders).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Home");
    await expect(files).toHaveAttribute("aria-pressed", "true");
    await expectNoHorizontalScroll(page, "folders long name");
    // Filter by keyboard: Tab to it from the view control, ArrowDown picks the task.
    await select.focus();
    // English: type-ahead on the focused select reaches "Task 1" with no pointer. Thai: Chromium's type-ahead takes no
    // synthesized Thai key, so the option is set directly (the select is a native control; its keyboard handling is the browser's).
    if (lang === "en") await page.keyboard.type("T");
    else await select.selectOption({ index: 1 });
    await expect(select).not.toHaveValue("all");
    // Disabled Undo: reachable by Tab, Enter does nothing, Escape puts its reason away.
    const undo = page.getByRole("button", { name: lang === "en" ? "Undo all from this task" : "ย้อนกลับทั้งงานนี้" });
    await undo.focus();
    await expect(undo).toHaveAttribute("aria-disabled", "true");
    await expect(undo.locator("[data-tip]")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(undo).toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(undo.locator("[data-tip]")).toBeHidden();
  });
}

for (const lang of ["en", "th"] as const) {
  test(`Changes (${lang} 960x640): a 240-character folder and a long file name never scroll the list sideways in Files or Folders; filter, then Undo, in tab order`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    const bridge = await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTaskWithKeyboard(page);
    await expect(page.getByText("14 files changed in this task")).toBeVisible();
    const folder = `/home/${"folder-".repeat(34)}`;
    bridge.push({ type: "task_info", folder, sandbox: "workspace-write", model: null, provider: "chatgpt", skills: null, connectors: null });
    bridge.push({ type: "changed_files", files: [`${"very-long-file-name-".repeat(14)}.md`, `deep/${"d".repeat(200)}/x.md`, "a b"], more: 0, outside: 0, unshown: 4, unlisted: false });
    if (lang === "th") await useThai(page);
    await page.locator('[data-rail="changes"]').click();
    const list = page.getByRole("region", { name: lang === "en" ? "Changed files by task" : "ไฟล์ที่เปลี่ยนแยกตามงาน" });
    // The long folder really reached the header (else this test would prove nothing).
    await expect(list.getByRole("heading", { level: 2 })).toHaveAttribute("title", /folder-folder-folder/);
    for (const view of [lang === "en" ? "Files" : "ไฟล์", lang === "en" ? "Folders" : "โฟลเดอร์"]) {
      await page.getByRole("button", { name: view, exact: true }).click();
      expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth), `list sideways in ${view}`).toBeLessThanOrEqual(0);
      await expectNoHorizontalScroll(page, `long folder ${view}`);
      expect(await page.getByRole("main").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      await expectAxeClean(page, `long folder ${view} ${lang}`);
    }
    // A single inner space is kept as sent; the 4 names the bridge refused are only counted.
    await page.getByRole("button", { name: lang === "en" ? "Files" : "ไฟล์", exact: true }).click();
    const texts = await list.locator("li bdi").allTextContents();
    expect(texts).toContain("a b");
    await expect(list.getByText(lang === "en" ? "4 file names can't be shown safely" : "มีชื่อไฟล์ 4 รายการที่แสดงอย่างปลอดภัยไม่ได้")).toBeVisible();
    // Tab order: filter, then the scrollable list (its own stop, so the keyboard can scroll it), then the first group's disabled Undo.
    await page.getByRole("combobox", { name: lang === "en" ? "Task" : "งาน" }).focus();
    await page.keyboard.press("Tab");
    await expect(list).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: lang === "en" ? "Undo all from this task" : "ย้อนกลับทั้งงานนี้" })).toBeFocused();
  });
}

for (const [lang, scheme] of [["en", "light"], ["en", "dark"], ["th", "light"], ["th", "dark"]] as const) {
  test(`Changes (${lang}, ${scheme}): the selected Files/Folders segment is a cyan pill with a 3:1 ring edge against the track, even when focus has left it`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 960, height: 640 });
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTaskWithKeyboard(page);
    if (lang === "th") await useThai(page);
    await page.locator('[data-rail="changes"]').click();
    const files = page.getByRole("button", { name: lang === "en" ? "Files" : "ไฟล์", exact: true });
    const folders = page.getByRole("button", { name: lang === "en" ? "Folders" : "โฟลเดอร์", exact: true });
    await folders.click();
    // Focus leaves the control entirely: only the persistent marker is left to show the selection.
    await page.getByRole("combobox", { name: lang === "en" ? "Task" : "งาน" }).focus();
    const ratio = (el: HTMLElement) => {
      // Computed colours may come back as rgb(...) or as color(srgb r g b) with 0-1 channels.
      const lum = (c: number[]) => { const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!); };
      const cr = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const rgba = (c: string) => { const n = (c.match(/[\d.]+/g) ?? []).map(Number); const srgb = c.startsWith("color(srgb"); return { c: n.slice(0, 3).map((v) => (srgb ? v * 255 : v)), a: n.length > 3 ? n[3]! : 1 }; };
      // Composite translucent backgrounds over their ancestors, as the eye (and axe) sees them.
      const solid = (node: Element | null): number[] => {
        if (!node) return [255, 255, 255];
        const { c, a } = rgba(getComputedStyle(node).backgroundColor);
        if (a >= 1) return c;
        const under = solid(node.parentElement);
        return c.map((v, i) => v * a + under[i]! * (1 - a));
      };
      const fill = solid(el);
      const track = solid(el.parentElement);
      // The cyan fill alone is 1.8:1 on a light track (#375), so the pill carries a 1px inset ring edge (shadow-pill-edge).
      // Tailwind lists transparent placeholder shadows first: take the visible 1px inset one and composite it over the fill.
      const parts = getComputedStyle(el).boxShadow.split(/,(?![^(]*\))/).map((p) => p.trim());
      const edgePart = parts.find((p) => /\binset\b/.test(p) && /\b1px\b/.test(p) && rgba(p.match(/rgba?\([^)]+\)|color\(srgb[^)]+\)/)![0]).a > 0);
      let pill = cr(fill, track);
      if (edgePart) {
        const edge = rgba(edgePart.match(/rgba?\([^)]+\)|color\(srgb[^)]+\)/)![0]);
        pill = cr(edge.c.map((v, i) => v * edge.a + fill[i]! * (1 - edge.a)), track);
      }
      return { pill, hasEdge: Boolean(edgePart), text: cr(rgba(getComputedStyle(el).color).c, fill) };
    };
    const on = await folders.evaluate(ratio);
    // The selected pill (cyan fill + ring edge) is the cue: its edge is 3:1 against the track, and its label is readable on it.
    expect(on.hasEdge, "the pill has its 1px ring edge").toBe(true);
    expect(on.pill).toBeGreaterThanOrEqual(3);
    expect(on.text).toBeGreaterThanOrEqual(4.5);
    expect((await files.evaluate(ratio)).pill, "unselected has no pill").toBeLessThan(1.2);
    await expectAxeClean(page, `segment marker ${lang} ${scheme}`);
  });
}

for (const lang of ["en", "th"] as const) {
  test(`Changes preview pane (${lang}): pick by keyboard, plain text with visible hidden characters, refusals, loading, and a file that leaves the list (axe-clean)`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    const bridge = await installFakeBridge(page);
    bridge.previews.set("wide.txt", `${"x".repeat(400)}\n<img src=x onerror=alert(1)> <a href="https://example.com">link</a>\n\u202Eevil\u200B\u0007\n`);
    bridge.previews.set("big.log", { refused: "too_large" });
    await page.goto(MANAGED_ROUTE);
    await startTaskWithKeyboard(page);
    await expect(page.getByText("14 files changed in this task")).toBeVisible();
    bridge.push({ type: "changed_files", files: ["notes/todo.md", ".env", "wide.txt", "big.log", "gone.txt"], more: 0, outside: 0, unshown: 0, unlisted: false });
    if (lang === "th") await useThai(page);
    const words = lang === "en"
      ? { preview: "Preview", pick: "Select a file to preview it.", loading: "Loading the preview…", note: "Showing the file as it is now.", secret: "Hidden for safety. This file may contain passwords or keys.", large: "This file is over 64 KB, too large to preview.", unlisted: "This file is no longer in the list." }
      : { preview: "ตัวอย่าง", pick: "เลือกไฟล์เพื่อดูตัวอย่าง", loading: "กำลังโหลดตัวอย่าง…", note: "แสดงไฟล์ตามที่เป็นอยู่ตอนนี้", secret: "ซ่อนไว้เพื่อความปลอดภัย ไฟล์นี้อาจมีรหัสผ่านหรือคีย์", large: "ไฟล์นี้ใหญ่เกิน 64 KB จึงแสดงตัวอย่างไม่ได้", unlisted: "ไฟล์นี้ไม่อยู่ในรายการแล้ว" };
    await page.locator('[data-rail="changes"]').click();
    const pane = page.getByRole("complementary", { name: words.preview });
    await expect(pane.getByText(words.pick)).toBeVisible();
    await expectAxeClean(page, `preview ${lang} pick`);
    const row = (name: string) => page.getByRole("button", { name: new RegExp(`^${name}`) });
    // Hold the answer so the loading state is on screen, then release it. Keyboard: Enter on a focused row.
    bridge.holdPreviews = true;
    await row("todo\\.md").focus();
    await page.keyboard.press("Enter");
    await expect(pane.getByText(words.loading)).toBeVisible();
    await expect(row("todo\\.md")).toHaveAttribute("aria-current", "true");
    await expectAxeClean(page, `preview ${lang} loading`);
    bridge.releasePreviews();
    await expect(pane.locator("pre")).toHaveText("# Todo\n- one\n");
    await expect(pane.getByText(words.note)).toBeVisible();
    expect(bridge.sent.filter((c) => c.type === "preview")).toEqual([{ type: "preview", id: expect.stringMatching(/^[A-Za-z0-9_-]{1,32}$/), path: "notes/todo.md" }]);
    await expectAxeClean(page, `preview ${lang} text`);
    // Text only, hidden characters visible, a long line wrapped inside the pane, no markup or link made. Space activates too.
    await row("wide\\.txt").focus();
    await page.keyboard.press("Space");
    await expect(pane.locator("pre")).toContainText("⟨U+202E⟩evil⟨U+200B⟩⟨U+0007⟩");
    const inert = await pane.locator("pre").evaluate((pre) => ({
      markup: pre.querySelectorAll("img, a, script").length,
      raw: ["\u202E", "\u200B", "\u0007"].some((char) => (pre.textContent ?? "").includes(char)),
      wraps: pre.scrollWidth <= pre.clientWidth + 1,
    }));
    expect(inert).toEqual({ markup: 0, raw: false, wraps: true });
    await expectNoHorizontalScroll(page, `preview ${lang} wide`);
    await expectAxeClean(page, `preview ${lang} wide`);
    // Refusals say a fixed reason and show no text.
    await row("\\.env").click();
    await expect(pane.getByText(words.secret)).toBeVisible();
    await expect(pane.locator("pre")).toHaveCount(0);
    await expectAxeClean(page, `preview ${lang} secret`);
    await row("big\\.log").click();
    await expect(pane.getByText(words.large)).toBeVisible();
    await row("gone\\.txt").click();
    await expect(pane.getByText(words.unlisted)).toBeVisible();
    // A pick whose name leaves the list drops the preview.
    await row("big\\.log").click();
    await expect(pane.getByText(words.large)).toBeVisible();
    bridge.push({ type: "changed_files", files: ["notes/todo.md"], more: 0, outside: 0, unshown: 0, unlisted: false });
    await expect(pane.getByText(words.pick)).toBeVisible();
    await expectAxeClean(page, `preview ${lang} dropped`);
  });
}

test("a listed file still opens after chela has stopped, and the chat stays closed (#268)", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTaskWithKeyboard(page);
  await expect(page.getByText("14 files changed in this task")).toBeVisible();
  bridge.push({ type: "changed_files", files: ["notes/todo.md"], more: 0, outside: 0, unshown: 0, unlisted: false });
  bridge.push({ type: "agent_stopped", reason: "chela_ended" });
  await expect(page.getByRole("alert").filter({ hasText: "chela stopped." })).toBeVisible();
  await page.locator('[data-rail="changes"]').click();
  const pane = page.getByRole("complementary", { name: "Preview" });
  await page.getByRole("button", { name: /^todo\.md/ }).click();
  await expect(pane.locator("pre")).toHaveText("# Todo\n- one\n");
  expect(bridge.sent.filter((c) => c.type === "preview")).toHaveLength(1);
  await expectAxeClean(page, "preview after stop");
});

test("#277: with the toggle on, the desktop alone decides whether a turn end is a background one", async ({ page }) => {
  // The desktop IPC stub records every invoke and answers like Rust: it declines while `__foreground` is true. The page's
  // own `document.hasFocus()` stays true throughout (it does after Cmd+H), so only the desktop's answer can differ.
  await page.addInitScript(() => {
    const w = window as unknown as { __invokes: [string, unknown][]; __settled: string[]; __foreground: boolean; __TAURI_INTERNALS__: unknown };
    w.__invokes = [];
    w.__settled = [];
    w.__foreground = true;
    w.__TAURI_INTERNALS__ = {
      invoke: (cmd: string, args?: unknown) => {
        w.__invokes.push([cmd, args]);
        if (cmd !== "notify_attention") return Promise.resolve(null);
        const answer = w.__foreground ? "declined" : "shown";
        w.__settled.push(answer);
        return w.__foreground ? Promise.reject("notify_not_shown") : Promise.resolve(w.__invokes.length);
      },
    };
    document.hasFocus = () => true;
  });
  const bridge = await installFakeBridge(page, { savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  const toggle = page.getByRole("switch", { name: "Notifications in the background" });
  await toggle.check({ force: true });
  await expect.poll(() => bridge.managed.some((c) => c.type === "preferences" && (c as { notifications?: unknown }).notifications === true)).toBe(true);
  await startTaskWithKeyboard(page);
  await expect(page.getByRole("tab", { name: /^Task 1.*Done/ })).toBeVisible();
  const notified = () => page.evaluate(() => (window as unknown as { __invokes: [string, unknown][] }).__invokes.filter(([cmd]) => cmd === "notify_attention"));
  const settled = () => page.evaluate(() => (window as unknown as { __settled: string[] }).__settled);
  // The first reply ended in the foreground: the page asked and the desktop declined.
  await expect.poll(settled).toEqual(["declined"]);
  // The window is hidden (desktop side only; hasFocus() is still true): the next reply of the same kind is shown.
  await page.evaluate(() => { (window as unknown as { __foreground: boolean }).__foreground = false; });
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "turn_ended", stop_reason: "done" });
  await expect.poll(settled).toEqual(["declined", "shown"]);
  expect(await notified()).toEqual([
    ["notify_attention", { kind: "reply", number: 1, lang: "en" }],
    ["notify_attention", { kind: "reply", number: 1, lang: "en" }],
  ]);
  // Back in focus: a shown kind is not asked again until the window gets focus, so another end asks for nothing more.
  await page.evaluate(() => { (window as unknown as { __foreground: boolean }).__foreground = true; });
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "text", text: "Later reply" });
  bridge.push({ type: "turn_ended", stop_reason: "done" });
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "text", text: "Last reply" });
  await expect(page.getByText("Last reply")).toBeVisible();
  expect(await notified()).toHaveLength(2);
});
