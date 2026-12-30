import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";
import type { HistoryEntry, PagePart } from "../src/bridge/chat-history";

// "Continue this chat": chela carries a kept chat on. The desktop's chat history is faked in the page (one kept chat, and
// what it answers about carrying it on); the host's side of it is covered by the Rust tests. No chela runs.

const catalogue = (lang: string) => JSON.parse(readFileSync(resolve(process.cwd(), "src", "i18n", `${lang}.json`), "utf8")) as Record<string, string>;
const SHOTS = process.env.CONTINUE_SHOTS;
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
const H = "1".padStart(32, "0");
type Window = typeof window & { __TAURI_INTERNALS__?: unknown };

async function install(page: Page, state: "yes" | "gone" | "no", lang = "en", question = "The code word is teal. Remember it for later.") {
  await page.addInitScript(({ continueState, language, id, first }) => {
    localStorage.setItem("lang", language);
    if (localStorage.getItem("e2e-history") === null) {
      localStorage.setItem("e2e-history", JSON.stringify([{
        version: 1, id, source: "closed", number: 7, name: null, folder: "~/shop", closedAt: Date.now() - 3_600_000, truncated: false, tooLong: false,
        messages: [{ role: "user", text: first }, { role: "assistant", text: "Noted. I will remember it." }],
      }]));
    }
    const load = (): HistoryEntry[] => JSON.parse(localStorage.getItem("e2e-history") ?? "[]") as HistoryEntry[];
    (window as unknown as Window).__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: { action: string; id?: string; entry?: HistoryEntry; part?: PagePart } }) => {
        if (command !== "chat_history" || !args?.request) throw "unavailable";
        const { action, id: wanted, entry, part } = args.request;
        if (action === "list") return { outcome: "ok", notice: "none", generation: 0, entries: load().map(({ messages, ...rest }) => ({ ...rest, messageCount: messages.length })) };
        if (action === "get") return { outcome: "chat", entry: load().find((row) => row.id === wanted) };
        if (action === "continue_info") return { outcome: "continue_info", state: continueState, folder: continueState === "no" ? null : "shop", chip: continueState === "yes" ? "~/shop" : null };
        if (action === "put" && entry) {
          const rows = load();
          const old = rows.find((row) => row.id === id);
          // This fixture continues exactly one existing chat, with no page reload or lost frames.
          if (entry.id !== id || !old || part?.whole !== true || part.promptIds.length !== entry.messages.length) return { outcome: "invalid" };
          const ids = new Set<string>();
          for (const [at, message] of entry.messages.entries()) {
            const promptId = part.promptIds[at];
            if (message.role === "user") {
              if (typeof promptId !== "string" || !/^[a-f0-9]{32}$/.test(promptId) || ids.has(promptId)) return { outcome: "invalid" };
              ids.add(promptId);
            } else if (promptId !== null) return { outcome: "invalid" };
          }
          localStorage.setItem("e2e-history-part", JSON.stringify(part));
          const messages = [...(old.messages ?? []), ...entry.messages];
          localStorage.setItem("e2e-history", JSON.stringify([...rows.filter((row) => row.id !== entry.id), { ...entry, messages }]));
          return { outcome: "saved" };
        }
        return { outcome: "invalid" };
      },
    };
  }, { continueState: state, language: lang, id: H, first: question });
}

async function openChat(page: Page) {
  await page.goto(MANAGED_ROUTE);
  const row = page.locator("[data-home-closed] [data-closed-task]").first();
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-closed-view]")).toBeVisible();
}
/** Tab until the element has the focus: it must be reachable by keyboard alone. */
async function tabTo(page: Page, selector: string) {
  const target = page.locator(selector);
  await expect(target).toBeVisible();
  for (let i = 0; i < 60; i++) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}
const clean = async (page: Page) => expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations).toEqual([]);
/** The page itself never scrolls sideways or down: the chat's own area does. */
const noOverflow = async (page: Page) => expect(await page.evaluate(() => [document.documentElement.scrollWidth - document.documentElement.clientWidth, document.documentElement.scrollHeight - document.documentElement.clientHeight])).toEqual([0, 0]);

for (const scheme of ["light", "dark"] as const) {
  for (const size of [{ width: 1280, height: 800 }, { width: 960, height: 640 }]) {
    for (const lang of ["en", "th"]) {
      const tag = `${lang}-${scheme}-${size.width}x${size.height}`;
      test.describe(`continue a chat (${tag})`, () => {
        test.use({ viewport: size, colorScheme: scheme });
        const text = catalogue(lang);

        test("the bar, one press, and the earlier messages above a ready box", async ({ page }) => {
          const bridge = await installFakeBridge(page);
          bridge.hold = true;
          await install(page, "yes", lang);
          await openChat(page);
          const button = page.locator("[data-resume-continue]");
          await expect(button).toHaveText(text["resume.button"]!);
          await expect(page.locator("[data-resume-bar]")).toContainText(text["resume.body"]!.replace("{{folder}}", "shop"));
          await expect(page.locator("[data-continue]")).toHaveCount(0);
          await clean(page);
          await noOverflow(page);
          await shot(page, `1-bar-${tag}`);
          await tabTo(page, "[data-resume-continue]");
          await page.keyboard.press("Enter");
          await page.keyboard.press("Enter");
          await expect(button).toHaveText(text["resume.starting"]!);
          await clean(page);
          await shot(page, `2-starting-${tag}`);
          const remove = page.locator("[data-closed-remove]");
          await expect(remove).toHaveAttribute("aria-disabled", "true");
          await remove.scrollIntoViewIfNeeded();
          await shot(page, `10-remove-off-${tag}`);
          bridge.release();
          const box = page.locator("textarea[id^=composer-]");
          await expect(box).toBeFocused();
          await expect(page.getByRole("tabpanel")).toContainText("The code word is teal");
          const creates = bridge.managed.filter((c) => (c as { type: string }).type === "create");
          expect(creates).toHaveLength(1);
          expect(creates[0]).toMatchObject({ continue_chat: H });
          expect(creates[0]).not.toHaveProperty("folder");
          await expect(page.getByRole("tabpanel")).not.toContainText("Downloads");
          await clean(page);
          await noOverflow(page);
          await shot(page, `3-continued-${tag}`);
          // The first thing typed goes out: the earlier messages are not taken for a message still owed a reply.
          await page.keyboard.type("What is the code word?");
          await page.keyboard.press("Enter");
          await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(1);
          const panel = page.getByRole("tabpanel");
          const unsure = page.getByText(text["chat.prompt_unknown"]!, { exact: true });
          await expect(panel.getByText(REPLY)).toBeVisible();
          await expect(panel.getByText(text["chat.reply_done"]!, { exact: true })).toBeAttached();
          await expect(unsure).toHaveCount(0);
          bridge.holdPrompt = true;
          await page.keyboard.type("A question chela did not get");
          await page.keyboard.press("Enter");
          await expect.poll(() => bridge.sent.filter((c) => c.type === "managed_prompt").length).toBe(2);
          await page.locator('[data-task-action="close"]').click();
          await expect(page.getByRole("tab")).toHaveCount(0);
          const sentIds = bridge.sent.filter((c) => c.type === "managed_prompt").map((c) => c.prompt_id);
          await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("e2e-history-part") ?? "null"))).toEqual({ whole: true, promptIds: [sentIds[0], null, sentIds[1]] });
          await page.locator("[data-home-closed] [data-closed-task]").first().click();
          await expect(page.locator("[data-closed-view]").getByText(REPLY)).toBeVisible();
          const notSent = page.getByText(text["chat.prompt_not_sent"]!, { exact: true });
          await expect(notSent).toBeVisible();
          await expect(unsure).toHaveCount(0);
          await button.click();
          await expect(box).toBeFocused();
          await expect(panel.getByText("What is the code word?", { exact: true })).toBeVisible();
          await expect(panel.getByText(REPLY)).toBeVisible();
          await expect(panel.getByText("A question chela did not get", { exact: true })).toBeVisible();
          await expect(notSent).toBeVisible();
          await expect(unsure).toHaveCount(0);
        });

        test("chela no longer remembers it: the notice and the copy box", async ({ page }) => {
          const bridge = await installFakeBridge(page);
          bridge.continueFails = "unknown";
          await install(page, "yes", lang);
          await openChat(page);
          await tabTo(page, "[data-resume-continue]");
          await page.keyboard.press("Enter");
          await expect(page.locator('[data-resume-notice="gone"]')).toContainText(text["resume.gone_title"]!);
          await expect(page.locator("[data-continue]").getByRole("textbox")).toBeFocused();
          await expect(page.locator('[data-continue] [data-chip="folder"]')).toContainText("shop");
          await expect(page.locator('[data-rail="tasks"]')).toHaveAttribute("aria-current", "page");
          await expect(page.getByRole("tab")).toHaveCount(0);
          await clean(page);
          await noOverflow(page);
          await shot(page, `4-gone-${tag}`);
        });

        test("the folder is gone: the copy box starts elsewhere and says so", async ({ page }) => {
          await installFakeBridge(page);
          await install(page, "gone", lang);
          await openChat(page);
          await expect(page.locator("[data-resume-folder-gone]")).toHaveText(text["resume.folder_gone"]!);
          await expect(page.locator('[data-continue] [data-chip="folder"]')).not.toContainText("shop");
          await clean(page);
          await noOverflow(page);
          await shot(page, `8-folder-gone-${tag}`);
        });

        test("left the page before it was refused: said where the person is", async ({ page }) => {
          const bridge = await installFakeBridge(page);
          bridge.continueFails = "in_use";
          await install(page, "yes", lang);
          await openChat(page);
          await page.evaluate(() => {
            document.querySelector<HTMLElement>("[data-resume-continue]")!.click();
            document.querySelector<HTMLElement>("[data-closed-back]")!.click();
          });
          await expect(page.getByRole("status").filter({ hasText: text["resume.not_continued"]! })).toBeVisible();
          await clean(page);
          await noOverflow(page);
          // It starts where Home's own column starts.
          const textLeft = await page.getByText(text["resume.not_continued"]!, { exact: true }).evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getBoundingClientRect().left;
          });
          const column = (await page.locator("[data-home-tasks]").boundingBox())!.x;
          expect(Math.abs(textLeft - column)).toBeLessThanOrEqual(1);
          await shot(page, `9-not-continued-${tag}`);
        });

        test("open somewhere else: try again, or start a copy", async ({ page }) => {
          const bridge = await installFakeBridge(page);
          bridge.continueFails = "in_use";
          await install(page, "yes", lang);
          await openChat(page);
          await tabTo(page, "[data-resume-continue]");
          await page.keyboard.press("Enter");
          await expect(page.locator('[data-resume-notice="in_use"]')).toContainText(text["resume.busy_title"]!);
          await expect(page.getByRole("tab")).toHaveCount(0);
          await expect(page.locator("[data-continue]")).toHaveCount(0);
          await expect(page.locator("[data-resume-retry]")).toBeFocused();
          await expect(page.locator('[data-rail="tasks"]')).toHaveAttribute("aria-current", "page");
          await clean(page);
          await noOverflow(page);
          await shot(page, `5-in-use-${tag}`);
          await tabTo(page, "[data-resume-copy]");
          await page.keyboard.press("Enter");
          await expect(page.locator("[data-continue]").getByRole("textbox")).toBeFocused();
          await clean(page);
          await noOverflow(page);
          await shot(page, `6-copy-${tag}`);
        });
      });
    }
  }
}

test("a chat with no id for chela shows today's copy box and no bar", async ({ page }) => {
  await installFakeBridge(page);
  await install(page, "no");
  await openChat(page);
  await expect(page.locator("[data-continue]").getByRole("textbox")).toBeVisible();
  await expect(page.locator("[data-resume-bar], [data-resume-notice]")).toHaveCount(0);
  await expect(page.locator("[data-closed-own-copy]")).toBeVisible();
  await clean(page);
  await shot(page, "7-no-id-en");
});
