import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { AppShell, TaskView, useNewTaskAction } from "./AppShell";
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

const newTaskChord = { key: "n", code: "KeyN", metaKey: true };
const settingsChord = { key: ",", code: "Comma", metaKey: true };

function NewTaskAction({ open, reason }: { open: () => void; reason: string | null }) {
  useNewTaskAction({ open, reason, openWithModel: open, startingReason: null });
  return null;
}

it("runs logical New task exactly once and does not open Search on physical KeyK", () => {
  const open = vi.fn();
  render(<AppShell><TaskView><NewTaskAction open={open} reason={null} /></TaskView></AppShell>);
  expect(key({ key: "n", code: "KeyK", metaKey: true })).toBe(true);
  expect(open).toHaveBeenCalledOnce();
  expect(palette()).toBeNull();
});

it.each([["MacIntel", { metaKey: true }], ["Win32", { ctrlKey: true }]] as const)("G7/G9: New task and Settings act from the composer on %s with Thai physical keys", async (platform, mod) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const open = vi.fn();
  render(<AppShell><TaskView><NewTaskAction open={open} reason={null} /><textarea aria-label="Message" /></TaskView></AppShell>);
  const composer = screen.getByRole("textbox", { name: "Message" });
  composer.focus();
  expect(key({ key: "ื", code: "KeyN", ...mod })).toBe(true);
  expect(open).toHaveBeenCalledOnce();
  expect(key({ key: "ม", code: "Comma", ...mod })).toBe(true);
  const heading = screen.getByRole("heading", { level: 1, name: "Settings" });
  expect(heading).toHaveFocus();
  expect(composer).toHaveValue("");
  screen.getByRole("tab", { name: "Safety" }).click();
  expect(key({ key: ",", ...mod })).toBe(true);
  await vi.waitFor(() => expect(heading).toHaveFocus());
  expect(screen.getByRole("tab", { name: "Safety" })).toHaveAttribute("aria-selected", "true");
});

it.each(["dialog", "menu", "palette", "sheet"])("G3/G8: both new chords yield to %s", (layer) => {
  const open = vi.fn();
  render(<AppShell><TaskView><NewTaskAction open={open} reason={null} />
    {(layer === "dialog" || layer === "menu") && <div role={layer}><button>Inside</button></div>}
  </TaskView></AppShell>);
  if (layer === "palette") key({ key: "k", metaKey: true });
  if (layer === "sheet") key(chord);
  expect(key(newTaskChord)).toBe(false);
  expect(key(settingsChord)).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull();
});

it("leaves new chords alone for IME, Shift, Alt, Ctrl on Apple, plain keys and consumed events", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const open = vi.fn();
  render(<AppShell><TaskView><NewTaskAction open={open} reason={null} /></TaskView></AppShell>);
  for (const trigger of [newTaskChord, settingsChord]) {
    for (const guard of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { altKey: true }, { metaKey: false, ctrlKey: true }, { metaKey: false }]) {
      expect(key({ ...trigger, ...guard })).toBe(false);
    }
    key(trigger, document.body, true);
  }
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull();
});

it.each(["tabs.reason.busy", "tabs.reason.single"])("G10: announces %s when New task is unavailable", (label) => {
  const open = vi.fn();
  const reason = i18n.t(label);
  render(<AppShell>{label === "tabs.reason.busy" && <NewTaskAction open={open} reason={reason} />}</AppShell>);
  const status = screen.getByRole("status");
  expect(status).toBeEmptyDOMElement();
  expect(key(newTaskChord)).toBe(true);
  expect(status).toHaveTextContent(reason);
  const first = status.firstElementChild;
  expect(key(newTaskChord)).toBe(true);
  expect(screen.getByRole("status")).toBe(status);
  expect(status.firstElementChild).not.toBe(first);
  expect(status).toHaveTextContent(reason);
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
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

it("NEW-I: New task and Settings still act when focus is outside an approval card", () => {
  const open = vi.fn();
  render(<AppShell><TaskView><NewTaskAction open={open} reason={null} />
    <section data-approval-card=""><button>Allow</button></section><button>Elsewhere</button>
  </TaskView></AppShell>);
  screen.getByRole("button", { name: "Elsewhere" }).focus();
  expect(key(newTaskChord)).toBe(true);
  expect(open).toHaveBeenCalledOnce();
  expect(key(settingsChord)).toBe(true);
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
});

it("NEW-I: New task and Settings are ignored while focus is inside an approval card", () => {
  const open = vi.fn();
  render(<AppShell><TaskView><NewTaskAction open={open} reason={null} />
    <section data-approval-card=""><button>Allow</button></section>
  </TaskView></AppShell>);
  const allow = screen.getByRole("button", { name: "Allow" });
  allow.focus();
  expect(key(newTaskChord)).toBe(false);
  expect(key(settingsChord)).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull();
  expect(allow).toHaveFocus();
});

it("NEW-I: Ctrl+N and Ctrl+, are ignored inside an approval card on a non-Apple platform", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  const open = vi.fn();
  render(<AppShell><TaskView><NewTaskAction open={open} reason={null} />
    <section data-approval-card=""><button>Allow</button></section><button>Elsewhere</button>
  </TaskView></AppShell>);
  const ctrlNew = { key: "n", code: "KeyN", ctrlKey: true };
  const ctrlSettings = { key: ",", code: "Comma", ctrlKey: true };
  const allow = screen.getByRole("button", { name: "Allow" });
  allow.focus();
  expect(key(ctrlNew)).toBe(false);
  expect(key(ctrlSettings)).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull();
  // Same chords still act outside the card, so the guard (not the platform mock) is what ignored them.
  screen.getByRole("button", { name: "Elsewhere" }).focus();
  expect(key(ctrlNew)).toBe(true);
  expect(open).toHaveBeenCalledOnce();
  expect(key(ctrlSettings)).toBe(true);
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
});

it("NEW-I: a deeply nested target inside an approval card is ignored too", () => {
  const open = vi.fn();
  render(<AppShell><TaskView><NewTaskAction open={open} reason={null} />
    <section data-approval-card=""><button><span data-testid="deep">Allow</span></button></section>
  </TaskView></AppShell>);
  const deep = screen.getByTestId("deep");
  expect(key(newTaskChord, deep)).toBe(false);
  expect(key(settingsChord, deep)).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull();
});
