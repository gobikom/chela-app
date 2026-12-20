import { expect, it } from "vitest";
import th from "./th.json";
import { plainText } from "./plain";

it("plainText strips every U+200B and nothing else", () => {
  expect(plainText("ลบ\u200bบอท\u200bนี้")).toBe("ลบบอทนี้");
  expect(plainText("Remove bot")).toBe("Remove bot");
  expect(plainText("")).toBe("");
});

it("the plain Thai Remove confirm is the unmarked sentence", () => {
  expect(plainText(th["bots.remove_confirm"])).toBe("ลบบอทนี้ไหม? โฟลเดอร์และไฟล์ของบอทยังอยู่ครบ");
});
