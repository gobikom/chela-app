import { describe, expect, it } from "vitest";
import en from "./en.json";
import th from "./th.json";

describe("i18n", () => {
  it("has every English string in Thai and none extra (AC7)", () => {
    expect(Object.keys(th).sort()).toEqual(Object.keys(en).sort());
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
