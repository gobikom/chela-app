import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, type FakeBridge } from "./fake-bridge";

// B3 approval card (v6 `01-task-pending` ✂D6, `12-denied`, `11-stopped`). The fake bridge pushes the frames a Linux
// bridge sends; chela itself never asks on macOS (no approval channel), so this is the only browser check of the card.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
/** Long, odd text: one unbroken token, a path, Thai and an emoji, so wrapping is exercised. */
const ODD = `mkdir -p 2026-01 && mv ${"IMG_4012_very_long_file_name_without_any_break".repeat(12)}.jpg ~/Downloads/รูปภาพ/2026-01/ 📷`;

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  const report = violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
  expect(report, `axe at: ${step}`).toEqual([]);
}

async function expectNoHorizontalScroll(page: Page, step: string) {
  const overflow = await page.evaluate(() => {
    const main = document.querySelector("main");
    const log = document.querySelector('[role="log"]');
    return {
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      main: main ? main.scrollWidth - main.clientWidth : 0,
      log: log ? log.scrollWidth - log.clientWidth : 0,
    };
  });
  expect(overflow, `horizontal scroll at: ${step}`).toEqual({ page: 0, main: 0, log: 0 });
}

/**
 * Computed contrast inside the card: every control's boundary (its border, or its fill for the filled Allow) and its
 * keyboard focus outline against the card's own surface (the darkest and lightest point of its warn gradient over the
 * page), at least 3:1 (WCAG 1.4.11). axe only measures text.
 */
async function expectControlContrast(page: Page, step: string) {
  const card = page.locator("[data-approval-card]");
  const controls = card.getByRole("button");
  const count = await controls.count();
  expect(count, `controls in the card at: ${step}`).toBeGreaterThanOrEqual(2);
  for (let i = 0; i < count; i++) {
    const control = controls.nth(i);
    await control.focus();
    // Keyboard focus: :focus-visible needs a keyboard-origin focus.
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
    const result = await control.evaluate((el) => {
      const rgba = (value: string) => {
        const m = value.match(/rgba?\(([^)]+)\)/);
        if (!m) return null;
        const [r, g, b, a = "1"] = m[1]!.split(/[ ,/]+/).filter(Boolean);
        return [Number(r), Number(g), Number(b), Number(a)] as const;
      };
      const over = (top: readonly number[], under: readonly number[]) =>
        [0, 1, 2].map((k) => top[k]! * top[3]! + under[k]! * (1 - top[3]!));
      const lum = (c: number[]) => {
        const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const ratio = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
      // The page surface under the card: the nearest ancestor with a solid background colour.
      let node: Element | null = el.closest("[data-approval-card]")!.parentElement;
      let base = [12, 12, 12];
      while (node) {
        const c = rgba(getComputedStyle(node).backgroundColor);
        if (c && c[3] > 0) { base = over(c, [12, 12, 12]); break; }
        node = node.parentElement;
      }
      // v6 r-low: the warn tint at 6% at the top, fading to transparent.
      const surfaces = [base, over([255, 176, 32, 0.06], base)];
      const style = getComputedStyle(el);
      const fill = rgba(style.backgroundColor);
      const border = rgba(style.borderTopColor);
      // The boundary is whichever identifies the control best: its border (when drawn) or its own fill.
      const edges = [fill, border && Number.parseFloat(style.borderTopWidth) > 0 ? border : null].filter((c) => c !== null);
      const outline = style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) >= 2 ? rgba(style.outlineColor) : null;
      return {
        name: el.textContent,
        boundary: Math.max(0, ...edges.map((edge) => Math.min(...surfaces.map((s) => ratio(over(edge, s), s))))),
        focus: outline ? Math.min(...surfaces.map((s) => ratio(over(outline, s), s))) : 0,
      };
    });
    expect(result.boundary, `boundary of "${result.name}" at: ${step}`).toBeGreaterThanOrEqual(3);
    expect(result.focus, `focus outline of "${result.name}" at: ${step}`).toBeGreaterThanOrEqual(3);
  }
}

async function startTask(page: Page) {
  await page.locator('[data-task-action="new"]').click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.getByRole("button", { name: "Start task" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Message to chela" })).toBeVisible();
}

async function useThai(page: Page) {
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  await page.getByText("ไทย", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "th");
  await page.getByRole("tab", { name: /^งาน 1/ }).click();
}

const ask = (bridge: FakeBridge, id: string, tool = "bash", action = ODD) => {
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "approval_asked", id, tool, action, reason: "policy-reason-never-shown" });
};

const WORDS = {
  en: { show: "Show the actual command", hide: "Hide the actual command", allow: "Allow", deny: "Deny", stop: "Stop",
    title: "chela wants to run a command", denied: "Not done — you said no", stopped: "Stopped by you",
    tab: { need: "Needs your OK", denied: "Not done", stopped: "Stopped by you" }, sending: "Sending your answer…" },
  th: { show: "ดูคำสั่งจริง", hide: "ซ่อนคำสั่งจริง", allow: "อนุญาต", deny: "ไม่อนุญาต", stop: "หยุด",
    title: "chela ขอรันคำสั่ง", denied: "ไม่ได้ทำ — คุณไม่อนุญาต", stopped: "คุณสั่งหยุด",
    tab: { need: "รอคุณอนุญาต", denied: "ไม่ได้ทำ", stopped: "คุณสั่งหยุด" }, sending: "กำลังส่งคำตอบ…" },
} as const;

for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    test(`approval card ${lang} ${width}x${height}: collapsed, expanded, keyboard, sending, Deny, Stop — axe clean, no horizontal scroll, controls ≥3:1`, async ({ page }) => {
      const w = WORDS[lang];
      const step = (s: string) => `${s} (${lang} ${width}x${height})`;
      await page.setViewportSize({ width, height });
      const bridge = await installFakeBridge(page);
      await page.goto(MANAGED_ROUTE);
      await startTask(page);
      if (lang === "th") await useThai(page);
      const composer = page.getByRole("textbox", { name: lang === "en" ? "Message to chela" : "ข้อความถึง chela" });

      // Collapsed: fixed words only; the masked action stays behind the disclosure; no reason, ever.
      ask(bridge, "ap1");
      const card = page.getByRole("group", { name: w.title });
      await expect(card).toBeVisible();
      await expect(page.getByRole("tab", { name: new RegExp(w.tab.need) })).toBeVisible();
      await expect(page.locator("body")).not.toContainText("policy-reason-never-shown");
      await expect(page.locator("body")).not.toContainText("IMG_4012");
      await expectAxeClean(page, step("collapsed"));
      await expectNoHorizontalScroll(page, step("collapsed"));
      await expectControlContrast(page, step("collapsed"));

      // Expanded: the long odd action wraps inside the card, LTR-isolated and monospace.
      await card.getByRole("button", { name: w.show }).click();
      await expect(card.getByRole("button", { name: w.hide })).toHaveAttribute("aria-expanded", "true");
      const pre = card.locator("pre");
      await expect(pre).toContainText("IMG_4012");
      await expect(pre.locator("bdi")).toHaveAttribute("dir", "ltr");
      expect(await pre.evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/mono|Menlo|Consolas/);
      await expect(page.locator("body")).not.toContainText("policy-reason-never-shown");
      await expectAxeClean(page, step("expanded"));
      await expectNoHorizontalScroll(page, step("expanded"));
      await expectControlContrast(page, step("expanded"));

      // Shortcuts never fire from the composer.
      await composer.click();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Control+Enter");
      await page.keyboard.press("Meta+Enter");
      await page.waitForTimeout(300);
      expect(bridge.sent.filter((c) => c.type === "approval_reply")).toEqual([]);
      await expect(card).toBeVisible();

      // Inside the card, Esc denies once; the buttons wait (aria-disabled) and focus stays put.
      await card.getByRole("button", { name: w.hide }).focus();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await expect.poll(() => bridge.sent.filter((c) => c.type === "approval_reply")).toEqual([{ type: "approval_reply", id: "ap1", decision: "reject" }]);
      await page.waitForTimeout(300);
      expect(bridge.sent.filter((c) => c.type === "approval_reply")).toHaveLength(1);
      await expect(card.getByRole("button", { name: w.deny, exact: true })).toHaveAttribute("aria-disabled", "true");
      await expect(card.getByText(w.sending)).toBeVisible();
      await expectAxeClean(page, step("sending"));
      bridge.push({ type: "approval_resolved", id: "ap1", decision: "reject", error: null });
      bridge.push({ type: "turn_ended", stop_reason: "done" });
      await expect(card).toBeHidden();
      // Focus does not fall to <body>: it goes back to the composer.
      await expect(composer).toBeFocused();
      await expect(page.getByText(w.denied)).toBeVisible();
      await expect(page.getByRole("tab", { name: new RegExp(w.tab.denied) })).toBeVisible();
      await expect(page.locator("body")).not.toContainText(`✓ ${w.denied}`);
      await expectAxeClean(page, step("denied"));

      // ⌘⏎ / Ctrl+⏎ inside the card allows once.
      ask(bridge, "ap2", "edit_file", "edit_file ~/Downloads/menu.txt (5 lines)");
      await expect(page.getByRole("group")).toBeVisible();
      await page.getByRole("group").getByRole("button", { name: w.allow, exact: true }).focus();
      await page.keyboard.press("Control+Enter");
      await expect.poll(() => bridge.sent.filter((c) => c.type === "approval_reply").at(-1)).toEqual({ type: "approval_reply", id: "ap2", decision: "once" });
      bridge.push({ type: "approval_resolved", id: "ap2", decision: "once", error: null });

      // Stop while chela waits: "Stopped by you" ■, never ✓.
      bridge.push({ type: "approval_asked", id: "ap3", tool: "web_fetch", action: "web_fetch https://example.com", reason: "r" });
      await expect(page.getByRole("group")).toBeVisible();
      await page.getByRole("button", { name: w.stop, exact: true }).click();
      await expect.poll(() => bridge.sent.at(-1)).toEqual({ type: "interrupt" });
      bridge.push({ type: "turn_ended", stop_reason: "interrupted" });
      await expect(page.getByRole("group")).toBeHidden();
      await expect(page.getByRole("status").filter({ hasText: w.stopped })).toHaveText(`■${w.stopped}`);
      await expect(page.getByRole("tab", { name: new RegExp(w.tab.stopped) })).toBeVisible();
      await expectAxeClean(page, step("stopped"));
      await expectNoHorizontalScroll(page, step("stopped"));
    });
  }
}

test("the bridge's malformed approval id (#200) never gets a card or an Allow, and the auto-denial is said plainly", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "approval_auto_denied", id: "bridge-malformed-approval", code: "malformed_approval" });
  await expect(page.getByText("chela asked to do something this app couldn't show you, so the app said no for you.")).toBeVisible();
  bridge.push({ type: "approval_asked", id: "bridge-malformed-approval", tool: "bash", action: "ls", reason: "r" });
  await expect(page.getByText(/this app can't answer this request/)).toBeVisible();
  await expect(page.getByRole("group")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("bridge-malformed-approval");
  await page.waitForTimeout(300);
  expect(bridge.sent.filter((c) => c.type === "approval_reply")).toEqual([]);
  await expectAxeClean(page, "malformed id");
});
