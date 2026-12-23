import { expect, test, type WebSocketRoute } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

const snapshot = { type: "snapshot", tasks: [] };
const results = { ...snapshot, setup_check: {
  chela: { state: "ok", code: "works", version: { major: 1, minor: 51, patch: 0 } },
  config: { state: "ok", code: "complete" },
  sign_in: { state: "ok", code: "no_problem_seen" },
  folder: { state: "fail", code: "missing" },
} };

function nextSocket() {
  let publish!: (socket: WebSocketRoute) => void;
  const promise = new Promise<WebSocketRoute>((resolve) => { publish = resolve; });
  return { promise, publish };
}

test("plain web Settings has six tabs", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("tablist", { name: "Settings" }).getByRole("tab")).toHaveText([
    "AI services", "Instructions", "Safety", "Language & display", "Chat history", "About",
  ]);
});

test("desktop Setup check keeps launch results when a reconnect snapshot omits them", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, "__TAURI_INTERNALS__", { value: { invoke: () => {
    throw new Error("Unexpected native call");
  } } }));
  const first = nextSocket();
  const reconnect = nextSocket();
  let connected = false;
  await page.routeWebSocket(/\/manage$/, (socket) => {
    if (connected) reconnect.publish(socket);
    else {
      connected = true;
      first.publish(socket);
    }
  });
  await page.goto(MANAGED_ROUTE);
  const socket = await first.promise;
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Setup check" }).click();
  const panel = page.getByRole("tabpanel", { name: "Setup check" });
  await expect(panel.getByText("Checking…")).toBeVisible();
  socket.send(JSON.stringify(results));
  await expect(panel.getByRole("listitem")).toHaveCount(5);
  const folder = panel.getByText("Your default work folder is missing.");
  await expect(folder).toBeVisible();
  await expect(panel.getByText("chela app is connected.")).toBeVisible();

  const setupTab = page.getByRole("tab", { name: "Setup check" });
  await page.getByRole("tab", { name: "Language & display" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(setupTab).toBeFocused();
  await expect(setupTab).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Tab");
  await expect(panel).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(setupTab).toBeFocused();

  await socket.close();
  const next = await reconnect.promise;
  await expect(panel.getByText("chela app is reconnecting…")).toBeVisible();
  await expect(folder).toBeVisible();
  next.send(JSON.stringify(snapshot));
  await expect(panel.getByText("chela app is connected.")).toBeVisible();
  await expect(folder).toBeVisible();
});
