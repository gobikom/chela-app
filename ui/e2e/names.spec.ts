import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #222 / #224: the Skills screen lists chela's skill names, grouped (skills.spec.ts covers its details);
// the Instructions screen shows its loaded layers (fixed labels only).
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 3, connectors: 1,
  skill_list: { items: [{ name: "review:quick", source: "project_commands" }, { name: "format", source: "project_skills" }], hidden: 1 },
  instructions: [{ kind: "claude", loaded: true, file_count: 1 }, { kind: "codex", loaded: false, file_count: 0, deduplicated: true }, { kind: "chela", loaded: false, file_count: 0, deduplicated: false }, { kind: "folder", loaded: true, file_count: 2 }],
};

test("skill names show grouped, and the loaded instruction layers show", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.emulateMedia({ colorScheme: "light" });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  await page.getByRole("textbox", { name: "Message to chela" }).fill("Plan my folder");
  await page.getByRole("textbox", { name: "Message to chela" }).press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  bridge.push(INFO);
  await page.getByRole("button", { name: "Customize", exact: true }).click();

  await page.getByRole("tab", { name: "Skills", exact: true }).click();
  const skills = page.getByRole("tabpanel", { name: "Skills" });
  await expect(skills.getByText("chela found 3 skills in this task's folder.")).toBeVisible();
  await expect(skills.getByRole("button", { name: /^Project skills/ })).toHaveAttribute("aria-expanded", "true");
  await expect(skills.locator("bdi")).toHaveText(["format", "review:quick"]);

  await page.getByRole("tab", { name: "Instructions", exact: true }).click();
  const instructions = page.getByRole("tabpanel", { name: "Instructions" });
  await expect(instructions.getByRole("heading", { name: "Loaded for this task" })).toBeVisible();
  await expect(instructions.getByText("Claude instructions (CLAUDE.md)")).toBeVisible();
  await expect(instructions.locator("code")).toHaveText("~/.chela/instructions.md");
  await expect(instructions.getByText("Not loaded · Same content as another layer")).toBeVisible();
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
});
