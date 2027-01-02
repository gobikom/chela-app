import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import en from "../src/i18n/en.json" with { type: "json" };
import th from "../src/i18n/th.json" with { type: "json" };
import ja from "../src/i18n/ja.json" with { type: "json" };
import zh from "../src/i18n/zh-Hans.json" with { type: "json" };
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// Messages written while chela replies: they wait above the message box, can be changed or removed, are sent one at a
// time after each reply, and stop when Stop is pressed. English and Thai, light and dark, at the window's smallest size too.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.QUEUE_SHOTS;
const EDIT = { sandbox: "workspace-write", ask: false };

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

const TEXTS = {
  en: ["Sort the receipts by month", "Then add up each month", "Put the totals in a new sheet", "List what is missing"],
  th: ["เรียงใบเสร็จตามเดือน", "แล้วรวมยอดของแต่ละเดือน", "ใส่ยอดรวมในชีตใหม่", "บอกว่ามีอะไรขาดบ้าง"],
} as const;

// The page under a question takes no focus until the question is gone, which only a real browser shows.
test("clearing all waiting messages puts the focus back in the message box", async ({ page }) => {
  const bridge = await installFakeBridge(page, { ask: { available: true, language: "en", openTask: true } });
  await page.goto(MANAGED_ROUTE);
  const composer = page.getByRole("textbox", { name: en["chat.input_label"] });
  const queue = page.locator("[data-queue]");
  bridge.holdTurn = true;
  for (const text of TEXTS.en.slice(0, 3)) {
    await composer.fill(text);
    await composer.press("Enter");
    await expect(composer).toHaveValue("");
  }
  await expect(queue.locator("li")).toHaveCount(2);
  await page.getByRole("button", { name: en["chat.interrupt"] }).click();
  await expect.poll(() => bridge.sent.some((c) => c.type === "interrupt")).toBe(true);
  bridge.holdTurn = false;
  bridge.push({ type: "turn_ended", stop_reason: "interrupted" });
  await expect(queue).toHaveAttribute("data-queue", "paused");

  const ask = queue.getByRole("button", { name: en["queue.clear"], exact: true });
  await ask.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(ask).toBeFocused();
  await expect(queue.locator("li")).toHaveCount(2);

  await ask.press("Enter");
  await dialog.getByRole("button", { name: en["queue.clear"], exact: true }).press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(queue).toHaveCount(0);
  await expect(composer).toBeFocused();
});

for (const [lang, words] of [["en", en], ["th", th]] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`queue messages while chela replies: ${lang} ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const bridge = await installFakeBridge(page, { ask: { available: true, language: lang, openTask: true } });
      const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${lang}-${scheme}.png` }); };
      const prompts = () => bridge.sent.filter((c) => c.type === "managed_prompt").map((c) => c.text);
      const [first, second, third, fourth] = TEXTS[lang];
      await page.goto(MANAGED_ROUTE);
      const composer = page.getByRole("textbox", { name: words["chat.input_label"] });
      const queue = page.locator("[data-queue]");
      const rows = queue.locator("li");
      await expect(page.locator("[data-folder-bar]")).toContainText(words["safety.short.workspace-write"]);
      bridge.push({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: null });

      bridge.holdTurn = true;
      await composer.fill(first);
      await composer.press("Enter");
      await expect(page.getByRole("button", { name: words["chat.interrupt"] })).toBeVisible();
      for (const text of [second, third]) {
        await composer.fill(text);
        await composer.press("Enter");
        await expect(composer).toHaveValue("");
      }
      await composer.fill(fourth);
      await page.getByRole("button", { name: words["queue.add"] }).click();
      await expect(composer).toBeFocused();
      await expect(rows).toHaveCount(3);
      expect(prompts()).toEqual([first]);
      await expect(page.getByRole("button", { name: words["chat.interrupt"] })).toBeVisible();
      await expectAxeClean(page, "waiting");
      await shot("b1-waiting");

      await rows.nth(1).locator('[data-action="edit"]').press("Enter");
      const field = queue.getByRole("textbox");
      await expect(field).toBeFocused();
      await expectAxeClean(page, "editing");
      await shot("b2-editing");
      await field.press("Escape");
      await expect(rows.nth(1).locator('[data-action="edit"]')).toBeFocused();

      // A Safety level picked while messages wait takes its place in the line.
      await rows.nth(2).locator('[data-action="remove"]').press("Enter");
      await expect(rows).toHaveCount(2);
      await page.locator('[data-chip="safety"]').click();
      await page.locator('[data-level="read-only"]').press("Enter");
      await expect(queue.locator('[data-change="safety"]')).toBeVisible();
      await composer.fill(fourth);
      await composer.press("Enter");
      await expect(rows).toHaveCount(4);
      await expectAxeClean(page, "change row");
      await shot("b4-change-row");
      // The menu says when the waiting level applies: this one is stricter, so before the messages.
      await page.locator('[data-chip="safety"]').click();
      await expect(page.locator('[data-level="read-only"]')).toContainText(words["queue.before_waiting"]);
      await expect(page.getByRole("dialog", { name: words["ctx.safety_label"] })).toContainText(words["queue.safety_note"]);
      await expectAxeClean(page, "safety menu with messages waiting");
      await shot("b4-safety-menu");
      await page.keyboard.press("Escape");
      await queue.locator('[data-change="safety"] [data-action="remove"]').click();
      await expect(rows).toHaveCount(3);

      await page.getByRole("button", { name: words["chat.interrupt"] }).click();
      await expect.poll(() => bridge.sent.some((c) => c.type === "interrupt")).toBe(true);
      bridge.holdTurn = false;
      bridge.push({ type: "turn_ended", stop_reason: "interrupted" });
      await expect(queue).toHaveAttribute("data-queue", "paused");
      await expect(queue.getByRole("button", { name: words["queue.resume"] })).toBeVisible();
      expect(prompts()).toEqual([first]);
      await expectAxeClean(page, "paused");
      await shot("b3-paused");

      await queue.getByRole("button", { name: words["queue.resume"] }).press("Enter");
      await expect.poll(prompts).toEqual([first, second, third, fourth]);
      await expect(queue).toHaveCount(0);
      await expect(composer).toBeFocused();
    });
  }

  test(`a long queue leaves the message box on a 960x640 window: ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    const bridge = await installFakeBridge(page, { ask: { available: true, language: lang, openTask: true } });
    await page.goto(MANAGED_ROUTE);
    const composer = page.getByRole("textbox", { name: words["chat.input_label"] });
    await expect(page.locator("[data-folder-bar]")).toContainText(words["safety.short.workspace-write"]);
    bridge.holdTurn = true;
    await composer.fill("go");
    await composer.press("Enter");
    await expect(page.getByRole("button", { name: words["chat.interrupt"] })).toBeVisible();
    for (let i = 0; i < 20; i++) {
      await composer.fill(`${TEXTS[lang][i % 4]} ${i + 1}`);
      await composer.press("Enter");
    }
    await composer.fill("one more");
    await composer.press("Enter");
    await expect(page.getByText(words["queue.full"].replace("{{max}}", "20"))).toBeVisible();
    await expect(composer).toHaveValue("one more");
    await expect(composer).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: words["chat.interrupt"] })).toBeInViewport({ ratio: 1 });
    await expect(page.locator("[data-queue] li").first()).toBeInViewport();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/long-960x640-${lang}.png` });
    await expectAxeClean(page, "long queue");
  });
}

for (const [lang, words] of [["en", en], ["th", th]] as const) {
  for (const scheme of ["light", "dark"] as const) {
    for (const [width, height] of [[1280, 800], [800, 640]] as const) {
      test(`a waiting Safety change that is refused: ${lang} ${scheme} ${width}`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
        const bridge = await installFakeBridge(page, { ask: { available: true, language: lang, openTask: true } });
        const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${lang}-${scheme}-${width}.png` }); };
        const state = (more: object) => bridge.push({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: (bridge.sent.filter((c) => typeof c.id === "number" && String(c.type).includes("safety")).at(-1)?.id as number | undefined) ?? null, ...more });
        const [first, second] = TEXTS[lang];
        await page.goto(MANAGED_ROUTE);
        const composer = page.getByRole("textbox", { name: words["chat.input_label"] });
        await expect(page.locator("[data-folder-bar]")).toContainText(words["safety.short.workspace-write"]);
        state({});
        bridge.holdTurn = true;
        await composer.fill(first);
        await composer.press("Enter");
        await expect(page.getByRole("button", { name: words["chat.interrupt"] })).toBeVisible();
        await composer.fill(second);
        await composer.press("Enter");
        await page.locator('[data-chip="safety"]').click();
        await page.locator('[data-level="read-only"]').press("Enter");
        const queue = page.locator("[data-queue]");
        await expect(queue.locator('[data-change="safety"]')).toBeVisible();
        bridge.holdTurn = false;
        bridge.push({ type: "turn_ended", stop_reason: "done" });
        await expect.poll(() => bridge.sent.some((c) => c.type === "set_safety")).toBe(true);
        const READ = { sandbox: "read-only", ask: false };
        state({ pending: READ });
        state({ failed: { level: READ, outcome: "kept" } });
        await expect(queue).toHaveAttribute("data-queue", "paused");
        await expect(queue.locator('[data-change="safety"]')).toContainText(words["queue.change_failed"]);
        await expect(composer).toBeInViewport({ ratio: 1 });
        await expectAxeClean(page, "refused");
        await shot("refused");
        await page.locator('[data-chip="safety"]').click();
        await expect(page.locator('[data-level="read-only"]')).toContainText(words["queue.change_failed"]);
        await expectAxeClean(page, "refused badge");
        await shot("refused-menu");
        expect(bridge.sent.filter((c) => c.type === "managed_prompt")).toHaveLength(1);
      });
    }
  }
}

// #568: at the smallest window every banner that can stack, a full queue and both Safety rows leave the message box and
// its buttons on the screen, and the level promised to the waiting messages in sight.
for (const [lang, words] of [["en", en], ["th", th], ["ja", ja], ["zh-Hans", zh]] as const) {
  test(`stacked banners and a full queue keep the composer on a 960x640 window: ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    const bridge = await installFakeBridge(page, { ask: { available: true, language: lang, openTask: true } });
    const state = (more: object) => bridge.push({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: (bridge.sent.filter((c) => typeof c.id === "number" && String(c.type).includes("safety")).at(-1)?.id as number | undefined) ?? null, ...more });
    await page.goto(MANAGED_ROUTE);
    const composer = page.getByRole("textbox", { name: words["chat.input_label"] });
    await expect(page.locator("[data-folder-bar]")).toContainText(words["safety.short.workspace-write"]);
    state({});
    const prompts = () => bridge.sent.filter((c) => c.type === "managed_prompt");
    // A message given back, with its card.
    bridge.holdPrompt = true;
    for (const [n, text] of TEXTS.en.slice(0, 1).entries()) {
      await composer.fill(text);
      await composer.press("Enter");
      await expect.poll(() => prompts().length).toBe(n + 1);
      bridge.push({ type: "managed_prompt_state", id: prompts()[n]!.id, state: "not_sent" });
      await expect(composer).toHaveValue("");
    }
    bridge.holdPrompt = false;
    bridge.holdTurn = true;
    await composer.fill("go");
    await composer.press("Enter");
    await expect(page.getByRole("button", { name: words["chat.interrupt"] })).toBeVisible();
    for (let i = 0; i < 17; i++) {
      await composer.fill(`message ${i + 1}`);
      await composer.press("Enter");
    }
    await page.locator('[data-chip="safety"]').click();
    await page.locator('[data-level="read-only"]').press("Enter");
    for (let i = 17; i < 20; i++) {
      await composer.fill(`message ${i + 1}`);
      await composer.press("Enter");
    }
    await page.locator('[data-chip="safety"]').click();
    await page.locator('[data-level="allow-all"]').press("Enter");
    await page.locator("[data-allow-all-confirm]").click();
    const rows = page.locator('[data-queue] [data-change="safety"]');
    await expect(rows).toHaveCount(1);
    bridge.push({ type: "error", code: "server_error" });
    await composer.fill(TEXTS[lang === "th" ? "th" : "en"].join("\n"));
    const inSight = async () => {
      await expect(composer).toBeInViewport({ ratio: 1 });
      const buttons = page.locator("[data-composer] button:visible");
      expect(await buttons.count()).toBeGreaterThan(3);
      for (const button of await buttons.all()) await expect(button).toBeInViewport({ ratio: 1 });
      await expect(rows.first()).toBeInViewport({ ratio: 1 });
    };
    await inSight();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/stacked-960x640-${lang}.png` });
    await expectAxeClean(page, "stacked banners");
    // Paused by a failed change, with its notice too.
    state({ failed: { level: { sandbox: "read-only", ask: false }, outcome: "kept" } });
    await expect(page.locator("[data-queue]")).toHaveAttribute("data-queue", "paused");
    await inSight();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/stacked-paused-960x640-${lang}.png` });
    await expectAxeClean(page, "stacked banners, paused");
    // #601: with a row open for editing as well, its buttons and the message box stay on the screen.
    await page.locator('[data-queue] [data-action="edit"]').first().click();
    for (const name of [words["queue.save"], words["queue.cancel"]]) await expect(page.locator("[data-queue] li").getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
    await expect(composer).toBeInViewport({ ratio: 1 });
    for (const button of await page.locator("[data-composer] button:visible").all()) await expect(button).toBeInViewport({ ratio: 1 });
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/stacked-editing-960x640-${lang}.png` });
    await expectAxeClean(page, "stacked banners, editing");
  });
}

// #601: the open editor is seen whole at the smallest window, and with it the line that says why nothing is sent.
for (const [lang, words] of [["en", en], ["th", th]] as const) {
  // A stricter level waits above the list, a looser one keeps its row at the bottom of it.
  for (const level of ["read-only", "allow-all"] as const) test(`editing a waiting message shows all of the editor on a 960x640 window: ${lang} ${level}`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    const bridge = await installFakeBridge(page, { ask: { available: true, language: lang, openTask: true } });
    const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-960x640-${lang}-${level}.png` }); };
    await page.goto(MANAGED_ROUTE);
    const composer = page.getByRole("textbox", { name: words["chat.input_label"] });
    const queue = page.locator("[data-queue]");
    const list = queue.locator("ol");
    await expect(page.locator("[data-folder-bar]")).toContainText(words["safety.short.workspace-write"]);
    bridge.push({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: null });
    bridge.holdTurn = true;
    await composer.fill("go");
    await composer.press("Enter");
    await expect(page.getByRole("button", { name: words["chat.interrupt"] })).toBeVisible();
    for (let i = 0; i < 6; i++) {
      await composer.fill(`${TEXTS[lang][i % 4]} ${i + 1}`);
      await composer.press("Enter");
      await expect(composer).toHaveValue("");
    }
    await page.locator('[data-chip="safety"]').click();
    await page.locator(`[data-level="${level}"]`).press("Enter");
    if (level === "allow-all") await page.locator("[data-allow-all-confirm]").click();
    await expect(queue.locator('[data-change="safety"]')).toBeVisible();
    await page.getByRole("button", { name: words["chat.interrupt"] }).click();
    await expect.poll(() => bridge.sent.some((c) => c.type === "interrupt")).toBe(true);
    bridge.holdTurn = false;
    bridge.push({ type: "turn_ended", stop_reason: "interrupted" });
    await expect(queue).toHaveAttribute("data-queue", "paused");
    bridge.push({ type: "error", code: "server_error" });
    // A draft of a few lines waits in the message box too.
    await composer.fill(TEXTS[lang].slice(0, 3).join("\n"));
    const closed = (await list.boundingBox())!.height;

    await queue.locator('[data-action="edit"]').nth(4).press("Enter");
    const field = queue.getByRole("textbox");
    await expect(field).toBeFocused();
    const hint = queue.getByText(words["queue.editing"].replace("{{number}}", "5"));
    const whole = async () => {
      for (const part of [field, hint, queue.getByRole("button", { name: words["queue.save"], exact: true }), queue.getByRole("button", { name: words["queue.cancel"], exact: true })]) {
        await expect(part).toBeInViewport({ ratio: 1 });
        const [inner, outer] = [(await part.boundingBox())!, (await list.boundingBox())!];
        expect(inner.y).toBeGreaterThanOrEqual(outer.y);
        expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height);
        // Nothing lies over it.
        await part.click({ trial: true });
      }
      await expect(composer).toBeInViewport({ ratio: 1 });
      for (const button of await page.locator("[data-composer] button:visible").all()) await expect(button).toBeInViewport({ ratio: 1 });
      expect((await page.getByRole("log").boundingBox())!.height).toBeGreaterThanOrEqual(64);
    };
    await shot("editing");
    await whole();
    await field.fill(Array.from({ length: 12 }, () => TEXTS[lang].join(" ")).join("\n"));
    await shot("editing-long");
    await whole();
    await expectAxeClean(page, "editing on a small window");
    await queue.getByRole("button", { name: words["queue.cancel"], exact: true }).click();
    await expect.poll(async () => (await list.boundingBox())!.height).toBe(closed);
  });
}

// Files go under Save and Cancel, so a message with many of them is edited the same way.
test("editing a waiting message with ten files shows Save and Cancel on a 960x640 window", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.addInitScript(() => {
    const files = Array.from({ length: 10 }, (_, i) => ({ name: `reports/invoice ${i + 1}.pdf`, nameOnly: true, size: 3000 }));
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: async (command: string) => {
        if (command !== "attach_files") throw "unavailable";
        return { files, pending: [], pictures: 0, outside: 0, unusable: 0, over: 0, existing: 0, unreadable: 0, refused: 0, discardedPastes: 0, error: null };
      },
    };
  });
  const bridge = await installFakeBridge(page, { ask: { available: true, language: "en", openTask: true } });
  await page.goto(MANAGED_ROUTE);
  const composer = page.getByRole("textbox", { name: en["chat.input_label"] });
  const queue = page.locator("[data-queue]");
  bridge.holdTurn = true;
  await composer.fill("go");
  await composer.press("Enter");
  await expect(page.getByRole("button", { name: en["chat.interrupt"] })).toBeVisible();
  await page.locator("[data-composer]").getByRole("button", { name: en["attach.add"] }).click();
  await expect(page.getByRole("list", { name: en["attach.list"] }).getByRole("listitem")).toHaveCount(10);
  await composer.fill("sum these");
  await composer.press("Enter");
  await queue.locator('[data-action="edit"]').press("Enter");
  const list = queue.locator("ol");
  for (const part of [queue.getByRole("textbox"), queue.getByText(en["queue.editing"].replace("{{number}}", "1")), queue.getByRole("button", { name: en["queue.save"], exact: true }), queue.getByRole("button", { name: en["queue.cancel"], exact: true })]) {
    await expect(part).toBeInViewport({ ratio: 1 });
    const [inner, outer] = [(await part.boundingBox())!, (await list.boundingBox())!];
    expect(inner.y).toBeGreaterThanOrEqual(outer.y);
    expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height);
  }
  await expect(composer).toBeInViewport({ ratio: 1 });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/editing-files-960x640.png` });
});

// An open editor makes the chat shorter: a question that was on the screen keeps its answers there.
const ASKS = { long: `bash: {"command":"${"mkdir -p 2026-01/photos && ".repeat(30)}"}`, short: 'bash: {"command":"ls"}' };
const TALL = Array.from({ length: 40 }, (_, i) => `- line ${i + 1}`).join("\n");

async function waitingDuringReply(page: Page, lang: "en" | "th", rows: number) {
  const words = lang === "th" ? th : en;
  await page.setViewportSize({ width: 960, height: 640 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  const bridge = await installFakeBridge(page, { ask: { available: true, language: lang, openTask: true } });
  await page.goto(MANAGED_ROUTE);
  const composer = page.getByRole("textbox", { name: words["chat.input_label"] });
  const queue = page.locator("[data-queue]");
  await expect(page.locator("[data-folder-bar]")).toContainText(words["safety.short.workspace-write"]);
  bridge.push({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: null });
  bridge.holdTurn = true;
  await composer.fill("go");
  await composer.press("Enter");
  await expect(page.getByRole("button", { name: words["chat.interrupt"] })).toBeVisible();
  for (let i = 0; i < rows; i++) {
    await composer.fill(`${TEXTS[lang][i % 4]} ${i + 1}`);
    await composer.press("Enter");
    await expect(composer).toHaveValue("");
  }
  const log = page.getByRole("log");
  const at = () => log.evaluate((el) => Math.round(el.scrollTop));
  const height = () => log.evaluate((el) => el.clientHeight);
  // Two frames: the resize is reported and the scroll it leads to is made.
  const settled = () => page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done()))); }));
  const ask = async (action: string, id = "g1") => {
    bridge.push({ type: "approval_asked", id, nonce: "n", tool: "bash", action, action_masked: false, reason: "r" });
    await expect(page.locator("[data-approval-card]")).toHaveAttribute("data-armed");
  };
  // Both answers wholly inside the chat, with nothing over them. Measured, never scrolled to.
  const answersSeen = () => page.locator("[data-approval-answers] button").evaluateAll((buttons) => {
    const view = document.querySelector('[role="log"]')!.getBoundingClientRect();
    return buttons.length >= 2 && buttons.every((button) => {
      const box = button.getBoundingClientRect();
      return box.top >= view.top && box.bottom <= view.bottom && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
  });
  const clickable = async () => {
    await expect.poll(answersSeen).toBe(true);
    const before = await at();
    for (const button of await page.locator("[data-approval-answers] button").all()) await button.click({ trial: true });
    expect(await at()).toBe(before);
  };
  // The answers never stand alone: a good part of the command is on the screen with them.
  const commandSeen = () => page.locator("[data-approval-card] [data-command-box]").evaluate((box) => {
    const [part, view] = [box.getBoundingClientRect(), document.querySelector('[role="log"]')!.getBoundingClientRect()];
    return Math.round(Math.min(part.bottom, view.bottom) - Math.max(part.top, view.top));
  });
  const toAnswers = () => page.locator("[data-approval-answers]").evaluate((el) => el.scrollIntoView({ block: "center" }));
  const edit = async () => {
    await queue.locator('[data-action="edit"]').first().press("Enter");
    await expect(queue.getByRole("textbox")).toBeFocused();
  };
  const grow = () => queue.getByRole("textbox").fill(Array.from({ length: 12 }, () => TEXTS[lang].join(" ")).join("\n"));
  const press = (name: "queue.save" | "queue.cancel") => queue.getByRole("button", { name: words[name], exact: true }).click();
  const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-960x640-${lang}-${rows}.png` }); };
  return { words, bridge, queue, log, at, height, settled, ask, answersSeen, clickable, commandSeen, toAnswers, edit, grow, press, shot };
}

for (const lang of ["en", "th"] as const) {
  for (const rows of [1, 6]) for (const state of ["running", "paused"] as const) {
    test(`Allow and Deny stay in view while a waiting message is edited on a 960x640 window: ${lang} ${rows} ${state}`, async ({ page }) => {
      const run = await waitingDuringReply(page, lang, rows);
      if (state === "paused") {
        await page.getByRole("button", { name: run.words["chat.interrupt"] }).click();
        run.bridge.push({ type: "turn_ended", stop_reason: "interrupted" });
        await expect(run.queue).toHaveAttribute("data-queue", "paused");
        run.bridge.push({ type: "turn_started" });
      }
      await run.ask(ASKS.long);
      await run.clickable();
      const closed = await run.height();
      await run.shot(`ask-${state}-before`);

      await run.edit();
      await expect.poll(run.height).toBeLessThan(closed);
      await run.clickable();
      const command = await run.commandSeen();
      console.log("command px", lang, rows, state, command, "log", await run.height());
      expect(command).toBeGreaterThanOrEqual(32);
      await run.shot(`ask-${state}-editing`);
      const stayed = await run.at();
      const field = run.queue.getByRole("textbox");
      await field.press("End");
      await field.pressSequentially(" and more");
      await run.settled();
      expect(await run.at()).toBe(stayed);
      await expect(field).toBeFocused();
      await run.grow();
      await run.settled();
      await run.clickable();
      await expect(field).toBeFocused();

      for (const end of ["queue.cancel", "queue.save"] as const) {
        if (end === "queue.save") {
          await run.edit();
          await expect.poll(run.height).toBeLessThan(closed);
          await run.clickable();
        }
        await run.press(end);
        await expect(field).toHaveCount(0);
        await run.settled();
        await run.clickable();
      }
    });
  }

  test(`a chat scrolled up to be read is not moved by the editor: ${lang}`, async ({ page }) => {
    const run = await waitingDuringReply(page, lang, 1);
    run.bridge.push({ type: "text", text: TALL });
    await expect(run.log).toContainText("line 40");
    await run.ask(ASKS.long);
    await run.clickable();
    await run.log.hover();
    await page.mouse.wheel(0, -20_000);
    await expect.poll(run.at).toBe(0);
    const closed = await run.height();
    await run.edit();
    await expect.poll(run.height).toBeLessThan(closed);
    await run.settled();
    expect(await run.at()).toBe(0);
    await run.grow();
    await run.settled();
    expect(await run.at()).toBe(0);
    await run.press("queue.cancel");
    await expect.poll(run.height).toBe(closed);
    await run.settled();
    expect(await run.at()).toBe(0);
  });

  for (const rows of [1, 6]) test(`a question that arrives while a waiting message is edited shows its answers: ${lang} ${rows}`, async ({ page }) => {
    const run = await waitingDuringReply(page, lang, rows);
    run.bridge.push({ type: "text", text: TALL });
    await expect(run.log).toContainText("line 40");
    await run.edit();
    await run.ask(ASKS.short);
    await expect(run.queue.getByRole("textbox")).toBeFocused();
    await run.clickable();
    await run.grow();
    await run.settled();
    await run.clickable();
    await run.shot("arrives-editing");
    await run.press("queue.save");
    await run.settled();
    await run.clickable();
  });
}

for (const lang of ["en", "th"] as const) {
  // What has been on the screen with Allow and Deny stays read: the answers come back, whatever drew the chat again.
  test(`answers of a read command stay in view after Settings and back, Hide and Show, and a re-wrap: ${lang}`, async ({ page }) => {
    const run = await waitingDuringReply(page, lang, 6);
    await run.ask(ASKS.long);
    await run.clickable();
    await run.edit();
    await run.clickable();

    await page.locator('[data-rail="settings"]').click();
    await expect(run.queue).toBeHidden();
    await page.locator('[data-rail="tasks"]').click();
    await expect(run.queue.getByRole("textbox")).toBeVisible();
    await run.settled();
    await run.clickable();
    expect(await run.commandSeen()).toBeGreaterThanOrEqual(48);

    const card = page.locator("[data-approval-card]");
    await card.getByRole("button", { name: run.words["approval.hide"] }).click();
    await expect(card.locator("[data-command-box]")).toHaveCount(0);
    await run.settled();
    await run.clickable();
    await card.getByRole("button", { name: run.words["approval.show"] }).click();
    await run.settled();
    await run.clickable();
    expect(await run.commandSeen()).toBeGreaterThanOrEqual(48);

    // Wider letters wrap the card anew.
    const tall = () => card.evaluate((el) => el.clientHeight);
    const before = await tall();
    await page.addStyleTag({ content: "[data-approval-card] p { letter-spacing: 3px; }" });
    await expect.poll(tall).not.toBe(before);
    await run.settled();
    await run.clickable();
    expect(await run.commandSeen()).toBeGreaterThanOrEqual(48);
  });

  // Never read: the command is shown first, and the answers are a scroll away.
  test(`a command read before Settings keeps its answers when the chat comes back shorter: ${lang}`, async ({ page }) => {
    const run = await waitingDuringReply(page, lang, 1);
    await run.ask(ASKS.long);
    await run.clickable();
    await page.locator('[data-rail="settings"]').click();
    await expect(run.queue).toBeHidden();
    // Shorter than the command and its answers together: only what was read before can ask for the extra scroll.
    await page.addStyleTag({ content: '[role="log"] { max-height: 172px; }' });
    await page.locator('[data-rail="tasks"]').click();
    await run.settled();
    await run.clickable();
    expect(await run.commandSeen()).toBeGreaterThanOrEqual(48);
  });

  test(`a long command that arrives while a waiting message is edited is shown from its top: ${lang}`, async ({ page }) => {
    const run = await waitingDuringReply(page, lang, 6);
    run.bridge.push({ type: "text", text: TALL });
    await expect(run.log).toContainText("line 40");
    await run.edit();
    await run.ask(ASKS.long);
    await run.settled();
    const top = () => page.locator("[data-approval-card] [data-command-box]").evaluate((box) =>
      Math.round(box.getBoundingClientRect().top - document.querySelector('[role="log"]')!.getBoundingClientRect().top));
    expect(await top()).toBeGreaterThanOrEqual(0);
    expect(await top()).toBeLessThanOrEqual(9);
    expect(await run.answersSeen()).toBe(false);
    await run.toAnswers();
    await run.clickable();
  });

  test(`a second question during an edit is unread: its command comes first: ${lang}`, async ({ page }) => {
    const run = await waitingDuringReply(page, lang, 6);
    await run.ask(ASKS.long);
    await run.clickable();
    await run.edit();
    await run.clickable();
    run.bridge.push({ type: "approval_resolved", id: "g1", decision: "reject", error: null });
    await expect(page.locator("[data-approval-card]")).toHaveCount(0);
    await run.ask(ASKS.long, "g2");
    await run.settled();
    const box = (await page.locator("[data-approval-card] [data-command-box]").boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual((await run.log.boundingBox())!.y);
    expect(await run.answersSeen()).toBe(false);
  });

  // Both do not fit: the command wins, and the buttons are reached by scrolling. No window the app allows gets that
  // small here, so the chat is made short by hand.
  test(`the extra scroll for the answers never takes the command off the screen: ${lang}`, async ({ page }) => {
    const run = await waitingDuringReply(page, lang, 1);
    await run.ask(ASKS.long);
    await run.clickable();
    await page.addStyleTag({ content: '[role="log"] { max-height: 112px; }' });
    await expect.poll(run.height).toBe(112);
    await run.settled();
    expect(await run.commandSeen()).toBeGreaterThanOrEqual(47);
    await run.toAnswers();
    await run.clickable();
  });
}

// Words drawn above the card move it, or (scroll anchoring) move the log under it. Neither is the person scrolling.
const MORE = "\n\nOne more paragraph before I run it.\n\nAnd another one.\n\nAnd a third.";
// The browser snaps the scroll position to whole pixels. Answers placed flush with the bottom of the log must not be left a
// fraction under it, whatever fraction of a pixel the fonts and the window give the log.
for (const lang of ["en", "th"] as const) {
  test(`answers set flush with the bottom of the log are wholly on the screen: ${lang}`, async ({ page }) => {
    const run = await waitingDuringReply(page, lang, 1);
    await run.ask(ASKS.long);
    await run.clickable();
    // From the top of the command to the bottom of the answers: a log a few pixels taller sets the answers flush.
    const span = await page.locator("[data-approval-card]").evaluate((card) =>
      card.querySelector("[data-approval-answers]")!.getBoundingClientRect().bottom - card.querySelector("[data-command-box]")!.getBoundingClientRect().top);
    for (const part of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const most = Math.floor(span) + 2 + part;
      await run.log.evaluate((el, px) => { el.style.flex = "none"; el.style.height = `${px}px`; }, most);
      await run.settled();
      expect(await run.answersSeen(), `log ${most}px`).toBe(true);
    }
  });
}

for (const lang of ["en", "th"] as const) for (const anchor of ["auto", "none"] as const) {
  for (const late of ["after the question", "with the question", "during the edit"] as const) {
    test(`answers stay in view when words arrive ${late}: ${lang}, overflow-anchor ${anchor}`, async ({ page }) => {
      const run = await waitingDuringReply(page, lang, 6);
      // "none" is how WebKit draws it, whatever the app asks for.
      if (anchor === "none") await page.addStyleTag({ content: '[role="log"] { overflow-anchor: none !important; }' });
      run.bridge.push({ type: "text", text: TALL });
      await expect(run.log).toContainText("line 40");
      const more = async () => {
        run.bridge.push({ type: "text", text: late === "with the question" ? MORE.repeat(6) : MORE });
        await expect(run.log).toContainText("And a third.");
      };
      if (late === "with the question") await more();
      await run.ask(ASKS.long);
      if (late === "after the question") await more();
      await run.clickable();
      await run.edit();
      if (late === "during the edit") await more();
      await run.settled();
      await run.clickable();
    });
  }

  // By hand stays by hand: keys and the scrollbar move the log, and neither an edit nor late words bring it back.
  for (const hand of ["keys", "scrollbar"] as const) {
    test(`a log scrolled by ${hand} past a pending question is left there: ${lang}, overflow-anchor ${anchor}`, async ({ page }) => {
      const run = await waitingDuringReply(page, lang, 1);
      run.bridge.push({ type: "text", text: TALL });
      await expect(run.log).toContainText("line 40");
      await run.ask(ASKS.long);
      await run.clickable();
      if (anchor === "none") await page.addStyleTag({ content: '[role="log"] { overflow-anchor: none !important; }' });
      const placed = await run.at();
      if (hand === "keys") {
        await run.log.focus();
        await page.keyboard.press("PageUp");
      } else await run.log.evaluate((el) => { el.scrollTop -= 200; }); // what a dragged thumb does: a scroll, and no other input
      await expect.poll(run.at).toBeLessThan(placed);
      // A key scrolls smoothly, and WebKit moves on after `scrollend`: at rest is the same place for ten frames.
      await run.log.evaluate((el) => new Promise<void>((done) => {
        let [last, same] = [el.scrollTop, 0];
        const look = () => {
          [same, last] = [el.scrollTop === last ? same + 1 : 0, el.scrollTop];
          if (same >= 10) done(); else requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }));
      await run.settled();
      const left = await run.at();
      await run.edit();
      await run.settled();
      run.bridge.push({ type: "text", text: MORE });
      await expect(run.log).toContainText("And a third.");
      await run.settled();
      expect(await run.at()).toBe(left);
    });
  }
}

// Two command steps above a question, on a window tall enough to open one without scrolling.
async function stepAbove(page: Page, lang: "en" | "th", height: number, lines = 1) {
  const run = await waitingDuringReply(page, lang, 6);
  await page.setViewportSize({ width: 960, height });
  const command = Array.from({ length: lines }, (_, i) => `printf ${i}`).join("\n");
  for (const id of ["a", "b"]) {
    run.bridge.push({ type: "tool_started", id, name: "bash", detail: { kind: "command", subject: "printf" }, command });
    run.bridge.push({ type: "tool_finished", id, ok: true, code: "ok" });
  }
  await run.ask(ASKS.short);
  await run.clickable();
  const row = page.getByRole("button", { name: run.words["chat.step.command.done"] }).first();
  const toggle = async (open: boolean) => {
    await row.click();
    await expect(row).toHaveAttribute("aria-expanded", String(open));
    await run.settled();
  };
  return { ...run, toggle };
}

for (const lang of ["en", "th"] as const) {
  for (const words of [false, true]) test(`a step opened and closed again holds nothing: ${lang}${words ? ", words arrive late" : ""}`, async ({ page }) => {
    const run = await stepAbove(page, lang, 900);
    const placed = await run.at();
    await run.toggle(true);
    await run.toggle(false);
    expect(await run.at()).toBe(placed);
    if (words) {
      run.bridge.push({ type: "text", text: MORE });
      await expect(run.log).toContainText("And a third.");
      await run.settled();
      await run.clickable();
    }
    const before = await run.at();
    await run.edit();
    // The log is placed again as it gets shorter.
    await expect.poll(run.at).toBeGreaterThan(before);
    await run.clickable();
  });

  test(`a step left open with Allow and Deny still on screen: Edit keeps them there: ${lang}`, async ({ page }) => {
    const run = await stepAbove(page, lang, 900);
    const placed = await run.at();
    await run.toggle(true);
    expect(await run.at()).toBe(placed);
    await run.clickable();
    await run.edit();
    await run.clickable();
  });

  // 900 leaves the log scrolled down; 960 has it at the very top.
  for (const height of [900, 960]) test(`a step left open that pushed the question out of view is not pulled back: ${lang} ${height}`, async ({ page }) => {
    const run = await stepAbove(page, lang, height, 20);
    const placed = await run.at();
    if (height === 960) expect(placed).toBe(0);
    await run.toggle(true);
    await expect.poll(run.answersSeen).toBe(false);
    expect(await run.at()).toBe(placed);
    await run.edit();
    await run.settled();
    expect(await run.at()).toBe(placed);
    run.bridge.push({ type: "text", text: MORE });
    await expect(run.log).toContainText("And a third.");
    await run.settled();
    expect(await run.at()).toBe(placed);
    // Closed again, the question is placed as before.
    await run.toggle(false);
    await run.clickable();
  });
}
