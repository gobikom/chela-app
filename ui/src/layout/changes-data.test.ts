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
  it.each(["C:/x", "c:\\x", "C:/dir/x.txt"])("keeps the drive prefix of %j out of the colon rule", (name) => expect(unsafeName(name)).toBe(false));
  it.each(["dir\\NUL.txt", "dir\\file.\\next", "NUL\\x", "a\\..\\b", "../x", "a/../b"])("splits on both separators and refuses '..': %j", (name) =>
    expect(unsafeName(name)).toBe(true),
  );
  it("keeps a backslash name that is otherwise safe out of the way: dir\\file.txt is shown", () => expect(unsafeName("dir\\file.txt")).toBe(false));
  it("caps a name at 300 characters (301 unshown), counting characters not bytes", () => {
    expect(unsafeName("a".repeat(300))).toBe(false);
    expect(unsafeName("a".repeat(301))).toBe(true);
    expect(unsafeName(`${"d".repeat(149)}/${"e".repeat(150)}`)).toBe(false);
    expect(unsafeName(`${"d".repeat(150)}/${"e".repeat(150)}`)).toBe(true);
    expect(unsafeName("ก".repeat(300))).toBe(false); // 900 bytes, 300 characters
    expect(unsafeName("😀".repeat(300))).toBe(true); // 300 characters but 1200 bytes: over the 1024-byte input cap
  });
  it.each(["console.txt", "com10", "COMX", "lpt", "a.con", "a~b", "x/CONSOLE", "COM\u00B9x"])("still shows %j", (name) =>
    expect(unsafeName(name)).toBe(false),
  );
});
