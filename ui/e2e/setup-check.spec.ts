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

test("plain web Settings has four tabs", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("tablist", { name: "Settings" }).getByRole("tab")).toHaveText([
    "AI services", "Safety", "Language & display", "About",
  ]);
});

test("desktop Setup check keeps the launch results through a disconnect and reconnect", async ({ page }) => {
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
      socket.send(JSON.stringify(snapshot));
    }
  });
  await page.goto(MANAGED_ROUTE);
  const socket = await first.promise;
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Setup check" }).click();
  const panel = page.getByRole("tabpanel", { name: "Setup check" });
  await expect(panel.getByRole("status")).toHaveText("Checking…");
  socket.send(JSON.stringify(results));
  await expect(panel.getByRole("listitem")).toHaveCount(5);
  const folder = panel.getByText("Your default work folder is missing.");
  await expect(folder).toBeVisible();
  await expect(panel.getByRole("status")).toContainText("chela app is connected.");
  await socket.close();
  const next = await reconnect.promise;
  await expect(panel.getByRole("status")).toContainText("chela app is reconnecting…");
  await expect(folder).toBeVisible();
  next.send(JSON.stringify(results));
  await expect(panel.getByRole("status")).toContainText("chela app is connected.");
});
