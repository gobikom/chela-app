import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import en from "../src/i18n/en.json" with { type: "json" };
import th from "../src/i18n/th.json" with { type: "json" };
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// Changing Safety while a chat is open (#559): by keyboard, confirmed every time for Allow all, and each state the
// host can report. English and Thai, light and dark.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.SAFETY_SHOTS;
const EDIT = { sandbox: "workspace-write", ask: false };
const ALL = { sandbox: "allow-all", ask: false };
const taskInfo = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../contract/fixtures/task/task_info.json"), "utf8")) as object;

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

const fill = (text: string, level: string) => text.replace("{{level}}", level);

for (const [lang, words] of [["en", en], ["th", th]] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`change Safety in an open chat: ${lang} ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: 1100, height: 780 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      const bridge = await installFakeBridge(page, { ask: { available: true, language: lang, openTask: true } });
      const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${lang}-${scheme}.png` }); };
      const state = (more: object = {}) => bridge.push({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, ...more });
      const picks = () => bridge.sent.filter((c) => String(c.type).includes("safety"));
      await page.goto(MANAGED_ROUTE);
      const chip = page.locator('[data-chip="safety"]');
      const status = page.locator("[data-safety-status]");
      const composer = page.getByRole("textbox", { name: words["chat.input_label"] });
      const all = words["safety.allow_all"];
      const edit = words["safety.workspace_write"];
      // Drawn from `task_info`: the task socket is open, so a pushed frame arrives.
      await expect(page.locator("[data-folder-bar]")).toContainText(words["safety.short.workspace-write"]);
      state();

      await chip.focus();
      await page.keyboard.press("Enter");
      const menu = page.getByRole("dialog", { name: words["ctx.safety_label"] });
      await expect(menu.getByRole("radio")).toHaveCount(3);
      await expect(menu.locator('[data-level="workspace-write"]')).toBeFocused();
      await expectAxeClean(page, "menu");
      await shot("menu");
      await page.keyboard.press("ArrowDown");
      const allRadio = menu.locator('[data-level="allow-all"]');
      await expect(allRadio).toBeFocused();
      await expect(allRadio).toHaveAttribute("aria-checked", "false");
      expect(picks()).toEqual([]);

      await page.keyboard.press("Space");
      const confirm = page.getByRole("dialog", { name: words["safety.change.confirm_title"] });
      await expect(confirm.getByRole("button", { name: words["safety.cancel"] })).toBeFocused();
      await expectAxeClean(page, "confirm");
      await shot("confirm");
      await page.keyboard.press("Escape");
      await expect(chip).toBeFocused();
      expect(picks()).toEqual([]);
      await page.keyboard.press("Enter");
      await menu.locator('[data-level="allow-all"]').press("Enter");
      await confirm.getByRole("button", { name: words["safety.change.confirm"] }).click();
      await expect.poll(picks).toEqual([{ type: "set_safety", sandbox: "allow-all", ask: false, confirm_allow_all: true }]);
      // Nothing changes until the host says so.
      await expect(chip).toContainText(words["safety.short.workspace-write"]);

      bridge.push({ type: "turn_started" });
      state({ pending: ALL });
      await expect(status).toContainText(fill(words["safety.change.waiting"], all));
      await expect(status).toContainText(fill(words["safety.change.still"], edit));
      await expectAxeClean(page, "waiting");
      await shot("waiting");
      await status.getByRole("button", { name: words["safety.change.now"] }).press("Enter");
      await expect(composer).toBeFocused();
      await expect.poll(() => picks().at(-1)).toEqual({ type: "safety_now" });
      await status.getByRole("button", { name: words["safety.change.cancel"] }).press("Enter");
      await expect.poll(() => picks().at(-1)).toEqual({ type: "cancel_safety" });
      await chip.click();
      await expect(menu).toContainText(words["safety.change.pending_tag"]);
      await shot("menu-waiting");
      await page.keyboard.press("Escape");

      bridge.push({ type: "turn_ended", stop_reason: "done" });
      state({ changing: ALL });
      await expect(status).toContainText(words["safety.change.changing"]);
      await composer.fill("hello");
      const send = page.getByRole("button", { name: words["chat.send"], exact: true });
      await expect(send).toHaveAttribute("aria-disabled", "true");
      await expect(send).toHaveAccessibleDescription(words["safety.change.changing"]);
      await expectAxeClean(page, "changing");
      await shot("changing");

      // The new process reports itself first: the header's level is read from that.
      bridge.push({ ...taskInfo, sandbox: "allow-all", confined: false });
      bridge.push({ type: "safety_changed", level: ALL });
      state({ level: ALL });
      await expect(page.locator("[data-safety-changed]")).toContainText(fill(words["safety.change.changed"], all));
      await expect(chip).toContainText(words["safety.short.allow-all"]);
      await expect(page.locator("[data-folder-bar]")).toContainText(words["safety.short.allow-all"]);
      await expect(send).not.toHaveAttribute("aria-disabled", "true");
      await expectAxeClean(page, "changed");
      await shot("changed");

      state({ failed: { level: ALL, outcome: "kept" } });
      const alert = page.getByRole("alert").filter({ hasText: fill(words["safety.change.failed"], all) });
      await expect(alert).toContainText(fill(words["safety.change.kept"], edit));
      await expectAxeClean(page, "failed");
      await shot("failed");
      await alert.getByRole("button", { name: words["safety.change.retry"] }).press("Enter");
      await expect(confirm).toBeVisible();
      await page.keyboard.press("Escape");

      state({ changeable: false, failed: { level: ALL, outcome: "lost" } });
      const lost = page.getByRole("alert").filter({ hasText: words["safety.change.lost"] });
      await expect(lost).toBeVisible();
      await expectAxeClean(page, "lost");
      await shot("lost");
      await lost.getByRole("button", { name: words["safety.change.close"] }).press("Enter");
      await expect(lost).toBeHidden();
    });

    test(`a chat that cannot change says to start a new task, and Settings starts one: ${lang} ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: 1100, height: 780 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await installFakeBridge(page, { ask: { available: true, language: lang, openTask: true } });
      const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${lang}-${scheme}.png` }); };
      await page.goto(MANAGED_ROUTE);
      await expect(page.locator("[data-folder-bar]")).toBeVisible();
      const locked = page.locator('[data-chips="task"] button');
      await locked.click();
      await expect(page.getByRole("dialog")).toContainText(words["ctx.locked"]);
      await expect(page.getByRole("radio")).toHaveCount(0);
      await expectAxeClean(page, "locked");
      await shot("locked");
      await page.keyboard.press("Escape");

      await page.locator('[data-rail="settings"]').click();
      await page.getByRole("tab", { name: words["settings.tab.safety"] }).click();
      const start = page.getByRole("button", { name: words["settings.allow_start"] });
      await expect(start).toBeVisible();
      await expectAxeClean(page, "settings");
      await start.scrollIntoViewIfNeeded();
      await shot("settings");
      await start.press("Enter");
      const all = page.getByRole("radio", { name: words["safety.allow_all"] });
      await expect(all).toBeFocused();
      await expect(all).not.toBeChecked();
      await shot("settings-new-task");
    });
  }
}
