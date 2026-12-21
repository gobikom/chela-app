import { createElement } from "react";
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { BreakHints } from "./BreakHints";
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

// The bot form shows one of two bodies when the link is lost: no save in flight, or a save whose result is unknown (#416).
const LINK_LOST = {
  "bots.link_lost": "ยังไม่ได้บันทึก\u200bบอท\u200bแต่ข้อมูลที่กรอกไว้ยังอยู่ครบ ลองเชื่อมต่ออีกครั้ง",
  "bots.link_lost_unconfirmed": "chela app ยืนยันไม่ได้ว่าบันทึก\u200bบอท\u200bแล้วหรือยัง ข้อมูลที่กรอกไว้ยังอยู่ครบ ลองเชื่อมต่ออีกครั้ง",
} as const;

for (const [key, expected] of Object.entries(LINK_LOST)) {
  it(`#416: ${key} isolates บอท with hints and renders them as <wbr>`, () => {
    const text = (th as Record<string, string>)[key] ?? "";
    expect(text).toBe(expected);
    const { container } = render(createElement(BreakHints, { text }));
    expect(container.querySelectorAll("wbr").length).toBe(2);
    expect(container.textContent).not.toContain("\u200b");
  });
}
