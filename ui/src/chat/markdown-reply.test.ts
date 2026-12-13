import { expect, it, vi } from "vitest";
import { Lexer, Tokenizer } from "marked";
import { lexReply, MD_MAX_CHARS } from "./markdown-reply";
import { findMatches } from "./find-text";

it("projects visible text, not markdown punctuation", () => {
  expect(lexReply("**bo**ld\nnext\n\nmore")?.projection).toBe("bold\nnext\nmore");
  expect(findMatches(lexReply("**bo**ld")!.projection, "**")).toEqual([]);
});

it.each([
  ["B1 block HTML", "<div onclick=fixture>raw</div>", "<div onclick=fixture>raw</div>"],
  ["B1 inline HTML", "hi <b>x</b>", "hi <b>x</b>"],
  ["B2 inert destination", "[x](javascript:fixture)", "x javascript:fixture"],
  ["B3 Thai label", "[คู่มือ](https://example.com/a(b))", "คู่มือ https://example.com/a(b)"],
  ["B3 autolink", "<https://example.com>", "https://example.com"],
  ["B3 bare URL", "www.example.com", "www.example.com http://www.example.com"],
  ["B4 remote image", "![alt](https://example.com/a)", "alt"],
  ["B5 same-origin image", "![alt](/api/x)", "alt"],
  ["B6 entities", "&#x202E; &#8203; &amp;", "&#x202E; &#8203; &amp;"],
  ["B7 literal code", "`<b>`", "<b>"],
  ["B10 open fence", "```ts\r\nx", "x"],
  ["B10 fence opener", "```", ""],
  ["B10 half table", "| a | b |\n|---", "| a | b |\n|---"],
  ["B10 trailing star", "unfinished *", "unfinished *"],
  ["B13 intraword bold", "**ตัวหนา**ต่อกัน", "ตัวหนาต่อกัน"],
  ["empty", "", ""], ["blank", " \n\t", ""], ["escape", "\\*x", "*x"],
  ["task list", "- [x] done\n- [ ] todo", "[x] done\n[ ] todo"],
  ["nested list", "- a\n  - b\n    - c\n      - d", "a\nb\nc\nd"],
  ["table cells", "| ชื่อ | ค่า |\n| --- | --- |\n| ก | ข | extra |", "ชื่อ\nค่า\nก\nข"],
])("%s projects the displayed text", (_name, source, projection) => {
  expect(lexReply(source)?.projection).toBe(projection);
});

it("B11 caps length and silently falls back on lexer failure", () => {
  expect(lexReply("a".repeat(MD_MAX_CHARS))?.projection.length).toBe(MD_MAX_CHARS);
  expect(lexReply("a".repeat(MD_MAX_CHARS + 1))).toBeNull();
  const lexer = vi.spyOn(Lexer.prototype, "lex").mockImplementation(() => { throw new Error("fixture"); });
  try { expect(lexReply("**fallback**")).toBeNull(); } finally { lexer.mockRestore(); }
});

it.each([
  ["8k nested unordered", "- ".repeat(4_000) + "x"],
  ["98k nested unordered", "- ".repeat(49_000) + "x"],
  ["nested quotes", ">".repeat(6_000) + "x"],
  ["mixed ordered prefixes", "> 1) ".repeat(33) + "x"],
  ["markers separated by tabs", ">\t1.\t".repeat(33) + "x"],
])("rejects %s before calling the lexer", (_name, source) => {
  // The stub prevents a mutation of the guard from making the test run the expensive lexer.
  const lex = vi.spyOn(Lexer.prototype, "lex").mockReturnValue(Object.assign([], { links: {} }));
  try {
    expect(source.length).toBeLessThan(MD_MAX_CHARS);
    expect(lexReply(source)).toBeNull();
    expect(lex).not.toHaveBeenCalled();
  } finally { lex.mockRestore(); }
});

it.each([
  ["a longer closer", "```text\ncode\n```` \t\n", "- ".repeat(100)],
  ["an invalid backtick info string", "```te`xt\n", "> ".repeat(100)],
  ["an unclosed fence in a completed quote", "> ~~~text\n> code\n", "- ".repeat(100)],
])("bounds real containers after %s", (_name, before, markers) => {
  const method = markers.startsWith(">") ? "blockquote" : "list";
  const tokenize = vi.spyOn(Tokenizer.prototype, method).mockReturnValue(undefined);
  try {
    expect(lexReply(`${before}${markers}fixture`)).toBeNull();
    // Marked can probe the list method at a quote's outer block start; only
    // the candidate containing the deep prefixes must not reach the base parser.
    expect(tokenize.mock.calls.some(([src]) => src.startsWith(markers))).toBe(false);
  } finally { tokenize.mockRestore(); }
});

it("bounds recursion for indentation-nested lists before the next base tokenizer call", () => {
  // One marker per line: only the recursion counter can reject the nesting.
  const source = Array.from({ length: 314 }, (_, i) => `${"  ".repeat(i)}- x\n`).join("");
  expect(source.length).toBeLessThan(MD_MAX_CHARS);
  const input = source.padEnd(MD_MAX_CHARS, "x");
  const baseList = Tokenizer.prototype.list;
  let calls = 0;
  const list = vi.spyOn(Tokenizer.prototype, "list").mockImplementation(function (this: Tokenizer, src) {
    // Intercept excess work even if the production recursion guard is removed.
    if (++calls > 64) throw new Error("Unexpected list tokenizer work");
    return baseList.call(this, src);
  });
  try {
    expect(lexReply(input)).toBeNull();
    expect(calls).toBe(64);
  } finally { list.mockRestore(); }
});

it("bounds padded table cells before Marked expands sparse rows", () => {
  const header = `|${" h |".repeat(100)}\n|${" --- |".repeat(100)}\n`;
  expect(lexReply(header + "| x |\n".repeat(19))?.nodes[0]?.kind).toBe("table");
  // The original tokenizer must never receive the oversized table, even in a quote.
  const table = vi.spyOn(Tokenizer.prototype, "table");
  try {
    const source = (header + "| x |\n".repeat(300)).trimEnd().split("\n").map((line) => `> ${line}`).join("\n");
    expect(source.length).toBeLessThan(MD_MAX_CHARS);
    expect(lexReply(source)).toBeNull();
    expect(table).not.toHaveBeenCalled();
  } finally { table.mockRestore(); }
});

it.each([
  ["two columns", "| a | b |"],
  ["two columns with an escaped pipe", String.raw`| a\|b | c |`],
  ["four columns with an even backslash run", String.raw`| a\\|b | c | d |`],
])("does not charge a sparse non-table with %s in its header", (_name, header) => {
  const reply = lexReply(`${header}\n| --- | --- | --- |\n${"| x |\n".repeat(700)}`);
  expect(reply?.nodes.map((node) => node.kind)).toEqual(["para"]);
  expect(reply?.projection).toContain("| x |");
});

it("still bounds sparse tables with odd and even backslash runs before pipes", () => {
  const header = String.raw`| a\|b | c\\|d |` + "\n| --- | --- | --- |\n";
  expect(lexReply(header + "| x |\n")?.nodes[0]?.kind).toBe("table");
  expect(lexReply(header + "| x |\n".repeat(700))).toBeNull();
});

it("falls back when the render work budget is exceeded even without tables", () => {
  const blocks = "---\n\n";
  expect(lexReply(blocks.repeat(100))?.nodes).toHaveLength(100);
  expect(lexReply(blocks.repeat(9_000))).toBeNull();
});

it("preserves UTF-16 offsets through formatting and grapheme expansion", () => {
  const reply = lexReply("**กี่**👩‍💻 **bo**ld")!;
  expect(reply.nodes).toMatchObject([{ children: [
    { kind: "strong", children: [{ start: 0, end: 3 }] }, { start: 3, end: 9 },
    { kind: "strong", children: [{ start: 9, end: 11 }] }, { start: 11, end: 13 },
  ] }]);
  for (const [query, start, end] of [["ก", 0, 3], ["💻", 3, 8], ["bold", 9, 13]] as const) {
    expect(findMatches(reply.projection, query)).toEqual([{ start, end }]);
  }
  expect(findMatches(lexReply("x ".repeat(1001))!.projection, "x")).toHaveLength(1000);
});

it("B16 caps headings at h6 and clamps ordered-list starts", () => {
  expect(lexReply("# a\n## b\n### c\n#### d\n##### e\n###### f")?.nodes)
    .toMatchObject([3, 4, 5, 6, 6, 6].map((level) => ({ kind: "heading", level })));
  expect(lexReply("0. a\n\n---\n\n999999999. b")?.nodes)
    .toMatchObject([{ kind: "list", start: 0 }, { kind: "hr" }, { kind: "list", start: 1_000_000 }]);
});
