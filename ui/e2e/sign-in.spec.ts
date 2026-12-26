import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

// #434: sign in to an AI subscription from the app. The desktop host's `ai_login` command is faked in the page (a stub `__TAURI_INTERNALS__.invoke`
// that holds a `next` until the test pushes an event), so no chela runs and nothing is opened. Every wait is on what the page shows.
// Screenshots (EN/TH, light/dark) are written when CHELA_SHOTS_DIR is set.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const MODELS = [{ id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }, { id: "agent/claude-sonnet-5", provider: "claude_code" }, { id: "grok-sub/grok-4.7", provider: "grok" }];
const CODE = "WDJB-MJHT";
const SHOTS = process.env.CHELA_SHOTS_DIR;

type Item = { type: string; [key: string]: unknown };
type LoginWindow = typeof window & {
  __TAURI_INTERNALS__?: unknown;
  __login: { calls: Record<string, unknown>[]; copied: string | null; chatgpt: string };
  __push: (event: Item, last?: boolean) => void;
};

async function installHost(page: Page, { available = true, running = false }: { available?: boolean; /** A sign-in of this service is open that the page lost the id of (a reload): start is busy until cancel_open. */ running?: boolean } = {}) {
  await page.addInitScript(([canSign, elsewhere]) => {
    const w = window as unknown as LoginWindow;
    const state = { calls: [] as Record<string, unknown>[], copied: null as string | null, chatgpt: "needs_sign_in" };
    w.__login = state;
    const items: (Item & { seq: number })[] = [];
    let done = false;
    let waiting: (() => void)[] = [];
    let nextId = 1;
    let blocked = elsewhere;
    w.__push = (event, last = false) => {
      items.push({ seq: items.length + 1, ...event });
      if (last) done = true;
      const wake = waiting;
      waiting = [];
      wake.forEach((resolve) => resolve());
    };
    // A copy needs no permission: the stub records it (the same in every browser).
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { state.copied = text; } }, configurable: true });
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: Record<string, unknown> }) => {
        const request = args?.request ?? {};
        if (command === "ai_services") {
          if (request.action === "capability") return { outcome: "capability", keys: true };
          return {
            outcome: "status", keys: true, checkable: true, live: true, problem: null, notice: null, saved: [], models: [],
            services: [{ provider: "chatgpt", state: state.chatgpt }, { provider: "grok", state: "signed_in" }, { provider: "anthropic", state: "not_set_up" }, { provider: "openai", state: "not_set_up" }, { provider: "opencode", state: "not_set_up" }],
          };
        }
        if (command !== "ai_login") throw "unavailable";
        state.calls.push(request);
        switch (request.action) {
          case "capability": await (window as unknown as { __capGate?: Promise<void> }).__capGate; return { outcome: "capability", available: canSign };
          case "start": if (blocked) return { outcome: "busy", same_service: true }; items.length = 0; done = false; return { outcome: "started", id: nextId++ };
          case "cancel_open": blocked = false; return { outcome: "cancelled" };
          case "next": {
            const after = Number(request.after);
            while (!items.some((item) => item.seq > after) && !done) await new Promise<void>((resolve) => waiting.push(resolve));
            return { outcome: "events", events: items.filter((item) => item.seq > after), done };
          }
          case "cancel": w.__push({ type: "failed", reason: "cancelled", retryable: true }, true); return { outcome: "cancelled" };
          case "open_page": return { outcome: "opened" };
          default: return { outcome: "refused" };
        }
      },
    };
  }, [available, running] as const);
}

const push = (page: Page, event: Item, last = false) => page.evaluate(([e, l]) => (window as unknown as LoginWindow).__push(e as Item, l as boolean), [event, last] as const);
const calls = (page: Page) => page.evaluate(() => (window as unknown as LoginWindow).__login.calls.map((c) => c.action));

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

const WORDS = {
  en: { settingsTab: "AI services", signIn: "Sign in ChatGPT", title: "Sign in to ChatGPT", open: "Open sign-in page", copy: "Copy code", copied: "Code copied", cancel: "Cancel", saving: "Almost done. Saving your sign-in…", success: "You’re signed in to ChatGPT.", done: "Done", failed: "It took too long, so the sign-in stopped.", again: "Try again", close: "Close", terminal: "Use Terminal instead", cardSign: "Sign in ChatGPT", cardDone: "You’re signed in to ChatGPT. Send your message again.", signedIn: "Signed in", cancelled: "Sign-in cancelled. Nothing was saved.", again2: "Sign in again ChatGPT" },
  th: { settingsTab: "บริการ AI", signIn: "เข้าสู่ระบบ ChatGPT", title: "เข้าสู่ระบบ ChatGPT", open: "เปิดหน้าเข้าสู่ระบบ", copy: "คัดลอกรหัส", copied: "คัดลอกรหัสแล้ว", cancel: "ยกเลิก", saving: "ใกล้เสร็จแล้ว กำลังบันทึกการเข้าสู่ระบบ…", success: "เข้าสู่ระบบ ChatGPT แล้ว", done: "เสร็จสิ้น", failed: "ใช้เวลานานเกินไป การเข้าสู่ระบบจึงหยุดลง", again: "ลองอีกครั้ง", close: "ปิด", terminal: "ใช้ Terminal แทน", cardSign: "เข้าสู่ระบบ ChatGPT", cardDone: "เข้าสู่ระบบ ChatGPT แล้ว ส่งข้อความของคุณอีกครั้งได้เลย", signedIn: "เข้าสู่ระบบแล้ว", cancelled: "ยกเลิกการเข้าสู่ระบบแล้ว ไม่ได้บันทึกอะไรไว้", again2: "เข้าสู่ระบบอีกครั้ง ChatGPT" },
} as const;

async function setLanguage(page: Page, lang: "en" | "th") {
  if (lang !== "th") return;
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: "Language & display" }).click();
  await page.getByText("ภาษาไทย", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "th");
}

async function shot(page: Page, name: string, lang: string, scheme: string) {
  if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/${page.context().browser()?.browserType().name() ?? "browser"}-${name}-${lang}-${scheme}.png` });
}

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`Settings › AI services: the sign-in dialog from Sign in to Done (${lang}, ${scheme}): states, Esc, Copy, axe`, async ({ page }) => {
      const w = WORDS[lang];
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await installHost(page);
      await installFakeBridge(page, { models: MODELS });
      await page.goto(MANAGED_ROUTE);
      await setLanguage(page, lang);
      await page.locator('[data-rail="settings"]').click();
      await page.getByRole("tab", { name: w.settingsTab }).click();
      await shot(page, "1-card", lang, scheme);
      // Only the signed-out row has the button; no Terminal command is on the row any more.
      await expect(page.getByRole("button", { name: w.signIn })).toHaveCount(1);
      await expect(page.getByText("chela login codex")).toHaveCount(0);
      const opener = page.getByRole("button", { name: w.signIn });
      await opener.click();
      const dialog = page.getByRole("dialog", { name: w.title });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("button", { name: w.cancel })).toBeFocused();
      await shot(page, "2-starting", lang, scheme);

      await push(page, { type: "device", code: CODE });
      await expect(dialog.getByText(CODE)).toBeVisible();
      await expect(dialog.getByRole("button", { name: w.open })).toBeFocused();
      await push(page, { type: "waiting" });
      await shot(page, "3-device", lang, scheme);
      await expectAxeClean(page, `device ${lang} ${scheme}`);
      // The page behind is inert and Tab stays inside.
      await expect(page.locator("#root")).toHaveAttribute("inert", "");
      for (let i = 0; i < 6; i++) {
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
      }
      // The browser is never opened on its own: only the button asks the host.
      expect(await calls(page)).not.toContain("open_page");
      await dialog.getByRole("button", { name: w.open }).click();
      await dialog.getByRole("button", { name: w.copy }).click();
      await expect(dialog.getByRole("button", { name: w.copied })).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as LoginWindow).__login.copied)).toBe(CODE);
      expect(await calls(page)).toContain("open_page");
      // The dialog never holds an address.
      expect(await dialog.innerHTML()).not.toMatch(/https?:/);

      await push(page, { type: "authorized" });
      await expect(dialog.getByText(w.saving).last()).toBeVisible();
      await expect(dialog.getByRole("button", { name: w.cancel })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: w.terminal })).toHaveCount(0);
      await shot(page, "4-finishing", lang, scheme);
      // After approval Esc does nothing: no cancel is sent and the dialog stays.
      await page.keyboard.press("Escape");
      await expect(dialog).toBeVisible();
      expect(await calls(page)).not.toContain("cancel");
      await expectAxeClean(page, `finishing ${lang} ${scheme}`);

      await page.evaluate(() => { (window as unknown as LoginWindow).__login.chatgpt = "signed_in"; });
      await push(page, { type: "complete" }, true);
      await expect(dialog.getByText(w.success).last()).toBeVisible();
      await expect(dialog.getByRole("button", { name: w.done })).toBeFocused();
      await shot(page, "5-success", lang, scheme);
      await expectAxeClean(page, `success ${lang} ${scheme}`);
      await dialog.getByRole("button", { name: w.done }).click();
      await expect(dialog).toHaveCount(0);
      // The row reads the status again: Signed in, and the button is now Sign in again.
      await expect(page.getByRole("listitem").filter({ has: page.getByText("ChatGPT", { exact: true }) }).first().getByText(w.signedIn)).toBeVisible();
      await expect(page.getByRole("button", { name: w.again2 })).toBeFocused();
    });

    test(`Settings › AI services: Esc cancels before approval, a failure offers Try again, Terminal shows the command (${lang}, ${scheme})`, async ({ page }) => {
      const w = WORDS[lang];
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await installHost(page);
      await installFakeBridge(page, { models: MODELS });
      await page.goto(MANAGED_ROUTE);
      await setLanguage(page, lang);
      await page.locator('[data-rail="settings"]').click();
      await page.getByRole("tab", { name: w.settingsTab }).click();
      await page.getByRole("button", { name: w.signIn }).click();
      // The dialog is named by its heading, which becomes "Couldn’t sign in" after a failure: find it by role alone.
      const dialog = page.getByRole("dialog");
      await expect.poll(async () => (await calls(page)).filter((a) => a === "start").length).toBe(1);
      await push(page, { type: "device", code: CODE });
      await expect(dialog.getByText(CODE)).toBeVisible();
      // Esc is Cancel: the host is asked, the dialog closes and the row says nothing was saved.
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      expect(await calls(page)).toContain("cancel");
      await expect(page.getByText(w.cancelled)).toBeVisible();
      await expect(page.getByRole("button", { name: w.signIn })).toBeFocused();
      await shot(page, "6-cancelled", lang, scheme);

      // A failure: the fixed reason, Nothing was saved, Try again starts a new sign-in.
      await page.getByRole("button", { name: w.signIn }).click();
      await expect.poll(async () => (await calls(page)).filter((a) => a === "start").length).toBe(2);
      await push(page, { type: "failed", reason: "timed_out", retryable: true }, true);
      await expect(dialog.getByText(w.failed).last()).toBeVisible();
      await expect(dialog.getByRole("button", { name: w.again })).toBeFocused();
      await shot(page, "7-failure", lang, scheme);
      await expectAxeClean(page, `failure ${lang} ${scheme}`);
      await dialog.getByRole("button", { name: w.again }).click();
      await expect.poll(async () => (await calls(page)).filter((a) => a === "start").length).toBe(3);
      await push(page, { type: "device", code: CODE });
      await expect(dialog.getByText(CODE)).toBeVisible();

      // Terminal instead: the login is stopped and the command is shown.
      await dialog.getByRole("button", { name: w.terminal }).click();
      await expect(dialog.getByText("chela login codex")).toBeVisible();
      await shot(page, "8-terminal", lang, scheme);
      await expectAxeClean(page, `terminal ${lang} ${scheme}`);
      await dialog.getByRole("button", { name: w.close }).click();
      await expect(dialog).toHaveCount(0);
    });

    test(`error card: Sign in opens the same dialog and the card says it is signed in after (${lang}, ${scheme})`, async ({ page }) => {
      const w = WORDS[lang];
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await installHost(page);
      const bridge = await installFakeBridge(page, { models: MODELS });
      await page.goto(MANAGED_ROUTE);
      await page.locator('[data-task-action="new"]').focus();
      await page.keyboard.press("Enter");
      await page.keyboard.type("Plan my folder");
      await page.keyboard.press("Enter");
      await expect(page.getByRole("tab", { name: /^(Task 1|งาน 1)/ })).toBeVisible();
      await expect(page.getByText(REPLY)).toBeVisible();
      await setLanguage(page, lang);
      if (lang === "th") await page.locator("[data-brand]").click();
      await page.getByRole("tab", { name: /^(Task 1|งาน 1)/ }).click();
      bridge.push({ type: "turn_started" });
      bridge.push({ type: "turn_failed", reason: "sign_in_required" });
      bridge.push({ type: "turn_ended", stop_reason: "error" });
      const card = page.locator('[data-error-card="sign_in_required"]');
      await expect(card).toBeVisible();
      const sign = card.getByRole("button", { name: w.cardSign });
      await expect(sign).toBeVisible();
      await expect(card.getByText("chela login codex")).toHaveCount(0);
      await shot(page, "9-error-card", lang, scheme);
      await expectAxeClean(page, `error card ${lang} ${scheme}`);
      await sign.click();
      const dialog = page.getByRole("dialog", { name: w.title });
      await push(page, { type: "device", code: CODE });
      await expect(dialog.getByText(CODE)).toBeVisible();
      await shot(page, "10-chat-device", lang, scheme);
      await push(page, { type: "authorized" });
      await push(page, { type: "complete" }, true);
      await expect(dialog.getByText(w.cardDone).last()).toBeVisible();
      await shot(page, "11-chat-success", lang, scheme);
      await dialog.getByRole("button", { name: w.done }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.locator('[data-error-card="signed_in"]')).toContainText(w.cardDone);
      await expect(page.locator('[data-error-card="sign_in_required"]')).toHaveCount(0);
      await shot(page, "12-chat-after", lang, scheme);
      await expectAxeClean(page, `error card after ${lang} ${scheme}`);
    });
  }
}

test("a chela without login --json (the host says no): the card and the row keep today's Terminal command, no Sign in button", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installHost(page, { available: false });
  await installFakeBridge(page, { models: MODELS });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: "AI services" }).click();
  await expect(page.getByText("chela login codex")).toBeVisible();
  await expect.poll(async () => (await calls(page)).filter((a) => a === "capability").length).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: /^Sign in (ChatGPT|Grok)/ })).toHaveCount(0);
});

test("browser mode (no desktop host): the Terminal command, no Sign in button", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installFakeBridge(page, { models: MODELS });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: "AI services" }).click();
  await expect(page.getByText("chela login codex")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Sign in (ChatGPT|Grok)/ })).toHaveCount(0);
});

// #543: polish after the in-app sign-in. The host is a stub; nothing is opened and no chela runs.
async function openCard(page: Page, opts: { available?: boolean; running?: boolean } = {}) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installHost(page, opts);
  await installFakeBridge(page, { models: MODELS });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("tab", { name: "AI services" }).click();
}

test("#543 first paint: a neutral line while the host has not answered; the Terminal steps never show before the Sign in button", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __capGate?: Promise<void>; __capOpen?: () => void };
    w.__capGate = new Promise<void>((resolve) => { w.__capOpen = resolve; });
  });
  await openCard(page);
  const row = page.locator("li").filter({ hasText: "Your ChatGPT plan" });
  await expect(row.getByText("Checking how to sign in…")).toBeVisible();
  await expect(page.getByText("chela login codex")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in ChatGPT" })).toHaveCount(0);
  await expectAxeClean(page, "checking line");
  await page.evaluate(() => (window as unknown as { __capOpen: () => void }).__capOpen());
  await expect(page.getByRole("button", { name: "Sign in ChatGPT" })).toBeVisible();
  await expect(page.getByText("Checking how to sign in…")).toHaveCount(0);
  await expect(page.getByText("chela login codex")).toHaveCount(0);
});

test("#543 a reload left a sign-in open: the dialog offers Cancel the other sign-in, which frees it and starts a fresh one", async ({ page }) => {
  await openCard(page, { running: true });
  await page.getByRole("button", { name: "Sign in ChatGPT" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Another sign-in is still open. Finish or cancel it, then try again.").first()).toBeVisible();
  expect(await calls(page)).not.toContain("cancel_open");
  await expectAxeClean(page, "busy dialog");
  await dialog.getByRole("button", { name: "Cancel the other sign-in and start again" }).click();
  await expect.poll(async () => (await calls(page)).includes("next")).toBe(true);
  await push(page, { type: "device", code: CODE });
  await expect(dialog.getByText(CODE).first()).toBeVisible();
  expect((await calls(page)).filter((a) => a === "cancel_open")).toHaveLength(1);
  await expect(dialog.getByText("Another sign-in is still open. Finish or cancel it, then try again.")).toHaveCount(0);
});

test("#543 after 'may have been saved' Close is the main, focused button; Try again is still offered", async ({ page }) => {
  await openCard(page);
  await page.getByRole("button", { name: "Sign in ChatGPT" }).click();
  const dialog = page.getByRole("dialog");
  await expect.poll(async () => (await calls(page)).includes("next")).toBe(true);
  await push(page, { type: "device", code: CODE });
  await push(page, { type: "authorized" });
  await push(page, { type: "failed", reason: "maybe_saved", retryable: true }, true);
  await expect(dialog.getByText(/couldn’t confirm that your sign-in was saved/).first()).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  await expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
  await expectAxeClean(page, "maybe saved");
});

test("#543 a final service failure does not say to try again, and its only button is Close", async ({ page }) => {
  await openCard(page);
  await page.getByRole("button", { name: "Sign in ChatGPT" }).click();
  const dialog = page.getByRole("dialog");
  await expect.poll(async () => (await calls(page)).includes("next")).toBe(true);
  await push(page, { type: "failed", reason: "service", retryable: false }, true);
  await expect(dialog.getByText("Something about the sign-in page or service looked wrong, so the sign-in was stopped. Use Terminal instead.").first()).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  await expect(dialog).not.toContainText(/try again/i);
  // #545: "Use Terminal instead" comes with the command and Copy.
  await expect(dialog.getByText("chela login codex")).toBeVisible();
  await expect(dialog.getByRole("button", { name: /copy/i })).toBeVisible();
  await expectAxeClean(page, "final service failure");
});
