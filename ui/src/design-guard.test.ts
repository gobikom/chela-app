import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// #375 design guardrail. In non-test ui/src files outside the primitives (ui/src/ui/), no string may hold:
//   (a) an arbitrary radius  rounded-[..]   (b) an arbitrary padding  p*-[..]   (c) a bracketed hex / rgb(a) colour
//   (d) the accent cyan used as an indicator (text / border / outline / ring / ... -accent, before:/after:bg-accent,
//       hsl(var(--accent))). Accent is a fill only (bg-accent + text-accent-fg, or /[.08-.12] tints); everything else
//       is --ring (indicators, focus) or --accent-t (text): the cyan is 1.8:1 on white.
// Existing offenders are listed in DESIGN_GUARD_BASELINE (file -> count). The counts may only shrink: a file above its
// count or missing from the list fails, and so does a file below it (lower the number, so every burn-down is recorded).

const ARMS = {
  radius: /(?<![\w-])rounded(?:-[trblse]{1,2})?-\[[^\]]+\]/g,
  padding: /(?<![\w-])-?p[xytrblse]?-\[[^\]]+\]/g,
  colour: /\[[^\]\s]*(?:#[0-9a-fA-F]{3,8}\b|rgba?\()[^\]\s]*\]/g,
  accent: /(?<![\w-])(?:(?:[a-z-]+|has-\[[^\]]+\]):)*(?:text|border(?:-[trblxy])?|outline|ring|divide|decoration|fill|stroke|caret)-accent(?![-\w])|(?:before|after):bg-accent(?![-\w/])|hsl\(var\(--accent\)/g,
};
type Arm = keyof typeof ARMS;

/** Every banned match in one source text. Primitives (ui/src/ui/) are exempt from (a) to (c), never from (d). */
export function guardMatches(text: string, primitive: boolean): string[] {
  const arms = (Object.keys(ARMS) as Arm[]).filter((arm) => !primitive || arm === "accent");
  return arms.flatMap((arm) => text.match(ARMS[arm]) ?? []);
}

/** Burn-down list: PR2+ migrates these to primitives and lowers the numbers. AiServices keeps its colour entries for good. */
const DESIGN_GUARD_BASELINE: Record<string, number> = {
  "chat/ApprovalCard.tsx": 7,
  "chat/Markdown.tsx": 1,
  "layout/AiServices.tsx": 11, // 8 are third-party provider marks (decorative, the name is always shown): permanent
  "layout/AppShell.tsx": 6,
  "layout/Changes.tsx": 6,
  "layout/Palette.tsx": 3,
  "layout/SafetyChoice.tsx": 1,
  "layout/TaskStatus.tsx": 1,
  "layout/Welcome.tsx": 3, // 2 + the logo glow (hsl(var(--accent))), which the in-app logo change replaces with a token
};

const src = resolve(process.cwd(), "src");
const files = readdirSync(src, { recursive: true, encoding: "utf8" })
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
const found = Object.fromEntries(
  files.map((file) => [file, guardMatches(readFileSync(resolve(src, file), "utf8"), file.startsWith("ui/"))] as const).filter(([, m]) => m.length > 0),
);

describe("design guard: tokens and primitives only", () => {
  it("has no arbitrary values or accent indicators beyond the baseline, which never grows (G8, G9)", () => {
    const grown = Object.entries(found)
      .filter(([file, m]) => m.length > (DESIGN_GUARD_BASELINE[file] ?? 0))
      .map(([file, m]) => `${file}: ${m.length} > ${DESIGN_GUARD_BASELINE[file] ?? 0} allowed (${m.join(" ")})`);
    expect(grown, "use a token or a primitive instead of an arbitrary value").toEqual([]);
  });
  it("records every burn-down: a file below its baseline count must lower it (G10)", () => {
    const shrunk = Object.entries(DESIGN_GUARD_BASELINE)
      .filter(([file, n]) => (found[file]?.length ?? 0) < n)
      .map(([file, n]) => `${file}: lower the baseline from ${n} to ${found[file]?.length ?? 0}`);
    expect(shrunk).toEqual([]);
  });
});

describe("design guard matcher", () => {
  it.each([
    ['className="rounded-[10px]"', 1],
    ["className={`px-[3px] ${x}`}", 1],
    ['"hover:rounded-t-[4px]"', 1],
    ['"peer-checked:before:bg-[#123456]"', 1],
    ['"shadow-[0_1px_rgba(0,0,0,.1)]"', 1],
    ['"has-[:checked]:border-accent"', 1],
    ['"focus-visible:outline-accent"', 1],
    ['"before:bg-accent before:content-[\'\']"', 1],
    ["boxShadow: `0 0 0 1px hsl(var(--accent))`", 1],
    ['const TINT = "rounded-[7px] p-[22px] text-accent"', 3],
  ])("flags %s (G1-G4)", (text, count) => expect(guardMatches(text, false)).toHaveLength(count));
  it.each([
    ["// see #368 and #123456 in the issue", "hex outside brackets (G5)"],
    ['"bg-accent text-accent-fg hover:bg-accent-h"', "accent as a fill (G11)"],
    ['"bg-accent/[.12] text-accent-t"', "accent tint (G11)"],
    ['"border-ring text-accent-t outline-ring"', "ring and accent-t"],
    ['"after:bg-accent-fg"', "accent-fg"],
  ])("allows %s (%s)", (text) => expect(guardMatches(text, false)).toEqual([]));
  it("exempts primitives from radius, padding and colour, but not from accent indicators (G7)", () => {
    expect(guardMatches('"rounded-[7px] px-[3px] bg-[#123456]"', true)).toEqual([]);
    expect(guardMatches('"outline-accent"', true)).toHaveLength(1);
  });
  it("scans no test files and every other ts/tsx file (G6)", () => {
    expect(files.some((file) => /\.test\./.test(file))).toBe(false);
    expect(files).toContain("layout/AiServices.tsx");
    expect(files).toContain("ui/taskTab.ts");
  });
});
