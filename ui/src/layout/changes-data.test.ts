import { describe, expect, it } from "vitest";
import cases from "../../../testdata/name-cases.json";
import lookalikes from "../../../scripts/name-lookalikes.json";
import { unsafeName } from "./changes-data";

// The same cases the bridge reads (bridge/src/changes.rs): the UI and the bridge must agree on every one.
describe("name rule v2 shared cases", () => {
  it("has the 123 shared cases", () => expect(cases.cases).toHaveLength(123));
  it.each(cases.cases.map((c) => [c.rule, c.note, c.name, c.shown] as const))("%s: %s", (_rule, _note, name, shown) => {
    expect(!unsafeName(name), JSON.stringify(name)).toBe(shown);
  });
  it("reads the look-alike lists from the shared JSON", () => {
    expect(lookalikes.symbols.length).toBeGreaterThan(0);
    expect(lookalikes.letters.map((l) => l.codePoint)).toContain("U+30CE");
  });
});

// UI-only cases (no shared fixture: that needs a bridge PR). They mirror bridge/src/changes.rs on every platform.
describe("empty components and Windows parity", () => {
  it.each(["/", "a/", "/a", "a//b", ""])("hides the empty component in %j", (name) => expect(unsafeName(name)).toBe(true));
  it.each(["CON", "con.txt", "Nul.tar.gz", "AUX ", "PRN.", "CONIN$", "conout$.x", "COM0", "com1", "LPT9.txt", "COM\u00B9", "lpt\u00B3.txt", "dir/COM2/x", "COM1 .txt"])(
    "hides device name %j",
    (name) => expect(unsafeName(name)).toBe(true),
  );
  it.each(["a.txt.", "a.txt ", "dir./a", "dir /a"])("hides a trailing dot or space in %j", (name) => expect(unsafeName(name)).toBe(true));
  it.each(["PROGRA~1", "docs/ab~2.txt"])("hides the 8.3 alias %j", (name) => expect(unsafeName(name)).toBe(true));
  it.each(["a:b", "dir/f.txt:stream", "C:/x:y", "ab:", "1:/x"])("hides the ':' in %j", (name) => expect(unsafeName(name)).toBe(true));
  it.each(["C:/x", "c:\\x"])("keeps the drive prefix of %j out of the colon rule", (name) => expect(name.slice(3).includes(":")).toBe(false));
  it.each(["console.txt", "com10", "COMX", "lpt", "a.con", "a~b", "x/CONSOLE", "COM\u00B9x"])("still shows %j", (name) =>
    expect(unsafeName(name)).toBe(false),
  );
});
