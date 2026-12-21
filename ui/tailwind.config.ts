import type { Config } from "tailwindcss";

const scaled = (px: number) => `calc(${px}px * var(--text-scale, 1))`;
const withLeading = (size: number, leading: number): [string, string] => [scaled(size), scaled(leading)];

// Own theme tokens (CSS variables in src/index.css); no vendor palette.
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    // Scale type, not the root font size: rem-based spacing and control dimensions stay put.
    fontSize: {
      xs: withLeading(12, 16),
      sm: withLeading(14, 20),
      base: withLeading(16, 24),
      lg: withLeading(18, 28),
      xl: withLeading(20, 28),
      "2xl": withLeading(24, 32),
      // Former arbitrary px sizes keep their inherited or explicit leading.
      10: scaled(10),
      10.5: scaled(10.5),
      11: scaled(11),
      11.5: scaled(11.5),
      12.5: scaled(12.5),
      13: scaled(13),
      13.5: scaled(13.5),
      14: scaled(14),
      14.5: scaled(14.5),
      15: scaled(15),
      15.5: scaled(15.5),
      22: scaled(22),
      28: scaled(28),
      30: scaled(30),
      // Decorative glyphs are icons, not text labels (the fixed-size exception to U8).
      "icon-10": "10px",
    },
    extend: {
      colors: {
        bg: "hsl(var(--bg))",
        panel: "hsl(var(--panel))",
        card: "hsl(var(--card))",
        raised: "hsl(var(--raised))",
        ctl: "hsl(var(--ctl))",
        "ctl-h": "hsl(var(--ctl-h))",
        fg: "hsl(var(--fg))",
        text2: "hsl(var(--text2))",
        muted: "hsl(var(--muted))",
        dim: "hsl(var(--dim))",
        line: "hsl(var(--line))",
        "line-subtle": "hsl(var(--line-subtle))",
        control: "hsl(var(--control-border))",
        "card-line": "hsl(var(--line-card))",
        "row-line": "hsl(var(--line-row))",
        seg: "hsl(var(--seg-track))",
        "seg-pill": "hsl(var(--seg-pill))",
        "seg-pill-fg": "hsl(var(--seg-pill-fg))",
        "switch-off": "hsl(var(--switch-off))",
        "switch-on": "hsl(var(--switch-on))",
        "switch-on-thumb": "hsl(var(--switch-on-thumb))",
        accent: "hsl(var(--accent))",
        "accent-h": "hsl(var(--accent-h))",
        "accent-fg": "hsl(var(--accent-fg))",
        ring: "hsl(var(--ring))",
        "accent-t": "hsl(var(--accent-t))",
        warn: "hsl(var(--warn))",
        bad: "hsl(var(--bad))",
        ok: "hsl(var(--ok))",
        info: "hsl(var(--info))",
        "mark-tile": "hsl(var(--mark-tile))",
        "mark-ink": "hsl(var(--mark-ink))",
      },
      // Tailwind's default aria set has no `invalid`.
      aria: { invalid: 'invalid="true"' },
      // Field (#375 PR3): the same edge; an invalid field takes it in warn.
      // Selected segment: a 1px ring edge (the pill is the cyan fill, 1.8:1 on a white track) plus the soft drop shadow.
      // Button / IconButton keyboard focus (#375 PR2): a ring that hugs the control, never a gap. Bordered: the border turns
      // ring + 1px outside. Filled primary: inset accent-fg. Borderless: inset ring.
      boxShadow: {
        "pill-edge": "inset 0 0 0 1px hsl(var(--ring)), var(--seg-shadow)",
        pop: "var(--shadow-pop)",
        modal: "var(--shadow-modal)",
        "focus-edge": "0 0 0 1px hsl(var(--ring))",
        "focus-edge-warn": "0 0 0 1px hsl(var(--warn))",
        "focus-inset": "inset 0 0 0 2px hsl(var(--ring))",
        "focus-inset-fg": "inset 0 0 0 2px hsl(var(--accent-fg))",
      },
      // Deliberately overrides `rounded-md` everywhere to the theme radius (10px); `rounded-sm` is the 6px inline-mark token (kbd, tile, code), so no per-file churn. xl / 2xl keep
      // Tailwind's 12 / 16px, now named tokens (cards and notices 12, dialogs 16).
      // The large mark's halo follows the glyph (drop-shadow on the svg), so nothing paints a box behind it.
      dropShadow: { "mark-glow": "var(--mark-glow)" },
      borderRadius: { sm: "var(--radius-sm)", md: "var(--radius)", xl: "var(--radius-xl)", "2xl": "var(--radius-2xl)" },
      fontFamily: {
        // v6 stack: system UI for Latin, then Thai faces; the bundled Noto Sans Thai is the guaranteed fallback.
        sans: ["-apple-system", "BlinkMacSystemFont", "SF Pro Text", "Segoe UI", "IBM Plex Sans Thai", "Sukhumvit Set", "Noto Sans Thai", "system-ui", "sans-serif"],
        // System stack only: no font download or dependency.
        mono: ["ui-monospace", "SF Mono", "Menlo", "Consolas", "monospace"],
      },
    },
  },
} satisfies Config;
