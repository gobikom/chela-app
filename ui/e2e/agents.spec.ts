import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// The Agents tab of the Skills screen: chela's own agent list grouped by source, and a read-only details view per agent,
// by keyboard, in both themes and in English and Thai. Descriptions are third-party text and stay text.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 0, connectors: 0,
  agent_list: {
    items: [
      { name: "code-reviewer", source: "project", description: "Reviews a change for bugs and unclear code. Reads only; never edits." },
      { name: "release-notes", source: "project", description: "Writes <b>release</b> notes from the merged pull requests." },
      { name: "my-researcher", source: "user", description: "Looks things up on the web and brings back short, sourced answers." },
      { name: "general-purpose", source: "built_in", description: "A general helper for any task. Can read, search, edit and run commands." },
      { name: "Explore", source: "built_in", description: "A fast, read-only helper that looks through files and returns what it found." },
    ],
    hidden: 1,
  },
};
const WORDS = {
  en: { skills: "Skills", agents: "Agents", project: /^Project agents/, user: /^Your agents/, builtIn: /^Built-in/, details: "Agent details", back: "Back to agents", hidden: "1 agent was not shown because its name can't be used." },
  th: { skills: "สกิล", agents: "เอเจนต์", project: /^เอเจนต์ของโปรเจกต์/, user: /^เอเจนต์ของคุณ/, builtIn: /^ในตัว/, details: "รายละเอียดเอเจนต์", back: "กลับไปที่เอเจนต์", hidden: "มีเอเจนต์ 1 รายการที่ไม่ได้แสดง เพราะใช้ชื่อนั้นไม่ได้" },
} as const;

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`${lang} ${scheme}: tab, groups, details by keyboard, Back and Esc, axe-clean`, async ({ page }) => {
      const w = WORDS[lang];
      await page.addInitScript((code) => localStorage.setItem("lang", code), lang);
      await page.setViewportSize({ width: 960, height: 640 });
      await page.emulateMedia({ colorScheme: scheme });
      const bridge = await installFakeBridge(page);
      await page.goto(MANAGED_ROUTE);
      await page.locator('[data-task-action="new"]').first().click();
      await page.getByRole("textbox").first().fill("Plan my folder");
      await page.getByRole("textbox").first().press("Enter");
      await expect(page.getByRole("tab", { name: /^(Task|งาน) 1/ })).toBeVisible();
      bridge.push(INFO);
      await page.locator('[data-rail="skills"]').click();
      const main = page.getByRole("main");
      await main.getByRole("tab", { name: w.agents }).click();
      await expect(main.getByRole("tab", { name: w.agents })).toHaveAttribute("aria-selected", "true");
      const axe = async () => {
        const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
      };
      const shot = async (name: string) => {
        if (process.env.H3_SHOTS) await page.screenshot({ path: `${process.env.H3_SHOTS}/${name}-${lang}-${scheme}.png` });
      };

      // Grouped by source; Built-in starts collapsed; the description is text, not markup.
      await expect(main.getByRole("button", { name: w.project })).toHaveAttribute("aria-expanded", "true");
      await expect(main.getByRole("button", { name: w.user })).toHaveAttribute("aria-expanded", "true");
      await expect(main.getByRole("button", { name: w.builtIn })).toHaveAttribute("aria-expanded", "false");
      await expect(main.locator("bdi:visible")).toHaveText(["code-reviewer", "release-notes", "my-researcher"]);
      await expect(main.getByText("Writes <b>release</b> notes from the merged pull requests.")).toBeVisible();
      await expect(main.locator("b")).toHaveCount(0);
      await expect(main.getByText(w.hidden)).toBeVisible();
      await main.getByRole("button", { name: w.builtIn }).click();
      await expect(main.locator("bdi:visible")).toHaveText(["code-reviewer", "release-notes", "my-researcher", "general-purpose", "Explore"]);
      await axe();
      await shot("list");

      // The description is text in the details too: the literal <b> shows and no element is made.
      await main.getByRole("button", { name: /^release-notes/ }).click();
      const notes = page.getByRole("region", { name: w.details });
      await expect(notes.getByText("Writes <b>release</b> notes from the merged pull requests.")).toBeVisible();
      await expect(notes.locator("b")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(notes).toHaveCount(0);

      // Keyboard: focus the row, Enter opens read-only details; nothing there starts the agent.
      const row = main.getByRole("button", { name: /^code-reviewer/ });
      await row.focus();
      await page.keyboard.press("Enter");
      const details = page.getByRole("region", { name: w.details });
      await expect(details.getByRole("heading", { name: "code-reviewer" })).toBeFocused();
      await expect(details.getByRole("button")).toHaveCount(1);
      await axe();
      await shot("detail");

      // Esc returns to the row; Back does too.
      await page.keyboard.press("Escape");
      await expect(details).toHaveCount(0);
      await expect(row).toBeFocused();
      await main.getByRole("button", { name: /^general-purpose/ }).click();
      await details.getByRole("button", { name: w.back }).click();
      await expect(details).toHaveCount(0);
      await expect(main.getByRole("button", { name: /^general-purpose/ })).toBeFocused();

      // Switching back to Skills works, and the tab keeps its roving focus.
      await main.getByRole("tab", { name: w.skills }).click();
      await expect(main.getByRole("tab", { name: w.skills })).toHaveAttribute("aria-selected", "true");
      // Nothing was sent to chela by browsing agents.
      expect(bridge.sent.filter((c) => c.type !== "prompt" && c.type !== "managed_prompt")).toEqual([]);
    });
  }
}
