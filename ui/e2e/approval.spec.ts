import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY, type FakeBridge } from "./fake-bridge";
import { SHOW_APPROVAL_DETAILS } from "../src/chat/approval-details";
import en from "../src/i18n/en.json" with { type: "json" };
import th from "../src/i18n/th.json" with { type: "json" };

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
 * keyboard focus indicator against the card's own surface (its flat warn tint over the page), at least 3:1 (WCAG 1.4.11). axe only measures text. Every labelled button is identified by its label (#375 PR4a,
 * owner decision: thin line-subtle edge), so its boundary may be the label at 4.5:1 on its own fill. Focus is the drawn
 * indicator: a border + 1px ring edge (secondary / danger) measured on the surfaces, or an inset shadow (Allow) measured
 * on the control's own fill; the outline itself stays transparent (forced colors repaints it).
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
      // The Notice recipe: one flat warn tint over the page. Read from the rendered card, so the colours are those of the current theme.
      const tint = rgba(getComputedStyle(el.closest("[data-approval-card]")!).backgroundColor);
      if (!tint || tint[3] <= 0) throw new Error("the approval card has no tint to measure against");
      const surfaces = [base, over(tint, base)];
      const style = getComputedStyle(el);
      const fill = rgba(style.backgroundColor);
      const border = rgba(style.borderTopColor);
      // The boundary is whichever identifies the control best: its border (when drawn) or its own fill.
      const edges = [fill, border && Number.parseFloat(style.borderTopWidth) > 0 ? border : null].filter((c) => c !== null);
      // Every labelled button is identified by its label instead of its edge: its label is 4.5:1 or more on its own fill over
      // BOTH card surfaces (WCAG 1.4.11 boundaries), as the cyan Allow was before (cyan is 1.7:1 on a light card).
      const label = rgba(style.color);
      const labelled = (el.textContent ?? "").trim() !== "";
      const filledLabel = labelled && fill && label ? Math.min(...surfaces.map((s) => { const f = over(fill, s); return ratio(over(label, f), f); })) : 0;
      // The drawn focus indicator: the outline is transparent, so read the shadow (non-inset 1px edge + ring border, or inset ring).
      // Tailwind lists its (zero-width) ring-offset shadows first: the drawn one is the shadow with a spread of at least 1px.
      const shadow = [...style.boxShadow.matchAll(/(rgba?\([^)]+\))\s+0px 0px 0px (\d+)px(\s+inset)?/g)].find((m) => Number(m[2]) >= 1) ?? null;
      const inset = shadow?.[3] !== undefined;
      const indicator = shadow ? rgba(shadow[1]!) : null;
      // The shadow against what it touches: the control's own fill (inset) or the card behind it (the 1px outer edge).
      const focus = !indicator ? 0 : inset
        ? Math.min(...surfaces.map((s) => { const f = over(fill ?? [0, 0, 0, 0], s); return ratio(over(indicator, f), f); }))
        : Math.min(...surfaces.map((s) => ratio(over(indicator, s), s)));
      // An edge-style focus also turns the border to the ring: that border against the button's own fill.
      // The edge style must really have a visible border and parseable colours: a missing one fails here, never passes as Infinity.
      const problems: string[] = [];
      if (!shadow || !indicator) problems.push("no drawn focus shadow");
      if (!fill || fill[3] <= 0) problems.push("no parseable fill");
      if (shadow && !inset) {
        if (!border) problems.push("no parseable border colour");
        if (!(Number.parseFloat(style.borderTopWidth) > 0) || style.borderTopStyle === "none") problems.push("no visible border");
      }
      const focusBorder = problems.length > 0 || inset || !border || !fill ? Infinity : Math.min(...surfaces.map((s) => { const f = over(fill, s); return ratio(over(border, f), f); }));
      return {
        name: el.textContent,
        filledLabel,
        boundary: Math.max(0, ...edges.map((edge) => Math.min(...surfaces.map((s) => ratio(over(edge, s), s))))),
        focus,
        focusBorder,
        problems,
        outline: style.outlineColor,
      };
    });
    expect(Math.max(result.boundary, result.filledLabel >= 4.5 ? 3 : 0), `boundary of "${result.name}" at: ${step}`).toBeGreaterThanOrEqual(3);
    expect(result.outline, `outline of "${result.name}" stays transparent at: ${step}`).toBe("rgba(0, 0, 0, 0)");
    expect(result.problems, `focus measurement of "${result.name}" at: ${step}`).toEqual([]);
    expect(result.focus, `focus indicator of "${result.name}" at: ${step}`).toBeGreaterThanOrEqual(3);
    expect(result.focusBorder, `focus border of "${result.name}" vs its own fill at: ${step}`).toBeGreaterThanOrEqual(3);
  }
}

/** Starts a task from Home (v6 1b): its first message runs one short turn on the fake bridge, then the task shows. */
async function startTask(page: Page) {
  await page.locator('[data-task-action="new"]').click();
  const box = page.getByRole("textbox", { name: "Message to chela" });
  await box.fill("Plan my folder");
  await box.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByText(REPLY)).toBeVisible();
}

async function useThai(page: Page) {
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  await page.getByText("ภาษาไทย", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "th");
  await page.getByRole("tab", { name: /^งาน 1/ }).click();
}

const ask = (bridge: FakeBridge, id: string, tool = "bash", action = ODD) => {
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "approval_asked", id, nonce: `n-${id}`, tool, action, action_masked: true, reason: "policy-reason-never-shown" });
};

const WORDS = {
  en: { show: "Show the actual command", hide: "Hide the actual command", allow: "Allow", deny: "Deny", stop: "Stop",
    title: "chela wants to run a command", denied: "Not done — you said no", stopped: "Stopped by you",
    tab: { need: "Needs your OK", denied: "Not done", stopped: "Stopped by you" }, sending: "Sending your answer…" },
  th: { show: "ดูคำสั่งจริง", hide: "ซ่อนคำสั่งจริง", allow: "อนุญาต", deny: "ไม่อนุญาต", stop: "หยุด",
    title: "chela ขอรันคำสั่ง", denied: "ไม่ได้ทำ — คุณไม่อนุญาต", stopped: "คุณสั่งหยุด",
    tab: { need: "รอคุณอนุญาต", denied: "ไม่ได้ทำ", stopped: "คุณสั่งหยุด" }, sending: "กำลังส่งคำตอบ…" },
} as const;

for (const scheme of ["light", "dark"] as const) {
for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    test(`approval card ${scheme} ${lang} ${width}x${height}: open, hidden, keyboard, sending, Deny, Stop — axe clean, no horizontal scroll, controls ≥3:1`, async ({ page }) => {
      const w = WORDS[lang];
      const step = (s: string) => `${s} (${scheme} ${lang} ${width}x${height})`;
      await page.emulateMedia({ colorScheme: scheme }); // light is the case the cyan fill needs the label exception for (#375); the card gradient is read per theme
      await page.setViewportSize({ width, height });
      const bridge = await installFakeBridge(page);
      await page.goto(MANAGED_ROUTE);
      await startTask(page);
      if (lang === "th") await useThai(page);
      const composer = page.getByRole("textbox", { name: lang === "en" ? "Message to chela" : "ข้อความถึง chela" });

      // Open from the start: the command is on screen before anyone can allow it. No reason, ever.
      ask(bridge, "ap1");
      const card = page.getByRole("group", { name: w.title });
      await expect(card).toBeVisible();
      await expect(page.getByRole("tab", { name: new RegExp(w.tab.need) })).toBeVisible();
      await expect(page.locator("body")).not.toContainText("policy-reason-never-shown");
      if (SHOW_APPROVAL_DETAILS) {
        await expect(card.locator("pre")).toContainText("IMG_4012");
        await card.getByRole("button", { name: w.hide }).click();
      }
      // Hidden by the person: fixed words only.
      await expect(page.locator("body")).not.toContainText("IMG_4012");
      await expectAxeClean(page, step("collapsed"));
      await expectNoHorizontalScroll(page, step("collapsed"));
      await expectControlContrast(page, step("collapsed"));

      // Expanded (when details are on): the long odd action wraps inside the card, LTR-isolated and monospace.
      if (SHOW_APPROVAL_DETAILS) {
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
      }

      // Composer shortcuts neither answer the card nor stop the turn (including Escape, covered in Chat.test.tsx).
      await composer.click();
      await page.keyboard.press("Control+Enter");
      await page.keyboard.press("Meta+Enter");
      // Any composer approval reply or interrupt would arrive before the exact Esc reply below.
      await expect(card).toBeVisible();

      // Inside the card, Esc denies once; the buttons wait (aria-disabled) and focus stays put.
      await expect(card).toHaveAttribute("data-armed");
      await card.getByRole("button", { name: w.deny, exact: true }).focus();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      const repliesAndInterrupts = () => bridge.sent.filter((c) => c.type === "approval_reply" || c.type === "interrupt");
      const reject = { type: "approval_reply", id: "ap1", nonce: "n-ap1", decision: "reject" };
      await expect.poll(repliesAndInterrupts).toEqual([reject]);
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
      await expect(page.getByRole("group")).toHaveAttribute("data-armed");
      // The shortcut is offered only once the command is open (closed: no hint, no key).
      const allowBtn = page.getByRole("group").getByRole("button", { name: w.allow, exact: true });
      await expect(allowBtn).not.toHaveAttribute("aria-keyshortcuts");
      await allowBtn.focus();
      await page.keyboard.press("Control+Enter");
      // An early Allow would send the same reply as the deliberate one below, but would leave the card sending.
      await expect(allowBtn).not.toHaveAttribute("aria-disabled", "true");
      await page.getByRole("group").getByRole("button", { name: w.show }).click();
      await expect(allowBtn).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
      await allowBtn.focus();
      await page.keyboard.press("Control+Enter");
      const allow = { type: "approval_reply", id: "ap2", nonce: "n-ap2", decision: "once" };
      await expect.poll(repliesAndInterrupts).toEqual([reject, allow]);
      bridge.push({ type: "approval_resolved", id: "ap2", decision: "once", error: null });

      // Stop while chela waits: "Stopped by you" ■, never ✓.
      bridge.push({ type: "approval_asked", id: "ap3", nonce: "n-ap3", tool: "web_fetch", action: "web_fetch https://example.com", action_masked: true, reason: "r" });
      await expect(page.getByRole("group")).toBeVisible();
      await page.getByRole("button", { name: w.stop, exact: true }).click();
      // Stop is the same-socket sentinel: a late interrupt from the second Esc would precede it.
      await expect.poll(repliesAndInterrupts).toEqual([reject, allow, { type: "interrupt" }]);
      bridge.push({ type: "turn_ended", stop_reason: "interrupted" });
      await expect(page.getByRole("group")).toBeHidden();
      await expect(page.getByRole("status").filter({ hasText: w.stopped })).toHaveText(`■${w.stopped}`);
      await expect(page.getByRole("tab", { name: new RegExp(w.tab.stopped) })).toBeVisible();
      await expectAxeClean(page, step("stopped"));
      await expectNoHorizontalScroll(page, step("stopped"));
    });
  }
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
  bridge.push({ type: "approval_asked", id: "bridge-malformed-approval", nonce: "n-bridge-malformed-approval", tool: "bash", action: "ls", action_masked: true, reason: "r" });
  await expect(page.getByText(/this app can't answer this request/)).toBeVisible();
  await expect(page.getByRole("group")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("bridge-malformed-approval");
  await expectAxeClean(page, "malformed id");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => bridge.sent.at(-1)).toEqual({ type: "interrupt" });
  expect(bridge.sent.filter((c) => c.type === "approval_reply")).toEqual([]);
});

test("several asks: one card at a time (1 of 2), a double-click answers only the first, every ask is announced (#251)", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  const bridge = await installFakeBridge(page, { resolveApprovals: true });
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "approval_asked", id: "q1", nonce: "n-q1", tool: "bash", action: "ls", action_masked: true, reason: "r" });
  bridge.push({ type: "approval_asked", id: "q2", nonce: "n-q2", tool: "bash", action: "rm -rf build", action_masked: true, reason: "r" });
  const card = page.locator("[data-approval-card]");
  await expect(card).toHaveCount(1);
  await expect(page.getByRole("group", { name: "chela wants to run a command 1 of 2" })).toBeVisible();
  await expect(page.locator("[aria-live=polite]").filter({ hasText: "Request 2: chela wants to run a command. chela needs your OK." })).toHaveCount(1);
  await expectAxeClean(page, "1 of 2");
  await expect(card).toHaveAttribute("data-armed");
  const allow = page.getByRole("button", { name: "Allow", exact: true });
  const box = (await allow.boundingBox())!;
  // The second click hits either q1 while sending or q2 before it arms.
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  const next = page.getByRole("group", { name: "chela wants to run a command", exact: true });
  await expect(next).toBeVisible();
  await expect(page.locator("[aria-live=polite]").filter({ hasText: "Next request, 1 of 1: chela wants to run a command." })).toHaveCount(1);
  await expect(next).toHaveAttribute("data-armed");
  await next.getByRole("button", { name: "Deny", exact: true }).click();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "approval_reply")).toEqual([
    { type: "approval_reply", id: "q1", nonce: "n-q1", decision: "once" },
    { type: "approval_reply", id: "q2", nonce: "n-q2", decision: "reject" },
  ]);
});

test("an unmasked ask shows its command with the raw note; a long one shows its head and tail; unsafe and multi-line ones are withheld", async ({ page }) => {
  test.skip(!SHOW_APPROVAL_DETAILS, "details are off (fallback F1)");
  await page.setViewportSize({ width: 960, height: 640 });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "approval_asked", id: "u1", nonce: "n-u1", tool: "bash", action: "curl -H secret-token-raw x", action_masked: false, reason: "r-never-shown" });
  await expect(page.getByRole("group")).toHaveAttribute("data-armed");
  await expect(page.locator("[data-approval-card] pre")).toContainText("curl -H secret-token-raw x");
  await expect(page.getByText("This is the exact command chela asked to run.")).toBeVisible();
  await expect(page.getByText(/hides secrets/)).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("r-never-shown");
  await expect(page.getByRole("button", { name: "Allow", exact: true })).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
  await expectAxeClean(page, "unmasked");
  bridge.push({ type: "approval_resolved", id: "u1", decision: "reject", error: null });

  bridge.push({ type: "approval_asked", id: "b1", nonce: "n-b1", tool: "bash", action: "rm\u202ex", action_masked: false, reason: "r" });
  await page.getByRole("button", { name: "Show the actual command" }).click();
  await expect(page.locator("[data-approval-card] pre")).toHaveCount(0);
  await expect(page.locator("[data-approval-card]").getByText("can't be shown safely").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Allow", exact: true })).not.toHaveAttribute("aria-keyshortcuts");
  bridge.push({ type: "approval_resolved", id: "b1", decision: "reject", error: null });

  const long = "echo start && " + "a".repeat(3000) + " && rm -rf ~/the-tail";
  bridge.push({ type: "approval_asked", id: "l1", nonce: "n-l1", tool: "bash", action: long, action_masked: false, reason: "r" });
  await expect(page.getByText("Part of this command is hidden. Scroll inside the box to see the parts that can be shown. If you're not sure, choose Deny.")).toBeVisible();
  await expect(page.locator("[data-approval-card] pre")).toHaveCount(2);
  await expect(page.locator("[data-approval-card] pre").last()).toContainText("rm -rf ~/the-tail");
  await expect(page.getByText(/characters hidden here/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Allow", exact: true })).not.toHaveAttribute("aria-keyshortcuts");
  await expectAxeClean(page, "head and tail");
  await expectNoHorizontalScroll(page, "head and tail");
  bridge.push({ type: "approval_resolved", id: "l1", decision: "reject", error: null });

  bridge.push({ type: "approval_asked", id: "m1", nonce: "n-m1", tool: "bash", action: "ls\nrm -rf ~", action_masked: false, reason: "r" });
  await page.getByRole("button", { name: "Show the actual command" }).click();
  await expect(page.locator("[data-approval-card] pre")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("rm -rf ~");
  await expectAxeClean(page, "multi-line");
});

test("a short bash command is on screen without its wrapper before Allow, and any extra parameter keeps the whole text", async ({ page }) => {
  test.skip(!SHOW_APPROVAL_DETAILS, "details are off (fallback F1)");
  await page.setViewportSize({ width: 960, height: 640 });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "approval_asked", id: "s1", nonce: "n-s1", tool: "bash", action: 'bash: {"command":"mkdir a"}', action_masked: false, reason: "r" });
  const card = page.locator("[data-approval-card]");
  await expect(card.locator("pre")).toHaveText("mkdir a");
  await expect(card.locator("[data-command-box]")).not.toHaveAttribute("tabindex");
  await expect(card.getByRole("button", { name: /^Allow/ })).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
  await expectAxeClean(page, "short command");
  bridge.push({ type: "approval_resolved", id: "s1", decision: "reject", error: null });
  const extra = 'bash: {"command":"mkdir a","timeoutSecs":5}';
  bridge.push({ type: "approval_asked", id: "s2", nonce: "n-s2", tool: "bash", action: extra, action_masked: false, reason: "r" });
  await expect(card.locator("pre")).toHaveText(extra);
});

for (const lang of ["en", "th"] as const) {
  test(`a long command scrolls inside its own box by keyboard, with Allow and Deny in view and no shortcut: ${lang}`, async ({ page }) => {
    test.skip(!SHOW_APPROVAL_DETAILS, "details are off (fallback F1)");
    const w = WORDS[lang];
    await page.setViewportSize({ width: 960, height: 640 });
    const bridge = await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTask(page);
    if (lang === "th") await useThai(page);
    bridge.push({ type: "turn_started" });
    const long = `${"mkdir -p 2026-01/photos && ".repeat(60)}echo the-end`;
    bridge.push({ type: "approval_asked", id: "g1", nonce: "n-g1", tool: "bash", action: `bash: {"command":"${long}"}`, action_masked: false, reason: "r" });
    const card = page.locator("[data-approval-card]");
    const box = card.locator("[data-command-box]");
    await expect(box).toHaveAttribute("tabindex", "0");
    expect((await box.boundingBox())!.height).toBeLessThanOrEqual(112);
    await expect(card.locator("[data-command-long]")).toBeVisible();
    const allow = card.getByRole("button", { name: w.allow, exact: true });
    const deny = card.getByRole("button", { name: w.deny });
    await expect(allow).not.toHaveAttribute("aria-keyshortcuts");
    await allow.scrollIntoViewIfNeeded();
    await expect(box).toBeInViewport({ ratio: 1 });
    await expect(allow).toBeInViewport({ ratio: 1 });
    await expect(deny).toBeInViewport({ ratio: 1 });
    // Shift+Tab from Allow reaches the box; the keyboard scrolls it to the end.
    await allow.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(box).toBeFocused();
    await page.keyboard.press("End");
    await expect.poll(() => box.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    await expectAxeClean(page, "long command");
    await expectNoHorizontalScroll(page, "long command");
    bridge.push({ type: "approval_resolved", id: "g1", decision: "reject", error: null });

    // A command that fits a wide window wraps past the box in a narrow one: the card has to notice the resize.
    await page.setViewportSize({ width: 1280, height: 800 });
    bridge.push({ type: "approval_asked", id: "g2", nonce: "n-g2", tool: "bash", action: "echo one two ".repeat(18), action_masked: false, reason: "r" });
    await expect(card).toHaveAttribute("data-armed");
    await expect(box).not.toHaveAttribute("tabindex");
    await expect(allow).toHaveAttribute("aria-keyshortcuts");
    await page.setViewportSize({ width: 960, height: 640 });
    await expect(box).toHaveAttribute("tabindex", "0");
    await expect(allow).not.toHaveAttribute("aria-keyshortcuts");
    await expect(card.locator("[data-command-long]")).toBeVisible();
  });

  test(`a cut command says by the buttons that part is hidden, all in view at 960x640: ${lang}`, async ({ page }) => {
    test.skip(!SHOW_APPROVAL_DETAILS, "details are off (fallback F1)");
    const w = WORDS[lang];
    const words = lang === "en" ? en : th;
    await page.setViewportSize({ width: 960, height: 640 });
    const bridge = await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTask(page);
    if (lang === "th") await useThai(page);
    bridge.push({ type: "turn_started" });
    bridge.push({ type: "approval_asked", id: "c1", nonce: "n-c1", tool: "bash", action: `bash: {"command":"${"mkdir -p a && ".repeat(200)}echo end"}`, action_masked: false, reason: "r" });
    const card = page.locator("[data-approval-card]");
    await expect(card).toHaveAttribute("data-armed");
    await expect(card.locator("pre")).toHaveCount(2);
    // No scrolling by the test: this is what the person sees when the card settles.
    await expect(card.getByText(words["approval.partial_scroll"])).toBeInViewport({ ratio: 1 });
    await expect(card.getByRole("button", { name: w.allow, exact: true })).toBeInViewport({ ratio: 1 });
    await expect(card.getByRole("button", { name: w.deny })).toBeInViewport({ ratio: 1 });
    await expect(card.getByText(words["approval.scroll"])).toHaveCount(0);
    await expect(card.getByText(words["approval.raw_note"])).toHaveCount(0);
    await expectAxeClean(page, "cut command");
  });

  test(`a command too wide to wrap says to scroll, offers no shortcut and can be scrolled to its end: ${lang}`, async ({ page }) => {
    test.skip(!SHOW_APPROVAL_DETAILS, "details are off (fallback F1)");
    const w = WORDS[lang];
    await page.setViewportSize({ width: 960, height: 640 });
    const bridge = await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await startTask(page);
    if (lang === "th") await useThai(page);
    bridge.push({ type: "turn_started" });
    // One grapheme cluster of 120 Hangul leading consonants: it has no place to break.
    const wide = `rm -rf ~/${"\u1100".repeat(120)}\u1161/keep`;
    bridge.push({ type: "approval_asked", id: "h1", nonce: "n-h1", tool: "bash", action: wide, action_masked: false, reason: "r" });
    const card = page.locator("[data-approval-card]");
    const box = card.locator("[data-command-box]");
    await expect(box).toHaveAttribute("tabindex", "0");
    await expect(card.locator("[data-command-long]")).toBeVisible();
    await expect(card.getByRole("button", { name: w.allow, exact: true })).not.toHaveAttribute("aria-keyshortcuts");
    const past = () => box.evaluate((el) => el.scrollWidth - el.clientWidth - el.scrollLeft);
    expect(await past()).toBeGreaterThan(1);
    await box.focus();
    for (let i = 0; i < 200 && (await past()) > 1; i++) await page.keyboard.press("ArrowRight");
    await expect.poll(past).toBeLessThanOrEqual(1);
    await expectAxeClean(page, "wide command");
    await expectNoHorizontalScroll(page, "wide command");
  });
}

for (const failStart of ["plain", "limited"] as const) {
  test(`a task that could not start says so once, with no greeting: ${failStart}`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    const bridge = await installFakeBridge(page, { ask: { available: true } });
    await page.goto(MANAGED_ROUTE);
    bridge.failStart = failStart;
    if (failStart === "limited") {
      await page.locator('[data-chip="safety"]').click();
      await page.locator('[data-focus-key="safety:workspace-write"]').press("ArrowDown");
      await page.keyboard.press("Escape");
    }
    const box = page.getByRole("textbox", { name: "Message to chela" });
    await box.fill("Plan my folder");
    await box.press("Enter");
    if (failStart === "limited") await page.getByRole("dialog").getByRole("button", { name: "Start with Allow all" }).click();
    const notice = page.locator("[data-start-failed]");
    await expect(notice).toBeVisible();
    await expect(notice).toHaveCount(1);
    if (failStart === "limited") await expect(page.getByText(/couldn't start with Allow all/)).toHaveCount(1);
    await expect(page.getByRole("heading", { name: "What can I help with today?" })).toHaveCount(0);
    await expectAxeClean(page, "failed start");
  });
}
