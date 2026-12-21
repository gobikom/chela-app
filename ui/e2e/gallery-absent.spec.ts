import { expect, test } from "@playwright/test";
import { installFakeBridge } from "./fake-bridge";

// #375: the design gallery is dev-only (main.tsx gates it on import.meta.env.DEV). This runs against the production build:
// no shipped file holds the gallery, and its route shows the normal app.
test("the production build has no design gallery", async ({ page, request }) => {
  const html = await (await request.get("/")).text();
  const files = [...html.matchAll(/(?:src|href)="\.?\/?(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]!);
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const body = await (await request.get(`/${file}`)).text();
    for (const marker of ["chela-dev-gallery", "Design gallery", "data-primitive"]) expect(body, `${file} holds ${marker}`).not.toContain(marker);
  }
  await installFakeBridge(page);
  await page.goto("/#/gallery");
  await expect(page.locator("[data-gallery]")).toHaveCount(0);
  await expect(page.getByText("Design gallery (dev only)")).toHaveCount(0);
});
