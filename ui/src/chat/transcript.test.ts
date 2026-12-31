import { expect, it } from "vitest";
import type { Message } from "../bridge/store";
import { buildTranscript, chatFileName, hasTranscript, localDate } from "./transcript";

const date = new Date(2026, 11, 5, 10, 0, 0);
const msgs: Message[] = [
  { id: "u1", role: "user", text: "Plan my folder" },
  { id: "a1", role: "assistant", text: "Here is a plan." },
  { id: "u2", role: "user", text: "Thanks" },
  { id: "a2", role: "assistant", text: "", failure: "usage_limit" },
];

it("orders messages as written, with the default heading and a date line", () => {
  expect(buildTranscript({ number: 3, name: null, messages: msgs, date })).toBe(
    "# Task 3\n\n_Saved 2026-12-05_\n\n## You\n\nPlan my folder\n\n## chela\n\nHere is a plan.\n\n## You\n\nThanks\n",
  );
});

it("uses the task's custom name as the heading", () => {
  expect(buildTranscript({ number: 3, name: "Invoices", messages: msgs, date }).startsWith("# Invoices\n")).toBe(true);
});

it("says that a cut reply may be incomplete, and only a reply", () => {
  const date = new Date(2026, 0, 2);
  const text = buildTranscript({ number: 1, name: null, date, messages: [
    { id: "1", role: "user", text: "Q", incomplete: true },
    { id: "2", role: "assistant", text: "half", incomplete: true },
    { id: "3", role: "assistant", text: "whole" },
  ] });
  expect(text).toContain("## You\n\nQ\n\n## chela\n\n_Reply may be incomplete._\n\nhalf\n\n## chela\n\nwhole\n");
});

it("closes a code block that a cut reply left open, and only that", () => {
  const saved = (text: string, incomplete: boolean) => buildTranscript({ number: 1, name: null, date, messages: [{ id: "1", role: "assistant", text, incomplete }, { id: "2", role: "user", text: "next" }] });
  expect(saved("Run:\n```ts\nlet a", true)).toContain("let a\n```\n\n## You\n\nnext\n");
  expect(saved("```ts\nlet a\n```\nand", true)).toContain("let a\n```\nand\n\n## You");
  expect(saved("```ts\nlet a", false)).toContain("let a\n\n## You");
});

it("leaves out empty replies (a failed turn's marker carries no text)", () => {
  const text = buildTranscript({ number: 1, name: null, messages: msgs, date });
  expect(text.match(/^## chela$/gm)).toHaveLength(1);
});

it("includes only message text: nothing but the given messages can appear", () => {
  const text = buildTranscript({ number: 1, name: null, messages: [{ id: "u", role: "user", text: "hi" }], date });
  expect(text).not.toMatch(/activity|approval|error|helper|preview/i);
});

it("knows whether there is anything to save", () => {
  expect(hasTranscript([])).toBe(false);
  expect(hasTranscript([{ id: "a", role: "assistant", text: "  " }])).toBe(false);
  expect(hasTranscript(msgs)).toBe(true);
});

it("names the file chela-task-<number>-<yyyy-mm-dd>.md", () => {
  expect(localDate(date)).toBe("2026-12-05");
  expect(chatFileName(12, date)).toBe("chela-task-12-2026-12-05.md");
  expect(chatFileName(0, date)).toBe("chela-imported-2026-12-05.md");
});

it("saves typed text plus a one-line note for a prompt sent with an imported chat, never the chat", () => {
  const md = buildTranscript({ number: 1, name: null, date: new Date(2026, 0, 2), messages: [{ id: "1", role: "user", text: "Book it", note: "codex" }] });
  expect(md).toContain("## You\n\nBook it\n\n_Imported chat attached (Codex)_");
});
