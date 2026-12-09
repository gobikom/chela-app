import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
const root = css.match(/:root\s*{([^}]*)}/)![1]!;

function token(name: string): [number, number, number] {
  const m = root.match(new RegExp(`--${name}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`));
  if (!m) throw new Error(`token --${name} missing`);
  return [Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100];
}
function luminance([h, s, l]: [number, number, number]) {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(f(0)) + 0.7152 * lin(f(8)) + 0.0722 * lin(f(4));
}
const ratio = (a: string, b: string) => {
  const [x, y] = [luminance(token(a)), luminance(token(b))].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

describe("theme contrast", () => {
  it("meets WCAG text contrast for muted text", () => {
    expect(ratio("muted", "panel")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("muted", "bg")).toBeGreaterThanOrEqual(4.5);
  });
  it("meets 3:1 non-text contrast for control borders", () => {
    expect(ratio("control-border", "panel")).toBeGreaterThanOrEqual(3);
    expect(ratio("control-border", "bg")).toBeGreaterThanOrEqual(3);
  });
  it("meets WCAG text contrast for body text on every surface", () => {
    for (const surface of ["bg", "panel", "raised"]) expect(ratio("fg", surface)).toBeGreaterThanOrEqual(4.5);
    expect(ratio("muted", "raised")).toBeGreaterThanOrEqual(4.5);
  });
  it("meets WCAG text contrast for the cyan accent and amber warnings", () => {
    expect(ratio("accent-fg", "accent")).toBeGreaterThanOrEqual(4.5);
    for (const surface of ["bg", "panel"]) {
      expect(ratio("accent", surface)).toBeGreaterThanOrEqual(4.5);
      expect(ratio("warn", surface)).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("meets 3:1 non-text contrast for control borders on raised surfaces", () => {
    expect(ratio("control-border", "raised")).toBeGreaterThanOrEqual(3);
  });
  it("loads no remote font or CDN and honours reduced motion", () => {
    expect(css + html).not.toMatch(/https?:\/\//);
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce/);
  });
});
