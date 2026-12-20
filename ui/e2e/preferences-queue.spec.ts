import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #369: edits made while a write is out are queued and go out as one write built from the next snapshot and its
// revision. Against the fake host (which answers `stale` to a wrong base), quick changes never end in a refusal.
const locale = (name: string) => JSON.parse(readFileSync(resolve(process.cwd(), "src", "i18n", `${name}.json`), "utf8")) as Record<string, string>;
const en = locale("en");
const th = locale("th");

test("quick Theme, Text size and Language changes made while a write is out all land in one later write, with no stale refusal", async ({ page }) => {
  const bridge = await installFakeBridge(page, { savedPreferences: true });
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("button", { name: en["rail.settings"]!, exact: true }).click();
  await page.getByRole("tab", { name: en["settings.tab.display"]! }).click();
  const theme = page.getByRole("radiogroup", { name: "Theme" });
  const size = page.getByRole("radiogroup", { name: "Text size" });
  const writes = () => bridge.managed.filter((c) => c.type === "preferences");
  // The host takes the first write but its reply is held, so the next edits are certainly made while it is out.
  bridge.holdPreferences = true;
  await theme.getByText("Light", { exact: true }).click();
  await expect.poll(() => writes().length).toBe(1);
  await size.getByText("L", { exact: true }).click();
  await theme.getByText("Dark", { exact: true }).click();
  await page.getByRole("radiogroup", { name: "Language" }).getByText("ภาษาไทย", { exact: true }).click();
  expect(writes()).toHaveLength(1); // queued behind the held write, nothing went out
  bridge.releasePreferences();
  // One more write goes out, built from the snapshot after the first result, and the host accepts both.
  await expect.poll(() => writes().length).toBe(2);
  await expect.poll(() => bridge.preferenceResults).toEqual(["accepted", "accepted"]);
  expect(bridge.hostPreferences()).toEqual({ language: "th", theme: "dark", text_size: "l" });
  await expect(page.locator('input[type=radio][value="dark"]')).toBeChecked();
  await expect(page.locator('input[type=radio][value="l"]')).toBeChecked();
  await expect(page.locator('input[type=radio][value="th"]')).toBeChecked();
  // No refusal line in either language (the page is Thai now).
  for (const key of ["settings.stale", "settings.not_saved"]) {
    await expect(page.getByText(en[key]!)).toHaveCount(0);
    await expect(page.getByText(th[key]!)).toHaveCount(0);
  }
});
