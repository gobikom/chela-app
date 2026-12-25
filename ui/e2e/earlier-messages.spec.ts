import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// 2C: a task continued from an imported chat shows the last 3 messages that were really sent, dimmed, with Show more / Show fewer and a divider.
// Synthetic chat of 7 turns; every wait is on what the page shows.

const TURNS = Array.from({ length: 7 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", text: `Turn ${i + 1} of the trip chat` }));
const FILE = TURNS.map((t) => JSON.stringify({ type: t.role, message: { role: t.role, content: [{ type: "text", text: t.text }] } })).join("\n");
const SHOTS = process.env.EARLIER_SHOTS;

async function continueChat(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Chat history" }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose a file instead…" }).click();
  await (await chooser).setFiles({ name: "session.jsonl", buffer: Buffer.from(FILE), mimeType: "application/json" });
  await expect(page.getByRole("heading", { name: "Imported from Claude Code" })).toBeFocused();
  const section = page.locator("[data-continue]");
  await section.getByRole("textbox", { name: "Message to chela" }).fill("Now book the hotel");
  await section.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
}

for (const scheme of ["light", "dark"] as const) {
  test(`EN ${scheme}: last 3 sent messages, Show more / fewer from the keyboard, divider, axe clean`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    await continueChat(page);

    const earlier = page.locator("[data-earlier]");
    const items = earlier.locator("[data-earlier-message]");
    await expect(items).toHaveCount(3);
    await expect(items.first()).toContainText("Turn 5 of the trip chat");
    await expect(earlier.locator("[data-earlier-divider]")).toHaveText("New in chela");
    await expect(page.getByText("Now book the hotel")).toBeVisible();

    // The list takes a tab stop only when it overflows: not with 3 short messages, yes with all 7 (below).
    const group = earlier.getByRole("group", { name: "Earlier messages (read only)" });
    await expect(group).not.toHaveAttribute("tabindex", /.*/);
    await expect(group.locator("[data-scroll-fade]")).toBeHidden();
    await expect(page.getByText("IMPORTED CHAT START")).toHaveCount(0);
    await expect(page.locator("[data-prompt-note]")).not.toContainText("IMPORTED CHAT");

    const toggle = earlier.getByRole("button", { name: "Show 4 earlier messages" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(items).toHaveCount(7);
    await expect(earlier.getByRole("button", { name: "Show fewer" })).toBeFocused();
    await expect(earlier.getByRole("button", { name: "Show fewer" })).toHaveAttribute("aria-expanded", "true");
    await expect(group).toHaveAttribute("tabindex", "0");
    // #527: the box shows ScrollFade's bottom cue while more is below, and drops it at the end; it never takes a click or a tab stop of its own.
    const fade = group.locator("[data-scroll-fade]");
    await expect(fade).toBeVisible();
    await expect(fade).toHaveAttribute("aria-hidden", "true");
    expect(await fade.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("none");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/fade-${scheme}.png` });
    await group.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(fade).toBeHidden();
    await group.evaluate((el) => { el.scrollTop = 0; });
    await expect(fade).toBeVisible();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/expanded-${scheme}.png` });

    const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);

    await page.keyboard.press("Space");
    await expect(items).toHaveCount(3);
    await expect(group).not.toHaveAttribute("tabindex", /.*/);
    await expect(earlier.getByRole("button", { name: "Show 4 earlier messages" })).toBeFocused();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/collapsed-${scheme}.png` });
    const again = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"]).analyze();
    expect(again.violations.map((v) => v.id)).toEqual([]);
  });
}
