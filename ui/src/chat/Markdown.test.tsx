import { readFileSync, readdirSync } from "node:fs";
import { useRef, useState } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Lexer } from "marked";
import { expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { Markdown } from "./Markdown";
import type { CopyResult } from "./CopyButton";
import { lexReply } from "./markdown-reply";
import { findMatches } from "./find-text";

const destinations = ["javascript:fixture", "data:text/plain,fixture", "vbscript:fixture", "file:///fixture", "relative", "//example.com", "http://example.com", "https://example.com", "mailto:a@example.com"];
const images = ["https://example.com/p.gif", "/api/x"];
const entities = "&#x202E; &#8203; &amp;";
const code = "  <b> กี่ العربية\u202E\t \n\n";
const table = "| ชื่อ | **ค่า** |\n| :---: | ---: |\n| ก | ข |";
const fences = `\`\`\`ts\n${code}\`\`\``;
const headings = "# a\n## b\n### c\n#### d\n##### e\n###### f";
const MD_CORPUS = [
  "<div onclick=fixture>block</div>", "hi <b>bold</b> <!-- note --> <script>fixture</script>",
  ...destinations.map((url) => `[label](${url})`), ...images.map((url) => `![alt](${url})`),
  entities, `![${entities}](/x) [${entities}](&#x202E;)`, "`<b> العربية\u202E`", fences,
  "**bo**ld *em* ~~del~~\nnext\n\n---\n\n> quote\n\n- [x] done\n\n0. ordered", table, headings,
  "**ตัวหนา**ต่อกัน", "```ts\nunfinished", "| a | b |\n|---", "unfinished *", "```\u202E\nx\n```",
  // CommonMark raw HTML, references, nested image labels, titles and escaped destinations.
  '<a href="foo" title="bar" class="baz">', "<textarea>\n<em>text</em>\n</textarea>",
  '<![CDATA[<sender>John Smith</sender>]]>', '<?php echo $a; ?>', '<!DOCTYPE html>',
  '[foo][bar]\n\n[bar]: /url "title"', '[link](<foo bar>)', '[link](foo\\(and\\)bar)',
  '[![moon](moon.jpg)](/uri)', '![foo *bar*][]\n\n[foo *bar*]: train.jpg "train & tracks"',
  // GFM autolinks, tagfilter and literal task markers.
  "<https://example.com> www.commonmark.org http://example.com [www.example.com](/x) foo@bar.example.com",
  "<title> <textarea> <style> <xmp> <iframe> <noembed> <noframes> <script> <plaintext>",
  '- [ ] unchecked\n  - [x] checked', '<video poster="/fixture"><source src="/fixture"></video>',
  '<svg><image href="/fixture"/></svg>',
];

function Fixture({ source, query = "" }: { source: string; query?: string }) {
  const activeRef = useRef<HTMLElement>(null);
  const [result, setResult] = useState<CopyResult>();
  const tree = lexReply(source);
  return tree ? <><Markdown tree={tree} matches={findMatches(tree.projection, query)} activeIndex={0}
    activeRef={activeRef} beginCopy={() => setResult} />
    {result === "copied" && <span role="status">{en["copy.copied"]}</span>}</> : <p>{source}</p>;
}

const tags = new Set("p br h3 h4 h5 h6 ul ol li strong em del code pre bdi blockquote hr table thead tbody tr th td mark span button div".split(" "));
const attrs = /^(class|data-active|data-md|aria-[\w-]+|type|scope|dir|start|role|tabindex)$/;
it("allowlist walker: only fixed HTML and decorative stroke SVGs", () => {
  const { container } = render(<>{MD_CORPUS.map((source, i) => <Fixture key={i} source={source} query="x" />)}</>);
  const elements = [...container.querySelectorAll("*")];
  expect(elements.length).toBeGreaterThan(MD_CORPUS.length);
  for (const el of elements) {
    const svg = el.namespaceURI === "http://www.w3.org/2000/svg";
    expect(svg ? ["svg", "path"].includes(el.localName) : tags.has(el.localName)).toBe(true);
    for (const { name } of el.attributes) {
      const decoration = el.localName === "svg"
        ? /^(focusable|width|height|viewBox|fill|stroke|stroke-width|stroke-linecap|stroke-linejoin)$/.test(name)
        : el.localName === "path" && name === "d";
      expect(attrs.test(name) || (svg && decoration), `${el.localName}.${name}`).toBe(true);
    }
    if (el.localName === "svg") {
      expect(el).toHaveAttribute("aria-hidden", "true");
      expect(el.parentElement?.matches('button, [data-md="image"]')).toBe(true);
    }
  }
  expect(container.querySelector("[href], [src]")).toBeNull();
});

it("B1/B6 draws block HTML, inline HTML and character references literally", () => {
  const source = `<div onclick=fixture>raw</div>\n\nHello <b>raw</b> ${entities}\n\n![${entities}](/x) [${entities}](&#x202E;)`;
  const { container } = render(<Fixture source={source} />);
  expect(container.textContent).toContain("<div onclick=fixture>raw</div>");
  expect(container.textContent).toContain(`Hello <b>raw</b> ${entities}`);
  expect(container.textContent).toContain(`Image not shown: ${entities}`);
  expect(container.textContent).not.toMatch(/[\u202E\u200B]/);
  expect(container.querySelector("[onclick], b")).toBeNull();
});

it.each(destinations)("B2/B3 link %s is inert and LTR", (url) => {
  const { container } = render(<Fixture source={`[label](${url})`} />);
  expect(container.textContent).toBe(`label ${url}`);
  expect(container.querySelector('bdi[data-md="url"][dir="ltr"]')?.textContent).toBe(url);
  expect(container.querySelector("button, a, [href]")).toBeNull();
});

it("makes literal hidden URL characters visible and searchable without making the address actionable", () => {
  const { container } = render(<Fixture source={"[label](https://example.com/a\u202Etxt\u200B)"} query={"a\\u{202E}txt\\u{200B}"} />);
  const address = container.querySelector('bdi[data-md="url"][dir="ltr"]');
  expect(address?.textContent).toBe("https://example.com/a\\u{202E}txt\\u{200B}");
  expect(address?.querySelector("mark")?.textContent).toBe("a\\u{202E}txt\\u{200B}");
  expect(container.querySelector("a, button, [href]")).toBeNull();
});

it("also makes hidden characters visible in an auto-generated URL label", () => {
  const { container } = render(<Fixture source={"www.example.com/a\u202Etxt"} />);
  expect(container.textContent).toBe("www.example.com/a\\u{202E}txt http://www.example.com/a\\u{202E}txt");
});

it.each(["diagram", ""])("matches visible spacing but not across an image block (alt: %s)", (alt) => {
  const source = `alpha   **beta** before ![${alt}](/api/x)   after`;
  const { container, rerender } = render(<Fixture source={source} query="alpha beta" />);
  expect(container.textContent).toBe(`alpha beta beforeImage not shown: ${alt}after`);
  expect([...container.querySelectorAll("mark")].map((node) => node.textContent)).toEqual(["alpha ", "beta"]);
  for (const query of ["before after", "diagram after"]) {
    rerender(<Fixture source={source} query={query} />);
    expect(container.querySelector("mark")).toBeNull();
  }
});

it.each(images)("B4/B5 image %s is only a placeholder", (url) => {
  const { container } = render(<Fixture source={`![<alt>](${url})`} />);
  expect(container.textContent).toBe("Image not shown: <alt>");
  expect(container.querySelector("img, [src]")).toBeNull();
});

it("B7/B12 isolates code and copies the exact lexer text without formatting", async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  try {
    const { container } = render(<Fixture source={`\`<b> العربية\u202E\`\n\n${fences}`} query="กี่" />);
    expect(container.querySelector('p code bdi[dir="ltr"]')?.textContent).toBe("<b> العربية\u202E");
    expect(container.querySelector('pre[dir="ltr"] code bdi[dir="ltr"]')?.textContent).toBe(code);
    expect(container.querySelector("pre mark")).toHaveTextContent("กี่");
    await user.click(screen.getByRole("button", { name: en["copy.code_label"] }));
    expect(await screen.findByText(en["copy.copied"], { selector: '[role="status"]' })).toBeVisible();
    expect(write).toHaveBeenCalledExactlyOnceWith(code);
  } finally { write.mockRestore(); }
});

it("renders tab-indented code and its Copy control inside a list item", () => {
  const source = "- outer\n\n  " + "\t".repeat(36) + "fixture";
  render(<Fixture source={source} />);
  const item = within(screen.getByRole("list")).getByRole("listitem");
  expect(item.querySelector("pre code")?.textContent).toBe(" ".repeat(138) + "fixture");
  expect(item.querySelector("pre")).toHaveAttribute("tabindex", "0");
  expect(within(item).getByRole("button", { name: en["copy.code_label"] })).toBeVisible();
});

it("renders top-level indented code without treating spaces as nesting", () => {
  const { container } = render(<Fixture source={" ".repeat(200) + "fixture"} />);
  expect(container.querySelector("pre code")?.textContent).toBe(" ".repeat(196) + "fixture");
  expect(screen.getByRole("button", { name: en["copy.code_label"] })).toBeVisible();
});

it.each([
  ["backticks", "```text", "```", "", ""],
  ["tildes with backticks in the info string", "~~~te`xt", "~~~~ \t", "", ""],
  ["a shorter, different, or annotated fence inside", "````text", "`````", "```\n~~~~\n```` text\n", ""],
  ["an unclosed fence", "```text", "", "", ""],
  ["a fence inside a quote", "> ```text", "> ```", "", "> "],
])("keeps deeply indented literal code and its Copy control (%s)", (_name, open, close, before, prefix) => {
  const text = before + " ".repeat(130) + "fixture";
  const { container } = render(<Fixture source={`${open}\n${before}${prefix}${" ".repeat(130)}fixture${close ? `\n${close}` : ""}`} />);
  expect(container.querySelector("pre code")?.textContent).toBe(text);
  expect(screen.getByRole("button", { name: en["copy.code_label"] })).toBeVisible();
});

it("B13/B14/B16 draws Thai and a keyboard-focusable, labelled table with column headers", async () => {
  await i18n.changeLanguage("th");
  try {
    render(<Fixture source={`${headings}\n\n# หัวข้อ\n\n**ตัวหนา**ต่อกัน\n\n${table}`} query="ต่า" />);
    expect(screen.getAllByRole("heading").map((h) => h.tagName)).toEqual(["H3", "H4", "H5", "H6", "H6", "H6", "H3"]);
    expect(screen.getByText("ตัวหนา").tagName).toBe("STRONG");
    const region = screen.getByRole("region", { name: "ตารางในคำตอบ" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("columnheader", { name: "ค่า" })).toHaveAttribute("scope", "col");
    expect(screen.getByRole("cell", { name: "ข" })).toBeVisible();
  } finally { await i18n.changeLanguage("en"); }
});

it("B11 never logs corpus data or lexer errors; the fallback is literal", () => {
  const methods = Object.keys(console).filter((key) => typeof console[key as keyof Console] === "function") as (keyof Console)[];
  const spies = methods.map((key) => vi.spyOn(console, key).mockImplementation(() => {}));
  const source = "**fixture fallback**";
  const view = render(<>{MD_CORPUS.map((part, i) => <Fixture key={i} source={part} />)}</>);
  const lexer = vi.spyOn(Lexer.prototype, "lex").mockImplementation(() => { throw new Error(source); });
  try {
    view.rerender(<Fixture source={source} />);
    expect(view.container.textContent).toBe(source);
    expect(spies.flatMap((spy) => spy.mock.calls)).toHaveLength(0);
  } finally { lexer.mockRestore(); spies.forEach((spy) => spy.mockRestore()); }
});

it("chat JSX never uses HTML insertion APIs", () => {
  for (const file of readdirSync("src/chat").filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"))) {
    expect(readFileSync(`src/chat/${file}`, "utf8"), file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML/);
  }
});
