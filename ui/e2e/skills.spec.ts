import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// The Skills screen: grouped by chela's own source, and a details view per skill (D2), by keyboard, in both themes.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 5, connectors: 0, skill_details: true,
  skill_list: {
    items: [
      { name: "review:quick", source: "project_commands" }, { name: "lint", source: "project_commands" },
      { name: "format", source: "project_skills" }, { name: "write-tests", source: "project_skills" },
      { name: "mystery", source: "other" },
    ],
    hidden: 1,
  },
};

async function openSkills(page: Page, scheme: "light" | "dark") {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.emulateMedia({ colorScheme: scheme });
  const bridge = await installFakeBridge(page);
  bridge.skills.set("format", { status: "ok", description: "Formats the <b>staged</b> files." });
  bridge.skills.set("lint", { status: "unavailable" });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  await page.getByRole("textbox", { name: "Message to chela" }).fill("Plan my folder");
  await page.getByRole("textbox", { name: "Message to chela" }).press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  bridge.push(INFO);
  await page.locator('[data-rail="skills"]').click();
  await expect(page.getByRole("heading", { level: 1, name: "Skills" })).toBeVisible();
  const panel = page.getByRole("main");
  await expect(panel.getByText("chela found 5 skills in this task's folder.")).toBeVisible();
  return { bridge, panel };
}

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: groups, details by keyboard, Back and Esc, axe-clean`, async ({ page }) => {
    const { bridge, panel } = await openSkills(page, scheme);
    const axe = async () => {
      const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
    };

    // Grouped by source: skills, then commands; "Other source" is collapsed.
    await expect(panel.getByRole("button", { name: /^Project skills/ })).toHaveAttribute("aria-expanded", "true");
    await expect(panel.getByRole("button", { name: /^Project commands/ })).toHaveAttribute("aria-expanded", "true");
    await expect(panel.getByRole("button", { name: /^Other source/ })).toHaveAttribute("aria-expanded", "false");
    await expect(panel.locator("bdi:visible")).toHaveText(["format", "write-tests", "review:quick", "lint"]);
    await expect(panel.getByText(/1 skill was not shown because its name can't be used, or the list is too long\. If it is the name, rename its file or folder/)).toBeVisible();
    await axe();

    // Keyboard: focus the row, Enter opens the details, the description is plain text.
    const row = panel.getByRole("button", { name: "format", exact: true });
    await row.focus();
    await page.keyboard.press("Enter");
    const details = page.getByRole("region", { name: "Skill details" });
    await expect(details.getByRole("heading", { name: "format" })).toBeFocused();
    await expect(details.getByText("Formats the <b>staged</b> files.")).toBeVisible();
    await expect(details.locator("b")).toHaveCount(0);
    await expect(details.getByText("Project skill", { exact: true })).toBeVisible();
    await expect(details.getByText(/\.claude\/skills\/<name>\/SKILL\.md/)).toBeVisible();
    expect(bridge.sent.filter((c) => c.type === "skill_info")).toEqual([{ type: "skill_info", id: "s1", name: "format" }]);
    await axe();

    // Back (button) returns to the row.
    await details.getByRole("button", { name: "Back to skills" }).click();
    await expect(details).toHaveCount(0);
    await expect(row).toBeFocused();

    // Esc also returns; an unreadable description is a fixed line with no detail.
    await panel.getByRole("button", { name: "lint", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(details.getByText("Couldn't read the description. Go back and open the skill again.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(details).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "lint", exact: true })).toBeFocused();

    // A skill with no description, and one from Other source (no request at all).
    await panel.getByRole("button", { name: "write-tests", exact: true }).click();
    await expect(details.getByText("No description", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await panel.getByRole("button", { name: /^Other source/ }).click();
    await panel.getByRole("button", { name: "mystery", exact: true }).click();
    await expect(details.getByText("chela didn't say where this one comes from.", { exact: true })).toBeVisible();
    await expect(details.getByText("chela didn't say where this one comes from, so the app can't read its description.")).toBeVisible();
    expect(bridge.sent.filter((c) => c.type === "skill_info").map((c) => c.name)).toEqual(["format", "lint", "write-tests"]);
    await axe();
  });
}
