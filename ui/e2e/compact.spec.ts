import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((rule) => rule.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((rule) => `${rule.id}: ${rule.nodes.map((node) => node.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

for (const [width, height, colorScheme] of [[1280, 800, "light"], [960, 640, "dark"]] as const) {
  test(`${width}x${height}: sum up older messages from the model menu`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("lang", "en"));
    const bridge = await installFakeBridge(page, { catalog: true, canCompact: true });
    await page.goto(MANAGED_ROUTE);
    await page.locator('[data-task-action="new"]').first().click();
    const composer = page.getByRole("textbox", { name: "Message to chela", exact: true });
    const prompt = "Make a plan for this folder";
    await composer.fill(prompt);
    await composer.press("Enter");
    const log = page.getByRole("log");
    await expect(log.getByText(REPLY, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeHidden();

    const chip = page.locator('[data-chip="task-model"]');
    await chip.click();
    const menu = page.getByRole("dialog", { name: "Model for this task", exact: true });
    const action = menu.getByRole("button", { name: "Sum up older messages", exact: true });
    await expect(menu.getByText("Is this chat getting long?", { exact: true })).toBeVisible();
    await expect(action).toBeEnabled();
    await action.scrollIntoViewIfNeeded();
    await expect(action).toBeInViewport({ ratio: 1 });
    await expectAxeClean(page, "model menu");

    const requests = () => bridge.sent.filter((frame) => frame.type === "compact");
    await action.click();
    await expect(menu).toBeHidden();
    await expect(chip).toBeFocused();
    await expect.poll(requests).toEqual([{ type: "compact", request: expect.any(String) }]);
    const { request } = requests()[0]!;
    expect(request).not.toBe("");
    const pending = page.getByText("Summing up older messages…", { exact: true });
    await expect(pending).toBeInViewport();
    await expectAxeClean(page, "summing up older messages");

    bridge.push({ type: "compact_result", request, code: "done" });
    await expect(pending).toBeHidden();
    await expect(page.getByText("Done. The older messages were summed up.", { exact: true })).toBeInViewport();
    await expect(composer).toBeEditable();
    await expect(log.getByText(prompt, { exact: true })).toBeVisible();
    await expect(log.getByText(REPLY, { exact: true })).toBeVisible();
    expect(bridge.sent.filter((frame) => frame.type === "managed_prompt").map((frame) => frame.text)).toEqual([prompt]);
    await expectAxeClean(page, "done without token counts");

    await composer.fill("/compact");
    await composer.press("Enter");
    await expect.poll(requests).toHaveLength(2);
    const next = requests()[1]!.request;
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(page.getByText("Stopped. The chat is as it was.", { exact: true })).toBeVisible();
    expect(bridge.sent.filter((frame) => frame.type === "stop_compact")).toEqual([{ type: "stop_compact", request: next }]);
    expect(bridge.sent.some((frame) => frame.type === "interrupt")).toBe(false);
  });
}
