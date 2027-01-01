import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// The Skills on/off switches (#225, option A) against a stub desktop host (`__TAURI_INTERNALS__.invoke`) that answers the `skills` command
// from a small in-page model of chela's list, in both themes and in English and Thai, by keyboard.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 3, connectors: 0, skill_details: true,
  skill_list: { items: [{ name: "review-pr", source: "project_skills" }, { name: "lint-fix", source: "project_commands" }], hidden: 0 },
};

type HostWindow = typeof window & {
  __TAURI_INTERNALS__?: unknown; __skillCalls: Record<string, unknown>[];
  __skillFail?: string | null; __hold?: Promise<void>; __release?: () => void;
};

async function installSkillsHost(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as HostWindow;
    w.__skillCalls = [];
    const skills = [
      { name: "review-pr", source: "project_skills", enabled: true },
      { name: "release-notes", source: "project_skills", enabled: true },
      { name: "weekly-report", source: "project_skills", enabled: false },
      { name: "deploy:staging", source: "project_commands", enabled: true },
    ];
    let unknown = ["old-importer", "legacy-report"];
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: Record<string, unknown> }) => {
        if (command !== "skills" || !args?.request) throw "unavailable";
        const request = args.request;
        w.__skillCalls.push(request);
        if (request.action === "list") return { outcome: "listed", skills, builtins: [{ name: "plan", enabled: true }, { name: "implement", enabled: true }], unknown, hidden: 2, truncated: false };
        if (w.__hold) await w.__hold;
        if (w.__skillFail) return { outcome: "refused", code: w.__skillFail };
        const row = skills.find((s) => s.name === request.name);
        if (row) {
          const changed = row.enabled !== request.enabled;
          row.enabled = request.enabled as boolean;
          return { outcome: "done", enabled: row.enabled, changed };
        }
        if (unknown.includes(request.name as string) && request.enabled === true) {
          unknown = unknown.filter((n) => n !== request.name);
          return { outcome: "done", enabled: true, changed: true };
        }
        return { outcome: "refused", code: "not_found" };
      },
    };
  });
}

async function openSwitches(page: Page, scheme: "light" | "dark") {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.emulateMedia({ colorScheme: scheme });
  await installSkillsHost(page);
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  await page.getByRole("textbox").first().fill("Plan my folder");
  await page.getByRole("textbox").first().press("Enter");
  await expect(page.getByRole("tab", { name: /^(Task|งาน) 1/ })).toBeVisible();
  bridge.push(INFO);
  await page.locator('[data-rail="skills"]').click();
  const panel = page.getByRole("main");
  await expect(panel.getByRole("switch", { name: "review-pr" })).toBeVisible();
  return { bridge, panel };
}
const calls = (page: Page) => page.evaluate(() => (window as unknown as HostWindow).__skillCalls);

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: a switch on every row, On/Off in words, builtins locked, not-installed names removable, axe-clean`, async ({ page }) => {
    const { panel } = await openSwitches(page, scheme);
    const axe = async () => {
      const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
    };
    await expect(panel.getByText("Applies in every folder")).toBeVisible();
    await expect(panel.getByRole("switch")).toHaveCount(4);
    await expect(panel.getByRole("switch", { name: "weekly-report" })).toHaveAttribute("aria-checked", "false");
    await expect(panel.getByRole("switch", { name: "weekly-report" })).toHaveAccessibleDescription("Off");
    await expect(panel.getByRole("switch", { name: "review-pr" })).toHaveAccessibleDescription("On");
    await expect(panel.getByText("Always on")).toHaveCount(2);
    await expect(panel.getByRole("button", { name: "Remove from list" })).toHaveCount(2);
    await expect(panel.getByText(/2 skills aren't shown because their names can't be used, or the list is too long, so they can't be turned on or off here\. If it is the names, rename their files or folders/)).toBeVisible();
    // No sideways scroll at 960 px.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await axe();
    expect((await calls(page))[0]).toEqual({ action: "list", folder: "~/Downloads" });

    // By keyboard: Space turns it off, focus stays on the switch, the confirmation has Undo.
    const sw = panel.getByRole("switch", { name: "review-pr" });
    await sw.focus();
    await page.keyboard.press("Space");
    await expect(sw).toHaveAttribute("aria-checked", "false");
    await expect(sw).toBeFocused();
    const status = panel.locator("[data-skill-status]");
    await expect(status).toContainText("Turned off");
    await expect(status).toContainText("New tasks won't use it, in any folder. Tasks already running are not changed.");
    expect((await calls(page)).at(-1)).toEqual({ action: "set", folder: "~/Downloads", name: "review-pr", enabled: false });
    await axe();
    await status.getByRole("button", { name: "Undo" }).click();
    await expect(sw).toHaveAttribute("aria-checked", "true");
    await expect(sw).toBeFocused();
    await expect(status).toContainText("Turned on");

    // Remove a not-installed name: it leaves the list and focus goes to the next Remove button.
    await panel.getByRole("button", { name: "Remove from list" }).first().click();
    await expect(panel.getByRole("button", { name: "Remove from list" })).toHaveCount(1);
    await expect(status).toContainText("Removed from the list");
    await expect(panel.getByRole("button", { name: "Remove from list" })).toBeFocused();
    await axe();
  });
}

test("saving state: the switch moves at once, is busy and inert for others until chela answers", async ({ page }) => {
  const { panel } = await openSwitches(page, "light");
  await page.evaluate(() => { const w = window as unknown as HostWindow; w.__hold = new Promise<void>((r) => { w.__release = r; }); });
  const sw = panel.getByRole("switch", { name: "release-notes" });
  await sw.click();
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await expect(sw).toHaveAttribute("aria-busy", "true");
  await expect(sw).toHaveAccessibleDescription("Saving…");
  // Playwright waits on an aria-disabled control, so the press is forced: the page itself must ignore it.
  await panel.getByRole("switch", { name: "deploy:staging" }).click({ force: true });
  await expect(panel.getByRole("switch", { name: "deploy:staging" })).toHaveAttribute("aria-checked", "true");
  expect((await calls(page)).filter((c) => c.action === "set")).toHaveLength(1);
  await page.evaluate(() => (window as unknown as HostWindow).__release!());
  await expect(sw).not.toHaveAttribute("aria-busy");
  await expect(panel.locator("[data-skill-status]")).toContainText("Turned off");
});

test("an error reverts the switch and says why; Try again works once the cause is gone", async ({ page }) => {
  const { panel } = await openSwitches(page, "dark");
  await page.evaluate(() => { (window as unknown as HostWindow).__skillFail = "config_locked"; });
  const sw = panel.getByRole("switch", { name: "review-pr" });
  await sw.click();
  const alert = panel.getByRole("alert");
  await expect(alert).toContainText("Couldn't turn this skill off");
  await expect(alert).toContainText("Another chela window is saving settings. Wait a moment, then try again.");
  await expect(alert).not.toContainText("review-pr");
  await expect(sw).toHaveAttribute("aria-checked", "true");
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations).toEqual([]);
  await page.evaluate(() => { (window as unknown as HostWindow).__skillFail = null; });
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await expect(alert).toHaveCount(0);
});

test("too_many says the limit and jumps to the not-installed names", async ({ page }) => {
  const { panel } = await openSwitches(page, "light");
  await page.evaluate(() => { (window as unknown as HostWindow).__skillFail = "too_many"; });
  await panel.getByRole("switch", { name: "review-pr" }).click();
  const alert = panel.getByRole("alert");
  await expect(alert).toContainText("Too many skills are turned off");
  await expect(alert).toContainText("You've turned off 256 skills");
  await alert.getByRole("button", { name: "Review names no longer installed" }).click();
  await expect(panel.getByRole("button", { name: "Remove from list" }).first()).toBeFocused();
});

test("the details view has its own switch for the same setting", async ({ page }) => {
  const { panel } = await openSwitches(page, "light");
  await panel.getByRole("button", { name: "weekly-report", exact: true }).click();
  const details = page.getByRole("region", { name: "Skill details" });
  const own = details.getByRole("switch", { name: "Use this skill" });
  await expect(own).toHaveAttribute("aria-checked", "false");
  await expect(own).toHaveAccessibleDescription("Off in every folder. chela won't use it in new tasks.");
  await own.click();
  await expect(own).toHaveAttribute("aria-checked", "true");
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations).toEqual([]);
  await details.getByRole("button", { name: "Back to skills" }).click();
  await expect(panel.getByRole("switch", { name: "weekly-report" })).toHaveAttribute("aria-checked", "true");
});

test("Thai: the words, the switch and the notice are Thai, axe-clean", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lang", "th"));
  const { panel } = await openSwitches(page, "light");
  await expect(panel.getByText("มีผลกับทุกโฟลเดอร์")).toBeVisible();
  await expect(panel.getByRole("switch", { name: "weekly-report" })).toHaveAccessibleDescription("ปิด");
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations).toEqual([]);
});

test("without a desktop host (older chela or plain web) there is no switch and the read-only list stays", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  await page.getByRole("textbox", { name: "Message to chela" }).fill("Plan my folder");
  await page.getByRole("textbox", { name: "Message to chela" }).press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  bridge.push(INFO);
  await page.locator('[data-rail="skills"]').click();
  await expect(page.getByRole("main").getByRole("button", { name: "review-pr", exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("switch")).toHaveCount(0);
});
