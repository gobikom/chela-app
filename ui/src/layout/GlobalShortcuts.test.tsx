import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { GlobalShortcuts } from "./GlobalShortcuts";
import { Palette, PaletteProvider } from "./Palette";
import { ShortcutsSheet, ShortcutsSheetProvider } from "./ShortcutsSheet";
import { TaskMenu } from "./TaskMenu";
import type { TaskId } from "../bridge/management";

const chord = { key: "/", code: "Slash", metaKey: true };
const question = { key: "?", code: "Slash", shiftKey: true };
const sheet = () => screen.queryByRole("dialog", { name: "Keyboard shortcuts" });
const palette = () => screen.queryByRole("dialog", { name: "Command palette" });
function key(init: KeyboardEventInit, target: EventTarget = document.activeElement ?? document.body, prevented = false) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (prevented) event.preventDefault();
  act(() => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}
function setup(extra?: React.ReactNode) {
  render(<PaletteProvider><ShortcutsSheetProvider>
    <button>Opener</button><textarea aria-label="Message" />{extra}
    <Palette /><ShortcutsSheet /><GlobalShortcuts />
  </ShortcutsSheetProvider></PaletteProvider>);
}

beforeEach(() => i18n.changeLanguage("en"));
afterEach(() => vi.restoreAllMocks());

it.each([{ isComposing: true }, { isComposing: false, keyCode: 229 }])("G1/G2: leaves both triggers alone during composition (%o)", (ime) => {
  setup();
  expect(key({ ...chord, ...ime })).toBe(false);
  expect(key({ ...question, ...ime })).toBe(false);
  expect(sheet()).toBeNull();
});

it.each([true, false])("G3: ignores both triggers under another dialog (modal=%s)", (modal) => {
  setup(<div role="dialog" aria-label="Other" aria-modal={modal}><button>Inside</button></div>);
  const inside = screen.getByRole("button", { name: "Inside" });
  inside.focus();
  expect(key(chord)).toBe(false);
  expect(key(question)).toBe(false);
  expect(sheet()).toBeNull();
  expect(inside).toHaveFocus();
});

it.each([["Command+/", chord], ["?", question]] as const)("leaves the real task menu and its focus alone on %s", (_, trigger) => {
  setup(<TaskMenu id={"0000000000000001" as TaskId} title="Task 1" state="done" onHide={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "More actions for Task 1" }));
  const menu = screen.getByRole("menu");
  const item = within(menu).getByRole("menuitem", { name: "Rename…" });
  expect(item).toHaveFocus();
  expect(key(trigger)).toBe(false);
  expect(sheet()).toBeNull();
  expect(screen.getByRole("menu")).toBe(menu);
  expect(item).toHaveFocus();
});

it("matches a logical ? on a different physical key without stealing it from text fields", () => {
  setup();
  const azerty = { key: "?", code: "KeyM", shiftKey: true };
  screen.getByRole("textbox", { name: "Message" }).focus();
  expect(key(azerty)).toBe(false);
  const opener = screen.getByRole("button", { name: "Opener" });
  opener.focus();
  expect(key({ ...azerty, altKey: true })).toBe(false);
  expect(key({ ...azerty, metaKey: true })).toBe(false);
  expect(key({ ...azerty, ctrlKey: true })).toBe(false);
  expect(sheet()).toBeNull();
  expect(key(azerty)).toBe(true);
  expect(sheet()).toBeVisible();
});

it("G4: leaves plain Esc alone and respects consumed and Alt-modified triggers", () => {
  setup();
  const opener = screen.getByRole("button", { name: "Opener" });
  opener.focus();
  expect(key({ key: "Escape" })).toBe(false);
  expect(key(chord, opener, true)).toBe(true);
  expect(key({ ...chord, altKey: true })).toBe(false);
  expect(sheet()).toBeNull();
  expect(opener).toHaveFocus();
});

it("G5: ? types in the composer but opens the sheet outside it", async () => {
  setup();
  const user = userEvent.setup();
  const composer = screen.getByRole("textbox", { name: "Message" });
  composer.focus();
  await user.keyboard("{Shift>}?{/Shift}");
  expect(composer).toHaveValue("?");
  expect(sheet()).toBeNull();
  composer.blur();
  expect(key(question)).toBe(true);
  expect(sheet()).toBeVisible();
});

it("G7: uses the physical slash on a Thai layout", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  setup();
  const thaiChord = { key: "ฝ", code: "Slash", ctrlKey: true };
  expect(key(thaiChord)).toBe(true);
  expect(sheet()).toBeVisible();
  expect(key(thaiChord)).toBe(true);
  expect(sheet()).toBeNull();
  expect(key({ key: "ฦ", code: "Slash", shiftKey: true })).toBe(true);
  expect(sheet()).toBeVisible();
});

it("G8: hands off from palette to help and returns focus to the original opener", async () => {
  setup();
  const opener = screen.getByRole("button", { name: "Opener" });
  opener.focus();
  const search = { key: "k", code: "KeyK", metaKey: true };
  key(search);
  expect(palette()).toBeVisible();
  expect(key(question)).toBe(false);
  expect(sheet()).toBeNull();
  expect(key(chord)).toBe(true);
  expect(palette()).toBeNull();
  expect(sheet()).toBeVisible();
  expect(key(search)).toBe(false);
  expect(palette()).toBeNull();
  await userEvent.setup().keyboard("{Escape}");
  expect(sheet()).toBeNull();
  expect(opener).toHaveFocus();
});

it.each([["MacIntel", false], ["Win32", true]] as const)("G11: Ctrl+/ on %s (handled=%s)", (platform, handled) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  setup();
  expect(key({ ...chord, metaKey: false, ctrlKey: true })).toBe(handled);
  expect(Boolean(sheet())).toBe(handled);
});

it("opens from the composer with the chord, even if Shift is also down", () => {
  setup();
  const editor = screen.getByRole("textbox", { name: "Message" });
  editor.focus();
  expect(key({ ...chord, key: "?", shiftKey: true })).toBe(true);
  expect(sheet()).toBeVisible();
  expect(editor).toHaveValue("");
  expect(key(chord)).toBe(true);
  expect(editor).toHaveFocus();
});
