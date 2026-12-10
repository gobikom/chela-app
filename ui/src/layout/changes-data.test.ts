import { describe, expect, it } from "vitest";
import cases from "../../../testdata/name-cases.json";
import lookalikes from "../../../scripts/name-lookalikes.json";
import { unsafeName } from "./changes-data";

// The same cases the bridge reads (bridge/src/changes.rs): the UI and the bridge must agree on every one.
describe("name rule v2 shared cases", () => {
  it("has the 118 shared cases", () => expect(cases.cases).toHaveLength(118));
  it.each(cases.cases.map((c) => [c.rule, c.note, c.name, c.shown] as const))("%s: %s", (_rule, _note, name, shown) => {
    expect(!unsafeName(name), JSON.stringify(name)).toBe(shown);
  });
  it("reads the look-alike lists from the shared JSON", () => {
    expect(lookalikes.symbols.length).toBeGreaterThan(0);
    expect(lookalikes.letters.map((l) => l.codePoint)).toContain("U+30CE");
  });
});
