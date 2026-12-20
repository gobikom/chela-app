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
  expect(container.textContent).toBe("Remove bot");
});

it("emits a single inline <span> so hints stay in inline flow inside flex/grid parents (#407)", () => {
  for (const text of [th["bots.remove_confirm"], "Remove bot", ""]) {
    const { container } = render(<div style={{ display: "flex" }}><BreakHints text={text} /></div>);
    const host = container.firstElementChild as HTMLElement;
    expect(host.childNodes).toHaveLength(1);
    expect(host.firstElementChild?.tagName).toBe("SPAN");
  }
});

it("renders the accounting preset description with one <wbr> and no ZWSP in the text (#420)", () => {
  const { container } = render(<p><BreakHints text={th["bots.preset.accounting.desc"]} /></p>);
  expect(container.textContent).toBe("สรุปใบเสร็จ ใบกำกับภาษี ทำตารางรายรับ-รายจ่าย");
  expect(container.querySelectorAll("wbr")).toHaveLength(1);
});
