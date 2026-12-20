import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(process.cwd(), "..", path), "utf8");
const ds = (svg: string) => [...svg.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]!);
const glyph = ds(read("docs/brand/chela-glyph.svg"));

describe("claw geometry", () => {
  it("has the two reference paths", () => expect(glyph).toHaveLength(2));
  const copies: [string, string][] = [
    ["D1 ChelaMark.tsx", "ui/src/ui/ChelaMark.tsx"],
    ["D2 desktop/setup/index.html", "desktop/setup/index.html"],
    ["D3 favicon-dark.svg", "ui/public/favicon-dark.svg"],
    ["D3 favicon-light.svg", "ui/public/favicon-light.svg"],
    ["docs/brand dark master", "docs/brand/chela-mark-dark.svg"],
    ["docs/brand light master", "docs/brand/chela-mark-light.svg"],
  ];
  it.each(copies)("%s equals docs/brand/chela-glyph.svg", (_name, file) => {
    const src = read(file);
    for (const d of glyph) expect(src).toContain(d);
  });
});

type Rgb = [number, number, number];
const hex = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as Rgb;
const lum = (c: Rgb) => {
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
};
const contrast = (a: Rgb, b: Rgb) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};
const blend = (fg: Rgb, bg: Rgb, a: number): Rgb => fg.map((v, i) => v * a + bg[i]! * (1 - a)) as Rgb;

const css = read("desktop/setup/tokens.css");
const block = (re: RegExp) => css.match(re)![1]!;
const palettes = {
  dark: block(/:root\s*{([^}]*)}/),
  light: block(/:root\[data-theme="light"\]\s*{([^}]*)}/),
  systemLight: block(/@media \(prefers-color-scheme: light\)\s*{\s*:root:not\(\[data-theme="dark"\]\)\s*{([^}]*)}/),
};
function hslToRgb(h: number, s: number, l: number): Rgb {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}
const tok = (p: string, name: string): Rgb => {
  const m = p.match(new RegExp(`--${name}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`))!;
  return hslToRgb(Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100);
};
const opacity = (p: string) => Number(p.match(/--mark-finger:\s*([\d.]+)/)![1]);
const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.02);

describe("mark contrast (WCAG 1.4.11, 3:1)", () => {
  it.each(Object.entries(palettes))("%s palette: ink and finger vs tile, ink vs page", (name, p) => {
    const tile = tok(p, "mark-tile");
    const ink = tok(p, "mark-ink");
    const inkOnTile = contrast(ink, tile);
    const finger = contrast(blend(ink, tile, opacity(p)), tile);
    expect(inkOnTile).toBeGreaterThanOrEqual(3);
    expect(finger).toBeGreaterThanOrEqual(3);
    expect(contrast(ink, tok(p, "bg"))).toBeGreaterThanOrEqual(3);
  });

  it("keeps the system-light block identical to the light block", () => {
    for (const n of ["mark-tile", "mark-ink"]) expect(tok(palettes.systemLight, n)).toEqual(tok(palettes.light, n));
    expect(opacity(palettes.systemLight)).toBe(opacity(palettes.light));
  });

  it.each(["dark", "light"] as const)("%s: the tile-less in-app mark (ink and finger) is 3:1 on every surface (#375)", (name) => {
    const p = palettes[name];
    const ink = tok(p, "mark-ink");
    for (const surface of ["bg", "panel", "card", "raised"]) {
      expect(contrast(ink, tok(p, surface)), `ink on ${surface}`).toBeGreaterThanOrEqual(3);
      expect(contrast(blend(ink, tok(p, surface), opacity(p)), tok(p, surface)), `finger on ${surface}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("matches the master SVG colours and finger opacity", () => {
    const dark = read("docs/brand/chela-mark-dark.svg");
    const light = read("docs/brand/chela-mark-light.svg");
    expect(light).toContain('stroke-opacity=".9"');
    expect(opacity(palettes.light)).toBe(0.9);
    expect(opacity(palettes.dark)).toBe(0.55);
    near(contrast(hex("#22d3ee"), hex("#0e1a22")), contrast(tok(palettes.dark, "mark-ink"), tok(palettes.dark, "mark-tile")));
    near(contrast(hex("#0c7d94"), hex("#e6f7fb")), contrast(tok(palettes.light, "mark-ink"), tok(palettes.light, "mark-tile")));
    expect(dark).toContain("#22d3ee");
    expect(light).toContain("#0c7d94");
    expect(dark).toContain("#0e1a22");
    expect(light).toContain("#e6f7fb");
  });
});
