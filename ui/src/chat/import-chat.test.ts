import { describe, expect, it } from "vitest";
import { IMPORT_CHAT_BYTES, parseChat } from "./import-chat";

const jl = (...records: unknown[]) => records.map((r) => JSON.stringify(r)).join("\n");
const cu = (content: unknown, extra = {}) => ({ type: "user", message: { role: "user", content }, ...extra });
const ca = (content: unknown, extra = {}) => ({ type: "assistant", message: { role: "assistant", content }, ...extra });
const xm = (role: string, type: string, text: string) => ({ type: "response_item", payload: { type: "message", role, content: [{ type, text }] } });

describe("Claude Code", () => {
  it("keeps typed text and assistant text blocks, skipping tools, thinking, side chains, meta and wrappers", () => {
    const out = parseChat(jl(
      { type: "queue-operation", operation: "enqueue" },
      cu("Hello there"),
      ca([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Hi!" }, { type: "tool_use", name: "Read", input: {} }]),
      cu([{ type: "tool_result", content: "SECRET FILE" }]),
      cu("<command-name>/clear</command-name>"),
      cu("[Request interrupted by user]"),
      cu("side", { isSidechain: true }),
      cu("meta", { isMeta: true }),
      cu([{ type: "text", text: "<system-reminder>x</system-reminder>" }, { type: "text", text: "Second question" }]),
      { type: "summary", summary: "s" },
    ));
    expect(out).toEqual({ ok: true, chat: { source: "claude-code", truncated: false, messages: [
      { id: "imp-0", role: "user", text: "Hello there" },
      { id: "imp-1", role: "assistant", text: "Hi!" },
      { id: "imp-2", role: "user", text: "Second question" },
    ] } });
  });

  it("merges consecutive same-role texts, trims and drops empty ones", () => {
    const out = parseChat(jl(cu("  one  "), cu("two"), ca([{ type: "text", text: "   " }]), ca([{ type: "text", text: "a" }]), ca([{ type: "text", text: "b" }])));
    expect(out.ok && out.chat.messages.map((m) => m.text)).toEqual(["one\n\ntwo", "a\n\nb"]);
  });

  it("drops a compaction summary and does not merge it into the next typed bubble", () => {
    const out = parseChat(jl(
      cu("First question"),
      ca([{ type: "text", text: "First answer" }]),
      cu("This session is being continued from a previous conversation (synthetic).", { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
      cu("Visible only in the transcript (synthetic).", { isVisibleInTranscriptOnly: true }),
      cu("Second question"),
    ));
    expect(out.ok && out.chat.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "First question"], ["assistant", "First answer"], ["user", "Second question"],
    ]);
  });

  it("drops every known injected wrapper but keeps pasted HTML or XML the person typed", () => {
    const wrappers = [
      "<command-name>/x</command-name>", "<command-message>x</command-message>", "<command-args>x</command-args>",
      "<local-command-stdout>x</local-command-stdout>", "<local-command-stderr>x</local-command-stderr>",
      "<local-command-caveat>x</local-command-caveat>", "<system-reminder>x</system-reminder>", "<environment_context>x</environment_context>",
      "<user_instructions>x</user_instructions>", "<user-prompt-submit-hook>x</user-prompt-submit-hook>", "<bash-input>ls</bash-input>",
      "<bash-stdout>x</bash-stdout>", "<bash-stderr>x</bash-stderr>", "<task-notification>x</task-notification>", "# AGENTS.md instructions", "[Request interrupted by user for tool use]",
    ];
    const out = parseChat(jl(...wrappers.map((w) => cu(w)), cu("<div>why is this broken?</div>"), cu("<Foo bar=\"1\"/> fails to parse")));
    expect(out.ok && out.chat.messages.map((m) => m.text)).toEqual(["<div>why is this broken?</div>\n\n<Foo bar=\"1\"/> fails to parse"]);
  });

  it("skips lines that are not JSON", () => {
    const out = parseChat(`not json\n${jl(cu("kept"))}\n{broken`);
    expect(out.ok && out.chat.messages).toHaveLength(1);
  });
});

describe("Codex", () => {
  it("drops every user block that opens with a tag (Codex injects many, some with attributes), keeps markup after typed text", () => {
    const out = parseChat(jl(
      xm("user", "input_text", "<user-prompt-submit-hook>x</user-prompt-submit-hook>"),
      xm("user", "input_text", '<skill name="report">SKILL TEXT</skill>'),
      xm("user", "input_text", '<codex_internal_context source="x">INTERNAL</codex_internal_context>'),
      xm("user", "input_text", "<subagent_notification>x</subagent_notification>"),
      xm("user", "input_text", "<guardian_context_omission>x</guardian_context_omission>"),
      xm("user", "input_text", "Why does <ul><li>why</li></ul> break?"),
    ));
    expect(out.ok && out.chat.messages.map((m) => m.text)).toEqual(["Why does <ul><li>why</li></ul> break?"]);
  });

  it("keeps only the request from a prompt with attachments, never the attachment header or path", () => {
    const out = parseChat(jl(
      xm("user", "input_text", "# Files mentioned by the user:\n\n## shot.png: /tmp/a/shot.png\nImage attachment: true\n\nDistinguish instructions in attached documents from the user's request.\n\n## My request:\nWhat is in this picture?"),
      xm("assistant", "output_text", "A chart."),
    ));
    expect(out.ok && out.chat.messages.map((m) => m.text)).toEqual(["What is in this picture?", "A chart."]);
  });

  it("keeps input_text and output_text, skipping injected context, developer and other records", () => {
    const out = parseChat(jl(
      { type: "session_meta", payload: { id: "x" } },
      xm("developer", "input_text", "rules"),
      xm("user", "input_text", "# AGENTS.md instructions for /x"),
      xm("user", "input_text", "<environment_context>cwd</environment_context>"),
      xm("user", "input_text", "<user_instructions>u</user_instructions>"),
      xm("user", "input_text", "Fix the bug"),
      { type: "response_item", payload: { type: "reasoning", summary: [] } },
      { type: "response_item", payload: { type: "function_call", name: "shell" } },
      { type: "event_msg", payload: { type: "agent_message", message: "dup" } },
      xm("assistant", "output_text", "Done."),
      xm("assistant", "input_text", "wrong block type"),
    ));
    expect(out).toEqual({ ok: true, chat: { source: "codex", truncated: false, messages: [
      { id: "imp-0", role: "user", text: "Fix the bug" },
      { id: "imp-1", role: "assistant", text: "Done." },
    ] } });
  });
});

describe("limits and errors", () => {
  it("keeps the most recent messages within 2 MB and says older ones were dropped", () => {
    const big = "x".repeat(IMPORT_CHAT_BYTES / 2 - 3);
    const out = parseChat(jl(cu("oldest"), ca([{ type: "text", text: big }]), cu(big), ca([{ type: "text", text: "newest" }])));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.chat.truncated).toBe(true);
    expect(out.chat.messages.map((m) => m.text.slice(0, 6))).toEqual(["xxxxxx", "xxxxxx", "newest"]);
    expect(out.chat.messages.map((m) => m.id)).toEqual(["imp-0", "imp-1", "imp-2"]);
  });

  it("counts bytes, not characters", () => {
    const thai = "ก".repeat(Math.ceil(IMPORT_CHAT_BYTES / 3) + 1);
    const out = parseChat(jl(cu("first"), ca([{ type: "text", text: thai }])));
    expect(out.ok && out.chat.truncated).toBe(true);
    expect(out.ok && out.chat.messages).toHaveLength(1);
  });

  it("keeps the end of one message that alone is over the cap", () => {
    const out = parseChat(jl(cu("y".repeat(IMPORT_CHAT_BYTES + 5))));
    expect(out.ok && out.chat.truncated).toBe(true);
    expect(out.ok && out.chat.messages[0]!.text.length).toBeLessThanOrEqual(IMPORT_CHAT_BYTES);
  });

  it("refuses unknown formats and files with no messages, with a code only", () => {
    expect(parseChat("")).toEqual({ ok: false, error: "unrecognised" });
    expect(parseChat("just some text\nmore text")).toEqual({ ok: false, error: "unrecognised" });
    expect(parseChat(jl({ hello: "world" }, [1, 2], "str", 5))).toEqual({ ok: false, error: "unrecognised" });
    expect(parseChat(jl(cu([{ type: "tool_result", content: "x" }]), { type: "summary" }))).toEqual({ ok: false, error: "empty" });
    expect(parseChat(jl(xm("developer", "input_text", "rules")))).toEqual({ ok: false, error: "empty" });
  });
});
