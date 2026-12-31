import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import en from "../src/i18n/en.json" with { type: "json" };
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const LEVEL = { sandbox: "workspace-write", ask: false };
const sendName = (number: number) => en["queue.steerLabel"].replace("{{number}}", String(number));

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((rule) => rule.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((rule) => `${rule.id}: ${rule.nodes.map((node) => node.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

for (const [width, height, colorScheme] of [[1280, 800, "light"], [960, 640, "dark"]] as const) {
  test(`Send now settles once without starting another reply (${colorScheme})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const bridge = await installFakeBridge(page, { canSteer: true, ask: { available: true, language: "en", openTask: true } });
    bridge.holdTurn = true;
    await page.goto(MANAGED_ROUTE);
    const composer = page.getByRole("textbox", { name: en["chat.input_label"] });
    const log = page.getByRole("log");
    const queue = page.locator("[data-queue]");
    const rows = queue.locator("li");
    const stop = page.getByRole("button", { name: en["chat.interrupt"], exact: true });
    const prompts = () => bridge.sent.filter((frame) => frame.type === "managed_prompt").map((frame) => frame.text);
    const requests = () => bridge.sent.filter((frame) => frame.type === "steer");
    const submit = async (text: string) => {
      await composer.fill(text);
      await composer.press("Enter");
      await expect(composer).toHaveValue("");
    };

    const first = "Make a plan for organizing the folder";
    const now = "Use only the receipts from March";
    const later = "Put the totals in a new sheet";
    await expect(page.locator("[data-folder-bar]")).toContainText(en["safety.short.workspace-write"]);
    bridge.push({ type: "safety", changeable: true, level: LEVEL, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: null });
    await submit(first);
    await expect(stop).toBeVisible();
    await expect(log.getByText(REPLY, { exact: true })).toBeVisible();
    await submit(now);
    await submit(later);
    await expect(rows).toHaveCount(2);
    const action = rows.first().getByRole("button", { name: sendName(1), exact: true });
    await expect(action).toHaveText(en["queue.steer"]);
    await expect(rows.last().getByRole("button", { name: sendName(2), exact: true })).toBeVisible();
    await expectAxeClean(page, "waiting with Send now");

    await action.press("Enter");
    await expect.poll(requests).toEqual([expect.objectContaining({ type: "steer", request: expect.any(String), text: now })]);
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText(now);
    await expect(rows.first().getByText(en["queue.steerPending"], { exact: true })).toBeVisible();
    await expect(rows.first().getByRole("button")).toHaveCount(0);
    await expect(queue.getByRole("button", { name: /^Send now:/ })).toHaveCount(0);
    await expect(composer).toBeFocused();
    expect(prompts()).toEqual([first]);
    await expectAxeClean(page, "pending Send now");

    bridge.settleSteer("applied", true);
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(later);
    const inLog = log.getByText(now, { exact: true });
    await expect(inLog).toHaveCount(1);
    await expect(log.getByText(REPLY, { exact: true })).toHaveCount(1);
    await expect.poll(() => inLog.evaluate((el, text) => {
      const reply = [...el.closest('[role="log"]')!.querySelectorAll("p")].find((p) => p.textContent === text);
      return !!reply && !!(el.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING);
    }, REPLY)).toBe(true);
    await expect(stop).toBeVisible();
    expect(prompts()).toEqual([first]);

    // The sole remaining row can be sent into the same reply, but this time the reply ends first.
    await rows.first().getByRole("button", { name: sendName(1), exact: true }).press("Enter");
    await expect.poll(requests).toHaveLength(2);
    expect(requests()[1]).toMatchObject({ text: later });
    expect(requests()[1]!.request).not.toBe(requests()[0]!.request);
    bridge.releaseTurn();
    await expect(stop).toBeHidden();
    await expect(rows.first().getByText(en["queue.steerPending"], { exact: true })).toBeVisible();
    expect(prompts()).toEqual([first]);
    bridge.settleSteer("returned");
    await expect.poll(prompts).toEqual([first, later]);
    await expect(queue).toBeHidden();
    await expect(page.locator("[data-queue-announce]")).toHaveText(en["queue.steerReturned"]);
    await expect(inLog).toHaveCount(1);
    await expect(log.getByText(later, { exact: true })).toHaveCount(1);
    expect(requests()).toHaveLength(2);
  });
}
