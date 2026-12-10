import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// The bundled setup window (desktop/setup, #227) is plain files, not part of the Vite build: it
// is served here from disk on its own origin, with a fake Tauri IPC in place of the app.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const ORIGIN = "http://setup.test";
const DIR = resolve(process.cwd(), "..", "desktop", "setup");
const TYPES: Record<string, string> = {
  "index.html": "text/html",
  "setup.js": "text/javascript",
  "setup.css": "text/css",
};

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  const report = violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
  expect(report, `axe at: ${step}`).toEqual([]);
}

type Status = Record<string, unknown>;

const base: Status = {
  mode: "setup",
  need: "missing",
  failure: null,
  editable: true,
  language: null,
  models: ["chatgpt-codex/gpt-6.2-sol", "chatgpt-codex/gpt-6.2", "agent/claude-sonnet-5", "grok-sub/grok-4.7"],
  model: null,
  working_directory: "/home/u/project",
  suggested_folder: "/home/u/chela",
  suggested_folder_exists: false,
  folder_confined: true,
};

async function open(page: Page, status: Status, lang: "en" | "th") {
  await page.route(`${ORIGIN}/**`, (route) => {
    const name = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const type = TYPES[name];
    if (!type) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ status: 200, contentType: type, body: readFileSync(resolve(DIR, name)) });
  });
  await page.addInitScript((st) => {
    const replies: Record<string, unknown> = {
      setup_status: st,
      setup_find_chela: { path: "/home/u/.local/bin/chela", status: "ok" },
      setup_save: "reopen",
    };
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: (cmd: string) => (cmd in replies ? Promise.resolve(replies[cmd]) : Promise.reject("not_allowed")),
    };
  }, { ...status, language: lang });
  await page.goto(`${ORIGIN}/index.html`);
}

for (const lang of ["en", "th"] as const) {
  test(`setup page (${lang}): the form, failed and saved views are axe-clean`, async ({ page }) => {
    await open(page, base, lang);
    await expect(page.locator("#view-setup")).toBeVisible();
    await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await expectAxeClean(page, `form ${lang}`);

    await page.unrouteAll();
    await open(page, { ...base, mode: "failed", need: null, failure: "not_ready" }, lang);
    await expect(page.locator("#view-failed")).toBeVisible();
    await page.locator("#status").evaluate((s) => s.setAttribute("data-status", "failed:readiness_timeout+stop_unconfirmed"));
    await expect(page.locator("#stop-note")).toBeVisible();
    await expectAxeClean(page, `failed ${lang}`);

    await page.locator("#failed-change").click();
    await expect(page.locator("#view-setup")).toBeVisible();
    await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
    await page.locator("#save").click();
    await expect(page.locator("#view-saved")).toBeVisible();
    await expectAxeClean(page, `saved ${lang}`);
  });
}
