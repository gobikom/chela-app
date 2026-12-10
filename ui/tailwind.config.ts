import type { Config } from "tailwindcss";

// Own theme tokens (CSS variables in src/index.css); no vendor palette.
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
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
        line2: "hsl(var(--line2))",
        control: "hsl(var(--control-border))",
        accent: "hsl(var(--accent))",
        "accent-fg": "hsl(var(--accent-fg))",
        "accent-t": "hsl(var(--accent-t))",
        warn: "hsl(var(--warn))",
        bad: "hsl(var(--bad))",
        ok: "hsl(var(--ok))",
      },
      // Deliberately overrides `rounded-md` everywhere to the theme radius (10px), so no per-file churn.
      borderRadius: { md: "var(--radius)" },
      fontFamily: {
        // v6 stack: system UI for Latin, then Thai faces; the bundled Noto Sans Thai is the guaranteed fallback.
        sans: ["-apple-system", "BlinkMacSystemFont", "SF Pro Text", "Segoe UI", "IBM Plex Sans Thai", "Sukhumvit Set", "Noto Sans Thai", "system-ui", "sans-serif"],
        // System stack only: no font download or dependency.
        mono: ["ui-monospace", "SF Mono", "Menlo", "Consolas", "monospace"],
      },
    },
  },
} satisfies Config;
