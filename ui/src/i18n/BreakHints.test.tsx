import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import th from "./th.json";
import { BreakHints } from "./BreakHints";

it("renders U+200B as <wbr>, leaving no invisible character in the DOM text (#407)", () => {
  const { container } = render(<p><BreakHints text={th["bots.remove_confirm"]} /></p>);
  expect(container.textContent).toBe("ลบบอทนี้ไหม? โฟลเดอร์และไฟล์ของบอทยังอยู่ครบ");
  expect(container.textContent).not.toContain("\u200b");
  expect(container.querySelectorAll("wbr")).toHaveLength(4);
});

it("leaves text without hints unchanged", () => {
  const { container } = render(<p><BreakHints text="Remove bot" /></p>);
  expect(container.innerHTML).toBe("<p>Remove bot</p>");
});
