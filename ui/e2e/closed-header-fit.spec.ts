import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #522: an imported chat's heading is its title (it wraps, never cut); the line under it is the source and the folder: the source stays whole,
// the folder shrinks only when it alone is long. Measured in a real browser against a stub desktop host that lists three stored chats (no file is
// read). Waits are on the page.

const SHORT = "Fix the login page";
// 80 code points (the import cap on a title) that are still wide: about 880px of text against a 716px line.
const LONG_TITLE = "MW".repeat(40);
const MEDIUM_FOLDER = "/Users/e2e/Documents/quarterly-reports-for-the-coffee-shop-2026-final";
const LONG_FOLDER = `/Users/e2e/Documents/${"a-very-long-project-folder-name-".repeat(6)}end`;
const CHATS = [
  { id: "a".repeat(32), name: SHORT, folder: MEDIUM_FOLDER },
  { id: "b".repeat(32), name: LONG_TITLE, folder: MEDIUM_FOLDER },
  { id: "c".repeat(32), name: LONG_TITLE, folder: LONG_FOLDER },
];

async function installHost(page: Page) {
  await page.addInitScript((chats) => {
    const entry = (c: { id: string; name: string; folder: string }, i: number) => ({ version: 1, id: c.id, source: "imported-claude-code", number: 0, name: c.name, folder: c.folder, closedAt: 1766400000000 - i, truncated: false, tooLong: false });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: { action: string; id?: string } }) => {
        const r = args?.request;
        if (command !== "chat_history" || !r) throw "unavailable";
        switch (r.action) {
          case "list": return { outcome: "ok", notice: "none", generation: 0, entries: chats.map((c, i) => ({ ...entry(c, i), messageCount: 2 })) };
          case "get": {
            const c = chats.find((x) => x.id === r.id);
            return c ? { outcome: "chat", entry: { ...entry(c, chats.indexOf(c)), messages: [{ role: "user", text: c.name }, { role: "assistant", text: "Done" }] } } : { outcome: "invalid" };
          }
          case "quit_ready": return { outcome: "ready" };
          case "continue_folder": return { outcome: "continue_folder", folder: null };
          default: return { outcome: "invalid" };
        }
      },
    };
  }, CHATS);
}

async function open(page: Page, index: number) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installFakeBridge(page);
  await installHost(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator("[data-closed-task]").nth(index).click();
  await expect(page.locator("[data-closed-detail]")).toBeVisible();
}
const measure = (page: Page) => page.locator("[data-closed-detail]").evaluate((line) => {
  const box = line.getBoundingClientRect();
  const part = (el: Element) => ({ w: el.getBoundingClientRect().width, right: el.getBoundingClientRect().right, clipped: el.scrollWidth > el.clientWidth + 1 });
  const heading = document.querySelector("[data-closed-view] h1")!;
  const h = heading.getBoundingClientRect();
  return {
    box: box.right, source: part(line.querySelector("[data-closed-source-line]")!), folder: part(line.querySelector("[data-folder]")!), tip: line.getAttribute("title"),
    heading: { text: heading.textContent, clipped: heading.scrollWidth > heading.clientWidth + 1, right: h.right, lines: Math.round(h.height / parseFloat(getComputedStyle(heading).lineHeight)), parent: heading.parentElement!.getBoundingClientRect().right },
  };
});

test("a short title is the heading and the medium folder shows whole under it with the source", async ({ page }) => {
  await open(page, 0);
  const m = await measure(page);
  expect(m.heading.text).toBe(SHORT);
  expect(m.source.clipped).toBe(false);
  expect(m.folder.clipped).toBe(false);
  expect(m.folder.right).toBeLessThanOrEqual(m.box + 1);
  expect(m.tip).toBe(`Imported from Claude Code · ${MEDIUM_FOLDER.split("/").pop()}`);
});

test("a long title wraps in the heading, whole; the source and the medium folder stay whole and in view", async ({ page }) => {
  await open(page, 1);
  const m = await measure(page);
  expect(m.heading.text).toBe(LONG_TITLE);
  expect(m.heading.clipped).toBe(false);
  expect(m.heading.right).toBeLessThanOrEqual(m.heading.parent + 1);
  expect(m.heading.lines).toBeGreaterThan(1);
  expect(m.source.clipped).toBe(false);
  expect(m.folder.clipped).toBe(false);
  expect(m.folder.right).toBeLessThanOrEqual(m.box + 1);
});

test("a long title and a long folder: the heading wraps, the source stays whole and only the folder is clipped, in view with a readable width", async ({ page }) => {
  await open(page, 2);
  const m = await measure(page);
  expect(m.heading.clipped).toBe(false);
  expect(m.source.clipped).toBe(false);
  expect(m.folder.clipped).toBe(true);
  expect(m.folder.right).toBeLessThanOrEqual(m.box + 1);
  expect(m.folder.w).toBeGreaterThan(80);
});
