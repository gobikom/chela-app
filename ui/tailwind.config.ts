import type { Config } from "tailwindcss";

// Own theme tokens (CSS variables in src/index.css); no vendor palette.
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg: "hsl(var(--bg))",
        panel: "hsl(var(--panel))",
        raised: "hsl(var(--raised))",
        fg: "hsl(var(--fg))",
        muted: "hsl(var(--muted))",
        line: "hsl(var(--line))",
        control: "hsl(var(--control-border))",
        accent: "hsl(var(--accent))",
        "accent-fg": "hsl(var(--accent-fg))",
        warn: "hsl(var(--warn))",
      },
      // Deliberately overrides `rounded-md` everywhere to the theme radius (10px), so no per-file churn.
      borderRadius: { md: "var(--radius)" },
      fontFamily: {
        sans: ["Noto Sans Thai", "system-ui", "sans-serif"],
        // System stack only: no font download or dependency.
        mono: ["IBM Plex Mono", "ui-monospace", "SFMono-Regular", "Menlo", "Consolas", "monospace"],
      },
    },
  },
} satisfies Config;
