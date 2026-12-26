import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// QA7 minors: M1 skill picker with no match (keyboard + live region), M2 the imported-chat heading cut at two lines, M4 sidebar Recent rows at one line.
// A stub desktop host (`__TAURI_INTERNALS__.invoke`) lists and imports three chats with long titles; no real chat folder is read. Every wait is on what the page shows.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const LONG_EN = "Go through every supplier invoice from the last quarter and list the ones paid late, paid in part or still overdue, then draft a polite reminder for each supplier";
// Long enough to need more than two lines with any Thai font (CI's Linux fonts are narrower than the Mac's), and within the 200-character title limit.
const LONG_TH = "สรุปยอดขายประจำเดือนและรายการสินค้าที่ขายดีที่สุดสำหรับร้านค้าออนไลน์ของฉันในไตรมาสที่ผ่านมาพร้อมเปรียบเทียบกับปีก่อนและแนวโน้มของลูกค้าประจำ แล้วเขียนสรุปให้ทีมขายพร้อมข้อเสนอแนะ";

async function installHost(page: Page, titles: [string, string, string]) {
  await page.addInitScript((names) => {
    const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
    const load = (): Record<string, unknown>[] => JSON.parse(localStorage.getItem("e2e-history") ?? "[]") as Record<string, unknown>[];
    const save = (rows: Record<string, unknown>[]) => localStorage.setItem("e2e-history", JSON.stringify(rows));
    const uuid = (n: number) => `649b28cc-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const chat = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n" +
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `Answer to: ${text}` }] } });
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: { action: string; id?: string; ids?: number[]; entry?: Record<string, unknown> } }) => {
        if (command !== "chat_history" || !args?.request) throw "unavailable";
        const { action, id, ids, entry } = args.request;
        switch (action) {
          case "list": return { outcome: "ok", notice: "none", generation: 0, entries: load().map(({ messages, ...rest }) => ({ ...rest, messageCount: (messages as unknown[]).length })) };
          case "get": { const found = load().find((row) => row.id === id); return found ? { outcome: "chat", entry: found } : { outcome: "invalid" }; }
          case "put": save([...load().filter((row) => row.id !== entry!.id), entry!]); return { outcome: "saved" };
          case "remove": save(load().filter((row) => row.id !== id)); return { outcome: "removed" };
          case "clear": save([]); return { outcome: "cleared" };
          case "quit_ready": return { outcome: "ready" };
          case "continue_folder": return { outcome: "continue_folder", folder: ({ "/Users/e2e/Work/shop": "~/Work/shop", "/Users/e2e/Work/receipts": "~/Work/receipts" } as Record<string, string>)[(args.request as { folder?: string }).folder ?? ""] ?? null };
          case "sources": {
            const have = new Set(load().map((row) => row.origin));
            const rows = [1, 2, 3].map((i) => ({ id: i, title: names[i - 1], modified: 1766400000000 - i * 86400000, bytes: 84000 + i * 9000, source: "claude_code", imported: have.has(uuid(i)), folder: i === 3 ? null : i === 1 ? "shop" : "receipts" }));
            return { outcome: "sources", scan: 1, partial: false, rows, sources: [{ source: "claude_code", status: "found", count: 3 }, { source: "codex", status: "missing", count: 0 }] };
          }
          case "import_sources":
            return { outcome: "imported", items: ids!.map((n) => ({ id: n, outcome: "picked", text: chat(names[n - 1]!), import_id: n, origin: uuid(n), source: "claude_code", tail: false, title: names[n - 1], folder: n === 1 ? "/Users/e2e/Work/shop" : n === 2 ? "/Users/e2e/Work/receipts" : null })) };
          default: return { outcome: "invalid" };
        }
      },
    };
  }, titles);
}

async function bootImported(page: Page, lang: "en" | "th", width: number, height: number, titles: [string, string, string]) {
  await page.setViewportSize({ width, height });
  await installFakeBridge(page);
  await installHost(page, titles);
  await page.goto(MANAGED_ROUTE);
  if (lang === "th") {
    await page.locator('[data-rail="settings"]').click();
    await page.getByRole("tab", { name: "Language & display" }).click();
    await page.getByText("ภาษาไทย", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "th");
  }
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: lang === "th" ? "ประวัติแชท" : "Chat history" }).click();
  await page.locator("[data-import-source=claude_code]").waitFor();
  await page.getByRole("button", { name: lang === "th" ? "เลือกแชทที่ยังไม่ได้นำเข้าทั้งหมด" : "Select all new" }).first().click();
  await page.locator("[data-import-run]").click();
  await expect(page.locator("[data-import-result]")).toContainText(/./);
  await page.locator('[data-rail="home"]').click();
  await expect(page.locator("[data-closed-task]")).toHaveCount(3);
}

const lines = (page: Page, selector: string) => page.locator(selector).first().evaluate((el) => {
  const cs = getComputedStyle(el);
  const lh = cs.lineHeight === "normal" ? parseFloat(cs.fontSize) * 1.2 : parseFloat(cs.lineHeight);
  return { height: el.getBoundingClientRect().height, lh, lines: el.getBoundingClientRect().height / lh, cut: el.scrollHeight > el.clientHeight + 1 };
});

// ---- M1 ----
const INFO = {
  type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 3, connectors: 0, skill_details: true,
  skill_list: { items: [{ name: "review:quick", source: "project_commands" }, { name: "lint", source: "project_commands" }, { name: "format", source: "project_skills" }], hidden: 0 },
};
for (const scheme of ["light", "dark"] as const) {
  test(`M1 ${scheme}: "/zzz" has no empty list, says so in a status region, drops the arrow hints, and the keys do nothing harmful`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await page.emulateMedia({ colorScheme: scheme });
    const bridge = await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await page.locator('[data-task-action="new"]').first().click();
    const box = page.getByRole("textbox", { name: "Message to chela" });
    await box.fill("Plan my folder");
    await box.press("Enter");
    await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
    bridge.push(INFO);
    await expect(page.locator('[data-chip="skills"]')).toBeVisible();
    await box.click();
    await box.pressSequentially("/");
    const popover = page.getByRole("dialog", { name: "Skills" });
    await expect(popover.getByRole("listbox")).toBeVisible();
    await expect(popover.getByText("↑↓ choose")).toBeVisible();
    await expect(box).toHaveAttribute("aria-controls", /.+/);
    await box.pressSequentially("zzz");
    // The words are in a polite status region; there is no listbox; the box points at nothing that is gone.
    await expect(popover.getByRole("status")).toHaveText("No skill matches that.");
    await expect(popover.getByRole("listbox")).toHaveCount(0);
    await expect(popover.getByRole("option")).toHaveCount(0);
    await expect(box).not.toHaveAttribute("aria-controls", /.*/);
    await expect(box).not.toHaveAttribute("aria-activedescendant", /.*/);
    // The footer keeps only the way out.
    await expect(popover.getByText("↑↓ choose")).toHaveCount(0);
    await expect(popover.getByText("↵ insert")).toHaveCount(0);
    await expect(popover.getByText("esc close")).toBeVisible();
    const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
    // Arrows change nothing and keep focus in the box; Escape closes and leaves the text.
    await box.press("ArrowDown");
    await box.press("ArrowUp");
    await expect(box).toHaveValue("/zzz");
    await expect(box).toBeFocused();
    await box.press("Escape");
    await expect(popover).toHaveCount(0);
    await expect(box).toHaveValue("/zzz");
    await expect(box).toBeFocused();
    // Back to a real word: the list returns with its hints and the box points at it again.
    await box.fill("");
    await box.pressSequentially("/for");
    await expect(page.getByRole("dialog", { name: "Skills" }).getByRole("option")).toHaveCount(1);
    await expect(box).toHaveAttribute("aria-controls", /.+/);
    await expect(page.getByRole("dialog", { name: "Skills" }).getByText("↑↓ choose")).toBeVisible();
  });
}

// ---- M2 ----
for (const [lang, title, other] of [["en", LONG_EN, LONG_TH], ["th", LONG_TH, LONG_EN]] as const) {
  test(`M2 ${lang}: a long imported title is two lines at most at 960x640, whole as the heading's name and tooltip, with the transcript kept`, async ({ page }) => {
    await bootImported(page, lang, 960, 640, [title, other, "Rename photos"]);
    await page.locator("[data-closed-task]").filter({ hasText: title.slice(0, 12) }).click();
    const h1 = page.locator("h1:not(.sr-only)").first();
    await expect(h1).toContainText(title.slice(0, 12));
    const heading = await lines(page, "h1:not(.sr-only)");
    // At most two lines tall, and the clamp really cut something (the title is longer than two lines).
    expect(heading.lines).toBeLessThanOrEqual(2.05);
    expect(heading.cut).toBe(true);
    // Nothing is hidden from a reader: the whole title is the name and the tooltip.
    await expect(h1).toHaveAccessibleName(title);
    await expect(h1).toHaveAttribute("title", title);
    // The source / folder line is one line and stays inside the page.
    const detail = await lines(page, "[data-closed-detail]");
    expect(detail.lines).toBeLessThanOrEqual(1.6);
    // The transcript keeps room (before the clamp it was 118px for a 3-line English title and 99px for Thai, at 960x640).
    const scroller = await page.locator("[data-closed-scroll]").evaluate((el) => el.clientHeight);
    expect(scroller).toBeGreaterThanOrEqual(120);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  });
}

// ---- M4 ----
for (const width of [1280, 960]) {
  test(`M4 ${width}: Recent rows are one line with an ellipsis, all the same height, whole title as name and tooltip, focus ring inside`, async ({ page }) => {
    await bootImported(page, "en", width, 800, [LONG_EN, LONG_TH, "Rename photos"]);
    const rows = page.locator("[data-recent-item]");
    await expect(rows).toHaveCount(3);
    const info = await rows.evaluateAll((els) => els.map((el) => {
      const text = el.querySelector("bdi")!;
      const cs = getComputedStyle(text);
      const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
      return { h: Math.round(el.getBoundingClientRect().height), textH: text.getBoundingClientRect().height / lh, cut: text.scrollWidth > text.clientWidth + 1, label: el.getAttribute("aria-label"), title: el.getAttribute("title"), shown: text.textContent };
    }));
    expect(new Set(info.map((r) => r.h)).size, JSON.stringify(info.map((r) => r.h))).toBe(1);
    for (const row of info) {
      expect(row.textH).toBeLessThanOrEqual(1.1);
      expect(row.title).toBe(row.shown);
      expect(row.label).toContain(row.shown!);
    }
    // The two long titles are cut with an ellipsis; the short one is not.
    expect(info.filter((r) => r.cut).length).toBe(2);
    // Focus by keyboard: the ring is the row's own inset ring, and the row sits whole inside the Recent list's box (nothing clips it).
    await rows.first().focus();
    // Move away and back by keyboard so the browser treats it as keyboard focus (:focus-visible).
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(rows.first()).toBeFocused();
    const inside = await rows.first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      const clipper = el.closest("[data-recent]")!.parentElement!.closest<HTMLElement>("[class*='overflow']") ?? document.body;
      const c = clipper.getBoundingClientRect();
      const ring = getComputedStyle(el).boxShadow + " " + getComputedStyle(el).outlineStyle;
      return { left: r.left >= c.left - 0.5, right: r.right <= c.right + 0.5, top: r.top >= c.top - 0.5, ring };
    });
    expect(inside.left && inside.right && inside.top, JSON.stringify(inside)).toBe(true);
    expect(inside.ring).not.toMatch(/^none none$/);
    const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  });
}
