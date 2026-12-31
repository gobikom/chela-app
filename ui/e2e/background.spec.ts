import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import en from "../src/i18n/en.json" with { type: "json" };
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((rule) => rule.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((rule) => `${rule.id}: ${rule.nodes.map((node) => node.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function startTask(page: Page) {
  const field = page.getByRole("textbox", { name: en["chat.input_label"] });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByRole("log").getByText(REPLY, { exact: true })).toBeVisible();
}

const TARGET = "monitor:session:m1:100";

for (const [width, height, colorScheme] of [[1280, 800, "light"], [960, 640, "dark"]] as const) {
  test(`shows what runs in the background and stops one (${colorScheme})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("lang", "en"));
    const bridge = await installFakeBridge(page, {
      background: {
        items: [
          { kind: "monitor", id: "m1", label: "Watch the invoices folder for new files", target: TARGET },
          { kind: "monitor", id: "m2", label: "", target: "monitor:bridge:m2:200" },
        ],
        omitted: 3,
      },
    });
    await page.goto(MANAGED_ROUTE);
    await startTask(page);

    const card = page.getByRole("region", { name: en["workspace.background.title"] });
    await expect(card).toBeVisible();
    await expect(card).toContainText(en["workspace.background.note"]);
    await expect(card.getByText("Watch the invoices folder for new files", { exact: true })).toHaveAttribute("title", "Watch the invoices folder for new files");
    await expect(card.getByText(en["workspace.background.unnamed"], { exact: true })).toBeVisible();
    await expect(card.getByText("+ 3 more", { exact: true })).toBeVisible();
    const stop = card.getByRole("button", { name: `Stop: Watch the invoices folder for new files` });
    await expect(stop).toBeVisible();
    await expect(card.getByRole("button", { name: "Stop: Unnamed command" })).toBeVisible();
    await expectAxeClean(page, "background card");

    await stop.click();
    await expect.poll(() => bridge.sent.filter((frame) => frame.type === "stop_background")).toHaveLength(1);
    expect(bridge.sent.find((frame) => frame.type === "stop_background")).toMatchObject({ target: TARGET });

    // The fake marks the item stopping and answers; the row says so and Stop is off.
    await expect(card.getByText(en["workspace.background.stopping"], { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: `Stop: Watch the invoices folder for new files` })).toHaveAttribute("aria-disabled", "true");
    await card.getByRole("button", { name: `Stop: Watch the invoices folder for new files` }).focus();

    // The monitor leaves the list: focus goes to the card's heading and a status line says it stopped.
    bridge.push({ type: "background", state: "ok", items: [], queued: 0, omitted: 0 });
    await expect(card.getByRole("status")).toHaveText("Stopped: Watch the invoices folder for new files");
    await expect(card.getByRole("heading", { name: en["workspace.background.title"] })).toBeFocused();
    await expect(card.getByText("Nothing is running in the background.", { exact: true })).toBeVisible();
    await expectAxeClean(page, "stopped background");

    // Unavailable replaces the rows once the card is already there.
    bridge.push({ type: "background", state: "unavailable", items: [], queued: 0, omitted: 0 });
    await expect(card.getByText(en["workspace.background.unavailable"], { exact: true })).toBeVisible();
    await expect(card.getByRole("listitem")).toHaveCount(0);
    await expectAxeClean(page, "unavailable background");
  });
}

test("a failed stop says so while the item is still listed", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.addInitScript(() => localStorage.setItem("lang", "en"));
  await installFakeBridge(page, {
    background: { items: [{ kind: "monitor", id: "m1", label: "Preview of the web page", target: TARGET }] },
    backgroundStop: "not_found",
  });
  await page.goto(MANAGED_ROUTE);
  await startTask(page);
  const card = page.getByRole("region", { name: en["workspace.background.title"] });
  await card.getByRole("button", { name: "Stop: Preview of the web page" }).click();
  await expect(card.getByRole("alert")).toHaveText("chela could not stop it. Try again.");
  await expect(card.getByText("Preview of the web page", { exact: true })).toBeVisible();
  await expect(card.getByRole("status")).toHaveCount(0);
  await expectAxeClean(page, "failed background stop");
});
