import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "../bridge/store";
import { replyNumbers, useReplyConverter } from "./reply-numbers";

const msg = (id: string, role: Message["role"], text = "", extra: Partial<Message> = {}): Message => ({ id, role, text, ...extra });

describe("the converter handed to assistant-ui (#518)", () => {
  const convert = vi.fn((m: Message, n: number | null) => ({ id: m.id, n }));
  const chat = (text: string, failures = 0) => [
    msg("u1", "user", "hi"), msg("a1", "assistant", text),
    ...Array.from({ length: failures }, (_, i) => msg(`f${i}`, "assistant", "", { failure: "sign_in_required" })),
  ];

  it("keeps its identity while deltas stream into a chat with no error card", () => {
    const { result, rerender } = renderHook(({ messages }) => useReplyConverter(messages, convert), { initialProps: { messages: chat("") } });
    const first = result.current;
    for (const text of ["a", "ab", "abc", "abcd"]) {
      rerender({ messages: chat(text) }); // a new array (and new message objects) on every delta, as the store makes them
      expect(result.current).toBe(first);
    }
  });
  it("keeps its identity while a delta streams into a chat that has numbered cards, and still numbers them", () => {
    const { result, rerender } = renderHook(({ messages }) => useReplyConverter(messages, convert), { initialProps: { messages: chat("", 2) } });
    const first = result.current;
    rerender({ messages: chat("more", 2) });
    expect(result.current).toBe(first);
    expect(first(chat("", 2)[2]!)).toEqual({ id: "f0", n: 2 });
  });
  it("changes when the numbering does (a second card of one reason appears)", () => {
    const { result, rerender } = renderHook(({ messages }) => useReplyConverter(messages, convert), { initialProps: { messages: chat("", 1) } });
    const first = result.current;
    expect(first(chat("", 1)[2]!).n).toBeNull();
    rerender({ messages: chat("", 2) });
    expect(result.current).not.toBe(first);
    expect(result.current(chat("", 2)[2]!).n).toBe(2);
  });
  it("numbers only a reason that appears more than once", () => {
    expect([...replyNumbers(chat("", 2))]).toEqual([["f0", 2], ["f1", 3]]);
    expect(replyNumbers(chat("", 1)).size).toBe(0);
  });
});
