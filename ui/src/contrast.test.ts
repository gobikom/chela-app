import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #375: the colour tokens (desktop/setup/tokens.css, shared with the setup window) against the owner-approved mockup:
// every colour pinned to the mockup hex, then every mockup contrast chip measured in both themes with the mockup's own
// recipe (`name@alpha` = token at an alpha, `a>b>c` = composited over an opaque first layer).
const tokensCss = readFileSync(resolve(process.cwd(), "../desktop/setup/tokens.css"), "utf8");
const BLOCKS = {
  dark: tokensCss.match(/:root\s*{([^}]*)}/)![1]!,
  light: tokensCss.match(/:root\[data-theme="light"\]\s*{([^}]*)}/)![1]!,
};
const THEMES = ["dark", "light"] as const;
type Theme = (typeof THEMES)[number];
type Rgba = [number, number, number, number];

const CSS_NAME: Record<string, string> = { control: "control-border" };
/** The one declaration of `--name` in a block; a second one would make the parsed value differ from what CSS applies (the last wins). */
function declaration(theme: Theme, name: string, value: string): RegExpMatchArray {
  const all = [...BLOCKS[theme].matchAll(new RegExp(`--${name}:\\s*${value}`, "g"))];
  if (all.length !== 1) throw new Error(`token --${name} must be declared exactly once in ${theme}, found ${all.length}`);
  return all[0]!;
}
/** Solid and alpha tokens (`H S% L%` with an optional `/ a`) as 0-255 rgb plus alpha. */
function color(theme: Theme, name: string): Rgba {
  const m = declaration(theme, CSS_NAME[name] ?? name, "([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%(?:\\s*/\\s*([\\d.]+))?");
  const [h, s, l] = [Number(m[1]), Number(m[2]) / 100, Number(m[3]) / 100];
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
  };
  return [f(0), f(8), f(4), m[4] === undefined ? 1 : Number(m[4])];
}
const number = (theme: Theme, name: string) => Number(declaration(theme, name, "([\\d.]+);")[1]);
const ALPHAS: Record<string, (theme: Theme) => number> = {
  tint: (t) => number(t, "tint"),
  sbo: (t) => number(t, "signal-border-opacity"),
  finger: (t) => number(t, "mark-finger"),
};

const over = (top: Rgba, base: Rgba): Rgba => [0, 1, 2].map((i) => top[i]! * top[3] + base[i]! * (1 - top[3])).concat(1) as Rgba;
function layer(theme: Theme, spec: string): Rgba {
  const [name, alpha] = spec.split("@") as [string, string | undefined];
  const c: Rgba = name.startsWith("#") ? ([1, 3, 5].map((i) => parseInt(name.slice(i, i + 2), 16)).concat(1) as Rgba) : color(theme, name);
  if (alpha !== undefined) c[3] *= ALPHAS[alpha] ? ALPHAS[alpha]!(theme) : Number(alpha);
  return c;
}
/** `a>b>c`: the first layer is opaque, each next one is composited over the result. */
function flat(theme: Theme, chain: string): Rgba {
  const [first, ...rest] = chain.split(">") as [string, ...string[]];
  let base = layer(theme, first);
  base[3] = 1;
  for (const spec of rest) base = over(layer(theme, spec), base);
  return base;
}
const luminance = (c: Rgba) => {
  const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
};
const ratio = (a: Rgba, b: Rgba) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};
const measure = (theme: Theme, fg: string, bg: string) => {
  const base = flat(theme, bg);
  return ratio(over(layer(theme, fg), base), base);
};

// Mockup `T` colours (v5): hex, or [r, g, b, alpha] for the line tokens.
const PIN: Record<Theme, Record<string, string | Rgba>> = {
  dark: {
    bg: "#0c0c0c", panel: "#121212", card: "#181818", raised: "#202020", ctl: "#1d1d1d", "ctl-h": "#262626",
    fg: "#f5f5f2", text2: "#d2d2cc", muted: "#a8a8a1", dim: "#9c9c95",
    line: [255, 255, 255, 0.08], "line-subtle": [255, 255, 255, 0.14], "line-card": [255, 255, 255, 0.05], "line-row": [255, 255, 255, 0.06], control: "#707070",
    accent: "#22d3ee", "accent-h": "#4fdcf1", "accent-fg": "#03242b", ring: "#22d3ee", "accent-t": "#67e8f9",
    "seg-track": [255, 255, 255, 0.07], "seg-pill": "#22d3ee", "seg-pill-fg": "#03242b",
    warn: "#ffb020", bad: "#ff7a7f", ok: "#7ee08a", info: "#67e8f9", "mark-tile": "#0e1a22", "mark-ink": "#22d3ee",
  },
  light: {
    bg: "#fafaf8", panel: "#f3f3f0", card: "#ffffff", raised: "#ffffff", ctl: "#eeeeea", "ctl-h": "#e5e5e0",
    fg: "#161614", text2: "#3b3b36", muted: "#494943", dim: "#63635c",
    line: [0, 0, 0, 0.08], "line-subtle": [0, 0, 0, 0.16], "line-card": [0, 0, 0, 0.05], "line-row": [0, 0, 0, 0.06], control: "#82827b",
    accent: "#22d3ee", "accent-h": "#4fdcf1", "accent-fg": "#03242b", ring: "#0c7d94", "accent-t": "#155e75",
    "seg-track": [0, 0, 0, 0.06], "seg-pill": "#22d3ee", "seg-pill-fg": "#03242b",
    warn: "#8c4300", bad: "#a01f25", ok: "#17652f", info: "#155e75", "mark-tile": "#e6f7fb", "mark-ink": "#0c7d94",
  },
};
const toRgba = (v: string | Rgba): Rgba => (typeof v === "string" ? [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16)).concat(1) as Rgba : v);

describe.each(THEMES)("%s tokens match the mockup", (theme) => {
  it.each(Object.entries(PIN[theme]))("--%s", (name, expected) => {
    const [er, eg, eb, ea] = toRgba(expected);
    const [r, g, b, a] = color(theme, name);
    expect(Math.abs(r - er), "red").toBeLessThanOrEqual(1);
    expect(Math.abs(g - eg), "green").toBeLessThanOrEqual(1);
    expect(Math.abs(b - eb), "blue").toBeLessThanOrEqual(1);
    expect(a).toBeCloseTo(ea, 5);
  });
  it("keeps the numeric tokens", () => {
    expect(ALPHAS.tint!(theme)).toBe(theme === "dark" ? 0.12 : 0.1);
    expect(ALPHAS.sbo!(theme)).toBe(theme === "dark" ? 0.4 : 0.6);
  });
});

it.each(THEMES)("declares each %s token once", (theme) => {
  const names = [...BLOCKS[theme].matchAll(/^\s*--([\w-]+):/gm)].map((m) => m[1]!);
  expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
});

it("uses the same cyan accent fill and fill text in both themes", () => {
  for (const name of ["accent", "accent-h", "accent-fg", "seg-pill", "seg-pill-fg"]) expect(color("dark", name)).toEqual(color("light", name));
  expect(color("dark", "ring")).not.toEqual(color("light", "ring"));
});

// kind|fg|bg|label. t = text 4.5:1, u = non-text / focus 3:1; thin (hairline), d (decorative) and x (disabled) are measured, not gated.
const CHIPS = [
  "t|accent-fg|card>accent|primary label",
  "t|accent-fg|card>accent-h|primary hover",
  "t|fg|card>ctl|secondary label",
  "t|fg|card>ctl-h|secondary hover",
  "thin|line-subtle|card|secondary border",
  "t|muted|card|ghost label",
  "t|fg|card>ctl-h|ghost hover",
  "t|bad|card>ctl|danger label",
  "u|ring|card|focus ring/card",
  "u|ring|bg|focus ring/bg",
  "u|ring|raised|focus ring/raised",
  "u|ring|panel|focus ring/panel",
  "u|accent-fg|accent|primary focus (inner ring)",
  "u|ring|card|ghost focus (inset)",
  "x|accent-fg@.5|card>accent@.5|disabled primary",
  "u|control|card|control border/card",
  "thin|line-subtle|bg|line-subtle/bg",
  "t|muted|card>ctl|muted label on ctl",
  "u|muted|card|icon/card",
  "u|fg|card>ctl-h|icon hover",
  "t|fg|card>ctl|field text",
  "t|dim|card>ctl|placeholder",
  "t|dim|card>ctl-h|placeholder hover",
  "u|control|bg|field border/bg",
  "u|control|card>ctl|field border/own fill",
  "u|muted|card>ctl|chevron",
  "u|ring|bg>seg-track|pill edge vs track",
  "u|ring|bg>seg-track|seg focus inset ring (unselected)",
  "u|ring|card>seg-track|seg focus inset ring (unselected, Settings card)",
  "u|seg-pill-fg|seg-pill|seg focus inset ring (selected)",
  "t|seg-pill-fg|seg-pill|pill label",
  "t|muted|bg>seg-track|unselected seg label",
  "t|fg|bg>seg-track|seg hover label",
  "t|warn|card>warn@tint|warn title",
  "u|warn|card>warn@tint|warn icon",
  "t|fg|card>warn@tint|warn body",
  "t|bad|card>bad@tint|bad title",
  "t|fg|card>bad@tint|bad body",
  "t|info|card>info@tint|info text/icon",
  "t|fg|card>info@tint|info body",
  "d|warn@sbo|card|warn border",
  "t|warn|bg>warn@tint|warn on bg (strip)",
  // Badge tone "caution" (the "Allow all" chip): on the tab strip and page, a sidebar row, a card and a popover.
  "t|warn|bg>warn@.12|caution badge on the page",
  "t|warn|panel>warn@.12|caution badge in the sidebar / tab strip",
  "t|warn|card>warn@.12|caution badge in a card",
  "t|warn|raised>warn@.12|caution badge in a popover",
  "t|warn|ctl>warn@.12|caution badge on a hovered row",
  "t|accent-t|card>accent@.12|accent badge",
  "t|text2|card>ctl-h|neutral badge",
  "t|dim|card>ctl-h|inert badge",
  "t|ok|card>ok@tint|ok badge",
  "t|accent-fg|accent|count badge",
  "t|accent-t|bg>accent@.12|accent badge on bg",
  "t|fg|bg|selected tab label",
  "t|muted|bg|unselected tab",
  "u|ring|bg|underline/bg",
  "u|ring|panel|underline/panel",
  "t|muted|panel|task tab unselected",
  "t|fg|panel|task tab hover",
  "t|dim|panel|task # (dim)",
  "t|fg|raised|menu item",
  "t|fg|raised>ctl-h|menu hover",
  "t|bad|raised|menu danger item",
  "t|muted|raised|dialog body and model menu notes",
  "t|text2|raised|model menu token counts",
  "t|text2|panel|summary result in the chat dock",
  "t|warn|panel|summary warning in the chat dock",
  "u|warn|bg|Allow all icon in the folder bar",
  "u|warn|card|Allow all icon on a Home row",
  "u|warn|panel|Allow all icon in a tab or Recent row",
  "u|warn|ctl|Allow all icon on hover",
  "u|warn|ctl-h|Allow all icon on a selected row",
  "t|warn|bg|summary warning on the single-chat page",
  "d|line-subtle|bg|menu edge",
  "t|muted|card|path/card",
  "u|mark-ink|mark-tile|mark ink/tile",
  "u|mark-ink@finger|mark-tile|mark finger/tile",
  "u|mark-ink|bg|mark ink/bg",
  "t|muted|bg|subtitle / lang ghost",
  // PR1 additions (not in the mockup): the on-switch (ASSUME-2), the radio dot, and a tinted badge on a raised surface.
  "u|switch-on|card|switch on track/card",
  "u|switch-on-thumb|switch-on|switch on thumb/track",
  "u|ring|card|radio dot/card",
  "t|accent-t|raised>accent@.12|accent badge on raised",
  // PR2 additions: Button / IconButton focus on hover and on tinted notices.
  "u|accent-fg|accent-h|primary focus inner ring on hover",
  "u|ring|card>ctl-h|ghost / icon focus inset on its hover fill",
  "u|ring|card>ctl|secondary focus border vs its own fill",
  "u|ring|card>warn@tint|focus on a warn notice",
  "u|ring|bg>warn@.12|focus on the prefs-reset warn strip (bg-warn/[.12])",
  "u|ring|bg>warn@.08|focus on the not-sent card",
  "t|muted|card>warn@tint|ghost label on a warn notice",
  "thin|line-subtle|card>ctl|secondary border vs its own fill",
  // PR2 review: an aria-disabled button stays focusable, so it recolours instead of dimming and the ring keeps its contrast.
  "u|ring|raised>ctl|disabled primary focus border vs its ctl fill (dialog footer)",
  "u|ring|bg>ctl|disabled primary focus border vs its ctl fill (page)",
  "u|ring|raised|disabled ghost / icon focus inset ring on a dialog",
  "u|ring|bg|disabled ghost / icon focus inset ring on the page",
  "t|muted|raised>ctl|disabled primary / secondary label on its ctl fill",
  // The aria-disabled primary keeps its line-subtle edge at rest; on focus it takes the secondary recipe (border = ring + 1px ring outside),
  // so the ring is never next to that edge: it touches its own ctl fill (inside) and the surface behind (outside).
  "u|ring|card>ctl|disabled primary focus border vs its ctl fill (card)",
  "u|ring|panel>ctl|disabled primary focus border vs its ctl fill (panel)",
  "u|ring|card|disabled primary focus edge vs a card",
  "u|ring|panel|disabled primary focus edge vs a panel",
  "thin|ctl|raised|disabled primary fill vs a dialog (reported)",
  "thin|ctl|bg|disabled primary fill vs the page (reported)",
  "thin|ctl|card|disabled primary fill vs a card (reported)",
  "t|dim|raised|disabled ghost / icon label",
  // PR3 additions: Field / Select. Focus = border ring + 1px ring edge; aria-invalid = warn border (+ warn edge when focused).
  "u|warn|card>ctl|invalid field border vs its own fill",
  "u|warn|raised|invalid field border / warn edge vs a dialog or popover",
  "u|warn|card|invalid field border vs a card",
  "u|warn|bg|invalid field border vs the page",
  "u|warn|panel|invalid field border vs a panel",
  "t|warn|raised|field error text in a dialog",
  "u|ring|raised>ctl|field focus border vs its own fill (dialog)",
  "u|ring|raised|field focus edge vs a dialog or popover",
  "u|control|raised>ctl|field rest border vs its own fill (popover)",
  // PR4a (#410): card buttons on tinted cards, the bot chip tint, the selected bot card, and dimmed disabled card content.
  "u|ring|bg>bad@.09|secondary focus edge on the error card (page)",
  "u|ring|panel>bad@.09|secondary focus edge on the error card (panel)",
  "u|ring|bg>warn@.06|focus on the approval card (page)",
  "u|ring|panel>warn@.06|focus on the approval card (panel)",
  "u|ring|ctl>accent@.08|bot chip clear inset ring on the bot chip tint",
  "u|ring|card|selected bot card focus border vs its rendered surface (bg-card wins over the tint)",
  "x|fg@.6|card|aria-disabled card content (reported)",
  // Deny (danger variant): red label on its own ctl fill, at rest, on hover, and muted when aria-disabled.
  "t|bad|ctl|Deny label (danger) at rest",
  "t|bad|ctl-h|Deny label (danger) on hover",
  "t|muted|ctl|Deny label (danger), aria-disabled",
  // Disabled chips (aria-disabled:text-muted) on the chip group (bg), the composer box (ctl), and the bot chip tint; no hover fill.
  "t|muted|bg|disabled chip label in the chip group",
  "t|muted|ctl|disabled chip label in the composer box",
  "x|dim|ctl>accent@.08|disabled bot chip × glyph on its tint (reported)",
  // Task rows: the inset ring on the list surface and on its hover fill.
  "u|ring|card|task row inset ring on the list surface",
  "u|ring|ctl|task row inset ring on its hover fill",
  // PR5 additions: Notice (tint var(--tint) + tone edge @ sbo + fg body, tone icon / title) on the page and in a task; Badge on its surfaces.
  "t|fg|bg>warn@tint|warn notice body on the page",
  "t|fg|panel>warn@tint|warn notice body in a task",
  "t|warn|panel>warn@tint|warn notice icon / title in a task",
  "t|text2|bg>warn@tint|secondary line in a warn notice",
  "t|muted|bg>warn@tint|muted line in a warn notice (page)",
  "t|muted|panel>warn@tint|muted line in a warn notice (task)",
  "t|fg|bg>bad@tint|bad notice body (page)",
  "t|fg|panel>bad@tint|bad notice body (task)",
  "t|bad|bg>bad@tint|bad notice icon / title (page)",
  "t|bad|panel>bad@tint|bad notice icon / title (task)",
  "t|fg|bg>info@tint|info notice body (page)",
  "t|fg|panel>info@tint|info notice body (task)",
  "t|info|bg>info@tint|info notice icon / title (page)",
  "t|info|panel>info@tint|info notice icon / title (task)",
  "d|warn@sbo|bg|warn notice edge (page)",
  "d|warn@sbo|panel|warn notice edge (task)",
  "d|bad@sbo|bg|bad notice edge (page)",
  "d|bad@sbo|panel|bad notice edge (task)",
  "d|info@sbo|bg|info notice edge (page)",
  "d|info@sbo|panel|info notice edge (task)",
  "u|ring|bg>warn@tint|focus edge of a button in a warn notice (page)",
  "u|ring|panel>warn@tint|focus edge of a button in a warn notice (task)",
  "u|ring|bg>bad@tint|focus edge in a bad notice (page)",
  "u|ring|panel>bad@tint|focus edge in a bad notice (task)",
  "u|ring|bg>info@tint|focus edge in an info notice (page)",
  "u|ring|panel>info@tint|focus edge in an info notice (task)",
  "t|accent-t|panel>accent@.12|accent badge on a panel",
  "t|accent-t|ctl-h>accent@.12|accent badge on a selected row",
  "t|accent-t|ctl>accent@.12|accent badge on a hovered row",
  "t|text2|raised>ctl-h|neutral badge on raised",
  "t|warn|card>warn@.12|warn badge",
  "t|warn|card>warn@.06>warn@.12|warn badge on the approval card (card)",
  "t|warn|panel>warn@.06>warn@.12|warn badge on the approval card (panel)",
  "t|bad|bg>bad@.14|bad badge (header offline)",
  // Setup page (#387, #431): the install link, the status lines and the step numbers sit on the page, not on a card.
  "t|accent-t|bg|setup install link on the page",
  "t|accent-t|bg>ctl-h|setup install link on its hover fill",
  "t|ok|bg|setup ok line",
  "t|bad|bg|setup error line",
  "t|text2|bg|setup step number",
  "u|ring|bg>ctl-h|focus on a ghost link's hover fill (page)",
  // #468 NavItem (the sidebar rows, on the panel): idle, hover, current (ctl-h fill) and focus.
  "t|text2|panel|nav item idle",
  "t|fg|panel>ctl|nav item hover",
  "t|fg|panel>ctl-h|nav item current",
  "u|ring|panel>ctl-h|nav item focus inset ring on the current row",
  "u|ring|panel>ctl|nav item focus inset ring on hover",
  "t|accent-fg|accent|nav item count badge",
  "t|muted|panel|nav item key hint",
  "t|text2|panel>ctl|nav item idle on hover",
  // #492 Checkbox: the unchecked edge on its own fill and on the surfaces it sits on; the checked fill on the card, and the tick on that fill
  // (the same pair as the switch thumb, repeated so the checkbox is covered on its own); the focus edge (ring) on the card and on its checked fill.
  "u|control|card>ctl|checkbox edge/its fill",
  "u|control|card|checkbox edge/card",
  "u|control|bg|checkbox edge/page",
  "u|control|panel|checkbox edge/panel",
  "u|switch-on|card|checkbox checked/card",
  "u|switch-on-thumb|switch-on|checkbox tick/fill",
  "u|ring|card|checkbox focus edge/card",
];
const NEED: Record<string, number> = { t: 4.5, u: 3 };

describe.each(THEMES)("%s contrast chips", (theme) => {
  it.each(CHIPS.map((row) => row.split("|") as [string, string, string, string]))("%s %s on %s (%s)", (kind, fg, bg) => {
    const r = measure(theme, fg, bg);
    if (NEED[kind] === undefined) expect(r, `${kind} chip is only reported`).toBeGreaterThan(1);
    else expect(r).toBeGreaterThanOrEqual(NEED[kind]!);
  });

  // Checks the retired theme.test.ts block made that no chip repeats: every text colour on every surface, the off switch and
  // pill track, the signal borders and the disabled rail item.
  const SURFACES = ["bg", "panel", "raised", "card", "ctl", "ctl-h"];
  it("meets 4.5:1 for body and secondary text on every surface", () => {
    for (const text of ["fg", "text2", "dim", "accent-t", "ok", "bad"]) {
      for (const surface of SURFACES) expect(measure(theme, text, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const text of ["muted", "warn"]) for (const surface of ["bg", "panel", "raised"]) expect(measure(theme, text, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    expect(measure(theme, "muted", "ctl-h")).toBeGreaterThanOrEqual(4.5);
    expect(measure(theme, "accent-fg", "accent")).toBeGreaterThanOrEqual(4.5);
  });
  it("meets 4.5:1 for status text on its own tint and 3:1 for control borders", () => {
    for (const tone of ["warn", "accent-t", "ok", "bad"]) expect(measure(theme, tone, `ctl-h>${tone}@.12`), `${tone} on tint`).toBeGreaterThanOrEqual(4.5);
    for (const surface of ["bg", "panel", "raised"]) {
      expect(measure(theme, "control", surface), `control on ${surface}`).toBeGreaterThanOrEqual(3);
      expect(measure(theme, "warn", `${surface}>warn@tint`), `warn on tint over ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(measure(theme, "accent-t", `${surface}>accent@.12`), `accent-t on tint over ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(measure(theme, "fg", `${surface}>warn@.3`), `find mark on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(measure(theme, "control", "bg>warn@.12")).toBeGreaterThanOrEqual(3);
  });
  it("keeps the off switch at 3:1 with a white thumb readable, and the pill's ring edge distinct from its track (#368)", () => {
    expect(measure(theme, "switch-off", "card")).toBeGreaterThanOrEqual(3);
    expect(measure(theme, "#ffffff", "card>switch-off")).toBeGreaterThanOrEqual(3);
    for (const surface of [...SURFACES.slice(0, 3), "ctl"]) expect(measure(theme, "ring", `${surface}>seg-track`), `pill edge vs track on ${surface}`).toBeGreaterThanOrEqual(3);
  });
  it("keeps the Switch focus outline (inset 2px, no gap) at 3:1 on its own track: fg on the off track, the thumb ink on the on track (#375)", () => {
    for (const surface of ["card", "panel", "bg"]) expect(measure(theme, "fg", `${surface}>switch-off`), `fg on off track over ${surface}`).toBeGreaterThanOrEqual(3);
    expect(measure(theme, "switch-on-thumb", "switch-on")).toBeGreaterThanOrEqual(3);
  });
  it("keeps the selected Card border (ring) at 3:1 on the card and the panel (#375)", () => {
    for (const surface of ["card", "panel", "bg"]) expect(measure(theme, "ring", surface), `selected border on ${surface}`).toBeGreaterThanOrEqual(3);
  });
  it("keeps the ring at 3:1 on every surface and the selected-tab cue distinct from the tab surface (F1)", () => {
    for (const surface of SURFACES) expect(measure(theme, "ring", surface), `ring on ${surface}`).toBeGreaterThanOrEqual(3);
    expect(measure(theme, "raised", "bg")).toBeLessThan(3);
  });
  it("keeps decorative signal borders and the disabled rail item as measured (AC3)", () => {
    for (const tone of ["warn", "ring"]) expect(measure(theme, `${tone}@sbo`, "raised"), `${tone} border`).toBeGreaterThanOrEqual(1.8);
    expect(measure(theme, "muted@.6", "bg")).toBeGreaterThanOrEqual(3);
  });
});
