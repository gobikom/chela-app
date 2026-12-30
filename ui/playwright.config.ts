import { defineConfig } from "@playwright/test";

// Builds the real UI and serves it with `vite preview` (plus `vite` dev for the gallery on 4174); the bridge is faked in the browser (e2e/fake-bridge.ts).
export default defineConfig({
  testDir: "./e2e",
  outputDir: "./e2e/out/results",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // The default is half the cores, and the suite then nears the CI job limit.
  workers: process.env.CI ? 4 : undefined,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: { baseURL: "http://127.0.0.1:4173", browserName: "chromium" },
  webServer: [
    {
      command: "pnpm exec vite build && pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort",
      url: "http://127.0.0.1:4173",
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    // The dev-only design gallery (gallery.html is not part of the build): primitives are checked in a real browser (e2e/checkbox.spec.ts).
    {
      command: "pnpm exec vite --host 127.0.0.1 --port 4174 --strictPort",
      url: "http://127.0.0.1:4174/gallery.html",
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
