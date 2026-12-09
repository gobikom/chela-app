import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { Settings } from "./Settings";

const { version } = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as { version: string };
const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";
const row = (label: string) => screen.getByText(label, { selector: "span" }).parentElement!;

beforeEach(async () => {
  localStorage.clear();
  await i18n.changeLanguage("en");
});

it("has one h1, then Safety, Display and About, and only the two Language radios are interactive", () => {
  const { container } = render(<Settings />);
  expect(screen.getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
    ["H1", "Settings"],
    ["H2", "Safety"],
    ["H2", "Display"],
    ["H2", "About"],
  ]);
  // The h1 is a programmatic focus target only (tabindex -1), not a tab stop.
  const focusable = Array.from(container.querySelectorAll(FOCUSABLE)).filter((el) => el.getAttribute("tabindex") !== "-1");
  expect(focusable.map((el) => (el as HTMLInputElement).type)).toEqual(["radio", "radio"]);
  for (const role of ["button", "switch", "combobox", "checkbox", "link", "textbox"]) {
    expect(screen.queryAllByRole(role), role).toHaveLength(0);
  }
  expect(screen.getAllByRole("radio")).toHaveLength(2);
});

it("shows Theme as plain Dark text and Version from ui/package.json", () => {
  render(<Settings />);
  const theme = row("Theme");
  expect(theme).toHaveTextContent(/^ThemeDark$/);
  expect(theme.querySelectorAll(FOCUSABLE)).toHaveLength(0);
  for (const role of ["radio", "switch", "button", "combobox"]) expect(within(theme).queryAllByRole(role)).toHaveLength(0);
  expect(row("Version")).toHaveTextContent(`Versionchela app ${version}`);
});

it("ends with one muted, non-focusable 'more soon' line and renders no fake controls", () => {
  render(<Settings />);
  const soon = screen.getByText("More settings are coming soon.");
  expect(soon.tagName).toBe("P");
  expect(soon).not.toHaveAttribute("tabindex");
  expect(soon).toHaveClass("text-muted");
  for (const text of ["Full access", "Always show technical details",
    "Hooks", "Task history", "Open log folder", "Replay onboarding"]) {
    expect(document.body).not.toHaveTextContent(text);
  }
});

it("switches language from the checked radio with the arrow keys", async () => {
  render(<Settings />);
  const user = userEvent.setup();
  screen.getByRole("radio", { name: "English" }).focus();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByRole("radio", { name: "ไทย" })).toBeChecked();
  expect(i18n.language).toBe("th");
});

it("renders fully in Thai", async () => {
  render(<Settings />);
  await act(() => i18n.changeLanguage("th"));
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("การตั้งค่า");
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["ความปลอดภัย", "การแสดงผล", "เกี่ยวกับ"]);
  expect(screen.getByRole("radiogroup", { name: "ภาษา" })).toBeInTheDocument();
  expect(row("ธีม")).toHaveTextContent("มืด");
  expect(row("เวอร์ชัน").lastChild).toHaveTextContent(/^chela app /);
  expect(screen.getByText("การตั้งค่าอื่น ๆ จะมีเพิ่มเร็ว ๆ นี้")).toBeInTheDocument();
});

it("outside managed mode (single-task page) promises nothing is remembered and shows no save status", () => {
  render(<Settings />);
  expect(document.body).not.toHaveTextContent("remembers these choices");
  expect(screen.queryByRole("status")).toBeNull();
});
