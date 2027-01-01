import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #481 Thinking v2: one chela mark (the author line's, 14px) that pinches while chela works, a text-only status line that follows
// the frames the bridge sends, "Waiting for your OK" while an ask is open, and state icons without a tile. Every wait is on what the
// page shows (auto-retrying assertions), never on elapsed time.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 0, connectors: 0, skill_details: true,
};

async function axeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function startTask(page: Page, scheme: "dark" | "light", reducedMotion: "reduce" | "no-preference" = "no-preference") {
  await page.emulateMedia({ colorScheme: scheme, reducedMotion });
  await page.setViewportSize({ width: 960, height: 640 });
  const bridge = await installFakeBridge(page);
  bridge.holdTurn = true;
  bridge.quietTurn = true;
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.getByRole("textbox", { name: "Message to chela" });
  await box.fill("Plan my folder");
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
  bridge.push(INFO);
  return bridge;
}

for (const scheme of ["dark", "light"] as const) {
  test(`${scheme}: one pinching mark, a status line that follows the work, Waiting for your OK, then done`, async ({ page }) => {
    const bridge = await startTask(page, scheme);
    const line = page.locator("[data-turn-status]");
    const marks = page.getByRole("log").locator("svg[data-chela-mark]");
    // 1. Starting: the author line's mark is the only one, and it pinches.
    await expect(line).toHaveText(/^Looking into it…/);
    await expect(marks).toHaveCount(1);
    await expect(marks).toHaveClass(/chela-pinch/);
    await expect(line.locator("svg")).toHaveCount(0);
    await axeClean(page, `${scheme}: starting`);
    // 2. The line follows the frames.
    bridge.push({ type: "turn_phase", phase: "plan" });
    await expect(line).toHaveText(/^Planning…/);
    bridge.push({ type: "tool_started", id: "r", name: "read_files", detail: { kind: "read", count: 3 } });
    await expect(line).toHaveText(/^Reading 3 files…/);
    bridge.push({ type: "tool_finished", id: "r", ok: true, code: "ok" });
    await expect(line).toHaveText(/^Writing the reply…/);
    bridge.push({ type: "tool_started", id: "p", name: "bash", detail: { kind: "command", subject: "python3" }, command: "python3 report.py" });
    await expect(line).toHaveText(/^Running a command… \d+s$/);
    await expect(line.locator("code")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Running a command python3", exact: true }).locator("code")).toHaveText("python3");
    // 3. An ask: waiting, the mark stops, no seconds.
    bridge.push({ type: "approval_asked", id: "ap1", nonce: "n-ap1", tool: "bash", action: "python3 report.py", action_masked: true, reason: "r" });
    await expect(line).toHaveText("Waiting for your OK");
    await expect(page.getByRole("log").locator("svg.chela-pinch")).toHaveCount(0);
    await expect(line.locator("[aria-hidden=true]")).toHaveCount(0);
    await axeClean(page, `${scheme}: waiting`);
    // The tab's icon is the glyph alone: nothing painted behind it.
    const icon = page.locator("[data-state]").first();
    await expect(icon).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    // 4. Answered: the work and the pinch return.
    bridge.push({ type: "approval_resolved", id: "ap1", decision: "once", error: null });
    await expect(line).toHaveText(/^Running a command…/);
    await expect(marks).toHaveClass(/chela-pinch/);
    // 5. Done: no status line, no pinch, the summary row.
    bridge.push({ type: "tool_finished", id: "p", ok: true, code: "ok" });
    bridge.push({ type: "text", text: "Done." });
    bridge.push({ type: "turn_ended", stop_reason: "end_turn" });
    await expect(line).toHaveCount(0);
    await expect(page.locator("svg.chela-pinch")).toHaveCount(0);
    await expect(page.getByText(/Worked for/)).toBeVisible();
    await axeClean(page, `${scheme}: done`);
  });
}

test("reduced motion: the mark breathes twice at a floor of 0.8, and the label does not shimmer", async ({ page }) => {
  await startTask(page, "light", "reduce");
  const mark = page.getByRole("log").locator("svg.chela-pinch");
  await expect(mark).toHaveCSS("animation-name", "chela-breathe");
  await expect(mark).toHaveCSS("animation-iteration-count", "2");
  await expect(page.locator("[data-turn-status] .chela-shimmer")).toHaveCSS("background-image", "none");
  const floor = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (rule instanceof CSSKeyframesRule && rule.name === "chela-breathe") return (rule.cssRules[0] as CSSKeyframeRule).style.opacity;
      }
    }
    return null;
  });
  expect(floor).toBe("0.8");
});
