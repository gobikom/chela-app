import { expect, test } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #352: on plain web "Import a chat…" opens a file chooser (.jsonl), lists the chat under Closed this session, opens it
// read-only and Find works. The fixture is small and synthetic. Every wait is on an event or on what the page shows.

const FILE = [
  { type: "queue-operation", operation: "enqueue" },
  { type: "user", message: { role: "user", content: "Where is the quarterly report?" } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "It is in the finance folder." }, { type: "tool_use", name: "Read", input: {} }] } },
  { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "TOOL OUTPUT" }] } },
].map((record) => JSON.stringify(record)).join("\n");

test("EN: imports a Claude Code file, opens it read-only and finds text in it", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  const closed = page.locator("[data-home-closed]");
  await expect(closed.getByRole("heading", { name: "Closed this session" })).toBeVisible();

  const chooser = page.waitForEvent("filechooser");
  await closed.getByRole("button", { name: "Import a chat…" }).click();
  await (await chooser).setFiles({ name: "session.jsonl", mimeType: "application/json", buffer: Buffer.from(FILE) });

  await expect(page.getByRole("heading", { name: "Imported from Claude Code" })).toBeFocused();
  await expect(page.getByText("Where is the quarterly report?")).toBeVisible();
  await expect(page.getByText("It is in the finance folder.")).toBeVisible();
  await expect(page.getByText("TOOL OUTPUT")).toHaveCount(0);
  await expect(page.getByText("private")).toHaveCount(0);
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Refresh" })).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("searchbox", { name: "Find text" }).fill("finance");
  await expect(page.getByRole("search").getByText(/^1 of \d+$/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("search")).toHaveCount(0);

  await page.getByRole("button", { name: "Back to Home" }).click();
  await expect(closed.getByRole("button", { name: /Imported from Claude Code/ })).toBeVisible();
});

test("EN: a file that is not a chat shows one fixed notice", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Import a chat…" }).click();
  await (await chooser).setFiles({ name: "notes.jsonl", mimeType: "application/json", buffer: Buffer.from("hello\nworld") });
  await expect(page.getByRole("status").filter({ hasText: "This file isn't a Claude Code or Codex chat." })).toHaveCount(1);
  await expect(page.locator("[data-closed-task]")).toHaveCount(0);
});
