import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, type FakeBridge } from "./fake-bridge";

// QA5 follow-ups: a skipped repeat gets one fixed line (F2); a refusal does not move the earlier turn's "Worked for" summary (F3); at a small
// window the refusal line keeps the just-sent message whole (F4). Frames are the ones the bridge sends. Every wait is on what the page shows.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 2, connectors: 0, skill_details: true, skill_prompts: true,
  skill_list: { items: [{ name: "format", source: "project_skills" }, { name: "review:quick", source: "project_commands" }], hidden: 0 },
};
const LONG_REPLY = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} of a long reply that fills the log so that it scrolls.`).join("\n\n");

async function startTask(page: Page, options: { reply?: string; lang?: "en" | "th"; width?: number; height?: number; scheme?: "light" | "dark" } = {}) {
  const { lang = "en", width = 1280, height = 900, scheme = "light" } = options;
  if (lang === "th") await page.addInitScript(() => localStorage.setItem("lang", "th"));
  await page.emulateMedia({ colorScheme: scheme });
  await page.setViewportSize({ width, height });
  const bridge = await installFakeBridge(page, options.reply === undefined ? {} : { reply: options.reply });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.getByRole("textbox", { name: lang === "th" ? "ข้อความถึง chela" : "Message to chela" });
  await box.fill("Plan my folder");
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: lang === "th" ? /^งาน 1/ : /^Task 1/ })).toBeVisible();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
  bridge.push(INFO);
  return { bridge, box };
}

const prompts = (bridge: FakeBridge) => bridge.sent.filter((c) => c.type === "managed_prompt").length;

for (const [lang, line] of [
  ["en", "You sent this same message a moment ago, so it was skipped. Change the wording a little to send it again."],
  ["th", "คุณเพิ่งส่งข้อความนี้ไปเมื่อสักครู่ จึงข้ามไป ลองเปลี่ยนถ้อยคำเล็กน้อยแล้วส่งอีกครั้ง"],
] as const) {
  test(`${lang}: a repeated message chela skips gets one fixed line after its bubble, no empty reply, and the next message clears it`, async ({ page }) => {
    const { bridge, box } = await startTask(page, { lang });
    bridge.duplicate = true;
    await box.fill("yes");
    await box.press("Enter");
    await expect.poll(() => prompts(bridge)).toBe(2);
    const note = page.getByRole("status").filter({ hasText: line });
    await expect(note).toBeVisible();
    await expect(page.getByText("yes", { exact: true })).toBeVisible();
    // No turn ran: nothing is running, no reply was made up for it, and the reply to the first message is still the only one.
    await expect(page.locator('[data-turn-steps="running"]')).toHaveCount(0);
    await expect(page.getByText("I made a short plan for your folder.")).toHaveCount(1);
    const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
    bridge.duplicate = false;
    await box.fill("yes, with new wording");
    await box.press("Enter");
    await expect(page.getByText("yes, with new wording", { exact: true })).toBeVisible();
    await expect(note).toHaveCount(0);
  });
}

test("a skill refusal keeps the earlier turn's 'Worked for' summary under its own reply (its position, not only its count)", async ({ page }) => {
  const { bridge, box } = await startTask(page);
  // A turn of its own with one step, so there is a summary to watch.
  bridge.holdTurn = true;
  bridge.quietTurn = true;
  await box.fill("Read the file");
  await box.press("Enter");
  await expect.poll(() => prompts(bridge)).toBe(2);
  bridge.push({ type: "tool_started", id: "t1", name: "read_file", detail: { kind: "read", subject: "a.txt" } });
  bridge.push({ type: "tool_finished", id: "t1", ok: true, code: "ok" });
  bridge.push({ type: "text", text: "Here is what the file says." });
  bridge.releaseTurn();
  const summary = page.getByRole("button", { name: /^Worked for/ });
  await expect(summary).toBeVisible();
  const reply = page.getByText("Here is what the file says.", { exact: true });
  const y = async (locator: ReturnType<Page["locator"]>) => (await locator.boundingBox())!.y;
  const before = await y(summary);
  expect(before).toBeLessThan(await y(reply));
  // The next message is refused before any turn.
  bridge.holdTurn = false;
  bridge.quietTurn = false;
  bridge.refuse = "unknown_skill";
  await box.fill("/review:quick now");
  await box.press("Escape");
  await box.press("Enter");
  await expect.poll(() => prompts(bridge)).toBe(3);
  const refused = page.getByText("/review:quick now", { exact: true });
  await expect(refused).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "chela doesn't have the review:quick skill in this task" })).toBeVisible();
  await expect(summary).toHaveCount(1);
  // Still above its own reply, which is above the refused bubble; the summary did not move to the refused message.
  expect(await y(summary)).toBe(before);
  expect(await y(summary)).toBeLessThan(await y(reply));
  expect(await y(reply)).toBeLessThan(await y(refused));
});

for (const [lang, refusal] of [["en", "chela doesn't have the review:quick skill in this task"]] as const) {
  // English only: its refusal line wraps to two lines at this width, which is what cuts the bubble; the Thai line is one line and never did.
  test(`${lang}: at 960x640 a refusal line keeps the just-sent message whole and the view at the latest`, async ({ page }) => {
    const { bridge, box } = await startTask(page, { reply: LONG_REPLY, lang, width: 960, height: 640 });
    await expect(page.getByText("Paragraph 30 of a long reply", { exact: false })).toBeVisible();
    // As with a real chela, the message shows first and the refusal line comes after it, when the view is already at the latest.
    bridge.refuse = "unknown_skill";
    bridge.holdAnswer = true;
    await box.fill("/review:quick now");
    await box.press("Escape");
    await box.press("Enter");
    await expect.poll(() => prompts(bridge)).toBe(2);
    const refused = page.getByText("/review:quick now", { exact: true });
    await expect(refused).toBeVisible();
    const log = page.getByRole("log");
    await expect.poll(() => log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBe(0);
    // Read the geometry in the very change that shows the line (a mutation callback runs after React's commit and before the next paint), so a later
    // scroll that happens to repair it cannot hide a view left cut in half.
    await page.evaluate(([text, words]) => {
      const win = window as unknown as { __geo?: { bubble: [number, number]; log: [number, number] } };
      const read = () => {
        const bubble = [...document.querySelectorAll("div")].find((el) => el.textContent === text && el.querySelector("div") === null);
        const log = document.querySelector('[role="log"]');
        if (!bubble || !log || win.__geo) return;
        if (![...document.querySelectorAll('[role="status"]')].some((el) => el.textContent?.includes(words!))) return;
        const [b, l] = [bubble.getBoundingClientRect(), log.getBoundingClientRect()];
        win.__geo = { bubble: [b.top, b.bottom], log: [l.top, l.bottom] };
      };
      new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true });
    }, ["/review:quick now", refusal]);
    bridge.releaseAnswer();
    await expect(page.getByRole("status").filter({ hasText: refusal })).toBeVisible();
    const geo = await page.evaluate(() => (window as unknown as { __geo?: { bubble: [number, number]; log: [number, number] } }).__geo);
    // The bubble sits whole inside the log the moment the line is there, and the log is at the latest (no "Jump to latest").
    expect(geo).toBeDefined();
    expect(geo!.bubble[0]).toBeGreaterThanOrEqual(geo!.log[0]);
    expect(geo!.bubble[1]).toBeLessThanOrEqual(geo!.log[1]);
    await expect(page.getByRole("button", { name: "Jump to latest" })).toBeHidden();
  });
}
