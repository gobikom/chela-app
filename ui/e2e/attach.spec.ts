import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// "Add files" against a stub desktop host: the button and chips on Home and in a task, drag and drop, the refusals, the
// ten-file limit, and what is actually sent. The host's checks are tested in desktop/src-tauri/src/attach.rs.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

type Found = { files: { name: string; nameOnly: boolean }[]; pictures: number; outside: number; unusable: number; over: number };
type HostWindow = typeof window & { __TAURI_INTERNALS__?: unknown; __asked: { folder: string; source: string }[]; __found: unknown };
const found = (names: string[], more: Partial<Found> = {}): Found => ({ files: names.map((name) => ({ name, nameOnly: name.endsWith(".pdf") })), pictures: 0, outside: 0, unusable: 0, over: 0, ...more });
const answerWith = (page: Page, reply: Found) => page.evaluate((r) => { (window as unknown as HostWindow).__found = r; }, reply);
const asked = (page: Page) => page.evaluate(() => (window as unknown as HostWindow).__asked);
const drag = (page: Page, what: string) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("chela-files", { detail })), what);

async function start(page: Page, scheme: "light" | "dark") {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const w = window as unknown as HostWindow;
    w.__asked = [];
    w.__found = null;
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { folder: string; source: string }) => {
        if (command !== "attach_files") throw "unavailable";
        w.__asked.push(args!);
        return w.__found;
      },
    };
  });
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  return bridge;
}

const axe = async (page: Page, step: string) => {
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations.map((v) => `${step} ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
};

const prompts = (sent: Record<string, unknown>[]) => sent.filter((frame) => frame.type === "managed_prompt");

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}: add files on Home by keyboard, remove one, send their names`, async ({ page }) => {
    const bridge = await start(page, scheme);
    const home = page.locator("[data-home]");
    const add = home.getByRole("button", { name: "Add files" });
    await answerWith(page, found(["a.csv", "reports/invoice 0412.pdf", "notes.txt"], { pictures: 1, outside: 2 }));
    await add.focus();
    await page.keyboard.press("Enter");
    const chips = home.getByRole("list", { name: "Files to send" }).getByRole("listitem");
    await expect(chips).toHaveCount(3);
    await expect(chips.nth(1)).toContainText("Name only");
    await expect(home.getByText("3 files added")).toBeAttached();
    await expect(home.getByText("chela can't look at pictures yet")).toBeVisible();
    await expect(home.getByText("2 files were not added. Move them into")).toBeVisible();
    await axe(page, "chips and notices");
    expect((await asked(page))[0]).toMatchObject({ source: "dialog" });

    // Removing by keyboard keeps focus on the next chip's remove button, then on "Add files".
    await home.getByRole("button", { name: "Remove a.csv" }).focus();
    await page.keyboard.press("Enter");
    await expect(home.getByRole("button", { name: "Remove reports/invoice 0412.pdf" })).toBeFocused();
    await home.getByRole("button", { name: "Remove notes.txt" }).press("Enter");
    await expect(home.getByRole("button", { name: "Remove reports/invoice 0412.pdf" })).toBeFocused();
    await expect(chips).toHaveCount(1);
    // With the last chip gone, focus is back on "Add files", which adds them again for the send.
    await home.getByRole("button", { name: "Remove reports/invoice 0412.pdf" }).press("Enter");
    await expect(chips).toHaveCount(0);
    await expect(add).toBeFocused();
    await answerWith(page, found(["reports/invoice 0412.pdf"]));
    await page.keyboard.press("Enter");
    await expect(chips).toHaveCount(1);

    await page.locator("#home-input").fill("Sum these");
    await page.locator("#home-input").press("Enter");
    await expect.poll(() => prompts(bridge.sent).length).toBe(1);
    const sent = prompts(bridge.sent)[0]!;
    expect(sent.text).toMatch(/^Sum these\n\nAdded files, by path inside the task folder\..*\n- "reports\/invoice 0412\.pdf"$/);
    // What is kept is what was sent: no second "shown" copy.
    expect(sent).not.toHaveProperty("shown");
    // The bubble draws the typed words and a chip, not the list's text.
    const bubble = page.getByRole("log").locator("[data-sent-files]");
    await expect(bubble.getByRole("listitem")).toHaveCount(1);
    await expect(page.getByRole("log")).toContainText("Sum these");
    await expect(page.getByRole("log")).not.toContainText("Added files, by path");
    await axe(page, "sent");
  });

  test(`${scheme}: in a task, drop files, stop at ten, send`, async ({ page }) => {
    const bridge = await start(page, scheme);
    await page.locator("#home-input").fill("Plan my folder");
    await page.locator("#home-input").press("Enter");
    await expect.poll(() => prompts(bridge.sent).length).toBe(1);
    const composer = page.locator("[data-composer]:visible");
    await expect(composer.getByRole("button", { name: "Add files" })).toBeEnabled();

    await answerWith(page, found(Array.from({ length: 12 }, (_, i) => `file-${i}.txt`)));
    await drag(page, "enter");
    await expect(page.locator("[data-drop]")).toContainText("Drop files to add them");
    await axe(page, "drop overlay");
    await drag(page, "leave");
    await expect(page.locator("[data-drop]")).toHaveCount(0);
    await drag(page, "enter");
    await drag(page, "drop");
    await expect(page.locator("[data-drop]")).toHaveCount(0);
    await expect(composer.locator("[data-file]")).toHaveCount(10);
    await expect(page.getByText("2 files were not added. Remove some")).toBeVisible();
    expect((await asked(page)).map((a) => a.source)).toEqual(["drop"]);
    await axe(page, "ten files");

    await page.getByRole("button", { name: "Close this message" }).click();
    await expect(page.getByText("2 files were not added. Remove some")).toHaveCount(0);
    await page.locator("textarea:visible").fill("Read them");
    await page.locator("textarea:visible").press("Enter");
    await expect.poll(() => prompts(bridge.sent).length).toBe(2);
    const text = String(prompts(bridge.sent)[1]!.text);
    expect(text.split("\n").filter((line) => line.startsWith('- "'))).toHaveLength(10);
    expect(prompts(bridge.sent)[1]).not.toHaveProperty("shown");
    await expect(composer.locator("[data-file]")).toHaveCount(0);
  });
}

test("plain web has no Add files button", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').first().click();
  await expect(page.locator("#home-input")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add files" })).toHaveCount(0);
});
