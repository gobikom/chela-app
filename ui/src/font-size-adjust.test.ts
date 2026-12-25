import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #493: each non-Latin language has its own font-size-adjust (a plain number, which WebKit has had since Safari 16.4); English has none, so it is unchanged.
const css = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
const adjust = (selector: string) => new RegExp(`${selector.replace(/[()]/g, "\\$&")} body,\\s*body${selector.replace(/[()]/g, "\\$&")} \\{\\s*font-size-adjust: ([0-9.]+);`).exec(css)?.[1];

describe("font-size-adjust per language (#493)", () => {
  it.each([":lang(th)", ":lang(ja)", ":lang(zh-Hans)"])("%s has a value between 0.4 and 0.6", (lang) => {
    const value = Number(adjust(lang));
    expect(value).toBeGreaterThan(0.4);
    expect(value).toBeLessThan(0.6);
  });
  it("form controls inherit it (their UA font shorthand would reset it)", () => {
    expect(/button,\s*input,\s*textarea,\s*select \{\s*font-size-adjust: inherit;/.test(css)).toBe(true);
  });
  it("is set to a number only for those three languages, so English keeps its own size", () => {
    expect(css.match(/font-size-adjust: [0-9.]+;/g)).toHaveLength(3);
    expect(css.match(/font-size-adjust:/g)).toHaveLength(4);
  });
});
