import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse, type AtRule, type Rule } from "postcss";
import { expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
// Colour tokens live in the file the setup window also links (#375); colour contrast is checked in contrast.test.ts.
const tokens = readFileSync(resolve(process.cwd(), "../desktop/setup/tokens.css"), "utf8");
const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
const dark = tokens.match(/:root\s*{([^}]*)}/)![1]!;
const light = tokens.match(/:root\[data-theme="light"\]\s*{([^}]*)}/)![1]!;
const systemLight = tokens.match(/@media \(prefers-color-scheme: light\)\s*{\s*:root:not\(\[data-theme="dark"\]\)\s*{([^}]*)}/)![1]!;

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
it("pins exactly one inline stylesheet to its SHA-256 in the bridge's style-src", () => {
  const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)];
  expect(styles).toHaveLength(1);
  const digest = createHash("sha256").update(styles[0]![1]!, "utf8").digest("base64");
  const headers = readFileSync(resolve(process.cwd(), "../bridge/src/server/headers.rs"), "utf8");
  expect(headers.match(/'sha256-[A-Za-z0-9+/]{43}='/g)).toEqual([`'sha256-${digest}'`]);
  expect(headers).toContain("style-src 'self' {INLINE_STYLE_HASH};");
});

it("gives the checked segment (radio) a system-color border in forced colors without focus or hover", () => {
  expect(css).toMatch(/@media \(forced-colors: active\)\s*{\s*\.seg-option:has\(input:checked\)\s*{\s*border-color: Highlight;/);
});

it("keeps the selected segment and task tab visible in forced colors with system-color borders", () => {
  expect(css).toMatch(/\.seg-option\[aria-pressed="true"\]\s*{\s*border-color: Highlight;/);
  expect(css).toMatch(/\.task-tab\[aria-selected="true"\]\s*{\s*border-bottom-color: Highlight;/);
});

it("keeps both cues on a focused selected segment in forced colors: the focus ring moves inside the Highlight border", () => {
  const forced = css.slice(css.indexOf("@media (forced-colors: active)"));
  expect(forced).toMatch(/\.seg-option:has\(input:checked:focus-visible\),\s*\.seg-option\[aria-pressed="true"\]:focus-visible\s*{\s*outline-offset: -4px !important;/);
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

it("resets letter-spacing for Thai so section headings keep their vowels and tone marks attached (F4)", () => {
  expect(css).toMatch(/:lang\(th\)\s+\.tracking-wide\s*{\s*letter-spacing:\s*normal/);
});
it("loads no remote font or CDN and honours reduced motion", () => {
  expect(css + tokens + html).not.toMatch(/https?:\/\//);
  expect(css).toMatch(/prefers-reduced-motion:\s*reduce/);
});

it("the claw pinch runs only without reduced motion, pivoting at the finger base; reduce makes the mark breathe (!important beats the global backstop)", () => {
  const root = parse(css);
  const rules: { media: string | null; rule: Rule }[] = [];
  root.walkRules((rule) => {
    if (!rule.selector.includes("chela-pinch")) return;
    rules.push({ media: rule.parent?.type === "atrule" ? (rule.parent as AtRule).params : null, rule });
  });
  const decl = (r: Rule, prop: string) => r.nodes.find((n) => n.type === "decl" && n.prop === prop) as import("postcss").Declaration | undefined;
  const finger = rules.find((r) => r.rule.selector === ".chela-pinch .chela-pinch-finger")!;
  expect(finger.media).toBe("(prefers-reduced-motion: no-preference)");
  expect(decl(finger.rule, "animation")!.value).toMatch(/^chela-pinch 1\.6s cubic-bezier\(0\.5, 0, 0\.3, 1\) infinite$/);
  expect(decl(finger.rule, "transform-box")!.value).toBe("view-box");
  expect(decl(finger.rule, "transform-origin")!.value).toBe("58px 72px");
  expect(rules.filter((r) => r.media === null)).toEqual([]);
  const breathe = rules.find((r) => r.rule.selector === ".chela-pinch")!;
  expect(breathe.media).toBe("(prefers-reduced-motion: reduce)");
  expect(decl(breathe.rule, "animation")!.value).toBe("chela-breathe 2.4s ease-in-out infinite");
  expect(decl(breathe.rule, "animation")!.important).toBe(true);
  const frames = (name: string) => {
    const out: string[] = [];
    root.walkAtRules("keyframes", (k) => {
      if (k.params === name) k.walkRules((r) => { out.push(`${r.selector}{${r.nodes.map((n) => n.toString()).join(";")}}`); });
    });
    return out;
  };
  expect(frames("chela-pinch")).toContain("45%{transform: rotate(-22deg)}");
  expect(frames("chela-breathe")).toContain("50%{opacity: 0.55}");
  expect(css).not.toContain("chela-pulse");
});
