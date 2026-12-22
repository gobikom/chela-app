import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// Customize > Connectors in the desktop shell: list, Add connector (layout L-A), details. The desktop's one `connectors` command is
// faked in the page (a stub `__TAURI_INTERNALS__.invoke`), so no chela runs and no real ~/.chela is read. Every wait is on what the page shows.

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

type Window = typeof window & { __TAURI_INTERNALS__?: unknown; __connectorCalls: Record<string, unknown>[]; __connectorState: { add: string; test: unknown } };

/** Installs the stub before the page loads. The rows start with one web connector and one disabled program connector. */
async function installDesktop(page: Page, { add = "added" }: { add?: string } = {}) {
  await page.addInitScript((initialAdd) => {
    const w = window as unknown as Window;
    const rows = [
      { name: "github", transport: "web", target: "https://mcp.example.com", enabled: true, token: true, env_count: 0, timeout_secs: null },
      { name: "memory", transport: "program", target: "npx", enabled: false, token: false, env_count: 2, timeout_secs: 60 },
    ];
    w.__connectorCalls = [];
    w.__connectorState = { add: initialAdd, test: { outcome: "tested", status: "ok", tool_count: 12 } };
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: Record<string, unknown> }) => {
        if ((command !== "connectors" && command !== "connectors_exec") || !args?.request) throw "unavailable";
        const request = args.request;
        w.__connectorCalls.push(request);
        switch (request.action) {
          case "list": return { outcome: "listed", connectors: rows };
          case "pick_file": return { outcome: "picked", id: 1, name: "example-token.txt" };
          case "begin": return { outcome: "session", id: 5 };
          case "release": case "forget": return { outcome: "done" };
          case "add": {
            if (w.__connectorState.add === "added") rows.push({ name: String(request.name), transport: "web", target: "https://mcp.example.com", enabled: true, token: true, env_count: 0, timeout_secs: null });
            return { outcome: w.__connectorState.add };
          }
          case "enable": case "disable": {
            const found = rows.find((r) => r.name === request.name);
            if (found) found.enabled = request.action === "enable";
            return { outcome: "done" };
          }
          case "remove": {
            const at = rows.findIndex((r) => r.name === request.name);
            if (at >= 0) rows.splice(at, 1);
            return { outcome: "done" };
          }
          case "test": return w.__connectorState.test;
          default: return { outcome: "failed" };
        }
      },
    };
  }, add);
}

const calls = (page: Page, action: string) => page.evaluate((a) => (window as unknown as Window).__connectorCalls.filter((c) => c.action === a), action);

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function openConnectors(page: Page) {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("button", { name: "Customize", exact: true }).click();
  await page.getByRole("tab", { name: "Connectors" }).click();
  await expect(page.getByRole("button", { name: /github/ })).toBeVisible();
}

test("keyboard: Add connector by keys only, a web address with a token file, then back on the list", async ({ page }) => {
  await installDesktop(page);
  await openConnectors(page);
  await page.getByRole("button", { name: "+ Add connector" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Add a connector" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("textbox", { name: "Name" })).toBeFocused();
  await page.keyboard.type("linear");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("radio", { name: "Program on this computer" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio", { name: "Web address" })).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("textbox", { name: "Web address" })).toBeFocused();
  await page.keyboard.type("https://mcp.example.com/sse");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Choose token file…" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-connector-file-name]")).toHaveText("example-token.txt");
  // Enter in the address field submits the form.
  await page.getByRole("textbox", { name: "Web address" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Connector added.")).toBeVisible();
  await expect(page.getByRole("button", { name: /linear/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "+ Add connector" })).toBeFocused();
  const [request] = await calls(page, "add");
  expect(request).toMatchObject({ name: "linear", transport: "web", url: "https://mcp.example.com/sse", token_file: 1 });
  // The page names a file by id only.
  expect(JSON.stringify(request)).not.toContain("example-token.txt");
});

test("keyboard: details, Use in new tasks by Space, Check connection and a Remove confirm that Escape closes", async ({ page }) => {
  await installDesktop(page);
  await openConnectors(page);
  await page.getByRole("button", { name: /github/ }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 2, name: "github" })).toBeFocused();
  const toggle = page.getByRole("switch", { name: "Use in new tasks" });
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(toggle).not.toBeChecked();
  await page.getByRole("button", { name: "Check connection" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Works · It offers 12 tools.")).toBeVisible();
  const remove = page.getByRole("button", { name: "Remove connector…" });
  await remove.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(remove).toBeFocused();
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByText("Connector removed.")).toBeVisible();
  await expect(page.getByRole("button", { name: /github/ })).toHaveCount(0);
  expect((await calls(page, "disable")).length).toBe(1);
});

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme} theme: the list, Add (empty, invalid, exists, error, More options), details and the confirm are axe-clean`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 960, height: 760 });
    await installDesktop(page, { add: "exists" });
    await openConnectors(page);
    await expect(page.locator("html")).toHaveCSS("color-scheme", scheme);
    await expectAxeClean(page, `${scheme}: list`);

    await page.getByRole("button", { name: "+ Add connector" }).click();
    await expectAxeClean(page, `${scheme}: add, empty`);
    await page.getByRole("textbox", { name: "Name" }).fill("my connector!");
    await page.getByRole("button", { name: "Add connector", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Name" })).toHaveAttribute("aria-invalid", "true");
    await expectAxeClean(page, `${scheme}: add, invalid name`);

    await page.getByRole("textbox", { name: "Name" }).fill("github");
    await page.getByRole("textbox", { name: "Program", exact: true }).fill("npx");
    await page.getByRole("button", { name: "More options" }).click();
    await expectAxeClean(page, `${scheme}: add, more options`);
    await page.getByRole("button", { name: "Add connector", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "already exists" })).toBeVisible();
    await expectAxeClean(page, `${scheme}: add, name exists`);
    await page.getByRole("button", { name: "Replace it…" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expectAxeClean(page, `${scheme}: replace confirm`);
    await page.keyboard.press("Escape");

    await page.evaluate(() => { (window as unknown as Window).__connectorState.add = "rejected"; });
    await page.getByRole("button", { name: "Add connector", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "chela couldn't add this connector." })).toBeVisible();
    await expectAxeClean(page, `${scheme}: add, chela error`);

    await page.getByRole("button", { name: "Back to Connectors" }).click();
    await page.getByRole("button", { name: /memory/ }).click();
    await expect(page.getByRole("heading", { level: 2, name: "memory" })).toBeVisible();
    await expect(page.getByText("chela mcp test memory")).toBeVisible();
    await expect(page.getByRole("button", { name: "Check connection" })).toHaveCount(0);
    await expectAxeClean(page, `${scheme}: program details`);
    await page.getByRole("button", { name: "Back to Connectors" }).click();
    await page.getByRole("button", { name: /github/ }).click();
    await expect(page.getByRole("heading", { level: 2, name: "github" })).toBeVisible();
    await expectAxeClean(page, `${scheme}: details`);
    await page.evaluate(() => { (window as unknown as Window).__connectorState.test = { outcome: "tested", status: "timeout" }; });
    await page.getByRole("button", { name: "Check connection" }).click();
    await expect(page.getByText("It didn't answer in time.")).toBeVisible();
    await expectAxeClean(page, `${scheme}: details, check failed`);
    await page.getByRole("button", { name: "Remove connector…" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expectAxeClean(page, `${scheme}: remove confirm`);
  });
}
