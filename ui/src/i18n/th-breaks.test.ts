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

// "Apply my change again" after a stale refusal (#404): fixed full sentences, no names or values joined in. Only the bot one holds บอท.
const STALE_AGAIN_PLAIN = ["settings.apply_again", "settings.applying", "settings.applied", "settings.stale_gone"] as const;

for (const key of STALE_AGAIN_PLAIN) {
  it(`#404: ${key} needs no hints and holds no zero-width space`, () => {
    const text = (th as Record<string, string>)[key] ?? "";
    expect(text).not.toBe("");
    expect(text).not.toContain("\u200b");
    const { container } = render(createElement(BreakHints, { text }));
    expect(container.querySelectorAll("wbr").length).toBe(0);
    expect(container.textContent).toBe(text);
  });
}

it("#404: bots.stale_gone isolates both บอท with hints and renders them as <wbr>", () => {
  const text = (th as Record<string, string>)["bots.stale_gone"] ?? "";
  expect(text).toBe("รายการ\u200bบอท\u200bเปลี่ยนไปอีกครั้ง จึงบันทึกการเปลี่ยนแปลงของคุณไม่ได้ ตรวจดูรายการ\u200bบอท\u200bแล้วลองอีกครั้ง");
  const { container } = render(createElement(BreakHints, { text }));
  expect(container.querySelectorAll("wbr").length).toBe(4);
  expect(container.textContent).not.toContain("\u200b");
});
