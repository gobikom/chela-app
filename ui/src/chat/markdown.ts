import { Lexer, type MarkedToken, type Token, type Tokens } from "marked";

export const MD_MAX_CHARS = 100_000;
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
  if (text.length > MD_MAX_CHARS) return null;
  let projection = "";
  let boundary = false;
  function leaf(value: string): Leaf {
    if (value && boundary) {
      if (projection && !projection.endsWith("\n")) projection += "\n";
      boundary = false;
    }
    const start = projection.length;
    projection += value;
    return { kind: "text", start, end: projection.length };
  }
  function block(node: () => RenderNode): RenderNode {
    boundary = true;
    const result = node();
    boundary = true;
    return result;
  }
  const children = (tokens: Token[]) => tokens.flatMap((token) => convert(token as MarkedToken));
  const cells = (row: Tokens.TableCell[]) => row.map((cell) => {
    boundary = true;
    return children(cell.tokens);
  });

  function convert(token: MarkedToken): RenderNode | RenderNode[] {
    switch (token.type) {
      case "space": return [];
      case "paragraph": return block(() => ({ kind: "para", children: children(token.tokens) }));
      case "heading": return block(() => ({ kind: "heading", level: Math.min(6, token.depth + 2) as Level, children: children(token.tokens) }));
      case "blockquote": return block(() => ({ kind: "blockquote", children: children(token.tokens) }));
      case "list": return block(() => ({ kind: "list", ordered: token.ordered,
        start: Math.max(0, Math.min(1_000_000, Math.trunc(Number(token.start)))), children: children(token.items) }));
      case "list_item": return block(() => ({ kind: "item", children: children(token.tokens) }));
      case "table": return block(() => ({ kind: "table", align: token.align, header: cells(token.header), rows: token.rows.map(cells) }));
      case "code": return block(() => ({ kind: "code", lang: token.lang, text: token.text, body: leaf(token.text) }));
      case "codespan": return { kind: "codespan", body: leaf(token.text) };
      case "hr": return block(() => ({ kind: "hr" }));
      case "br": leaf("\n"); return { kind: "br" };
      case "strong": case "em": case "del": return { kind: token.type, children: children(token.tokens) };
      case "link": {
        // An autolink whose label is already its address need only show that address once.
        const label = token.autolink && token.text === token.href ? [] : children(token.tokens);
        if (label.length) label.push(leaf(" "));
        return { kind: "link", children: label, url: leaf(token.href) };
      }
      case "image":
        // The localized placeholder interrupts the prose but is not itself searchable.
        boundary = true;
        return { kind: "image", alt: leaf(token.text) };
      case "html": return token.block ? block(() => ({ kind: "literalBlock", body: leaf(token.raw) })) : leaf(token.raw);
      // Marked can decode numeric character references in inline text. Draw the literal source.
      case "text": return token.tokens ? children(token.tokens) : leaf(token.raw);
      case "escape": return leaf(token.text);
      default: return leaf((token as Token).raw); // Includes task markers and future token types.
    }
  }

  try {
    const nodes = children(new Lexer({ gfm: true, breaks: true }).lex(text));
    return { nodes, projection };
  } catch {
    return null;
  }
}
