import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import en from "../src/i18n/en.json" with { type: "json" };
import th from "../src/i18n/th.json" with { type: "json" };
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// Changing the model during a task: the menu, the queued change, the question before another company, the note that only
// follows chela's confirmation, each way it can fail, and a chela too old for it. The host's checks are tested in the
// bridge. With SHOTS_MODEL set the spec also saves screenshots there.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.SHOTS_MODEL;
const START = "chatgpt-codex/gpt-6.2";
const SOL = "chatgpt-codex/gpt-6.2-sol";
const GROK = "grok-sub/grok-4.7";
const MODELS = [
  { id: START, provider: "chatgpt" },
  { id: SOL, provider: "chatgpt" },
  { id: GROK, provider: "grok" },
  { id: "agent/claude-sonnet-5", provider: "claude_code" },
  { id: "anthropic/claude-x", provider: "anthropic" },
];
const info = (extra: object = { switch_from: START }) => ({
  type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: START, provider: "chatgpt", skills: 0, connectors: 0, ...extra,
});
const fill = (text: string, values: Record<string, string>) => text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key]!);

async function start(page: Page, lang: "en" | "th", extra?: object, { appearance = "", models = MODELS } = {}) {
  await page.addInitScript((value) => localStorage.setItem("lang", value), lang);
  const bridge = await installFakeBridge(page, { models });
  await page.goto(`${MANAGED_ROUTE}${appearance}`);
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.locator("textarea").first();
  await box.fill("Plan my folder");
  await box.press("Enter");
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
  bridge.push(info(extra));
  const chip = page.locator('[data-chip="task-model"]');
  await expect(chip).toContainText("gpt-6.2");
  return { bridge, box: page.locator("textarea:visible"), chip };
}

async function check(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, animations: "disabled" });
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), name).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name).toBe(true);
}

test("token usage fits the model menu at 960×640 with large text", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  const { bridge, chip } = await start(page, "th", undefined, {
    appearance: "&ts=l",
    models: [...MODELS, ...["a", "b", "c"].map((suffix) => ({ id: `anthropic/claude-${suffix}`, provider: "anthropic" }))],
  });
  await expect(page.locator("html")).toHaveAttribute("data-text-size", "l");
  await chip.click();
  const menu = page.getByRole("dialog", { name: th["model.switch_title"] });
  const title = menu.getByRole("heading", { name: th["model.usage_title"] });
  await expect(title).toHaveCount(0);
  bridge.push({ type: "task_usage", read: Number.MAX_SAFE_INTEGER, written: 5020, missing: true, helpers: true, continued: true });
  await expect(title).toBeVisible();
  const read = menu.locator("dt", { hasText: th["model.usage_read"] }).locator("xpath=../dd");
  await expect(read).toHaveText(new Intl.NumberFormat("th").format(Number.MAX_SAFE_INTEGER));
  const tail = menu.getByText(th["model.usage_helpers"]);
  await expect(tail).not.toBeInViewport();
  await expect(async () => { // smooth scrolling: press until the end is reached
    await page.keyboard.press("PageDown");
    await expect(tail).toBeInViewport({ ratio: 1, timeout: 500 });
  }).toPass();
  expect(await menu.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= innerHeight && el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight;
  })).toBe(true);
  await check(page, "usage-th-large-960");
  await page.keyboard.press("Escape");
  await expect(chip).toBeFocused();
});

for (const lang of ["en", "th"] as const) for (const scheme of ["light", "dark"] as const) for (const [width, height] of [[1280, 800], [960, 640]] as const) {
  const t = lang === "en" ? en : th;
  const tag = `${lang}-${scheme}-${width}`;
  test(`${tag}: change the model during a task`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    const { bridge, box, chip } = await start(page, lang);
    const status = page.locator("[data-model-status]");
    const note = page.locator("[data-model-note]");
    const sets = () => bridge.sent.filter((c) => c.type === "set_model").map((c) => c.model);
    // The engine's answer to the last `set_model`, by its request.
    const answer = (code: string) => bridge.push({ type: "model_switch_result", code, request: bridge.sent.filter((c) => c.type === "set_model").at(-1)!.request });
    const pick = async (name: RegExp) => {
      await chip.click();
      await page.getByRole("radio", { name }).click();
    };

    await chip.click();
    const menu = page.getByRole("radiogroup", { name: t["model.switch_title"] });
    await expect(menu.getByRole("radio")).toHaveCount(5);
    await expect(menu.getByRole("radio", { name: /claude-sonnet-5/ })).toHaveAttribute("aria-disabled", "true");
    await check(page, `menu-${tag}`);
    await page.keyboard.press("Escape");

    // Queued while a reply runs.
    bridge.holdTurn = true;
    await box.fill("Go on");
    await box.press("Enter");
    await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(2);
    await pick(/gpt-6\.2-sol/);
    await expect(status).toContainText(fill(t["model.queued"], { model: "gpt-6.2-sol", old: "gpt-6.2" }));
    await expect(note).toHaveCount(0);
    await check(page, `queued-${tag}`);
    bridge.releaseTurn();

    // Confirmed: only now the note and the chip.
    bridge.push({ type: "model_switched", model: SOL, provider: "chatgpt" });
    answer("switched");
    await expect(note).toHaveCount(1);
    await expect(note).toContainText("gpt-6.2-sol");
    await expect(chip).toContainText("gpt-6.2-sol");
    await check(page, `switched-${tag}`);

    // Another company asks first.
    await pick(/grok-4\.7/);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: t["safety.cancel"] })).toBeFocused();
    expect(sets()).toEqual([SOL]);
    await check(page, `confirm-${tag}`);
    await dialog.getByRole("button", { name: fill(t["model.confirm_yes"], { model: "grok-4.7" }) }).click();
    await expect.poll(sets).toEqual([SOL, GROK]);
    answer("sign_in_required");

    // Each way it does not happen.
    const failures: [string, string][] = [
      ["sign_in_required", "model.signin"], ["restart_required", "model.restart"], ["build_failed", "model.build_failed"],
      ["invalid_model", "model.invalid"], ["queue_full", "model.busy"], ["a_newer_code", "model.failed"],
    ];
    for (const [i, [code, key]] of failures.entries()) {
      if (i > 0) {
        await pick(/grok-4\.7/);
        await page.getByRole("dialog").getByRole("button", { name: fill(t["model.confirm_yes"], { model: "grok-4.7" }) }).click();
        await expect.poll(() => sets().length).toBe(2 + i);
        answer(code);
      }
      await expect(status).toContainText(fill(t[key as keyof typeof t], { model: "grok-4.7" }));
      await expect(chip).toContainText("gpt-6.2-sol");
      await expect(note).toHaveCount(1);
      await check(page, `failed-${code}-${tag}`);
    }

    // The first reply on a new model fails with nothing to show. (A reply in between, so going back is a change of its own.)
    await box.fill("Thanks");
    await box.press("Enter");
    await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(3);
    await pick(/^\S*\s*gpt-6\.2(?!-)/);
    await expect.poll(() => sets().at(-1)).toBe(START);
    bridge.push({ type: "model_switched", model: START, provider: "chatgpt" });
    answer("switched");
    await expect(chip).not.toContainText("sol");
    bridge.holdTurn = true;
    bridge.quietTurn = true;
    await box.fill("And the photos?");
    await box.press("Enter");
    await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(4);
    bridge.push({ type: "turn_failed", reason: "model_unavailable" });
    bridge.releaseTurn();
    await expect(status).toContainText(fill(t["model.no_answer"], { model: "gpt-6.2" }));
    await expect(status.getByRole("button", { name: fill(t["model.go_back"], { old: "gpt-6.2-sol" }) })).toBeVisible();
    await check(page, `no-answer-${tag}`);
    // One card only: the generic failure card would compete with Go back and Try again.
    await expect(page.getByText(t["err.model_unavailable.fix_here"])).toHaveCount(0);
  });

  test(`${tag}: the check of chela did not work`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    const { chip } = await start(page, lang, { switch_unchecked: true });
    await expect(chip).toHaveAccessibleDescription(t["model.unchecked"]);
    await chip.hover();
    await chip.focus();
    await expect(page.locator('[data-tip][data-shown="true"]')).toHaveAttribute("data-reason", t["model.unchecked"]);
    await check(page, `unchecked-${tag}`);
  });

  test(`${tag}: a chela too old to change models`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    const { chip } = await start(page, lang, { switch_unmet: true });
    await expect(chip).toHaveAttribute("aria-disabled", "true");
    await expect(chip).toHaveAccessibleDescription(t["model.needs_update"]);
    // The reason is also shown, on hover and on focus.
    await chip.hover();
    await chip.focus();
    await expect(page.locator('[data-tip][data-shown="true"]')).toHaveAttribute("data-reason", t["model.needs_update"]);
    await check(page, `old-chela-${tag}`);
  });
}

test("files held in the box stay when the model changes", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: async (command: string) => {
        if (command !== "attach_files") throw "unavailable";
        return { files: [{ name: "notes.txt", nameOnly: false }], pending: [], pictures: 0, outside: 0, unusable: 0, over: 0 };
      },
    };
  });
  const { bridge, chip } = await start(page, "en");
  await page.getByRole("tabpanel").getByRole("button", { name: en["attach.add"] }).click();
  const file = page.getByRole("tabpanel").getByRole("button", { name: "Remove notes.txt" });
  await expect(file).toBeVisible();
  await chip.click();
  await page.getByRole("radio", { name: /gpt-6\.2-sol/ }).click();
  const changes = () => bridge.sent.filter((c) => c.type === "set_model");
  await expect.poll(() => changes().map((c) => c.model)).toEqual([SOL]);
  bridge.push({ type: "model_switched", model: SOL, provider: "chatgpt" });
  bridge.push({ type: "model_switch_result", code: "switched", request: changes()[0]!.request });
  await expect(chip).toContainText("gpt-6.2-sol");
  await expect(file).toBeVisible();
});

test("a held Enter that asked about another company does not answer the question", async ({ page }) => {
  const { bridge, chip } = await start(page, "en");
  const sets = () => bridge.sent.filter((c) => c.type === "set_model");
  await chip.click();
  await page.getByRole("radio", { name: /grok-4\.7/ }).focus();
  // The second `down` of a key already down is a repeat, as a held key sends.
  await page.keyboard.down("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: en["safety.cancel"] })).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: fill(en["model.confirm_yes"], { model: "grok-4.7" }) }).focus();
  expect(sets()).toEqual([]);
  await page.keyboard.press("Enter");
  await expect.poll(() => sets().length).toBe(1);
});

test("a queued change survives a reload of the page and can still be undone", async ({ page }) => {
  const { bridge, chip } = await start(page, "en", { switch_from: START, switch_pending: [{ request: "before", model: SOL }] });
  await expect(page.locator("[data-model-status]")).toContainText("gpt-6.2-sol");
  await chip.click();
  await page.getByRole("radio", { name: /^\S*\s*gpt-6\.2(?!-)/ }).click();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "set_model").map((c) => c.model)).toEqual([START]);
});
