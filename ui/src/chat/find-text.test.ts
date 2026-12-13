import { describe, expect, it } from "vitest";
import { findMatches } from "./find-text";

describe("findMatches", () => {
  it("ignores Latin case", () => {
    expect(findMatches("hello HELLO", "Hello")).toEqual([{ start: 0, end: 5 }, { start: 6, end: 11 }]);
  });
  it("finds Thai words on grapheme boundaries", () => {
    expect(findMatches("ที่นี่ที่", "ที่")).toEqual([{ start: 0, end: 3 }, { start: 6, end: 9 }]);
  });
  it.each(["ก", "่"])("expands Thai query %s to the whole grapheme", (query) => {
    expect(findMatches("กี่", query)).toEqual([{ start: 0, end: 3 }]);
  });
  it("merges overlapping matches but not adjacent ones", () => {
    expect(findMatches("aaa", "aa")).toEqual([{ start: 0, end: 3 }]);
    expect(findMatches("aa", "a")).toEqual([{ start: 0, end: 1 }, { start: 1, end: 2 }]);
  });
  it("matches metacharacters literally", () => {
    expect(findMatches("x.*(y", ".*(")).toEqual([{ start: 1, end: 4 }]);
    expect(findMatches("example", ".")).toEqual([]);
  });
  it("ignores blank queries and caps the number of matches", () => {
    expect(findMatches("a b", "")).toEqual([]);
    expect(findMatches("a b", " ")).toEqual([]);
    expect(findMatches("a".repeat(1001), "a")).toHaveLength(1000);
  });
  it("preserves offsets after length-changing folds and folds supplementary characters", () => {
    expect(findMatches("İ𐐀I", "𐐨i")).toEqual([{ start: 1, end: 4 }]);
    expect(findMatches("İ", "i")).toEqual([]);
  });
});
