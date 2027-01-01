import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE, MARKDOWN_REPLY, REPLY, type FakeBridge } from "./fake-bridge";
import { openBots } from "./nav";

// v6 batch 5c: the Thai design pass. Every v6 screen in Thai at the 960x640 minimum window: no fixed text is clipped,
// cut with an ellipsis, spilled out of its control or pushed past the window. Thai has no spaces between words, so a
// long line only wraps where the browser finds a break; this sweep catches the places where it can't. Screenshots go to
// TH_SWEEP_DIR (default e2e/out/th) for the reviewer.
const OUT = process.env.TH_SWEEP_DIR ?? "e2e/out/th";
/** The B5 sweep sizes: the default window and the 960x640 minimum. */
const SIZES = [{ width: 1280, height: 800 }, { width: 960, height: 640 }] as const;
const MODELS = [
  { id: "agent/claude-sonnet-5", provider: "claude_code" },
  { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" },
  { id: "grok-sub/grok-4.7", provider: "grok" },
  { id: "anthropic/claude-x", provider: "anthropic" },
  { id: "openai/gpt-6", provider: "openai" },
];

type Clip = { kind: string; text: string; where: string };

/**
 * Scope: this guards the real v6 screens (the sweep below) against Thai text that does not fit. It is not a general
 * clipping oracle for every layout anyone can construct; the proof test pins the cases it is known to catch.
 *
 * One rule, on rendered text bounds. Every visible piece of text is taken as the rects the browser painted it in:
 * - a text node: Range.getClientRects();
 * - a field's placeholder, value or chosen option: a measuring clone laid over the field with its font, padding, border
 *   and width, holding that text;
 * - text drawn by ::before/::after: the pseudo-element is switched off and a span with all of its own computed style
 *   (font, spacing, padding, position, offsets, transform) stands in for it inside the host.
 * Each rect must lie inside the clip rect of every box that clips it on the way up: an ancestor whose overflow isn't
 * visible, the field itself, and a control (button, tab, option, radio, label, chip, badge), whose border its in-flow
 * text must not cross (a tooltip layer the control hosts is out of flow). Each axis is judged on its own: a box that
 * really scrolls on an axis (overflow auto/scroll with a range there) may excuse overflow on that axis only, and the walk
 * goes on with the rect projected into the container's visible box on that axis. Absolutely and fixed positioned boxes skip the ancestors
 * that are not their containing block. Finally the rect must lie inside the viewport, unless the page itself scrolls to
 * it; text in a position:fixed box can never be scrolled to. Separately, an ellipsis box whose content is wider than it
 * is reported. "Visible" means display, visibility, opacity and a size over 1px (sr-only text is out); aria-hidden is
 * not a reason to skip, since it also marks decoration that is on screen (the rail's change count).
 */
async function findClips(page: Page): Promise<Clip[]> {
  return page.evaluate(() => {
    type Box = { left: number; top: number; right: number; bottom: number };
    const out: { kind: string; text: string; where: string }[] = [];
    const describe = (el: Element) => {
      const parts: string[] = [];
      for (let e: Element | null = el; e && parts.length < 3; e = e.parentElement) {
        const attrs = [...e.attributes].filter((a) => (a.name.startsWith("data-") && a.name !== "data-measuring-pseudo") || a.name === "role" || a.name === "id").map((a) => `[${a.name}${a.value ? `=${a.value}` : ""}]`).join("");
        parts.unshift(`${e.tagName.toLowerCase()}${attrs}`);
      }
      return parts.join(" > ");
    };
    const hidden = (el: Element) => {
      for (let e: Element | null = el; e; e = e.parentElement) {
        const s = getComputedStyle(e);
        if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return true;
        const r = e.getBoundingClientRect();
        if (s.position === "absolute" && r.width <= 1 && r.height <= 1) return true; // sr-only
      }
      return false;
    };
    const CONTROL = "button, a, [role=tab], [role=option], [role=radio], label, [data-chip], [data-badge]";
    const FIELD = "input, textarea, select";
    const paddingBox = (e: Element): Box => {
      const r = e.getBoundingClientRect();
      const left = r.left + e.clientLeft;
      const top = r.top + e.clientTop;
      return { left, top, right: left + e.clientWidth, bottom: top + e.clientHeight };
    };
    // Per axis: whether a box clips there, and whether it can actually scroll there (overflow auto/scroll with a range).
    type Axis = "x" | "y";
    const clipsOn = (s: CSSStyleDeclaration, a: Axis) => (a === "x" ? s.overflowX : s.overflowY) !== "visible";
    const scrollsOn = (e: Element, s: CSSStyleDeclaration, a: Axis) => ["auto", "scroll"].includes(a === "x" ? s.overflowX : s.overflowY)
      && (a === "x" ? e.scrollWidth > e.clientWidth + 1 : e.scrollHeight > e.clientHeight + 1);
    const lo = (b: Box, a: Axis) => (a === "x" ? b.left : b.top);
    const hi = (b: Box, a: Axis) => (a === "x" ? b.right : b.bottom);
    const within = (r: Box, b: Box, a: Axis) => lo(r, a) >= lo(b, a) - 1 && hi(r, a) <= hi(b, a) + 1;
    // Scrolling the container on this axis can bring the rect into view: not before the scroll origin, within the range.
    const revealsOn = (e: Element, box: Box, r: Box, a: Axis) => {
      const at = lo(r, a) - lo(box, a) + (a === "x" ? e.scrollLeft : e.scrollTop);
      return at >= -1 && at + (hi(r, a) - lo(r, a)) <= (a === "x" ? e.scrollWidth : e.scrollHeight) + 1;
    };
    // The rect as it would show once scrolled into view on that axis: at the start of the container's visible box.
    const project = (r: Box, box: Box, a: Axis): Box => {
      const size = Math.min(hi(r, a) - lo(r, a), hi(box, a) - lo(box, a));
      return a === "x" ? { ...r, left: box.left, right: box.left + size } : { ...r, top: box.top, bottom: box.top + size };
    };
    const positioned = (s: CSSStyleDeclaration) => s.position !== "static" || s.transform !== "none" || s.filter !== "none" || s.contain.includes("paint");

    /**
     * Walks one painted rect up from `start` (the element that holds the text: its parent, the field, or the clone that
     * stands in for a ::before/::after). Each axis is judged on its own: a box that clips on an axis must hold the rect on
     * that axis, unless that same axis really scrolls to it.
     */
    const judge = (rect: Box, start: Element, text: string, where: Element) => {
      if (rect.right - rect.left <= 0 || rect.bottom - rect.top <= 0) return;
      let r = rect;
      let fixed = false;
      let skip: "absolute" | "fixed" | null = null;
      // A control's border bounds only its in-flow text: a tooltip or popover layer it hosts sits outside it by design.
      let layer = false;
      const report = (kind: string) => out.push({ kind, text, where: describe(where) });
      for (let e: Element | null = start; e && e !== document.documentElement; e = e.parentElement) {
        const s = getComputedStyle(e);
        const isStart = e === start;
        // Ancestors that are not the containing block of an out-of-flow box do not clip it.
        const applies = isStart || skip === null || (skip === "absolute" ? positioned(s) : (s.transform !== "none" || s.filter !== "none"));
        if (applies) {
          skip = null;
          const field = isStart && e.matches(FIELD);
          const control = e.matches(CONTROL) && !layer && !field;
          for (const axis of ["x", "y"] as const) {
            const clipping = field || clipsOn(s, axis);
            if (!clipping && !control) continue;
            const box = clipping ? paddingBox(e) : e.getBoundingClientRect();
            if (within(r, box, axis)) continue;
            if (clipping && !field && scrollsOn(e, s, axis) && revealsOn(e, box, r, axis)) { r = project(r, box, axis); continue; }
            report(clipping ? "clipped" : "spills");
            return;
          }
        }
        if (s.position === "absolute" || s.position === "fixed") layer = true;
        if (s.position === "fixed") { fixed = true; skip = "fixed"; }
        else if (s.position === "absolute") skip = skip === "fixed" ? "fixed" : "absolute";
      }
      const view = { left: 0, top: 0, right: document.documentElement.clientWidth, bottom: document.documentElement.clientHeight };
      const root = document.scrollingElement!;
      for (const axis of ["x", "y"] as const) {
        if (within(r, view, axis)) continue;
        const open = [document.body, document.documentElement].every((e) => !["hidden", "clip"].includes(getComputedStyle(e)[axis === "x" ? "overflowX" : "overflowY"]));
        const range = axis === "x" ? root.scrollWidth > root.clientWidth + 1 : root.scrollHeight > root.clientHeight + 1;
        if (!fixed && open && range && revealsOn(root, { left: -root.scrollLeft, top: -root.scrollTop, right: 0, bottom: 0 }, r, axis)) continue;
        report("outside-window");
        return;
      }
    };

    // Text that is not a DOM text node. A field's placeholder, value or option: a clone over the field with its font,
    // padding, border and width. A ::before/::after: the pseudo-element is switched off and a span carrying every one of
    // its own computed properties (font, spacing, padding, position, offsets, transform…) takes its place in the host.
    const visible = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 && !hidden(el); };
    const fields: { el: Element; text: string; wrap: boolean }[] = [];
    const pseudos: { el: Element; which: "::before" | "::after"; text: string }[] = [];
    for (const el of document.querySelectorAll("body *")) {
      if (el instanceof SVGElement || !visible(el)) continue;
      if (el instanceof HTMLInputElement && ["text", "search", ""].includes(el.type) && (el.value || el.placeholder)) fields.push({ el, text: el.value || el.placeholder, wrap: false });
      else if (el instanceof HTMLTextAreaElement && !el.value && el.placeholder) fields.push({ el, text: el.placeholder, wrap: true });
      else if (el instanceof HTMLSelectElement && el.selectedOptions[0]) fields.push({ el, text: el.selectedOptions[0].text, wrap: false });
      for (const which of ["::before", "::after"] as const) {
        const ps = getComputedStyle(el, which);
        if (ps.display === "none" || ps.visibility === "hidden") continue;
        const c = ps.content;
        const text = c.startsWith('"') ? c.slice(1, -1) : c.startsWith("attr(") ? (el.getAttribute(c.slice(5, -1)) ?? "") : "";
        if (text.trim()) pseudos.push({ el, which, text });
      }
    }
    const rectsOf = (node: Node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].map((q) => ({ left: q.left, top: q.top, right: q.right, bottom: q.bottom }));
    };
    for (const { el, text, wrap } of fields) {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const twin = document.createElement("div");
      for (const prop of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "lineHeight", "paddingLeft", "paddingRight",
        "paddingTop", "paddingBottom", "borderLeftWidth", "borderRightWidth", "borderTopWidth", "borderBottomWidth", "textAlign", "textTransform",
        "overflowWrap", "wordBreak", "direction"] as const) twin.style[prop] = s[prop];
      Object.assign(twin.style, { position: "fixed", left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, boxSizing: "border-box",
        borderStyle: "solid", borderColor: "transparent", whiteSpace: wrap ? s.whiteSpace : "pre", visibility: "hidden", margin: "0", zIndex: "-1" });
      twin.textContent = text;
      document.body.append(twin);
      const rects = rectsOf(twin.firstChild!);
      twin.remove();
      for (const q of rects) judge(q, el, text.slice(0, 80), el);
    }
    const off = document.createElement("style");
    off.textContent = "[data-measuring-pseudo=before]::before, [data-measuring-pseudo=after]::after { content: none !important }";
    document.head.append(off);
    for (const { el, which, text } of pseudos) {
      const ps = getComputedStyle(el, which);
      const twin = document.createElement("span");
      for (const prop of ps) twin.style.setProperty(prop, ps.getPropertyValue(prop));
      twin.style.setProperty("visibility", "hidden");
      twin.textContent = text;
      (el as HTMLElement).dataset.measuringPseudo = which.slice(2);
      if (which === "::before") el.prepend(twin);
      else el.append(twin);
      // Judged while the stand-in is in place, so its own position and containing block count.
      for (const q of rectsOf(twin.firstChild!)) judge(q, twin, text.slice(0, 80), el);
      twin.remove();
      delete (el as HTMLElement).dataset.measuringPseudo;
    }
    off.remove();

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest(FIELD + ", script, style") || (node.textContent ?? "").trim() === "" || !visible(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = (node.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
      for (const q of range.getClientRects()) judge({ left: q.left, top: q.top, right: q.right, bottom: q.bottom }, parent, text, parent);
    }

    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      if (getComputedStyle(el).textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1 && visible(el)) {
        out.push({ kind: "ellipsis", text: (el.textContent ?? "").trim().slice(0, 80), where: describe(el) });
      }
    }
    // One report per element and kind.
    const seen = new Set<string>();
    return out.filter((c) => { const k = `${c.kind}|${c.where}|${c.text}`; if (seen.has(k)) return false; seen.add(k); return true; });
  });
}

async function shoot(page: Page, name: string, clips: Clip[]) {
  await page.evaluate(() => document.fonts.ready);
  const v = page.viewportSize()!;
  // 960x640 keeps the plain name (the before/after pairs); other sizes get theirs appended.
  const file = v.width === 960 && v.height === 640 ? name : `${name}-${v.width}x${v.height}`;
  name = `${name} (${v.width}x${v.height})`;
  await page.screenshot({ path: `${OUT}/${file}.png` });
  expect.soft(clips, `clipped Thai text at: ${name}`).toEqual([]);
}

async function check(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await shoot(page, name, await findClips(page));
  // innerText applies text-transform, so an uppercase label style that would print "CHELA" is caught too.
  expect.soft(await page.evaluate(() => document.body.innerText.match(/Chela|CHELA/g)), `capitalised product name at: ${name}`).toBeNull();
}

async function thai(page: Page) {
  await page.addInitScript(() => localStorage.setItem("lang", "th"));
}

async function startTask(page: Page, bridge: FakeBridge) {
  await page.locator('[data-task-action="new"]').first().click();
  const box = page.getByRole("textbox", { name: "ข้อความถึง chela" });
  await expect(box).toBeFocused();
  await page.keyboard.type("Plan my folder");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^งาน 1/ })).toBeVisible();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
}

test.beforeEach(() => {
  test.setTimeout(120_000);
});

for (const size of SIZES) test.describe(`${size.width}x${size.height}`, () => {
  test.use({ viewport: size });

  test("TH: Welcome, all four steps", async ({ page }) => {
    await thai(page);
    await installFakeBridge(page, { firstRun: true, models: MODELS });
    await page.goto(MANAGED_ROUTE);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("radio", { name: /ภาษาไทย/ }).check({ force: true });
    await check(page, "welcome-0-language");
    const next = page.getByRole("button", { name: "ต่อไป" });
    await next.click();
    await expect(page.getByRole("heading", { level: 1, name: "เชื่อมต่อบริการ AI" })).toBeFocused();
    await check(page, "welcome-1-ai");
    await page.getByRole("button", { name: /คีย์ API/ }).click();
    await check(page, "welcome-1-ai-keys");
    await next.click();
    await expect(page.getByRole("heading", { level: 1, name: "เลือกโฟลเดอร์งาน" })).toBeFocused();
    await check(page, "welcome-2-folder");
    await next.click();
    await expect(page.getByRole("heading", { level: 1, name: "ให้ chela ทำอะไรในโฟลเดอร์นั้นได้บ้าง?" })).toBeFocused();
    await check(page, "welcome-3-safety");
  });

  test("TH: Home, its chips and popovers, and the open-tasks list", async ({ page }) => {
    await thai(page);
    const bridge = await installFakeBridge(page, { models: MODELS });
    await page.goto(MANAGED_ROUTE);
    await expect(page.getByText("เชื่อมต่อการควบคุมงานแล้ว")).toBeVisible();
    await page.locator('[data-task-action="new"]').first().click();
    await expect(page.locator("[data-home]")).toBeVisible();
    await check(page, "home");
    await page.locator('[data-chips="home"] [data-chip="folder"]').click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await check(page, "home-folder-popover");
    await page.keyboard.press("Escape");
    await page.locator('[data-chips="home"] [data-chip="safety"]').click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await check(page, "home-safety-popover");
    await page.keyboard.press("Escape");
    await page.locator('[data-chip="model"]').first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await check(page, "home-model-popover");
    await page.keyboard.press("Escape");
    await page.locator('[data-chip="skills"]').hover();
    await expect(page.locator('[data-chip="skills"] [data-tip]')).toBeVisible();
    await check(page, "home-skills-tooltip");
    await page.mouse.move(0, 0);

    await page.getByRole("textbox", { name: "ข้อความถึง chela" }).fill("Plan my folder");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("tab", { name: /^งาน 1/ })).toBeVisible();
    await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
    await page.locator('[data-task-action="new"]').first().click();
    await expect(page.locator("[data-home-tasks]")).toBeVisible();
    await check(page, "home-open-tasks");
    // The send button's reason when there is nothing to send.
    await page.locator('[data-task-action="send"]').hover();
    await expect(page.locator('[data-task-action="send"] [data-tip]')).toBeVisible();
    await check(page, "home-send-reason");
    await page.mouse.move(0, 0);

    // A second task: two tabs in the header, and Home says it is full (the bridge's limit is two).
    await page.getByRole("textbox", { name: "ข้อความถึง chela" }).fill("Plan my shop");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("tab", { name: /^งาน 2/ })).toBeVisible();
    await check(page, "task-two-tabs");
    await page.locator('[data-task-action="new"]').first().click();
    await expect(page.locator("[data-home-full]")).toBeVisible();
    await check(page, "home-full");
  });

  test("TH: task view — chat, approval card, error cards, warnings, task chips", async ({ page }) => {
    await thai(page);
    const bridge = await installFakeBridge(page, { models: MODELS, reply: MARKDOWN_REPLY });
    await page.goto(MANAGED_ROUTE);
    await startTask(page, bridge);
    await expect(page.getByRole("heading", { level: 3, name: "แผนสำหรับโฟลเดอร์" })).toBeVisible();
    await check(page, "task-chat");

    await page.locator('[data-chips="task"] > button').first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await check(page, "task-folder-popover");
    await page.keyboard.press("Escape");
    await page.locator('[data-chip="task-model"]').hover();
    await check(page, "task-model-chip");
    await page.mouse.move(0, 0);

    const warnings = page.getByRole("region", { name: "คำเตือน" });
    await expect(warnings).toHaveCount(0);
    for (const category of ["input_not_accepted", "upstream_warning", "approval_channel_unavailable", "sandbox_unavailable"]) bridge.push({ type: "activity", category });
    await expect(warnings.getByText("chela รายงานข้อผิดพลาดที่ไม่ทำให้หยุดทำงาน", { exact: true })).toBeVisible();
    await check(page, "task-warnings");

    bridge.push({ type: "turn_started" });
    bridge.push({ type: "approval_asked", id: "a1", nonce: "n-a1", tool: "bash", action: "ls", action_masked: true, reason: "never-shown" });
    const card = page.locator("[data-approval-card]");
    await expect(card).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await check(page, "task-approval-card");
    await card.getByRole("button", { name: "ซ่อนคำสั่งจริง" }).click();
    await check(page, "task-approval-card-hidden");
    await card.getByRole("button", { name: "ดูคำสั่งจริง" }).click();
    bridge.push({ type: "approval_asked", id: "a2", nonce: "n-a2", tool: "web_fetch", action: "https://example.com", action_masked: false, reason: "never-shown" });
    await expect(card.getByText("1 จาก 2")).toBeVisible();
    await check(page, "task-approval-card-two");
    const rejectA1 = { type: "approval_reply", id: "a1", nonce: "n-a1", decision: "reject" };
    const rejectA2 = { type: "approval_reply", id: "a2", nonce: "n-a2", decision: "reject" };
    const replies = () => bridge.sent.filter((c) => c.type === "approval_reply");
    await expect(card).toHaveAttribute("data-armed");
    await card.getByRole("button", { name: "ไม่อนุญาต" }).click();
    await expect.poll(replies).toEqual([rejectA1]);
    bridge.push({ type: "approval_resolved", id: "a1", decision: "reject", error: null });
    await expect(card.getByText("1 จาก 2")).toBeHidden();
    await check(page, "task-approval-card-second");
    await expect(card).toHaveAttribute("data-armed");
    await card.getByRole("button", { name: "ไม่อนุญาต" }).click();
    await expect.poll(replies).toEqual([rejectA1, rejectA2]);
    bridge.push({ type: "approval_resolved", id: "a2", decision: "reject", error: null });
    bridge.push({ type: "turn_ended", stop_reason: "done" });
    await expect(page.getByText("ไม่ได้ทำ — คุณไม่อนุญาต").first()).toBeVisible();
    await check(page, "task-approval-denied");

    for (const reason of ["sign_in_required", "usage_limit", "model_unavailable", "commands_blocked", "unknown"]) {
      bridge.push({ type: "turn_started" });
      bridge.push({ type: "turn_failed", reason });
      bridge.push({ type: "turn_ended", stop_reason: "error" });
      const errorCard = page.locator(`[data-error-card="${reason}"]`).last();
      await expect(errorCard).toBeVisible();
      await errorCard.scrollIntoViewIfNeeded();
      await check(page, `task-error-${reason}`);
    }

    await page.context().setOffline(true);
    await expect(page.locator("[data-offline-chip]")).toBeVisible();
    await check(page, "task-offline");
    await page.context().setOffline(false);
  });

  test("TH: Changes (Files and Folders), Skills, Connectors, Settings tabs", async ({ page }) => {
    await thai(page);
    const bridge = await installFakeBridge(page, { models: MODELS });
    await page.goto(MANAGED_ROUTE);
    await startTask(page, bridge);

    await page.locator('[data-rail="changes"]').click();
    await expect(page.getByRole("heading", { level: 1, name: "การเปลี่ยนแปลง" })).toBeVisible();
    await check(page, "changes-files");
    await page.getByRole("button", { name: "โฟลเดอร์", exact: true }).click();
    await check(page, "changes-folders");

    for (const [rail, name] of [["skills", "สกิล"], ["connectors", "การเชื่อมต่อ"]] as const) {
      await page.locator(`[data-rail="${rail}"]`).click();
      await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
      await check(page, `screen-${rail}`);
    }

    await page.locator('[data-rail="settings"]').click();
    await expect(page.getByRole("heading", { level: 1, name: "ตั้งค่า" })).toBeVisible();
    for (const [tab, name] of [["บริการ AI", "ai"], ["คำสั่งประจำ", "instructions"], ["ความปลอดภัย", "safety"], ["ภาษาและการแสดงผล", "display"], ["เกี่ยวกับ", "about"]] as const) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
      await check(page, `settings-${name}`);
      if (name === "ai") {
        // The "Model for new tasks" select sits below the fold: its chosen option must fit the field.
        await page.getByRole("combobox").scrollIntoViewIfNeeded();
        await check(page, "settings-ai-defaults");
      }
    }
  });

  // #404: the stale Notice and its action, and the "can no longer apply" line, wrap in Thai and never clip. Waits are on frames and locators.
  test("TH: stale notice with Apply my change again (Settings and the bot form)", async ({ page }) => {
    await thai(page);
    const BOT = { id: "b0000000-0000-4000-8000-000000000001", name: "Accounting bot", emoji: "🧾", folder: "/Users/somchai/Accounts-2026", model: null };
    const bridge = await installFakeBridge(page, { models: MODELS, savedPreferences: true, theme: "dark", savedBots: [BOT] });
    await page.goto(MANAGED_ROUTE);
    // The bot form first (Bots screen): another change landed elsewhere, so the save is refused stale and the form stays open.
    await openBots(page);
    await page.locator(`[data-bot="${BOT.id}"] [data-bot-menu]`).click();
    await page.getByRole("menuitem").first().click();
    const form = page.getByRole("dialog");
    await form.locator('[data-field="name"]').fill("Books");
    bridge.changeElsewhere.bots([{ ...BOT, model: MODELS[1]!.id }]);
    await form.locator('button[type="submit"]').click();
    await expect.poll(() => bridge.managed.filter((c) => c.type === "bots").length).toBe(1);
    await expect(form.locator('[data-bot-again="offered"] button')).toBeVisible();
    await check(page, "bot-apply-again");
    await form.locator('[data-bot-again="offered"] button').click();
    await expect(form).toBeHidden();
    // Settings.
    await page.locator('[data-rail="settings"]').click();
    await page.getByRole("tab", { name: "ภาษาและการแสดงผล", exact: true }).click();
    bridge.changeElsewhere.preferences({ theme: "light" });
    await page.locator('label:has(input[type=radio][value="l"])').click();
    await expect.poll(() => bridge.preferenceResults).toEqual(["stale"]);
    const notice = page.locator('[data-notice] button');
    await expect(notice).toBeVisible();
    await check(page, "settings-apply-again");
    bridge.changeElsewhere.preferences({ text_size: "s" });
    await expect(notice).not.toHaveAttribute("aria-disabled");
    await notice.click();
    await expect.poll(() => bridge.preferenceResults).toEqual(["stale", "stale"]);
    await expect(page.locator("[data-notice]")).toBeVisible();
    await expect(notice).toHaveCount(0);
    await check(page, "settings-apply-gone");
  });

  test("TH: the ⌘K palette", async ({ page }) => {
    await thai(page);
    const bridge = await installFakeBridge(page, { models: MODELS });
    await page.goto(MANAGED_ROUTE);
    await startTask(page, bridge);
    await page.locator('[data-rail="search"]').click();
    await expect(page.locator("[data-palette]")).toBeVisible();
    await check(page, "palette");
    await page.keyboard.type("งาน");
    await check(page, "palette-filtered");
  });

  // The bundled setup window (desktop/setup) in Thai, served from disk with a fake Tauri IPC, as in setup-page.spec.ts.
  const ORIGIN = "http://setup.test";
  const DIR = resolve(process.cwd(), "..", "desktop", "setup");
  const TYPES: Record<string, string> = { "index.html": "text/html", "setup.js": "text/javascript", "setup.css": "text/css", "tokens.css": "text/css" };
  const SETUP = {
    version: 1, session: 1, code: null, mode: "setup", need: "missing", failure: null, editable: true, language: "th",
    models: ["chatgpt-codex/gpt-6.2-sol", "chatgpt-codex/gpt-6.2", "agent/claude-sonnet-5", "grok-sub/grok-4.7"], model: null,
    working_directory: "/home/u/project", suggested_folder: "/home/u/chela", suggested_folder_exists: false, folder_confined: true,
  };
  // One IPC stub per page (installed on the first call): the replies it gives are read from the test at call time, so a
  // second navigation does not depend on the order of several init scripts.
  const stubs = new WeakMap<Page, Record<string, unknown>>();
  async function openSetup(page: Page, status: Record<string, unknown>, find: Record<string, unknown> = { path: "/home/u/.local/bin/chela", status: "ok" }) {
    await page.unrouteAll();
    await page.route(`${ORIGIN}/**`, (route) => {
      const name = new URL(route.request().url()).pathname.slice(1) || "index.html";
      const type = TYPES[name];
      if (!type) return route.fulfill({ status: 404, body: "" });
      return route.fulfill({ status: 200, contentType: type, body: readFileSync(resolve(DIR, name)) });
    });
    let replies = stubs.get(page);
    if (!replies) {
      replies = {};
      stubs.set(page, replies);
      const current = replies;
      await page.exposeFunction("setupReply", (cmd: string) => (cmd in current ? { ok: true, value: current[cmd] } : { ok: false }));
      await page.addInitScript(() => {
        const reply = (window as unknown as { setupReply: (cmd: string) => Promise<{ ok: boolean; value: unknown }> }).setupReply;
        (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
          invoke: (cmd: string) => reply(cmd).then((r) => (r.ok ? r.value : Promise.reject("not_allowed"))),
        };
      });
    }
    for (const key of Object.keys(replies)) delete replies[key];
    Object.assign(replies, {
      setup_status: status,
      setup_find_chela: find,
      setup_save: { next: "reopen", status: { ...status, mode: "saved", version: 10 } },
    });
    await page.goto(`${ORIGIN}/index.html`);
    await expect(page.locator("html")).toHaveAttribute("lang", "th");
  }

  test("TH: desktop setup page — chela too old and not found show the version and the install steps", async ({ page }) => {
    await openSetup(page, SETUP, { path: "/home/u/.local/bin/chela", status: "too_old", version: "1.40.2" });
    await expect(page.locator("#chela-help")).toBeVisible();
    await expect(page.locator("#chela-version")).toHaveText("เวอร์ชัน 1.40.2");
    await check(page, "setup-chela-too-old");
    await openSetup(page, SETUP, { path: null, status: "not_found" });
    await expect(page.locator("#help-choose")).toBeVisible();
    await check(page, "setup-chela-not-found");
  });

  test("TH: desktop setup page — form, failed, saved", async ({ page }) => {
    await openSetup(page, SETUP);
    await expect(page.locator("#view-setup")).toBeVisible();
    await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
    await check(page, "setup-form");
    for (const failure of ["not_ready", "version", "cannot_start", "folder", "sandbox", "approval", "other"]) {
      await openSetup(page, { ...SETUP, mode: "failed", need: null, failure });
      await expect(page.locator("#view-failed")).toBeVisible();
      await check(page, `setup-failed-${failure}`);
    }
    await page.locator("#failed-change").click();
    await page.locator("#save").click();
    await expect(page.locator("#view-saved")).toBeVisible();
    await check(page, "setup-saved");
  });

  test("TH: desktop setup page — language menu open", async ({ page }) => {
    await openSetup(page, SETUP);
    await page.locator("#lang").click();
    await expect(page.locator("#lang-menu")).toBeVisible();
    await check(page, "setup-lang-menu");
  });
});

test.describe("Text size at 960x640", () => {
  test.use({ viewport: { width: 960, height: 640 } });

  for (const { size, label: sizeLabel, model, provider } of [
    { size: "s", label: "Small", model: "claude-3-5-haiku-20241022", provider: "anthropic" },
    { size: "m", label: "Medium", model: "gpt-4o-mini-2024-07-18", provider: "openai" },
    { size: "l", label: "Large", model: "gpt-4o-mini-2024-07-18", provider: "openai" },
    { size: "m", label: "Medium", model: "gpt-4.1-mini-2025-04-14", provider: "openai" },
    { size: "l", label: "Large", model: "gpt-4.1-mini-2025-04-14", provider: "openai" },
  ]) test(`keeps a dated model name readable at ${sizeLabel} (${model})`, async ({ page }) => {
    await installFakeBridge(page, { models: [{ id: model, provider }, MODELS[0]!] });
    await page.goto(`${MANAGED_ROUTE}&ts=${size}`);
    await expect(page.locator("html")).toHaveAttribute("data-text-size", size);
    await page.locator('[data-task-action="new"]').first().click();
    const chip = page.locator('button[data-chip="model"]');
    const label = chip.getByText(model, { exact: true });
    await expect(label).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const widths = await label.evaluate((el) => {
      const row = el.parentElement!.parentElement!;
      return { label: el.clientWidth, text: el.scrollWidth, row: row.clientWidth, contents: row.scrollWidth };
    });
    expect(widths.text, "model name fits inside its label").toBeLessThanOrEqual(widths.label);
    expect(widths.contents, "composer row has no horizontal overflow").toBeLessThanOrEqual(widths.row);
  });

  test("keeps the brand and model chip glyphs fixed at Large", async ({ page }) => {
    await installFakeBridge(page, { models: MODELS });
    await page.goto(`${MANAGED_ROUTE}&ts=l`);
    await expect(page.locator("html")).toHaveAttribute("data-text-size", "l");
    await page.locator('[data-task-action="new"]').first().click();
    const chip = page.locator('button[data-chip="model"]');
    const brand = await page.locator("[data-brand] [data-chela-mark]").boundingBox();
    expect.soft([brand?.width, brand?.height]).toEqual([22, 22]);
    const markSize = await chip.locator("[data-letter]").evaluate((el) => getComputedStyle(el, "::after").fontSize);
    expect.soft(markSize).toBe("10px");
    await expect(chip.getByText("▾", { exact: true })).toHaveCSS("font-size", "10px");
  });

  test("keeps the welcome mark fixed at Large", async ({ page }) => {
    await installFakeBridge(page, { firstRun: true, models: MODELS });
    await page.goto(MANAGED_ROUTE);
    const mark = page.getByRole("dialog").locator("[data-chela-mark]");
    await expect(mark).toBeVisible();
    // The first-run snapshot uses Medium. Set the root scale after Welcome has mounted
    // to exercise its icon without changing the fake host's preference behavior.
    await page.locator("html").evaluate((html) => html.setAttribute("data-text-size", "l"));
    await expect(page.locator("html")).toHaveAttribute("data-text-size", "l");
    const box = await mark.boundingBox();
    expect([box?.width, box?.height]).toEqual([56, 56]);
  });

  // Strings come from the shipped catalogues (src/i18n/*.json); ja and zh-Hans are detect-only here.
  const SHELL = {
    en: { ready: "Task controls connected", tab: "Language & display", group: "Text size", preview: "Aa กขค", changes: "Changes", s: "Small", m: "Medium", l: "Large" },
    th: { ready: "เชื่อมต่อการควบคุมงานแล้ว", tab: "ภาษาและการแสดงผล", group: "ขนาดตัวอักษร", preview: "Aa กขค", changes: "การเปลี่ยนแปลง", s: "S เล็ก", m: "M กลาง", l: "L ใหญ่" },
    ja: { ready: "タスクを操作できます", tab: "言語と表示", group: "文字サイズ", preview: "Aa あア字", changes: "変更", s: "小", m: "中", l: "大" },
    "zh-Hans": { ready: "已连接，可以管理任务", tab: "语言和显示", group: "字体大小", preview: "Aa 汉字", changes: "文件变更", s: "小", m: "中", l: "大" },
  } as const;
  for (const lang of ["en", "th", "ja", "zh-Hans"] as const) test(`scales text without overflowing the shell (${lang})`, async ({ page }) => {
    const text = SHELL[lang];
    if (lang !== "en") await page.addInitScript((value) => localStorage.setItem("lang", value), lang);
    await installFakeBridge(page, { models: MODELS });
    await page.goto(`${MANAGED_ROUTE}&th=light&ts=l`);
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-text-size", "l");
    await expect(page.locator("body")).toHaveCSS("font-size", "16.1px");
    await expect(page.getByText(text.ready, { exact: false })).toBeAttached();

    const noOverflow = async () => {
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => {
        const root = document.documentElement;
        return [root.clientWidth, root.clientHeight, root.scrollWidth, root.scrollHeight];
      })).toEqual([960, 640, 960, 640]);
      expect(await findClips(page)).toEqual([]);
    };

    await page.locator('[data-rail="settings"]').click();
    await page.getByRole("tab", { name: text.tab }).click();
    const control = page.getByRole("radiogroup", { name: text.group });
    const preview = page.getByText(text.preview, { exact: true });
    await expect(control.getByRole("radio", { name: text.l })).toBeChecked();
    const { width, height } = (await control.boundingBox())!;
    const options = [
      ["S", text.s, "12.09px"],
      ["M", text.m, "13px"],
      ["L", text.l, "14.95px"],
    ] as const;
    for (const [letter, option, font] of options) {
      await control.getByText(letter, { exact: true }).click();
      await expect(control.getByRole("radio", { name: option })).toBeChecked();
      await expect(preview).toHaveCSS("font-size", font);
      expect(await control.boundingBox()).toMatchObject({ width, height });
    }
    await noOverflow();

    await page.locator('[data-task-action="new"]').first().click();
    await expect(page.locator("[data-home]")).toBeVisible();
    await noOverflow();
    const composer = page.locator("#home-input");
    await expect(composer).toHaveCSS("font-size", "16.675px");
    await composer.fill("Plan my folder");
    await composer.press("Enter");
    await expect(page.getByText(REPLY, { exact: true })).toBeVisible();
    await noOverflow();

    await page.locator('[data-rail="changes"]').click();
    await expect(page.getByRole("heading", { level: 1, name: text.changes })).toBeVisible();
    await noOverflow();
  });
});

// The detector must fail what it claims to catch: one deliberately broken element per rule, injected into a real page.
test("the clipping detector fails each kind of clipped Thai text it checks for", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await thai(page);
  await installFakeBridge(page, { models: MODELS });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  await expect(page.locator("[data-home]")).toBeVisible();
  expect(await findClips(page), "the page is clean before the fixtures go in").toEqual([]);
  const long = "ข้อความภาษาไทยที่ยาวมากจนไม่พอดีกับกล่องนี้แน่นอน";
  await page.evaluate((text) => {
    const style = document.createElement("style");
    style.textContent = "[data-fx=badge]::after { content: attr(data-count) }";
    document.head.append(style);
    const box = document.createElement("div");
    box.style.cssText = "position: fixed; top: 80px; left: 120px; display: flex; flex-direction: column; gap: 8px; z-index: 99";
    box.innerHTML = `
      <button type="button" data-fx="spill" style="width: 60px; white-space: nowrap; border: 1px solid">${text}</button>
      <span data-fx="ellipsis" style="display: block; width: 60px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">${text}</span>
      <div data-fx="cut" style="width: 80px; height: 20px; overflow: hidden">${text}</div>
      <input data-fx="placeholder" style="width: 80px" placeholder="${text}">
      <input data-fx="value" style="width: 80px" value="${text}">
      <textarea data-fx="textarea" style="width: 80px; height: 24px; overflow: hidden" placeholder="${text}"></textarea>
      <select data-fx="select" style="width: 60px"><option>${text}</option></select>
      <span aria-hidden="true" data-fx="badge" data-count="${text}" style="display: block; width: 20px; overflow: hidden; white-space: nowrap"></span>`;
    document.body.append(box);
    const left = document.createElement("div");
    left.dataset.fx = "left";
    left.style.cssText = "position: fixed; top: 300px; left: -40px";
    left.textContent = "เลยขอบซ้าย";
    const right = document.createElement("div");
    right.dataset.fx = "right";
    right.style.cssText = "position: fixed; top: 300px; right: -40px";
    right.textContent = "เลยขอบขวา";
    const below = document.createElement("div");
    below.dataset.fx = "below";
    below.style.cssText = "position: fixed; top: 700px; left: 200px";
    below.textContent = "อยู่ใต้ขอบหน้าต่าง";
    document.body.append(left, right, below);
    // Codex round 2: (1) a field whose Thai placeholder runs past the right edge; (2) a fixed label below the window on
    // a page that does scroll; (3) Thai text painted far past the right edge from a box that ends inside the window.
    const edge = document.createElement("input");
    edge.dataset.fx = "edge-input";
    edge.placeholder = text;
    edge.style.cssText = "position: fixed; top: 360px; left: 760px; width: 400px";
    const fixedBelow = document.createElement("div");
    fixedBelow.dataset.fx = "fixed-below";
    fixedBelow.style.cssText = "position: fixed; top: 900px; left: 300px";
    fixedBelow.textContent = "ป้ายที่ตรึงไว้ใต้หน้าต่าง";
    const painted = document.createElement("div");
    painted.dataset.fx = "painted-past";
    painted.style.cssText = "position: fixed; top: 420px; left: 840px; width: 100px; white-space: nowrap";
    painted.textContent = text + text;
    const tall = document.createElement("div");
    tall.style.cssText = "height: 3000px";
    document.body.style.overflow = "auto";
    // Codex round 3: (4) a box that scrolls only vertically must not excuse a nowrap label cut horizontally; (5) a large
    // ::after placed 160px into an overflow-hidden host, cut by the host's right edge.
    const axis = document.createElement("div");
    axis.dataset.fx = "axis";
    axis.style.cssText = "position: fixed; top: 470px; left: 300px; width: 110px; height: 60px; overflow-x: hidden; overflow-y: auto";
    axis.innerHTML = `<div style="white-space: nowrap; width: max-content">${text}</div><div style="height: 300px"></div>`;
    const pseudoStyle = document.createElement("style");
    pseudoStyle.textContent = "[data-fx=pseudo-offset]::after { content: attr(data-label); position: absolute; left: 160px; top: 4px; font-size: 24px; white-space: nowrap }";
    document.head.append(pseudoStyle);
    const pseudoHost = document.createElement("div");
    pseudoHost.dataset.fx = "pseudo-offset";
    pseudoHost.dataset.label = text;
    pseudoHost.style.cssText = "position: fixed; top: 540px; left: 20px; width: 520px; height: 40px; overflow: hidden";
    // Control: in-flow text below the window on a page that scrolls can be reached, so it is not reported.
    const reachable = document.createElement("div");
    reachable.dataset.fx = "reachable";
    reachable.textContent = "ข้อความที่เลื่อนลงไปอ่านได้";
    document.body.append(edge, fixedBelow, painted, axis, pseudoHost, tall, reachable);
  }, long);
  const clips = await findClips(page);
  const found = (fx: string, kind: string) => clips.some((c) => c.where.includes(`[data-fx=${fx}]`) && c.kind === kind);
  for (const [fx, kind] of [
    ["spill", "spills"], ["ellipsis", "ellipsis"], ["cut", "clipped"], ["placeholder", "clipped"],
    ["value", "clipped"], ["textarea", "clipped"], ["select", "clipped"], ["badge", "clipped"],
    ["left", "outside-window"], ["right", "outside-window"], ["below", "outside-window"],
    ["edge-input", "outside-window"], ["fixed-below", "outside-window"], ["painted-past", "outside-window"],
    ["axis", "clipped"], ["pseudo-offset", "clipped"],
  ]) expect(found(fx!, kind!), `${fx} reported as ${kind}: ${JSON.stringify(clips)}`).toBe(true);
  expect(clips.filter((c) => c.where.includes("[data-fx=reachable]")), "reachable by scrolling the page").toEqual([]);
});

/**
 * F20 in real Chromium: an input method composes Thai, and the Enter that commits the word is a keydown with keyCode 229
 * (isComposing while the composition is open). Neither the Home composer nor the task composer may send on it. The
 * macOS app's WKWebView is checked by hand (see the PR); the unit tests cover WebKit's order (composition already ended).
 */
async function imeCommitEnter(page: Page, word: string) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: word, selectionStart: word.length, selectionEnd: word.length });
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
  await cdp.send("Input.insertText", { text: word });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.detach();
}

test("TH IME (F20, Chromium): the Enter that commits a Thai word sends nothing, on Home and in a task", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await thai(page);
  const bridge = await installFakeBridge(page, { models: MODELS });
  bridge.hold = true;
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const home = page.getByRole("textbox", { name: "ข้อความถึง chela" });
  await expect(home).toBeFocused();
  await imeCommitEnter(page, "สรุป");
  await expect(home).toHaveValue("สรุป");
  // A create keeps the draft intact but makes Home read-only while its reply is held.
  await expect(home).toBeEditable();
  await page.keyboard.press("Enter");
  const creates = () => bridge.managed.filter((c) => c.type === "create");
  await expect.poll(creates).toHaveLength(1);
  await expect(home).not.toBeEditable();
  bridge.release();
  await expect(page.getByRole("tab", { name: /^งาน 1/ })).toBeVisible();
  expect(creates()).toHaveLength(1);
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").map((c) => c.text)).toEqual(["สรุป"]);

  const box = page.getByRole("textbox", { name: "ข้อความถึง chela" });
  await box.click();
  await imeCommitEnter(page, "ไฟล์");
  await expect(box).toHaveValue("ไฟล์");
  await page.keyboard.press("Enter");
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").map((c) => c.text)).toEqual(["สรุป", "ไฟล์"]);
});
