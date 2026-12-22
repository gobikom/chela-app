import { expect, test } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";
import { openBots } from "./nav";

// #356/#468: the Bots screen lists the saved bots; Message on one starts the next task in its folder with Safety "Edit inside the work
// folder"; New bot saves the profile, then starts a setup task whose prompt is hidden (the bubble shows a fixed note).
// Every wait is on a frame the bridge received or on what the page shows.

const BOT = { id: "b0000000-0000-4000-8000-000000000001", name: "Accounting bot", emoji: "🧾", folder: "/Users/somchai/Accounts-2026", model: null };
const OPTIONS: Parameters<typeof installFakeBridge>[1] = { savedBots: [BOT], savedPreferences: true };

test("EN: the Bots screen lists the bot by name and folder name only, and a chosen bot starts the task in its folder", async ({ page }) => {
  const bridge = await installFakeBridge(page, OPTIONS);
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  const section = page.locator("[data-bots]");
  await expect(section.getByRole("heading", { level: 1, name: "Bots" })).toBeVisible();
  await expect(section).toContainText("Accounting bot");
  await expect(section).toContainText("Accounts-2026");
  await expect(section).not.toContainText("/Users/somchai");

  await section.getByRole("button", { name: /Accounting bot/ }).first().click();
  await page.locator("[data-bot-message]").click();
  await expect(page.locator('[data-chip="bot"]')).toContainText("Accounting bot");
  await page.getByRole("textbox", { name: "Message to chela" }).fill("Sort the receipts");
  await page.getByRole("button", { name: "Send" }).click();

  await expect.poll(() => bridge.managed.filter((c) => c.type === "create").length).toBe(1);
  const create = bridge.managed.find((c) => c.type === "create")!;
  expect(create).toMatchObject({ folder: BOT.folder, sandbox: "workspace-write" });
  expect(bridge.managed.filter((c) => c.type === "preferences")).toHaveLength(0);
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect.poll(() => bridge.sent.filter((f) => f.type === "managed_prompt").length).toBe(1);
  expect(String(bridge.sent.find((f) => f.type === "managed_prompt")!.text)).toBe("Sort the receipts");
});

test("EN: New bot saves the profile, then starts a setup task whose prompt stays hidden", async ({ page }) => {
  const bridge = await installFakeBridge(page, { savedBots: [], savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  await page.locator("[data-bots] [data-bot-new]").click();
  await page.getByRole("dialog", { name: "Create a bot" }).getByRole("button", { name: /Start blank/ }).click();
  const form = page.getByRole("dialog", { name: "New bot" });
  await form.getByRole("textbox", { name: /^Name/ }).fill("Accounting bot");
  await form.getByRole("textbox", { name: /^What it helps with/ }).fill("Sort receipts");
  await form.getByRole("textbox", { name: /^Rules/ }).fill("Always ask before deleting");
  await form.getByRole("textbox", { name: "Work folder" }).fill("~/Accounts-2026");
  await form.getByRole("button", { name: "Create and start first task" }).click();

  await expect.poll(() => bridge.managed.filter((c) => c.type === "bots").length).toBe(1);
  await expect.poll(() => bridge.managed.filter((c) => c.type === "create").length).toBe(1);
  expect(bridge.managed.find((c) => c.type === "create")).toMatchObject({ folder: "~/Accounts-2026", sandbox: "workspace-write" });

  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByText("Setting up Accounting bot…")).toBeVisible();
  await expect.poll(() => bridge.sent.filter((f) => f.type === "managed_prompt").length).toBe(1);
  const prompt = String(bridge.sent.find((f) => f.type === "managed_prompt")!.text);
  expect(prompt).toContain("<<<BOT ANSWERS START>>>");
  expect(prompt).toContain("Always ask before deleting");
  expect(prompt).toContain("Whenever you finish a piece of work, update memory/latest-handoff.md");
  await expect(page.getByText("Always ask before deleting")).toHaveCount(0);
  await expect(page.getByText("BOT ANSWERS")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("EN: New bot from the Accounting preset pre-fills the form, then creates the bot and its setup task", async ({ page }) => {
  const bridge = await installFakeBridge(page, { savedBots: [], savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  await page.locator("[data-bots] [data-bot-new]").click();
  await page.getByRole("dialog", { name: "Create a bot" }).getByRole("button", { name: /Accounting bot/ }).click();
  const form = page.getByRole("dialog", { name: "New bot" });
  await expect(form.getByRole("textbox", { name: /^Name/ })).toHaveValue("Accounting bot");
  await expect(form.getByRole("textbox", { name: /^Rules/ })).toHaveValue(/Never delete or change the original files/);
  expect(bridge.managed.filter((c) => c.type === "bots")).toHaveLength(0);
  await form.getByRole("textbox", { name: "Work folder" }).fill("~/Accounts-2026");
  await form.getByRole("button", { name: "Create and start first task" }).click();

  await expect.poll(() => bridge.managed.filter((c) => c.type === "bots").length).toBe(1);
  await expect.poll(() => bridge.managed.filter((c) => c.type === "create").length).toBe(1);
  await expect(page.getByText("Setting up Accounting bot…")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("TH: the Bots screen reads in Thai", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lang", "th"));
  await installFakeBridge(page, OPTIONS);
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  await expect(page.locator("[data-bots]").getByRole("heading", { level: 1, name: "บอท" })).toBeVisible();
});

// #426: a click on something that takes no focus (a heading, as WebKit does for a button too) drops focus to the page body.
test("EN: Escape closes the gallery and the bot form after a click on plain text inside them", async ({ page }) => {
  await installFakeBridge(page, { savedBots: [], savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  const opener = page.locator("[data-bots] [data-bot-new]").first();
  await opener.click();
  const gallery = page.getByRole("dialog", { name: "Create a bot" });
  await gallery.getByRole("heading", { name: "Create a bot" }).click();
  await expect(page.locator("body")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(gallery).toBeHidden();
  await expect(opener).toBeFocused();

  await opener.click();
  await gallery.getByRole("button", { name: /Start blank/ }).click();
  const form = page.getByRole("dialog", { name: "New bot" });
  await form.getByRole("heading", { name: "New bot" }).click();
  await expect(page.locator("body")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();
});

test("EN: Remove asks first and sends the list without the bot", async ({ page }) => {
  const bridge = await installFakeBridge(page, OPTIONS);
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  await page.locator("[data-bot-menu]").first().click();
  await page.getByRole("menuitem", { name: "Remove…" }).click();
  await expect(page.getByText("Its folder and files stay.")).toBeVisible();
  await page.getByRole("button", { name: "Remove bot" }).click();
  await expect.poll(() => bridge.managed.filter((c) => c.type === "bots").length).toBe(1);
  expect(bridge.managed.find((c) => c.type === "bots")).toMatchObject({ bots: [] });
  await expect(page.locator("[data-bot]")).toHaveCount(0);
});

test("EN: a host without a bot store shows no Bots slot in the sidebar", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await expect(page.locator('[data-rail="skills"]')).toBeVisible();
  await expect(page.locator('[data-rail="bots"]')).toHaveCount(0);
});

test("EN: closing a bot task asks it to save notes first, then closes it after the turn", async ({ page }) => {
  const bridge = await installFakeBridge(page, OPTIONS);
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  await page.locator("[data-bots]").getByRole("button", { name: /Accounting bot/ }).first().click();
  await page.locator("[data-bot-message]").click();
  await page.getByRole("textbox", { name: "Message to chela" }).fill("Sort the receipts");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect.poll(() => bridge.sent.filter((f) => f.type === "managed_prompt").length).toBe(1);
  // Wait for the browser to process the first turn_ended: the prompt count only proves the fake got it.
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: "Reply finished." })).toHaveText("Reply finished.");
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  const close = page.locator('[data-task-action="close"]');
  await expect(close).toHaveAttribute("aria-label", "Save notes and close Task 1");
  bridge.holdTurn = true; // keep the notes turn open: the saving state is stable while it is asserted
  await close.click();
  await expect.poll(() => bridge.sent.filter((f) => f.type === "managed_prompt").length).toBe(2);
  const prompt = String(bridge.sent.filter((f) => f.type === "managed_prompt")[1]!.text);
  expect(prompt).toContain("memory/latest-handoff.md");
  // The notes turn is running in the browser (Stop shown) before the not-closed assertion.
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  // The bubble shows the fixed note, never the request itself.
  await expect(page.getByText("Saving notes before closing…").first()).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Saving notes… the task will close when done" })).toBeVisible();
  await expect(page.getByText("Only write inside memory/")).toHaveCount(0);
  expect(bridge.managed.filter((c) => c.type === "close")).toHaveLength(0); // not closed while the turn runs
  bridge.releaseTurn();
  await expect.poll(() => bridge.managed.filter((c) => c.type === "close").length).toBe(1);
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toHaveCount(0);
});

// #407: Thai has no spaces, and the line breaker's dictionary reads "ของบอท" as "ของบ" + "อท". The catalogue isolates "บอท"
// with U+200B; this measures the real confirm text at every panel width and fails if a line break lands inside a word.
test("TH: the Remove confirm never breaks inside บอท (or ของ), at any panel width", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lang", "th"));
  await installFakeBridge(page, OPTIONS);
  await page.goto(MANAGED_ROUTE);
  await openBots(page);
  await page.locator("[data-bot-menu]").first().click();
  await page.getByRole("menuitem").nth(1).click(); // Remove… (the second item; the first is Edit)
  const alert = page.getByRole("alert");
  await expect(alert).toBeVisible();

  const css = await alert.evaluate((el) => ({ lang: document.documentElement.lang, wordBreak: getComputedStyle(el).wordBreak, overflowWrap: getComputedStyle(el).overflowWrap }));
  expect(css).toEqual({ lang: "th", wordBreak: "normal", overflowWrap: "normal" });
  expect(await alert.evaluate((el) => [el.textContent?.includes("\u200b"), el.querySelectorAll("wbr").length])).toEqual([false, 4]); // hints are <wbr>, not characters

  await page.evaluate(() => document.fonts.ready);
  const sweep = await alert.evaluate((el) => {
    const panel = el.parentElement as HTMLElement;
    const min = Math.ceil(parseFloat(getComputedStyle(panel).minWidth) || 0); // the panel can't go narrower than this
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node as Text);
    const bad: { width: number; text: string }[] = [];
    let widths = 0;
    let wrapped = 0;
    for (let width = Math.max(120, min); width <= 260; width++) {
      panel.style.width = `${width}px`;
      panel.style.maxWidth = `${width}px`;
      const range = document.createRange();
      const lines: string[] = [];
      let top: number | null = null;
      for (const text of nodes) {
        for (let i = 0; i < text.length; i++) {
          range.setStart(text, i);
          range.setEnd(text, i + 1);
          const rect = range.getClientRects()[0];
          if (rect === undefined) continue;
          if (top === null || Math.abs(rect.top - top) > 2) { lines.push(""); top = rect.top; }
          lines[lines.length - 1] += text.data.charAt(i);
        }
      }
      if (Math.round(panel.getBoundingClientRect().width) !== width) continue; // clamped by the CSS: not a width we measured
      widths++;
      if (lines.length > 1) wrapped++;
      const joined = lines.join("\n");
      if (/ข\nอง|ขอ\nง|บ\nอท|บอ\nท/.test(joined)) bad.push({ width, text: joined });
    }
    return { widths, wrapped, bad };
  });
  expect(sweep.widths).toBeGreaterThan(50); // real widths measured, not loop iterations
  expect(sweep.wrapped).toBeGreaterThan(0); // the sentence did wrap, so the test can't pass vacuously
  expect(sweep.bad).toEqual([]);
});
