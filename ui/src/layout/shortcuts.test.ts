import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { act, createElement as h } from "react";
import { render, screen, within } from "@testing-library/react";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { ShortcutsSheet, ShortcutsSheetProvider, useShortcutsSheet } from "./ShortcutsSheet";
import { isEditable, matchKey, resolveGlobalChord, SHORTCUTS, shortcut } from "./shortcuts";

beforeEach(() => i18n.changeLanguage("en"));
afterEach(() => vi.restoreAllMocks());

function ShowSheet() {
  const { openSheet } = useShortcutsSheet();
  return h("button", { onClick: () => openSheet() }, "Open");
}

it.each([["MacIntel", "⌘/", false], ["Linux armv8", "Ctrl /", true], ["Win32", "Ctrl /", false]] as const)(
  "S1: renders each supported shortcut once with the correct keys on %s", (platform, helpGlyph, approvals) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    render(h(ShortcutsSheetProvider, { children: [h(ShowSheet, { key: "trigger" }), h(ShortcutsSheet, { key: "sheet" })] }));
    act(() => { screen.getByRole("button", { name: "Open" }).click(); });
    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    const expected = SHORTCUTS.filter((entry) => approvals || entry.group !== "approval");
    expect(dialog.querySelectorAll("dt")).toHaveLength(expected.length);
    for (const entry of expected) {
      const [term] = within(dialog).getAllByText(i18n.t(entry.labelKey), { selector: "dt" });
      expect(within(dialog).getAllByText(i18n.t(entry.labelKey), { selector: "dt" })).toHaveLength(1);
      expect(Array.from(term!.nextElementSibling!.querySelectorAll("kbd"), (kbd) => kbd.textContent))
        .toEqual(platform === "MacIntel" ? entry.apple : entry.other);
    }
    expect(within(dialog).getByText(helpGlyph, { selector: "kbd" })).toBeVisible();
    expect(within(dialog).getByText(platform === "MacIntel" ? "Command Slash" : "Control Slash")).toBeInTheDocument();
    expect(within(dialog).queryByRole("region", { name: "When chela asks for your OK" }) !== null).toBe(approvals);
  },
);

it("S2: every source aria-keyshortcuts attribute maps to a registry entry", () => {
  const known = new Set(SHORTCUTS.flatMap((entry) => entry.aria.split(" ")));
  const src = join(process.cwd(), "src");
  let attributes = 0;
  for (const relative of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".tsx"))) {
    const file = ts.createSourceFile(relative, readFileSync(join(src, relative), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function check(value: ts.Expression | ts.StringLiteral | undefined): void {
      if (value && ts.isConditionalExpression(value)) {
        check(value.whenTrue);
        check(value.whenFalse);
      } else if (value && ts.isStringLiteral(value)) {
        for (const chord of value.text.split(/\s+/)) expect(known.has(chord), `${relative}: ${chord}`).toBe(true);
      } else if (value?.getText(file) !== "undefined") {
        const id = /^(?:shortcut|shortcuts)\.(\w+)\.aria$/.exec(value?.getText(file) ?? "")?.[1];
        expect(SHORTCUTS.some((entry) => entry.id === id), `${relative}: ${value?.getText(file)}`).toBe(true);
      }
    }
    function visit(node: ts.Node): void {
      if (ts.isJsxAttribute(node) && node.name.getText(file) === "aria-keyshortcuts") {
        attributes++;
        check(node.initializer && ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer as ts.StringLiteral | undefined);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  expect(attributes).toBeGreaterThanOrEqual(3);
});

it("S3: registry keys resolve globally or are bound in the relevant contextual handlers", () => {
  const checked = new Set<string>();
  for (const entry of SHORTCUTS.filter((entry) => entry.global)) {
    expect(resolveGlobalChord(new KeyboardEvent("keydown", { key: entry.key, metaKey: true }))).toBe(entry);
    expect(resolveGlobalChord(new KeyboardEvent("keydown", { key: "Unidentified", code: entry.code, metaKey: true }))).toBe(entry);
    checked.add(entry.id);
  }
  const handlers = {
    "chat/FindBar.tsx": ["find_next", "find_previous"],
    "layout/AppShell.tsx": ["first_item", "last_item"],
    "layout/ManagedDeck.tsx": ["first_item", "last_item"],
  };
  for (const [path, ids] of Object.entries(handlers)) {
    const source = readFileSync(join(process.cwd(), "src", path), "utf8");
    const bindings = [...source.matchAll(/\bmatchKey\(event, ([^)]+)\)/g)]
      .flatMap(([, argument]) => [...argument!.matchAll(/\bshortcut\.(\w+)/g)].map(([, id]) => id));
    for (const id of ids) {
      expect(bindings).toContain(id);
      checked.add(id);
    }
  }
  expect(checked).toEqual(new Set(SHORTCUTS.filter((entry) => entry.key !== undefined).map((entry) => entry.id)));
});

it("matches by character or physical key, not unrelated keys", () => {
  expect(matchKey(new KeyboardEvent("keydown", { key: "F" }), shortcut.find)).toBe(true);
  expect(matchKey(new KeyboardEvent("keydown", { key: "ฝ", code: "Slash" }), shortcut.help)).toBe(true);
  expect(matchKey(new KeyboardEvent("keydown", { key: "x", code: "KeyX" }), shortcut.help)).toBe(false);
});

it("treats text fields and contenteditable as editable", () => {
  for (const tag of ["input", "textarea", "select"]) expect(isEditable(document.createElement(tag))).toBe(true);
  const editable = document.createElement("div");
  // jsdom does not implement isContentEditable.
  Object.defineProperty(editable, "isContentEditable", { value: true });
  expect(isEditable(editable)).toBe(true);
  expect(isEditable(document.body)).toBe(false);
  expect(isEditable(document)).toBe(false);
});
