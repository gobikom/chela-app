import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// "Import skill…" (#225, option A) against a stub desktop host: the choices, the sheet, importing, exists / replace, an error fixed without
// choosing again, and the new row, by keyboard, in both themes, axe-clean at each step.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 1, connectors: 0, skill_details: true, skill_list: { items: [{ name: "review-pr", source: "project_skills" }], hidden: 0 },
};

type HostWindow = typeof window & { __TAURI_INTERNALS__?: unknown; __calls: Record<string, unknown>[]; __answer?: (reply: unknown) => void };

async function installHost(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as HostWindow;
    w.__calls = [];
    const skills = [{ name: "review-pr", source: "project_skills", enabled: true }];
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: Record<string, unknown> }) => {
        if (command !== "skills" || !args?.request) throw "unavailable";
        const request = args.request;
        w.__calls.push(request);
        if (request.action === "list") return { outcome: "listed", skills, builtins: [], unknown: [], hidden: 0, truncated: false };
        if (request.action === "import_support") return { outcome: "import_support", supported: true };
        if (request.action === "pick") return { outcome: "picked", pick: 1, label: "review-pr" };
        // Each import waits until the test answers it.
        const reply = (await new Promise<unknown>((resolve) => { w.__answer = resolve; })) as { outcome: string };
        if (reply.outcome === "imported") skills.push({ name: request.name as string, source: "project_skills", enabled: true });
        return reply;
      },
    };
  });
}
const answer = (page: Page, reply: unknown) => page.evaluate((r) => (window as unknown as HostWindow).__answer!(r), reply);

async function open(page: Page, scheme: "light" | "dark") {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await installHost(page);
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  await page.getByRole("textbox").first().fill("Plan my folder");
  await page.getByRole("textbox").first().press("Enter");
  await expect(page.getByRole("tab", { name: /^(Task|งาน) 1/ })).toBeVisible();
  bridge.push(INFO);
  await page.locator('[data-rail="skills"]').click();
  return page.getByRole("main");
}

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: import a skill folder, by keyboard, axe-clean at each step`, async ({ page }, info) => {
    const panel = await open(page, scheme);
    const axe = async (step: string) => {
      const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      expect(violations.map((v) => `${step} ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
      await page.screenshot({ path: info.outputPath(`${step}.png`) });
    };
    const trigger = panel.getByRole("button", { name: "Import skill…" });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: /^Choose a folder…/ })).toBeFocused();
    await axe("1-choices");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");

    const sheet = page.getByRole("dialog", { name: "Import a skill" });
    const name = sheet.getByRole("textbox", { name: "Name" });
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("review-pr");
    await axe("2-sheet");
    await name.fill("Review PR");
    await page.keyboard.press("Enter");
    await expect(sheet.getByRole("alert")).toContainText("This name can't be used.");
    await axe("3-bad-name");
    await name.fill("review-pr");
    await page.keyboard.press("Enter");
    const go = sheet.getByRole("button", { name: "Importing…" });
    await expect(go).toBeFocused();
    await expect(go).toHaveAttribute("aria-busy", "true");
    await axe("4-importing");

    await answer(page, { outcome: "import_refused", code: "exists" });
    await expect(sheet.getByRole("button", { name: "Use another name" })).toBeFocused();
    await axe("5-exists");
    await sheet.getByRole("button", { name: "Replace…" }).click();
    await expect(page.getByRole("dialog", { name: "Replace the existing skill?" }).getByRole("button", { name: "Keep the old one" })).toBeFocused();
    await axe("6-confirm");
    await page.keyboard.press("Escape");
    await sheet.getByRole("button", { name: "Use another name" }).click();
    await name.fill("review-two");
    await page.keyboard.press("Enter");
    await answer(page, { outcome: "import_refused", code: "io_error" });
    await expect(sheet.getByRole("button", { name: "Try again" })).toBeFocused();
    await axe("7-error");
    await page.keyboard.press("Enter");
    await answer(page, { outcome: "imported", files: 2, replaced: false, enabled: true });

    await expect(sheet).toHaveCount(0);
    await expect(panel.locator("[data-import-status]")).toContainText("Skill imported · review-two");
    const row = panel.locator("[data-imported]");
    await expect(row).toContainText("New");
    await expect(row).toContainText("2 files");
    await expect(row.locator('[data-row="review-two"]')).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await axe("8-done");
    const calls = await page.evaluate(() => (window as unknown as HostWindow).__calls);
    expect(calls.filter((c) => c.action === "pick")).toEqual([{ action: "pick", kind: "folder" }]);
    expect(calls.filter((c) => c.action === "import").at(-1)).toEqual({ action: "import", folder: "~/Downloads", pick: 1, name: "review-two", replace: false });
  });
}
