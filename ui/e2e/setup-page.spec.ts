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
  "tokens.css": "text/css",
};

async function expectAxeClean(page: Page, step: string) {
  const { violations, passes, incomplete } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect([...passes, ...incomplete, ...violations].map((r) => r.id), `axe ran color-contrast at: ${step}`).toContain("color-contrast");
  const report = violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
  expect(report, `axe at: ${step}`).toEqual([]);
}

type Status = Record<string, unknown>;

const base: Status = {
  version: 1,
  session: 1,
  code: null,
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

/** `defer`: setup_status answers only when the test calls `window.releaseStatus()`; `reject`: it fails. */
async function open(page: Page, status: Status, lang: "en" | "th" | "ja" | "zh-Hans" | null, over: Record<string, unknown> = {}, statusMode: "reply" | "defer" | "reject" = "reply") {
  await page.route(`${ORIGIN}/**`, (route) => {
    const name = new URL(route.request().url()).pathname.slice(1) || "index.html";
    const type = TYPES[name];
    if (!type) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ status: 200, contentType: type, body: readFileSync(resolve(DIR, name)) });
  });
  await page.addInitScript(({ st, over, statusMode }) => {
    const replies: Record<string, unknown> = {
      setup_status: st,
      setup_find_chela: { path: "/home/u/.local/bin/chela", status: "ok" },
      // A recovery save: the state it leaves, with a newer version.
      setup_save: { next: "reopen", status: { ...st, mode: "saved", version: 10 } },
      setup_open_install_guide: null,
      ...over,
    };
    // A test may expose `recordInvoke` to learn which command ran (it waits on that, not on a timer).
    const record = (window as unknown as { recordInvoke?: (cmd: string, args: unknown) => void }).recordInvoke;
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: (cmd: string, args: unknown) => {
        record?.(cmd, args);
        if (cmd === "setup_status" && statusMode === "reject") return Promise.reject("failed");
        if (cmd === "setup_status" && statusMode === "defer") {
          return new Promise((resolve) => {
            (window as unknown as { releaseStatus: () => void }).releaseStatus = () => resolve(st);
          });
        }
        return cmd in replies ? Promise.resolve(replies[cmd]) : Promise.reject("not_allowed");
      },
    };
  }, { st: { ...status, language: lang }, over, statusMode });
  await page.goto(`${ORIGIN}/index.html`);
}

/**
 * Contrast of each enabled control's border against what is on both sides of it: the colour
 * behind the control (its nearest painted ancestor) and the control's own fill (WCAG 1.4.11).
 */
async function borderContrasts(page: Page, ids: string[]) {
  return page.evaluate((list) => {
    type Rgba = { r: number; g: number; b: number; a: number };
    // Reads rgb()/rgba() and color(srgb ...) computed values, comma or space syntax, with the alpha after "," or "/".
    const rgb = (c: string): Rgba => {
      const m = /^(rgba?|color)\((.*)\)$/.exec(c.trim());
      if (!m) return { r: 0, g: 0, b: 0, a: 0 };
      const body = (m[2] ?? "").replace(/^srgb\s+/, "");
      const parts = body.split(/[\s,/]+/).filter(Boolean).map((x) => (x.endsWith("%") ? Number(x.slice(0, -1)) / 100 : Number(x)));
      const scale = m[1] === "color" ? 255 : 1;
      return { r: (parts[0] ?? 0) * scale, g: (parts[1] ?? 0) * scale, b: (parts[2] ?? 0) * scale, a: parts[3] ?? 1 };
    };
    const over = (top: Rgba, bottom: Rgba): Rgba => ({
      r: top.r * top.a + bottom.r * (1 - top.a),
      g: top.g * top.a + bottom.g * (1 - top.a),
      b: top.b * top.a + bottom.b * (1 - top.a),
      a: 1,
    });
    // What is really painted behind an element: every ancestor background composited, root first, over white.
    const backdrop = (el: Element | null): Rgba => {
      const chain: Element[] = [];
      for (let e = el; e; e = e.parentElement) chain.unshift(e);
      return chain.reduce((acc, e) => over(rgb(getComputedStyle(e).backgroundColor), acc), { r: 255, g: 255, b: 255, a: 1 });
    };
    const lum = (c: Rgba) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const ratio = (a: Rgba, b: Rgba) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return ((x ?? 0) + 0.05) / ((y ?? 0) + 0.05);
    };
    return list.map((id) => {
      const el = document.getElementById(id);
      if (!el) return { id, border: "missing", outside: 0, inside: 0, opaque: false, label: 0 };
      const style = getComputedStyle(el);
      const border = style.borderTopColor;
      // Alpha counts: the border is composited over the control's own fill, the fill and the label over what is behind.
      const behind = backdrop(el.parentElement);
      const fill = backdrop(el);
      const edge = over(rgb(border), fill);
      return {
        id,
        border,
        opaque: rgb(border).a === 1 && style.borderTopStyle !== "none" && style.borderTopWidth !== "0px",
        outside: ratio(edge, behind),
        inside: ratio(edge, fill),
        // The label against the control's own fill: a labelled button is identified by its text (WCAG 1.4.11 exception).
        label: ratio(over(rgb(style.color), fill), fill),
      };
    });
  }, ids);
}

// AC2.7: the window's default size and its smaller supported size.
const SIZES = [
  { width: 1280, height: 800 },
  { width: 960, height: 640 },
];

for (const size of SIZES) {
  for (const [lang, scheme] of [
    ["en", "dark"], ["th", "dark"], ["ja", "dark"], ["zh-Hans", "dark"],
    ["en", "light"], ["th", "light"], ["ja", "light"], ["zh-Hans", "light"],
  ] as const) {
    test(`setup page (${lang}, ${scheme}, ${size.width}x${size.height}): form, failed and saved views are axe-clean`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme }); // the window follows the OS light/dark through tokens.css (#375)
      await page.setViewportSize(size);
      await open(page, base, lang);
      await expect(page.locator("#view-setup")).toBeVisible();
      await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      // The palette really is the emulated scheme's (a page stuck on one theme would still pass axe): tokens.css --bg.
      await expect(page.locator("html")).toHaveCSS("color-scheme", scheme);
      await expect(page.locator("body")).toHaveCSS("background-color", scheme === "light" ? "rgb(250, 250, 248)" : "rgb(12, 12, 12)");
      await expectAxeClean(page, `form ${lang} ${scheme} ${size.width}`);

      await page.unrouteAll();
      await open(page, { ...base, mode: "failed", need: null, failure: "not_ready" }, lang);
      await expect(page.locator("#view-failed")).toBeVisible();
      await page.locator("#status").evaluate((s) => {
      s.setAttribute("data-version", "5");
      s.setAttribute("data-status", "failed:readiness_timeout+stop_unconfirmed");
    });
      await expect(page.locator("#stop-note")).toBeVisible();
      await expectAxeClean(page, `failed ${lang} ${scheme} ${size.width}`);

      await page.locator("#failed-change").click();
      await expect(page.locator("#view-setup")).toBeVisible();
      await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
      await page.locator("#save").click();
      await expect(page.locator("#view-saved")).toBeVisible();
      await expectAxeClean(page, `saved ${lang} ${scheme} ${size.width}`);
    });
  }
}

// #387: the page follows the saved app Theme, not the OS. Opposite the OS, and with "system", it must paint that palette.
for (const [theme, os, bg, scheme] of [
  ["dark", "light", "rgb(12, 12, 12)", "dark"],
  ["light", "dark", "rgb(250, 250, 248)", "light"],
  ["system", "light", "rgb(250, 250, 248)", "light"],
  ["system", "dark", "rgb(12, 12, 12)", "dark"],
] as const) {
  test(`setup page: saved Theme ${theme} on an OS in ${os} paints ${scheme} and is axe-clean`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: os });
    await open(page, { ...base, theme }, "en");
    await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.locator("html")).toHaveCSS("color-scheme", scheme);
    await expect(page.locator("body")).toHaveCSS("background-color", bg);
    await expectAxeClean(page, `theme ${theme} on ${os}`);
  });
}

// #387: nothing paints before the saved Theme is known, so a Theme opposite the OS never flashes the OS palette.
test("setup page: the wrong palette is never visible while the first status is still pending", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  let asked!: () => void;
  const statusAsked = new Promise<void>((resolve) => (asked = resolve));
  await page.exposeFunction("recordInvoke", (cmd: string) => {
    if (cmd === "setup_status") asked();
  });
  await open(page, { ...base, theme: "dark" }, "en", {}, "defer");
  await statusAsked;
  // The OS says light, the saved Theme says dark, and the answer is not here yet: nothing is shown.
  await expect(page.locator("html")).not.toHaveAttribute("data-ready", /.*/);
  await expect(page.locator("html")).toHaveCSS("visibility", "hidden");
  await expect(page.locator("body")).toHaveCSS("visibility", "hidden");
  await expect(page.locator("html")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.evaluate(() => (window as unknown as { releaseStatus: () => void }).releaseStatus());
  await expect(page.locator("html")).toHaveAttribute("data-ready", "");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("body")).toBeVisible();
  await expect(page.locator("body")).toHaveCSS("visibility", "visible");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(12, 12, 12)");
});

// The safety net: if the first status never answers, the CSS shows the page by itself after about 3 s (no script needed).
// Chromium runs CSS animations on its own timeline, so the wait is for the computed style, not a fixed sleep.
test("setup page: a status that never answers is still revealed by the CSS safety net", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  let asked!: () => void;
  const statusAsked = new Promise<void>((resolve) => (asked = resolve));
  await page.exposeFunction("recordInvoke", (cmd: string) => {
    if (cmd === "setup_status") asked();
  });
  await open(page, { ...base, theme: "light" }, "en", {}, "defer");
  await statusAsked;
  await expect(page.locator("html")).toHaveCSS("visibility", "hidden");
  await expect(page.locator("html")).toHaveCSS("visibility", "visible", { timeout: 15_000 });
  // Still no answer: the script has not marked it ready, but the page can be read and is not left transparent.
  await expect(page.locator("html")).not.toHaveAttribute("data-ready", /.*/);
  await expect(page.locator("#title")).toBeVisible();
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(12, 12, 12)");
});

test("setup page: a status error still reveals the page (it is never hidden for good)", async ({ page }) => {
  await open(page, base, "en", {}, "reject");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "");
  await expect(page.locator("body")).toHaveCSS("visibility", "visible");
  await expect(page.locator("#title")).toBeVisible();
});

test("setup page: nothing saved follows the OS and sets no data-theme", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await open(page, { ...base, theme: null }, "en");
  await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
  await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.*/);
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(250, 250, 248)");
});

// #431: a chela that is too old, or missing, shows the version and the install steps. Axe in both themes and every language,
// at the default size and at the smallest window (wrapping), with Check again reachable.
const HELP_STATES = [
  ["too_old", { path: "/home/u/.local/bin/chela", status: "too_old", version: "1.40.2" }],
  ["not_found", { path: null, status: "not_found" }],
] as const;
for (const [state, reply] of HELP_STATES) {
  for (const lang of ["en", "th", "ja", "zh-Hans"] as const) {
    for (const scheme of ["dark", "light"] as const) {
      for (const size of [{ width: 960, height: 640 }, { width: 440, height: 420 }]) {
        test(`setup page (${lang}, ${scheme}, ${size.width}x${size.height}): ${state} help is axe-clean and Check again is reachable`, async ({ page }) => {
          await page.emulateMedia({ colorScheme: scheme });
          await page.setViewportSize(size);
          await open(page, base, lang, { setup_find_chela: reply });
          await expect(page.locator("#chela-help")).toBeVisible();
          await expect(page.locator("#chela-msg")).toHaveClass(/notice/);
          await expect(page.locator("#help-choose")).toBeVisible({ visible: state === "not_found" });
          if (state === "too_old") await expect(page.locator("#chela-version")).toHaveText(catalogue(lang)["setup.chela.version"]!.replace("{{version}}", "1.40.2"));
          await expectAxeClean(page, `${state} ${lang} ${scheme} ${size.width}`);
          await page.locator("#help-check").scrollIntoViewIfNeeded();
          const box = await page.locator("#help-check").boundingBox();
          const footer = await page.locator(".actions").boundingBox();
          expect(box && footer && box.y + box.height <= footer.y + 1, "Check again is above the sticky footer").toBe(true);
          const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
          expect(fits, "nothing overflows sideways").toBe(true);
        });
      }
    }
  }
}

test("setup page: Open the install guide asks the app to open it, with no arguments", async ({ page }) => {
  let seen!: (v: { cmd: string; args: unknown }) => void;
  const opened = new Promise<{ cmd: string; args: unknown }>((resolve) => (seen = resolve));
  await page.exposeFunction("recordInvoke", (cmd: string, args: unknown) => {
    if (cmd === "setup_open_install_guide") seen({ cmd, args });
  });
  await open(page, base, "en", { setup_find_chela: HELP_STATES[0][1] });
  await expect(page.locator("#help-open")).toBeVisible();
  await expect(page.locator("#help-url")).toHaveText("https://github.com/gobikom/chela#install");
  await page.locator("#help-open").click();
  expect(await opened).toEqual({ cmd: "setup_open_install_guide", args: {} });
  await expect(page.locator("#help-open-msg")).toBeEmpty();
});

const catalogue = (code: string) => JSON.parse(readFileSync(resolve(process.cwd(), "src", "i18n", `${code}.json`), "utf8")) as Record<string, string>;

test.describe("setup page on a Thai system with nothing saved", () => {
  test.use({ locale: "th-TH" });
  test("opens in English", async ({ page }) => {
    await open(page, base, null);
    await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.locator("#title")).toHaveText("Set up chela app");
  });
});

for (const saved of ["ja", "zh-Hans"] as const) {
  test(`setup page: uses the saved ${saved} language`, async ({ page }) => {
    await open(page, base, saved);
    await expect(page.locator("html")).toHaveAttribute("lang", saved);
    await expect(page.locator("#title")).toHaveText(catalogue(saved)["setup.setup.title"] ?? "");
  });
}

test("setup page: language menu by keyboard, axe-clean while open", async ({ page }) => {
  await open(page, base, "en");
  await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
  const button = page.locator("#lang");
  await expect(button).toHaveAccessibleName("Language: English");
  await button.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitemradio", { name: "English" })).toBeFocused();
  await expectAxeClean(page, "language menu open");
  await page.keyboard.press("Escape");
  await expect(page.locator("#lang-menu")).toBeHidden();
  await expect(button).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("lang", "th");
  await expect(button).toBeFocused();
  await expect(button).toHaveAccessibleName("ภาษา: ภาษาไทย");
});

for (const lang of ["en", "th", "ja", "zh-Hans"] as const) {
  test(`setup page (${lang}): the open menu fits the smallest window (440x420)`, async ({ page }) => {
    await page.setViewportSize({ width: 440, height: 420 });
    await open(page, base, lang);
    await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
    await page.locator("#lang").click();
    await expect(page.locator("#lang-menu")).toBeVisible();
    const fits = await page.evaluate(() => {
      const view = { w: document.documentElement.clientWidth, h: window.innerHeight };
      const inside = Array.from(document.querySelectorAll("#lang-menu li")).every((li) => {
        const r = li.getBoundingClientRect();
        return r.left >= 0 && r.right <= view.w && r.top >= 0 && r.bottom <= view.h;
      });
      const inner = document.querySelector(".onbin")!;
      return { inside, noOverflow: inner.scrollWidth <= inner.clientWidth };
    });
    expect(fits).toEqual({ inside: true, noOverflow: true });
  });
}

test("setup page: enabled control borders reach 3:1 against both sides", async ({ page }) => {
  await open(page, base, "en");
  await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
  for (const id of ["chela-pick", "folder-pick", "model"]) {
    await expect(page.locator(`#${id}`), id).toBeEnabled();
    await expect(page.locator(`#${id}`), id).not.toHaveAttribute("aria-disabled", "true");
  }
  // The field keeps the 3:1 control border; the labelled buttons use the thin line-subtle edge, so their border may be
  // under 3:1 when the label is 4.5:1 on the button's own fill (the same exception as the app's secondary buttons).
  const results = await borderContrasts(page, ["chela-pick", "folder-pick", "model"]);
  for (const r of results) {
    if (r.id === "model") {
      expect(r.opaque, `${r.id} has a solid border (${r.border})`).toBe(true);
      expect(r.outside, `${r.id} border vs background behind it`).toBeGreaterThanOrEqual(3);
      expect(r.inside, `${r.id} border vs its own fill`).toBeGreaterThanOrEqual(3);
    } else {
      expect(Math.max(r.outside >= 3 ? 3 : 0, r.label >= 4.5 ? 3 : 0), `${r.id} border ${r.outside.toFixed(2)} or label ${r.label.toFixed(2)}`).toBeGreaterThanOrEqual(3);
    }
  }
});

// Self-check of the helper: a label painted in the button's own fill colour must score as invisible, and a 16% border is
// measured composited (not as a solid line), so the relaxed "border 3:1 or label 4.5:1" rule cannot pass by accident.
test("setup page: the contrast helper catches an invisible label and a translucent border", async ({ page }) => {
  await open(page, base, "en");
  await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
  const [ok] = await borderContrasts(page, ["chela-pick"]);
  expect(ok!.label).toBeGreaterThanOrEqual(4.5);
  expect(ok!.outside, "a 16% line-subtle border is far below 3:1 once composited").toBeLessThan(3);
  await page.addStyleTag({ content: ".btn { color: hsl(var(--ctl)) !important }" });
  const [bad] = await borderContrasts(page, ["chela-pick"]);
  expect(bad!.label).toBeLessThan(4.5);
  expect(Math.max(bad!.outside >= 3 ? 3 : 0, bad!.label >= 4.5 ? 3 : 0)).toBeLessThan(3);
});

test("setup page: the install-help buttons' borders reach 3:1 against both sides", async ({ page }) => {
  await open(page, base, "en", { setup_find_chela: { path: null, status: "not_found" } });
  await expect(page.locator("#chela-help")).toBeVisible();
  for (const r of await borderContrasts(page, ["help-check"])) {
    expect(Math.max(r.outside >= 3 ? 3 : 0, r.label >= 4.5 ? 3 : 0), `${r.id} border ${r.outside.toFixed(2)} or label ${r.label.toFixed(2)}`).toBeGreaterThanOrEqual(3);
  }
});

// The Save button is in a sticky footer: at the smallest window and at the default one, in English and in the taller Thai text,
// it is fully inside the viewport without scrolling (#368), and it stays there after scrolling to the end.
for (const lang of ["en", "th"] as const) {
  for (const size of [{ width: 560, height: 740 }, { width: 440, height: 420 }, { width: 440, height: 600 }]) {
    test(`setup page (${lang}) ${size.width}x${size.height}: the Save button is fully in view without scrolling`, async ({ page }) => {
      await page.setViewportSize(size);
      await open(page, base, lang);
      await expect(page.locator("#view-setup")).toBeVisible();
      await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
      const inside = async () => {
        const box = await page.locator("#save").boundingBox();
        return box !== null && box.x >= 0 && box.y >= 0 && box.x + box.width <= size.width && box.y + box.height <= size.height;
      };
      await expect.poll(inside).toBe(true);
      await page.evaluate(() => window.scrollTo(0, document.scrollingElement!.scrollHeight));
      await expect.poll(inside).toBe(true);
    });
  }
}

// WCAG 2.4.11 Focus Not Obscured: tabbing to any control never leaves it behind the sticky footer. The control is either fully
// above the footer or inside it (Save itself). Focus moves synchronously, so each step is checked right after the key press.
for (const lang of ["en", "th"] as const) {
  for (const size of [{ width: 440, height: 420 }, { width: 560, height: 740 }]) {
    test(`setup page (${lang}) ${size.width}x${size.height}: no focused control is hidden behind the sticky footer`, async ({ page }) => {
      await page.setViewportSize(size);
      await open(page, base, lang);
      await expect(page.locator("#view-setup")).toBeVisible();
      await expect(page.locator("#chela-path")).toHaveText("/home/u/.local/bin/chela");
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const count = await page.evaluate(() => {
        const sel = "a[href], button, input, select, textarea, [tabindex]";
        return Array.from(document.querySelectorAll<HTMLElement>(sel)).filter((el) => {
          const r = el.getBoundingClientRect();
          return el.tabIndex >= 0 && !el.hasAttribute("disabled") && r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
        }).length;
      });
      expect(count).toBeGreaterThan(2);
      const seen = new Set<string>();
      for (let i = 0; i < count; i++) {
        await page.keyboard.press("Tab");
        const r = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement;
          const f = document.querySelector<HTMLElement>(".actions")!.getBoundingClientRect();
          const b = el.getBoundingClientRect();
          return { id: el.id || el.tagName, inFooter: !!el.closest(".actions"), top: b.top, bottom: b.bottom, footerTop: f.top };
        });
        seen.add(r.id);
        expect(r.inFooter || r.bottom <= r.footerTop, `${r.id} (bottom ${r.bottom}) is hidden behind the footer (top ${r.footerTop})`).toBe(true);
      }
      expect(seen.size, "tab order reached distinct controls").toBeGreaterThan(2);
    });
  }
}

const SIGN_IN = {
  codex_command: "'/Applications/My Tools/chela' login codex",
  grok_command: "'/Applications/My Tools/chela' login grok",
  grok_unconfirmed: false,
};

for (const lang of ["en", "th"] as const) {
  test(`setup page (${lang}): the sign-in page is axe-clean, numbered inside the column, no ring on the heading`, async ({ page }) => {
    await open(page, { ...base, mode: "failed", need: null, failure: "sign_in", editable: true, sign_in: SIGN_IN }, lang);
    await expect(page.locator("#view-failed")).toBeVisible();
    await expect(page.locator("#signin")).toBeVisible();
    await expect(page.locator("#title")).toHaveText(lang === "en" ? "Sign in to your AI service" : "เข้าสู่ระบบบริการ AI");
    await expect(page.locator("#signin-cmd-codex")).toHaveText(SIGN_IN.codex_command);
    await expect(page.locator("#signin-cmd-grok")).toHaveText(SIGN_IN.grok_command);
    await expect(page.locator("#signin-opt-key")).toBeVisible();
    await expect(page.locator("#failed-change")).toBeVisible();
    // Two steps, each number inside the content column (not hanging left of it).
    const items = page.locator("#signin ol.steps > li");
    await expect(items).toHaveCount(2);
    const column = await page.locator("#view-failed").boundingBox();
    for (let i = 0; i < 2; i++) {
      const box = await items.nth(i).boundingBox();
      expect(box!.x, `step ${i + 1} left`).toBeGreaterThanOrEqual(column!.x);
    }
    const numbers = await items.evaluateAll((lis) => lis.map((li) => getComputedStyle(li, "::before").content));
    expect(numbers.every((c) => c !== "none" && c !== "")).toBe(true);
    // The failure moved focus to the heading on load (announced), with no visible ring.
    await expect(page.locator("#title")).toBeFocused();
    expect(await page.locator("#title").evaluate((h) => getComputedStyle(h).outlineStyle)).toBe("none");
    await expectAxeClean(page, `sign-in ${lang}`);
    for (const r of await borderContrasts(page, ["signin-copy-codex", "signin-copy-grok"])) {
      expect(Math.max(r.outside >= 3 ? 3 : 0, r.label >= 4.5 ? 3 : 0), `${r.id} border ${r.outside.toFixed(2)} or label ${r.label.toFixed(2)}`).toBeGreaterThanOrEqual(3);
    }

    // Grok not confirmed: its row says so, without a command.
    await page.unrouteAll();
    await open(page, { ...base, mode: "failed", need: null, failure: "sign_in", editable: true, sign_in: { ...SIGN_IN, grok_command: null, grok_unconfirmed: true } }, lang);
    await expect(page.locator("#signin-grok-unconfirmed")).toBeVisible();
    await expect(page.locator("#signin-card-grok")).toBeHidden();
    await expectAxeClean(page, `sign-in grok unconfirmed ${lang}`);

    // No absolute chela path: no command at all, the settings instead.
    await page.unrouteAll();
    await open(page, { ...base, mode: "failed", need: null, failure: "sign_in", editable: true, sign_in: { codex_command: null, grok_command: null, grok_unconfirmed: false } }, lang);
    await expect(page.locator("#signin-opt-nopath")).toBeVisible();
    await expect(page.locator("#signin-opt-codex")).toBeHidden();
    await expect(page.locator("#signin code:visible")).toHaveCount(0);
    await expectAxeClean(page, `sign-in no path ${lang}`);
  });
}
