import { Lexer, Tokenizer, type MarkedToken, type Token, type Tokens } from "marked";
import { spoofable } from "../bridge/management";

export const MD_MAX_CHARS = 100_000;
const MAX_PREFIX_DEPTH = 64;
const MAX_TABLE_CELLS = 2_048;
const MAX_RENDER_UNITS = 8_192;
const LIMIT = new Error("Markdown work limit");

// Bound the work of peeling real container markers on one line. Indentation
// alone is not a container; nesting across lines is bounded by tokenizer depth.
function tooDeep(line: string): boolean {
  const prefix = /[ \t]+|>|(?:[-+*]|\d{1,9}[.)])[ \t]/y;
  let depth = 0;
  for (let match; (match = prefix.exec(line));) {
    if (match[0][0] === " " || match[0][0] === "\t") continue;
    if (++depth > MAX_PREFIX_DEPTH) return true;
  }
  return false;
}

function exceedsPrescanDepth(text: string): boolean {
  for (const line of text.split(/\r\n?|\n/)) {
    if (tooDeep(line)) return true;
    // Once a fence is possible, defer to Marked's block boundaries. A line-based
    // guess could mistake code for containers, or leave a fake fence open across
    // a real list/quote. The tokenizer checks depth before descending instead.
    if (line.includes("```") || line.includes("~~~")) break;
  }
  return false;
}

// Count cells the same way as Marked's splitCells: an odd run of backslashes
// escapes a pipe, and blank cells at either edge are discarded.
function headerWidth(header: string, content: RegExp): number {
  let first = -1;
  let last = -1;
  let width = 1;
  for (const { index } of header.matchAll(/\|/g)) {
    let start = index;
    while (start > 0 && header[start - 1] === "\\") start--;
    if ((index - start) % 2 !== 0) continue;
    if (first === -1) first = index;
    last = index;
    width++;
  }
  if (first === -1) return content.test(header) ? 1 : 0;
  if (!content.test(header.slice(0, first))) width--;
  if (!content.test(header.slice(last + 1))) width--;
  return width;
}

class BoundedTokenizer extends Tokenizer {
  private cells = 0;
  private depth = 0;

  override space(src: string) {
    // Marked calls this at each block start; a fence consumes its literal body
    // in one token, including nested fences, without checking those lines here.
    if (tooDeep(src)) throw LIMIT;
    return super.space(src);
  }

  private container<T>(src: string, parse: () => T): T {
    // Marked can also replay a list/quote directly, without going through space().
    if (this.depth >= MAX_PREFIX_DEPTH || tooDeep(src)) throw LIMIT;
    this.depth++;
    try { return parse(); } finally { this.depth--; }
  }

  override list(src: string) {
    if (!this.rules.block.list.test(src)) return;
    return this.container(src, () => super.list(src));
  }

  override blockquote(src: string) {
    if (!this.rules.other.blockquoteStart.test(src)) return;
    return this.container(src, () => super.blockquote(src));
  }

  override table(src: string) {
    const { other, block } = this.rules;
    const candidate = other.tableHeader.exec(src);
    if (!candidate || !other.tableDelimiter.test(candidate[2]!)) return;
    const width = candidate[2]!.replace(other.tableAlignChars, "").split("|").length;
    if (headerWidth(candidate[1]!, other.tableContent) !== width) return;
    const table = block.table.exec(src);
    if (!table) return;
    // Use Marked's own boundaries (including inside lists/quotes). Its delimiter
    // gives the padded width; count rows before super.table allocates any cells.
    const body = table[3] ?? "";
    let rows = 0;
    if (other.tableContent.test(body)) {
      rows = 1;
      const trimmed = body.replace(other.tableRowBlankLine, "");
      for (let i = 0; i < trimmed.length; i++) if (trimmed[i] === "\n") rows++;
    }
    this.cells += width * (1 + rows);
    if (this.cells > MAX_TABLE_CELLS) throw LIMIT;
    return super.table(src);
  }
}

function visibleUrl(url: string): string {
  if (!spoofable(url)) return url;
  return Array.from(url, (char) => spoofable(char)
    ? `\\u{${char.codePointAt(0)!.toString(16).toUpperCase()}}`
    : char).join("");
}
type Leaf = { kind: "text"; start: number; end: number };
type Children = { children: RenderNode[] };
type Level = 3 | 4 | 5 | 6;
export type RenderNode = Leaf
  | ({ kind: "para" | "blockquote" | "item" | "strong" | "em" | "del" } & Children)
  | ({ kind: "heading"; level: Level } & Children)
  | ({ kind: "list"; ordered: boolean; start: number } & Children)
  | ({ kind: "link"; url: Leaf } & Children)
  | { kind: "image"; alt: Leaf }
  | { kind: "code"; lang?: string; text: string; body: Leaf }
  | { kind: "codespan" | "literalBlock"; body: Leaf }
  | { kind: "table"; align: Tokens.Table["align"]; header: RenderNode[][]; rows: RenderNode[][][] }
  | { kind: "hr" | "br" };
export type Reply = { nodes: RenderNode[]; projection: string };

/** Lex only; the projection and React renderer share the same text leaves (UTF-16 offsets). */
export function lexReply(text: string): Reply | null {
  if (text.length > MD_MAX_CHARS || exceedsPrescanDepth(text)) return null;
  let projection = "";
  let boundary = false;
  let renderUnits = 0;
  function spend(units = 1) {
    renderUnits += units;
    if (renderUnits > MAX_RENDER_UNITS) throw LIMIT;
  }
  let endSpace: Leaf | undefined;
  function trimEndSpace() {
    if (!endSpace) return;
    projection = projection.slice(0, -1);
    endSpace.end--;
    endSpace = undefined;
  }
  function leaf(value: string, preserve = false): Leaf {
    spend();
    if (!preserve) {
      value = value.replace(/[ \t\r\n\f]+/g, " ");
      if (boundary || !projection || endSpace) value = value.replace(/^ /, "");
    }
    if (value && boundary) {
      if (projection && !projection.endsWith("\n")) projection += "\n";
      boundary = false;
    }
    const start = projection.length;
    projection += value;
    const result: Leaf = { kind: "text", start, end: projection.length };
    if (value) endSpace = !preserve && value.endsWith(" ") ? result : undefined;
    return result;
  }
  function lineBoundary() {
    trimEndSpace();
    boundary = true;
  }
  function block(node: () => RenderNode): RenderNode {
    lineBoundary();
    const result = node();
    lineBoundary();
    return result;
  }
  const children = (tokens: Token[]) => tokens.flatMap((token) => convert(token as MarkedToken));
  const cells = (row: Tokens.TableCell[]) => {
    spend(row.length + 1); // Cells and their row also create DOM nodes, even when empty.
    return row.map((cell) => {
      lineBoundary();
      return children(cell.tokens);
    });
  };

  function convert(token: MarkedToken): RenderNode | RenderNode[] {
    spend();
    switch (token.type) {
      case "space": return [];
      case "paragraph": return block(() => ({ kind: "para", children: children(token.tokens) }));
      case "heading": return block(() => ({ kind: "heading", level: Math.min(6, token.depth + 2) as Level, children: children(token.tokens) }));
      case "blockquote": return block(() => ({ kind: "blockquote", children: children(token.tokens) }));
      case "list": return block(() => ({ kind: "list", ordered: token.ordered,
        start: Math.max(0, Math.min(1_000_000, Math.trunc(Number(token.start)))), children: children(token.items) }));
      case "list_item": return block(() => ({ kind: "item", children: children(token.tokens) }));
      case "table":
        spend(4);
        return block(() => ({ kind: "table", align: token.align, header: cells(token.header), rows: token.rows.map(cells) }));
      case "code":
        spend(8);
        return block(() => ({ kind: "code", lang: token.lang, text: token.text, body: leaf(token.text, true) }));
      case "codespan":
        spend();
        return { kind: "codespan", body: leaf(token.text, true) };
      case "hr": return block(() => ({ kind: "hr" }));
      case "br": trimEndSpace(); leaf("\n", true); boundary = true; return { kind: "br" };
      case "strong": case "em": case "del": return { kind: token.type, children: children(token.tokens) };
      case "link": {
        // An autolink whose label is already its address need only show that address once.
        const label = token.autolink
          ? token.text === token.href ? [] : [leaf(visibleUrl(token.text))]
          : children(token.tokens);
        if (label.length) label.push(leaf(" "));
        return { kind: "link", children: label, url: leaf(visibleUrl(token.href)) };
      }
      case "image":
        // The localized block placeholder interrupts prose on both sides, even with no alt text.
        spend(4);
        return block(() => ({ kind: "image", alt: leaf(token.text) }));
      case "html": return token.block ? block(() => ({ kind: "literalBlock", body: leaf(token.raw, true) })) : leaf(token.raw);
      // Marked can decode numeric character references in inline text. Draw the literal source.
      case "text": return token.tokens ? children(token.tokens) : leaf(token.raw);
      case "escape": return leaf(token.text);
      default: return leaf((token as Token).raw); // Includes task markers and future token types.
    }
  }

  try {
    const nodes = children(new Lexer({ gfm: true, breaks: true, tokenizer: new BoundedTokenizer() }).lex(text));
    trimEndSpace();
    return { nodes, projection };
  } catch {
    return null;
  }
}
