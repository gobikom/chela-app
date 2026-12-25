import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// The floating "Jump to latest" pill covers the bottom 48px of the log. While it shows, the log keeps room under its last line so nothing
// sits hidden under it. Every wait is on what the page shows. With M12_DIR set the spec also saves screenshots there (the UX review).
const SHOTS = process.env.M12_DIR;
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const WORDS = {
  en: { box: "Message to chela", tab: /^Task 1/, jump: "Jump to latest", last: "Line 60 of a long reply." },
  th: { box: "ข้อความถึง chela", tab: /^งาน 1/, jump: "ไปที่ล่าสุด", last: "Line 60 of a long reply." },
} as const;

/** A task whose reply is long enough to scroll, left at the latest with the transcript in view. */
async function openLong(page: Page, lang: keyof typeof WORDS, scheme: "light" | "dark") {
  const w = WORDS[lang];
  await page.emulateMedia({ colorScheme: scheme });
  await page.setViewportSize({ width: 960, height: 640 });
  if (lang === "th") await page.addInitScript(() => localStorage.setItem("lang", "th"));
  const bridge = await installFakeBridge(page);
  bridge.holdTurn = true;
  bridge.quietTurn = true;
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.getByRole("textbox", { name: w.box });
  await box.fill("Plan my folder");
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: w.tab })).toBeVisible();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
  bridge.push({ type: "text", text: Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of a long reply.`).join("\n\n") });
  bridge.releaseTurn();
  await expect(page.getByText(w.last)).toBeVisible();
  return { w, log: page.getByRole("log"), jump: page.getByRole("button", { name: w.jump }) };
}

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`${lang} ${scheme} 960x640: with the pill showing, the last content ends above it`, async ({ page }) => {
      const { w, log, jump } = await openLong(page, lang, scheme);
      // Pinned at the latest: no pill.
      await expect(jump).toBeHidden();
      // Scroll away: the pill shows.
      await log.evaluate((el) => { el.scrollTop = 0; });
      await expect(jump).toBeVisible();
      // The person scrolls to the very end while the pill is still up. The scroll event that hides the pill is delivered at the next frame, so
      // the geometry is read in the same task that sets the position: the pill is still drawn and nothing else has moved.
      const read = () => page.evaluate((name) => {
        const log = document.querySelector('[role="log"]') as HTMLElement;
        const pill = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
        // The last thing the log holds: its last child (the last message, with its action row).
        const content = log.lastElementChild!.getBoundingClientRect().bottom;
        return { pillTop: pill?.getBoundingClientRect().top ?? null, content };
      }, w.jump);
      const atEnd = await page.evaluate((name) => {
        const log = document.querySelector('[role="log"]') as HTMLElement;
        log.scrollTop = log.scrollHeight;
        const pill = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!;
        return { pillTop: pill.getBoundingClientRect().top, content: log.lastElementChild!.getBoundingClientRect().bottom };
      }, w.jump);
      expect(atEnd.pillTop - atEnd.content, "the last content ends above the pill").toBeGreaterThan(0);
      // Following works as before: that scroll puts the log at the latest, so the pill goes, and the content does not move when it does.
      await expect(jump).toBeHidden();
      await expect.poll(() => log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(1);
      const after = await read();
      expect(Math.abs(after.content - atEnd.content), "no scroll jump when the pill hides").toBeLessThanOrEqual(1);
      await expect(page.getByText(w.last)).toBeVisible();
    });

    // The review shot and axe, in the state that used to hide the last line: scrolled to the very end with the pill still drawn.
    test(`${lang} ${scheme} 960x640: review shot with the pill up, axe clean`, async ({ page }) => {
      const { log, jump } = await openLong(page, lang, scheme);
      await log.evaluate((el) => { el.scrollTop = 0; });
      await expect(jump).toBeVisible();
      await page.evaluate(() => {
        const el = document.querySelector('[role="log"]') as HTMLElement;
        // Hold the scroll event back so the pill stays drawn at the very end of the log.
        el.addEventListener("scroll", (e) => e.stopImmediatePropagation(), { capture: true, once: true });
        el.scrollTop = el.scrollHeight;
      });
      await expect(jump).toBeVisible();
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/m1-${lang}-${scheme}.png` });
      const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), "axe with the pill up").toEqual([]);
      // The state the shot and axe read is still the one with the pill up.
      await expect(jump).toBeVisible();
    });
  }
}
