import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #492 PR5: the import picker in Settings › Chat history, against a stub desktop host (`__TAURI_INTERNALS__.invoke`) that answers
// `chat_history` list | put | sources | import_sources and keeps its "files" in localStorage, so a relaunch finds them like files on disk. The
// chat texts are small inline Claude Code lines; no real chat folder is read. Every wait is on what the page shows, never on time.

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
type Scenario = "none" | "one" | "unreadable" | "many" | "sixty" | "large" | "longfolder" | "terminal";
const WORDS = {
  en: { tab: "Chat history", selectNew: "Select all new", already: "Already imported", empty: "Nothing to import yet", again: "Check again", partial: "Imported 1 of 2. 1 chat couldn't be read.", cap: "You can import up to 50 chats at a time.", ok2: "Imported 2 chats. They're in Recent." },
  th: { tab: "ประวัติแชท", selectNew: "เลือกแชทที่ยังไม่ได้นำเข้าทั้งหมด", already: "นำเข้าแล้ว", empty: "ยังไม่มีอะไรให้นำเข้า", again: "ค้นหาอีกครั้ง", partial: "นำเข้าได้ 1 จาก 2 แชท มี 1 แชทที่อ่านไม่ได้", cap: "นำเข้าได้ครั้งละไม่เกิน 50 แชท", ok2: "นำเข้า 2 แชทแล้ว ดูได้ที่ ล่าสุด" },
} as const;

/** The stub host. `scenario` decides what a scan finds; `origins` of stored chats make a row "imported" on the next scan. */
async function installHost(page: Page, scenario: Scenario) {
  await page.addInitScript((kind) => {
    const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
    const load = (): Record<string, unknown>[] => JSON.parse(localStorage.getItem("e2e-history") ?? "[]") as Record<string, unknown>[];
    const save = (rows: Record<string, unknown>[]) => localStorage.setItem("e2e-history", JSON.stringify(rows));
    const uuid = (n: number) => `649b28cc-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const chat = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n" +
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `Answer to: ${text}` }] } });
    const TITLES = ["Fix the login page on the shop site", "Turn receipts into an expense table", "Rename photos from the Chiang Mai trip", "Draft the monthly sales summary", "Clean up the customer list and remove duplicate names from last year", "Write a thank-you email to a supplier", "Compare two quotations and list the differences", "Notes for Monday's meeting", "Plan the stock count", "Summarise supplier emails", "Translate the price list", "Tidy the invoices folder"];
    let scans = 0;
    let imports = 0;
    // What the host has read in this run: a scan calls those chats imported at once, like the real host's own record (#541).
    const readNow = new Set<number>();
    const count = kind === "none" ? 0 : kind === "one" || kind === "terminal" ? 3 : kind === "unreadable" ? 2 : kind === "many" || kind === "longfolder" ? 22 : kind === "sixty" ? 60 : 300;
    const terminal = {
      version: 1, id: "649b28cc000040008000000000000999", source: "closed", number: 0, name: "A Terminal session", folder: null,
      closedAt: 1766400000000, truncated: false, tooLong: false,
    };
    const titleOf = (i: number) => (kind === "longfolder" && i === 12 ? "Go through every supplier invoice from the last quarter and list the ones paid late, paid in part or still overdue" : TITLES[i] ?? `Large chat ${i + 1}`);
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: { action: string; id?: string; ids?: number[]; entry?: Record<string, unknown> } }) => {
        if (command !== "chat_history" || !args?.request) throw "unavailable";
        const { action, id, ids, entry } = args.request;
        switch (action) {
          case "list": return { outcome: "ok", notice: "none", generation: 0, entries: load().map(({ messages, ...rest }) => ({ ...rest, messageCount: (messages as unknown[]).length })) };
          case "get": {
            const found = load().find((row) => row.id === id);
            return found ? { outcome: "chat", entry: found } : { outcome: "invalid" };
          }
          case "put": save([...load().filter((row) => row.id !== entry!.id), entry!]); return { outcome: "saved" };
          case "remove": save(load().filter((row) => row.id !== id)); return { outcome: "removed" };
          case "clear": save([]); return { outcome: "cleared" };
          case "quit_ready": return { outcome: "ready" };
          // The host's check of a stored work folder: an ordinary one comes back in display form.
          case "continue_folder": return { outcome: "continue_folder", folder: ({ "/Users/e2e/Work/shop": "~/Work/shop", "/Users/e2e/Work/receipts": "~/Work/receipts" } as Record<string, string>)[(args.request as { folder?: string }).folder ?? ""] ?? null };
          case "sources": {
            const have = new Set(load().map((row) => row.origin));
            const rows = Array.from({ length: count }, (_, i) => ({ id: i + 1, title: titleOf(i), modified: 1766400000000 - i * 86400000, bytes: 84000 + i * 9000, source: i % 3 === 2 ? "codex" : "claude_code", imported: have.has(uuid(i + 1)) || readNow.has(i + 1), folder: i % 4 === 3 ? null : i % 4 === 0 ? "shop" : i % 4 === 1 ? "receipts" : kind === "longfolder" ? "สรุปประชุมฝ่ายขายประจำไตรมาส-2026" : "สรุปประชุมประจำสัปดาห์" }));
            const cx = rows.filter((r) => r.source === "codex").length;
            const terminalRows = kind === "terminal" ? [{ id: 999, source: "terminal", title: terminal.name, folder: "shop", modified: terminal.closedAt, imported: load().some((row) => row.id === terminal.id) }] : [];
            return { outcome: "sources", scan: ++scans, partial: false, rows: [...terminalRows, ...rows], sources: [
              ...(terminalRows.length ? [{ source: "terminal", status: "found", count: 1 }] : []),
              { source: "claude_code", status: rows.length - cx > 0 ? "found" : "missing", count: rows.length - cx },
              { source: "codex", status: cx > 0 ? "found" : "missing", count: cx }] };
          }
          case "import_sources": {
            const nth = (imports += 1);
            await (window as unknown as { __gate?: Promise<void> }).__gate;
            // #502: a test can hold the second batch to look at the progress line.
            if (nth === 2) await (window as unknown as { __gate2?: Promise<void> }).__gate2;
            if (kind === "terminal" && ids?.length === 1 && ids[0] === 999) {
              const messages = [{ role: "user", text: "A question from Terminal" }];
              save([...load(), { ...terminal, messages }]);
              return { outcome: "imported", items: [{ id: 999, outcome: "saved", entry: { ...terminal, messageCount: messages.length } }] };
            }
            for (const n of ids!) readNow.add(n);
            return { outcome: "imported", items: ids!.map((n) => kind === "unreadable" && n === 2
              ? { id: n, outcome: "failed" }
              : { id: n, outcome: "picked", text: chat(titleOf(n - 1)), import_id: n, origin: uuid(n), source: n % 3 === 0 ? "codex" : "claude_code", tail: false,
                title: titleOf(n - 1), folder: n === 1 ? "/Users/e2e/Work/shop" : n === 2 ? "/Users/e2e/Work/receipts" : null }) };
          }
          default: return { outcome: "invalid" };
        }
      },
    };
  }, scenario);
}

async function switchToThai(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  await page.getByText("ภาษาไทย", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "th");
}

async function openTab(page: Page, lang: "en" | "th") {
  if (lang === "th") await switchToThai(page);
  else await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: WORDS[lang].tab }).click();
}

async function start(page: Page, scenario: Scenario, opts: { lang?: "en" | "th"; scheme?: "light" | "dark"; size?: [number, number] } = {}) {
  const { lang = "en", scheme = "dark", size = [1280, 800] } = opts;
  await page.emulateMedia({ colorScheme: scheme });
  await page.setViewportSize({ width: size[0], height: size[1] });
  await installFakeBridge(page);
  await installHost(page, scenario);
  await page.goto(MANAGED_ROUTE);
  await expect(page.locator("html")).toHaveCSS("color-scheme", scheme);
  await openTab(page, lang);
  return WORDS[lang];
}

async function relaunch(page: Page, lang: "en" | "th" = "en") {
  await page.goto("about:blank");
  await page.goto(MANAGED_ROUTE);
  await openTab(page, lang);
}

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function noHorizontalScroll(page: Page, step: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `horizontal scroll at: ${step}`).toBeLessThanOrEqual(0);
  const column = await page.getByRole("tabpanel").evaluate((el) => { const s = el.closest(".overflow-auto") as HTMLElement | null; return s ? s.scrollWidth - s.clientWidth : 0; });
  expect(column, `column scroll at: ${step}`).toBeLessThanOrEqual(0);
}

/** WCAG 1.4.11: the box of every checkbox against the surface behind it, and the border of every picker button, is at least 3:1 (or a 4.5:1 label on its own fill). */
async function expectControlBorderContrast(page: Page, step: string) {
  const rows = await page.getByRole("tabpanel").evaluate((panel) => {
    const lum = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const surface = (el: Element): number[] => {
      for (let node: Element | null = el.parentElement; node; node = node.parentElement) {
        const c = parse(getComputedStyle(node).backgroundColor);
        if (c.length === 3 || (c.length === 4 && c[3]! > 0.99)) return c.slice(0, 3);
      }
      return [12, 12, 12];
    };
    return [...panel.querySelectorAll('input[type="checkbox"], input[type="text"], button')].map((el) => {
      const style = getComputedStyle(el);
      const border = parse(style.borderTopColor), back = surface(el);
      const a = border.length === 4 ? border[3]! : 1;
      const mixed = border.slice(0, 3).map((v, i) => v * a + back[i]! * (1 - a));
      const [hi, lo] = [lum(mixed), lum(back)].sort((x, y) => y - x);
      const fill = parse(style.backgroundColor);
      // A ghost button has no fill: its label sits on the surface behind it.
      const [lh, ll] = [lum(parse(style.color)), lum(fill.length === 4 && fill[3]! < 0.5 ? back : fill.slice(0, 3))].sort((x, y) => y - x);
      const checkbox = el.tagName === "INPUT" && (el as HTMLInputElement).type === "checkbox";
      const field = el.tagName === "INPUT" && !checkbox;
      // A text field's border must stand out from its own fill as well as from the surface around it.
      const fa = fill.length === 4 ? fill[3]! : 1;
      const fillMixed = fill.slice(0, 3).map((v, i) => v * fa + back[i]! * (1 - fa));
      const [fh, fl] = [lum(mixed), lum(fillMixed)].sort((x, y) => y - x);
      const fieldFill = (fh! + 0.05) / (fl! + 0.05);
      const disabled = el.getAttribute("aria-disabled") === "true" || (el as HTMLInputElement).disabled;
      return { name: (el.textContent ?? el.getAttribute("data-import-source") ?? "box").trim().slice(0, 30), checkbox, field, fieldFill, disabled, ratio: (hi! + 0.05) / (lo! + 0.05), label: (lh! + 0.05) / (ll! + 0.05) };
    });
  });
  expect(rows.length, `controls found at: ${step}`).toBeGreaterThan(2);
  // A disabled control is exempt from contrast (WCAG 1.4.11), the same stance as every other spec here.
  for (const row of rows.filter((r) => !r.disabled)) {
    const ok = row.checkbox ? row.ratio >= 3 : row.field ? row.ratio >= 3 && row.fieldFill >= 3 : row.ratio >= 3 || row.label >= 4.5;
    expect(ok, `${row.name} border ${row.ratio.toFixed(2)} label ${row.label.toFixed(2)} fill ${row.fieldFill.toFixed(2)} at: ${step}`).toBe(true);
  }
}

const row = (page: Page, title: string) => page.locator("[data-import-row]").filter({ hasText: title });
const box = (page: Page, title: string) => page.getByRole("checkbox", { name: title });

for (const scheme of ["light", "dark"] as const) {
  test(`Terminal appears alongside file sources and imports to Earlier chats (${scheme})`, async ({ page }) => {
    const w = await start(page, "terminal", { scheme });
    const terminalRow = row(page, "A Terminal session");
    await expect(page.locator("[data-import-source]").first()).toHaveAttribute("data-import-source", "terminal");
    await expect(terminalRow.getByText("Terminal", { exact: true })).toBeVisible();
    await expect(terminalRow.locator("[data-import-size]")).toHaveCount(0);
    await expect(row(page, "Fix the login page").locator("[data-import-size]")).toBeVisible();
    await expectAxeClean(page, `Terminal picker ${scheme}`);
    await expectControlBorderContrast(page, `Terminal picker ${scheme}`);
    await noHorizontalScroll(page, `Terminal picker ${scheme}`);
    await box(page, "A Terminal session").check();
    await page.locator("[data-import-run]").click();
    await expect(terminalRow.getByText(w.already)).toBeVisible();
    await page.locator('[data-rail="home"]').click();
    await expect(page.locator("[data-home-closed] [data-closed-task]")).toContainText("A Terminal session");
  });
}

test("none found: the empty state, all sources disabled, Check again scans again, the file link stays", async ({ page }) => {
  const w = await start(page, "none");
  await expect(page.getByText(w.empty)).toBeVisible();
  for (const source of ["terminal", "claude_code", "codex"]) await expect(page.locator(`[data-import-source=${source}]`)).toBeDisabled();
  await expect(page.locator("[data-import-file]")).toBeVisible();
  await page.screenshot({ path: "e2e/out/picker-empty-en-dark.png" });
  await page.getByRole("button", { name: w.again }).click();
  await expect(page.getByText(w.empty)).toBeVisible();
});

test("one found: tick two, Import stays on the tab, says how many, the rows turn Already imported and Recent lists them", async ({ page }) => {
  const w = await start(page, "one", { scheme: "light" });
  await expect(page.locator("[data-import-source=codex]")).toBeEnabled();
  await expect(page.locator("[data-import-run]")).toHaveAttribute("aria-disabled", "true");
  await box(page, "Fix the login page on the shop site").check();
  await box(page, "Turn receipts into an expense table").check();
  await expect(page.locator("[data-import-run]")).toHaveText("Import 2 chats");
  await page.screenshot({ path: "e2e/out/picker-en-light.png" });
  await page.locator("[data-import-run]").click();
  await expect(page.locator("[data-import-result]")).toHaveText(w.ok2);
  await expect(page.locator("[data-import-result]")).toBeFocused();
  await expect(page.getByRole("tab", { name: w.tab })).toHaveAttribute("aria-selected", "true");
  await expect(row(page, "Fix the login page").getByText(w.already)).toBeVisible();
  await expect(page.locator("[data-import-run]")).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator("[data-recent-item]")).toHaveCount(2);
});

test("two imported chats keep their own titles on their rows, and Continue starts in the folder each was started in", async ({ page }) => {
  await start(page, "one");
  await box(page, "Fix the login page on the shop site").check();
  await box(page, "Turn receipts into an expense table").check();
  await page.locator("[data-import-run]").click();
  await expect(page.locator("[data-import-result]")).toBeFocused();
  await page.locator('[data-rail="home"]').click();
  const rows = page.locator("[data-closed-task]");
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "Fix the login page on the shop site" })).toContainText("shop");
  await expect(rows.filter({ hasText: "Turn receipts into an expense table" })).toContainText("receipts");
  await expect(rows.filter({ hasText: "Imported from Claude Code" })).toHaveCount(0);
  await expect(rows.first().locator("[data-closed-source]")).toHaveText("Claude Code");
  // Each chat's Continue box has its own folder preselected on the chip (the host's display form, `~/Work/shop`), not Home's folder.
  await rows.filter({ hasText: "Fix the login page on the shop site" }).click();
  await expect(page.locator('[data-continue] [data-chip="folder"]')).toHaveAttribute("title", "~/Work/shop");
  await page.getByRole("button", { name: "Back" }).click();
  await rows.filter({ hasText: "Turn receipts into an expense table" }).click();
  await expect(page.locator('[data-continue] [data-chip="folder"]')).toHaveAttribute("title", "~/Work/receipts");
  await expectAxeClean(page, "an imported chat with its title and folder");
});

test("narrowest window, Thai, Large text, a long title: the imported row keeps its source in its name, nothing overflows or overlaps", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await installFakeBridge(page);
  await installHost(page, "many");
  await page.goto(`${MANAGED_ROUTE}&ts=l`);
  await expect(page.locator("html")).toHaveAttribute("data-text-size", "l");
  await openTab(page, "th");
  await box(page, "Clean up the customer list").check();
  await page.locator("[data-import-run]").click();
  await expect(page.locator("[data-import-result]")).toBeFocused();
  await page.locator('[data-rail="home"]').click();
  const row = page.locator("[data-closed-task]").first();
  await expect(row).toContainText("Clean up the customer list");
  await page.evaluate(() => document.fonts.ready);
  // The source is part of the row's accessible name (the chip is inside the button), not colour or position alone.
  await expect(row).toHaveAccessibleName(/Claude Code/);
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, "page scrolls sideways").toBeLessThanOrEqual(0);
  const inner = await row.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(inner, "row content is wider than the row").toBeLessThanOrEqual(0);
  // The words and the source never overlap: the chip is beside the title or, when the row is too narrow for both, wrapped below it.
  const words = await row.locator("[data-task-name]").boundingBox();
  const chip = await row.locator("[data-closed-source]").boundingBox();
  expect(chip!.x >= words!.x + words!.width - 1 || chip!.y >= words!.y + words!.height - 1).toBe(true);
});

test("leaving the tab while a batch runs does not lose it: the chat still lands in Recent", async ({ page }) => {
  const w = await start(page, "one");
  await page.evaluate(() => {
    const g = window as unknown as { __gate?: Promise<void>; __open?: () => void };
    g.__gate = new Promise<void>((resolve) => { g.__open = resolve; });
  });
  await box(page, "Fix the login page on the shop site").check();
  await page.locator("[data-import-run]").click();
  await page.getByRole("tab", { name: "About" }).click();
  await expect(page.locator("[data-import-list]")).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __open: () => void }).__open());
  await expect(page.locator("[data-recent-item]")).toHaveCount(1);
  await page.getByRole("tab", { name: w.tab }).click();
  await expect(row(page, "Fix the login page").getByText(w.already)).toBeVisible();
});

test("large list (300 rows): the list is a scroller of at most 300px, the last row is reachable by Tab above the fade, find narrows to one row", async ({ page }) => {
  const w = await start(page, "large");
  const scroller = page.locator("[data-import-scroll]");
  await expect(scroller).toBeVisible();
  const box_ = await scroller.boundingBox();
  expect(box_!.height).toBeLessThanOrEqual(300.5);
  expect(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100);
  // The footer (Import) is outside the scroller and stays on screen.
  expect(await scroller.evaluate((el, sel) => el.contains(document.querySelector(sel)), "[data-import-run]")).toBe(false);
  await expect(page.locator("[data-import-run]")).toBeVisible();
  // Keyboard: from the second to last row, Tab reaches the last one, which must scroll into view clear of the fade.
  const boxes = page.locator("[data-import-row] input[type=checkbox]");
  await boxes.nth(298).focus();
  await page.keyboard.press("Tab");
  const last = boxes.nth(299);
  await expect(last).toBeFocused();
  await expect.poll(async () => scroller.evaluate((el) => {
    const focus = document.activeElement!.closest("[data-import-row]")!.getBoundingClientRect();
    const area = el.getBoundingClientRect();
    // The fade is gone at the very end; wherever it shows, the focused row is above it.
    const fade = el.querySelector<HTMLElement>("[data-scroll-fade]");
    const floor = fade && !fade.hidden ? fade.getBoundingClientRect().top : area.bottom;
    return focus.bottom <= floor + 1 && focus.top >= area.top - 1;
  })).toBe(true);
  await page.screenshot({ path: "e2e/out/picker-find-scroll-en-dark.png" });
  // Find.
  await page.getByRole("textbox", { name: "Find a chat" }).fill("Large chat 237");
  await expect(page.locator("[data-import-row]")).toHaveCount(1);
  await expect(page.locator("[data-import-status-shown], [role=status]").filter({ hasText: "1 chat shown" })).toHaveCount(1);
  void w;
});

test("large list: Tabbing down the middle of the list keeps the focused checkbox and its ring clear of the fade", async ({ page }) => {
  await start(page, "large");
  const scroller = page.locator("[data-import-scroll]");
  const boxes = page.locator("[data-import-row] input[type=checkbox]");
  await boxes.nth(100).focus();
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press("Tab");
    await expect(boxes.nth(101 + step)).toBeFocused();
    await expect.poll(async () => scroller.evaluate((el) => {
      const box = document.activeElement!.getBoundingClientRect();
      const area = el.getBoundingClientRect();
      const fade = el.querySelector<HTMLElement>("[data-scroll-fade]");
      const floor = fade && !fade.hidden ? fade.getBoundingClientRect().top : area.bottom;
      // The ring sits 1px outside the box (shadow-focus-edge): allow 2px.
      return box.bottom + 2 <= floor && box.top - 2 >= area.top && fade !== null && !fade.hidden;
    })).toBe(true);
  }
});

test("large list: the provider filter narrows without unticking and keeps the selection", async ({ page }) => {
  await start(page, "large", { scheme: "light" });
  await page.locator("[data-import-row] input[type=checkbox]").first().check();
  await page.locator("[data-import-provider]").getByText("Codex").click();
  await expect(page.locator("[data-import-row]").first().getByText("Codex", { exact: true })).toBeVisible();
  await expect(page.locator("[data-import-source=claude_code]")).toBeChecked();
  await expect(page.locator("[data-import-run]")).toHaveText("Import 1 chat");
  await page.screenshot({ path: "e2e/out/picker-find-provider-en-light.png" });
});

test("unreadable: one chat fails, the partial line says Imported 1 of 2", async ({ page }) => {
  const w = await start(page, "unreadable");
  await page.getByRole("button", { name: w.selectNew }).click();
  await page.locator("[data-import-run]").click();
  await expect(page.locator("[data-import-result]")).toHaveText(w.partial);
  await expect(page.locator("[data-import-row]").getByText(w.already)).toHaveCount(1);
});

test("already imported: after a relaunch the rows show Already imported and Select all new skips them", async ({ page }) => {
  const w = await start(page, "one");
  await box(page, "Fix the login page on the shop site").check();
  await page.locator("[data-import-run]").click();
  await expect(page.locator("[data-import-result]")).toContainText("Imported 1 chat");
  await relaunch(page);
  await expect(row(page, "Fix the login page").getByText(w.already)).toBeVisible();
  await page.getByRole("button", { name: w.selectNew }).click();
  await expect(page.locator("[data-import-run]")).toHaveText("Import 2 chats");
  await expect(box(page, "Fix the login page on the shop site")).not.toBeChecked();
  // An imported row's box is drawn in the Checkbox's disabled paint (half-strength edge and fill), stays focusable (aria-disabled, not `disabled`) and keeps its name.
  const imported = box(page, "Fix the login page on the shop site");
  await expect(imported).toHaveAttribute("aria-disabled", "true");
  await imported.focus();
  await expect(imported).toBeFocused();
  const paint = await imported.evaluate((el) => ({ edge: getComputedStyle(el).borderTopColor, fill: getComputedStyle(el).backgroundColor }));
  expect(paint.edge).toMatch(/, 0\.5\)$/);
  expect(paint.fill).toMatch(/, 0\.5\)$/);
  // #M2: an imported row reads inert. What the eye sees is the title TEXT (the span inside the Checkbox's label span, which carries the clamp and
  // `title=`) and the folder chip, so those are measured, not the label wrapper or the row (they hold fg for the box and are never painted).
  // `dim` is read from a probe span that carries the token's class.
  const colour = (title: string, part: "title" | "chip") => row(page, title).locator(part === "title" ? "[id$='-label'] > span" : "[data-import-folder-chip]").evaluate((el) => getComputedStyle(el).color);
  const dim = await page.evaluate(() => { const probe = Object.assign(document.createElement("span"), { className: "text-dim" }); document.body.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c; });
  const pickable = await colour("Turn receipts into an expense table", "title");
  expect(await colour("Fix the login page", "title"), "imported title is dim").toBe(dim);
  expect(await colour("Fix the login page", "chip"), "imported folder chip is dim").toBe(dim);
  expect(pickable, "a pickable title is not dim").not.toBe(dim);
  expect(await colour("Turn receipts into an expense table", "chip"), "a pickable chip keeps its colour").not.toBe(dim);
  await expectAxeClean(page, "imported rows inert");
});

// #M2: an imported row next to a pickable one, in both languages and themes: axe clean (4.5:1 on the muted title and chip) and, with M12_DIR set, a review shot.
for (const lang of ["en", "th"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`imported rows read inert next to pickable ones (${lang} ${scheme})`, async ({ page }) => {
      const w = await start(page, "one", { lang, scheme });
      await box(page, "Fix the login page on the shop site").check();
      await page.locator("[data-import-run]").click();
      await expect(page.locator("[data-import-result]")).toBeVisible();
      await relaunch(page, lang);
      await expect(row(page, "Fix the login page").getByText(w.already)).toBeVisible();
      await page.locator("[data-import-row]").first().scrollIntoViewIfNeeded();
      if (process.env.M12_DIR) await page.screenshot({ path: `${process.env.M12_DIR}/m2-${lang}-${scheme}.png` });
      await expectAxeClean(page, `imported rows ${lang} ${scheme}`);
    });
  }
}

test("cap: Select all new ticks 50 of 60, the others are aria-disabled and the warning says why", async ({ page }) => {
  const w = await start(page, "sixty", { lang: "th", scheme: "dark" });
  await page.getByRole("button", { name: w.selectNew }).click();
  await expect(page.locator("[data-import-run]")).toHaveText("นำเข้า 50 แชท");
  await expect(page.locator("[data-import-cap]")).toHaveText(w.cap);
  await expect(page.locator('[data-import-row] input[aria-disabled="true"]')).toHaveCount(10);
  await page.locator("[data-import-cap]").scrollIntoViewIfNeeded();
  await page.screenshot({ path: "e2e/out/picker-cap-th-dark.png" });
  await expectAxeClean(page, "cap");
});

test("folder: each row has its chip, the select narrows the list, Select all new takes the visible rows only", async ({ page }) => {
  const w = await start(page, "many", { lang: "en", scheme: "light" });
  await expect(page.locator("[data-import-folder-chip]").first()).toHaveAttribute("title", "~/…/shop");
  await expect(page.locator("[data-import-row] input[type=checkbox]").first()).toHaveAccessibleDescription("Folder: shop");
  const select = page.getByLabel("Folder", { exact: true });
  await expect(select.locator("option")).toHaveText(["All folders", "receipts (6)", "shop (6)", "สรุปประชุมประจำสัปดาห์ (5)", "No folder (5)"]);
  await select.selectOption({ label: "receipts (6)" });
  await expect(page.locator("[data-import-row]")).toHaveCount(6);
  await page.getByRole("button", { name: w.selectNew }).click();
  await expect(page.locator("[data-import-run]")).toHaveText("Import 6 chats");
  await page.screenshot({ path: "e2e/out/picker-folder-en-light.png" });
  await expectAxeClean(page, "folder");
});

test("folder: dark Thai screenshot", async ({ page }) => {
  const w = await start(page, "many", { lang: "th", scheme: "dark" });
  await page.getByLabel("โฟลเดอร์", { exact: true }).selectOption({ index: 3 });
  await expect(page.locator("[data-import-row]").first()).toBeVisible();
  await page.getByRole("button", { name: w.selectNew }).click();
  await page.screenshot({ path: "e2e/out/picker-folder-th-dark.png" });
  await expectAxeClean(page, "folder-th");
});

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["dark", "light"] as const) {
    for (const [width, height] of [[1280, 800], [960, 640]] as const) {
      test(`picker (${lang} ${scheme} ${width}x${height}): axe, 3:1 control borders, no sideways scroll`, async ({ page }) => {
        const w = await start(page, "one", { lang, scheme, size: [width, height] });
        await page.getByRole("button", { name: w.selectNew }).click();
        await box(page, "Fix the login page on the shop site").focus();
        await page.locator("[data-import-list]").scrollIntoViewIfNeeded();
        await expectAxeClean(page, `picker ${lang} ${scheme} ${width}`);
        await expectControlBorderContrast(page, `picker ${lang} ${scheme} ${width}`);
        await noHorizontalScroll(page, `picker ${lang} ${scheme} ${width}`);
        if (width === 1280) await page.screenshot({ path: `e2e/out/picker-${lang}-${scheme}.png`, fullPage: true });
      });
    }
  }
}

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["dark", "light"] as const) {
    for (const [width, height] of [[1280, 800], [960, 640]] as const) {
      test(`large picker (${lang} ${scheme} ${width}x${height}): find + filter + scroller are axe-clean, 3:1, no sideways scroll`, async ({ page }) => {
        await start(page, "large", { lang, scheme, size: [width, height] });
        await page.locator("[data-import-find]").fill("Large chat 2");
        await page.locator("[data-import-row]").first().waitFor();
        await page.locator("[data-import-find]").scrollIntoViewIfNeeded();
        await expectAxeClean(page, `large ${lang} ${scheme} ${width}`);
        await expectControlBorderContrast(page, `large ${lang} ${scheme} ${width}`);
        await noHorizontalScroll(page, `large ${lang} ${scheme} ${width}`);
        if (width === 1280) await page.screenshot({ path: `e2e/out/picker-find-${lang}-${scheme}.png` });
      });
    }
  }
}

// #527: at the narrowest window the folder chip gives way before the title, a long title wraps to two lines at most with the full title as a tooltip,
// the folder select is capped at 200px while find keeps 180px, and folders with no chat under the current find are disabled in place.
for (const scheme of ["light", "dark"] as const) {
  test(`#527 picker row and filters at 960px (${scheme}): chip shrinks first, title at most 2 lines, select capped, empty folders disabled, axe`, async ({ page }) => {
    const w = await start(page, "many", { lang: "en", scheme, size: [960, 640] });
    const long = "Clean up the customer list and remove duplicate names from last year";
    const label = page.locator("[data-import-row]").filter({ hasText: long }).locator("label span[title]").first();
    await expect(label).toHaveAttribute("title", long);
    const lines = await label.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
    expect(lines, "title lines").toBeLessThanOrEqual(2);
    const chips = await page.locator("[data-import-folder-chip]").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
    for (const width of chips) { expect(width).toBeGreaterThanOrEqual(65.5); expect(width).toBeLessThanOrEqual(150.5); }
    // The title keeps at least 120px.
    const titleWidths = await page.locator("[data-import-row] label").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
    for (const width of titleWidths) expect(width).toBeGreaterThanOrEqual(119.5);
    const select = page.getByLabel("Folder", { exact: true });
    expect((await select.boundingBox())!.width).toBeLessThanOrEqual(200.5);
    expect((await page.locator("[data-import-find]").boundingBox())!.width).toBeGreaterThanOrEqual(179.5);
    await noHorizontalScroll(page, `row ${scheme}`);
    await page.locator("[data-import-find]").fill("login");
    await expect(page.locator("[data-import-row]")).toHaveCount(1);
    await expect(select.locator("option")).toHaveText(["All folders", "receipts (0)", "shop (1)", "สรุปประชุมประจำสัปดาห์ (0)", "No folder (0)"]);
    await expect(select.locator("option:disabled")).toHaveText(["receipts (0)", "สรุปประชุมประจำสัปดาห์ (0)", "No folder (0)"]);
    await page.getByRole("button", { name: w.selectNew }).focus();
    await expectAxeClean(page, `527 ${scheme}`);
    const shots = process.env.SHOTS_527;
    await page.locator("[data-import-find]").fill("");
    await expect(page.locator("[data-import-row]").first()).toBeVisible();
    if (shots) await page.locator("[data-import-list]").screenshot({ path: `${shots}/picker-960-${scheme}.png` });
  });
}

// #527: at a wide window the chip keeps up to 150px as before; the squeeze only takes it when space runs out.
for (const scheme of ["light", "dark"] as const) {
  test(`#527 picker at 1400px (${scheme}): the list shows and is captured`, async ({ page }) => {
    await start(page, "many", { lang: "en", scheme, size: [1400, 900] });
    const row = page.locator("[data-import-row]").filter({ hasText: "Clean up the customer list" });
    await expect(row).toBeVisible();
    const shots = process.env.SHOTS_527;
    if (shots) await page.locator("[data-import-list]").screenshot({ path: `${shots}/picker-1400-${scheme}.png` });
  });
}

/** Geometry of every row: its chip width and how many lines its title takes. */
const rowGeometry = (page: Page) => page.locator("[data-import-row]").evaluateAll((rows) => rows.map((r) => {
  const title = r.querySelector("label span[title]") as HTMLElement;
  const chip = r.querySelector("[data-import-folder-chip]") as HTMLElement;
  const lines = Math.round(title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight));
  const clipped = title.scrollHeight > title.clientHeight + 1;
  return { chip: chip.getBoundingClientRect().width, lines, clipped, text: (r.querySelector("bdi") as HTMLElement).textContent };
}));

// #527 (R1 I1/I2): the chip is squeezed before the title loses room. On a row whose title wraps or is clipped the chip is already at its
// minimum; on a row whose chip is wider than the minimum the title is on one line. At every width, in both languages.
for (const lang of ["en", "th"] as const) {
  for (const width of [960, 1100, 1400]) {
    test(`#527 chip shrinks before the title (${lang} ${width}px)`, async ({ page }) => {
      await start(page, "longfolder", { lang, scheme: "light", size: [width, 800] });
      await expect(page.locator("[data-import-row]").first()).toBeVisible();
      const rows = await rowGeometry(page);
      const squeezed = rows.filter((r) => r.lines >= 2 || r.clipped);
      const roomy = rows.filter((r) => r.chip > 97);
      for (const r of squeezed) expect(r.chip, `a wrapped title leaves the chip at its minimum (${r.text})`).toBeLessThanOrEqual(97);
      for (const r of roomy) { expect(r.lines, `a chip wider than its minimum leaves the title on one line (${r.text})`).toBe(1); expect(r.clipped).toBe(false); }
      for (const r of rows) { expect(r.chip).toBeGreaterThanOrEqual(95.5); expect(r.chip).toBeLessThanOrEqual(150.5); }
      if (width === 960) expect(squeezed.length, "at 960 some title wraps").toBeGreaterThan(0);
      if (width === 1400) expect(Math.max(...rows.map((r) => r.chip)), "at 1400 the long folder keeps its 150px").toBeGreaterThanOrEqual(149.5);
      expect(roomy.length, "some chip has room").toBeGreaterThan(0);
    });
  }
}

for (const scheme of ["light", "dark"] as const) {
  for (const width of [960, 1400]) {
    test(`#527 long folder: the select ends in an ellipsis and the list keeps its shape (${scheme} ${width}px)`, async ({ page }) => {
      await start(page, "longfolder", { lang: "en", scheme, size: [width, 800] });
      const select = page.getByLabel("Folder", { exact: true });
      await select.selectOption({ index: 3 });
      await expect(select.locator("option:checked")).toHaveText(/สรุปประชุมฝ่ายขายประจำไตรมาส-2026 \(5\)/);
      expect((await select.boundingBox())!.width).toBeLessThanOrEqual(200.5);
      expect(await select.evaluate((el) => { const c = getComputedStyle(el); return [c.textOverflow, c.whiteSpace]; })).toEqual(["ellipsis", "nowrap"]);
      await noHorizontalScroll(page, `long folder ${scheme} ${width}`);
      await expectAxeClean(page, `long folder ${scheme} ${width}`);
      await select.selectOption({ index: 0 });
      const shots = process.env.SHOTS_527;
      if (shots) await page.locator("[data-import-list]").screenshot({ path: `${shots}/picker-longfolder-${width}-${scheme}.png` });
    });
  }
}

// #527 (R2): rows that also carry the "Already imported" badge still fit at the narrow widths: nothing is cut and the list never scrolls sideways.
for (const lang of ["en", "th"] as const) {
  for (const width of [960, 1100]) {
    test(`#527 already-imported rows do not overflow (${lang} ${width}px)`, async ({ page }) => {
      const w = await start(page, "longfolder", { lang, scheme: "light", size: [width, 800] });
      await page.getByRole("button", { name: w.selectNew }).click();
      await page.locator("[data-import-run]").click();
      await expect(page.locator("[data-import-result]")).toContainText(lang === "en" ? "Imported 22 chats" : "22");
      await relaunch(page, lang);
      await expect(page.getByText(w.already, { exact: true }).first()).toBeVisible();
      const rows = await page.locator("[data-import-row]").evaluateAll((els) => els.map((el) => {
        const badge = [...el.querySelectorAll("span")].find((x) => x.children.length === 0 && x.className.includes("text-ok"));
        return { over: el.scrollWidth - el.clientWidth, badgeCut: badge ? badge.scrollWidth - badge.clientWidth : null, has: !!badge };
      }));
      expect(rows.filter((r) => r.has).length, "rows carry the badge").toBeGreaterThanOrEqual(15);
      for (const r of rows) { expect(r.over).toBeLessThanOrEqual(0); if (r.badgeCut !== null) expect(r.badgeCut).toBeLessThanOrEqual(0); }
      const scroller = await page.locator("[data-import-scroll]").evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(scroller, "list scrolls sideways").toBeLessThanOrEqual(0);
      await noHorizontalScroll(page, `already ${lang} ${width}`);
    });
  }
}

// #502: an import of up to 50 chats goes out in batches of 20 with a progress line in a polite live region; Cancel stops after the batch in flight.
const BATCH = {
  en: { progress: "Importing 20 of 50…", stopping: "Stopping after the current set… 20 of 50 done.", cancel: "Cancel", cancelled: "Stopped. Imported 40 of 50. The rest weren't read and are still selected.", done: "Imported 50 chats.", run: "Import 50 chats", rest: "Import 10 chats" },
  th: { progress: "กำลังนำเข้า 20 จาก 50 แชท…", stopping: "จะหยุดหลังกลุ่มนี้… ทำแล้ว 20 จาก 50 แชท", cancel: "ยกเลิก", cancelled: "หยุดแล้ว นำเข้าได้ 40 จาก 50 แชท ที่เหลือยังไม่ได้อ่าน และยังเลือกไว้อยู่", done: "นำเข้า 50 แชทแล้ว", run: "นำเข้า 50 แชท", rest: "นำเข้า 10 แชท" },
} as const;
for (const lang of ["en", "th"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`#502 progress and Cancel: 50 chats in batches, the batch in flight is kept (${lang} ${scheme})`, async ({ page }) => {
      const w = await start(page, "sixty", { lang, scheme });
      const b = BATCH[lang];
      const shots = process.env.SHOTS_502;
      const list = page.locator("[data-import-list]");
      await page.getByRole("button", { name: w.selectNew }).click();
      await expect(page.locator("[data-import-run]")).toHaveText(b.run);
      if (shots) await list.screenshot({ path: `${shots}/${test.info().project.use.browserName ?? "chromium"}-before-${lang}-${scheme}.png` });
      // Hold the second batch so the progress line can be seen, the way a slow disk would.
      await page.evaluate(() => {
        const w = window as unknown as { __gate2?: Promise<void>; __release2?: () => void };
        w.__gate2 = new Promise<void>((resolve) => { w.__release2 = resolve; });
      });
      const progress = page.locator("[data-import-progress]");
      await expect(progress).toHaveAttribute("role", "status");
      await page.locator("[data-import-run]").click();
      await expect(progress).toHaveText(b.progress);
      await expect(page.locator("[data-import-cancel]")).toHaveText(b.cancel);
      await progress.scrollIntoViewIfNeeded();
      if (shots) await list.screenshot({ path: `${shots}/${test.info().project.use.browserName ?? "chromium"}-after-progress-${lang}-${scheme}.png` });
      await expectAxeClean(page, `progress ${lang} ${scheme}`);
      await page.locator("[data-import-cancel]").click();
      await expect(progress).toHaveText(b.stopping);
      await page.evaluate(() => (window as unknown as { __release2?: () => void }).__release2?.());
      await expect(page.locator("[data-import-result]")).toHaveText(b.cancelled);
      await expect(progress).toHaveText("");
      await expect(page.locator("[data-import-cancel]")).toHaveCount(0);
      await expect(page.locator("[data-import-run]")).toHaveText(b.rest);
      if (shots) await list.screenshot({ path: `${shots}/${test.info().project.use.browserName ?? "chromium"}-after-stopped-${lang}-${scheme}.png` });
      // Carry on: only the ten that were never sent.
      await page.locator("[data-import-run]").click();
      await expect(page.locator("[data-import-result]")).toHaveText(lang === "en" ? "Imported 10 chats. They're in Recent." : /^นำเข้า 10 แชทแล้ว/);
    });
  }
}

test("#502 a whole import of 50 runs to the end and says so", async ({ page }) => {
  const w = await start(page, "sixty");
  await page.getByRole("button", { name: w.selectNew }).click();
  await page.locator("[data-import-run]").click();
  await expect(page.locator("[data-import-result]")).toHaveText("Imported 50 chats. They're in Recent.");
  await expect(page.locator("[data-import-progress]")).toHaveText("");
});

// #541: the import belongs to the deck. Leaving the tab mid-import and coming back shows how far it is, then the finished list and result; and focus
// on Cancel when the last request ends lands on the result line, not on the sidebar's New task.
test("#541 leaving the tab mid-import and coming back: progress while it runs, then all 50 read Already imported and the result line says so", async ({ page }) => {
  const w = await start(page, "sixty");
  await page.getByRole("button", { name: w.selectNew }).click();
  await page.evaluate(() => {
    const g = window as unknown as { __gate2?: Promise<void>; __release2?: () => void };
    g.__gate2 = new Promise<void>((resolve) => { g.__release2 = resolve; });
  });
  await page.locator("[data-import-run]").click();
  await expect(page.locator("[data-import-progress]")).toHaveText("Importing 20 of 50…");
  await page.getByRole("tab", { name: "About" }).click();
  await expect(page.locator("[data-import-list]")).toHaveCount(0);
  await page.getByRole("tab", { name: w.tab }).click();
  // No list yet (a scan now would renumber the chats still being sent): the import's own progress.
  await expect(page.locator("[data-import-looking]")).toHaveText("Importing 20 of 50…");
  await expect(page.locator("[data-import-list]")).toHaveCount(0);
  // #545: the import can be stopped from here.
  await expect(page.locator("[data-import-cancel]")).toBeVisible();
  await expectAxeClean(page, "returned mid-import");
  await page.evaluate(() => (window as unknown as { __release2?: () => void }).__release2?.());
  await expect(page.locator("[data-import-result]")).toHaveText("Imported 50 chats. They're in Recent.");
  await expect(page.locator("[data-import-row]").filter({ hasText: w.already })).toHaveCount(50);
  await expect(page.locator("[data-import-row]")).toHaveCount(60);
  await expectAxeClean(page, "returned to a finished import");
});

test("#541 focus on Cancel when the last request ends goes to the result line, not New task", async ({ page }) => {
  const w = await start(page, "sixty");
  await page.getByRole("button", { name: w.selectNew }).click();
  await page.evaluate(() => {
    const g = window as unknown as { __gate2?: Promise<void>; __release2?: () => void };
    g.__gate2 = new Promise<void>((resolve) => { g.__release2 = resolve; });
  });
  await page.locator("[data-import-run]").click();
  await expect(page.locator("[data-import-progress]")).toHaveText("Importing 20 of 50…");
  await page.locator("[data-import-cancel]").focus();
  await page.evaluate(() => (window as unknown as { __release2?: () => void }).__release2?.());
  await expect(page.locator("[data-import-result]")).toHaveText("Imported 50 chats. They're in Recent.");
  await expect(page.locator("[data-import-result]")).toBeFocused();
});
