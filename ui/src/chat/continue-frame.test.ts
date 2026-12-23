import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MAX_PROMPT_WIRE_BYTES, promptWireBytes } from "../bridge/prompt-limit";
import { buildContinuePrompt } from "./continue-prompt";

// chela's INPUT_LINE_MAX_BYTES (crates/chela-transport/src/session_spool/mod.rs): the whole signed stdin line (#507).
const CHELA_LINE_MAX = 64 * 1024;
const bytes = (text: string) => new TextEncoder().encode(text).length;

/** The line the bridge writes for a prompt (bridge/src/wire/frame.rs Signer::line), without the trailing newline. */
function signedLine(text: string): string {
  const frame: Record<string, unknown> = { text, id: "bridge-prompt-4294967295", type: "prompt", epoch: 0, n: 4294967295 };
  frame.mac = createHmac("sha256", Buffer.alloc(32, 7)).update(JSON.stringify(Object.fromEntries(Object.entries(frame).sort(([a], [b]) => (a < b ? -1 : 1))))).digest("base64");
  return JSON.stringify(frame);
}

const chat = (unit: string, count = 300) => Array.from({ length: count }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, text: unit.repeat(60) }));

describe("Continue in chela: the signed prompt line fits chela's stdin limit (#507)", () => {
  it.each([
    ["newlines and quotes", 'see "src/main.rs"\n'],
    ["Thai", "สวัสดีครับ \"ทดสอบ\"\n"],
    ["control characters and backslashes", "C:\\dir\\file\t\u0001\r\n"],
  ])("a long imported chat full of %s", (_name, unit) => {
    const text = buildContinuePrompt({ source: "claude-code", messages: chat(unit), text: 'what next?\n"ok"' });
    expect(bytes(signedLine(text))).toBeLessThanOrEqual(CHELA_LINE_MAX);
    expect(text).toContain("(Earlier messages were omitted.)");
    expect(text.endsWith('what next?\n"ok"')).toBe(true);
  });

  it("one huge newest message is cut to fit as well", () => {
    const text = buildContinuePrompt({ source: "codex", messages: [{ role: "user", text: "\n\"".repeat(100_000) }], text: "go" });
    expect(bytes(signedLine(text))).toBeLessThanOrEqual(CHELA_LINE_MAX);
  });

  it("the budget is the escaped size less the frame margin", () => {
    expect(MAX_PROMPT_WIRE_BYTES).toBe(65_024);
    expect(CHELA_LINE_MAX).toBe(65_536);
    expect(MAX_PROMPT_WIRE_BYTES).toBe(CHELA_LINE_MAX - 512);
  });

  it("a text of exactly the budget, with both counters at their widest, still signs within chela's limit", () => {
    const unit = '"ก\n';
    const per = promptWireBytes(unit);
    const text = unit.repeat(Math.floor(MAX_PROMPT_WIRE_BYTES / per)) + "a".repeat(MAX_PROMPT_WIRE_BYTES % per);
    expect(promptWireBytes(text)).toBe(MAX_PROMPT_WIRE_BYTES);
    const frame = `{"epoch":0,"id":"bridge-prompt-18446744073709551615","mac":"${"A".repeat(43)}=","n":18446744073709551615,"text":${JSON.stringify(text)},"type":"prompt"}`;
    expect(bytes(frame)).toBeLessThanOrEqual(CHELA_LINE_MAX);
  });

  it("a request that alone fills the budget still comes out over it (the deck refuses to start that task)", () => {
    const text = buildContinuePrompt({ source: "claude-code", messages: [{ role: "user", text: "old" }], text: "x".repeat(MAX_PROMPT_WIRE_BYTES) });
    expect(promptWireBytes(text)).toBeGreaterThan(MAX_PROMPT_WIRE_BYTES);
  });

  it("a lone surrogate in an imported chat is replaced before sizing", () => {
    const text = buildContinuePrompt({ source: "codex", messages: [{ role: "user", text: "a\ud800b" }], text: "go\udc00" });
    expect(text).toContain("a\ufffdb");
    expect(text.endsWith("go\ufffd")).toBe(true);
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it("keeps the end of a huge newest turn made of control characters (6 escaped bytes each), never an empty transcript", () => {
    const tailText = "IMPORTANT-TRAILING-TEXT";
    const text = buildContinuePrompt({ source: "claude-code", messages: [{ role: "user", text: `${"\u0001".repeat(100_000)}${tailText}` }], text: "go" });
    expect(text).toContain(`… `);
    expect(text).toContain(tailText);
    expect(text).toContain("\u0001"); // as much of the control run as the budget allows
    expect(promptWireBytes(text)).toBeLessThanOrEqual(MAX_PROMPT_WIRE_BYTES);
    expect(promptWireBytes(text)).toBeGreaterThan(MAX_PROMPT_WIRE_BYTES - 6 - 4); // the longest suffix that fits
  });

  it("fits the budget for a newest turn mixing emoji, surrogate pairs, quotes, backslashes and control characters", () => {
    const unit = '😀𝄞"\\\u0007\n\tก\u001f';
    const text = buildContinuePrompt({ source: "codex", messages: [{ role: "user", text: unit.repeat(20_000) }], text: "go" });
    expect(promptWireBytes(text)).toBeLessThanOrEqual(MAX_PROMPT_WIRE_BYTES);
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/); // no split pair
    expect(bytes(signedLine(text))).toBeLessThanOrEqual(CHELA_LINE_MAX);
    expect(text).toContain("😀𝄞");
  });
});
