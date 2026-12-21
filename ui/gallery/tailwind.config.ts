import type { Config } from "tailwindcss";
import app from "../tailwind.config";

// Same theme as the app, but scanning only the gallery: the app config scans ui/src, which must not see gallery-only classes.
export default { presets: [app], content: ["./gallery/**/*.{ts,tsx}"] } satisfies Config;
