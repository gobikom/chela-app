// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #375: the gallery is dev-only. A fresh `vite build` (also with NODE_ENV=development, which scripts/build-dmg.sh could inherit) into a
// temp dir must emit no gallery.html and no gallery code or class anywhere in the output, and must still be the real app.
const root = process.cwd();
const vite = resolve(root, "node_modules/.bin/vite");
const MARKERS = ["gallery.html", "chela-dev-gallery", "Design gallery", "data-primitive", "Light and dark side by side", "minmax(120px"];

function build(env: NodeJS.ProcessEnv) {
  const out = mkdtempSync(join(tmpdir(), "chela-gallery-"));
  try {
    const run = spawnSync(vite, ["build", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: root, env: { ...process.env, ...env }, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    const files = readdirSync(out, { recursive: true, encoding: "utf8" }).map((f) => f.replaceAll("\\", "/"));
    const text = files.filter((f) => /\.(html|js|css|svg|json|map)$/.test(f)).map((f) => [f, readFileSync(join(out, f), "utf8")] as const);
    return { files, text };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

describe("the production build has no design gallery", () => {
  it.each([["NODE_ENV=production", { NODE_ENV: "production" }], ["NODE_ENV=development", { NODE_ENV: "development" }]])("%s", (_name, env) => {
    const { files, text } = build(env);
    expect(files, "index.html is the only page").toContain("index.html");
    expect(files.filter((f) => f.endsWith(".html"))).toEqual(["index.html"]);
    // The real app, not a blank page: the root node and a non-trivial script that holds app code.
    const html = text.find(([f]) => f === "index.html")![1];
    expect(html).toContain('id="root"');
    // The page must load the app bundle: the module script it references exists and holds app code.
    const src = /<script[^>]*type="module"[^>]*src="\.?\/?([^"]+\.js)"/.exec(html)?.[1];
    expect(src, "index.html loads a module script").toBeTruthy();
    const entry = text.find(([f]) => f === src);
    expect(entry, `${src} is in the build output`).toBeTruthy();
    expect(entry![1].length > 100_000 && entry![1].includes("chela-app:")).toBe(true);
    for (const [file, body] of text) for (const marker of MARKERS) expect(body.includes(marker), `${file} holds "${marker}"`).toBe(false);
  }, 180_000);
});
