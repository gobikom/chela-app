import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #467 chat polish: a reply that streams, tool steps, the Copy row, the Skills picker, and the status-by-exception lines.
// Every wait is on an event (a frame pushed by the fake, an element appearing); none is on time. With QA467_DIR set the
// spec also saves screenshots there (the UX review); it asserts the same either way.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.QA467_DIR;
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 3, connectors: 0, skill_details: true,
  skill_list: { items: [{ name: "review:quick", source: "project_commands" }, { name: "lint", source: "project_commands" }, { name: "format", source: "project_skills" }], hidden: 0 },
};

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function axeClean(page: Page, step: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function startTask(page: Page, opts: { holdTurn?: boolean; quiet?: boolean; refusable?: boolean } = {}) {
  await page.setViewportSize({ width: 960, height: 640 });
  const bridge = await installFakeBridge(page);
  bridge.holdTurn = opts.holdTurn ?? true;
  // Installed after the fake (which replaces WebSocket): lets a test make the socket refuse a write, as a half-open one does.
  if (opts.refusable) {
    await page.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if ((window as unknown as { __refuse?: boolean }).__refuse) throw new Error("refused");
        return send.call(this, data);
      };
    });
  }
  bridge.quietTurn = opts.quiet ?? true;
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.getByRole("textbox", { name: "Message to chela" });
  await box.fill("Plan my folder");
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  // The tab showing does not mean the task socket and the held turn are ready: wait for the fake to have seen the prompt.
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
  bridge.push(INFO);
  return { bridge, box };
}

test("a reply streams in as a preview, then the final text replaces it", async ({ page }) => {
  const { bridge } = await startTask(page);
  await expect(page.locator("[data-turn-status]")).toHaveText(/^Looking into it…/);
  // The claw pinches (finger only); every other mark stays still.
  await expect(page.locator("svg.chela-pinch .chela-pinch-finger")).toHaveCSS("animation-name", "chela-pinch");
  await expect(page.locator("svg.chela-pinch")).toHaveCSS("animation-name", "none");
  await expect(page.locator("[data-brand] [data-chela-mark]")).toHaveCSS("animation-name", "none");
  await expect(page.locator("[data-brand] [data-chela-mark] path").last()).toHaveCSS("animation-name", "none");
  bridge.push({ type: "tool_started", id: "a", name: "read_file", detail: { kind: "read", subject: "notes.md" } });
  await expect(page.getByRole("list", { name: "Steps" }).getByText("Reading notes.md")).toBeVisible();
  await shot(page, "02-thinking-steps-running");
  bridge.push({ type: "text_delta", text: "First line of the plan.\nSecond line is still being wri" });
  await expect(page.getByText("First line of the plan.")).toBeVisible();
  // The status line is gone once the reply has text, but chela is still working: the author line's mark keeps pinching until the turn ends (#481).
  await expect(page.locator("[data-turn-status]")).toHaveCount(0);
  await expect(page.locator("svg.chela-pinch")).toHaveCount(1);
  await shot(page, "01-streaming-midway");
  // Not final: no Copy row while the reply is a preview.
  await expect(page.getByRole("button", { name: "Copy" })).toHaveCount(0);
  bridge.push({ type: "tool_finished", id: "a", ok: true, code: "ok" });
  bridge.push({ type: "text_delta_reset" });
  bridge.push({ type: "text", text: "The plan is ready." });
  bridge.releaseTurn();
  await expect(page.getByText("The plan is ready.")).toBeVisible();
  await expect(page.getByText("First line of the plan.")).toHaveCount(0);
  const worked = page.getByRole("button", { name: /^Worked for \d+s · 1 step/ });
  await expect(worked).toHaveAttribute("aria-expanded", "false");
  await shot(page, "03-worked-collapsed");
  await worked.click();
  await expect(worked).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("Read notes.md")).toBeVisible();
  await shot(page, "04-worked-expanded");
  await axeClean(page, "finished reply with steps");
});

test("Copy row is reachable by keyboard and shown on focus", async ({ page }) => {
  const { bridge } = await startTask(page);
  bridge.push({ type: "text", text: "The plan is ready." });
  bridge.releaseTurn();
  const copy = page.getByRole("button", { name: "Copy" }).first();
  await expect(copy).toBeAttached();
  await copy.focus();
  await expect(copy).toBeFocused();
  await expect(copy).toHaveCSS("opacity", "1");
  await shot(page, "05-copy-focused");
});

test("Stop sends an interrupt and keeps the withdrawn preview as incomplete text", async ({ page }) => {
  const { bridge } = await startTask(page);
  await expect(page.locator("[data-turn-status]")).toHaveText(/^Looking into it…/);
  bridge.push({ type: "text_delta", text: "Half a thought that never" });
  await expect(page.getByText("Half a thought that never")).toBeVisible();
  await page.getByRole("button", { name: "Stop" }).click();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "interrupt").length).toBe(1);
  bridge.push({ type: "text_delta_reset" });
  bridge.push({ type: "turn_ended", stop_reason: "interrupted" });
  await expect(page.getByText("Reply may be incomplete.")).toBeVisible();
  await expect(page.getByText("Half a thought that never")).toBeVisible();
  await expect(page.getByText("No reply — interrupted before any text.")).toHaveCount(0);
  expect(bridge.sent.filter((c) => c.type === "interrupt")).toHaveLength(1);
});

test("typing / opens the Skills picker, filters, and Enter inserts by keyboard", async ({ page }) => {
  const { bridge, box } = await startTask(page, { holdTurn: false, quiet: false });
  await expect(page.getByRole("log", { name: "Conversation" }).getByText("Plan my folder", { exact: true })).toBeVisible();
  bridge.push(INFO);
  await box.focus();
  await page.keyboard.type("/");
  const list = page.getByRole("listbox", { name: "Skills" });
  await expect(list).toBeVisible();
  await expect(list.getByRole("option")).toHaveCount(3);
  await page.keyboard.type("fo");
  await expect(list.getByRole("option")).toHaveCount(1);
  await shot(page, "07-skills-filtered");
  await axeClean(page, "skills picker open");
  await page.keyboard.press("Enter");
  await expect(list).toHaveCount(0);
  await expect(box).toHaveValue(/\/format/);
  expect(bridge.sent.filter((c) => c.type === "managed_prompt")).toHaveLength(1);
});

test("the reconnecting line appears when the socket drops", async ({ page }) => {
  const { bridge } = await startTask(page, { holdTurn: false, quiet: false });
  await expect(page.getByRole("button", { name: "Copy" }).first()).toBeAttached();
  bridge.drop();
  await expect(page.getByRole("status").filter({ hasText: "Reconnecting…" })).toBeVisible();
  await shot(page, "06-reconnecting");
});

test("reduced motion: the reply shows whole and the page stays axe-clean", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { bridge } = await startTask(page);
  await expect(page.locator("[data-turn-status]")).toHaveText(/^Looking into it…/);
  await expect(page.locator("svg.chela-pinch .chela-pinch-finger")).toHaveCSS("animation-name", "none");
  await expect(page.locator("svg.chela-pinch")).toHaveCSS("animation-name", "chela-breathe");
  // It breathes twice, then rests: not an endless loop.
  await expect(page.locator("svg.chela-pinch")).toHaveCSS("animation-iteration-count", "2");
  bridge.push({ type: "text_delta", text: "Whole line one.\nWhole line two." });
  await expect(page.getByText("Whole line one.")).toBeVisible();
  await shot(page, "08-reduced-motion");
  await axeClean(page, "reduced motion streaming");
  bridge.push({ type: "text", text: "Done." });
  bridge.releaseTurn();
});

test("a refused send shows Couldn't send with Retry, and Retry sends the same text", async ({ page }) => {
  const { bridge, box } = await startTask(page, { holdTurn: false, quiet: false, refusable: true });
  await expect(page.getByRole("button", { name: "Copy" }).first()).toBeAttached();
  await page.evaluate(() => { (window as unknown as { __refuse?: boolean }).__refuse = true; });
  await box.fill("Second question");
  await box.press("Enter");
  const alert = page.getByRole("alert").filter({ hasText: "Couldn't send." });
  await expect(alert).toBeVisible();
  await shot(page, "09-send-failed-retry");
  await axeClean(page, "send failed");
  await page.evaluate(() => { (window as unknown as { __refuse?: boolean }).__refuse = false; });
  await alert.getByRole("button", { name: "Retry" }).click();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").map((c) => c.text)).toContain("Second question");
});

test("the Welcome mark is static", async ({ page }) => {
  await installFakeBridge(page, { firstRun: true });
  await page.goto(MANAGED_ROUTE);
  const mark = page.getByRole("dialog").locator("[data-chela-mark]");
  await expect(mark).toBeVisible();
  await expect(mark).not.toHaveClass(/chela-pinch/);
  await expect(mark).toHaveCSS("animation-name", "none");
  await expect(mark.locator("path").last()).toHaveCSS("animation-name", "none");
});
