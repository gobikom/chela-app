import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY, TOKEN } from "./fake-bridge";

// #487: a desktop page reload. The launch token leaves the address bar once read, so a plain `page.reload()` loads a page with no token.
// The desktop host answers `session_token` to the chat page (stubbed here through `__TAURI_INTERNALS__.invoke`, the way the other desktop
// specs fake the host); the page keeps the answer in memory only. Every wait is on what the page shows, never on time.

const NO_TOKEN = "Open chela from the link it printed in the terminal.";
type Win = typeof window & { __asked: number; __TAURI_INTERNALS__?: unknown };

async function installHost(page: Page, answer: "token" | "refuse") {
  await page.addInitScript(({ mode, token }) => {
    const w = window as unknown as Win;
    w.__asked = 0;
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string) => {
        if (command === "session_token") {
          w.__asked += 1;
          if (mode === "refuse") throw "session_token_failed";
          return token;
        }
        throw "unavailable"; // every other host command is not offered by this stub
      },
    };
  }, { mode: answer, token: TOKEN });
}

const asked = (page: Page) => page.evaluate(() => (window as unknown as Win).__asked);
const usable = (page: Page) => page.locator('[data-task-action="new"]').first();

test("a real reload brings the workspace back and the token is kept nowhere the page can read", async ({ page }) => {
  await installFakeBridge(page);
  await installHost(page, "token");
  await page.goto(MANAGED_ROUTE);
  await expect(usable(page)).toBeVisible();
  // The first load read the token from the address and removed it; it never asked the host.
  expect(page.url()).not.toContain("#t=");
  expect(await asked(page)).toBe(0);

  await page.reload();
  await expect(usable(page)).toBeVisible();
  await expect(page.getByText(NO_TOKEN)).toHaveCount(0);
  // The reloaded document asked the host exactly once.
  expect(await asked(page)).toBe(1);

  // A new task still works on the restored session.
  await usable(page).click();
  const field = page.getByRole("textbox", { name: "Message to chela" });
  await field.fill("Plan my folder");
  await field.press("Enter");
  await expect(page.getByText(REPLY)).toBeVisible();

  // The token is not in the address, the history entry, any storage or any cookie.
  const where = await page.evaluate(() => ({
    href: location.href,
    local: JSON.stringify({ ...localStorage }),
    session: JSON.stringify({ ...sessionStorage }),
    cookie: document.cookie,
  }));
  for (const text of Object.values(where)) expect(text).not.toContain(TOKEN);
  expect(JSON.stringify(await page.context().cookies())).not.toContain(TOKEN);

  // And again: a second reload restores again (nothing was kept to make it work).
  await page.reload();
  await expect(usable(page)).toBeVisible();
  expect(await asked(page)).toBe(1);
});

test("when the host refuses, the reloaded page shows the missing-token view (nothing is guessed)", async ({ page }) => {
  await installFakeBridge(page);
  await installHost(page, "refuse");
  await page.goto(MANAGED_ROUTE);
  await expect(usable(page)).toBeVisible();
  await page.reload();
  await expect(page.getByText(NO_TOKEN)).toBeVisible();
  await expect(usable(page)).toHaveCount(0);
  expect(await asked(page)).toBe(1);
});

test("in a browser (no desktop host) a reload still shows the missing-token view, unchanged", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await expect(usable(page)).toBeVisible();
  await page.reload();
  await expect(page.getByText(NO_TOKEN)).toBeVisible();
});
