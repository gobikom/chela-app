import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE, type FakeBridge } from "./fake-bridge";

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
 * Visible text that does not fit:
 * - an element whose content is wider or taller than its box while it hides the rest (overflow hidden/clip, an ellipsis,
 *   a line clamp), or that needs a horizontal scroll bar;
 * - text that spills outside a control's border;
 * - a field (input, textarea, select) whose placeholder, value or chosen option is wider than the field, or (textarea)
 *   taller than it while the field cannot scroll to it;
 * - text past the window's left or right edge, or below the window's bottom where no ancestor scrolls to it.
 * "Visible" means rendered: display, visibility and a size over 1px (so screen-reader-only text is out), not aria-hidden,
 * which also marks decoration that is on screen (the rail's change count). Text drawn by ::before/::after counts.
 */
async function findClips(page: Page): Promise<Clip[]> {
  return page.evaluate(() => {
    const out: { kind: string; text: string; where: string }[] = [];
    const describe = (el: Element) => {
      const parts: string[] = [];
      for (let e: Element | null = el; e && parts.length < 3; e = e.parentElement) {
        const attrs = [...e.attributes].filter((a) => a.name.startsWith("data-") || a.name === "role" || a.name === "id").map((a) => `[${a.name}${a.value ? `=${a.value}` : ""}]`).join("");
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
    const pseudo = (el: Element) => ["::before", "::after"].map((p) => getComputedStyle(el, p).content)
      .filter((c) => c && c !== "none" && c !== "normal" && c !== '""')
      .map((c) => (c.startsWith('"') ? c.slice(1, -1) : c.startsWith("attr(") ? (el.getAttribute(c.slice(5, -1)) ?? "") : "")).join("");
    const own = (el: Element) => ([...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? "").join("") + pseudo(el)).trim();
    const text = (el: Element) => ((el.textContent ?? "") + pseudo(el)).replace(/\s+/g, " ").trim().slice(0, 80);
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    // A scroll container above `el` that can bring it into view (or the page itself, when it scrolls).
    const scrolls = (el: Element) => {
      for (let e: Element | null = el.parentElement; e; e = e.parentElement) {
        const s = getComputedStyle(e);
        if ((s.overflowY === "auto" || s.overflowY === "scroll") && e.scrollHeight > e.clientHeight + 1) return true;
      }
      const root = document.scrollingElement!;
      return getComputedStyle(document.body).overflowY !== "hidden" && root.scrollHeight > root.clientHeight + 1;
    };
    const canvas = document.createElement("canvas").getContext("2d")!;
    const measure = (value: string, s: CSSStyleDeclaration) => {
      canvas.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
      canvas.letterSpacing = s.letterSpacing === "normal" ? "0px" : s.letterSpacing;
      return canvas.measureText(value).width;
    };
    const px = (v: string) => Number.parseFloat(v) || 0;
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      if (el instanceof SVGElement) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1 || hidden(el)) continue;
      const s = getComputedStyle(el);
      const inner = r.width - px(s.paddingLeft) - px(s.paddingRight) - px(s.borderLeftWidth) - px(s.borderRightWidth);
      if (el instanceof HTMLInputElement && ["text", "search", ""].includes(el.type)) {
        const shown = el.value || el.placeholder;
        if (shown && measure(shown, s) > inner + 1) out.push({ kind: el.value ? "field-value" : "field-placeholder", text: shown.slice(0, 80), where: describe(el) });
        continue;
      }
      if (el instanceof HTMLSelectElement) {
        const shown = el.selectedOptions[0]?.text ?? "";
        if (shown && measure(shown, s) > inner + 1) out.push({ kind: "field-select", text: shown.slice(0, 80), where: describe(el) });
        continue;
      }
      if (el instanceof HTMLTextAreaElement) {
        // The placeholder cannot scroll: lay it out in a twin with the field's own box and font.
        if (!el.value && el.placeholder) {
          const twin = document.createElement("div");
          for (const prop of ["font", "letterSpacing", "lineHeight", "padding", "border", "boxSizing", "whiteSpace", "overflowWrap", "wordBreak"] as const) twin.style[prop] = s[prop];
          Object.assign(twin.style, { position: "absolute", visibility: "hidden", left: "0", top: "0", width: `${r.width}px` });
          twin.textContent = el.placeholder;
          document.body.append(twin);
          const need = twin.getBoundingClientRect().height;
          twin.remove();
          if (need > r.height + 1) out.push({ kind: "field-placeholder", text: el.placeholder.slice(0, 80), where: describe(el) });
        }
        continue;
      }
      if (text(el) === "") continue;
      const clipsX = s.overflowX === "hidden" || s.overflowX === "clip";
      const clipsY = s.overflowY === "hidden" || s.overflowY === "clip";
      if (el.scrollWidth > el.clientWidth + 1 && (clipsX || s.textOverflow === "ellipsis")) out.push({ kind: "clipped-x", text: text(el), where: describe(el) });
      else if (el.scrollWidth > el.clientWidth + 1 && (s.overflowX === "auto" || s.overflowX === "scroll") && el.tagName !== "PRE" && el.tagName !== "CODE") out.push({ kind: "scroll-x", text: text(el), where: describe(el) });
      if (el.scrollHeight > el.clientHeight + 1 && clipsY && s.webkitLineClamp === "none") out.push({ kind: "clipped-y", text: text(el), where: describe(el) });
      if (s.webkitLineClamp !== "none" && el.scrollHeight > el.clientHeight + 1) out.push({ kind: "line-clamped", text: text(el), where: describe(el) });
      if (own(el) !== "") {
        if (r.right > width + 1) out.push({ kind: "past-window-right", text: text(el), where: describe(el) });
        if (r.left < -1) out.push({ kind: "past-window-left", text: text(el), where: describe(el) });
        if (r.bottom > height + 1 && !scrolls(el)) out.push({ kind: "below-window", text: text(el), where: describe(el) });
      }
      // Text that spills out of a bordered or filled control (overflow visible: it paints outside the box).
      const control = el.matches("button, a, [role=tab], [role=option], [role=radio], label, [data-chip], [data-badge]");
      if (control) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const parent = node.parentElement;
          if (!parent || (node.textContent ?? "").trim() === "" || hidden(parent) || parent.closest("[role=tooltip]")) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const t = range.getBoundingClientRect();
          if (t.width > 0 && (t.left < r.left - 1 || t.right > r.right + 1 || t.top < r.top - 2 || t.bottom > r.bottom + 2)) {
            out.push({ kind: "spills", text: text(el), where: describe(el) });
            break;
          }
        }
      }
    }
    return out;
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
    await page.waitForTimeout(300);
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
    await page.waitForTimeout(300);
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

  test("TH: task view — chat, approval card, error cards, Workspace activity, task chips", async ({ page }) => {
    await thai(page);
    const bridge = await installFakeBridge(page, { models: MODELS });
    await page.goto(MANAGED_ROUTE);
    await startTask(page, bridge);
    await check(page, "task-chat");

    await page.locator('[data-chips="task"] > button').first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await check(page, "task-folder-popover");
    await page.keyboard.press("Escape");
    await page.locator('[data-chip="task-model"]').hover();
    await check(page, "task-model-chip");
    await page.mouse.move(0, 0);

    for (const category of ["input_not_accepted", "upstream_warning", "approval_channel_unavailable", "sandbox_unavailable"]) bridge.push({ type: "activity", category });
    await expect(page.getByText("chela รายงานข้อผิดพลาดที่ไม่ทำให้หยุดทำงาน", { exact: true })).toBeVisible();
    await check(page, "task-workspace-activity");

    bridge.push({ type: "turn_started" });
    bridge.push({ type: "approval_asked", id: "a1", nonce: "n-a1", tool: "bash", action: "ls", action_masked: true, reason: "never-shown" });
    const card = page.locator("[data-approval-card]");
    await expect(card).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await check(page, "task-approval-card");
    await card.getByRole("button", { name: "ดูคำสั่งจริง" }).click();
    await check(page, "task-approval-card-open");
    bridge.push({ type: "approval_asked", id: "a2", nonce: "n-a2", tool: "web_fetch", action: "https://example.com", action_masked: false, reason: "never-shown" });
    await expect(card.getByText("1 จาก 2")).toBeVisible();
    await check(page, "task-approval-card-two");
    await page.waitForTimeout(700);
    await card.getByRole("button", { name: "ไม่อนุญาต" }).click();
    bridge.push({ type: "approval_resolved", id: "a1", decision: "reject", error: null });
    await expect(card.getByText("1 จาก 2")).toBeHidden();
    await check(page, "task-approval-card-second");
    await page.waitForTimeout(700);
    await page.locator("[data-approval-card]").getByRole("button", { name: "ไม่อนุญาต" }).click();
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

  test("TH: Changes (Files and Folders), Customize tabs, Settings tabs", async ({ page }) => {
    await thai(page);
    const bridge = await installFakeBridge(page, { models: MODELS });
    await page.goto(MANAGED_ROUTE);
    await startTask(page, bridge);

    await page.locator('[data-rail="changes"]').click();
    await expect(page.getByRole("heading", { level: 1, name: "การเปลี่ยนแปลง" })).toBeVisible();
    await check(page, "changes-files");
    await page.getByRole("button", { name: "โฟลเดอร์", exact: true }).click();
    await check(page, "changes-folders");

    await page.getByRole("button", { name: "ปรับแต่ง", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "ปรับแต่ง" })).toBeVisible();
    for (const [tab, name] of [["สกิล", "skills"], ["คำสั่งประจำ", "instructions"], ["การเชื่อมต่อ", "connectors"]] as const) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
      await check(page, `customize-${name}`);
    }

    await page.locator('[data-rail="settings"]').click();
    await expect(page.getByRole("heading", { level: 1, name: "ตั้งค่า" })).toBeVisible();
    for (const [tab, name] of [["บริการ AI", "ai"], ["ความปลอดภัย", "safety"], ["ภาษาและการแสดงผล", "display"], ["เกี่ยวกับ", "about"]] as const) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
      await check(page, `settings-${name}`);
      if (name === "ai") {
        // The "Model for new tasks" select sits below the fold: its chosen option must fit the field.
        await page.getByRole("combobox").scrollIntoViewIfNeeded();
        await check(page, "settings-ai-defaults");
      }
    }
  });

  test("TH: the ⌘K palette", async ({ page }) => {
    await thai(page);
    const bridge = await installFakeBridge(page, { models: MODELS });
    await page.goto(MANAGED_ROUTE);
    await startTask(page, bridge);
    await page.locator('[data-header="search"]').click();
    await expect(page.locator("[data-palette]")).toBeVisible();
    await check(page, "palette");
    await page.keyboard.type("งาน");
    await check(page, "palette-filtered");
  });

  // The bundled setup window (desktop/setup) in Thai, served from disk with a fake Tauri IPC, as in setup-page.spec.ts.
  const ORIGIN = "http://setup.test";
  const DIR = resolve(process.cwd(), "..", "desktop", "setup");
  const TYPES: Record<string, string> = { "index.html": "text/html", "setup.js": "text/javascript", "setup.css": "text/css" };
  const SETUP = {
    version: 1, session: 1, code: null, mode: "setup", need: "missing", failure: null, editable: true, language: "th",
    models: ["chatgpt-codex/gpt-6.2-sol", "chatgpt-codex/gpt-6.2", "agent/claude-sonnet-5", "grok-sub/grok-4.7"], model: null,
    working_directory: "/home/u/project", suggested_folder: "/home/u/chela", suggested_folder_exists: false, folder_confined: true,
  };
  async function openSetup(page: Page, status: Record<string, unknown>) {
    await page.unrouteAll();
    await page.route(`${ORIGIN}/**`, (route) => {
      const name = new URL(route.request().url()).pathname.slice(1) || "index.html";
      const type = TYPES[name];
      if (!type) return route.fulfill({ status: 404, body: "" });
      return route.fulfill({ status: 200, contentType: type, body: readFileSync(resolve(DIR, name)) });
    });
    await page.addInitScript((st) => {
      const replies: Record<string, unknown> = {
        setup_status: st,
        setup_find_chela: { path: "/home/u/.local/bin/chela", status: "ok" },
        setup_save: { next: "reopen", status: { ...st, mode: "saved", version: 10 } },
      };
      (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
        invoke: (cmd: string) => (cmd in replies ? Promise.resolve(replies[cmd]) : Promise.reject("not_allowed")),
      };
    }, status);
    await page.goto(`${ORIGIN}/index.html`);
    await expect(page.locator("html")).toHaveAttribute("lang", "th");
  }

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
  }, long);
  const clips = await findClips(page);
  const found = (fx: string, kind: string) => clips.some((c) => c.where.includes(`[data-fx=${fx}]`) && c.kind === kind);
  for (const [fx, kind] of [
    ["spill", "spills"], ["ellipsis", "clipped-x"], ["cut", "clipped-y"], ["placeholder", "field-placeholder"],
    ["value", "field-value"], ["textarea", "field-placeholder"], ["select", "field-select"], ["badge", "clipped-x"],
    ["left", "past-window-left"], ["right", "past-window-right"], ["below", "below-window"],
  ]) expect(found(fx!, kind!), `${fx} reported as ${kind}: ${JSON.stringify(clips)}`).toBe(true);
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
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const home = page.getByRole("textbox", { name: "ข้อความถึง chela" });
  await expect(home).toBeFocused();
  await imeCommitEnter(page, "สรุป");
  await expect(home).toHaveValue("สรุป");
  await page.waitForTimeout(300);
  expect(bridge.managed.filter((c) => c.type === "create")).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^งาน 1/ })).toBeVisible();
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);

  const box = page.getByRole("textbox", { name: "ข้อความถึง chela" });
  await box.click();
  await imeCommitEnter(page, "ไฟล์");
  await expect(box).toHaveValue("ไฟล์");
  await page.waitForTimeout(300);
  expect(bridge.sent.filter((c) => c.type === "managed_prompt")).toHaveLength(1);
  await page.keyboard.press("Enter");
  await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(2);
});
