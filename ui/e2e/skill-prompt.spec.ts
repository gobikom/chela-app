import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// Picking a skill in the message box sends it as a skill (the `skill` field), and chela's `skill_loaded` shows as a
// "Loaded skill" step that opens to the description and leads to the Skills page. Frames are the ones the bridge sends
// (bridge/src/session.rs). Every wait is on what the page shows. With SHOTS_H1 set the spec also saves screenshots there.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.SHOTS_H1;
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 3, connectors: 0, skill_details: true, skill_prompts: true,
  skill_list: { items: [{ name: "format", source: "project_skills" }, { name: "review:quick", source: "project_commands" }, { name: "mystery", source: "other" }], hidden: 0 },
};
const LOADED = (name: string) => [
  { type: "tool_started", id: "skill_loaded-1", name: "skill_loaded", detail: { kind: "skill", subject: name } },
  { type: "tool_finished", id: "skill_loaded-1", ok: true, code: "ok" },
];

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

for (const [lang, scheme] of [["en", "light"], ["en", "dark"], ["th", "light"], ["th", "dark"]] as const) {
  test(`${lang} ${scheme}: a chosen skill is sent as a skill; "Loaded skill" opens to its description and leads to Skills; a refusal is one fixed line`, async ({ page }) => {
    const th = lang === "th";
    if (th) await page.addInitScript(() => localStorage.setItem("lang", "th"));
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 900 });
    const bridge = await installFakeBridge(page);
    bridge.skills.set("format", { status: "ok", description: "Formats the <b>staged</b> files, then checks them." });
    await page.goto(MANAGED_ROUTE);
    await page.locator('[data-task-action="new"]').first().click();
    const box = page.getByRole("textbox", { name: th ? "ข้อความถึง chela" : "Message to chela" });
    await box.fill("Plan my folder");
    await box.press("Enter");
    await expect(page.getByRole("tab", { name: th ? /^งาน 1/ : /^Task 1/ })).toBeVisible();
    await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
    bridge.push(INFO);

    // Pick the skill from the list with the keyboard, then type its arguments.
    bridge.holdTurn = true;
    bridge.quietTurn = true;
    await box.fill("/for");
    const option = page.getByRole("option", { name: "/format" });
    await expect(option).toBeVisible();
    await box.press("Enter");
    await expect(box).toHaveValue("/format ");
    await box.pressSequentially("src/app");
    await box.press("Enter");
    await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(2);
    const prompts = bridge.sent.filter((c) => c.type === "managed_prompt");
    expect(prompts[1]).toMatchObject({ type: "managed_prompt", text: "src/app", skill: "format" });
    expect(prompts[0]).not.toHaveProperty("skill");
    // The bubble shows what was typed.
    await expect(page.getByText("/format src/app", { exact: true })).toBeVisible();

    // chela's skill_loaded arrives as the turn's first step.
    for (const frame of LOADED("format")) bridge.push(frame);
    const row = page.getByRole("button", { name: th ? "โหลดสกิล: format" : "Loaded skill: format" });
    await expect(row).toHaveAttribute("aria-expanded", "false");
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(row).toHaveAttribute("aria-expanded", "true");
    const steps = page.getByRole("list", { name: th ? "ขั้นตอน" : "Steps" });
    await expect(steps.getByText("Formats the <b>staged</b> files, then checks them.")).toBeVisible();
    await expect(steps.locator("b")).toHaveCount(0);
    await steps.getByRole("button", { name: th ? "เปิดในหน้าสกิล" : "Open in Skills" }).scrollIntoViewIfNeeded();
    await shot(page, `loaded-skill-${lang}-${scheme}`);
    const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);

    // "Open in Skills" shows the Skills page with this skill's details.
    await steps.getByRole("button", { name: th ? "เปิดในหน้าสกิล" : "Open in Skills" }).click();
    await expect(page.getByRole("heading", { level: 1, name: th ? "สกิล" : "Skills" })).toBeVisible();
    const details = page.getByRole("region", { name: th ? /./ : "Skill details" });
    await expect(details.getByRole("heading", { name: "format" })).toBeVisible();
    await expect(details.getByText("Formats the <b>staged</b> files, then checks them.")).toBeVisible();

    // Back on the task: the turn ends and the thread is left as it is.
    await page.locator('[data-rail="tasks"]').click();
    bridge.push({ type: "turn_ended", stop_reason: "done" });

    // A fresh skill prompt that chela refuses (unknown_skill) before any turn: the bubble stays, one fixed line names the skill
    // the message asked for, there are no steps, and the box is usable again.
    bridge.holdTurn = false;
    bridge.quietTurn = false;
    bridge.refuse = "unknown_skill";
    await box.fill("/review:quick now");
    await box.press("Escape");
    await box.press("Enter");
    await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(3);
    expect(bridge.sent.filter((c) => c.type === "managed_prompt")[2]).toMatchObject({ text: "now", skill: "review:quick" });
    await expect(page.getByText("/review:quick now", { exact: true })).toBeVisible();
    const note = page.getByRole("status").filter({ hasText: th ? "chela ไม่มีสกิล review:quick ในงานนี้" : "chela doesn't have the review:quick skill in this task" });
    await expect(note).toBeVisible();
    // No turn ran: nothing is running, and the earlier turn's summary is still the one step it had.
    await expect(page.locator('[data-turn-steps="running"]')).toHaveCount(0);
    await expect(page.locator('[data-turn-steps="done"]')).toHaveCount(1);
    await expect(page.locator('[data-turn-steps="done"]')).toContainText(th ? "1 ขั้นตอน" : "1 step");
    await shot(page, `unknown-skill-${lang}-${scheme}`);
    bridge.refuse = null;
    await box.fill("then a normal message");
    await box.press("Enter");
    await expect(page.getByText("then a normal message", { exact: true })).toBeVisible();
    await expect(note).toHaveCount(0);
  });
}

test("a typed /name that is not a listed skill goes as plain text", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.getByRole("textbox", { name: "Message to chela" });
  await box.fill("Plan my folder");
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  bridge.push(INFO);
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
  await box.fill("/nothing here");
  await box.press("Escape");
  await box.press("Enter");
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(2);
  expect(bridge.sent.filter((c) => c.type === "managed_prompt")[1]).toEqual({ type: "managed_prompt", prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), id: 2, text: "/nothing here" });
  // A hand-typed listed name with no picker is a skill all the same, and with nothing after it the text is empty.
  await box.fill("/review:quick");
  await box.press("Escape");
  await box.press("Enter");
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(3);
  // The saved copy keeps what the person typed, even though the wire text is empty.
  expect(bridge.sent.filter((c) => c.type === "managed_prompt")[2]).toEqual({ type: "managed_prompt", prompt_id: expect.stringMatching(/^[a-f0-9]{32}$/), id: 3, text: "", skill: "review:quick", shown: { text: "/review:quick" } });
});
