import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { visible } from "./changes-data";

const joined = (text: string) => visible(text).map((part) => part.text).join("");
const markers = (text: string) => visible(text).filter((part) => part.marker).map((part) => part.text);
const token = (cp: number) => "⟨U+" + cp.toString(16).toUpperCase().padStart(4, "0") + "⟩";

describe("visible(): hidden characters are shown, never drawn raw (B15)", () => {
  it("keeps plain text, newlines and tabs exactly", () => {
    const text = "line one\n\tindented ก ไทย 😀 ←\nlast";
    expect(visible(text)).toEqual([{ text, marker: false }]);
    expect(visible("")).toEqual([]);
  });

  const classes: [string, number[]][] = [
    ["C0 controls except newline and tab", [0x00, 0x01, 0x07, 0x08, 0x0b, 0x0c, 0x0d, 0x1b, 0x1f]],
    ["DEL", [0x7f]],
    ["C1 controls", [0x80, 0x85, 0x9f]],
    ["bidi embeddings and overrides", [0x202a, 0x202b, 0x202c, 0x202d, 0x202e]],
    ["bidi isolates", [0x2066, 0x2067, 0x2068, 0x2069]],
    ["directional marks", [0x200e, 0x200f, 0x061c]],
    ["zero-width characters", [0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]],
    ["line and paragraph separators", [0x2028, 0x2029]],
    ["other invisibles: soft hyphen, Mongolian vowel separator, interlinear marks, tag characters", [0xad, 0x180e, 0xfff9, 0xfffa, 0xfffb, 0xe0001, 0xe0020, 0xe007f]],
    ["invisible fillers, variation selectors and joiners (Default_Ignorable_Code_Point)", [0x3164, 0xffa0, 0x115f, 0x1160, 0xe0100, 0xfe00, 0xfe0f, 0x180b, 0x034f, 0x17b4, 0x2061]],
  ];
  for (const [name, points] of classes) {
    it("shows " + name, () => {
      for (const cp of points) {
        const char = String.fromCodePoint(cp);
        expect(visible("a" + char + "b"), "U+" + cp.toString(16)).toEqual([
          { text: "a", marker: false },
          { text: token(cp), marker: true },
          { text: "b", marker: false },
        ]);
        expect(joined("a" + char + "b")).not.toContain(char);
      }
    });
  }

  it("every code point of every class is covered: none of them survives into the output raw", () => {
    const all: number[] = [];
    for (let cp = 0; cp <= 0x1f; cp++) if (cp !== 0x0a && cp !== 0x09) all.push(cp);
    for (let cp = 0x7f; cp <= 0x9f; cp++) all.push(cp);
    for (let cp = 0x200b; cp <= 0x200f; cp++) all.push(cp);
    for (let cp = 0x2028; cp <= 0x202e; cp++) all.push(cp);
    for (let cp = 0x2066; cp <= 0x2069; cp++) all.push(cp);
    all.push(0x061c, 0x2060, 0xfeff);
    for (const cp of all) expect(joined(String.fromCodePoint(cp)), "U+" + cp.toString(16)).toBe(token(cp));
  });

  it("the Trojan Source case: a right-to-left override never reaches the output raw", () => {
    const text = "if (isAdmin\u202E \u2066// check\u2069) {";
    expect(markers(text)).toEqual(["⟨U+202E⟩", "⟨U+2066⟩", "⟨U+2069⟩"]);
    expect(joined(text)).toBe("if (isAdmin⟨U+202E⟩ ⟨U+2066⟩// check⟨U+2069⟩) {");
  });

  it("merges a run of hidden characters into one marker part", () => {
    expect(visible("\u200B\u200C\u200D")).toEqual([{ text: "⟨U+200B⟩⟨U+200C⟩⟨U+200D⟩", marker: true }]);
  });

  it("CRLF is an ordinary line break with no marker; only a lone CR is marked", () => {
    expect(visible("a\r\nb\r\n")).toEqual([{ text: "a\nb\n", marker: false }]);
    expect(visible("a\rb")).toEqual([{ text: "a", marker: false }, { text: "⟨U+000D⟩", marker: true }, { text: "b", marker: false }]);
    expect(visible("a\r\r\nb").map((part) => part.text)).toEqual(["a", "⟨U+000D⟩", "\nb"]);
    expect(visible("a\n\r")).toEqual([{ text: "a\n", marker: false }, { text: "⟨U+000D⟩", marker: true }]);
  });

  it("an invisible backdoor shows: a Hangul filler inside a destructuring pattern is marked", () => {
    const text = "const { timeout,\u3164} = req.query;";
    expect(visible(text)).toEqual([
      { text: "const { timeout,", marker: false },
      { text: "⟨U+3164⟩", marker: true },
      { text: "} = req.query;", marker: false },
    ]);
  });

  it("shows the blank glyphs the bridge name rule treats as invisible: braille blank, U+FFFC, U+303F, U+16FE4, U+1D159", () => {
    for (const cp of [0x2800, 0xfffc, 0x303f, 0x16fe4, 0x1d159]) {
      expect(visible("a" + String.fromCodePoint(cp) + "b").map((part) => part.text), "U+" + cp.toString(16)).toEqual(["a", token(cp), "b"]);
    }
  });

  it("covers every range of the bridge's shared 'invisible' list (scripts/name-chars.json)", () => {
    const shared = JSON.parse(readFileSync(resolve(process.cwd(), "../scripts/name-chars.json"), "utf8")) as { invisible: [string, string][] };
    expect(shared.invisible.length).toBeGreaterThan(10);
    const missed: string[] = [];
    for (const [from, to] of shared.invisible) {
      for (let cp = parseInt(from.slice(2), 16); cp <= parseInt(to.slice(2), 16); cp++) {
        if (visible("a" + String.fromCodePoint(cp)).length !== 2) missed.push("U+" + cp.toString(16));
      }
    }
    expect(missed).toEqual([]);
  });

  it("marks overlay combining marks, which can change what the previous character reads as: = plus U+0338", () => {
    expect(visible("a=\u0338b").map((part) => part.text)).toEqual(["a=", "⟨U+0338⟩", "b"]);
    expect(visible("x\u0334y").some((part) => part.marker)).toBe(true);
  });

  it("covers every range of the bridge's shared 'overlay_marks' list (scripts/name-chars.json)", () => {
    const shared = JSON.parse(readFileSync(resolve(process.cwd(), "../scripts/name-chars.json"), "utf8")) as { overlay_marks: [string, string][] };
    expect(shared.overlay_marks.length).toBeGreaterThan(5);
    const missed: string[] = [];
    for (const [from, to] of shared.overlay_marks) {
      for (let cp = parseInt(from.slice(2), 16); cp <= parseInt(to.slice(2), 16); cp++) {
        if (visible("a" + String.fromCodePoint(cp)).length !== 2) missed.push("U+" + cp.toString(16));
      }
    }
    expect(missed).toEqual([]);
  });

  it("ordinary combining marks stay unmarked: Thai vowels and tone marks, Latin accents", () => {
    for (const text of ["ภาษาไทย น้ำ", "ที่นี่ ก็ได้ เสร็จ เดี๋ยว", "cafe\u0301 n\u0303 \u00E9"]) {
      expect(visible(text), text).toEqual([{ text, marker: false }]);
    }
  });

  it("leaves visible code points alone: emoji, astral, spaces, Thai and accents", () => {
    const text = "\u{1F600}\u{10FFFF}\u00A0\u2003 \u00E9 \u0E01\u0E31 \u2588";
    expect(visible(text)).toEqual([{ text, marker: false }]);
  });

  it("never turns text into markup: output parts are plain strings", () => {
    const text = '<img src=x onerror="alert(1)"> <a href="https://example.com">x</a> [l](http://e.com) # h';
    expect(visible(text)).toEqual([{ text, marker: false }]);
  });
});
