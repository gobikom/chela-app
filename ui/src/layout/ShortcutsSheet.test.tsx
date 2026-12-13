import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { expectNoA11yViolations } from "../test/axe";
import { ShortcutsSheet, ShortcutsSheetProvider, useShortcutsSheet } from "./ShortcutsSheet";

function Fixture() {
  const { openSheet } = useShortcutsSheet();
  return <main><h1>Test</h1><button onClick={(event) => openSheet(event.currentTarget)}>Open</button><ShortcutsSheet /></main>;
}

async function open() {
  const view = render(<ShortcutsSheetProvider><Fixture /></ShortcutsSheetProvider>);
  const opener = screen.getByRole("button", { name: "Open" });
  const user = userEvent.setup();
  await user.click(opener);
  return { user, opener, app: view.container, dialog: screen.getByRole("dialog") };
}

beforeEach(() => i18n.changeLanguage("en"));
afterEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage("en");
});

it.each([
  ["en", ["Next match (in the Find field)", "Previous match (in the Find field)"]],
  ["th", ["ไปยังผลการค้นหาถัดไป (ในช่องค้นหา)", "ไปยังผลการค้นหาก่อนหน้า (ในช่องค้นหา)"]],
] as const)("lists contextual Find rows (%s)", async (lang, labels) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await i18n.changeLanguage(lang);
  const { dialog } = await open();
  const keys = ["⏎", "⇧⏎"];
  labels.forEach((label, index) => {
    const term = within(dialog).getByText(label, { selector: "dt" });
    expect(term.nextElementSibling?.querySelector("kbd")).toHaveTextContent(keys[index]!);
  });
});

it.each([
  ["en", "Home", "Jump to the first tab or the first item in a list or menu"],
  ["en", "End", "Jump to the last tab or the last item in a list or menu"],
  ["th", "Home", "ไปที่แท็บแรก หรือไปที่ตัวเลือกแรกในรายการหรือเมนู"],
  ["th", "End", "ไปที่แท็บสุดท้าย หรือไปที่ตัวเลือกสุดท้ายในรายการหรือเมนู"],
])("explains navigation in tabs, lists and menus (%s, %s)", async (lang, key, label) => {
  await i18n.changeLanguage(lang);
  const { dialog } = await open();
  const term = within(dialog).getByText(label, { selector: "dt" });
  expect(term.nextElementSibling?.querySelector("kbd")).toHaveTextContent(key);
});

it.each([
  ["en", "Allow (only while the card is focused and its details show the full command)"],
  ["th", "อนุญาต (เฉพาะเมื่อโฟกัสอยู่ในการ์ดและเปิดรายละเอียดจนเห็นคำสั่งแบบเต็ม)"],
])("explains the full-command requirement for the Linux Allow shortcut (%s)", async (lang, label) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  await i18n.changeLanguage(lang);
  const { dialog } = await open();
  const term = within(dialog).getByText(label, { selector: "dt" });
  expect(term.nextElementSibling?.querySelector("kbd")).toHaveTextContent("Ctrl ⏎");
});

it("names and describes the modal, focuses Close, and traps Tab in both directions", async () => {
  const { user, dialog } = await open();
  const close = screen.getByRole("button", { name: "Close" });
  expect(dialog).toHaveAccessibleName("Keyboard shortcuts");
  expect(dialog).toHaveAccessibleDescription("Shortcuts pause while you are typing with an input method such as Thai.");
  expect(dialog).toHaveAttribute("aria-modal", "true");
  expect(close).toHaveFocus();
  await user.tab();
  expect(close).toHaveFocus();
  await user.tab({ shift: true });
  expect(close).toHaveFocus();
});

it("makes the background inert and restores focus on Esc without propagating it", async () => {
  const { opener, app, dialog } = await open();
  expect(app).toHaveAttribute("inert");
  expect(dialog.closest("[inert]")).toBeNull();
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  let propagated = false;
  const onKey = () => { propagated = true; };
  document.addEventListener("keydown", onKey, { once: true });
  try {
    act(() => { document.activeElement!.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(propagated).toBe(false);
  } finally {
    document.removeEventListener("keydown", onKey);
  }
  expect(dialog).not.toBeInTheDocument();
  expect(app).not.toHaveAttribute("inert");
  expect(opener).toHaveFocus();
});

it("ignores Esc outside the dialog and both kinds of IME Esc; Close still works", async () => {
  const { user, opener, dialog } = await open();
  const close = screen.getByRole("button", { name: "Close" });
  await user.click(document.body);
  await user.keyboard("{Escape}");
  expect(dialog).toBeInTheDocument();
  close.focus();
  for (const ime of [{ isComposing: true }, { isComposing: false, keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...ime });
    act(() => { close.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(dialog).toBeInTheDocument();
  }
  await user.click(close);
  expect(dialog).not.toBeInTheDocument();
  expect(opener).toHaveFocus();
});

it.each([ ["en", "Keyboard shortcuts", "Close"], ["th", "แป้นพิมพ์ลัด", "ปิด"] ])("has localized labels and is axe clean (%s)", async (lang, title, closeLabel) => {
  await i18n.changeLanguage(lang);
  const { dialog } = await open();
  expect(dialog).toHaveAccessibleName(title);
  expect(screen.getByRole("button", { name: closeLabel })).toBeInTheDocument();
  await expectNoA11yViolations(document.body);
});
