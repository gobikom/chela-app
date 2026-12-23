import { describe, expect, it } from "vitest";
import { MAX_PROMPT_WIRE_BYTES, promptWireBytes } from "./prompt-limit";

describe("promptWireBytes (#507)", () => {
  it("counts the JSON-escaped bytes the bridge counts", () => {
    expect(promptWireBytes("abc")).toBe(3);
    expect(promptWireBytes('a"b\n')).toBe(6); // quote and newline: 2 each
    expect(promptWireBytes("\\")).toBe(2);
    expect(promptWireBytes("\u0001")).toBe(6);
    expect(promptWireBytes("ก")).toBe(3);
  });
  it("a text of newlines is over the limit at half the raw size", () => {
    expect(promptWireBytes("\n".repeat(MAX_PROMPT_WIRE_BYTES / 2))).toBe(MAX_PROMPT_WIRE_BYTES);
    expect(promptWireBytes("\n".repeat(MAX_PROMPT_WIRE_BYTES / 2 + 1))).toBeGreaterThan(MAX_PROMPT_WIRE_BYTES);
  });
});
