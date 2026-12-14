import { describe, expect, it } from "vitest";
import { SETUP_CODES } from "../bridge/management";
import en from "./en.json";
import th from "./th.json";

describe("i18n", () => {
  it("has every English string in Thai and none extra (AC7)", () => {
    expect(Object.keys(th).sort()).toEqual(Object.keys(en).sort());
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
  it("has no empty string and the same {{placeholders}} in both languages", () => {
    const holes = (s: string) => (s.match(/{{\w+}}/g) ?? []).sort();
    for (const [key, value] of Object.entries(en)) {
      const thai = (th as Record<string, string>)[key]!;
      expect(value.length, key).toBeGreaterThan(0);
      expect(thai.length, key).toBeGreaterThan(0);
      expect(holes(thai), key).toEqual(holes(value));
    }
  });
  it("writes the product name in lowercase: chela, never Chela or CHELA", () => {
    for (const [key, value] of [...Object.entries(en), ...Object.entries(th)]) expect(value, key).not.toMatch(/Chela|CHELA/);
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
    const start = script.indexOf("th: {");
    const thai = script.slice(start, script.indexOf("\n    }", start));
    expect(thai.length).toBeLessThan(script.length);
    for (const word of [/ตัวเชื่อมต่อ/, /อ่านอย่างเดียว/, /ลงชื่อเข้าใช้/, /อนุมัติ/, /เทอร์มินัล/, /Chela|CHELA/]) expect(thai).not.toMatch(word);
    // The uppercase label style would print "โปรแกรม CHELA" in Thai.
    expect(css).toMatch(/html\[lang=th\] \.lbl \{[^}]*text-transform: none/);
  });
  it("self-hosts the Thai font (no CDN)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const main = readFileSync(resolve(process.cwd(), "src/main.tsx"), "utf8");
    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    expect(main).toContain("@fontsource/noto-sans-thai");
    expect(html).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
  });
  it("keeps <html lang> in step with the language", async () => {
    const { default: i18n } = await import("./index");
    await i18n.changeLanguage("th");
    expect(document.documentElement.lang).toBe("th");
    await i18n.changeLanguage("en");
    expect(document.documentElement.lang).toBe("en");
  });
});
