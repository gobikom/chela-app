import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// `className` on a primitive is layout only (AGENTS.md). Text size, colour and weight come from the primitive's props (Card `size` / `tone`),
// or from an inner element. This fails on any <Card>, <Switch> or <Checkbox> whose className carries a text-* or font-* utility.
const TEXT = /(?:^|:)(?:text-(?!center$|start$|end$|left$|right$|wrap$|nowrap$|balance$|ellipsis$|clip$)|font-|leading-|tracking-|italic$|uppercase$|truncate$)/;
const PRIMITIVES = new Set(["Card", "Switch", "Checkbox"]);

export function textClassNames(source: string): string[] {
  const file = ts.createSourceFile("x.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  // Same-file string constants (`const CARD = "…"`) are resolved, so typography can't hide behind a name.
  const consts = new Map<string, ts.Node>();
  const findConsts = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) consts.set(n.name.text, n.initializer);
    ts.forEachChild(n, findConsts);
  };
  findConsts(file);
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && PRIMITIVES.has(node.tagName.getText(file))) {
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || attr.name.getText(file) !== "className" || !attr.initializer) continue;
        const text: string[] = [];
        const seen = new Set<string>();
        const collect = (n: ts.Node) => {
          if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) text.push(n.text);
          if (ts.isIdentifier(n) && consts.has(n.text) && !seen.has(n.text)) {
            seen.add(n.text);
            collect(consts.get(n.text)!);
          }
          ts.forEachChild(n, collect);
        };
        collect(attr.initializer);
        for (const token of text.join(" ").split(/\s+/)) if (token && TEXT.test(token)) out.push(`${node.tagName.getText(file)}::${token}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

const roots = [resolve(process.cwd(), "src"), resolve(process.cwd(), "gallery")];
const files = roots.flatMap((root) => readdirSync(root, { recursive: true, encoding: "utf8" }).map((f) => resolve(root, f)))
  .filter((f) => /\.tsx$/.test(f) && !/\.test\.tsx$/.test(f) && !/[\\/]ui[\\/](Card|Switch)\.tsx$/.test(f));

describe("primitive className is layout only (Card, Switch)", () => {
  it("no <Card> or <Switch> passes text size, colour, weight or font classes through className", () => {
    const bad = files.flatMap((f) => textClassNames(readFileSync(f, "utf8")).map((t) => `${f.split("/ui/").pop()}: ${t}`));
    expect(bad).toEqual([]);
  });
  it("the matcher flags text, font and leading utilities, and lets layout and alignment through", () => {
    expect(textClassNames('<Card className="flex gap-2 text-sm font-semibold hover:text-fg" />')).toEqual(["Card::text-sm", "Card::font-semibold", "Card::hover:text-fg"]);
    expect(textClassNames('<Switch className={`-my-2 ${x ? "text-muted" : ""}`} />')).toEqual(["Switch::text-muted"]);
    expect(textClassNames('<Card className="m-6 w-56 text-center" />')).toEqual([]);
    expect(textClassNames('<div className="text-sm"><Card className="mt-4" /></div>')).toEqual([]);
    expect(textClassNames('const CARD = "w-full text-sm"; const x = <Card className={CARD} />;')).toEqual(["Card::text-sm"]);
    expect(textClassNames('const BOX = `mt-2 ${"font-medium"}`; const x = <Card className={`${BOX} grow`} />;')).toEqual(["Card::font-medium"]);
  });
});
