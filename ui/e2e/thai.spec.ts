import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE, type FakeBridge } from "./fake-bridge";

// v6 batch 5c: the Thai design pass. Every v6 screen in Thai at the 960x640 minimum window: no fixed text is clipped,
// cut with an ellipsis, spilled out of its control or pushed past the window. Thai has no spaces between words, so a
// long line only wraps where the browser finds a break; this sweep catches the places where it can't. Screenshots go to
// TH_SWEEP_DIR (default e2e/out/th) for the reviewer.
const OUT = process.env.TH_SWEEP_DIR ?? "e2e/out/th";
const SIZE = { width: 960, height: 640 };
const MODELS = [
  { id: "agent/claude-sonnet-5", provider: "claude_code" },
  { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" },
  { id: "grok-sub/grok-4.7", provider: "grok" },
  { id: "anthropic/claude-x", provider: "anthropic" },
  { id: "openai/gpt-6", provider: "openai" },
];

type Clip = { kind: string; text: string; where: string };

/**
 * Visible text that does not fit: an element whose content is wider or taller than its box while it hides the rest
 * (overflow hidden/clip, or an ellipsis), text that spills outside a control's border, and anything past the window's
 * right edge. Scroll areas (overflow auto/scroll) may scroll vertically; a horizontal scroll bar is reported.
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
        if (s.display === "none" || s.visibility === "hidden" || e.classList.contains("sr-only") || e.getAttribute("aria-hidden") === "true" || e.hasAttribute("inert")) return true;
      }
      return false;
    };
    const own = (el: Element) => [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? "").join("").trim();
    const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    const width = document.documentElement.clientWidth;
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      if (el instanceof SVGElement || el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.tagName === "SELECT") continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || hidden(el) || text(el) === "") continue;
      const s = getComputedStyle(el);
      const clipsX = s.overflowX === "hidden" || s.overflowX === "clip";
      const clipsY = s.overflowY === "hidden" || s.overflowY === "clip";
      if (el.scrollWidth > el.clientWidth + 1 && (clipsX || s.textOverflow === "ellipsis")) out.push({ kind: "clipped-x", text: text(el), where: describe(el) });
      else if (el.scrollWidth > el.clientWidth + 1 && (s.overflowX === "auto" || s.overflowX === "scroll") && el.tagName !== "PRE" && el.tagName !== "CODE") out.push({ kind: "scroll-x", text: text(el), where: describe(el) });
      if (el.scrollHeight > el.clientHeight + 1 && clipsY && s.webkitLineClamp === "none") out.push({ kind: "clipped-y", text: text(el), where: describe(el) });
      if (s.webkitLineClamp !== "none" && el.scrollHeight > el.clientHeight + 1) out.push({ kind: "line-clamped", text: text(el), where: describe(el) });
      if (r.right > width + 1 && own(el) !== "") out.push({ kind: "past-window", text: text(el), where: describe(el) });
      // Text that spills out of a bordered or filled control (overflow visible: it paints outside the box).
      const control = el.matches("button, a, [role=tab], [role=option], [role=radio], label, [data-chip], [data-badge]");
      if (control) {
        // Only the text a sighted user sees: not screen-reader-only words, not a tooltip the control hosts.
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
  await page.screenshot({ path: `${OUT}/${name}.png` });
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

test.beforeEach(async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(SIZE);
});

test("TH 960x640: Welcome, all four steps", async ({ page }) => {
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

test("TH 960x640: Home, its chips and popovers, and the open-tasks list", async ({ page }) => {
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

test("TH 960x640: task view — chat, approval card, error cards, Workspace activity, task chips", async ({ page }) => {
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

test("TH 960x640: Changes (Files and Folders), Customize tabs, Settings tabs", async ({ page }) => {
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
  }
});

test("TH 960x640: the ⌘K palette", async ({ page }) => {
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

test("TH 960x640: desktop setup page — form, failed, saved", async ({ page }) => {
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
