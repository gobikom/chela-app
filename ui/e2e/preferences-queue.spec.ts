import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #369: edits made while a write is out are queued and go out as one write built from the next snapshot and its
// revision. Against the fake host (which answers `stale` to a wrong base), quick changes never end in a refusal.
const en = JSON.parse(readFileSync(resolve(process.cwd(), "src", "i18n", "en.json"), "utf8")) as Record<string, string>;

test("quick Theme, Text size and Language changes all land, in order, with no stale refusal", async ({ page }) => {
  const bridge = await installFakeBridge(page, { savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("button", { name: en["rail.settings"]!, exact: true }).click();
  await page.getByRole("tab", { name: en["settings.tab.display"]! }).click();
  const theme = page.getByRole("radiogroup", { name: "Theme" });
  const size = page.getByRole("radiogroup", { name: "Text size" });
  await theme.getByText("Light", { exact: true }).click();
  await size.getByText("L", { exact: true }).click();
  await theme.getByText("Dark", { exact: true }).click();
  await page.getByRole("radiogroup", { name: "Language" }).getByText("ภาษาไทย", { exact: true }).click();
  // The last write carries everything the person chose, and the page shows it.
  await expect.poll(() => {
    const last = bridge.managed.filter((c) => c.type === "preferences").at(-1);
    return last && { theme: last.theme, text_size: last.text_size, language: last.language };
  }).toEqual({ theme: "dark", text_size: "l", language: "th" });
  await expect(page.locator('input[type=radio][value="dark"]')).toBeChecked();
  await expect(page.locator('input[type=radio][value="l"]')).toBeChecked();
  await expect(page.locator('input[type=radio][value="th"]')).toBeChecked();
  await expect(page.getByText(en["settings.stale"]!)).toHaveCount(0);
  await expect(page.getByText(en["settings.not_saved"]!)).toHaveCount(0);
});
