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
      const state = (more: object = {}) => bridge.push({ type: "safety", changeable: true, level: EDIT, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: false, heard: (bridge.sent.filter((c) => typeof c.id === "number" && String(c.type).includes("safety")).at(-1)?.id as number | undefined) ?? null, ...more });
      const picks = () => bridge.sent.filter((c) => String(c.type).includes("safety")).map((c) => Object.fromEntries(Object.entries(c).filter(([key]) => key !== "id")));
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

      // The bridge takes the cancel, and the person picks Allow all again.
      state();
      await chip.click();
      await menu.locator('[data-level="allow-all"]').press("Enter");
      await confirm.getByRole("button", { name: words["safety.change.confirm"] }).click();
      await expect.poll(() => picks().at(-1)).toEqual({ type: "set_safety", sandbox: "allow-all", ask: false, confirm_allow_all: true });
      state({ pending: ALL });

      // A message typed while the change waits stays in the app's line, and both ways out stay.
      const prompts = () => bridge.sent.filter((c) => c.type === "managed_prompt");
      const line = page.locator("[data-queue]");
      bridge.push({ type: "turn_ended", stop_reason: "done" });
      bridge.holdPrompt = true;
      await composer.fill("hello");
      await composer.press("Enter");
      await expect(line.locator("li").filter({ hasText: "hello" })).toHaveCount(1);
      expect(prompts()).toEqual([]);
      await expect(status.getByRole("button", { name: words["safety.change.now"] })).toBeVisible();
      await expectAxeClean(page, "in line");
      await shot("in-line");

      state({ changing: ALL });
      await expect(status).toContainText(words["safety.change.changing"]);
      await composer.fill("more");
      const send = page.getByRole("button", { name: words["chat.send"], exact: true });
      // A message waits already, so the next one joins the line.
      const later = page.getByRole("button", { name: words["queue.add_waiting"], exact: true });
      await expect(later).not.toHaveAttribute("aria-disabled", "true");
      await expect(send).toHaveCount(0);
      await expectAxeClean(page, "changing");
      await shot("changing");

      // The new process reports itself first: the header's level is read from that.
      bridge.push({ ...taskInfo, sandbox: "allow-all", confined: false });
      bridge.push({ type: "safety_changed", may_run: false, left_allow_all: false, level: ALL });
      state({ level: ALL });
      await expect(page.locator("[data-safety-changed]")).toContainText(fill(words["safety.change.changed"], all));
      await expect(chip).toContainText(words["safety.short.allow-all"]);
      await expect(page.locator("[data-folder-bar]")).toContainText(words["safety.short.allow-all"]);
      // Now the message goes, held to the level it was typed for.
      await expect.poll(() => prompts().map((c) => c.limit)).toEqual([{ sandbox: "allow-all", ask: false }]);
      const id = prompts()[0]!.id as number;
      bridge.push({ type: "managed_prompt_state", id, state: "held" });
      await expect(page.locator("[data-prompt-held]")).toHaveText(words["chat.prompt_held"]);
      await expectAxeClean(page, "held");
      await shot("held");
      bridge.push({ type: "managed_prompt_state", id, state: "sent" });
      await expect(page.locator("[data-prompt-held]")).toHaveCount(0);
      // Its reply starts, runs a command, and ends: nothing is owed, so Send is Send again.
      bridge.push({ type: "turn_started" });
      bridge.push({ type: "tool_started", id: "c1", name: "bash", detail: { kind: "command", subject: "echo" } });
      bridge.push({ type: "tool_finished", id: "c1", ok: true, code: "ok" });
      bridge.push({ type: "turn_ended", stop_reason: "done" });
      await expect(send).not.toHaveAttribute("aria-disabled", "true");
      await expectAxeClean(page, "changed");
      await shot("changed");

      // Leaving Allow all says what may still be running, on screen and aloud.
      bridge.push({ ...taskInfo, sandbox: "workspace-write", confined: true });
      bridge.push({ type: "safety_changed", may_run: false, left_allow_all: true, level: EDIT });
      state();
      await expect(page.locator("[data-left-allow-all]")).toHaveText(words["safety.change.left_allow_all"]);
      await expect(page.locator("[data-safety-announce]")).toContainText(words["safety.change.left_allow_all"]);
      await expectAxeClean(page, "left allow all");
      await shot("left-allow-all");

      // A later change still says that a command started earlier may still be running.
      bridge.push({ type: "safety_changed", may_run: true, left_allow_all: false, level: EDIT });
      await expect(page.locator("[data-may-run]")).toHaveText(words["safety.change.may_run"]);
      await expectAxeClean(page, "may still run");
      await shot("may-run");

      // The bridge tells the running level again, then that the change did not happen.
      bridge.push({ ...taskInfo, sandbox: "workspace-write", confined: true });
      state({ failed: { level: ALL, outcome: "kept" } });
      const alert = page.getByRole("alert").filter({ hasText: fill(words["safety.change.failed"], all) });
      await expect(alert).toContainText(fill(words["safety.change.kept"], edit));
      await expectAxeClean(page, "failed");
      await shot("failed");
      await alert.getByRole("button", { name: words["safety.change.retry"] }).press("Enter");
      await expect(confirm).toBeVisible();
      await page.keyboard.press("Escape");

      // Nothing could be started again: the outcome, then the stop.
      state({ changeable: false, failed: { level: ALL, outcome: "lost" } });
      bridge.push({ type: "agent_stopped", reason: "chela_ended" });
      const lost = page.getByRole("alert").filter({ hasText: words["safety.change.lost"] });
      await expect(lost).toBeVisible();
      await composer.fill("anyone there", { force: true }).catch(() => undefined);
      await expect(send).toBeDisabled();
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
