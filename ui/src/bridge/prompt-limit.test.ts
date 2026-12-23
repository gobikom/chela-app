import { describe, expect, it } from "vitest";
import { MAX_PROMPT_WIRE_BYTES, promptWireBytes, wellFormed } from "./prompt-limit";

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
  it("the two limits: 65,024 for the text and 65,536 for the signed line", () => {
    expect(MAX_PROMPT_WIRE_BYTES).toBe(65_024);
    expect(MAX_PROMPT_WIRE_BYTES + 512).toBe(65_536);
  });
  it("a lone surrogate becomes U+FFFD and a real pair is kept", () => {
    expect(wellFormed("a\ud800b")).toBe("a\ufffdb");
    expect(wellFormed("a\udc00")).toBe("a\ufffd");
    expect(wellFormed("\ud83d\ude00")).toBe("\ud83d\ude00");
    expect(wellFormed("\ud800")).toBe("\ufffd");
    expect(promptWireBytes(wellFormed("\ud800"))).toBe(3);
  });
});
