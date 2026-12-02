import type { Config } from "tailwindcss";

// Own theme tokens (CSS variables in src/index.css); no vendor palette.
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg: "hsl(var(--bg))",
        panel: "hsl(var(--panel))",
        fg: "hsl(var(--fg))",
        muted: "hsl(var(--muted))",
        line: "hsl(var(--line))",
        control: "hsl(var(--control-border))",
        accent: "hsl(var(--accent))",
        "accent-fg": "hsl(var(--accent-fg))",
        warn: "hsl(var(--warn))",
      },
      fontFamily: { sans: ["Noto Sans Thai", "system-ui", "sans-serif"] },
    },
  },
} satisfies Config;
