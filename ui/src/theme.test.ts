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
type Rgb = [number, number, number];
function rgb([h, s, l]: [number, number, number]): Rgb {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}
const luminanceOf = (c: Rgb) => {
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
};
const contrast = (a: Rgb, b: Rgb) => {
  const [x, y] = [luminanceOf(a), luminanceOf(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};
const ratio = (a: string, b: string) => contrast(rgb(token(a)), rgb(token(b)));
/** `fg` at `alpha` composited over the solid token `bg` (what a `bg-fg/10` tint paints on that surface). */
const over = (fg: string, alpha: number, bg: string): Rgb => {
  const f = rgb(token(fg));
  const b = rgb(token(bg));
  return [0, 1, 2].map((i) => f[i]! * alpha + b[i]! * (1 - alpha)) as Rgb;
};
const SURFACES = ["bg", "panel", "raised"];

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
  it("meets 4.5:1 for every text colour used on every solid surface", () => {
    for (const text of ["fg", "muted", "accent", "warn"]) {
      for (const surface of SURFACES) expect(ratio(text, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("meets 4.5:1 for text on alpha-tinted chips and the selected-radio card", () => {
    for (const surface of SURFACES) {
      // Attention chip, rail current item (bg-accent/10) and the amber chip (bg-warn/10).
      expect(contrast(rgb(token("accent")), over("accent", 0.1, surface)), `accent on accent/10 over ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(rgb(token("warn")), over("warn", 0.1, surface)), `warn on warn/10 over ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    // Selected radio card (bg-accent/5) sits on a panel.
    expect(contrast(rgb(token("muted")), over("accent", 0.05, "panel"))).toBeGreaterThanOrEqual(4.5);
  });
  it("keeps a 3:1 selected-tab cue: the accent bar against the raised tab background (F1)", () => {
    expect(ratio("accent", "raised")).toBeGreaterThanOrEqual(3);
    // The tab background alone is not a cue (1.15:1): the bar and the weight must carry the state.
    expect(ratio("raised", "bg")).toBeLessThan(3);
  });
  it("keeps decorative chip borders and the disabled rail item as measured (AC3)", () => {
    // Decorative: the chip carries a text label, so its border is not the only cue (warn/40 and accent/40 over raised).
    for (const tint of ["warn", "accent"]) {
      const border = contrast(over(tint, 0.4, "raised"), rgb(token("raised")));
      expect(border, `${tint}/40 border vs raised`).toBeGreaterThanOrEqual(2.4);
    }
    // Disabled rail item: muted at opacity 60 over bg. Inactive controls are exempt from 1.4.3, but it must stay readable.
    const disabled = contrast(over("muted", 0.6, "bg"), rgb(token("bg")));
    expect(disabled).toBeGreaterThanOrEqual(3);
  });
  it("keeps the focus ring (accent) at 3:1 on every surface", () => {
    for (const surface of SURFACES) expect(ratio("accent", surface)).toBeGreaterThanOrEqual(3);
  });
  it("resets letter-spacing for Thai so section headings keep their vowels and tone marks attached (F4)", () => {
    expect(css).toMatch(/:lang\(th\)\s+\.tracking-wide\s*{\s*letter-spacing:\s*normal/);
  });
  it("loads no remote font or CDN and honours reduced motion", () => {
    expect(css + html).not.toMatch(/https?:\/\//);
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce/);
  });
});
