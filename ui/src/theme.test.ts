import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
const dark = css.match(/:root\s*{([^}]*)}/)![1]!;
const light = css.match(/:root\[data-theme="light"\]\s*{([^}]*)}/)![1]!;
const systemLight = css.match(/@media \(prefers-color-scheme: light\)\s*{\s*:root:not\(\[data-theme="dark"\]\)\s*{([^}]*)}/)![1]!;

function token(palette: string, name: string): [number, number, number] {
  const m = palette.match(new RegExp(`--${name}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`));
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
const SURFACES = ["bg", "panel", "raised"];

it("pins exactly one inline stylesheet to its SHA-256 in the bridge's style-src", () => {
  const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)];
  expect(styles).toHaveLength(1);
  const digest = createHash("sha256").update(styles[0]![1]!, "utf8").digest("base64");
  const headers = readFileSync(resolve(process.cwd(), "../bridge/src/server/headers.rs"), "utf8");
  expect(headers.match(/'sha256-[A-Za-z0-9+/]{43}='/g)).toEqual([`'sha256-${digest}'`]);
  expect(headers).toContain("style-src 'self' {INLINE_STYLE_HASH};");
});

it("gives the checked Theme option a system-color border in forced colors without focus or hover", () => {
  expect(css).toMatch(/@media \(forced-colors: active\)\s*{\s*\.theme-option:has\(input:checked\)\s*{\s*border-color: Highlight;/);
});

it("keeps the selected segment and task tab visible in forced colors with system-color borders", () => {
  expect(css).toMatch(/\.seg-option\[aria-pressed="true"\]\s*{\s*border-color: Highlight;/);
  expect(css).toMatch(/\.task-tab\[aria-selected="true"\]\s*{\s*border-bottom-color: Highlight;/);
});

it("uses scale-aware font sizes for text (decorative glyphs use named text-icon-* sizes)", () => {
  const src = resolve(process.cwd(), "src");
  const offenders = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
    .filter((file) => /text-\[[0-9.]+px\]/.test(readFileSync(resolve(src, file), "utf8")));
  expect(offenders).toEqual([]);
});

it("uses identical light tokens for explicit Light and System on a light OS", () => {
  expect(systemLight.replace(/\s+/g, " ").trim()).toBe(light.replace(/\s+/g, " ").trim());
});

it("keeps the dark v6 hex values (P0-13)", () => {
  const hex = (name: string) => rgb(token(dark, name)).map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
  expect(hex("muted")).toBe("a8a8a1");
  expect(hex("dim")).toBe("9c9c95");
  expect(hex("accent-t")).toBe("67e8f9");
  expect(hex("bg")).toBe("0c0c0c");
});

describe.each([["dark", dark], ["light", light]])("%s theme contrast", (_name, palette) => {
  const color = (name: string) => rgb(token(palette, name));
  const ratio = (a: string, b: string) => contrast(color(a), color(b));
  /** Composite a tinted token over a solid surface. */
  const over = (fg: string, alpha: number, bg: string): Rgb => {
    const f = color(fg);
    const b = color(bg);
    return [0, 1, 2].map((i) => f[i]! * alpha + b[i]! * (1 - alpha)) as Rgb;
  };
  it("meets 4.5:1 for the v6 secondary tokens on every surface, tab states and chips included", () => {
    for (const text of ["text2", "dim", "accent-t", "ok", "bad"]) {
      for (const surface of [...SURFACES, "card", "ctl", "ctl-h"]) expect(ratio(text, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(ratio("muted", "ctl-h")).toBeGreaterThanOrEqual(4.5);
    // Status icon tints (tab): text over its own 12-14% tint on the selected-tab surface.
    for (const [text, alpha] of [["warn", 0.12], ["accent-t", 0.12], ["ok", 0.12], ["bad", 0.14]] as const) {
      expect(contrast(color(text), over(text, alpha, "ctl-h")), `${text} icon on tint`).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("meets WCAG text contrast for muted text", () => {
    expect(ratio("muted", "panel")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("muted", "bg")).toBeGreaterThanOrEqual(4.5);
  });
  it("meets 3:1 non-text contrast for control borders", () => {
    expect(ratio("control-border", "panel")).toBeGreaterThanOrEqual(3);
    expect(ratio("control-border", "bg")).toBeGreaterThanOrEqual(3);
    expect(contrast(color("control-border"), over("warn", 0.12, "bg"))).toBeGreaterThanOrEqual(3);
  });
  /** An `H S% L% / a` or `H S% L%` token composited over a solid colour. */
  const tinted = (name: string, base: Rgb): Rgb => {
    const m = palette.match(new RegExp(`--${name}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%(?:\\s*/\\s*([\\d.]+))?`));
    if (!m) throw new Error(`token --${name} missing`);
    const alpha = m[4] === undefined ? 1 : Number(m[4]);
    const f = rgb([Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100]);
    return [0, 1, 2].map((i) => f[i]! * alpha + base[i]! * (1 - alpha)) as Rgb;
  };
  it("keeps the off switch track at 3:1 against the card, with the white thumb readable on it (#368)", () => {
    const track = tinted("switch-off", color("card"));
    expect(contrast(track, color("card"))).toBeGreaterThanOrEqual(3);
    expect(contrast([1, 1, 1], track)).toBeGreaterThanOrEqual(3);
  });
  it("keeps selected and unselected segment text readable and the pill distinct from its track (#368)", () => {
    const track = tinted("seg-track", color("card"));
    const pill = tinted("seg-pill", track);
    // Selected label on the accent pill (1.4.3) and the pill against the unselected track (1.4.11).
    expect(contrast(color("seg-pill-fg"), pill)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color("muted"), track)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(pill, track)).toBeGreaterThanOrEqual(3);
    for (const surface of [...SURFACES, "ctl"]) {
      const onSurface = tinted("seg-track", color(surface));
      expect(contrast(tinted("seg-pill", onSurface), onSurface), `pill vs track on ${surface}`).toBeGreaterThanOrEqual(3);
    }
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
      expect(contrast(color("accent"), over("accent", 0.1, surface)), `accent on accent/10 over ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color("warn"), over("warn", 0.1, surface)), `warn on warn/10 over ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color("fg"), over("warn", 0.3, surface)), `find mark on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    // Selected radio card (bg-accent/5) sits on a panel.
    expect(contrast(color("muted"), over("accent", 0.05, "panel"))).toBeGreaterThanOrEqual(4.5);
  });
  it("keeps a 3:1 selected-tab cue: the accent bar against the raised tab background (F1)", () => {
    expect(ratio("accent", "raised")).toBeGreaterThanOrEqual(3);
    // The tab background alone is not a cue (1.15:1): the bar and the weight must carry the state.
    expect(ratio("raised", "bg")).toBeLessThan(3);
  });
  it("keeps decorative chip borders and the disabled rail item as measured (AC3)", () => {
    // Decorative outlines are stronger on white; their labels and selection cues carry the meaning.
    const opacity = Number(palette.match(/--signal-border-opacity:\s*([\d.]+);/)?.[1]);
    for (const tint of ["warn", "accent"]) {
      const border = contrast(over(tint, opacity, "raised"), color("raised"));
      expect(border, `${tint} border vs raised`).toBeGreaterThanOrEqual(2.4);
    }
    // Disabled rail item: muted at opacity 60 over bg. Inactive controls are exempt from 1.4.3, but it must stay readable.
    const disabled = contrast(over("muted", 0.6, "bg"), color("bg"));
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
