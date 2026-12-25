import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// Skills on a Claude Code model (chela#536): a chela that loads a per-turn skill there (>= 1.64.0, `skills_on_claude_code`) gets the
// picker, the skill prompt and the Skills page hint as on any other model; an older one keeps them hidden. Every wait is on what the
// page shows. With SHOTS_H1 set the spec also saves screenshots there.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.SHOTS_H1;
const info = (capable: boolean) => ({
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "agent/claude-sonnet-5", provider: "claude_code",
  skills: 3, connectors: 0, skill_details: true, skill_prompts: true, ...(capable && { skills_on_claude_code: true }),
  skill_list: { items: [{ name: "format", source: "project_skills" }, { name: "review:quick", source: "project_commands" }], hidden: 0 },
});

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function start(page: Page, capable: boolean, scheme: "light" | "dark") {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: scheme });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.getByRole("textbox", { name: "Message to chela" });
  await box.fill("Plan my folder");
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
  bridge.push(info(capable));
  return { bridge, box };
}

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: a Claude Code model with a chela that loads skills there gets the picker, a skill prompt and the Skills hint`, async ({ page }) => {
    const { bridge, box } = await start(page, true, scheme);
    bridge.holdTurn = true;
    bridge.quietTurn = true;
    await box.fill("/for");
    await expect(page.getByRole("option", { name: "/format" })).toBeVisible();
    await shot(page, `composer-on-${scheme}`);
    await box.press("Enter");
    await expect(box).toHaveValue("/format ");
    await box.pressSequentially("src/app");
    await box.press("Enter");
    await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(2);
    expect(bridge.sent.filter((c) => c.type === "managed_prompt")[1]).toMatchObject({ type: "managed_prompt", text: "src/app", skill: "format" });

    await page.locator('[data-rail="skills"]').click();
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1, name: "Skills" })).toBeVisible();
    await expect(main.getByText("chela found 3 skills in this task's folder.")).toBeVisible();
    await expect(main.getByText("With Claude Code models, skills come from Claude Code.")).toHaveCount(0);
    await expect(main.getByRole("heading", { name: "Use a skill" })).toBeVisible();
    await shot(page, `skills-page-on-${scheme}`);
    const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  });

  test(`${scheme}: a Claude Code model with an older or unknown chela keeps the picker and the skill prompt hidden`, async ({ page }) => {
    const { bridge, box } = await start(page, false, scheme);
    bridge.holdTurn = true;
    bridge.quietTurn = true;
    await box.fill("/for");
    // The list never opens: wait on the chip that is on screen, then on the message box value.
    await expect(page.locator("[data-chip=skills]")).toBeVisible();
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await shot(page, `composer-off-${scheme}`);
    await box.fill("/format src/app");
    await box.press("Enter");
    await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(2);
    const second = bridge.sent.filter((c) => c.type === "managed_prompt")[1]!;
    expect(second).toMatchObject({ type: "managed_prompt", text: "/format src/app" });
    expect(second).not.toHaveProperty("skill");

    await page.locator('[data-rail="skills"]').click();
    const main = page.getByRole("main");
    await expect(main.getByText("With Claude Code models, skills come from Claude Code.")).toBeVisible();
    await expect(main.getByRole("heading", { name: "Use a skill" })).toHaveCount(0);
    await shot(page, `skills-page-off-${scheme}`);
    const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  });
}
