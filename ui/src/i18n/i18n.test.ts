import { parse } from "postcss";
import { describe, expect, it } from "vitest";
import { PREFERENCE_LANGUAGES, SETUP_CODES } from "../bridge/management";
import i18n, { OFFERED, resources } from "./index";
import en from "./en.json";
import th from "./th.json";
import ja from "./ja.json";
import zhHans from "./zh-Hans.json";

describe("i18n", () => {
  it("has every English string in Thai and none extra (AC7)", () => {
    expect(Object.keys(th).sort()).toEqual(Object.keys(en).sort());
  });
  it.each(OFFERED.filter((lang) => lang !== "th"))("has exactly the English keys in offered %s", (lang) => {
    expect(Object.keys(resources[lang].translation).sort()).toEqual(Object.keys(en).sort());
  });
  it("words the prompt receipt without naming the bridge or a queue (#366)", () => {
    for (const key of ["chat.prompt_pending", "chat.prompt_unknown"]) {
      expect((en as Record<string, string>)[key], key).not.toMatch(/Bridge|queue/i);
    }
  });
  it.each(OFFERED)("words the preference-save lines for %s without promising the change works until you close (#395)", (lang) => {
    const strings = resources[lang].translation as Record<string, string>;
    expect(strings["settings.not_saved"]).toBeTruthy();
    expect(strings["settings.unconfirmed"]).toBeTruthy();
    expect(strings["settings.not_saved"]).not.toBe(strings["settings.unconfirmed"]);
    expect(strings["settings.not_saved"]).not.toMatch(/until you close|จนกว่าคุณจะปิด|閉じるまで|关闭 chela 应用前/);
    expect(strings["settings.unconfirmed"]).not.toMatch(/until you close|จนกว่าคุณจะปิด|閉じるまで|关闭 chela 应用前/);
  });
  it("registers every wire language and offers only registered wire languages", () => {
    for (const lang of OFFERED) expect(PREFERENCE_LANGUAGES).toContain(lang);
    for (const lang of PREFERENCE_LANGUAGES) expect(resources).toHaveProperty(lang);
  });
  it("has EN and TH labels for every setup code and a hint for each warning or problem", () => {
    const rows = {
      chela: SETUP_CODES.chela, config: SETUP_CODES.config, sign_in: SETUP_CODES.signIn, folder: SETUP_CODES.folder,
      bridge: { ready: "ok", connecting: "warn", lost: "fail" },
    };
    for (const strings of [en, th] as Record<string, string>[]) {
      for (const [row, codes] of Object.entries(rows)) {
        expect(strings[`setup_check.${row}.title`]).toBeTruthy();
        for (const [code, state] of Object.entries(codes)) {
          const key = `setup_check.${row}.${code}`;
          expect(strings[key], key).toBeTruthy();
          if (state !== "ok") expect(strings[`${key}_fix`], key).toBeTruthy();
        }
      }
      expect(strings["setup_check.sign_in.last_task_needs_sign_in"]).toBeTruthy();
      expect(strings["setup_check.sign_in.last_task_needs_sign_in_fix"]).toBeTruthy();
      expect(strings["setup_check.sign_in.open_ai"]).toBeTruthy();
    }
  });
  it.each(Object.entries(resources))("checks keys, non-empty text, placeholders and glossary in %s", (lang, { translation }) => {
    const english: Record<string, string> = en;
    const NATIVE_PRODUCT_NAME = new Set(["native.quit.title", "native.quit.message"]);
    const holes = (s: string) => (s.match(/{{\w+}}/g) ?? []).sort();
    for (const [key, value] of Object.entries(translation)) {
      expect(english, key).toHaveProperty([key]);
      expect(value.trim(), key).not.toBe("");
      expect(holes(value), key).toEqual(holes(english[key] ?? ""));
      // The Linux quit notice keeps its original product name: the X11 smoke helper matches the English title.
      if (!NATIVE_PRODUCT_NAME.has(key)) expect(value, key).not.toMatch(/Chela|CHELA/);
      if (lang !== "en") expect(value, key).not.toMatch(/Bridge|chela-app/);
    }
  });
  it("never shows the word Bridge to a user, in any language (the prompt limit says it in plain words)", () => {
    for (const [lang, { translation }] of Object.entries(resources)) {
      for (const [key, value] of Object.entries(translation)) expect(value, `${lang} ${key}`).not.toMatch(/bridge/i);
    }
  });
  it("describes an API key documentation address in Simplified Chinese without asking users to open a link", () => {
    expect(resources["zh-Hans"].translation["ai.signin.api_key_copy"]).toBe("以下地址提供设置 API 密钥的说明：");
  });
  it("uses the Thai glossary (v6 P0-9, plan Q13) and plain words, never the older or technical terms", () => {
    // Connectors → การเชื่อมต่อ; Read only → ดูได้อย่างเดียว; Skills → สกิล; Instructions → คำสั่งประจำ; sign in → เข้าสู่ระบบ;
    // approval → อนุญาต; the bridge is never named to the user.
    const old = [/ตัวเชื่อมต่อ/, /อ่านอย่างเดียว/, /ทักษะ/, /ลงชื่อเข้าใช้/, /อนุมัติ/, /เทอร์มินัล/, /Bridge/, /chela-app/];
    for (const [key, value] of Object.entries(th)) for (const word of old) expect(value, key).not.toMatch(word);
    expect(th["connectors.title"]).toBe("การเชื่อมต่อ");
    expect(th["safety.read_only"]).toBe("ดูได้อย่างเดียว");
    expect(th["skills.title"]).toBe("สกิล");
    expect(th["instructions.title"]).toBe("คำสั่งประจำ");
  });
  it("the desktop setup window uses the same Thai words and never capitalises chela", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const script = readFileSync(resolve(process.cwd(), "../desktop/setup/setup.js"), "utf8");
    const css = readFileSync(resolve(process.cwd(), "../desktop/setup/setup.css"), "utf8");
    const thai = Object.entries(th).filter(([key]) => key.startsWith("setup.")).map(([, value]) => value).join("\n");
    expect(thai.length).toBeGreaterThan(1000);
    // The text now lives in the catalogues; the script outside the generated block must not add any.
    const outside = script.slice(0, script.indexOf("// BEGIN GENERATED")) + script.slice(script.indexOf("// END GENERATED"));
    expect(outside).not.toMatch(/'[^'\n]*(Chela|CHELA)[^'\n]*'/);
    for (const word of [/ตัวเชื่อมต่อ/, /อ่านอย่างเดียว/, /ลงชื่อเข้าใช้/, /อนุมัติ/, /เทอร์มินัล/, /Chela|CHELA/]) expect(thai).not.toMatch(word);
    // The uppercase label style would print "โปรแกรม CHELA" in Thai.
    expect(css).toMatch(/html\[lang=th\] \.lbl \{[^}]*text-transform: none/);
  });
  it("keeps Latin words as written in Japanese and Chinese section labels", async () => {
    const { readFileSync } = await import("node:fs");
    // Computed style, not source text: take the real .lbl rules from index.css (minus @apply, which jsdom cannot expand).
    const lbl: string[] = [];
    parse(readFileSync("src/index.css", "utf8")).walkRules((rule) => {
      if (!rule.selector.includes(".lbl")) return;
      rule.walkDecls("text-transform", (decl) => { lbl.push(`${rule.selector} { text-transform: ${decl.value}; }`); });
    });
    const style = document.createElement("style");
    style.textContent = `.lbl { text-transform: uppercase; }\n${lbl.join("\n")}`;
    document.head.append(style);
    try {
      document.body.innerHTML = ["ja", "zh-Hans", "en"].map((lang) => `<div lang="${lang}"><span class="lbl" data-lang="${lang}"></span></div>`).join("");
      const transform = (lang: string) => getComputedStyle(document.querySelector(`[data-lang="${lang}"]`)!).textTransform;
      expect(transform("ja")).toBe("none");
      expect(transform("zh-Hans")).toBe("none");
      expect(transform("en")).toBe("uppercase");
    } finally {
      style.remove();
      document.body.innerHTML = "";
    }
  });
  it("self-hosts the Thai font (no CDN)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const main = readFileSync(resolve(process.cwd(), "src/main.tsx"), "utf8");
    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    expect(main).toContain("@fontsource/noto-sans-thai");
    expect(html).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
  });
  it("uses language-specific CJK system fonts without loading remote or bundled CJK fonts", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync("src/index.css", "utf8");
    expect(css).toMatch(/:lang\(ja\) body,\s*body:lang\(ja\)\s*\{\s*font-family: "Hiragino Sans",[^;]*"Noto Sans CJK JP"[^;]*system-ui, sans-serif;/);
    expect(css).toMatch(/:lang\(zh-Hans\) body,\s*body:lang\(zh-Hans\)\s*\{\s*font-family: "PingFang SC",[^;]*"Noto Sans CJK SC"[^;]*system-ui, sans-serif;/);
    const html = new DOMParser().parseFromString(readFileSync("index.html", "utf8"), "text/html");
    const main = readFileSync("src/main.tsx", "utf8");
    const remote = /^(?:https?:)?\/\//i;
    const bundled = /@fontsource\/(?:variable-)?noto-sans-(?:cjk|jp|sc)\b/i;
    const checkFontSource = (path: string) => {
      expect(path.trim()).not.toMatch(remote);
      expect(path).not.toMatch(bundled);
    };
    for (const link of html.querySelectorAll('link[rel~="stylesheet"]')) checkFontSource(link.getAttribute("href") ?? "");
    for (const match of main.matchAll(/^\s*import\s+(?:[^\n]*?\sfrom\s+)?["']([^"']+)["']/gm)) {
      const path = match[1]!;
      if (/\.css(?:[?#]|$)/i.test(path) || bundled.test(path)) checkFontSource(path);
    }
    for (const source of [css, ...Array.from(html.querySelectorAll("style"), (style) => style.textContent ?? "")]) {
      const stylesheet = parse(source);
      stylesheet.walkAtRules(/^import$/i, ({ params }) => checkFontSource(params.replace(/^(?:url\(\s*)?["']?/i, "")));
      stylesheet.walkAtRules(/^font-face$/i, (rule) => {
        rule.walkDecls(/^src$/i, ({ value }) => {
          expect(value).not.toMatch(/\burl\s*\(/i); // First-party faces must not load assets, even relative URLs.
        });
      });
    }
  });
  it.each(["ja", "zh-Hans"] as const)("falls back from %s to English and then to the fixed key", async (lang) => {
    const original = { ...i18n.getResourceBundle(lang, "translation") };
    i18n.addResourceBundle("en", "translation", { "test.only_en": "EN", "test.empty": "Not empty" });
    i18n.addResourceBundle(lang, "translation", { "test.empty": "" });
    try {
      await i18n.changeLanguage(lang);
      expect(i18n.t("test.only_en")).toBe("EN");
      expect(i18n.t("test.empty")).toBe("Not empty");
      expect(i18n.t("test.nowhere")).toBe("test.nowhere");
    } finally {
      i18n.removeResourceBundle(lang, "translation");
      i18n.addResourceBundle(lang, "translation", original);
      i18n.removeResourceBundle("en", "translation");
      i18n.addResourceBundle("en", "translation", en);
      await i18n.changeLanguage("en");
    }
  });
  it("isolates the Thai word บอท from neighbouring Thai letters so line breaking can't split it (#407)", () => {
    const thai = /[\u0E00-\u0E7F]/;
    let seen = 0;
    for (const [key, value] of Object.entries(th)) {
      // Preset names are pre-filled into the editable Name field and saved as the bot's name, so they must stay plain text.
      if (/^bots\.preset\.[a-z]+\.name$/.test(key)) continue;
      for (const match of value.matchAll(/บอท/g)) {
        seen++;
        const before = value[match.index - 1];
        const after = value[match.index + 3];
        expect(before === undefined || !thai.test(before), `${key} before @${match.index}`).toBe(true);
        expect(after === undefined || !thai.test(after), `${key} after @${match.index}`).toBe(true);
      }
    }
    expect(seen).toBeGreaterThan(20);
  });
  it("keeps <html lang> in step with the language", async () => {
    for (const lang of ["th", "ja", "zh-Hans", "en"]) {
      await i18n.changeLanguage(lang);
      expect(i18n.language).toBe(lang);
      expect(document.documentElement.lang).toBe(lang);
    }
  });
});

// Chat history (#483): every string exists in all four locales, written in that language (not an English placeholder), with the same
// placeholders. The key list is spelled out so a key dropped from one catalogue, or added to English only, fails here by name.
const HISTORY_KEYS = [
  "home.history.kept", "closed.unsaved", "closed.remove_failed", "closed.loading", "closed.load_failed", "closed.load_retry", "settings.history.counting", "settings.history.import_ready",
  "recover.banner_title_one", "recover.banner_title_other", "recover.banner_body", "recover.row_note", "recover.last_active", "recover.task_label", "recover.chat_title", "recover.chat_body", "recover.chat_files", "recover.too_long", "closed.recovered_untitled",
  "history.save_failed", "history.unavailable", "history.set_aside", "history.not_kept", "history.dismiss",
  "settings.history", "settings.history_hint", "settings.history_clear", "settings.history_clear_title", "settings.history_clear_confirm",
  "settings.history_clear_yes", "settings.history_clear_no", "settings.history_cleared", "settings.history_clear_failed",
  "settings.history.clear_heading", "settings.history.import_heading", "settings.history.import_intro", "settings.history.import_file",
  "settings.history.find_intro", "settings.history.source_terminal", "settings.history.sources", "settings.history.source_count_one", "settings.history.source_count_other",
  "settings.history.not_found", "settings.history.list_heading", "settings.history.found_one", "settings.history.found_other",
  "settings.history.select_new", "settings.history.select_none", "settings.history.already", "settings.history.selected_one",
  "settings.history.selected_other", "settings.history.import_none", "settings.history.import_button_one", "settings.history.import_button_other",
  "settings.history.imported_one", "settings.history.imported_other", "settings.history.imported_partial_one",
  "settings.history.imported_partial_other", "settings.history.imported_large_one", "settings.history.imported_large_other", "settings.history.imported_mixed", "settings.history.untitled", "settings.history.looking", "settings.history.unavailable",
  "settings.history.empty_title", "settings.history.empty_body", "settings.history.empty_none", "settings.history.again", "settings.history.stale", "settings.history.import_retry", "settings.history.evict", "settings.history.find_label", "settings.history.find_placeholder", "settings.history.find_none", "settings.history.find_shown_one", "settings.history.find_shown_other", "settings.history.provider_label", "settings.history.provider_all", "settings.history.folder_label", "settings.history.folder_all", "settings.history.folder_none", "settings.history.partial", "settings.history.cap", "settings.history.progress", "settings.history.stopping", "settings.history.cancel", "settings.history.cancelled", "settings.history.interrupted", "settings.history.not_sent", "settings.history.miss_failed_one", "settings.history.miss_failed_other", "settings.history.miss_large_one", "settings.history.miss_large_other",
] as const;

describe("chat history strings (#483)", () => {
  const catalogues: Record<string, Record<string, string>> = { en, th, ja, "zh-Hans": zhHans };
  const holes = (s: string) => (s.match(/{{\w+}}/g) ?? []).sort();
  it("offers exactly the four catalogues this check covers", () => {
    expect([...OFFERED].sort()).toEqual(Object.keys(catalogues).sort());
  });
  it.each(Object.keys(catalogues))("has all %s keys: present, non-empty, same placeholders as English", (lang) => {
    for (const key of HISTORY_KEYS) {
      const value = catalogues[lang]![key];
      expect(value, `${lang} ${key}`).toBeTruthy();
      expect(holes(value!), `${lang} ${key}`).toEqual(holes(en[key]));
    }
  });
  it.each(["th", "ja", "zh-Hans"])("has %s text in its own script for every history string", (lang) => {
    const own = { th: /[\u0E00-\u0E7F]/, ja: /[\u3040-\u30FF\u4E00-\u9FFF]/, "zh-Hans": /[\u4E00-\u9FFF]/ }[lang]!;
    for (const key of HISTORY_KEYS) {
      // Thai text calls the app by its own name, "Terminal", everywhere (`ai.chip.terminal`, `resume.busy_body`).
      if (lang === "th" && key === "settings.history.source_terminal") { expect(th[key]).toBe("Terminal"); continue; }
      expect(catalogues[lang]![key], `${lang} ${key}`).toMatch(own);
      expect(catalogues[lang]![key], `${lang} ${key}`).not.toBe(en[key]);
    }
  });
  it("lists every English key under settings.history* / history.* in HISTORY_KEYS (a new one must be added here)", () => {
    const inEnglish = Object.keys(en).filter((key) => /^(history\.|settings\.history|home\.history\.kept|recover\.|closed\.(unsaved|remove_failed|loading|load_failed|load_retry|recovered_untitled))/.test(key));
    expect(inEnglish.sort()).toEqual([...HISTORY_KEYS].sort());
  });
  it("fails the whole-catalogue check if any locale misses any English key or adds one", () => {
    for (const [lang, strings] of Object.entries(catalogues)) {
      expect(Object.keys(strings).sort(), lang).toEqual(Object.keys(en).sort());
    }
  });
});
