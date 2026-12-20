import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #375 design guardrail. In non-test ui/src files outside the primitives (ui/src/ui/), no class string may hold:
//   (a) an arbitrary radius  rounded-[..]   (b) an arbitrary padding  p*-[..]   (c) a bracketed hex / rgb(a) colour
//   (d) the accent cyan used as an indicator (text / border / outline / ring / ... -accent, before:/after:bg-accent,
//       hsl(var(--accent))). Accent is a fill only (bg-accent + text-accent-fg, or /[.08-.12] tints); everything else
//       is --ring (indicators, focus) or --accent-t (text): the cyan is 1.8:1 on white.
// Only string / template literals are read (comments and plain data are not), and each class token is judged whole.
// Existing offenders are listed one by one in DESIGN_GUARD_BASELINE ("file::token", repeated per use). The list is exact:
// a violation not in it fails, and an entry no longer in the source fails too ("remove it"), so a swap cannot hide.

type Literal = { text: string; pos: number };

/** String and template literal bodies (with `${}` expressions scanned as code), skipping comments. */
export function literals(src: string): Literal[] {
  const out: Literal[] = [];
  const code = (i: number, until: string | null): number => {
    let depth = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (c === "/" && src[i + 1] === "/" && src[i - 1] !== ":") { while (i < src.length && src[i] !== "\n") i++; continue; }
      if (c === "/" && src[i + 1] === "*") { const end = src.indexOf("*/", i + 2); i = end < 0 ? src.length : end + 2; continue; }
      if (c === '"' || c === "'") {
        const start = ++i;
        while (i < src.length && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
        out.push({ text: src.slice(start, i), pos: start });
        i++;
        continue;
      }
      if (c === "`") { i = template(i + 1); continue; }
      if (until !== null) {
        if (c === "{") depth++;
        else if (c === "}" && depth-- === 0) return i + 1;
      }
      i++;
    }
    return i;
  };
  const template = (i: number): number => {
    let start = i;
    while (i < src.length && src[i] !== "`") {
      if (src[i] === "\\") { i += 2; continue; }
      if (src[i] === "$" && src[i + 1] === "{") {
        out.push({ text: src.slice(start, i), pos: start });
        i = code(i + 2, "}");
        start = i;
        continue;
      }
      i++;
    }
    out.push({ text: src.slice(start, i), pos: start });
    return i + 1;
  };
  code(0, null);
  return out;
}

const BRACKET_COLOUR = /\[[^\]]*(?:#[0-9a-fA-F]{3,8}\b|rgba?\()[^\]]*\]/;
const ACCENT_UTILITY = /^-?(?:text|border(?:-[trblxyse])?|outline|ring(?:-offset)?|divide(?:-[xy])?|decoration|fill|stroke|caret|shadow)-accent(?:\/.+)?$/;
const INLINE_ACCENT = /hsl\(\s*var\(\s*--accent\s*\)/;

/** Splits `a:b:[c:d]:util` on the colons outside brackets. */
function parts(token: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < token.length; i++) {
    if (token[i] === "[") depth++;
    else if (token[i] === "]") depth--;
    else if (token[i] === ":" && depth === 0) { out.push(token.slice(from, i)); from = i + 1; }
  }
  out.push(token.slice(from));
  return out;
}

type Arm = "radius" | "padding" | "colour" | "accent";
/** The banned arm a class token falls under, if any. Primitives skip (a) to (c). */
export function armOf(token: string, primitive: boolean): Arm | null {
  const all = parts(token);
  const utility = all[all.length - 1]!;
  const variants = all.slice(0, -1);
  if (ACCENT_UTILITY.test(utility)) return "accent";
  if (/^bg-accent(?:\/.+)?$/.test(utility) && variants.some((v) => v === "before" || v === "after")) return "accent";
  if (primitive) return null;
  if (/^rounded(?:-[trblse]{1,2})?-\[.+\]$/.test(utility)) return "radius";
  if (/^-?p[xytrblse]?-\[.+\]$/.test(utility)) return "padding";
  if (BRACKET_COLOUR.test(token)) return "colour";
  return null;
}

/** Every banned class token (and inline accent) in a source text, with its position. */
export function guardMatches(text: string, primitive: boolean): { token: string; pos: number }[] {
  return literals(text).flatMap(({ text: body, pos }) => {
    const hits = body.split(/\s+/).filter((t) => t && armOf(t, primitive)).map((token) => ({ token, pos }));
    return INLINE_ACCENT.test(body) ? [...hits, { token: "hsl(var(--accent))", pos }] : hits;
  });
}

/** Third-party provider brand colours: decorative, the name is always shown. Exempt from (c) only inside this constant. */
const MARK_FILE = "layout/AiServices.tsx";
function markRange(text: string): [number, number] {
  const start = text.indexOf("const MARK");
  const end = text.indexOf("\n};", start);
  return start < 0 || end < 0 ? [0, 0] : [start, end];
}
export function violations(file: string, text: string): string[] {
  const [from, to] = file === MARK_FILE ? markRange(text) : [0, 0];
  return guardMatches(text, file.startsWith("ui/"))
    .filter(({ token, pos }) => !(pos > from && pos < to && armOf(token, false) === "colour"))
    .map(({ token }) => `${file}::${token}`);
}

/** Burn-down list, one entry per use. PR2+ migrates these to primitives and deletes entries; nothing is ever added. */
const DESIGN_GUARD_BASELINE: string[] = [
  "chat/ApprovalCard.tsx::rounded-[5px]",
  "chat/ApprovalCard.tsx::px-[5px]",
  "chat/ApprovalCard.tsx::rounded-[10px]",
  "chat/ApprovalCard.tsx::rounded-[12px]",
  "chat/ApprovalCard.tsx::rounded-[16px]",
  "chat/ApprovalCard.tsx::px-[9px]",
  "chat/ApprovalCard.tsx::rounded-[8px]",
  "chat/Markdown.tsx::rounded-[6px]",
  "layout/AiServices.tsx::px-[9px]",
  "layout/AiServices.tsx::rounded-[10px]",
  "layout/AiServices.tsx::pl-[46px]",
  "layout/AppShell.tsx::before:rounded-r-[3px]",
  "layout/AppShell.tsx::px-[5px]",
  "layout/AppShell.tsx::rounded-[10px]",
  "layout/AppShell.tsx::rounded-[5px]",
  "layout/AppShell.tsx::px-[5px]",
  "layout/AppShell.tsx::px-[9px]",
  "layout/Changes.tsx::rounded-[10px]",
  "layout/Changes.tsx::rounded-[10px]",
  "layout/Changes.tsx::rounded-[7px]",
  "layout/Changes.tsx::p-[22px]",
  "layout/Changes.tsx::pb-[60px]",
  "layout/Changes.tsx::p-[22px]",
  "layout/Palette.tsx::rounded-[10px]",
  "layout/Palette.tsx::rounded-[5px]",
  "layout/Palette.tsx::px-[5px]",
  "layout/SafetyChoice.tsx::px-[9px]",
  "layout/TaskStatus.tsx::rounded-[5px]",
  "layout/Welcome.tsx::pb-[72px]",
  "layout/Welcome.tsx::rounded-[12px]",
  "layout/Welcome.tsx::hsl(var(--accent))",
];

const src = resolve(process.cwd(), "src");
const files = readdirSync(src, { recursive: true, encoding: "utf8" })
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
const found = files.flatMap((file) => violations(file, readFileSync(resolve(src, file), "utf8")));
const tally = (list: string[]) => list.reduce<Record<string, number>>((m, e) => ({ ...m, [e]: (m[e] ?? 0) + 1 }), {});

describe("design guard: tokens and primitives only", () => {
  it("has no violation outside the baseline: use a token or a primitive instead (G8, G9)", () => {
    const have = tally(DESIGN_GUARD_BASELINE);
    const seen = tally(found);
    expect(Object.keys(seen).filter((e) => seen[e]! > (have[e] ?? 0)).map((e) => `new violation: ${e}`)).toEqual([]);
  });
  it("lists only violations still in the source: remove a fixed entry from the baseline (G10)", () => {
    const have = tally(DESIGN_GUARD_BASELINE);
    const seen = tally(found);
    expect(Object.keys(have).filter((e) => (seen[e] ?? 0) < have[e]!).map((e) => `fixed, remove from the baseline: ${e}`)).toEqual([]);
  });
});

describe("design guard matcher", () => {
  const flagged = (text: string, primitive = false) => guardMatches(text, primitive).map((m) => m.token);
  it.each([
    ['className="rounded-[10px]"', ["rounded-[10px]"]],
    ["className={`px-[3px] ${x}`}", ["px-[3px]"]],
    ['"hover:rounded-t-[4px]"', ["hover:rounded-t-[4px]"]],
    ['"peer-checked:before:bg-[#123456]"', ["peer-checked:before:bg-[#123456]"]],
    ['"shadow-[0_1px_rgba(0,0,0,.1)]"', ["shadow-[0_1px_rgba(0,0,0,.1)]"]],
    ['"has-[:checked]:border-accent"', ["has-[:checked]:border-accent"]],
    ['"focus-visible:outline-accent"', ["focus-visible:outline-accent"]],
    ['"border-s-accent border-e-accent"', ["border-s-accent", "border-e-accent"]],
    ['"ring-offset-accent focus:ring-accent/50"', ["ring-offset-accent", "focus:ring-accent/50"]],
    ['"before:bg-accent before:content-[\'\']"', ["before:bg-accent"]],
    ['"before:bg-accent/50 data-[open=true]:after:bg-accent"', ["before:bg-accent/50", "data-[open=true]:after:bg-accent"]],
    ['"hover:data-[x]:text-accent/70"', ["hover:data-[x]:text-accent/70"]],
    ["style = `0 0 0 1px hsl( var(--accent) )`", ["hsl(var(--accent))"]],
    ['const T = "rounded-[7px] p-[22px] text-accent"', ["rounded-[7px]", "p-[22px]", "text-accent"]],
  ])("flags %s (G1-G4)", (text, tokens) => expect(flagged(text)).toEqual(tokens));
  it.each([
    ["// see #368 and rounded-[7px] in the issue", "a comment (G5)"],
    ["/* px-[3px] text-accent */ const a = 1;", "a block comment"],
    ['const ids = ["#123456", "#abc"];', "a hex in a data array"],
    ['"bg-accent text-accent-fg hover:bg-accent-h"', "accent as a fill (G11)"],
    ['"bg-accent/[.12] text-accent-t after:bg-accent-fg"', "accent tint, accent-t, accent-fg"],
    ['"border-ring text-accent-t outline-ring"', "ring and accent-t"],
    ["const x = `a ${cond ? \"b\" : \"c\"} d`;", "a template with a nested expression"],
  ])("allows %s (%s)", (text) => expect(flagged(text)).toEqual([]));
  it("reads a template's expressions as code and its text as classes", () => {
    expect(flagged("`flex ${on ? 'px-[3px]' : ''} rounded-[2px]`")).toEqual(["px-[3px]", "rounded-[2px]"]);
  });
  it("exempts primitives from radius, padding and colour, but not from accent indicators (G7)", () => {
    expect(flagged('"rounded-[7px] px-[3px] bg-[#123456]"', true)).toEqual([]);
    expect(flagged('"outline-accent"', true)).toEqual(["outline-accent"]);
  });
  it("exempts provider colours only inside the MARK constant of AiServices", () => {
    const real = 'const MARK: R = {\n  a: { cls: "bg-[#d97757]" },\n};\nconst X = "bg-[#d97757]";';
    expect(violations(MARK_FILE, real)).toEqual([`${MARK_FILE}::bg-[#d97757]`]);
    expect(violations("layout/Other.tsx", real)).toHaveLength(2);
  });
  it("scans no test files and every other ts/tsx file (G6)", () => {
    expect(files.some((file) => /\.test\./.test(file))).toBe(false);
    expect(files).toContain("layout/AiServices.tsx");
    expect(files).toContain("ui/taskTab.ts");
  });
});
