import { expect, it, vi } from "vitest";
import { Lexer } from "marked";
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
