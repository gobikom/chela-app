import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, type FakeBridge } from "./fake-bridge";

// Live helper cards in the chat, their inline details and "Show in chat" from the Helpers pane (owner decision 2026-12-25: a helper's
// description, prompt, answer and a listed agent's name may show in the window; never anywhere else). Frames are the ones the bridge sends
// (contract/fixtures/synthetic/helper_details.*). Every wait is on what the page shows. With QAH2_DIR set the spec also saves screenshots there.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const SHOTS = process.env.QAH2_DIR;
const MARKER = "ac21_marker_text";
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "agent/claude-sonnet-5", provider: "claude_code",
  skills: 0, connectors: 0, skill_details: true,
};
const PROMPT_LONG = Array.from({ length: 8 }, (_, i) => `${i + 1}. Check rule ${i + 1} in src/checkout/discounts.ts ${MARKER}`).join("\n");
const ANSWER = `Found 5 open TODOs in src/checkout:\n- total.ts:42 round once at the end\n- tax.ts:9 rate is hard-coded\n${MARKER}`;

const TEXT = {
  en: {
    box: "Message to chela", tab: /^Task 1/, steps: "Steps", pane: "Task details", helpers: "Helpers",
    explore: "Explore helper", general: "General helper", running: "Running · 7 tools · last: search · ", done: "Done · 1:13", failed: "Failed",
    asked: "Asked", answer: "Answer", copy: "Copy", copied: "Copied", showAll: "Show all", showLess: "Show less", showInChat: "Show in chat",
    started: "Helper started: Find where totals are calculated", finished: "Helper finished: Find where totals are calculated", worked: /^Worked for/,
  },
  th: {
    box: "ข้อความถึง chela", tab: /^งาน 1/, steps: "ขั้นตอน", pane: "รายละเอียดงาน", helpers: "ผู้ช่วย",
    explore: "ผู้ช่วยสำรวจ", general: "ผู้ช่วยทั่วไป", running: "กำลังทำงาน · 7 เครื่องมือ · ล่าสุด: ค้นหา · ", done: "เสร็จ · 1:13", failed: "ไม่สำเร็จ",
    asked: "สิ่งที่ถูกสั่ง", answer: "คำตอบ", copy: "คัดลอก", copied: "คัดลอกแล้ว", showAll: "แสดงทั้งหมด", showLess: "แสดงน้อยลง", showInChat: "ดูในแชท",
    started: "ผู้ช่วยเริ่มทำงาน: Find where totals are calculated", finished: "ผู้ช่วยทำเสร็จ: Find where totals are calculated", worked: /^ทำงาน/,
  },
} as const;

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function axeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function startTask(page: Page, lang: "en" | "th", scheme: "dark" | "light") {
  const t = TEXT[lang];
  await page.emulateMedia({ colorScheme: scheme });
  await page.setViewportSize({ width: 1100, height: 760 });
  if (lang === "th") await page.addInitScript(() => localStorage.setItem("lang", "th"));
  const bridge = await installFakeBridge(page);
  bridge.holdTurn = true;
  bridge.quietTurn = true;
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.getByRole("textbox", { name: t.box });
  await box.fill("Check the checkout code");
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: t.tab })).toBeVisible();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
  bridge.push(INFO);
  return bridge;
}

/** Three helpers in parallel, as the bridge frames them: an `agent` tool step, then `helper_started` joined to it by `step`. */
function startHelpers(bridge: FakeBridge) {
  bridge.push({ type: "tool_started", id: "a1", name: "agent", detail: { kind: "agent" } });
  bridge.push({ type: "helper_started", helper: 0, kind: "explore", model: "agent/claude-sonnet-5", step: "a1", description: "Find where totals are calculated", prompt: "Look through src/checkout for where totals are calculated. Do not edit any file." });
  bridge.push({ type: "activity", category: "helper_started" });
  bridge.push({ type: "tool_started", id: "a2", name: "agent", detail: { kind: "agent" } });
  bridge.push({ type: "helper_started", helper: 1, kind: "custom", model: "agent/claude-sonnet-5", step: "a2", agent: "code-reviewer", description: "Review the discount rules", prompt: PROMPT_LONG });
  bridge.push({ type: "activity", category: "helper_started" });
  bridge.push({ type: "tool_started", id: "a3", name: "agent", detail: { kind: "agent" } });
  bridge.push({ type: "helper_started", helper: 2, kind: "general", model: "agent/claude-sonnet-5", step: "a3", description: "Check the docs match the code", prompt: "Open docs/checkout.md and compare each rule with the code." });
  bridge.push({ type: "activity", category: "helper_started" });
}

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["dark", "light"] as const) {
    test(`${lang} ${scheme}: parallel helper cards update live, open in place with their details, copy the answer and are found from the pane`, async ({ page, context }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const t = TEXT[lang];
      const consoleText: string[] = [];
      page.on("console", (m) => consoleText.push(m.text()));
      const bridge = await startTask(page, lang, scheme);
      startHelpers(bridge);
      const list = page.getByRole("list", { name: t.steps });
      const cards = list.locator("[data-helper-card]");
      await expect(cards).toHaveCount(3);
      const explore = list.getByRole("button", { name: new RegExp(t.explore) });
      const general = list.getByRole("button", { name: new RegExp(t.general) });
      const reviewer = list.getByRole("button", { name: /code-reviewer/ });
      await expect(explore).toContainText("Find where totals are calculated");
      await expect(reviewer).toContainText("Review the discount rules");
      await expect(explore).toHaveAttribute("aria-expanded", "false");

      // Live: each progress report changes only its own card's line.
      bridge.push({ type: "helper_progress", helper: 0, tools: 7, last: "search", elapsed_secs: 4 });
      bridge.push({ type: "helper_progress", helper: 1, tools: 12, last: "read", elapsed_secs: 5 });
      await expect(explore.locator("[data-helper-line]")).toContainText(t.running);
      await expect(reviewer.locator("[data-helper-line]")).toContainText(lang === "en" ? "12 tools · last: read" : "12 เครื่องมือ · ล่าสุด: อ่านไฟล์");
      await expect(general.locator("[data-helper-line]")).not.toContainText(lang === "en" ? "tools" : "เครื่องมือ");
      // The progress and the clock are plain text: nothing in a card is a live region; one polite line says only the start.
      expect(await list.locator("[data-helper-card] [aria-live], [data-helper-card] [role=status], [data-helper-card] [role=timer]").count()).toBe(0);
      const said = page.locator("[data-helper-announce]");
      await expect(said).toHaveText(t.started.replace("Find where totals are calculated", "Check the docs match the code"));
      bridge.push({ type: "helper_progress", helper: 0, tools: 8, last: "edit", elapsed_secs: 6 });
      await expect(explore.locator("[data-helper-line]")).toContainText(lang === "en" ? "8 tools · last: edit" : "8 เครื่องมือ · ล่าสุด: แก้ไข");
      await expect(said).toHaveText(t.started.replace("Find where totals are calculated", "Check the docs match the code"));
      await shot(page, `${lang}-${scheme}-1-running`);
      await axeClean(page, `${lang} ${scheme}: cards running`);

      // Finish the first one: it says Done, its answer is in the details; the pane row changes with it.
      bridge.push({ type: "helper_ended", helper: 0, status: "ok", duration_secs: 73 });
      bridge.push({ type: "activity", category: "helper_finished" });
      bridge.push({ type: "helper_answer", helper: 0, text: ANSWER });
      bridge.push({ type: "tool_finished", id: "a1", ok: true, code: "ok" });
      await expect(explore.locator("[data-helper-line]")).toContainText(t.done);
      await expect(said).toHaveText(t.finished);
      await explore.click();
      await expect(explore).toHaveAttribute("aria-expanded", "true");
      const details = page.locator(`[id="${await explore.getAttribute("aria-controls")}"]`);
      await expect(details).toContainText(t.asked);
      await expect(details).toContainText("Look through src/checkout");
      const answerBox = details.locator("[data-helper-answer] [tabindex], [data-helper-answer] > div").first();
      await expect(details.locator("[data-helper-answer]")).toContainText(MARKER);
      await expect(answerBox).toBeVisible();
      await expect(details.locator("dt")).toHaveCount(4);
      await expect(details.locator("dd").nth(2)).toHaveText("8");
      await shot(page, `${lang}-${scheme}-2-details`);
      await axeClean(page, `${lang} ${scheme}: details open`);

      // Copy: the clipboard gets the answer, and one polite "Copied" says so.
      await details.getByRole("button", { name: t.copy, exact: true }).click();
      await expect(details.getByText(t.copied, { exact: true })).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ANSWER);

      // A long prompt: first lines, then Show all / Show less; the toggle keeps focus.
      await reviewer.click();
      const reviewerDetails = page.locator(`[id="${await reviewer.getAttribute("aria-controls")}"]`);
      const showAll = reviewerDetails.getByRole("button", { name: t.showAll });
      await expect(showAll).toHaveAttribute("aria-expanded", "false");
      const prompt = reviewerDetails.locator(`[id="${await showAll.getAttribute("aria-controls")}"]`);
      const clamped = (await prompt.boundingBox())!.height;
      await showAll.click();
      await expect(reviewerDetails.getByRole("button", { name: t.showLess })).toBeFocused();
      expect((await prompt.boundingBox())!.height).toBeGreaterThan(clamped);
      await shot(page, `${lang}-${scheme}-3-long-prompt`);
      await reviewerDetails.getByRole("button", { name: t.showLess }).click();
      await reviewer.click();
      await expect(reviewer).toHaveAttribute("aria-expanded", "false");
      await explore.click();
      await expect(explore).toHaveAttribute("aria-expanded", "false");

      // Failed and timed out say so in words.
      bridge.push({ type: "helper_ended", helper: 1, status: "error", duration_secs: 31 });
      bridge.push({ type: "activity", category: "helper_finished" });
      bridge.push({ type: "tool_finished", id: "a2", ok: false, code: "error" });
      await expect(reviewer.locator("[data-helper-line]")).toContainText(t.failed);

      // Show in chat: the pane row finds the card, opens it and puts the keyboard on it.
      const pane = page.getByRole("complementary", { name: t.pane });
      const row = pane.getByRole("region", { name: t.helpers }).getByRole("listitem").filter({ hasText: lang === "en" ? "General helper" : "ผู้ช่วยทั่วไป" });
      await expect(row.locator("[data-helper-progress]")).toHaveCount(0); // no counts reported for this one yet
      await row.getByRole("button", { name: t.showInChat }).click();
      await expect(general).toHaveAttribute("aria-expanded", "true");
      await expect(general).toBeFocused();
      await expect(cards.nth(2)).toBeInViewport();
      await shot(page, `${lang}-${scheme}-4-show-in-chat`);
      await axeClean(page, `${lang} ${scheme}: after show in chat`);

      // The turn ends: the rows move under the summary; Show in chat opens the summary first.
      bridge.push({ type: "tool_finished", id: "a3", ok: true, code: "ok" });
      bridge.push({ type: "turn_ended", stop_reason: "done" });
      const summary = page.getByRole("button", { name: t.worked });
      await expect(summary).toBeVisible();
      // A card the person had open is still open, under the summary, which opened for it.
      await expect(list).toBeVisible();
      await expect(general).toHaveAttribute("aria-expanded", "true");
      await summary.click();
      await expect(list).toHaveCount(0);
      await row.getByRole("button", { name: t.showInChat }).click();
      await expect(page.getByRole("list", { name: t.steps })).toBeVisible();
      await expect(general).toHaveAttribute("aria-expanded", "true");
      await expect(general).toBeFocused();
      await shot(page, `${lang}-${scheme}-5-after-turn`);

      // Privacy: the model's text sat in the window only: no console line, no browser storage, nothing sent back to the bridge.
      expect(consoleText.filter((l) => l.includes(MARKER))).toEqual([]);
      const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
      expect(stored).not.toContain(MARKER);
      expect(JSON.stringify(bridge.sent)).not.toContain(MARKER);
    });
  }
}
