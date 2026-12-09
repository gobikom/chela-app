import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The bridge serves the built files from the same origin as /ws, so assets use relative paths.
export default defineConfig({
  base: "./",
  plugins: [react()],
  server: { proxy: { "/ws": { target: "ws://127.0.0.1:8080", ws: true } } },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: false,
    testTimeout: 30_000,
    exclude: ["e2e/**", "node_modules/**"],
  },
});
