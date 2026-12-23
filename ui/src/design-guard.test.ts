import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// #375 design guardrail. In non-test ui/src files outside the primitives (ui/src/ui/), no class string may hold:
//   (a) an arbitrary radius  rounded-[..]   (b) an arbitrary padding  p*-[..]   (c) a bracketed hex / rgb(a) colour
//   (d) the accent cyan used as an indicator (text / border / outline / ring / ... -accent, before:/after:bg-accent,
//       hsl(var(--accent))). Accent is a fill only (bg-accent + text-accent-fg, or /[.08-.12] tints); everything else
//       is --ring (indicators, focus) or --accent-t (text): the cyan is 1.8:1 on white.
//   (e) Tailwind's important modifier `!` (anywhere, primitives included): a variant / size prop or a token is the way to change a primitive.
// Only string / template literals are read (via the TypeScript parser; comments and JSX text are not), and each class token is judged whole.
// Existing offenders are listed one by one in DESIGN_GUARD_BASELINE ("file::token", repeated per use). The list is exact:
// a violation not in it fails, and an entry no longer in the source fails too ("remove it"), so a swap cannot hide.

type Literal = { text: string; pos: number };

/** String and template literal text, read with the TypeScript parser (comments, JSX text and apostrophes never count). */
export function literals(src: string): Literal[] {
  const out: Literal[] = [];
  const file = ts.createSourceFile("guard.tsx", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      out.push({ text: node.text, pos: node.getStart(file) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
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

type Arm = "radius" | "padding" | "colour" | "accent" | "important";
/** The banned arm a class token falls under, if any. Primitives skip (a) to (c). */
export function armOf(token: string, primitive: boolean): Arm | null {
  const all = parts(token);
  if (/^!(?:[a-z-]|\[)/.test(all[all.length - 1]!)) return "important"; // (e) before the primitive exemption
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
  "chat/ApprovalCard.tsx::px-[5px]",
  "layout/AiServices.tsx::pl-[46px]",
  "layout/Changes.tsx::pb-[60px]",
  "layout/Palette.tsx::px-[5px]",
  "layout/Welcome.tsx::pb-[72px]",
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

// #375 PR3: a text field outside the primitives is a hand-rolled recipe. Use Field / FieldArea / Select (ui/src/ui/Field.tsx).
const NON_TEXT = new Set(["checkbox", "radio", "hidden", "file", "range", "color", "submit", "button", "reset", "image"]);
/** Raw <input> (text-like or non-literal type), <textarea> and <select> JSX elements, read with the TypeScript parser. */
export function rawFields(source: string): string[] {
  const file = ts.createSourceFile("guard.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(file);
      if (tag === "textarea" || tag === "select") out.push(tag);
      if (tag === "input") {
        // A spread can override `type`, so a literal type only counts when it comes after the last spread (the later attribute wins).
        const props = node.attributes.properties;
        const lastSpread = props.reduce((at, p, i) => (ts.isJsxSpreadAttribute(p) ? i : at), -1);
        const type = props.find((p, i) => i > lastSpread && ts.isJsxAttribute(p) && p.name.getText(file) === "type");
        const init = type && ts.isJsxAttribute(type) ? type.initializer : undefined;
        if (!init || !ts.isStringLiteral(init) || !NON_TEXT.has(init.text)) out.push("input");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}
/** Leftovers that are not fields in a frame (a borderless command palette header, the composer textarea inside its box). Burn-down only. */
const FIELD_BASELINE: string[] = ["layout/Composer.tsx::textarea", "layout/Palette.tsx::input"];
/** The only files allowed to render a raw field: the primitives themselves. */
const FIELD_PRIMITIVES = ["ui/Field.tsx", "ui/Select.tsx"];
const rawFound = files.filter((f) => !FIELD_PRIMITIVES.includes(f)).flatMap((f) => rawFields(readFileSync(resolve(src, f), "utf8")).map((tag) => `${f}::${tag}`));

describe("design guard: text fields use the Field / Select primitives", () => {
  it("has no raw field outside the baseline (G-F1)", () => {
    const have = tally(FIELD_BASELINE);
    const seen = tally(rawFound);
    expect(Object.keys(seen).filter((e) => seen[e]! > (have[e] ?? 0)).map((e) => `new raw field: ${e}`)).toEqual([]);
  });
  it("lists only raw fields still in the source (G-F2)", () => {
    const have = tally(FIELD_BASELINE);
    const seen = tally(rawFound);
    expect(Object.keys(have).filter((e) => (seen[e] ?? 0) < have[e]!).map((e) => `fixed, remove from the baseline: ${e}`)).toEqual([]);
  });
});

// #375 PR5: a status tint or edge (warn / bad / info / ok with an opacity) outside the primitives is a hand-rolled notice or pill.
// Use Notice / Badge (ui/src/ui/Notice.tsx, Badge.tsx). Text in a tone (text-warn) and solid tone borders stay allowed.
const TONE_TINT = /^(?:bg|border(?:-[trblxyse])?|from|via|to)-(?:warn|bad|info|ok)\/.+$/;
// The same tint written as an arbitrary value (`bg-[hsl(var(--warn)/.12)]`) or property (`[background:hsl(var(--warn)/.12)]`): a status token with an
// alpha (`/`, with `_` for a space) or inside color-mix(). A solid `hsl(var(--warn))` is just a text or solid colour and stays allowed.
const TONE_VAR = "var\\(\\s*--(?:warn|bad|info|ok)\\s*\\)";
const TONE_ALPHA = new RegExp(`${TONE_VAR}[\\s_]*\\/|color-mix\\(.*${TONE_VAR}`);
const TONE_ARBITRARY = /^(?:(?:bg|border(?:-[trblxyse])?|from|via|to|text|outline|ring|decoration|fill|stroke|shadow)-\[(.+?)\](\/(?:\[[^\]]+\]|[\w.]+))?|\[[a-zA-Z-]+:(.+)\])$/;
/** A status token in an arbitrary value is a tint when it has an alpha inside, or a trailing opacity modifier (`bg-[hsl(var(--warn))]/20`). */
function isToneTint(utility: string): boolean {
  if (TONE_TINT.test(utility)) return true;
  const m = TONE_ARBITRARY.exec(utility);
  if (!m) return false;
  const value = m[1] ?? m[3] ?? "";
  return TONE_ALPHA.test(value) || (m[2] !== undefined && new RegExp(TONE_VAR).test(value));
}
/** Tone tints and edges with an opacity modifier or arbitrary alpha, read from class strings (variants included, the whole token returned). */
export function toneTints(text: string): string[] {
  return literals(text).flatMap(({ text: body }) => body.split(/\s+/).filter((t) => t && isToneTint(parts(t).at(-1)!)));
}
/** Leftovers that are not notices or pills (chat cards, status discs, highlights). Burn-down only. */
const TONE_BASELINE: string[] = [
  "chat/find-text.ts::bg-warn/30",
  "layout/Changes.tsx::bg-warn/[.12]",
];
/** The primitives (everything under ui/) are where the recipe lives, so they are not scanned. */
const toneFound = files.filter((f) => !f.startsWith("ui/")).flatMap((f) => toneTints(readFileSync(resolve(src, f), "utf8")).map((tok) => `${f}::${tok}`));

describe("design guard: notices and pills use Notice / Badge", () => {
  it("has no hand-rolled tone tint outside the baseline (G-T1)", () => {
    const have = tally(TONE_BASELINE);
    const seen = tally(toneFound);
    expect(Object.keys(seen).filter((e) => seen[e]! > (have[e] ?? 0)).map((e) => `new hand-rolled tint: ${e}`)).toEqual([]);
  });
  it("lists only tints still in the source (G-T2)", () => {
    const have = tally(TONE_BASELINE);
    const seen = tally(toneFound);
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
    ['const s = ["a != b", "Hello!", "!"];', "punctuation, not a class"],
  ])("allows %s (%s)", (text) => expect(flagged(text)).toEqual([]));
  it.each([
    ['"!rounded-[7px]"', ["!rounded-[7px]"]],
    ['"!px-[9px]"', ["!px-[9px]"]],
    ['"hover:!text-accent"', ["hover:!text-accent"]],
    ['"before:!bg-accent"', ["before:!bg-accent"]],
    ['"!bg-accent !text-accent-fg"', ["!bg-accent", "!text-accent-fg"]],
    ['"!py-0.5"', ["!py-0.5"]],
    ['"hover:![mask-type:luminance]"', ["hover:![mask-type:luminance]"]],
    ['"![mask-type:luminance]"', ["![mask-type:luminance]"]],
    ['"hover:!bg-ctl md:!w-full"', ["hover:!bg-ctl", "md:!w-full"]],
  ])("bans the important modifier (e): %s", (text, tokens) => expect(flagged(text)).toEqual(tokens));
  it.each([
    ['"bg-warn/[.12]"', ["bg-warn/[.12]"]], // B1 (G-T3)
    ['"hover:border-bad/45 md:from-warn/[.06] border-s-warn/30"', ["hover:border-bad/45", "md:from-warn/[.06]", "border-s-warn/30"]], // B2 (G-T4)
    ['"text-warn bg-warn border-warn"', []], // B3 (G-T5)
    ['// bg-warn/[.12] in a comment\nconst a = <p>bg-warn/[.12]</p>;', []], // B5
    ['"bg-accent/[.12] bg-ctl-h"', []], // B6
    ["`${x} bg-ok/[.12]`", ["bg-ok/[.12]"]], // B7
    ['"bg-[hsl(var(--warn)/.12)]"', ["bg-[hsl(var(--warn)/.12)]"]], // arbitrary value (I2)
    ['"hover:border-[hsl(var(--bad)_/_0.4)] from-[hsl(var(--info)/var(--tint))] text-[hsl(var(--ok)/.5)]"', ["hover:border-[hsl(var(--bad)_/_0.4)]", "from-[hsl(var(--info)/var(--tint))]", "text-[hsl(var(--ok)/.5)]"]],
    ['"bg-[color-mix(in_srgb,hsl(var(--warn))_12%,transparent)]"', ["bg-[color-mix(in_srgb,hsl(var(--warn))_12%,transparent)]"]],
    ['"[background:hsl(var(--warn)/.12)] md:[border-color:hsl(var(--bad)/.4)]"', ["[background:hsl(var(--warn)/.12)]", "md:[border-color:hsl(var(--bad)/.4)]"]], // arbitrary property (I2)
    ['"bg-[hsl(var(--warn))]/20 hover:border-[hsl(var(--bad))]/[.3] from-[hsl(var(--info))]/[var(--tint)]"', ["bg-[hsl(var(--warn))]/20", "hover:border-[hsl(var(--bad))]/[.3]", "from-[hsl(var(--info))]/[var(--tint)]"]], // trailing opacity modifier (round 2)
    ['"bg-[hsl(var(--accent))]/20 bg-[hsl(var(--warn))] text-[hsl(var(--warn))]"', []], // non-status colour with a modifier, and a solid tone
    ['"bg-[hsl(var(--warn))] text-[hsl(var(--warn))] [color:hsl(var(--bad))] bg-[hsl(var(--accent)/.12)]"', []], // solid tone and non-status colours stay allowed
  ])("reads tone tints: %s (G-T3..G-T7)", (text, tokens) => expect(toneTints(text)).toEqual(tokens));
  it("exempts ui/ and scans layout files (G-T6)", () => {
    expect(toneFound.some((e) => e.startsWith("ui/"))).toBe(false);
    expect(toneFound.some((e) => e.startsWith("layout/"))).toBe(true);
  });
  it("reads multiline class strings and template text, and ignores apostrophes in JSX text", () => {
    expect(flagged("const a = (\n  <p className={`flex\n    rounded-[7px]\n    ${x}`}>Don't px-[3px] // text-accent</p>\n);")).toEqual(["rounded-[7px]"]);
    expect(flagged('const b = <p title="it\'s">{x ? "p-[2px]" : "ok"} it\'s <b className="text-accent" /></p>;')).toEqual(["p-[2px]", "text-accent"]);
  });
  it("reads a multiline quoted className", () => {
    expect(flagged('const c = <div className="flex\n    rounded-[7px]\n    text-accent" />;')).toEqual(["rounded-[7px]", "text-accent"]);
    expect(flagged("const d = <div>Don't <span className=\"text-accent\" /></div>;")).toEqual(["text-accent"]);
  });
  it("reads a template's expressions as code and its text as classes", () => {
    expect(flagged("`flex ${on ? 'px-[3px]' : ''} rounded-[2px]`")).toEqual(["px-[3px]", "rounded-[2px]"]);
  });
  it("exempts primitives from radius, padding and colour, but not from accent indicators (G7)", () => {
    expect(flagged('"rounded-[7px] px-[3px] bg-[#123456]"', true)).toEqual([]);
    expect(flagged('"outline-accent"', true)).toEqual(["outline-accent"]);
    expect(flagged('"!rounded-md"', true)).toEqual(["!rounded-md"]);
  });
  it("exempts provider colours only inside the MARK constant of AiServices", () => {
    const real = 'const MARK: R = {\n  a: { cls: "bg-[#d97757]" },\n};\nconst X = "bg-[#d97757]";';
    expect(violations(MARK_FILE, real)).toEqual([`${MARK_FILE}::bg-[#d97757]`]);
    expect(violations("layout/Other.tsx", real)).toHaveLength(2);
  });
  it.each([
    ['<input type="text" />', ["input"]], ["<input value={v} />", ["input"]], // G-F3
    ...["search", "password", "url", "email", "number"].map((t) => [`<input type="${t}" />`, ["input"]] as const), // G-F4
    ...[...NON_TEXT].map((t) => [`<input type="${t}" />`, []] as const), // G-F5
    ["<input type={kind} />", ["input"]], // G-F6
    ["<textarea\n rows={3}\n/>", ["textarea"]], ["<select>{o}</select>", ["select"]], // G-F7
    ['const s = "<input type=\\"text\\">"; // <textarea>', []], ["const a = <p>use an &lt;input&gt;</p>;", []], // G-F8
    ['<input onChange={(e) => f(e)} type="checkbox" />', []],
    ['<input type="checkbox" {...{ type: "text" }} />', ["input"]], // a spread can override the type
    ['<input {...rest} type="checkbox" />', []], // the literal type comes after the last spread, so it wins
    ['<input type="checkbox" {...rest} />', ["input"]], ['<input {...rest} type="checkbox" {...more} />', ["input"]],
    ['<input {...rest} type="text" />', ["input"]], ['<input {...rest} type={kind} />', ["input"]],
    ['<input {...rest} id={a} type="checkbox" checked={c} />', []],
    ["<select {...rest}>{o}</select>", ["select"]], ["<textarea {...rest} />", ["textarea"]],
    ["<Field />", []], ["<Select />", []], ["<ComposerPrimitive.Input />", []], // G-F9
  ] as const)("reads raw fields: %s (G-F3..G-F9)", (code, expected) => {
    expect(rawFields(code)).toEqual(expected);
  });
  it("Checkbox.tsx has no blanket exemption: it is scanned, its checkbox passes by its literal type, and a text input or select there would fail (G-F11)", () => {
    expect(files).toContain("ui/Checkbox.tsx");
    expect(rawFound.filter((e) => e.startsWith("ui/Checkbox.tsx::"))).toEqual([]);
    const own = readFileSync(resolve(src, "ui/Checkbox.tsx"), "utf8");
    expect(rawFields(own)).toEqual([]);
    expect(rawFields(own.replace('type="checkbox"', 'type="text"'))).toEqual(["input"]);
    expect(rawFields(`${own}\nconst x = <select>{o}</select>;`)).toEqual(["select"]);
  });
  it("exempts exactly the two primitive files, and scans every other file under ui/ (G-F10)", () => {
    expect(rawFound.some((e) => FIELD_PRIMITIVES.some((f) => e.startsWith(`${f}::`)))).toBe(false);
    expect(files.filter((f) => !FIELD_PRIMITIVES.includes(f) && f.startsWith("ui/")).length).toBeGreaterThan(0);
  });
  it("scans no test files and every other ts/tsx file (G6)", () => {
    expect(files.some((file) => /\.test\./.test(file))).toBe(false);
    expect(files).toContain("layout/AiServices.tsx");
    expect(files).toContain("ui/taskTab.ts");
  });
});
