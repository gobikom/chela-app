import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseChat } from "./import-chat";

/**
 * The title the desktop host derives for a chat it found (desktop/src-tauri/src/chat_sources.rs, `clean`), pinned to the importer's
 * own rules by the shared cases in testdata/chat-title-cases.json. The rule, in order: the first typed user message, trimmed; its first
 * line; whitespace runs to one space; hidden characters dropped (controls, U+061C, U+200B-U+200F, U+202A-U+202E, U+2060,
 * U+2066-U+2069, U+FEFF); trimmed; the first 80 code points; trimmed at the end; none when nothing is left.
 */
const HIDDEN = /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/gu;
const TITLE_CHARS = 80;

function titleOf(text: string): string | null {
  const parsed = parseChat(text);
  if (!parsed.ok) return null;
  const first = parsed.chat.messages.find((m) => m.role === "user");
  if (!first) return null;
  const line = first.text.trim().split("\n")[0] ?? "";
  const shown = line.replace(/\s+/g, " ").replace(HIDDEN, "").trim();
  // Code points, not UTF-16 units.
  const title = Array.from(shown).slice(0, TITLE_CHARS).join("").trimEnd();
  return title === "" ? null : title;
}

type Case = { name: string; source: "claude_code" | "codex"; lines: string[]; title: string | null };
const cases = JSON.parse(readFileSync(resolve(__dirname, "../../../testdata/chat-title-cases.json"), "utf8")) as Case[];

describe("the title of a found chat", () => {
  it("has the shared cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(14);
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    // A Codex file starts with a session_meta line, as the host requires; the importer ignores it.
    const lines = c.source === "codex" ? [JSON.stringify({ type: "session_meta", payload: { id: "x" } }), ...c.lines] : c.lines;
    expect(titleOf(lines.join("\n"))).toBe(c.title);
  });

  it("counts code points: an emoji at the cut is never split", () => {
    const text = JSON.stringify({ type: "user", message: { role: "user", content: `${"a".repeat(79)}😀tail` } });
    const answer = JSON.stringify({ type: "assistant", message: { role: "assistant", content: "ok" } });
    expect(titleOf(`${text}\n${answer}`)).toBe(`${"a".repeat(79)}😀`);
  });
});
