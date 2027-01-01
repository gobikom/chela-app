import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #476: what a step row says (real verbs, the command behind a row, why a call failed), the composer chip letter, the
// signed-in card and the one-line "Jump to latest". Frames are the ones the bridge sends (contract/fixtures/synthetic/tool_detail.*).
// Every wait is on what the page shows. With QA476_DIR set the spec also saves screenshots there (the UX review); it asserts the same either way.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.QA476_DIR;
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 0, connectors: 0, skill_details: true,
};
// The bridge masks assignment values before the text leaves it (bridge/src/command_mask.rs).
const COMMAND = "API_KEY=•••• git commit -m 'Fix the report'\n  --amend";

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function axeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function startTask(page: Page, scheme: "dark" | "light") {
  await page.emulateMedia({ colorScheme: scheme });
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
  test(`${scheme}: rows read as real verbs, a command row opens to its command, a failure says why, and the count matches the rows`, async ({ page }) => {
    const bridge = await startTask(page, scheme);
    bridge.push({ type: "tool_started", id: "r", name: "read_files", detail: { kind: "read", count: 3 } });
    bridge.push({ type: "tool_finished", id: "r", ok: true, code: "ok" });
    bridge.push({ type: "tool_started", id: "w", name: "http_fetch", detail: { kind: "web", subject: "example.com" } });
    bridge.push({ type: "tool_finished", id: "w", ok: true, code: "ok" });
    bridge.push({ type: "tool_started", id: "p", name: "bash", detail: { kind: "command", subject: "python3" }, command: "python3 report.py --month 2026-12" });
    bridge.push({ type: "tool_finished", id: "p", ok: true, code: "ok" });
    bridge.push({ type: "tool_started", id: "g", name: "bash", detail: { kind: "command", subject: "git" }, command: COMMAND });
    bridge.push({ type: "tool_finished", id: "g", ok: false, code: "exit", exit: 2 });
    bridge.push({ type: "tool_started", id: "n", name: "bash", detail: { kind: "command", subject: "npm" }, command: "npm test" });
    bridge.push({ type: "tool_finished", id: "n", ok: false, code: "timeout" });
    bridge.push({ type: "tool_started", id: "b", name: "read_file", detail: { kind: "read", subject: "secrets.env" } });
    bridge.push({ type: "tool_finished", id: "b", ok: false, code: "blocked" });
    const list = page.getByRole("list", { name: "Steps" });
    await expect(list.getByText("Read 3 files")).toBeVisible();
    await expect(list.getByText("Fetched example.com")).toBeVisible();
    await expect(list.getByRole("button", { name: "Ran a command python3", exact: true }).locator("code")).toHaveText("python3");
    await expect(list.getByRole("button", { name: "Command failed (timed out) npm", exact: true }).locator("code")).toHaveText("npm");
    await expect(list.getByText("Couldn't read secrets.env · blocked by Safety")).toBeVisible();
    await expect(page.getByText("Used a tool")).toHaveCount(0);
    // The command row: a button, closed by default, opened by click and by Enter, with the whole command as text.
    const row = list.getByRole("button", { name: "Command failed (exit 2) git", exact: true });
    await expect(row.locator("code")).toHaveText("git");
    await expect(row).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText("--amend")).toHaveCount(0);
    await row.click();
    await expect(row).toHaveAttribute("aria-expanded", "true");
    const command = page.locator(`[id="${await row.getAttribute("aria-controls")}"]`);
    await expect(command).toHaveText(COMMAND);
    await shot(page, `steps-open-${scheme}`);
    await axeClean(page, `${scheme}: command row open`);
    await row.press("Enter");
    await expect(row).toHaveAttribute("aria-expanded", "false");
    await row.press("Enter");
    await expect(row).toHaveAttribute("aria-expanded", "true");
    await row.press("Enter");
    // A row with no command text is plain, not a button.
    await expect(list.getByRole("button", { name: "Fetched example.com" })).toHaveCount(0);
    // The turn ends: the count is the rows shown (bookkeeping tools never arrive, so they are not counted), the failures are named.
    bridge.push({ type: "text", text: "Done." });
    bridge.releaseTurn();
    const worked = page.getByRole("button", { name: /^Worked for \d+s · 6 steps · 3 failed/ });
    await expect(worked).toHaveAttribute("aria-expanded", "false");
    await shot(page, `steps-done-${scheme}`);
    await worked.click();
    await expect(page.getByRole("list", { name: "Steps" }).getByRole("listitem")).toHaveCount(6);
    await axeClean(page, `${scheme}: steps after the turn`);
  });

  test(`${scheme}: the composer chip letter is the Settings card letter, and a signed-in card hides Terminal steps behind Sign in again`, async ({ page }) => {
    await startTask(page, scheme);
    // The model chip of the task: the Settings letter for ChatGPT, not the first letter of its name.
    const chip = page.locator('[data-chip="task-model"] [data-provider-tile]');
    await expect(chip).toHaveAttribute("data-letter", "G");
    await shot(page, `chip-${scheme}`);
    await page.locator('[data-rail="settings"]').click();
    const panel = page.getByRole("tabpanel");
    const chatgpt = panel.getByRole("listitem").filter({ hasText: "ChatGPT" }).first();
    await expect(chatgpt.locator("span[aria-hidden='true']").first()).toHaveText("G");
    // Not signed in (or not checkable here): the how-to stays visible as before.
    await expect(chatgpt.getByText("chela login codex")).toBeVisible();
    await expect(chatgpt.getByRole("button", { name: "Sign in again" })).toHaveCount(0);
  });
}

for (const scheme of ["dark", "light"] as const) {
test(`${scheme}: a signed-in subscription card shows Sign in again, closed; opening it shows the Terminal command`, async ({ page }) => {
  await page.emulateMedia({ colorScheme: scheme });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => {
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: { action?: string } }) => {
        if (command !== "ai_services") throw "unavailable";
        if (args?.request?.action !== "status") return { outcome: "failed" };
        return {
          outcome: "status", keys: true, checkable: true, live: true, problem: null, notice: null, saved: [],
          services: [{ provider: "chatgpt", state: "signed_in" }, { provider: "grok", state: "needs_sign_in" }, { provider: "anthropic", state: "not_set_up" }, { provider: "openai", state: "not_set_up" }],
        };
      },
    };
  });
  await installFakeBridge(page, { catalog: true });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="settings"]').click();
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByText("Signed in", { exact: true })).toBeVisible();
  const chatgpt = panel.getByRole("listitem").filter({ hasText: "ChatGPT" }).first();
  const again = chatgpt.getByRole("button", { name: "Sign in again" });
  await expect(again).toHaveAttribute("aria-expanded", "false");
  await expect(chatgpt.getByText("chela login codex")).toHaveCount(0);
  // Grok still needs sign-in: its steps stay in view.
  const grok = panel.getByRole("listitem").filter({ hasText: "Grok" }).first();
  await expect(grok.getByText("chela login grok")).toBeVisible();
  await shot(page, `settings-signed-in-closed-${scheme}`);
  await axeClean(page, `${scheme}: settings signed-in card closed`);
  await again.click();
  await expect(again).toHaveAttribute("aria-expanded", "true");
  await expect(chatgpt.getByText("chela login codex")).toBeVisible();
  await shot(page, `settings-signed-in-open-${scheme}`);
  await axeClean(page, `${scheme}: settings signed-in card open`);
});
}

test("Jump to latest stays on one line", async ({ page }) => {
  const bridge = await startTask(page, "dark");
  // Enough reply to scroll: the viewport follows it, then the person scrolls up.
  bridge.push({ type: "text", text: Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of a long reply.`).join("\n\n") });
  bridge.releaseTurn();
  const log = page.getByRole("log");
  await expect(page.getByText("Line 60 of a long reply.")).toBeVisible();
  await log.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
  const jump = page.getByRole("button", { name: "Jump to latest" });
  await expect(jump).toBeVisible();
  const lineHeight = await jump.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
  const box = (await jump.boundingBox())!;
  expect(box.height).toBeLessThanOrEqual(36);
  expect(box.height).toBeLessThan(lineHeight * 2);
  await expect(jump).toHaveCSS("white-space", "nowrap");
  await shot(page, "jump-to-latest");
});

test("a hidden bookkeeping call does not stop the reply from streaming", async ({ page }) => {
  const bridge = await startTask(page, "dark");
  bridge.push({ type: "text", text: "First part. " });
  await expect(page.getByText("First part.")).toBeVisible();
  bridge.push({ type: "reply_continues" });
  bridge.push({ type: "text_delta", text: "Second part is streaming" });
  await expect(page.getByText("Second part is streaming")).toBeVisible();
});

test("commands without a program still show their state, and Stop keeps any known program separate", async ({ page }) => {
  const bridge = await startTask(page, "dark");
  const list = page.getByRole("list", { name: "Steps" });
  const startUnnamed = (id: string) => bridge.push({ type: "tool_started", id, name: "bash", detail: { kind: "command" }, command: "echo example" });
  startUnnamed("ok");
  const line = page.locator("[data-turn-status]");
  await expect(line).toHaveText(/^Running a command… \d+s$/);
  await expect(line.locator("code")).toHaveCount(0);
  const running = list.getByRole("button", { name: "Running a command", exact: true });
  await expect(running).toBeVisible();
  await expect(running.locator("code")).toHaveCount(0);
  bridge.push({ type: "tool_finished", id: "ok", ok: true, code: "ok" });
  startUnnamed("failed");
  bridge.push({ type: "tool_finished", id: "failed", ok: false, code: "exit", exit: 1 });
  startUnnamed("unknown");
  bridge.push({ type: "tool_finished", id: "unknown", ok: true, code: "unknown" });
  for (const [state, label] of [["ok", "Ran a command"], ["error", "Command failed (exit 1)"], ["unknown", "chela didn't report how this ended Command, result unknown"]]) {
    const row = list.locator(`[data-step="${state}"]`).getByRole("button", { name: label, exact: true });
    await expect(row).toBeVisible();
    await expect(row.locator("code")).toHaveCount(0);
  }

  startUnnamed("unnamed-stop");
  bridge.push({ type: "tool_started", id: "named-stop", name: "bash", detail: { kind: "command", subject: "swift" }, command: "swift build" });
  await expect(list.locator('[data-step="running"]')).toHaveCount(2);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => bridge.sent.some((c) => c.type === "interrupt")).toBe(true);
  for (const id of ["unnamed-stop", "named-stop"]) bridge.push({ type: "tool_finished", id, ok: false, code: "interrupted" });
  const stopped = list.locator('[data-step="stopped"]');
  const unnamed = stopped.getByRole("button", { name: "Stopped a command", exact: true });
  await expect(unnamed).toBeVisible();
  await expect(unnamed.locator("code")).toHaveCount(0);
  await expect(stopped.getByRole("button", { name: "Stopped a command swift", exact: true }).locator("code")).toHaveText("swift");
});

test("a step chela did not report on is a quiet dot and is not counted as failed", async ({ page }) => {
  const bridge = await startTask(page, "dark");
  bridge.push({ type: "tool_started", id: "u", name: "bash", detail: { kind: "command", subject: "python3" } });
  bridge.push({ type: "tool_finished", id: "u", ok: true, code: "unknown" });
  const list = page.getByRole("list", { name: "Steps" });
  await expect(list.getByText("Command, result unknown", { exact: true })).toBeVisible();
  await expect(list.locator('[data-step="unknown"] code')).toHaveText("python3");
  await expect(list.locator('[data-step="unknown"]')).toHaveCount(1);
  await expect(list.getByText("✗")).toHaveCount(0);
});
