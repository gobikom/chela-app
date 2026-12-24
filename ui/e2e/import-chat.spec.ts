import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE } from "./fake-bridge";

// #352 / #492: on plain web Settings › Chat history › "Choose a file instead…" opens a file chooser (.jsonl), lists the chat under Earlier chats, opens it
// read-only and Find works. The fixture is small and synthetic. Every wait is on an event or on what the page shows.

const FILE = [
  { type: "queue-operation", operation: "enqueue" },
  { type: "user", message: { role: "user", content: "Where is the quarterly report?" } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "It is in the finance folder." }, { type: "tool_use", name: "Read", input: {} }] } },
  { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "TOOL OUTPUT" }] } },
].map((record) => JSON.stringify(record)).join("\n");

/** The one way in: Settings › Chat history › Choose a file instead… (the Home button is gone). */
async function chooseFile(page: Page, file: { name: string; buffer: Buffer }) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Chat history" }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose a file instead…" }).click();
  await (await chooser).setFiles({ ...file, mimeType: "application/json" });
}

test("EN: imports a Claude Code file, opens it read-only and finds text in it", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  const closed = page.locator("[data-home-closed]");
  await expect(closed.getByRole("heading", { name: "Earlier chats" })).toBeVisible();

  await expect(closed.getByRole("button", { name: /Import/ })).toHaveCount(0);
  await chooseFile(page, { name: "session.jsonl", buffer: Buffer.from(FILE) });

  await expect(page.getByRole("heading", { name: "Imported from Claude Code" })).toBeFocused();
  // The title (the first thing typed) also sits under the heading, so the message is looked for in the chat itself.
  const messages = page.locator("[data-closed-message]");
  await expect(page.locator("[data-closed-detail]")).toHaveText("Where is the quarterly report?");
  await expect(messages.getByText("Where is the quarterly report?")).toBeVisible();
  await expect(page.getByText("It is in the finance folder.")).toBeVisible();
  await expect(page.getByText("TOOL OUTPUT")).toHaveCount(0);
  await expect(page.getByText("private")).toHaveCount(0);
  // The only message box is "Continue in chela"; the chat itself is read-only.
  await expect(page.getByRole("textbox")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Refresh" })).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("searchbox", { name: "Find text" }).fill("finance");
  await expect(page.getByRole("search").getByText(/^1 of \d+$/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("search")).toHaveCount(0);

  await page.getByRole("button", { name: "Back to Home" }).click();
  // The row is named by the chat's title, with its source in a chip.
  const row = closed.getByRole("button", { name: /Where is the quarterly report\?/ });
  await expect(row).toBeVisible();
  await expect(row.locator("[data-closed-source]")).toHaveText("Claude Code");
});

test("EN: a file that is not a chat shows one fixed notice", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await chooseFile(page, { name: "notes.jsonl", buffer: Buffer.from("hello\nworld") });
  // The failure is one fixed line on the tab, next to the button, and the person stays there.
  await expect(page.getByRole("status").filter({ hasText: "This file isn't a Claude Code or Codex chat." })).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "Chat history" })).toHaveAttribute("aria-selected", "true");
  await page.locator('[data-rail="home"]').click();
  await expect(page.locator("[data-closed-task]")).toHaveCount(0);
});

test("EN: Continue in chela starts a new task; the new bubble shows only the typed text and the note, with the sent messages above as reference", async ({ page }) => {
  const bridge = await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  await chooseFile(page, { name: "session.jsonl", buffer: Buffer.from(FILE) });
  await expect(page.getByRole("heading", { name: "Imported from Claude Code" })).toBeFocused();

  const section = page.locator("[data-continue]");
  await expect(section.getByRole("heading", { name: "Continue in chela" })).toBeVisible();
  await expect(section).toContainText("This is not an exact resume.");
  await section.getByRole("textbox", { name: "Message to chela" }).fill("Now write the summary");
  await section.getByRole("button", { name: "Send" }).click();

  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  const bubble = page.getByText("Now write the summary");
  await expect(bubble).toBeVisible();
  await expect(page.getByText("Imported chat attached (Claude Code)")).toBeVisible();
  // The messages that were sent show above as reference only (2C), in their own labelled region, before the new message.
  const earlier = page.getByRole("region", { name: "Earlier chat · reference only" });
  await expect(earlier.getByText("It is in the finance folder.")).toBeVisible();
  await expect(earlier.locator("[data-earlier-message]")).toHaveCount(2);
  await expect(page.getByText("IMPORTED CHAT START")).toHaveCount(0);
  await expect(page.locator("[data-prompt-note]")).not.toContainText("IMPORTED CHAT");
  // What was sent carries the chat as context; what is shown does not.
  await expect.poll(() => bridge.sent.filter((f) => f.type === "managed_prompt").length).toBe(1);
  const sent = String(bridge.sent.find((f) => f.type === "managed_prompt")!.text);
  expect(sent).toContain("Where is the quarterly report?");
  expect(sent.endsWith("Now write the summary")).toBe(true);
});

test("EN: in a long imported chat the Continue box stays in view and the list opens at the newest message (#507)", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  const long = Array.from({ length: 60 }, (_, i) => ({
    type: i % 2 ? "assistant" : "user",
    message: { role: i % 2 ? "assistant" : "user", content: i % 2 ? [{ type: "text", text: `Reply number ${i}` }] : `Question number ${i}` },
  })).map((record) => JSON.stringify(record)).join("\n");
  await chooseFile(page, { name: "long.jsonl", buffer: Buffer.from(long) });
  await expect(page.getByRole("heading", { name: "Imported from Claude Code" })).toBeFocused();

  // The box is in the window without any scrolling, and so is the heading; only the messages scroll.
  await expect(page.getByRole("textbox", { name: "Message to chela" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("heading", { name: "Imported from Claude Code" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByText("Reply number 59")).toBeInViewport();
  await expect(page.locator("[data-closed-message]").getByText("Question number 0", { exact: true })).not.toBeInViewport();
  // The prompt-status line never shows a raw key.
  await expect(page.locator("[data-closed-view]")).not.toContainText("chat.prompt_");
});

test("EN: the transcript scrolls from the keyboard in a plain-text chat, and the heading and the Continue box stay visible (#507)", async ({ page }) => {
  await installFakeBridge(page);
  await page.goto(MANAGED_ROUTE);
  // Only user messages: plain text, nothing tabbable inside the list.
  const plain = Array.from({ length: 60 }, (_, i) => JSON.stringify({ type: "user", message: { role: "user", content: `Plain question ${i}` } })).join("\n");
  await chooseFile(page, { name: "plain.jsonl", buffer: Buffer.from(plain) });
  const heading = page.getByRole("heading", { name: "Imported from Claude Code" });
  await expect(heading).toBeFocused();
  const region = page.getByRole("region", { name: "Chat messages (scrollable)" });
  for (let i = 0; i < 10 && !(await region.evaluate((el) => el === document.activeElement)); i += 1) await page.keyboard.press("Tab");
  await expect(region).toBeFocused();
  const top = () => region.evaluate((el) => el.scrollTop);
  const before = await top();
  expect(before).toBeGreaterThan(0); // opened at the newest message
  await page.keyboard.press("PageUp");
  await expect.poll(top).toBeLessThan(before);
  await expect(heading).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("textbox", { name: "Message to chela" })).toBeInViewport({ ratio: 1 });
});
