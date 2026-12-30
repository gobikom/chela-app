import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

const LABELS = {
  en: { input: "Message to chela", jump: "Jump to latest", running: "Latest output (may be late or incomplete)", ended: "Seen while it ran (may be incomplete)" },
  th: { input: "ข้อความถึง chela", jump: "ไปที่ล่าสุด", running: "ผลล่าสุดที่ออกมา (อาจแสดงช้าหรือไม่ครบ)", ended: "ผลที่เห็นระหว่างทำงาน (อาจไม่ครบ)" },
} as const;

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`${lang}, ${scheme}: command output is quiet, keyboard-accessible and does not pull the reader down`, async ({ page }) => {
      const labels = LABELS[lang];
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 960, height: 640 });
      await page.addInitScript((locale) => localStorage.setItem("lang", locale), lang);
      const bridge = await installFakeBridge(page);
      bridge.holdTurn = true;
      bridge.quietTurn = true;
      await page.goto(MANAGED_ROUTE);
      await page.locator('[data-task-action="new"]').first().click();
      const input = page.getByRole("textbox", { name: labels.input });
      await input.fill("Show a command running");
      await input.press("Enter");
      await expect.poll(() => bridge.sent.some((c) => c.type === "managed_prompt")).toBe(true);
      // Put enough chat text below the steps to make the reader able to leave the bottom.
      bridge.push({ type: "text", text: Array.from({ length: 65 }, (_, i) => `Paragraph ${i + 1}.`).join("\n\n") });
      await expect(page.getByText("Paragraph 65.")).toBeVisible();
      // This fake sits at the WebSocket boundary: the bridge has already joined chela's new lines into the whole tail.
      bridge.push({ type: "tool_started", id: "b", name: "bash", detail: { kind: "command", subject: "printf" }, command: "printf 'example'" });
      const row = page.locator('li[data-step="running"]').filter({ hasText: "printf" });
      const button = row.getByRole("button");
      await expect(button).toHaveAttribute("aria-expanded", "false");
      await expect(row.locator("p")).toHaveCount(0);
      bridge.push({ type: "tool_output", id: "b", lines: ["older line", "newest line"] });
      await expect(row.getByText("newest line")).toBeVisible();
      await expect(row.getByText("older line")).toHaveCount(0);
      const tags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
      expect((await new AxeBuilder({ page }).withTags(tags).analyze()).violations).toEqual([]);
      await button.press("Enter");
      const box = row.getByRole("region", { name: labels.running });
      await expect(box).toHaveText("older line newest line");
      await page.keyboard.press("Tab");
      await expect(box).toBeFocused();
      const caption = row.getByText(labels.running, { exact: true });
      await expect(caption).toBeVisible();
      const [captionBounds, boxBounds] = await Promise.all([caption.boundingBox(), box.boundingBox()]);
      const ringOutset = await box.evaluate((el) => {
        const style = getComputedStyle(el);
        return parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      });
      expect(ringOutset).toBeGreaterThan(0);
      expect(boxBounds!.y - (captionBounds!.y + captionBounds!.height)).toBeGreaterThan(ringOutset);
      const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(tags).analyze();
      expect([...passes, ...incomplete, ...violations].map((rule) => rule.id)).toContain("color-contrast");
      expect(violations.map((rule) => rule.id)).toEqual([]);

      // Stop following the bottom before sending more snapshots.
      const log = page.getByRole("log");
      await log.evaluate((el) => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); });
      await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await log.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
      await expect(page.getByRole("button", { name: labels.jump })).toBeVisible();
      bridge.push({ type: "tool_output", id: "b", lines: ["newest line", "two", "three"] });
      await expect(box).toHaveText("newest line two three");
      // Two frames later any scroll that the taller box could cause has run.
      expect(await log.evaluate((el) => new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(el.scrollTop)))))).toBe(0);
      bridge.push({ type: "tool_output", id: "b", lines: ["two", "three", "four"] });
      await expect(box).toHaveText("two three four");
      await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBe(0);
      // Neither new lines nor the end of the command takes the keyboard away from the box.
      await expect(box).toBeFocused();
      // The nearest live region around the box is the log itself, and it is off.
      expect(await box.evaluate((el) => {
        const live = el.closest("[aria-live], [role=status], [role=alert], [role=log]");
        return [live?.getAttribute("role"), live?.getAttribute("aria-live")];
      })).toEqual(["log", "off"]);

      bridge.push({ type: "tool_finished", id: "b", ok: true, code: "ok" });
      const finished = page.locator('li[data-step="ok"]').filter({ hasText: "printf" });
      await expect(finished.getByRole("region", { name: labels.ended })).toHaveText("two three four");
      await expect(finished.getByRole("region", { name: labels.ended })).toBeFocused();
      await finished.getByRole("button").press("Enter");
      await expect(finished.getByText("four")).toHaveCount(0);
      bridge.releaseTurn();
    });
  }
}
