import { expect, it } from "vitest";
import th from "./th.json";

// ICU's Thai dictionary mis-parses some words, so the browser may wrap mid-word. A zero-width space (rendered
// through BreakHints as <wbr>) splits the run where the dictionary is wrong. Add a row per misparse found (#420).
const KNOWN_MISPARSES = [{ word: "ทำตาราง", hinted: "ทำ\u200bตาราง" }];

it("hints every known Thai mis-parse in the catalogue (#420)", () => {
  for (const { word, hinted } of KNOWN_MISPARSES) {
    const unhinted = Object.entries(th as Record<string, string>)
      .filter(([, value]) => value.includes(word))
      .map(([key]) => key);
    expect(unhinted, `keys with an unhinted "${hinted.replace("\u200b", "<zwsp>")}" word`).toEqual([]);
  }
});
