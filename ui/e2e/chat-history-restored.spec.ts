import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #488: chats that were still open when the app closed come back as Earlier chats. The desktop's answer is faked in the page (a stub
// `__TAURI_INTERNALS__.invoke`); no chela runs and no real app data is read. Every wait is on what the page shows, never on time.
const catalogue = (lang: string) => JSON.parse(readFileSync(resolve(process.cwd(), "src", "i18n", `${lang}.json`), "utf8")) as Record<string, string>;
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
type Window = typeof window & { __historyCalls: string[] };

async function installHost(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Window & { __TAURI_INTERNALS__?: unknown };
    w.__historyCalls = [];
    const now = Date.now();
    const chat = (n: number, extra: object) => ({
      version: 1, id: n.toString(16).padStart(32, "0"), source: "closed", number: n, name: n === 2 ? "Invoices for December" : "Weekly report", folder: "~/Documents",
      closedAt: now - n * 60_000, truncated: false, tooLong: false, messages: [{ role: "user", text: `question ${n}` }, { role: "assistant", text: `answer ${n}`, incomplete: true }], ...extra,
    });
    const rows = [chat(2, { recovered: true }), chat(1, { recovered: true }), chat(3, { number: 3, name: "Rename trip photos" })];
    let restored = [rows[0]!.id, rows[1]!.id];
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: { action: string; id?: string } }) => {
        if (command !== "chat_history" || !args?.request) throw "unavailable";
        const { action, id } = args.request;
        w.__historyCalls.push(action);
        switch (action) {
          case "list": return { outcome: "ok", notice: "none", generation: 0, restored, entries: rows.map(({ messages, ...rest }) => ({ ...rest, messageCount: messages.length })) };
          case "get": { const found = rows.find((row) => row.id === id); return found ? { outcome: "chat", entry: found } : { outcome: "invalid" }; }
          case "dismiss_restored": restored = []; return { outcome: "dismissed" };
          case "label": return { outcome: "saved" };
          default: return { outcome: "invalid" };
        }
      },
    };
  });
}

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["dark", "light"] as const) {
    test(`${lang} ${scheme}: the banner, the row notes and the notice in a restored chat; View, Dismiss, focus and the live region; axe-clean`, async ({ page }) => {
      const t = catalogue(lang);
      await page.addInitScript((code) => localStorage.setItem("lang", code), lang);
      await page.setViewportSize({ width: 960, height: 700 });
      await page.emulateMedia({ colorScheme: scheme });
      await installFakeBridge(page);
      await installHost(page);
      await page.goto(MANAGED_ROUTE);
      const banner = page.locator("[data-recover-banner]");
      await expect(banner).toBeVisible();
      await expect(banner).toContainText(t["recover.banner_title_other"]!.replace("{{count}}", "2"));
      await expect(banner.getByRole("button")).toHaveCount(3); // View, View, Dismiss
      // The announcement is the always-mounted status region's; the banner is not a region of its own and never a dialog.
      await expect(page.locator("[data-history-status]")).toContainText(t["recover.banner_title_other"]!.replace("{{count}}", "2"));
      await expect(banner.locator("[role=status], [role=alert], [role=dialog]")).toHaveCount(0);
      await expect(page.locator("[data-recovered-note]")).toHaveText([t["recover.row_note"]!, t["recover.row_note"]!]);
      const axe = async () => {
        const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
      };
      await axe();
      if (process.env.H3_SHOTS) await page.screenshot({ path: `${process.env.H3_SHOTS}/restored-home-${lang}-${scheme}.png` });

      // View opens the chat read-only; the heading takes focus (not the notice); the notice says what was kept and what was not.
      await banner.locator("[data-recover-open]").first().click();
      const view = page.locator("[data-closed-view]");
      await expect(view.locator("h1")).toBeFocused();
      const notice = view.locator("[data-recover-chat-notice]");
      await expect(notice).toContainText(t["recover.chat_title"]!);
      await expect(notice).toContainText(t["recover.chat_body"]!);
      await expect(notice).toContainText(t["recover.chat_files"]!);
      await expect(view.getByText(t["chat.incomplete"]!)).toBeVisible();
      await axe();
      if (process.env.H3_SHOTS) await page.screenshot({ path: `${process.env.H3_SHOTS}/restored-chat-${lang}-${scheme}.png` });
      await view.locator("[data-closed-back]").click();

      // One line left; Dismiss hides the banner, tells the desktop, keeps the notes and puts focus on Earlier chats.
      await expect(banner).toContainText(t["recover.banner_title_one"]!.replace("{{count}}", "1"));
      // Opening one does not read the count out again: the status line keeps saying what it said at launch.
      await expect(page.locator("[data-history-status]")).toContainText(t["recover.banner_title_other"]!.replace("{{count}}", "2"));
      await banner.locator("[data-recover-dismiss]").click();
      await expect(banner).toHaveCount(0);
      await expect(page.locator("#closed-tasks-title")).toBeFocused();
      await expect(page.locator("[data-recovered-note]")).toHaveCount(2);
      await expect(page.locator("[data-history-status]")).toHaveText("");
      expect(await page.evaluate(() => (window as unknown as Window).__historyCalls.filter((a) => a === "dismiss_restored").length)).toBe(2); // one for the chat that was viewed, one for Dismiss
      await axe();
    });
  }
}

test("a restored chat is not a dialog: Esc on Home does nothing and the composer keeps working under the banner", async ({ page }) => {
  await installFakeBridge(page);
  await installHost(page);
  await page.goto(MANAGED_ROUTE);
  await expect(page.locator("[data-recover-banner]")).toBeVisible();
  const box = page.getByRole("textbox", { name: "Message to chela" }).first();
  await box.fill("hello");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-recover-banner]")).toBeVisible();
  await expect(box).toHaveValue("hello");
});
