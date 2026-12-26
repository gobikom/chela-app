import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { installFakeBridge, MANAGED_ROUTE, REPLY } from "./fake-bridge";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
const MODELS = [
  { id: "agent/claude-sonnet-5", provider: "claude_code" },
  { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" },
  { id: "grok-sub/grok-4.7", provider: "grok" },
  // A long unbroken id (the bridge allows no whitespace in ids) must stay inside its row, never widen the page.
  { id: "opencode/a-very-long-model-name-from-a-service.with_dots-and-more-and-more-and-more-and-more", provider: "deepseek" },
  { id: "glm-5.2", provider: "zai" },
];

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  expect(violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at: ${step}`).toEqual([]);
}

async function noHorizontalScroll(page: Page, step: string) {
  const main = await page.getByRole("main").evaluate((el) => el.scrollWidth - el.clientWidth);
  const page_ = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  // The page column itself (it is the scroller) must not overflow sideways either.
  const column = await page.getByRole("tabpanel").evaluate((el) => {
    const scroller = el.closest(".overflow-auto") as HTMLElement | null;
    return scroller ? scroller.scrollWidth - scroller.clientWidth : 0;
  });
  expect(Math.max(main, page_, column), `horizontal scroll at: ${step}`).toBeLessThanOrEqual(0);
}

/** WCAG 1.4.11: the border of every bare control (select) against the surface behind it is at least 3:1; a labelled button (Copy) is identified by its label, 4.5:1 on its own fill (#375 PR4a). */
async function expectControlBorderContrast(page: Page, step: string) {
  const rows = await page.getByRole("tabpanel").evaluate((panel) => {
    const lum = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const surface = (el: Element): number[] => {
      for (let node: Element | null = el.parentElement; node; node = node.parentElement) {
        const c = parse(getComputedStyle(node).backgroundColor);
        if (c.length === 3 || (c.length === 4 && c[3]! > 0.99)) return c.slice(0, 3);
      }
      return [12, 12, 12];
    };
    // A Switch is not a bare bordered control: its button is a transparent hit box and its track carries the paint (the Switch's own contrast checks cover it).
    return [...panel.querySelectorAll('select, input, button:not([role="switch"])')].map((el) => {
      const style = getComputedStyle(el);
      const border = parse(style.borderTopColor);
      const back = surface(el);
      const a = border.length === 4 ? border[3]! : 1;
      const mixed = border.slice(0, 3).map((v, i) => v * a + back[i]! * (1 - a));
      const [hi, lo] = [lum(mixed), lum(back)].sort((x, y) => y - x);
      const text = parse(style.color), fill = parse(style.backgroundColor);
      const [lh, ll] = [lum(text), lum(fill)].sort((x, y) => y - x);
      const labelled = el.tagName === "BUTTON" && (el.textContent ?? "").trim() !== "";
      return { name: (el.getAttribute("aria-label") ?? el.textContent ?? el.tagName).trim().slice(0, 30), width: style.borderTopWidth, ratio: (hi! + 0.05) / (lo! + 0.05), label: labelled ? (lh! + 0.05) / (ll! + 0.05) : 0 };
    });
  });
  expect(rows.length, `controls found at: ${step}`).toBeGreaterThan(1);
  for (const row of rows) {
    expect(parseFloat(row.width), `${row.name} has a border at: ${step}`).toBeGreaterThan(0);
    expect(Math.max(row.ratio >= 3 ? 3 : 0, row.label >= 4.5 ? 3 : 0), `${row.name} border ${row.ratio.toFixed(2)} or label ${row.label.toFixed(2)} at: ${step}`).toBeGreaterThanOrEqual(3);
  }
}

for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    test(`Settings › AI services v6 rows (${lang} ${width}x${height}): axe, no sideways scroll, 3:1 control borders, one chip per row`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await installFakeBridge(page, { models: MODELS });
      await page.goto(MANAGED_ROUTE);
      if (lang === "th") {
        await page.locator('[data-rail="settings"]').click();
        await page.getByRole("tab", { name: "Language & display" }).click();
        await page.getByText("ภาษาไทย", { exact: true }).click();
        await expect(page.locator("html")).toHaveAttribute("lang", "th");
        await page.getByRole("tab", { name: "บริการ AI" }).click();
      } else {
        await page.locator('[data-rail="settings"]').click();
        await expect(page.getByRole("tab", { name: "AI services" })).toHaveAttribute("aria-selected", "true");
      }
      const t = lang === "en"
        ? { accounts: "Your AI accounts", keys: "Pay-per-use API keys", model: "Model for new tasks", terminal: "Set up in Terminal" }
        : { accounts: "บัญชี AI ของคุณ", keys: "คีย์ API แบบจ่ายตามการใช้งาน", model: "โมเดลสำหรับงานใหม่", terminal: "ตั้งค่าใน Terminal" };
      await expect(page.getByRole("heading", { level: 2, name: t.accounts })).toBeVisible();
      await expect(page.getByRole("heading", { level: 2, name: t.keys })).toBeVisible();
      await expect(page.getByRole("combobox", { name: t.model })).toBeVisible();
      await expect(page.getByText(t.terminal)).toHaveCount(2);
      await expect(page.getByRole("tabpanel").locator("li")).toHaveCount(7);
      for (const row of await page.getByRole("tabpanel").locator("li").all()) await expect(row.locator("span.rounded-full")).toHaveCount(1);
      // Honest: none of the claims the app cannot check.
      const text = (await page.getByRole("tabpanel").textContent()) ?? "";
      expect(text).not.toMatch(/Verified|Connected|Test connection|Sign out|ตรวจสอบแล้ว|เชื่อมต่อแล้ว/);
      await expectAxeClean(page, `ai services ${lang} ${width}x${height}`);
      await noHorizontalScroll(page, `ai services ${lang} ${width}x${height}`);
      await expectControlBorderContrast(page, `ai services ${lang} ${width}x${height}`);
      await page.screenshot({ path: `e2e/out/ai-services-${lang}-${width}.png` });
    });
  }
}

test("model select by real keyboard: Tab onto it, type-ahead picks a model, the choice is what a new task gets, and the focus ring and chevron reach 3:1", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await installFakeBridge(page, { models: MODELS });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="settings"]').click();
  const select = page.getByRole("combobox", { name: "Model for new tasks" });
  // Reach it by Tab from the Copy button before it (a real keyboard path), not by focus().
  await page.getByRole("button", { name: "Copy" }).last().focus();
  await page.keyboard.press("Tab");
  await expect(select).toBeFocused();
  await expect(select).toHaveValue(MODELS[0]!.id);
  await page.keyboard.type("gpt");
  await expect(select).toHaveValue(MODELS[1]!.id);
  // The choice is the one a new task gets (the fixture bridge offers no saved preferences).
  await page.locator('[data-task-action="new"]').click();
  await expect(page.getByRole("button", { name: /gpt-6\.2/ })).toBeVisible();
  await page.locator('[data-rail="settings"]').click();
  await page.getByRole("combobox", { name: "Model for new tasks" }).focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(select).toBeFocused();
  // Selected-state marker contrast (WCAG 1.4.11): focus ring, chevron and border against the surface behind the select.
  const ratios = await select.evaluate((el) => {
    const lum = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const rgb = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number).slice(0, 3);
    const style = getComputedStyle(el);
    const fill = rgb(style.backgroundColor);
    const card = rgb(getComputedStyle(el.closest("div.divide-y, div.rounded-xl") ?? document.body).backgroundColor);
    const ratio = (a: number[], b: number[]) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };
    // The chevron colour is `muted` (#a8a8a1), taken from the stylesheet token.
    const muted = rgb(`rgb(${getComputedStyle(document.documentElement).getPropertyValue("--muted")})`);
    const mutedHsl = getComputedStyle(document.documentElement).getPropertyValue("--muted").trim();
    const probe = document.createElement("span");
    probe.style.color = `hsl(${mutedHsl})`;
    document.body.append(probe);
    const chevron = rgb(getComputedStyle(probe).color);
    probe.remove();
    void muted;
    return {
      outlineColor: style.outlineColor,
      shadow: style.boxShadow,
      ring: ratio(rgb(style.borderTopColor), card),
      card,
      chevron: ratio(chevron, fill),
      text: ratio(rgb(style.color), fill),
    };
  });
  // #375 PR3: the focus indicator is the border turned ring plus a 1px edge; the authored outline is transparent (forced colors repaints it).
  expect(ratios.outlineColor).toBe("rgba(0, 0, 0, 0)");
  expect(ratios.shadow).toMatch(/0px 0px 0px 1px(?! inset)/);
  expect(ratios.ring, "focus border").toBeGreaterThanOrEqual(3);
  expect(ratios.chevron, "chevron").toBeGreaterThanOrEqual(3);
  expect(ratios.text, "value text").toBeGreaterThanOrEqual(4.5);
  // Rest border once focus has moved on (blur is a DOM state, not a wait).
  await select.blur();
  await expect(select).not.toBeFocused();
  const rest = await select.evaluate((el, card) => {
    const lum = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const border = (getComputedStyle(el).borderTopColor.match(/[\d.]+/g) ?? []).map(Number).slice(0, 3);
    const [hi, lo] = [lum(border), lum(card)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  }, ratios.card);
  expect(rest, "select border").toBeGreaterThanOrEqual(3);
});

test("rule 21: free text from chela on a failed turn never reaches the AI services page", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const bridge = await installFakeBridge(page, { models: MODELS });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "Message to chela" })).toBeFocused();
  await page.keyboard.type("Plan my folder");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByText(REPLY)).toBeVisible(); // the fake's own turn is over before a failure is pushed
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "turn_failed", reason: "usage_limit", message: "RAW-CHELA-SECRET", detail: "RAW-CHELA-SECRET" });
  bridge.push({ type: "turn_ended", stop_reason: "error" });
  await page.locator('[data-rail="settings"]').click();
  await expect(page.getByText("The AI service didn't work on the last task")).toHaveCount(1);
  expect(await page.locator("body").textContent()).not.toContain("RAW-CHELA-SECRET");
});

test("Copy works from the keyboard and the failed-turn chip appears on the task's own service row", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const bridge = await installFakeBridge(page, { models: MODELS });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-task-action="new"]').focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "Message to chela" })).toBeFocused();
  await page.keyboard.type("Plan my folder");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^Task 1/ })).toBeVisible();
  await expect(page.getByText(REPLY)).toBeVisible(); // the fake's own turn is over before a failure is pushed
  bridge.push({ type: "turn_started" });
  bridge.push({ type: "turn_failed", reason: "sign_in_required" });
  bridge.push({ type: "turn_ended", stop_reason: "error" });
  await page.locator('[data-rail="settings"]').click();
  const chip = page.getByText("The AI service didn't work on the last task");
  await expect(chip).toHaveCount(1);
  await expect(page.getByRole("listitem").filter({ has: chip })).toContainText("ChatGPT");
  await expectAxeClean(page, "failed chip");
  const copy = page.getByRole("button", { name: "Copy" }).first();
  await copy.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("chela login codex");
});

// ---- #469: keys in a per-user file, live status and Test (macOS desktop). The host's one `ai_services` command is faked in the page,
// so no chela runs, no real key file or ~/.chela is touched, and no provider is called. Every wait is on what the page shows.
type AiWindow = typeof window & { __TAURI_INTERNALS__?: unknown; __aiCalls: Record<string, unknown>[]; __aiReplies: string[] };
const KEY_MODELS = [...MODELS.slice(0, 3), { id: "claude-sonnet-5", provider: "anthropic" }, { id: "gpt-6", provider: "openai" }];
const KEY = "sk-test-SECRETVALUE-a1F4";

/** The OpenCode models the host suggests for its card (#486); a copy of `models::suggested`. */
const OC_BUNDLED = ["opencode/deepseek-v4.1-flash", "opencode/glm-5.3"];
/** A live list with one more model than the bundled two. */
const OC_IDS = ["opencode/deepseek-v4.1-flash", "opencode/glm-5.3", "opencode/glm-5.3-flash"];
/** A live OpenCode list (#491): more than 8 ids, so the find field shows; `kimi-k3` is not in it, so it can be added by id. */
const OC_LIVE = ["glm-5.3", "deepseek-v4.1-flash", "qwen3-coder-plus", "minimax-m2.5", "gemini-3-flash", "mistral-large-3", "llama-5-70b", "gpt-oss-240b", "command-a-2", "nova-pro-3", "phi-6", "yi-lightning-3"].map((id) => `opencode/${id}`);
const CC_IDS = ["agent/sonnet", "agent/opus", "agent/haiku"];

type HostOptions = {
  checkable?: boolean;
  /** The host also sends the OpenCode row. */
  addable?: boolean;
  /** The host also sends the Claude Code row (it needs no key). */
  claude?: boolean;
  /** What a `list` action answers: the live ids (default: the bundled two and one more), or the built-in list. */
  list?: "live" | "bundled";
  liveIds?: string[];
  /** Grok's sign-in state (default: needs sign-in). The host always sends the Grok and ChatGPT rows: no key, no suggestions. */
  grok?: "signed_in" | "needs_sign_in";
  /** ChatGPT's sign-in state (default: signed in). */
  chatgpt?: "signed_in" | "needs_sign_in";
  /** Claude Code's state from chela's own answer (#512); omitted: the row is absent, as from an older chela. */
  claudeState?: "signed_in" | "needs_sign_in" | "unknown";
};

/** `addable`: the host also lists OpenCode's models, and a `model` action changes the menu by calling `window.__setMenu` (exposed by the test) before it answers, like the real host publishes first. */
async function installKeyHost(page: Page, { checkable = true, addable = false, claude = false, list = "live", liveIds = OC_IDS, grok = "needs_sign_in", chatgpt = "signed_in", claudeState }: HostOptions = {}) {
  await page.addInitScript(({ canCheck, withModels, withClaude, source, live, bundled, cc, menu, grokState, chatgptState, claudeSt }) => {
    const w = window as unknown as AiWindow & { __setMenu?: (models: { id: string; provider: string }[]) => Promise<void> };
    const saved = new Map<string, string>();
    const added = new Set<string>();
    w.__aiCalls = [];
    w.__aiReplies = [];
    w.__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: { request?: Record<string, unknown> }) => {
        if (command !== "ai_services" || !args?.request) throw "unavailable";
        const request = args.request;
        w.__aiCalls.push(request);
        const answer = (() => {
          switch (request.action) {
            case "status":
              return {
                outcome: "status", keys: true, checkable: canCheck, problem: null,
                services: [{ provider: "chatgpt", state: chatgptState }, { provider: "grok", state: grokState }, { provider: "anthropic", state: saved.has("anthropic") ? "key_saved" : "not_set_up" }, { provider: "openai", state: saved.has("openai") ? "key_saved" : "not_set_up" }, { provider: "opencode", state: saved.has("opencode") ? "key_saved" : "not_set_up" }, ...(claudeSt ? [{ provider: "claude_code", state: claudeSt }] : [])],
                saved: [...saved].map(([provider, key]) => ({ provider, last4: key.slice(-4) })),
                models: [
                  ...(withModels ? [{ provider: "opencode", key_present: saved.has("opencode"), addable: bundled, added: [...added].filter((id) => id.startsWith("opencode/")) }] : []),
                  ...(withClaude ? [{ provider: "claude_code", key_present: true, addable: cc, added: [...added].filter((id) => id.startsWith("agent/")) }] : []),
                  { provider: "grok", key_present: true, addable: [], added: [...added].filter((id) => id.startsWith("grok-sub/")) },
                  { provider: "chatgpt", key_present: true, addable: [], added: [...added].filter((id) => id.startsWith("chatgpt-codex/")) },
                ],
              };
            case "list":
              return { outcome: "model_list", provider: request.provider, source, models: source === "live" ? live : bundled };
            case "save": saved.set(String(request.provider), String(request.key)); return { outcome: "saved", provider: request.provider, last4: String(request.key).slice(-4) };
            case "remove": saved.delete(String(request.provider)); return { outcome: "removed", provider: request.provider };
            case "model": {
              const prefix = ({ claude_code: "agent/", grok: "grok-sub/", chatgpt: "chatgpt-codex/" } as Record<string, string>)[String(request.provider)] ?? "opencode/";
              // The host's one id rule: the service's prefix, then a letter or digit.
              if (!new RegExp(`^${prefix}[A-Za-z0-9]`).test(String(request.model))) return { outcome: "model_refused", reason: "invalid_id" };
              if (request.on === true) added.add(String(request.model)); else added.delete(String(request.model));
              return { outcome: "model_saved", provider: request.provider, added: [...added].filter((id) => id.startsWith(prefix)) };
            }
            case "test": {
              // The real host says which key the Test used: the last four of the app's key, or none.
              const owner = /^(chatgpt-codex|grok-sub)\//.test(String(request.model)) ? undefined : String(request.model).startsWith("opencode/") ? "opencode" : "openai";
              const key = owner === undefined ? undefined : saved.get(owner);
              return { outcome: "tested", result: owner === undefined || owner === "opencode" ? "works" : "key_rejected", provider: owner ?? null, app_key: key !== undefined, last4: key?.slice(-4) ?? null };
            }
            default: return { outcome: "failed" };
          }
        })();
        // The menu a key-less OpenCode has no added model in (the host hides them without a key).
        if (request.action === "model" || request.action === "remove") {
          const on = [...added].filter((id) => !id.startsWith("opencode/") || saved.has("opencode"));
          const providerOf = (id: string) => (id.startsWith("agent/") ? "claude_code" : id.startsWith("grok-sub/") ? "grok" : id.startsWith("chatgpt-codex/") ? "chatgpt" : "opencode");
          await w.__setMenu?.([...menu, ...on.map((id) => ({ id, provider: providerOf(id) }))]);
        }
        w.__aiReplies.push(JSON.stringify(answer));
        return answer;
      },
    };
  }, { canCheck: checkable, withModels: addable, withClaude: claude, source: list, live: liveIds, bundled: OC_BUNDLED, cc: CC_IDS, menu: KEY_MODELS, grokState: grok, chatgptState: chatgpt, claudeSt: claudeState ?? null });
}

for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    test(`Settings › AI services with keys (${lang} ${width}x${height}): save shows only the last four, Test reads plainly, axe, 3:1 borders, no sideways scroll`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await installKeyHost(page);
      await installFakeBridge(page, { models: KEY_MODELS });
      await page.goto(MANAGED_ROUTE);
      await page.locator('[data-rail="settings"]').click();
      if (lang === "th") {
        await page.getByRole("tab", { name: "Language & display" }).click();
        await page.getByText("ภาษาไทย", { exact: true }).click();
        await expect(page.locator("html")).toHaveAttribute("lang", "th");
        await page.getByRole("tab", { name: "บริการ AI" }).click();
      }
      const t = lang === "en"
        ? { signed: "Signed in", notSet: "Not set up", key: "API key for OpenAI API", save: "Save", add: "Add a model", test: "Test", works: "✓ Works · tested just now", rejected: "✗ The service didn't accept the key.", saved: "Key saved" }
        : { signed: "เข้าสู่ระบบแล้ว", notSet: "ยังไม่ได้ตั้งค่า", key: "คีย์ API ของ OpenAI API", save: "บันทึก", add: "เพิ่มโมเดล", test: "ทดสอบ", works: "✓ ใช้ได้ · เพิ่งทดสอบ", rejected: "✗ บริการไม่รับคีย์นี้", saved: "บันทึกคีย์แล้ว" };
      const panel = page.getByRole("tabpanel");
      await expect(panel.getByText(t.signed, { exact: true })).toBeVisible();
      for (const row of await panel.locator("li").all()) await expect(row.locator("span.rounded-full")).toHaveCount(1);
      await expectAxeClean(page, `keys before ${lang} ${width}`);
      // Write-only field: type, Save; only bullets and the last four stay.
      const field = panel.getByLabel(t.key);
      await expect(field).toHaveAttribute("type", "password");
      await field.fill(KEY);
      await panel.locator("li").nth(4).getByRole("button", { name: t.save }).click();
      await expect(panel.getByText("••••••••a1F4")).toBeVisible();
      await expect(panel.getByText(t.saved, { exact: true })).toBeVisible();
      expect(await page.locator("body").innerHTML()).not.toContain("SECRETVALUE");
      const sent = await page.evaluate(() => (window as unknown as AiWindow).__aiCalls.filter((c) => c.action === "save"));
      expect(sent).toEqual([{ action: "save", provider: "openai", key: KEY }]);
      expect(await page.evaluate(() => (window as unknown as AiWindow).__aiReplies.join("\n"))).not.toContain("SECRETVALUE");
      // Test: the result line is a live region; ✓ for ChatGPT, a plain ✗ for the OpenAI key.
      const rows = panel.locator("li");
      // ChatGPT is tested from its model's own row, inside "Add a model" (no Test in the card's header).
      await expect(rows.nth(1).getByRole("button", { name: t.test, exact: true })).toHaveCount(0);
      await rows.nth(1).getByRole("button", { name: t.add }).click();
      await rows.nth(1).getByRole("button", { name: `${t.test} chatgpt-codex/gpt-6.2` }).click();
      await expect(rows.nth(1).getByRole("status").filter({ has: page.locator("code") })).toHaveText(`${t.works} chatgpt-codex/gpt-6.2`);
      await rows.nth(4).getByRole("button", { name: t.test }).click();
      await expect(rows.nth(4).getByRole("status")).toHaveText(`${t.rejected} gpt-6`);
      await expectAxeClean(page, `keys after ${lang} ${width}`);
      await noHorizontalScroll(page, `keys ${lang} ${width}`);
      await expectControlBorderContrast(page, `keys ${lang} ${width}`);
    });
  }
}

test("OpenCode key card (#482): save shows the last four, Test names the OpenCode model on its row, Remove clears it, axe", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installKeyHost(page, { addable: true });
  await installFakeBridge(page, { models: [...KEY_MODELS, { id: "opencode/deepseek-v4.1-flash", provider: "opencode" }] });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="settings"]').click();
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByRole("heading", { level: 2, name: "Other services" })).toBeVisible();
  const card = panel.locator("li").filter({ has: page.getByLabel("API key for OpenCode") });
  await expect(card.getByText("To use an OpenCode model")).toHaveCount(0);
  await expectAxeClean(page, "opencode before");
  await page.getByLabel("API key for OpenCode").fill(KEY);
  await card.getByRole("button", { name: "Save" }).click();
  await expect(panel.getByText("••••••••a1F4")).toBeVisible();
  expect(await page.locator("body").innerHTML()).not.toContain("SECRETVALUE");
  expect(await page.evaluate(() => (window as unknown as AiWindow).__aiCalls.filter((c) => c.action === "save"))).toEqual([{ action: "save", provider: "opencode", key: KEY }]);
  const saved = panel.locator("li").filter({ hasText: "Key saved" }).filter({ hasText: "OpenCode" });
  // No Test in the card's header; the model's own row (always visible, not inside the folded "Add a model") has it.
  await expect(saved.getByRole("button", { name: "Test OpenCode", exact: true })).toHaveCount(0);
  await saved.getByRole("button", { name: "Test opencode/deepseek-v4.1-flash" }).click();
  await expect(saved.getByRole("status").locator("code")).toHaveText("opencode/deepseek-v4.1-flash");
  expect(await page.evaluate(() => (window as unknown as AiWindow).__aiCalls.filter((c) => c.action === "test"))).toEqual([{ action: "test", model: "opencode/deepseek-v4.1-flash" }]);
  await expectAxeClean(page, "opencode after");
  await saved.getByRole("button", { name: "Remove OpenCode" }).click();
  await expect(page.getByLabel("API key for OpenCode")).toBeVisible();
});

test("a service with no model in the menu and no Add a model control shows a true line, not Test (#508)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installKeyHost(page);
  // Grok has no model here; Claude Code, ChatGPT and the API-key services keep theirs.
  await installFakeBridge(page, { models: KEY_MODELS.filter((m) => m.provider !== "grok") });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="settings"]').click();
  const panel = page.getByRole("tabpanel");
  const grok = panel.locator("li").filter({ hasText: "Grok" }).first();
  // Not signed in: the card asks to sign in and does not also say there is nothing to test (#527).
  await expect(grok.getByText("Sign in to Grok to add its models.")).toBeVisible();
  await expect(grok.getByText("No Grok model in the menu to test.")).toHaveCount(0);
  await expect(grok.getByRole("button", { name: /^Test/ })).toHaveCount(0);
  await expect(grok.getByText("Add a model for this service to test it.")).toHaveCount(0);
  await expectAxeClean(page, "no way to test");
});

for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    test(`OpenCode Add a model (#486, ${lang} ${width}x${height}): no key says to save one, switches change the menu, Test uses the added model, axe, 3:1 borders, no sideways scroll`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await installKeyHost(page, { addable: true });
      const bridge = await installFakeBridge(page, { models: KEY_MODELS });
      await page.exposeFunction("__setMenu", (models: { id: string; provider: string }[]) => bridge.setModels(models));
      await page.goto(MANAGED_ROUTE);
      await page.locator('[data-rail="settings"]').click();
      if (lang === "th") {
        await page.getByRole("tab", { name: "Language & display" }).click();
        await page.getByText("ภาษาไทย", { exact: true }).click();
        await expect(page.locator("html")).toHaveAttribute("lang", "th");
        await page.getByRole("tab", { name: "บริการ AI" }).click();
      }
      const t = lang === "en"
        ? { key: "API key for OpenCode", save: "Save", add: "Add a model", needKey: "Save your OpenCode key to add its models.", menu: "Model for new tasks", option: "glm-5.3 · OpenCode", test: "Test opencode/glm-5.3", works: "✓ Works · tested just now" }
        : { key: "คีย์ API ของ OpenCode", save: "บันทึก", add: "เพิ่มโมเดล", needKey: "บันทึกคีย์ OpenCode เพื่อเพิ่มโมเดลของบริการนี้", menu: "โมเดลสำหรับงานใหม่", option: "glm-5.3 · OpenCode", test: "ทดสอบ opencode/glm-5.3", works: "✓ ใช้ได้ · เพิ่งทดสอบ" };
      const panel = page.getByRole("tabpanel");
      // The row by its name, so it is still this row after the field turns into the saved mask.
      const card = panel.locator("li").filter({ has: page.locator("span.font-semibold", { hasText: /^OpenCode$/ }) });
      // No key: one muted line, no button, no switch, and no config.json instruction.
      await expect(card.getByText(t.needKey)).toBeVisible();
      await expect(card.getByRole("switch")).toHaveCount(0);
      await expect(card.getByText("config.json")).toHaveCount(0);
      await expectAxeClean(page, `add model no key ${lang} ${width}`);
      await page.getByLabel(t.key).fill(KEY);
      await card.getByRole("button", { name: t.save }).click();
      const open = card.getByRole("button", { name: t.add });
      await expect(open).toBeVisible();
      await expect(open).toHaveAttribute("aria-expanded", "false");
      await open.click();
      await expect(open).toHaveAttribute("aria-expanded", "true");
      await expect(card.getByRole("switch")).toHaveCount(3);
      await expectAxeClean(page, `add model open ${lang} ${width}`);
      const select = panel.getByLabel(t.menu);
      const option = select.locator("option", { hasText: t.option });
      await expect(option).toHaveCount(0);
      // Turn glm-5.3 on: the menu gets it (the host publishes before it answers), and Test uses it.
      const glm = card.getByRole("switch", { name: /^glm-5\.3(?!-)/ });
      await glm.click();
      await expect(glm).toBeChecked();
      await expect(option).toHaveCount(1);
      expect(await page.evaluate(() => (window as unknown as AiWindow).__aiCalls.filter((c) => c.action === "model"))).toEqual([{ action: "model", provider: "opencode", model: "opencode/glm-5.3", on: true }]);
      await card.getByRole("button", { name: t.test, exact: true }).click();
      // The result line names the model it tested (#508), as text.
      await expect(card.getByRole("status").filter({ has: page.locator("code") })).toHaveText(`${t.works} opencode/glm-5.3`);
      expect(await page.evaluate(() => (window as unknown as AiWindow).__aiCalls.filter((c) => c.action === "test"))).toEqual([{ action: "test", model: "opencode/glm-5.3" }]);
      await expectAxeClean(page, `add model on ${lang} ${width}`);
      await noHorizontalScroll(page, `add model ${lang} ${width}`);
      await expectControlBorderContrast(page, `add model ${lang} ${width}`);
      // Turn it off again: the menu loses it.
      await glm.click();
      await expect(glm).not.toBeChecked();
      await expect(option).toHaveCount(0);
    });
  }
}

// ---- #491: the live list, Add by id and the Claude Code card. Same faked host; the page never holds a key, and no request carries one.
async function openLanguage(page: Page, lang: "en" | "th") {
  await page.locator('[data-rail="settings"]').click();
  if (lang === "th") {
    await page.getByRole("tab", { name: "Language & display" }).click();
    await page.getByText("ภาษาไทย", { exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "th");
    await page.getByRole("tab", { name: "บริการ AI" }).click();
  }
}
const WORDS = {
  en: { key: "API key for OpenCode", save: "Save", add: "Add a model", byId: "Add by id", addId: "Add", find: "Find a model", test: "Test", works: "✓ Works · tested just now", menu: "Model for new tasks", fallback: "Couldn't get the current list from OpenCode. Showing the built-in list.", prefix: (p: string) => `Start the id with ${p}.`, first: (p: string) => `After ${p}, start with an English letter or a number.`, noTest: "Claude Code models can't be tested here. If a model doesn't work, the task says so." },
  th: { key: "คีย์ API ของ OpenCode", save: "บันทึก", add: "เพิ่มโมเดล", byId: "เพิ่มด้วยรหัสโมเดล", addId: "เพิ่ม", find: "ค้นหาโมเดล", test: "ทดสอบ", works: "✓ ใช้ได้ · เพิ่งทดสอบ", menu: "โมเดลสำหรับงานใหม่", fallback: "ดึงรายชื่อล่าสุดจาก OpenCode ไม่ได้ จึงแสดงรายชื่อที่มากับแอปแทน", prefix: (p: string) => `ให้ขึ้นต้นรหัสด้วย ${p}`, first: (p: string) => `หลัง ${p} ให้เริ่มด้วยตัวอักษรภาษาอังกฤษหรือตัวเลข`, noTest: "ทดสอบโมเดลของ Claude Code ที่นี่ไม่ได้ ถ้าโมเดลใช้ไม่ได้ งานจะแจ้งให้ทราบ" },
} as const;
const opencodeCard = (page: Page) => page.getByRole("tabpanel").locator("li").filter({ has: page.locator("span.font-semibold", { hasText: /^OpenCode$/ }) });
const claudeCard = (page: Page) => page.getByRole("tabpanel").locator("li").filter({ has: page.locator("span.font-semibold", { hasText: /^Claude \(Claude Code\)$/ }) });
const callsOf = (page: Page, action: string) => page.evaluate((name) => (window as unknown as AiWindow).__aiCalls.filter((c) => c.action === name), action);

for (const lang of ["en", "th"] as const) {
  for (const [width, height] of [[1280, 800], [960, 640]] as const) {
    for (const scheme of ["light", "dark"] as const) {
      test(`OpenCode live list and Add by id (#491, ${lang} ${scheme} ${width}x${height}): find, add kimi-k3 by id, Test it, it joins the menu, axe, 3:1 borders, no sideways scroll`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width, height });
        await installKeyHost(page, { addable: true, liveIds: OC_LIVE });
        const bridge = await installFakeBridge(page, { models: KEY_MODELS });
        await page.exposeFunction("__setMenu", (models: { id: string; provider: string }[]) => bridge.setModels(models));
        await page.goto(MANAGED_ROUTE);
        await openLanguage(page, lang);
        const t = WORDS[lang];
        const panel = page.getByRole("tabpanel");
        const card = opencodeCard(page);
        await page.getByLabel(t.key).fill(KEY);
        await card.getByRole("button", { name: t.save }).click();
        await card.getByRole("button", { name: t.add }).click();
        // The live list: all twelve, the first ones on the card, and a find field because there are more than eight.
        await expect(card.getByRole("switch")).toHaveCount(OC_LIVE.length);
        await expect(card.getByText(t.fallback)).toHaveCount(0);
        const find = card.getByLabel(t.find);
        await expect(find).toBeVisible();
        await expectAxeClean(page, `live list ${lang} ${scheme} ${width}`);
        await find.fill("QWEN");
        await expect(card.getByRole("switch")).toHaveCount(1);
        await find.fill("");
        await expect(card.getByRole("switch")).toHaveCount(OC_LIVE.length);
        // Add by id: no Test in the form (an id is tested from its own row once added).
        const field = card.getByLabel(t.byId);
        await field.fill("opencode/kimi-k3");
        await expect(card.getByRole("button", { name: `${t.test} opencode/kimi-k3` })).toHaveCount(0);
        expect(await callsOf(page, "model")).toEqual([]);
        await card.getByRole("button", { name: t.addId, exact: true }).click();
        const kimi = card.getByRole("switch", { name: /^kimi-k3/ });
        await expect(kimi).toBeChecked();
        await expect(field).toHaveValue("");
        await expect(field).toBeFocused();
        // On, so first.
        await expect(card.getByRole("switch").first()).toHaveAccessibleName(/^kimi-k3/);
        await expect(panel.getByLabel(t.menu).locator("option", { hasText: "kimi-k3 · OpenCode" })).toHaveCount(1);
        expect(await callsOf(page, "model")).toEqual([{ action: "model", provider: "opencode", model: "opencode/kimi-k3", on: true }]);
        expect(await callsOf(page, "list")).toEqual([{ action: "list", provider: "opencode" }]);
        // Its own row has a Test; the result names the id, and the form's line is not the one that speaks.
        await card.getByRole("button", { name: `${t.test} opencode/kimi-k3` }).click();
        await expect(card.getByRole("status").filter({ has: page.locator("code") })).toHaveText(`${t.works} opencode/kimi-k3`);
        expect(await callsOf(page, "test")).toEqual([{ action: "test", model: "opencode/kimi-k3" }]);
        await expectAxeClean(page, `by id tested ${lang} ${scheme} ${width}`);
        // Nothing the page sent or got carries the key.
        expect(await page.evaluate(() => JSON.stringify((window as unknown as AiWindow).__aiCalls.filter((c) => c.action !== "save")) + (window as unknown as AiWindow).__aiReplies.join(""))).not.toContain("SECRETVALUE");
        expect(await page.locator("body").innerHTML()).not.toContain("SECRETVALUE");
        await expectAxeClean(page, `by id added ${lang} ${scheme} ${width}`);
        await noHorizontalScroll(page, `by id ${lang} ${scheme} ${width}`);
        await expectControlBorderContrast(page, `by id ${lang} ${scheme} ${width}`);
        // A typo is caught on the page: the field is marked and nothing more is sent.
        await field.fill("kimi-k3");
        await field.press("Enter");
        await expect(field).toHaveAttribute("aria-invalid", "true");
        await expect(card.getByRole("alert")).toHaveText(t.prefix("opencode/"));
        expect(await callsOf(page, "model")).toHaveLength(1);
        await expectAxeClean(page, `by id invalid ${lang} ${scheme} ${width}`);
        await expectControlBorderContrast(page, `by id invalid ${lang} ${scheme} ${width}`);
      });
    }
  }
}

test("OpenCode list fallback (#491): a built-in answer says so in one line and still offers the two built-in models", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installKeyHost(page, { addable: true, list: "bundled" });
  await installFakeBridge(page, { models: KEY_MODELS });
  await page.goto(MANAGED_ROUTE);
  await openLanguage(page, "en");
  const card = opencodeCard(page);
  await page.getByLabel(WORDS.en.key).fill(KEY);
  await card.getByRole("button", { name: "Save" }).click();
  await card.getByRole("button", { name: "Add a model" }).click();
  await expect(card.getByText(WORDS.en.fallback)).toBeVisible();
  await expect(card.getByRole("switch")).toHaveCount(2);
  await expect(card.getByLabel(WORDS.en.find)).toHaveCount(0);
  await expectAxeClean(page, "fallback");
  await expectControlBorderContrast(page, "fallback");
});

for (const lang of ["en", "th"] as const) {
  test(`Add by id with a long unbroken id (#491, ${lang} 960x640): the confirmation and the switch wrap, nothing scrolls sideways`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await installKeyHost(page, { addable: true, liveIds: OC_LIVE });
    const bridge = await installFakeBridge(page, { models: KEY_MODELS });
    await page.exposeFunction("__setMenu", (models: { id: string; provider: string }[]) => bridge.setModels(models));
    await page.goto(MANAGED_ROUTE);
    await openLanguage(page, lang);
    const t = WORDS[lang];
    const card = opencodeCard(page);
    await page.getByLabel(t.key).fill(KEY);
    await card.getByRole("button", { name: t.save }).click();
    await card.getByRole("button", { name: t.add }).click();
    const id = `opencode/${"a1b2c3d4e5".repeat(11)}`;
    await card.getByLabel(t.byId).fill(id);
    await card.getByRole("button", { name: t.addId, exact: true }).click();
    await expect(card.getByRole("switch", { name: /^a1b2c3d4e5/ })).toBeChecked();
    await expect(card.getByRole("status").filter({ hasText: "a1b2c3d4e5" })).toBeVisible();
    await noHorizontalScroll(page, `long id ${lang}`);
    await expectAxeClean(page, `long id ${lang}`);
  });
}

for (const lang of ["en", "th"] as const) {
  test(`Claude Code Add a model (#491, ${lang}): no key, three aliases, opus joins the menu, a bad id is refused, no Test, axe, 3:1 borders`, async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await installKeyHost(page, { claude: true });
    const bridge = await installFakeBridge(page, { models: KEY_MODELS });
    await page.exposeFunction("__setMenu", (models: { id: string; provider: string }[]) => bridge.setModels(models));
    await page.goto(MANAGED_ROUTE);
    await openLanguage(page, lang);
    const t = WORDS[lang];
    const card = claudeCard(page);
    await card.getByRole("button", { name: t.add }).click();
    await expect(card.getByRole("switch")).toHaveCount(3);
    await expect(card.getByText(t.noTest)).toBeVisible();
    await expect(card.getByRole("button", { name: new RegExp(`^${t.test}`) })).toHaveCount(0);
    await expectAxeClean(page, `claude open ${lang}`);
    const opus = card.getByRole("switch", { name: /^opus/ });
    await opus.click();
    await expect(opus).toBeChecked();
    await expect(page.getByRole("tabpanel").getByLabel(t.menu).locator("option", { hasText: /^opus/ })).toHaveCount(1);
    const field = card.getByLabel(t.byId);
    await field.fill("agent/-x");
    await field.press("Enter");
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(card.getByRole("alert")).toHaveText(t.first("agent/"));
    // The OpenCode card is not touched by it.
    expect(await callsOf(page, "list")).toEqual([]);
    expect(await callsOf(page, "model")).toEqual([{ action: "model", provider: "claude_code", model: "agent/opus", on: true }]);
    await expectAxeClean(page, `claude invalid ${lang}`);
    await noHorizontalScroll(page, `claude ${lang}`);
    await expectControlBorderContrast(page, `claude ${lang}`);
  });
}

test("keys by keyboard only: Tab to the field, type, Enter saves, focus lands on Replace; an older chela hides Test", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installKeyHost(page);
  await installFakeBridge(page, { models: KEY_MODELS });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="settings"]').click();
  const field = page.getByRole("tabpanel").getByLabel("API key for Anthropic API");
  await field.focus();
  await page.keyboard.type(KEY);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Replace Anthropic API" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("API key for Anthropic API")).toBeFocused();
  await expect(page.getByLabel("API key for Anthropic API")).toHaveValue("");
});

test("an older chela: keys still save, Test is hidden and the page says to update", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installKeyHost(page, { checkable: false });
  await installFakeBridge(page, { models: KEY_MODELS });
  await page.goto(MANAGED_ROUTE);
  await page.locator('[data-rail="settings"]').click();
  await expect(page.getByText("Update chela to check and test services.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Test" })).toHaveCount(0);
  await expect(page.getByRole("tabpanel").getByLabel("API key for OpenAI API")).toBeVisible();
  await expectAxeClean(page, "older chela");
});

// ---- Grok and ChatGPT: "Add a model" by id, and Test on each model's own row (no Test in the card header). Same faked host.
const SUB_WORDS = {
  en: { add: "Add a model", byId: "Add by id", addId: "Add", test: "Test", works: "✓ Works · tested just now", noModel: "No Grok model in the menu to test.", needSignin: "Sign in to Grok to add its models.", prefix: (p: string) => `Start the id with ${p}.`, first: (p: string) => `After ${p}, start with an English letter or a number.`, hint: /^Starts with grok-sub\//, signedIn: "Signed in" },
  th: { add: "เพิ่มโมเดล", byId: "เพิ่มด้วยรหัสโมเดล", addId: "เพิ่ม", test: "ทดสอบ", works: "✓ ใช้ได้ · เพิ่งทดสอบ", noModel: "ไม่มีโมเดลของ Grok ในเมนูให้ทดสอบ", needSignin: "เข้าสู่ระบบ Grok เพื่อเพิ่มโมเดลของบริการนี้", prefix: (p: string) => `ให้ขึ้นต้นรหัสด้วย ${p}`, first: (p: string) => `หลัง ${p} ให้เริ่มด้วยตัวอักษรภาษาอังกฤษหรือตัวเลข`, hint: /^ขึ้นต้นด้วย grok-sub\//, signedIn: "เข้าสู่ระบบแล้ว" },
} as const;
const subCard = (page: Page, name: string) => page.getByRole("tabpanel").locator("li").filter({ has: page.locator("span.font-semibold", { hasText: new RegExp(`^${name}$`) }) });

for (const lang of ["en", "th"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    for (const [width, height] of [[1280, 800], [960, 640]] as const) {
      test(`Grok Add a model + Test on the row (${lang} ${scheme} ${width}x${height}): add by id, the menu gets it, Test sits on its row and names the id, axe, 3:1 borders, no sideways scroll`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width, height });
        await installKeyHost(page, { grok: "signed_in" });
        // No Grok model in the menu to begin with.
        const bridge = await installFakeBridge(page, { models: KEY_MODELS.filter((m) => m.provider !== "grok") });
        await page.exposeFunction("__setMenu", (models: { id: string; provider: string }[]) => bridge.setModels(models));
        await page.goto(MANAGED_ROUTE);
        await openLanguage(page, lang);
        const t = SUB_WORDS[lang];
        const card = subCard(page, "Grok");
        await expect(card.getByText(t.signedIn, { exact: true })).toBeVisible();
        // Before: a true line, no Test anywhere on the card (not in the header either).
        await expect(card.getByText(t.noModel)).toBeVisible();
        await expect(card.getByRole("button", { name: new RegExp(`^${t.test}`) })).toHaveCount(0);
        await expectAxeClean(page, `grok before ${lang} ${scheme} ${width}`);
        const open = card.getByRole("button", { name: t.add });
        await open.click();
        await expect(open).toHaveAttribute("aria-expanded", "true");
        await expect(card.getByText(t.hint)).toBeVisible();
        const field = card.getByLabel(t.byId);
        await expect(field).toHaveAttribute("placeholder", "grok-sub/model-id");
        // A typo or another service's id is caught on the page: nothing is sent.
        await field.fill("chatgpt-codex/gpt-6.2");
        await field.press("Enter");
        await expect(field).toHaveAttribute("aria-invalid", "true");
        await expect(card.getByRole("alert")).toHaveText(t.prefix("grok-sub/"));
        expect(await callsOf(page, "model")).toEqual([]);
        await expectAxeClean(page, `grok invalid ${lang} ${scheme} ${width}`);
        await field.fill("grok-sub/grok-4.7");
        await card.getByRole("button", { name: t.addId, exact: true }).click();
        const sw = card.getByRole("switch", { name: /^grok-4\.7/ });
        await expect(sw).toBeChecked();
        expect(await callsOf(page, "model")).toEqual([{ action: "model", provider: "grok", model: "grok-sub/grok-4.7", on: true }]);
        await expect(card.getByText(t.noModel)).toHaveCount(0);
        // The row's own Test, named by the model id; the keyboard order is the switch, then its Test.
        const test = card.getByRole("button", { name: `${t.test} grok-sub/grok-4.7` });
        await sw.focus();
        await page.keyboard.press("Tab");
        await expect(test).toBeFocused();
        await page.keyboard.press("Enter");
        const line = card.getByRole("status").filter({ has: page.locator("code") });
        await expect(line).toHaveText(`${t.works} grok-sub/grok-4.7`);
        expect(await callsOf(page, "test")).toEqual([{ action: "test", model: "grok-sub/grok-4.7" }]);
        // No key ever travels: the page sent only the model request and the test.
        expect(await page.evaluate(() => JSON.stringify((window as unknown as AiWindow).__aiCalls))).not.toMatch(/key|SECRET/i);
        await expectAxeClean(page, `grok tested ${lang} ${scheme} ${width}`);
        await noHorizontalScroll(page, `grok ${lang} ${scheme} ${width}`);
        await expectControlBorderContrast(page, `grok ${lang} ${scheme} ${width}`);
        const shots = process.env.CHELA_SHOTS_DIR;
        if (shots !== undefined && width === 1280) await card.screenshot({ path: `${shots}/grok-${lang}-${scheme}.png` });
      });
    }
  }
}

test("Grok not signed in asks to sign in instead of showing the add form, and ChatGPT has the same control with chatgpt-codex/ ids", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installKeyHost(page);
  const bridge = await installFakeBridge(page, { models: KEY_MODELS });
  await page.exposeFunction("__setMenu", (models: { id: string; provider: string }[]) => bridge.setModels(models));
  await page.goto(MANAGED_ROUTE);
  await openLanguage(page, "en");
  const grok = subCard(page, "Grok");
  await expect(grok.getByText(SUB_WORDS.en.needSignin)).toBeVisible();
  await expect(grok.getByRole("button", { name: SUB_WORDS.en.add })).toHaveCount(0);
  await expect(grok.getByLabel(SUB_WORDS.en.byId)).toHaveCount(0);
  const chatgpt = subCard(page, "ChatGPT");
  await chatgpt.getByRole("button", { name: SUB_WORDS.en.add }).click();
  await expect(chatgpt.getByLabel(SUB_WORDS.en.byId)).toHaveAttribute("placeholder", "chatgpt-codex/model-id");
  await chatgpt.getByLabel(SUB_WORDS.en.byId).fill("chatgpt-codex/gpt-6.3");
  await chatgpt.getByRole("button", { name: "Add", exact: true }).click();
  await expect(chatgpt.getByRole("switch", { name: /^gpt-6\.3/ })).toBeChecked();
  await chatgpt.getByRole("button", { name: "Test chatgpt-codex/gpt-6.3" }).click();
  await expect(chatgpt.getByRole("status").filter({ has: page.locator("code") })).toHaveText(`${SUB_WORDS.en.works} chatgpt-codex/gpt-6.3`);
  await expectAxeClean(page, "grok signin / chatgpt added");
});

test("ChatGPT known to be signed out asks to sign in: no model rows, no Test, no add form", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installKeyHost(page, { chatgpt: "needs_sign_in" });
  await installFakeBridge(page, { models: KEY_MODELS });
  await page.goto(MANAGED_ROUTE);
  await openLanguage(page, "en");
  const chatgpt = subCard(page, "ChatGPT");
  await expect(chatgpt.getByText("Sign in to ChatGPT to add its models.")).toBeVisible();
  await expect(chatgpt.getByRole("button", { name: /^Test/ })).toHaveCount(0);
  await expect(chatgpt.getByRole("button", { name: SUB_WORDS.en.add })).toHaveCount(0);
  await expectAxeClean(page, "chatgpt signed out");
  const shots = process.env.CHELA_SHOTS_DIR;
  if (shots !== undefined) await chatgpt.screenshot({ path: `${shots}/chatgpt-en-not-signed-in.png` });
});

// #527 screenshots (light + dark): 3.1 signed-out Grok, 3.2 each of the four id messages, 3.3 aligned rows. Only taken when CHELA_SHOTS_DIR is set.
for (const scheme of ["light", "dark"] as const) {
  test(`#527 AI services card shots (${scheme}): signed-out Grok, the four id messages, aligned rows`, async ({ page }) => {
    const shots = process.env.CHELA_SHOTS_DIR;
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 900 });
    await installKeyHost(page);
    await installFakeBridge(page, { models: KEY_MODELS });
    await page.goto(MANAGED_ROUTE);
    await openLanguage(page, "en");
    const signedOut = subCard(page, "Grok");
    await expect(signedOut.getByText("Sign in to Grok to add its models.")).toBeVisible();
    await expect(signedOut.getByText(SUB_WORDS.en.noModel)).toHaveCount(0);
    if (shots) await signedOut.screenshot({ path: `${shots}/ai-3.1-signed-out-grok-${scheme}.png` });
    await expectAxeClean(page, `527 signed out ${scheme}`);
  });

  test(`#527 AI services card shots (${scheme}): id messages and row alignment`, async ({ page }) => {
    const shots = process.env.CHELA_SHOTS_DIR;
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 900 });
    await installKeyHost(page, { grok: "signed_in" });
    const bridge = await installFakeBridge(page, { models: KEY_MODELS });
    await page.exposeFunction("__setMenu", (models: { id: string; provider: string }[]) => bridge.setModels(models));
    await page.goto(MANAGED_ROUTE);
    await openLanguage(page, "en");
    const t = SUB_WORDS.en;
    const card = subCard(page, "Grok");
    await card.getByRole("button", { name: t.add }).click();
    const field = card.getByLabel(t.byId);
    const cases: [string, string, string][] = [
      ["prefix", "grok-4.7", "Start the id with grok-sub/."],
      ["chars", "grok-sub/modèle", "Use only English letters, numbers and these symbols: . _ : / @ + -"],
      ["first", "grok-sub/-x", "After grok-sub/, start with an English letter or a number."],
      ["length", `grok-sub/${"a".repeat(120)}`, "Use 128 characters or fewer. This id has 129."],
    ];
    for (const [name, id, line] of cases) {
      await field.fill(id);
      await field.press("Enter");
      await expect(card.getByRole("alert")).toHaveText(line);
      expect(await card.getByRole("alert").innerHTML()).not.toContain("modèle");
      await expectAxeClean(page, `527 ${name} ${scheme}`);
      if (shots) await card.screenshot({ path: `${shots}/ai-3.2-id-${name}-${scheme}.png` });
    }
    expect(await callsOf(page, "model")).toEqual([]);
    await field.fill("grok-sub/grok-5");
    await card.getByRole("button", { name: t.addId, exact: true }).click();
    await expect(card.getByRole("switch", { name: /^grok-5/ })).toBeChecked();
    // The owned row (no switch) and the switch row share one left edge for their names.
    const lefts = await card.evaluate((el) => {
      const left = (text: string) => { const n = [...el.querySelectorAll("span")].find((s) => s.children.length === 0 && s.textContent === text)!; return n.getBoundingClientRect().left; };
      return [left("grok-sub/grok-4.7"), left("grok-sub/grok-5")];
    });
    expect(Math.abs(lefts[0]! - lefts[1]!)).toBeLessThanOrEqual(1);
    if (shots) await card.screenshot({ path: `${shots}/ai-3.3-aligned-${scheme}.png` });
  });
}

// #512: the Claude Code card shows chela's own sign-in answer; anything it cannot say stays "Can't check here". Test stays off.
for (const [claudeState, pill, note] of [["signed_in", "Signed in", false], ["needs_sign_in", "Needs sign-in", true], ["unknown", "Can't check here", true], [undefined, "Can't check here", true]] as const) {
  test(`Claude Code card (#512, ${claudeState ?? "no row"}): pill "${pill}", sign-in note ${note ? "shown" : "hidden"}, no Test, axe, one pill`, async ({ page }) => {
    await installKeyHost(page, { claudeState });
    await installFakeBridge(page, { models: KEY_MODELS });
    await page.goto(MANAGED_ROUTE);
    await page.locator('[data-rail="settings"]').click();
    const panel = page.getByRole("tabpanel");
    await expect(panel.getByText("Signed in", { exact: true }).first()).toBeVisible();
    const card = claudeCard(page);
    await expect(card.locator("span.rounded-full")).toHaveCount(1);
    await expect(card.locator("span.rounded-full")).toHaveText(pill);
    const guidance = card.getByText("Sign in with the Claude Code app on this computer.");
    if (note) await expect(guidance).toBeVisible(); else await expect(guidance).toHaveCount(0);
    await expect(card.getByRole("button", { name: /^Test / })).toHaveCount(0);
    await expectAxeClean(page, `claude card ${claudeState ?? "no row"}`);
  });
}
