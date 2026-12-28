import { describe, expect, it } from "vitest";
import cases from "./switchable-cases.json";
import { switchable } from "./model-switch";

// The same table as the host's (bridge/src/models.rs `switch_tests`).
describe("switchable", () => {
  it.each(cases as [string, string, boolean][])("%s → %s: %s", (start, target, expected) => {
    expect(switchable(start, target)).toBe(expected);
  });
});
