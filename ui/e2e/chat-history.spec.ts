import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";
import { openRail } from "./nav";

// #483: chats are kept when a task closes, when one is imported and at Quit; Earlier chats survive a reload (the desktop's chat history, faked in the page by a stub `__TAURI_INTERNALS__.invoke` that keeps
// its "files" in localStorage, which survives page.reload()). No chela runs and no real app data is read. Every wait is on an event
// or on what the page shows, never on time. "Reload" is a fresh visit of the same link (the page drops its token from the address
// bar, so a plain reload cannot reconnect); the stub's localStorage is what the next visit finds, like files on disk.

const catalogue = (lang: string) => JSON.parse(readFileSync(resolve(process.cwd(), "src", "i18n", `${lang}.json`), "utf8")) as Record<string, string>;
type Window = typeof window & { __TAURI_INTERNALS__?: unknown; __historyCalls: string[] };

/** The stub host. `fail`: every put answers not_saved. `notice`: what a list reports (it ends with dismiss_notice). */
async function installHistory(page: Page, { fail = false, notice = "none" }: { fail?: boolean; notice?: string } = {}) {
  await page.addInitScript(({ failPuts, firstNotice }) => {
    const w = window as unknown as Window;
    w.__historyCalls = [];
    if (failPuts) localStorage.setItem("e2e-history-fail", "1");
    if (firstNotice !== "none" && localStorage.getItem("e2e-history-notice-gone") === null && localStorage.getItem("e2e-history-notice") === null) localStorage.setItem("e2e-history-notice", firstNotice);
    const load = (): Record<string, unknown>[] => JSON.parse(localStorage.getItem("e2e-history") ?? "[]") as Record<string, unknown>[];
    const save = (rows: Record<string, unknown>[]) => localStorage.setItem("e2e-history", JSON.stringify(rows));
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: { action: string; id?: string; entry?: Record<string, unknown> } }) => {
        if (command !== "chat_history" || !args?.request) throw "unavailable";
        const { action, id, entry } = args.request;
        w.__historyCalls.push(action);
        switch (action) {
          case "list": return { outcome: "ok", notice: localStorage.getItem("e2e-history-notice") ?? "none", generation: 0, entries: load().map(({ messages, ...rest }) => ({ ...rest, messageCount: (messages as unknown[]).length })) };
          case "get": {
            const found = load().find((row) => row.id === id);
            return found ? { outcome: "chat", entry: found } : { outcome: "invalid" };
          }
          case "put":
            if (localStorage.getItem("e2e-history-fail") === "1") return { outcome: "not_saved" };
            save([...load().filter((row) => row.id !== entry!.id), entry!]);
            return { outcome: "saved" };
          case "remove": save(load().filter((row) => row.id !== id)); return { outcome: "removed" };
          case "clear": save([]); return { outcome: "cleared" };
          case "quit_ready": return { outcome: "ready" };
          case "dismiss_notice": localStorage.removeItem("e2e-history-notice"); localStorage.setItem("e2e-history-notice-gone", "1"); return { outcome: "dismissed" };
          default: return { outcome: "invalid" };
        }
      },
    };
  }, { failPuts: fail, firstNotice: notice });
}

/** A new visit of the page, as after quitting and opening the app: from a blank page, so it is a real navigation (not a hash change). */
async function relaunch(page: Page) {
  await page.goto("about:blank");
  await page.goto(MANAGED_ROUTE);
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as Window).__historyCalls);

async function closeTask1(page: Page) {
  await page.locator('[data-task-action="new"]').first().click();
  const field = page.getByRole("textbox", { name: "Message to chela" });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByText(REPLY)).toBeVisible();
  await page.locator('[data-task-action="close"]').first().click();
  await expect(page.getByRole("tab")).toHaveCount(0);
}
const closedSection = (page: Page) => page.locator("[data-home-closed]");

test("a closed task is saved, and Earlier chats list it again after a reload, read-only", async ({ page }) => {
  await installFakeBridge(page);
  await installHistory(page);
  await page.goto(MANAGED_ROUTE);
  await expect(page.locator("[data-home-history-soon]")).toHaveText(catalogue("en")["home.history.kept"]!.replace("{{max}}", "50"));
  await closeTask1(page);
  await expect(closedSection(page).getByRole("button", { name: /^Task 1/ })).toBeVisible();
  await page.waitForFunction(() => (window as unknown as Window).__historyCalls.includes("put"));
  await relaunch(page);
  await expect(closedSection(page).getByRole("button", { name: /^Task 1/ })).toBeVisible();
  await expect(closedSection(page).locator("[data-closed-task]")).toHaveCount(1);
  await closedSection(page).getByRole("button", { name: /^Task 1/ }).click();
  await expect(page.getByRole("heading", { name: "Task 1 (closed)" })).toBeFocused();
  await expect(page.getByText(REPLY)).toBeVisible();
  // #509: restored after a relaunch, the chat itself is read-only and Continue in chela is offered.
  await expect(page.getByRole("textbox")).toHaveCount(1);
  await expect(page.locator("[data-continue]").getByRole("textbox")).toHaveCount(1);
  // Reloading again does not duplicate the row.
  await relaunch(page);
  await expect(closedSection(page).locator("[data-closed-task]")).toHaveCount(1);
});

test("Remove from list deletes the stored copy: the row stays gone after a reload", async ({ page }) => {
  await installFakeBridge(page);
  await installHistory(page);
  await page.goto(MANAGED_ROUTE);
  await closeTask1(page);
  await page.waitForFunction(() => (window as unknown as Window).__historyCalls.includes("put"));
  await closedSection(page).getByRole("button", { name: /^Task 1/ }).click();
  await page.getByRole("button", { name: "Remove from list" }).click();
  await expect(closedSection(page).locator("[data-closed-task]")).toHaveCount(0);
  expect(await calls(page)).toContain("remove");
  await relaunch(page);
  await expect(closedSection(page).getByRole("heading", { name: "Earlier chats" })).toBeVisible();
  await expect(closedSection(page).locator("[data-closed-task]")).toHaveCount(0);
});

test("Settings › Chat history › Clear chat history asks first; Keep changes nothing, Delete empties the list for good", async ({ page }) => {
  await installFakeBridge(page);
  await installHistory(page);
  await page.goto(MANAGED_ROUTE);
  await closeTask1(page);
  await page.waitForFunction(() => (window as unknown as Window).__historyCalls.includes("put"));
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Chat history" }).click();
  const clear = page.getByRole("button", { name: "Clear chat history…" });
  // The tab does not scroll the shell (its always-mounted result lines are screen-reader only).
  expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBe(0);
  await clear.click();
  const dialog = page.getByRole("dialog", { name: "Delete chat history?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleDescription(/Open tasks stay open/);
  await expect(page.getByRole("button", { name: "Keep chat history" })).toBeFocused();
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(clear).toBeFocused();
  expect(await calls(page)).not.toContain("clear");
  await clear.click();
  await page.getByRole("button", { name: "Delete chat history" }).click();
  await expect(page.locator("[data-history-clear-result]")).toHaveText("Chat history deleted.");
  await expect(clear).toBeFocused();
  expect(await calls(page)).toContain("clear");
  await relaunch(page);
  await expect(closedSection(page).locator("[data-closed-task]")).toHaveCount(0);
});

test("a save the host cannot write shows the row as not saved, with one fixed line", async ({ page }) => {
  await installFakeBridge(page);
  await installHistory(page, { fail: true });
  await page.goto(MANAGED_ROUTE);
  await closeTask1(page);
  const row = closedSection(page).getByRole("button", { name: /^Task 1/ });
  await expect(row).toContainText("Not saved on this computer");
  await expect(page.locator("[data-history-notice='save_failed']")).toHaveText("A chat couldn't be saved on this computer. It stays here until you quit.");
});

test("a set-aside notice shows once with Dismiss and does not come back", async ({ page }) => {
  await installFakeBridge(page);
  await installHistory(page, { notice: "set_aside" });
  await page.goto(MANAGED_ROUTE);
  const notice = page.locator("[data-history-notice='set_aside']");
  await expect(notice).toContainText("Some saved chats couldn't be read.");
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);
  await page.waitForFunction(() => localStorage.getItem("e2e-history-notice-gone") === "1");
  await relaunch(page);
  await expect(closedSection(page).getByRole("heading", { name: "Earlier chats" })).toBeVisible();
  await expect(page.locator("[data-history-notice]")).toHaveCount(0);
});

for (const lang of ["th", "ja", "zh-Hans"] as const) {
  test(`${lang}: the notice and the kept hint are in that language`, async ({ page }) => {
    const t = catalogue(lang);
    await page.addInitScript((value) => localStorage.setItem("lang", value), lang);
    await installFakeBridge(page);
    await installHistory(page, { notice: "set_aside" });
    await page.goto(MANAGED_ROUTE);
    await expect(page.locator("[data-history-notice='set_aside']")).toContainText(t["history.set_aside"]!);
    await expect(page.locator("[data-home-history-soon]")).toHaveText(t["home.history.kept"]!.replace("{{max}}", "50"));
  });
}

test("Quit: two open tasks are closed and saved; after a relaunch both are Earlier chats", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await installHistory(page);
  await page.goto(MANAGED_ROUTE);
  for (const n of [1, 2]) {
    await page.locator('[data-task-action="new"]').first().click();
    const field = page.getByRole("textbox", { name: "Message to chela" });
    await field.fill(`Plan my folder ${n}`);
    await field.press("Enter");
    await expect(page.getByRole("tab", { name: new RegExp(`^Task ${n}`) })).toBeVisible();
    await expect(page.getByText(`Plan my folder ${n}`).last()).toBeVisible();
  }
  // Nothing was written while the tasks were open.
  expect(await calls(page)).not.toContain("put");
  // Native Quit requests task socket tails and asks the page to save; it sends no management Close.
  bridge.finishForQuit();
  await page.evaluate(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
  await page.waitForFunction(() => (window as unknown as Window).__historyCalls.includes("quit_ready"));
  const seen = await calls(page);
  expect(seen.filter((call) => call === "put")).toHaveLength(2);
  expect(seen.lastIndexOf("put")).toBeLessThan(seen.indexOf("quit_ready"));
  await relaunch(page);
  await expect(closedSection(page).locator("[data-closed-task]")).toHaveCount(2);
  await expect(closedSection(page).getByRole("button", { name: /^Task 1/ })).toBeVisible();
  await expect(closedSection(page).getByRole("button", { name: /^Task 2/ })).toBeVisible();
});

test("Quit with a write that fails still answers the host, and the chat is just not kept", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await installHistory(page, { fail: true });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  const field = page.getByRole("textbox", { name: "Message to chela" });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByText(REPLY)).toBeVisible();
  bridge.finishForQuit();
  await page.evaluate(() => (window as unknown as { __chelaQuitSave: () => void }).__chelaQuitSave());
  await page.waitForFunction(() => (window as unknown as Window).__historyCalls.includes("quit_ready"));
  await relaunch(page);
  await expect(closedSection(page).locator("[data-closed-task]")).toHaveCount(0);
});

test("fifty stored chats: Show all puts focus on the heading, Tab walks every row to the last, and a row opens its chat (#511)", async ({ page }) => {
  await installFakeBridge(page);
  await installHistory(page);
  await page.addInitScript(() => {
    if (localStorage.getItem("e2e-history") !== null) return;
    const rows = Array.from({ length: 50 }, (_, i) => ({
      version: 1, id: (i + 1).toString(16).padStart(32, "0"), source: "closed", number: i + 1, name: null, folder: `~/proj${i + 1}`, closedAt: 1_700_000_000_000 + i,
      truncated: false, tooLong: false, messages: [{ role: "user", text: `question ${i + 1}` }, { role: "assistant", text: `answer ${i + 1}` }],
    }));
    localStorage.setItem("e2e-history", JSON.stringify(rows));
  });
  await page.goto(MANAGED_ROUTE);
  await expect(page.locator("[data-closed-task]")).toHaveCount(50);
  await expect(page.locator("[data-recent-item]")).toHaveCount(5);
  await openRail(page, "skills");
  await page.locator("[data-recent-all]").click();
  const heading = page.getByRole("heading", { name: "Earlier chats" });
  await expect(heading).toBeFocused();
  const rows = page.locator("[data-closed-task]");
  await page.keyboard.press("Tab");
  await expect(rows.first()).toBeFocused();
  for (let n = 1; n < 50; n++) await page.keyboard.press("Tab");
  await expect(rows.last()).toBeFocused();
  await expect(rows.last()).toBeInViewport();
  // The oldest row's text was never in the list: it is read when the row is opened.
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-closed-view]").getByText("answer 1")).toBeVisible();
  expect(await calls(page)).toContain("get");
});
