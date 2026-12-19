import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #368: on Settings > Language & display, each control sits on the same row as its label, in every language, down to the
// app's smallest width (the Japanese hint used to push the Theme control under its label). Waits are on what the page shows.
const catalogue = (lang: string) => JSON.parse(readFileSync(resolve(process.cwd(), "src", "i18n", `${lang}.json`), "utf8")) as Record<string, string>;
const LANGS = ["en", "th", "ja", "zh-Hans"] as const;
const SIZES = [{ width: 960, height: 640 }, { width: 1280, height: 800 }, { width: 720, height: 640 }, { width: 560, height: 640 }] as const;

for (const lang of LANGS) for (const size of SIZES) for (const large of [false, true]) {
  test(`Settings (${lang} ${size.width}x${size.height}${large ? " large text" : ""}): Theme, Text size and Language controls share their label's row`, async ({ page }) => {
    const strings = catalogue(lang);
    const t = (key: string) => strings[key]!;
    await page.setViewportSize(size);
    if (lang !== "en") await page.addInitScript((value) => localStorage.setItem("lang", value), lang);
    await installFakeBridge(page);
    await page.goto(MANAGED_ROUTE);
    if (large) await page.locator("html").evaluate((html) => html.setAttribute("data-text-size", "l"));
    await page.getByRole("button", { name: t("rail.settings"), exact: true }).click();
    await page.getByRole("tab", { name: t("settings.tab.display") }).click();
    for (const [label, group] of [[t("settings.theme"), page.getByRole("radiogroup", { name: t("settings.theme") })], [t("settings.text_size"), page.getByRole("radiogroup", { name: t("settings.text_size") })], [t("lang.label"), page.getByRole("radiogroup", { name: t("lang.label") })]] as const) {
      await expect(group, label).toBeVisible();
      const row = group.locator("xpath=ancestor::*[@data-row][1]");
      const rowBox = (await row.boundingBox())!;
      const groupBox = (await group.boundingBox())!;
      const labelBox = (await row.getByText(label, { exact: true }).first().boundingBox())!;
      // Same line as the label: the control starts above the label's bottom edge, and stays inside the row.
      expect(groupBox.y, `${label} control top vs label bottom`).toBeLessThan(labelBox.y + labelBox.height);
      expect(groupBox.x + groupBox.width, `${label} control inside the row`).toBeLessThanOrEqual(rowBox.x + rowBox.width + 0.5);
      expect(groupBox.x, `${label} control right of the label`).toBeGreaterThanOrEqual(labelBox.x + labelBox.width - 0.5);
    }
  });
}
